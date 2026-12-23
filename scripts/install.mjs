#!/usr/bin/env node
// 青史 Agent 安装 / 更新脚本（跨平台）。
//
// 一条命令做完：拿代码 → 装依赖 → 写进各客户端 → 自检。
// 重复执行就是「更新」，不会重复加配置（幂等）。
//
// 目录布局（默认 Windows 是 %LOCALAPPDATA%\qingshi-agent，macOS/Linux 见下）：
//   <安装目录>\install.json    安装清单：改过哪些配置、备份在哪，卸载靠它回滚
//   <安装目录>\repo\           代码（git clone 到这里）
// 凭证目录是另一回事：默认 ~/qingshi-plugin，由插件自己管，安装脚本不碰。
//
// 用法：
//   node scripts/install.mjs                     默认安装到系统标准目录
//   node scripts/install.mjs --dir D:\qingshi    换安装目录
//   node scripts/install.mjs --client trae-cn    只接入指定客户端（逗号分隔）
//   node scripts/install.mjs --no-clients        只装代码，不碰任何客户端配置
//   node scripts/install.mjs --version v0.27.0   切到指定 tag / 分支
//   node scripts/install.mjs --dsh web           顺手把 DSH 的 web profile 也装上
//   node scripts/install.mjs --dry-run           只打印计划，什么都不改
import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { cpSync, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { homedir, platform, tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { buildEntry, detectClients, upsertQingshi } from './lib/clients.mjs'

const REPO_URL = 'https://github.com/qq1003240666/qingshi-agent.git'
const REPO_SLUG = 'qq1003240666/qingshi-agent'
const ZIP_URL = `https://codeload.github.com/${REPO_SLUG}/zip/refs/heads/master`
const IS_WIN = platform() === 'win32'
const MIN_NODE = [22, 4]

const here = dirname(fileURLToPath(import.meta.url))

// ─── 参数 ────────────────────────────────────────────────────────
function defaultInstallDir() {
  if (IS_WIN) {
    return join(process.env.LOCALAPPDATA || join(homedir(), 'AppData', 'Local'), 'qingshi-agent')
  }
  if (platform() === 'darwin') return join(homedir(), 'Library', 'Application Support', 'qingshi-agent')
  const xdg = process.env.XDG_DATA_HOME || join(homedir(), '.local', 'share')
  return join(xdg, 'qingshi-agent')
}

function parseArgs(argv) {
  const out = {
    dir: '',
    home: '',
    version: '',
    clients: [],
    clientsSet: false,
    noClients: false,
    dsh: '',
    noDsh: false,
    skipDeps: false,
    dryRun: false,
  }
  for (let i = 0; i < argv.length; i += 1) {
    const key = argv[i]
    if (key === '--dir') out.dir = argv[(i += 1)] || ''
    else if (key === '--home') out.home = argv[(i += 1)] || ''
    else if (key === '--version') out.version = argv[(i += 1)] || ''
    else if (key === '--client') {
      out.clients = String(argv[(i += 1)] || '').split(',').map((s) => s.trim()).filter(Boolean)
      out.clientsSet = true
    } else if (key === '--no-clients') out.noClients = true
    else if (key === '--dsh') out.dsh = argv[(i += 1)] || ''
    else if (key === '--no-dsh') out.noDsh = true
    else if (key === '--skip-deps') out.skipDeps = true
    else if (key === '--dry-run') out.dryRun = true
  }
  return out
}

const args = parseArgs(process.argv.slice(2))

/**
 * 如果本脚本就在某个装好的目录里跑（<安装目录>/repo/scripts/install.mjs），
 * 默认就地升级，而不是又装一份到系统默认目录。
 */
function detectSelfInstallDir() {
  const candidate = resolve(here, '..', '..')
  try {
    const manifest = JSON.parse(readFileSync(join(candidate, 'install.json'), 'utf8'))
    return manifest?.installer === 'qingshi-agent-install' ? candidate : ''
  } catch {
    return ''
  }
}

const installDir = args.dir ? resolve(args.dir) : detectSelfInstallDir() || defaultInstallDir()
const repoDir = join(installDir, 'repo')
const manifestPath = join(installDir, 'install.json')
const serverPath = join(repoDir, 'server.mjs')
// 本次安装记录的依赖指纹，写进 manifest，下次升级时用来判断要不要重装依赖
let currentDepsFingerprint = ''

// ─── 小工具 ──────────────────────────────────────────────────────
function say(text = '') {
  console.log(text)
}

function step(title) {
  say('')
  say(`▸ ${title}`)
}

/** 跑一个命令，输出直接透传；返回 {ok, code, out}（out 用于判断失败原因）。 */
function run(command, argv, { cwd = process.cwd(), timeout = 0, quiet = false } = {}) {
  return new Promise((resolvePromise) => {
    const child = spawn(command, argv, {
      cwd,
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
      shell: IS_WIN,
    })
    let out = ''
    const eat = (chunk) => {
      const text = String(chunk)
      out += text
      if (!quiet) process.stdout.write(text)
    }
    child.stdout.on('data', eat)
    child.stderr.on('data', eat)
    let timer = null
    if (timeout) {
      timer = setTimeout(() => {
        try { child.kill() } catch { /* ignore */ }
      }, timeout)
    }
    child.on('error', (error) => {
      if (timer) clearTimeout(timer)
      resolvePromise({ ok: false, code: -1, out: `${out}\n${error?.message || error}` })
    })
    child.on('exit', (code) => {
      if (timer) clearTimeout(timer)
      resolvePromise({ ok: code === 0, code, out })
    })
  })
}

async function hasCommand(name) {
  // 用当前工作目录探测：安装目录这时可能还没建出来
  const probe = await run(IS_WIN ? 'where' : 'which', [name], { cwd: process.cwd(), timeout: 8000, quiet: true })
  return probe.ok
}

function checkNode() {
  const [major, minor] = process.versions.node.split('.').map(Number)
  const good = major > MIN_NODE[0] || (major === MIN_NODE[0] && minor >= MIN_NODE[1])
  if (!good) {
    say(`✗ Node 版本过低：当前 v${process.versions.node}，需要 >= ${MIN_NODE.join('.')}`)
    say('  升级后再跑一次本脚本：https://nodejs.org/')
    process.exit(1)
  }
  say(`✓ Node v${process.versions.node}（${process.execPath}）`)
}

// ─── 代码：clone / 更新 / 解压 zip ──────────────────────────────
async function git(argv, cwd = repoDir, quiet = false) {
  return run('git', argv, { cwd, quiet })
}

/**
 * 带代理兜底：本机常见情况是全局 git 配了一个没启动的代理，
 * 直接 clone 会 ECONNREFUSED。失败后清掉代理再试一次，能过就过。
 */
async function gitWithProxyFallback(argv, cwd = repoDir) {
  const first = await git(argv, cwd)
  if (first.ok) return first
  if (!/proxy|ECONNREFUSED|127\.0\.0\.1|Could not resolve|Failed to connect/i.test(first.out)) return first
  say('  （第一次失败疑似代理导致，清掉代理配置重试一次）')
  return git(['-c', 'http.proxy=', '-c', 'https.proxy=', ...argv], cwd)
}

async function ensureRepo() {
  const hasGit = await hasCommand('git')
  const hasRepo = existsSync(join(repoDir, '.git'))

  if (existsSync(serverPath) && !hasRepo) {
    const previous = readManifest()
    if (!previous || previous.method !== 'zip') {
      say('')
      say(`✗ ${repoDir} 里已经有代码，但不是本工具 clone 的（没有 .git，也没有安装清单）。`)
      say('  为了不误删你自己的目录，这里直接停下。请换一个安装目录：')
      say(`    --dir <另一个空目录>`)
      process.exit(1)
    }
    step('更新代码（zip 方式）')
    say('  当前是 zip 安装，没有 .git，无法增量更新 → 重新下载一份最新代码')
    if (args.dryRun) return 'zip'
    // 不在这里删旧目录：下载/解压/换位都在 downloadZip 里做，失败能原样退回
    if (await downloadZip()) return 'zip'
    say('  ✗ 代码获取失败。原来那份代码没动，仍可继续使用。')
    process.exit(1)
  }

  if (hasRepo) {
    step('更新代码（git）')
    // 只拦「人改过的」改动：package-lock.json 和 node_modules 是上一步 npm install
    // 自己产生的，不算用户改动，否则第二次装就会永远被自己的产物挡住。
    const generated = [/^package-lock\.json$/, /^node_modules\//]
    const dirty = await git(['status', '--porcelain'], repoDir, true)
    // porcelain 每行固定是「两位状态 + 一个空格 + 路径」，所以不能 trim 之后再切片
    const changes = dirty.out.split(/\r?\n/).filter((line) => line.trim())
    const pathOf = (line) => line.slice(3).trim()
    const blocking = changes.filter((line) => !generated.some((re) => re.test(pathOf(line))))
    if (blocking.length) {
      say('  ✗ 代码目录有未提交的本地修改，为避免覆盖你的改动已停止：')
      for (const line of blocking.slice(0, 10)) say(`      ${line}`)
      say('    处理办法：cd 到代码目录执行 git stash（或 git checkout -- .）后重跑。')
      process.exit(1)
    }
    if (changes.length) {
      // 还原成上游版本，避免 pull 时因为「本地改动会被覆盖」而失败
      await git(['checkout', '--', 'package-lock.json'], repoDir, true)
      say('  （package-lock.json 有变化，是上次 npm install 产生的，已还原）')
    }
    if (args.dryRun) return 'git'
    if (args.version) {
      await git(['fetch', '--all', '--tags', '--prune'])
      const co = await git(['checkout', args.version])
      if (!co.ok) {
        say(`  ✗ 切到 ${args.version} 失败`)
        process.exit(1)
      }
    }
    // tag 上会处于 detached HEAD，没有可拉的上游，跳过 pull
    const head = await git(['rev-parse', '--abbrev-ref', 'HEAD'], repoDir, true)
    if (!args.version || head.out.trim() !== 'HEAD') {
      const pull = await gitWithProxyFallback(['pull', '--ff-only'])
      if (!pull.ok) {
        say('  ✗ 更新失败（上面的输出里有原因）。已经装好的版本仍然可用。')
        process.exit(1)
      }
    }
    say('  ✓ 已更新到最新代码')
    return 'git'
  }

  step(`获取代码（${hasGit ? 'git clone' : 'zip 下载'}）`)
  if (args.dryRun) return hasGit ? 'git' : 'zip'
  mkdirSync(installDir, { recursive: true })

  if (hasGit) {
    const cloneArgs = ['clone', '--depth', '1']
    if (args.version) cloneArgs.push('--branch', args.version)
    cloneArgs.push(REPO_URL, repoDir)
    const cloned = await gitWithProxyFallback(cloneArgs, installDir)
    if (cloned.ok) {
      say('  ✓ 已克隆仓库')
      return 'git'
    }
    // 版本写错了就别偷偷装一份 master 上去，直接把问题指出来
    if (/not found|unknown revision|did not match/i.test(cloned.out)) {
      say(`  ✗ 找不到版本 ${args.version}。可用的是 tag 或分支名，例如 --version v0.28.0 / --version master`)
      process.exit(1)
    }
    say('  git clone 失败，改用 zip 下载。')
  }

  if (args.version) say(`  ⚠ zip 下载只能拿到 master 最新代码，--version ${args.version} 这次不生效`)
  const downloaded = await downloadZip()
  if (!downloaded) {
    say('  ✗ 代码获取失败。请检查网络（或代理）后重试。')
    process.exit(1)
  }
  say('  ✓ 已下载并解压')
  return 'zip'
}

async function downloadZip() {
  const stamp = Date.now()
  const archive = join(tmpdir(), `qingshi-agent-${stamp}.zip`)
  const extractDir = join(tmpdir(), `qingshi-agent-unzip-${stamp}`)
  const staging = join(installDir, `.repo-staging-${stamp}`)
  let movedAside = ''
  try {
    say(`  下载 ${ZIP_URL}`)
    const response = await fetch(ZIP_URL, { redirect: 'follow' })
    if (!response.ok) throw new Error(`HTTP ${response.status}`)
    const buffer = Buffer.from(await response.arrayBuffer())
    writeFileSync(archive, buffer)

    // ① 先全部解到临时区，确认内容完整再动已有目录
    mkdirSync(extractDir, { recursive: true })
    const tar = IS_WIN
      ? await run('tar', ['-xf', archive, '-C', extractDir])
      : await run('unzip', ['-o', archive, '-d', extractDir])
    if (!tar.ok) throw new Error(`解压失败：${tar.out.slice(0, 200)}`)
    // zip 里有一层 qingshi-agent-master/
    const inner = readdirSync(extractDir, { withFileTypes: true }).find((d) => d.isDirectory())
    if (!inner) throw new Error('压缩包里没有目录')
    const source = join(extractDir, inner.name)
    if (!existsSync(join(source, 'server.mjs'))) throw new Error('压缩包里没有 server.mjs，像是坏包')

    // ② 拷到同盘的暂存目录（同盘改名才快）；顺手把旧 node_modules 带过去，
    //    免得每次 zip 更新都要重新装一遍依赖
    rmSync(staging, { recursive: true, force: true })
    cpSync(source, staging, { recursive: true })
    if (existsSync(join(repoDir, 'node_modules'))) {
      cpSync(join(repoDir, 'node_modules'), join(staging, 'node_modules'), { recursive: true })
    }

    // ③ 原子换位：旧目录先挪开，新目录就位后再删旧目录；
    //    中途失败就把旧的挪回去，绝不出现「旧的删了、新的没到位」。
    if (existsSync(repoDir)) {
      movedAside = `${repoDir}.old-${stamp}`
      renameSync(repoDir, movedAside)
    }
    try {
      renameSync(staging, repoDir)
    } catch (error) {
      if (movedAside) renameSync(movedAside, repoDir)
      throw error
    }
    if (movedAside) rmSync(movedAside, { recursive: true, force: true })
    return true
  } catch (error) {
    say(`  ✗ ${error?.message || error}`)
    // 收尾：暂存区清掉；如果旧目录还躺在 .old-* 里，挪回来
    rmSync(staging, { recursive: true, force: true })
    if (movedAside && existsSync(movedAside) && !existsSync(repoDir)) {
      try {
        renameSync(movedAside, repoDir)
        say('  已还原原有代码目录，安装目录没有被破坏。')
      } catch {
        say(`  ⚠ 原有代码目录在 ${movedAside}，需要手动改回 repo。`)
      }
    }
    return false
  } finally {
    rmSync(archive, { force: true })
    rmSync(extractDir, { recursive: true, force: true })
  }
}

// ─── 依赖 ────────────────────────────────────────────────────────
function depsReady() {
  for (const name of ['@modelcontextprotocol/sdk', 'zod']) {
    if (!existsSync(join(repoDir, 'node_modules', ...name.split('/')))) return false
  }
  return true
}

/**
 * 依赖声明的指纹：只对 dependencies 排序后取哈希。
 * 用途：以后新增依赖时，光看 node_modules 里旧的两个包是否还在会误判成「装过了」，
 * 于是新代码启动就缺包。指纹变了就重装，不变就跳过。
 */
function depsFingerprint() {
  try {
    const pkg = JSON.parse(readFileSync(join(repoDir, 'package.json'), 'utf8'))
    const deps = pkg.dependencies || {}
    const text = Object.keys(deps).sort().map((key) => `${key}@${deps[key]}`).join('\n')
    return createHash('sha256').update(text).digest('hex').slice(0, 16)
  } catch {
    return ''
  }
}

async function installDeps(method, previous) {
  step('安装依赖')
  const fingerprint = depsFingerprint()
  const changed = Boolean(previous?.depsFingerprint && fingerprint && previous.depsFingerprint !== fingerprint)
  currentDepsFingerprint = fingerprint

  if (args.skipDeps) {
    say('  已跳过（--skip-deps）')
    return
  }
  if (depsReady() && !changed) {
    say(method === 'git' ? '  ✓ 依赖已存在且声明没变，跳过' : '  ✓ 依赖已存在')
    return
  }
  if (changed) say('  package.json 的依赖声明有变化，重新安装一次依赖')
  if (args.dryRun) return
  const npm = IS_WIN ? 'npm.cmd' : 'npm'
  // --omit=dev：不装 devDependencies，装得更快、体积更小
  const result = await run(npm, ['install', '--omit=dev', '--no-audit', '--no-fund'], { cwd: repoDir })
  if (result.ok) {
    say('  ✓ 依赖装好了')
    return
  }
  say('')
  say('  ✗ npm 安装失败。常见原因和处理：')
  say('    1. 网络/代理：npm config get proxy 看看，必要时执行')
  say('        npm config delete proxy && npm config delete https-proxy')
  say('    2. 换镜像：npm config set registry https://registry.npmmirror.com')
  say('    3. 装好后再重跑本脚本（会自动跳过已完成的步骤）')
  if (depsReady()) say('    现有依赖没有被动过，已装好的插件仍然可以启动。')
  process.exit(1)
}

// ─── 客户端配置 ──────────────────────────────────────────────────
async function configureClients() {
  if (args.noClients) {
    step('接入客户端')
    say('  已跳过（--no-clients）。要手动接的话，把下面的片段放进客户端的 mcp.json：')
    say('')
    say(JSON.stringify({ mcpServers: { qingshi: buildEntry({ nodePath: process.execPath, serverPath, home: args.home }) } }, null, 2))
    return []
  }

  step('接入客户端')
  const clients = await detectClients()
  const targets = clients.filter((client) => {
    if (args.clientsSet) return args.clients.includes(client.id)
    // 默认只写「这个客户端确实装着」的配置；明确 --client 才强制
    return client.installed || client.hasFile
  })

  if (!targets.length) {
    say('  没有探测到已知客户端。跑完后按 README「接入客户端」手动把 qingshi 加进去。')
    return []
  }

  const records = []
  for (const client of targets) {
    if (!client.ok) {
      say(`  ⚠ ${client.label} 的配置不是合法 JSON，已跳过：${client.error}`)
      continue
    }
    if (args.dryRun) {
      say(`  将写入 ${client.label}：${client.file}${client.hasQingshi ? '（已有 qingshi，会更新）' : '（新增）'}`)
      continue
    }

    // 保留用户自己加过的其它环境变量，只覆盖 QINGSHI_HOME 这一项
    const entry = buildEntry({
      nodePath: process.execPath,
      serverPath,
      home: args.home,
      withType: client.id === 'workbuddy',
    })
    if (client.current?.env && typeof client.current.env === 'object') {
      entry.env = { ...client.current.env, ...(entry.env || {}) }
    }

    try {
      const result = await upsertQingshi(client, entry)
      const label = { added: '新增', updated: '更新', unchanged: '未变' }[result.action] || result.action
      say(`  ✓ ${client.label}：${label}${result.backup ? `；备份 ${result.backup}` : ''}`)
      if (result.action !== 'unchanged') {
        records.push({
          client: client.id,
          label: client.label,
          file: client.file,
          action: result.action,
          backup: result.backup,
          previous: result.previous,
          // 记下「我们写进去的那一份」，卸载时用来判断用户后来有没有改过
          written: result.written,
        })
      }
    } catch (error) {
      say(`  ✗ ${client.label}：${error?.message || error}`)
    }
  }

  return records
}

// ─── DSH ─────────────────────────────────────────────────────────
async function configureDsh() {
  if (args.noDsh) return null
  const profilesDir = join(homedir(), '.dsh', 'profiles')
  const profiles = existsSync(profilesDir)
    ? readdirSync(profilesDir, { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => d.name)
    : []

  step('DeepSeek Harness（DSH）')
  if (!profiles.length) {
    say('  本机没有 DSH profile，跳过。')
    say('  以后要用 DSH 的话，先装 DSH，再执行：')
    say(`    npx -y @deepseek-ai/dsh plugin --profile <profile> add git+${REPO_URL}`)
    return null
  }

  const target = args.dsh || ''
  if (!target) {
    say(`  检测到 profile：${profiles.join('、')}`)
    say('  本轮没有自动改动 DSH。要接入请执行（把 <profile> 换成上面任意一个）：')
    say(`    npx -y @deepseek-ai/dsh plugin --profile <profile> add git+${REPO_URL}`)
    say('  或者下次重跑安装时加：--dsh ' + profiles[0])
    return null
  }

  if (!profiles.includes(target)) {
    say(`  ⚠ 没有叫 ${target} 的 profile，现有：${profiles.join('、')}`)
    return null
  }
  if (args.dryRun) {
    say(`  将执行：npx -y @deepseek-ai/dsh plugin --profile ${target} add git+${REPO_URL}`)
    return null
  }

  say(`  正在把插件装进 DSH profile「${target}」（首次会下载 DSH，可能要等一会）`)
  const result = await run('npx', ['-y', '@deepseek-ai/dsh', 'plugin', '--profile', target, 'add', `git+${REPO_URL}`], { timeout: 300000 })
  if (!result.ok) {
    say('  ✗ DSH 安装失败。可以手动执行上面那条命令看详细报错；')
    say('    也可以直接改 ~/.dsh/profiles/' + target + '/cordis.patch.yml（README 里有片段）。')
    return null
  }
  say('  ✓ DSH 已接入，验证：npx -y @deepseek-ai/dsh --profile ' + target + ' --dump-config')
  return { profile: target, action: 'added' }
}

// ─── manifest ────────────────────────────────────────────────────
function readManifest() {
  try {
    // 去掉 BOM：Windows 上手工编辑过清单时容易带上
    return JSON.parse(readFileSync(manifestPath, 'utf8').replace(/^\uFEFF/, ''))
  } catch {
    return null
  }
}

function writeManifest(previous, method, configs, dsh) {
  const merged = [...(previous?.configs || [])]
  for (const record of configs) {
    const index = merged.findIndex((c) => c.file === record.file)
    if (index >= 0) {
      // 重复安装时保留「第一次安装前」的状态，卸载才能把配置真正还原到你最初的样子；
      // 备份路径用最新这次的（快照最贴近当下）。
      const old = merged[index]
      merged[index] = { ...record, action: old.action, previous: old.previous }
    } else {
      merged.push(record)
    }
  }
  const manifest = {
    installer: 'qingshi-agent-install',
    manifestVersion: 1,
    installedAt: new Date().toISOString(),
    installDir,
    repoDir,
    serverPath,
    nodePath: process.execPath,
    method,
    depsFingerprint: currentDepsFingerprint,
    qingshiHome: args.home || '',
    version: args.version || '',
    configs: merged,
    dsh: dsh || previous?.dsh || null,
  }
  writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`, 'utf8')
  return manifest
}

// ─── 主流程 ──────────────────────────────────────────────────────
async function main() {
  say('青史 Agent 安装器')
  say('─'.repeat(56))
  say(`安装目录：${installDir}`)
  say(`代码目录：${repoDir}`)
  if (args.home) say(`凭证目录：${args.home}（会写进客户端配置的 QINGSHI_HOME）`)
  if (args.dryRun) say('模式：演练（--dry-run，不会改动任何文件）')
  say('')
  checkNode()

  const previous = readManifest()
  const method = await ensureRepo()

  if (!args.dryRun && !existsSync(serverPath)) {
    say(`✗ 代码目录不完整，找不到 ${serverPath}`)
    process.exit(1)
  }

  await installDeps(method, previous)
  const configs = await configureClients()
  const dsh = await configureDsh()

  if (args.dryRun) {
    say('')
    say('演练结束，没有改动任何文件。去掉 --dry-run 就会真的执行。')
    return
  }

  writeManifest(previous, method, configs, dsh)

  step('自检')
  const doctor = await run(process.execPath, [join(repoDir, 'scripts', 'doctor.mjs')], { cwd: repoDir, timeout: 120000 })

  say('')
  say('─'.repeat(56))
  say('安装完成。接下来：')
  say('  1. 重启你的 AI 客户端（Trae / Cursor / Claude Desktop / WorkBuddy / DSH），让新配置生效')
  say('  2. 在对话里说「登录青史」，按提示完成登录')
  say('  3. 说「我是谁？」验证一下')
  say('')
  say(`以后想升级：node "${join(repoDir, 'scripts', 'install.mjs')}"`)
  say(`想卸载：  node "${join(repoDir, 'scripts', 'uninstall.mjs')}"`)
  say(`出问题：  node "${join(repoDir, 'scripts', 'doctor.mjs')}"`)
  if (!doctor.ok) say('（自检里还有失败项，建议先按上面的提示处理）')
}

main().catch((error) => {
  say(`✗ 安装中断：${error?.message || error}`)
  process.exit(1)
})
