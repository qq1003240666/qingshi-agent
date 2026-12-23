#!/usr/bin/env node
// 工具清单快照：用真实的 MCP 握手把 67 个工具的名字、描述、schema 拉出来存成 JSON。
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
//       不会碰你本机的 auth.json。握手实现见 scripts/lib/handshake.mjs（doctor 共用）。
import { readFile, writeFile } from 'node:fs/promises'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { diffTools, listTools, normalizeTool } from './lib/handshake.mjs'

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

const args = parseArgs(process.argv.slice(2))
const { tools } = await listTools({ serverPath })
const normalized = tools.map(normalizeTool)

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
