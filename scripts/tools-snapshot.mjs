#!/usr/bin/env node
// 工具清单快照：用真实的 MCP 握手把 66+ 个工具的名字、描述、schema 拉出来存成 JSON。
//
// 为什么需要它：
//   改动工具描述或参数最容易出「静默回归」——启动没问题、日志也对，但客户端看到的
//   工具定义已经变了。改完跑一次、和改动前 diff，就能确认对外能力一字未变。
//
// 用法：
//   node scripts/tools-snapshot.mjs                     只打印摘要（工具数 + 名字清单）
//   node scripts/tools-snapshot.mjs --out a.json        写入文件（用于前后对比）
//   node scripts/tools-snapshot.mjs --diff a.json       与旧快照对比，列出增删改
//
// 说明：不会发起任何业务请求，只是 initialize + tools/list；认证目录用临时目录，
//       不会碰你本机的 auth.json。
import { spawn } from 'node:child_process'
import { readFile, writeFile, mkdtemp } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const serverPath = resolve(here, '..', 'server.mjs')

function parseArgs(argv) {
  const out = { out: '', diff: '' }
  for (let i = 0; i < argv.length; i += 1) {
    const key = argv[i]
    if (key === '--out') out.out = argv[i + 1] || ''
    else if (key === '--diff') out.diff = argv[i + 1] || ''
  }
  return out
}

/** 起一个 server 子进程，走一遍 initialize → tools/list，返回工具数组。 */
async function fetchTools() {
  const home = await mkdtemp(join(tmpdir(), 'qingshi-snap-'))
  const child = spawn(process.execPath, [serverPath], {
    env: { ...process.env, QINGSHI_HOME: home },
    stdio: ['pipe', 'pipe', 'pipe'],
  })

  const tools = []
  let stderrText = ''

  const done = new Promise((resolvePromise, reject) => {
    let settled = false
    const finish = (fn, value) => {
      if (settled) return
      settled = true
      fn(value)
    }

    const timer = setTimeout(() => finish(reject, new Error('等待 tools/list 超时（30 秒）')), 30000)

    child.stderr.on('data', (chunk) => {
      stderrText += String(chunk)
    })

    child.stdout.on('data', (chunk) => {
      for (const line of String(chunk).split('\n')) {
        const text = line.trim()
        if (!text.startsWith('{')) continue
        let msg
        try {
          msg = JSON.parse(text)
        } catch {
          continue
        }
        if (msg.id === 2) {
          if (msg.error) return finish(reject, new Error(`tools/list 失败：${msg.error.message || '未知'}`))
          tools.push(...(msg.result?.tools || []))
          clearTimeout(timer)
          return finish(resolvePromise, tools)
        }
        // initialize 回来后再发 initialized + tools/list
        if (msg.id === 1) {
          const send = (payload) => child.stdin.write(`${JSON.stringify(payload)}\n`)
          send({ jsonrpc: '2.0', method: 'notifications/initialized' })
          send({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} })
        }
      }
    })

    child.on('error', (error) => finish(reject, error))
    child.on('exit', (code) => {
      finish(reject, new Error(`server 提前退出（code=${code}）\n${stderrText.trim()}`))
    })

    const send = (payload) => child.stdin.write(`${JSON.stringify(payload)}\n`)
    send({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: {
        protocolVersion: '2025-06-18',
        capabilities: {},
        clientInfo: { name: 'qingshi-tools-snapshot', version: '1.0.0' },
      },
    })
  })

  try {
    return await done
  } finally {
    child.kill()
  }
}

/** 只比较对外可见的字段：名字、描述、输入 schema。 */
function normalize(tool) {
  return {
    name: tool.name,
    title: tool.title || '',
    description: String(tool.description || '').replace(/\r\n/g, '\n').trim(),
    inputSchema: tool.inputSchema || {},
  }
}

function diffTools(oldList, newList) {
  const oldMap = new Map(oldList.map((t) => [t.name, normalize(t)]))
  const newMap = new Map(newList.map((t) => [t.name, normalize(t)]))
  const added = [...newMap.keys()].filter((name) => !oldMap.has(name))
  const removed = [...oldMap.keys()].filter((name) => !newMap.has(name))
  const changed = []
  for (const [name, next] of newMap) {
    const prev = oldMap.get(name)
    if (!prev) continue
    if (JSON.stringify(prev) === JSON.stringify(next)) continue
    const fields = ['description', 'inputSchema', 'title'].filter(
      (key) => JSON.stringify(prev[key]) !== JSON.stringify(next[key]),
    )
    changed.push({ name, fields })
  }
  return { added, removed, changed }
}

const args = parseArgs(process.argv.slice(2))
const tools = await fetchTools()
const normalized = tools.map(normalize)

console.log(`工具数：${normalized.length}`)

if (args.out) {
  const target = resolve(process.cwd(), args.out)
  await writeFile(target, JSON.stringify(normalized, null, 2), 'utf8')
  console.log(`已写入：${target}`)
} else {
  for (const tool of normalized) console.log(`  · ${tool.name}`)
}

if (args.diff) {
  const target = resolve(process.cwd(), args.diff)
  const prev = JSON.parse(await readFile(target, 'utf8'))
  const result = diffTools(prev, tools)
  console.log('\n=== 与旧快照对比 ===')
  console.log(`新增：${result.added.length}${result.added.length ? ` → ${result.added.join(', ')}` : ''}`)
  console.log(`删除：${result.removed.length}${result.removed.length ? ` → ${result.removed.join(', ')}` : ''}`)
  console.log(`改动：${result.changed.length}`)
  for (const row of result.changed) console.log(`  · ${row.name}：${row.fields.join(' / ')}`)
  if (result.added.length || result.removed.length) process.exitCode = 1
}
