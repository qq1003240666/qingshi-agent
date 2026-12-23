#!/usr/bin/env node
// 青史 Agent 自检（doctor）。
//
// 装完之后跑一次，或者接不上之后跑一次，都能回答同一个问题：
//   「现在到底哪一环不对？」——Node 版本、依赖、网络、握手、登录态、客户端配置，一条条说清楚。
//
// 安全约定：只读检查。不写配置、不装依赖、不发起业务请求；
//          登录态只输出「有没有 / 还剩多久」，绝不打印 token 明文。
//
// 用法：
//   node scripts/doctor.mjs
//   node scripts/doctor.mjs --home D:\qingshi-data      指定凭证目录（默认 ~/qingshi-plugin）
//   node scripts/doctor.mjs --offline                   跳过 npm registry 连通性检测
//   node scripts/doctor.mjs --no-handshake              跳过 MCP 握手（不启动子进程）
import { execFile } from 'node:child_process'
import { readFile, access } from 'node:fs/promises'
import { constants } from 'node:fs'
import { homedir, platform, arch } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { listTools } from './lib/handshake.mjs'
import { detectClients } from './lib/clients.mjs'
import { findTool } from '../lib/lossless-tools.js'
import { defaultHomeDir } from '../lib/paths.js'

const here = dirname(fileURLToPath(import.meta.url))
const repoDir = resolve(here, '..')
const serverPath = join(repoDir, 'server.mjs')

const EXPECTED_TOOL_COUNT = 67
const MIN_NODE = [22, 4]

// ─── 参数 ────────────────────────────────────────────────────────
function parseArgs(argv) {
  const out = { home: '', offline: false, handshake: true }
  for (let i = 0; i < argv.length; i += 1) {
    const key = argv[i]
    if (key === '--home') out.home = argv[i + 1] || ''
    else if (key === '--offline') out.offline = true
    else if (key === '--no-handshake') out.handshake = false
  }
  return out
}

const args = parseArgs(process.argv.slice(2))

// ─── 小工具 ──────────────────────────────────────────────────────
const results = []

function add(level, title, detail = '') {
  results.push({ level, title, detail })
}

async function exists(path) {
  try {
    await access(path, constants.F_OK)
    return true
  } catch {
    return false
  }
}

function run(command, argv, timeout = 15000) {
  return new Promise((resolvePromise) => {
    execFile(command, argv, { timeout, windowsHide: true, shell: platform() === 'win32' }, (error, stdout, stderr) => {
      resolvePromise({ ok: !error, stdout: String(stdout || ''), stderr: String(stderr || ''), error })
    })
  })
}

/** PATH 里有没有这个可执行文件；返回路径或空串。 */
async function which(name) {
  const cmd = platform() === 'win32' ? 'where' : 'which'
  const { ok, stdout } = await run(cmd, [name], 8000)
  if (!ok) return ''
  return String(stdout).split(/\r?\n/).map((s) => s.trim()).find(Boolean) || ''
}

/** 解 JWT 的 exp（秒）。解不开返回 0——只用于判断，不做校验。 */
function jwtExp(token) {
  try {
    const part = String(token || '').split('.')[1]
    if (!part) return 0
    const json = Buffer.from(part.replace(/-/g, '+').replace(/_/g, '/'), 'base64').toString('utf8')
    return Number(JSON.parse(json)?.exp) || 0
  } catch {
    return 0
  }
}

const LEVEL_LABEL = { ok: '[通过]', warn: '[警告]', fail: '[失败]', info: '[提示]' }

// ─── 检查项 ──────────────────────────────────────────────────────

function checkNode() {
  const [major, minor] = process.versions.node.split('.').map(Number)
  const good = major > MIN_NODE[0] || (major === MIN_NODE[0] && minor >= MIN_NODE[1])
  const detail = `当前 v${process.versions.node}，要求 >= ${MIN_NODE.join('.')}；${platform()} ${arch()}`
  if (good) add('ok', 'Node 版本', detail)
  else add('fail', 'Node 版本', `${detail}。请升级 Node 后重装：https://nodejs.org/`)
}

async function checkRepo() {
  add('info', '代码目录', repoDir)
  if (!await exists(serverPath)) {
    add('fail', 'server.mjs 是否存在', `找不到 ${serverPath}`)
    return
  }
  add('ok', 'server.mjs 是否存在', serverPath)

  if (!await exists(join(repoDir, 'package.json'))) {
    add('fail', 'package.json 是否存在', '代码目录不完整，建议重新安装')
    return
  }
  try {
    const pkg = JSON.parse((await readFile(join(repoDir, 'package.json'), 'utf8')).replace(/^\uFEFF/, ''))
    add('ok', '插件版本', `v${pkg.version || '未知'}`)
  } catch {
    add('warn', '插件版本', 'package.json 解析失败')
  }
}

async function checkDeps() {
  const missing = []
  for (const name of ['@modelcontextprotocol/sdk', 'zod']) {
    const dir = join(repoDir, 'node_modules', ...name.split('/'))
    if (!await exists(dir)) missing.push(name)
  }
  if (!missing.length) {
    add('ok', '依赖是否安装', 'node_modules 里两个依赖都在')
    return
  }
  add('fail', '依赖是否安装', `缺少 ${missing.join('、')}。在代码目录执行：npm install --omit=dev`)
}

