#!/usr/bin/env node
// 青史 Agent 卸载脚本。
//
// 只做「装的时候改过的东西」的逆向操作——依据是安装时写下的 install.json：
//   装的时候改过哪些配置文件、原来的值是什么、备份在哪。
// 所以：别人（或你自己）后来手动加进客户端的 qingshi 配置不会被误删，
//       其它 server 的配置一个字都不会动。
//
// 用法：
//   node scripts/uninstall.mjs               撤销客户端配置，代码目录保留
//   node scripts/uninstall.mjs --purge       连代码目录一起删掉
//   node scripts/uninstall.mjs --purge --purge-credentials
//                                            再把登录凭证（auth.json）也删掉
//   node scripts/uninstall.mjs --dry-run     只打印会做什么
//   node scripts/uninstall.mjs --force       配置在安装后被改过也强制回滚（默认跳过，不覆盖你的修改）
import { existsSync, readFileSync, rmSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { clientCandidates, restoreQingshi } from './lib/clients.mjs'
import { defaultHomeDir } from '../lib/paths.js'

const here = dirname(fileURLToPath(import.meta.url))
const defaultInstallDir = resolve(here, '..', '..')

function parseArgs(argv) {
  const out = { dir: '', purge: false, purgeCredentials: false, dryRun: false, force: false }
  for (let i = 0; i < argv.length; i += 1) {
    const key = argv[i]
    if (key === '--dir') out.dir = argv[(i += 1)] || ''
    else if (key === '--purge') out.purge = true
    else if (key === '--purge-credentials') out.purgeCredentials = true
    else if (key === '--dry-run') out.dryRun = true
    else if (key === '--force') out.force = true
  }
  return out
}

const args = parseArgs(process.argv.slice(2))
const installDir = args.dir ? resolve(args.dir) : defaultInstallDir
const manifestPath = join(installDir, 'install.json')

function say(text = '') {
  console.log(text)
}

function readManifest() {
  try {
    return JSON.parse(readFileSync(manifestPath, 'utf8'))
  } catch {
    return null
  }
}

/** manifest 里记的是文件路径，用它反查现在该按哪个客户端的规则改。 */
function clientByFile(file) {
  const known = clientCandidates().find((c) => resolve(c.file) === resolve(file))
  if (known) return known
  return { id: 'unknown', label: file, file, kind: 'json', detect: dirname(file) }
}

async function main() {
  say('青史 Agent 卸载')
  say('─'.repeat(56))
  say(`安装目录：${installDir}`)

  const manifest = readManifest()
  if (!manifest) {
    say('')
    say(`没找到安装清单 ${manifestPath}。`)
    say('说明这份代码不是用安装脚本装的（或者清单已被删）。')
    say('这种情况下请手动删除客户端的 mcp.json 里的 "qingshi" 那一项，再删掉代码目录。')
    say('')
    say('各客户端的配置文件位置：')
    for (const client of clientCandidates()) say(`  ${client.label}: ${client.file}`)
    process.exit(1)
  }

  const records = Array.isArray(manifest.configs) ? manifest.configs : []
  // 因为「配置被改过」「JSON 已损坏」等原因没能回滚的，记下来：
  // 这些客户端里还留着指向代码目录的 qingshi，代码目录要是删了就会变成启动不了的服务。
  const skipped = []
  say(`安装时间：${manifest.installedAt || '未知'}`)
  say(`代码目录：${manifest.repoDir || '未知'}`)
  say('')

  if (!records.length) {
    say('客户端配置：安装时没有改动过任何客户端配置（当时用了 --no-clients）。')
  } else {
    say(`客户端配置（${records.length} 处）：`)
    for (const record of records) {
      const client = clientByFile(record.file)
      if (!existsSync(record.file)) {
        say(`  - ${record.label || client.label}：配置文件已不存在，跳过`)
        continue
      }
      if (args.dryRun) {
        say(`  - ${client.label}：将 ${record.action === 'added' ? '删除 qingshi 键' : '还原安装前的值'}`)
        continue
      }
      try {
        const result = await restoreQingshi(client, record, { force: args.force })
        if (result.action === 'restored') {
          say(`  ✓ ${client.label}：已${record.action === 'added' ? '删除 qingshi 键' : '还原安装前的值'}；本次备份 ${result.backup}`)
        } else {
          say(`  - ${client.label}：跳过（${result.reason}）`)
          skipped.push({ label: client.label, reason: result.reason })
        }
      } catch (error) {
        say(`  ✗ ${client.label}：${error?.message || error}`)
        skipped.push({ label: client.label, reason: error?.message || String(error) })
      }
    }
  }

  // DSH 的安装是 DSH 自己管的，脚本不猜它的移除命令，只把方法说清楚
  if (manifest.dsh?.profile) {
    say('')
    say(`DeepSeek Harness：安装时用过 profile「${manifest.dsh.profile}」`)
    say('  它由 DSH 自己管理，请用 DSH 的插件移除命令处理；')
    say(`  也可以编辑 ~/.dsh/profiles/${manifest.dsh.profile}/cordis.patch.yml 删掉 qingshi 那一段。`)
  }

  say('')
  if (args.purge && skipped.length && !args.force) {
    // 留着指向代码目录的配置，又把代码删了 = 客户端里多一个永远启动不了的服务。
    say('✗ 已停止删除代码目录：下面这些客户端配置没能回滚，')
    say('  它们仍然指向这个代码目录，删掉代码会让客户端里出现一个启动不了的服务：')
    for (const row of skipped) say(`    · ${row.label}：${row.reason}`)
    say('')
    say('  三选一：')
    say('    1. 先按提示修好这些配置，再重跑卸载（推荐）')
    say('    2. 加 --force：强制删代码目录（会留下失效配置）')
    say('    3. 不加 --purge：只回滚配置，代码目录留着')
    process.exit(1)
  }
  if (args.purge) {
    if (args.dryRun) {
      say(`将删除代码目录：${installDir}`)
    } else {
      rmSync(installDir, { recursive: true, force: true })
      say(`✓ 已删除代码目录：${installDir}`)
    }
  } else {
    say(`代码目录保留在：${installDir}`)
    say('  想连代码一起删：重跑一次并加 --purge')
  }

  const credentialsDir = String(manifest.qingshiHome || '').trim() || defaultHomeDir()
  const authFile = join(credentialsDir, 'auth.json')
  if (existsSync(authFile)) {
    if (args.purgeCredentials) {
      if (args.dryRun) {
        say(`将删除登录凭证：${authFile}`)
      } else {
        rmSync(authFile, { force: true })
        say(`✓ 已删除登录凭证：${authFile}`)
      }
    } else {
      say('')
      say(`登录凭证还在：${authFile}`)
      say('  下次重装不用重新登录。不想留着就加 --purge-credentials，或手动删掉这个文件。')
    }
  }

  say('')
  say('─'.repeat(56))
  say('完成。请重启 AI 客户端，让它重新读取配置。')
  if (records.length && !args.dryRun)
    say('如果上面有「被改过」而跳过的，说明那份配置在安装后你又动过；确要回滚就加 --force 再跑一次。')
  if (records.length && !args.dryRun) say('如果客户端里还能看到青史，检查一下是不是还有别的配置文件（README 列了常见位置）。')
}

main().catch((error) => {
  say(`✗ 卸载中断：${error?.message || error}`)
  process.exit(1)
})
