#!/usr/bin/env node
// 发布前把 cordis.patch.yml 里的版本号对齐 package.json。
// 由 npm run prepare:dsh 或 prepack / publish 自动执行。
import { readFile, writeFile } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const pkg = JSON.parse(await readFile(join(ROOT, 'package.json'), 'utf8'))
const patchPath = join(ROOT, 'cordis.patch.yml')
const patch = await readFile(patchPath, 'utf8')
const next = patch.replace(/qingshi-agent-v2@[^\s'"]+/g, `qingshi-agent-v2@${pkg.version}`)

if (next !== patch) {
  await writeFile(patchPath, next)
  console.log(`✓ cordis.patch.yml 已对齐版本 ${pkg.version}`)
} else {
  console.log(`✓ cordis.patch.yml 版本已是 ${pkg.version}`)
}