async function checkRegistry() {
  if (args.offline) {
    add('info', 'npm registry', '已跳过（--offline）')
    return
  }
  const npm = platform() === 'win32' ? 'npm.cmd' : 'npm'
  const started = Date.now()
  const { ok, stderr } = await run(npm, ['ping', '--loglevel', 'error'], 20000)
  const ms = Date.now() - started
  if (ok) {
    add('ok', 'npm registry 连通', `npm ping 成功（${ms}ms）`)
    return
  }
  const hint = /ECONNREFUSED|ETIMEDOUT|ENOTFOUND|proxy|network/i.test(stderr)
    ? '看起来是网络或代理拦截。代理关闭时清掉 HTTP_PROXY/HTTPS_PROXY 再试，或换镜像：npm config set registry https://registry.npmmirror.com'
    : '可以先检查网络；装依赖失败时不影响已装好的插件运行。'
  add('warn', 'npm registry 连通', `npm ping 失败。${hint}`)
}

async function checkHandshake() {
  if (!args.handshake) {
    add('info', 'MCP 握手', '已跳过（--no-handshake）')
    return
  }
  if (!await exists(serverPath)) {
    add('fail', 'MCP 握手', 'server.mjs 不存在，跳过')
    return
  }
  try {
    const { tools, serverInfo } = await listTools({ serverPath })
    const count = tools.length
    const version = serverInfo?.version ? ` v${serverInfo.version}` : ''
    if (count === EXPECTED_TOOL_COUNT) {
      add('ok', 'MCP 握手', `${serverInfo?.name || 'server'}${version} 正常启动，工具 ${count} 个`)
    } else {
      add('warn', 'MCP 握手', `${serverInfo?.name || 'server'}${version} 启动成功，但工具数是 ${count}（预期 ${EXPECTED_TOOL_COUNT}）`)
    }
  } catch (error) {
    add('fail', 'MCP 握手', `启动失败：${error?.message || error}`)
  }
}

async function checkLogin() {
  const home = args.home || String(process.env.QINGSHI_HOME || '').trim() || defaultHomeDir()
  add('info', '凭证目录', `${home}${args.home ? '（--home 指定）' : process.env.QINGSHI_HOME ? '（QINGSHI_HOME 指定）' : '（默认位置）'}`)

  const authFile = join(home, 'auth.json')
  if (!await exists(authFile)) {
    add('warn', '登录状态', '还没登录。在 AI 对话里说「登录青史」，或让 AI 调用 qingshi_login')
    return
  }
  try {
    const data = JSON.parse((await readFile(authFile, 'utf8')).replace(/^\uFEFF/, ''))
    if (!data?.accessToken) {
      add('warn', '登录状态', 'auth.json 里没有 accessToken，需要重新登录')
      return
    }
    const exp = jwtExp(data.accessToken)
    if (!exp) {
      add('ok', '登录状态', `已登录（uid ${data.uid || '未知'}，token 有效期无法解析，按后端判断）`)
      return
    }
    const leftMin = Math.round((exp * 1000 - Date.now()) / 60000)
    if (leftMin <= 0) {
      add('warn', '登录状态', `已登录，但 access_token 已过期约 ${Math.abs(leftMin)} 分钟；首次调用会自动续期，续期失败就重新登录`)
    } else {
      add('ok', '登录状态', `已登录（uid ${data.uid || '未知'}，access_token 剩余约 ${leftMin} 分钟）`)
    }
    if (!data.refreshToken) add('warn', 'refresh_token', '缺失，access_token 过期后只能重新登录')
  } catch (error) {
    add('warn', '登录状态', `auth.json 读取失败：${error?.message || error}`)
  }
}

/** 配置里的 command 到底能不能用：绝对路径看文件，裸名字看 PATH。 */
async function resolveCommand(command) {
  const text = String(command || '').trim()
  if (!text) return ''
  if (/^[A-Za-z]:[\\/]/.test(text) || text.startsWith('/') || text.startsWith('\\\\')) {
    return await exists(text) ? text : ''
  }
  return which(text.replace(/\.(exe|cmd|bat)$/i, ''))
}

async function checkClients() {
  const clients = await detectClients()
  const installed = clients.filter((c) => c.installed || c.hasFile)
  if (!installed.length) {
    add('warn', '客户端配置', '没探测到已知客户端。可手动把配置写进你的客户端（见 README「接入客户端」）')
    return
  }
  for (const client of installed) {
    if (!client.hasFile) {
      add('warn', `${client.label}`, `已安装但还没有配置文件：${client.file}`)
      continue
    }
    if (!client.ok) {
      add('fail', `${client.label}`, `配置不是合法 JSON：${client.error}（文件 ${client.file}）`)
      continue
    }
    if (!client.hasQingshi) {
      add('warn', `${client.label}`, `配置里没有 qingshi 键：${client.file}`)
      continue
    }
    // 检查 command 指向的 node 和 args 指向的 server.mjs 是否真的存在
    const entry = client.current || {}
    const nodePath = await resolveCommand(entry.command)
    const arg = Array.isArray(entry.args) ? entry.args[0] : ''
    const serverOk = arg ? await exists(arg) : false
    if (nodePath && serverOk) {
      add('ok', `${client.label}`, `已接入；command=${entry.command}`)
    } else {
      const problems = []
      if (!nodePath) problems.push(`command 找不到（${entry.command || '空'}）`)
      if (!serverOk) problems.push(`args[0] 指向的 server.mjs 不存在（${arg || '空'}）`)
      add('fail', `${client.label}`, `${problems.join('；')}。重跑安装脚本可修正`)
    }
  }
}

