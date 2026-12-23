// 客户端配置探测与安全改写。
//
// 设计原则（都是为了「不毁用户现有配置」）：
//   1. 只认 json 文件，逐字节读、整体解析、只改 mcpServers.qingshi 这一个键。
//      绝不按行替换、绝不整文件重写别人的 server 配置。
//   2. 解析失败（例如文件里带了注释、或有语法错误）就**不动它**，只打印可粘贴片段。
//   3. 写之前一定备份成 <原文件>.bak-<时间戳>，并把原值记进 manifest 供卸载回滚。
//   4. JSONC（VS Code 的 .vscode/mcp.json 等）一律不代写：注释一进去就没了，用户会骂人。
import { readFile, writeFile, copyFile, access, mkdir } from 'node:fs/promises'
import { constants } from 'node:fs'
import { homedir, platform } from 'node:os'
import { dirname, join } from 'node:path'

const OS = platform()

async function exists(path) {
  try {
    await access(path, constants.F_OK)
    return true
  } catch {
    return false
  }
}

/** macOS 上 Application Support 里那一层。 */
function macSupport(name) {
  return join(homedir(), 'Library', 'Application Support', name)
}

/**
 * 所有已知客户端的候选位置。
 * kind: 'json' = 可以代写；'jsonc' = 只能给人可粘贴片段。
 * detect: 用来判断「这个客户端装没装」——一般看它的配置父目录在不在。
 */
export function clientCandidates() {
  const list = []

  if (OS === 'win32') {
    const appData = process.env.APPDATA || join(homedir(), 'AppData', 'Roaming')
    list.push({ id: 'trae-cn', label: 'Trae CN', file: join(appData, 'Trae CN', 'User', 'mcp.json'), kind: 'json', detect: join(appData, 'Trae CN') })
    list.push({ id: 'trae', label: 'Trae', file: join(appData, 'Trae', 'User', 'mcp.json'), kind: 'json', detect: join(appData, 'Trae') })
    list.push({ id: 'claude', label: 'Claude Desktop', file: join(appData, 'Claude', 'claude_desktop_config.json'), kind: 'json', detect: join(appData, 'Claude') })
    list.push({ id: 'cursor', label: 'Cursor', file: join(homedir(), '.cursor', 'mcp.json'), kind: 'json', detect: join(homedir(), '.cursor') })
    list.push({ id: 'workbuddy', label: 'WorkBuddy', file: join(homedir(), '.workbuddy', 'mcp.json'), kind: 'json', detect: join(homedir(), '.workbuddy') })
  } else if (OS === 'darwin') {
    list.push({ id: 'trae-cn', label: 'Trae CN', file: join(macSupport('Trae CN'), 'User', 'mcp.json'), kind: 'json', detect: macSupport('Trae CN') })
    list.push({ id: 'trae', label: 'Trae', file: join(macSupport('Trae'), 'User', 'mcp.json'), kind: 'json', detect: macSupport('Trae') })
    list.push({ id: 'claude', label: 'Claude Desktop', file: join(macSupport('Claude'), 'claude_desktop_config.json'), kind: 'json', detect: macSupport('Claude') })
    list.push({ id: 'cursor', label: 'Cursor', file: join(homedir(), '.cursor', 'mcp.json'), kind: 'json', detect: join(homedir(), '.cursor') })
    list.push({ id: 'workbuddy', label: 'WorkBuddy', file: join(homedir(), '.workbuddy', 'mcp.json'), kind: 'json', detect: join(homedir(), '.workbuddy') })
  } else {
    // Linux 上这些客户端没有官方统一路径，只探测用户已经建好的那份
    list.push({ id: 'cursor', label: 'Cursor', file: join(homedir(), '.cursor', 'mcp.json'), kind: 'json', detect: join(homedir(), '.cursor') })
    list.push({ id: 'workbuddy', label: 'WorkBuddy', file: join(homedir(), '.workbuddy', 'mcp.json'), kind: 'json', detect: join(homedir(), '.workbuddy') })
  }

  return list
}

