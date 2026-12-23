// MCP 握手：起一个 server.mjs 子进程，走 initialize → tools/list，拿回工具清单。
//
// 为什么要单独抽出来：
//   doctor（安装自检）和 tools-snapshot（工具快照）都需要「真的把 server 跑起来、
//   确认能列出工具」。握手代码只写一份，避免两处逻辑漂移——改了协议版本却只更新一边，
//   是最典型的静默回归。
//
// 约定：
//   1. 默认用临时目录当 QINGSHI_HOME，不会碰到你本机的 auth.json，也不会写任何业务数据。
//   2. 不发起任何业务请求，只 initialize + tools/list。
//   3. 任何一步失败都 reject，错误信息里带上 server 的 stderr，方便定位。
import { spawn } from 'node:child_process'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

export const DEFAULT_TIMEOUT_MS = 30000

/**
 * 和 server 握手并列出工具。
 *
 * @param {object} options
 * @param {string} options.serverPath server.mjs 的绝对路径
 * @param {object} [options.env] 额外环境变量（叠加在 process.env 之上）
 * @param {string} [options.home] 认证目录；不传则新建临时目录用完即删
 * @param {number} [options.timeoutMs] 超时毫秒数，默认 30 秒
 * @returns {Promise<{tools: Array<object>, serverInfo: object, stderr: string}>}
 */
export async function listTools({ serverPath, env = {}, home = '', timeoutMs = DEFAULT_TIMEOUT_MS } = {}) {
  if (!serverPath) throw new Error('listTools 缺少 serverPath')

  let tempHome = ''
  let useHome = home
  if (!useHome) {
    tempHome = await mkdtemp(join(tmpdir(), 'qingshi-handshake-'))
    useHome = tempHome
  }

  const child = spawn(process.execPath, [serverPath], {
    env: { ...process.env, ...env, QINGSHI_HOME: useHome },
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true,
  })

  const tools = []
  let serverInfo = {}
  let stderrText = ''
  let buffer = ''

  const result = await new Promise((resolvePromise, reject) => {
    let settled = false
    const finish = (fn, value) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      fn(value)
    }

    const timer = setTimeout(() => {
      // 超时时把 stderr 一起带出来：最常见的原因是依赖没装好，server 启动就崩了
      finish(reject, new Error(`等待 tools/list 超时（${Math.round(timeoutMs / 1000)} 秒）${stderrText ? `\n${stderrText.trim()}` : ''}`))
    }, timeoutMs)

    child.stderr.on('data', (chunk) => {
      stderrText += String(chunk)
    })

    // stdout 是 NDJSON。必须按行缓冲——一个 JSON 可能被拆到两次 data 事件里，
    // 直接对每个 chunk 做 split('\n') 会偶尔解析失败。
    child.stdout.on('data', (chunk) => {
      buffer += String(chunk)
      let index = buffer.indexOf('\n')
      while (index >= 0) {
        const line = buffer.slice(0, index).trim()
        buffer = buffer.slice(index + 1)
        index = buffer.indexOf('\n')
        if (!line.startsWith('{')) continue
        let msg
        try {
          msg = JSON.parse(line)
        } catch {
          continue
        }
        if (msg.id === 1) {
          if (msg.error) return finish(reject, new Error(`initialize 失败：${msg.error.message || '未知'}`))
          serverInfo = msg.result?.serverInfo || {}
          send({ jsonrpc: '2.0', method: 'notifications/initialized' })
          send({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} })
        } else if (msg.id === 2) {
          if (msg.error) return finish(reject, new Error(`tools/list 失败：${msg.error.message || '未知'}`))
          tools.push(...(msg.result?.tools || []))
          return finish(resolvePromise, true)
        }
      }
    })

    // 子进程可能已经退出，写管道会 EPIPE，这里静默掉——真正的错误由 exit 事件报告
    const send = (payload) => {
      try {
        child.stdin.write(`${JSON.stringify(payload)}\n`)
      } catch {
        /* EPIPE：交给 exit 事件处理 */
      }
    }

    child.on('error', (error) => finish(reject, error))
    child.on('exit', (code) => {
      finish(reject, new Error(`server 提前退出（code=${code}）${stderrText ? `\n${stderrText.trim()}` : ''}`))
    })

    send({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: {
        protocolVersion: '2025-06-18',
        capabilities: {},
        clientInfo: { name: 'qingshi-doctor', version: '1.0.0' },
      },
    })
  })

  try {
    child.kill()
  } catch {
    /* ignore */
  }
  if (tempHome) await rm(tempHome, { recursive: true, force: true }).catch(() => {})

  return { tools, serverInfo, stderr: stderrText, ok: result }
}

/** 工具对比只比较对外可见字段：名字、标题、描述、输入 schema、操作性质注解。 */
export function normalizeTool(tool) {
  return {
    name: tool.name,
    title: tool.title || '',
    description: String(tool.description || '').replace(/\r\n/g, '\n').trim(),
    inputSchema: tool.inputSchema || {},
    // annotations（只读 / 不可逆 / 幂等）也是客户端能看到的对外契约，改错会直接影响 AI 的判断
    annotations: tool.annotations || {},
  }
}

/** 对比两份工具清单，返回新增 / 删除 / 改动。 */
export function diffTools(oldList = [], newList = []) {
  const oldMap = new Map(oldList.map((t) => [t.name, normalizeTool(t)]))
  const newMap = new Map(newList.map((t) => [t.name, normalizeTool(t)]))
  const added = [...newMap.keys()].filter((name) => !oldMap.has(name))
  const removed = [...oldMap.keys()].filter((name) => !newMap.has(name))
  const changed = []
  for (const [name, next] of newMap) {
    const prev = oldMap.get(name)
    if (!prev) continue
    if (JSON.stringify(prev) === JSON.stringify(next)) continue
    const fields = ['description', 'inputSchema', 'title', 'annotations'].filter(
      (key) => JSON.stringify(prev[key]) !== JSON.stringify(next[key]),
    )
    changed.push({ name, fields })
  }
  return { added, removed, changed }
}