async function checkPhotoTools() {
  // HEIC：Windows 走系统 WIC（需要「HEIF 图像扩展」），macOS 有 sips，其余靠外部命令
  const heic = []
  if (platform() === 'win32') heic.push(await which('powershell.exe') ? 'PowerShell + WIC（需系统装「HEIF 图像扩展」）' : '')
  if (platform() === 'darwin') heic.push(await which('sips') ? 'sips' : '')
  for (const name of ['heif-convert', 'magick', 'ffmpeg']) {
    if (await which(name)) heic.push(name)
  }
  const heicList = heic.filter(Boolean)
  if (heicList.length) add('ok', 'HEIC 解码', heicList.join(' / '))
  else add('warn', 'HEIC 解码', '没有可用的解码方式。HEIC 照片会被跳过，可先手动导出 JPG')

  // 无损压缩：jpegtran / oxipng，缺失时首次使用才会问你装
  const home = String(process.env.QINGSHI_HOME || '').trim() || defaultHomeDir()
  const lossless = []
  for (const name of ['jpegtran', 'oxipng']) {
    const found = await findTool(name, home).catch(() => '')
    if (found) lossless.push(name)
  }
  if (lossless.length === 2) add('ok', '无损压缩工具', 'jpegtran / oxipng 都在')
  else add('info', '无损压缩工具', `缺少 ${['jpegtran', 'oxipng'].filter((n) => !lossless.includes(n)).join('、')}；不影响导入，需要时工具会先问你`)
}

/**
 * 代理地址脱敏。
 * 代理 URL 里经常带账号密码（http://user:pass@127.0.0.1:7890），
 * 而 doctor 的输出很可能被直接贴给别的 AI 看——所以这里只保留协议、主机、端口，
 * 认证信息、路径、查询参数一律不输出。
 */
function maskProxyValue(raw) {
  const text = String(raw || '').trim()
  if (!text) return ''
  const hasScheme = /^[a-z][a-z0-9+.-]*:\/\//i.test(text)
  let url = null
  try {
    url = new URL(hasScheme ? text : `http://${text}`)
  } catch {
    return '已设置（值无法解析，已隐藏）'
  }
  const parts = []
  if (url.username || url.password) parts.push('认证信息已隐藏')
  const extra = url.search || (url.pathname && url.pathname !== '/') ? '（路径与参数已隐藏）' : ''
  parts.push(`${url.protocol}//${url.host}${extra}`)
  return '已设置 · ' + parts.join(' · ')
}

function checkProxy() {
  // Windows 上环境变量名不区分大小写，去重后再报，免得同一条出现两次
  const names = ['HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'NO_PROXY']
  const seen = new Map()
  for (const name of names) {
    const value = String(process.env[name] || process.env[name.toLowerCase()] || '').trim()
    if (value) seen.set(name, value)
  }
  if (!seen.size) {
    add('info', '代理环境变量', '没有设置')
    return
  }
  const rows = []
  for (const [name, value] of seen) {
    // NO_PROXY 是一串名单，没有账号密码，但同样没必要把内网地址打出来
    if (name === 'NO_PROXY') {
      const count = value.split(',').map((s) => s.trim()).filter(Boolean).length
      rows.push(`${name}: 已设置（${count} 项，值已隐藏）`)
      continue
    }
    rows.push(`${name}: ${maskProxyValue(value)}`)
  }
  add('info', '代理环境变量', rows.join('；'))
}

// ─── 主流程 ──────────────────────────────────────────────────────
console.log('青史 Agent 自检')
console.log('─'.repeat(56))

checkNode()
await checkRepo()
await checkDeps()
await checkRegistry()
await checkHandshake()
await checkLogin()
await checkClients()
await checkPhotoTools()
checkProxy()

console.log('')
for (const row of results) {
  console.log(`${LEVEL_LABEL[row.level]} ${row.title}${row.detail ? `：${row.detail}` : ''}`)
}

const fail = results.filter((r) => r.level === 'fail').length
const warn = results.filter((r) => r.level === 'warn').length
console.log('─'.repeat(56))
console.log(`结果：失败 ${fail} 项，警告 ${warn} 项`)
if (fail) {
  console.log('')
  console.log('先修失败项。最常见的是：依赖没装（npm install --omit=dev）、')
  console.log('客户端里的 command 不是 node 的绝对路径、代码目录被移动过。')
  process.exitCode = 1
}