/** 读一份配置的现状，不写任何东西。 */
export async function inspectClient(client) {
  const hasFile = await exists(client.file)
  const installed = await exists(client.detect)
  const state = { ...client, hasFile, installed, ok: true, error: '', hasQingshi: false, current: null, json: null }

  if (!hasFile) return state
  try {
    const raw = (await readFile(client.file, 'utf8')).replace(/^\uFEFF/, '')
    if (!raw.trim()) {
      state.json = {}
      return state
    }
    const json = JSON.parse(raw)
    state.json = json
    const entry = json?.mcpServers?.qingshi
    state.hasQingshi = Boolean(entry)
    state.current = entry || null
  } catch (error) {
    state.ok = false
    state.error = error?.message || String(error)
  }
  return state
}

/** 探测所有客户端，并按「装没装 / 有没有配置」排好序。 */
export async function detectClients() {
  const list = []
  for (const client of clientCandidates()) {
    list.push(await inspectClient(client))
  }
  return list
}

/** 生成要写进 mcpServers.qingshi 的内容。 */
export function buildEntry({ nodePath, serverPath, home = '', extraEnv = {}, withType = false }) {
  const entry = {}
  if (withType) entry.type = 'stdio'
  entry.command = nodePath
  entry.args = [serverPath]
  const env = { ...extraEnv }
  if (home) env.QINGSHI_HOME = home
  if (Object.keys(env).length) entry.env = env
  return entry
}

function timestamp() {
  const now = new Date()
  const pad = (n) => String(n).padStart(2, '0')
  return `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}-${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`
}

/**
 * 把 qingshi 写进一份配置文件。
 * @returns {Promise<{action:'added'|'updated'|'unchanged', backup:string, previous:object|null}>}
 */
export async function upsertQingshi(client, entry) {
  const state = await inspectClient(client)
  if (state.hasFile && !state.ok) throw new Error(`配置不是合法 JSON，已跳过：${state.error}`)

  const json = state.json && typeof state.json === 'object' ? state.json : {}
  json.mcpServers = json.mcpServers && typeof json.mcpServers === 'object' ? json.mcpServers : {}

  const previous = json.mcpServers.qingshi || null
  if (previous && JSON.stringify(previous) === JSON.stringify(entry)) {
    return { action: 'unchanged', backup: '', previous, written: entry }
  }

  let backup = ''
  if (state.hasFile) {
    backup = `${client.file}.bak-${timestamp()}`
    await copyFile(client.file, backup)
  } else {
    await mkdir(dirname(client.file), { recursive: true })
  }

  json.mcpServers.qingshi = entry
  await writeFile(client.file, `${JSON.stringify(json, null, 2)}\n`, 'utf8')

  return { action: previous ? 'updated' : 'added', backup, previous, written: entry }
}

/**
 * 按 manifest 回滚一份配置。
 * added → 删掉 qingshi 键；updated → 还原成安装前的值。
 *
 * 防呆：如果现在配置里的 qingshi 已经不是安装脚本写进去的那一份（用户在安装后手改过），
 * 默认不动它——卸载不能把用户后来的修改冲掉。确要强制覆盖加 force。
 */
export async function restoreQingshi(client, record, { force = false } = {}) {
  const state = await inspectClient(client)
  if (!state.ok) return { action: 'skipped', reason: `配置不是合法 JSON：${state.error}` }
  if (!state.hasFile || !state.json) return { action: 'skipped', reason: '配置文件不存在' }

  const json = state.json
  if (!json.mcpServers) return { action: 'skipped', reason: '没有 mcpServers' }
  if (!state.hasQingshi) return { action: 'skipped', reason: '现在没有 qingshi 配置（可能已被你手动删掉）' }

  const expected = record.written
  const drift = expected ? JSON.stringify(state.current) !== JSON.stringify(expected) : false
  if (drift && !force) {
    return {
      action: 'skipped',
      reason: '这份 qingshi 配置在安装之后被改过，为避免覆盖你的修改没有动它（确要回滚加 --force）',
    }
  }

  if (record.action === 'added') {
    delete json.mcpServers.qingshi
  } else if (record.action === 'updated' && record.previous) {
    json.mcpServers.qingshi = record.previous
  } else {
    return { action: 'skipped', reason: 'manifest 里没有可回滚的记录' }
  }

  const backup = `${client.file}.bak-${timestamp()}`
  await copyFile(client.file, backup)
  await writeFile(client.file, `${JSON.stringify(json, null, 2)}\n`, 'utf8')
  return { action: 'restored', backup, drift }
}

/** 给人手动粘的片段（JSONC / 无法代写的场景用）。 */
export function snippet(entry) {
  return JSON.stringify({ mcpServers: { qingshi: entry } }, null, 2)
}
