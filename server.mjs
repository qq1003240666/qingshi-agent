#!/usr/bin/env node
// 青史 AI Agent v2 — MCP stdio server
//
// 设计：
//   1. 纯 stdio，不保留 DSH / CLI / electron shell
//   2. 薄 MCP 层：只做参数转译 + 鉴权 + 格式化
//   3. 业务全调后端纯接口（api.iyouwc.cn）
//   4. ❌ 绝对不能调后端 /ai/* 接口（青灵助手专用，内部 LLM）
//
// 依赖：@modelcontextprotocol/sdk
//   npm install @modelcontextprotocol/sdk
//
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js'
import { z } from 'zod'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { tmpdir } from 'node:os'

import { createRequest } from './lib/request.js'
import { createWorkspace, defaultWorkspaceDir } from './lib/workspace.js'
import { openInWindow } from './lib/open-browser.js'
import { EVENT_TAGS, EVENT_TAG_COUNT, validateEventTag, normalizeEventTag, formatTagListForAI } from './lib/event-tags.js'
import { startLoginServer } from './lib/login-server.js'
import {
  newState,
  saveState,
  loadState,
  latestSessionId,
  importFromPaths,
  importDownloadedFiles,
  applyPlan,
  optimizeCopies,
  toolsStatus,
  installTools,
  cleanupSession,
  cleanupStaleSessions,
  buildTimeClusters,
  previewPathOf,
  sessionDir,
} from './lib/local-import.js'
import { ensurePreviewServer, stopPreviewServer } from './lib/preview-server.js'
import { commitImport } from './lib/import-commit.js'
import { reverseGeocode, reverseGeocodeEnabled, placeKey } from './lib/geocode.js'
import { makeThumbnail } from './lib/thumbnail.js'
import { createUploader } from './lib/upload.js'

// ─── 配置 ────────────────────────────────────────────────────────
const API_BASE = process.env.QINGSHI_API_BASE || 'https://api.iyouwc.cn'
const H5_BASE = process.env.QINGSHI_H5_BASE || 'https://qingshi.iyouwc.cn'
const CLIENT_PLATFORM = 'plugin'
// 版本号只保留一处来源：package.json，避免运行时与包版本不一致
// 读之前去掉 BOM：Windows 上不少编辑器会把 package.json 存成带 BOM 的 UTF-8，
// 而 JSON.parse 遇到 BOM 会直接抛错，静默退化成 0.0.0（doctor / qingshi_ping 都会显示错的版本）。
const VERSION = (() => {
  try {
    const raw = readFileSync(new URL('./package.json', import.meta.url), 'utf8').replace(/^\uFEFF/, '')
    return JSON.parse(raw).version || '0.0.0'
  } catch {
    return '0.0.0'
  }
})()

// ─── 基础设施 ────────────────────────────────────────────────────
const logger = (msg) => {
  // MCP stdio server 只能往 stderr 打日志（stdout 是 JSON-RPC）
  console.error(`[qingshi-v2] ${msg}`)
}

const WORKSPACE_DIR = process.env.QINGSHI_HOME || defaultWorkspaceDir()
logger(`工作区目录：${WORKSPACE_DIR}`)

const workspace = createWorkspace(WORKSPACE_DIR)

const request = createRequest({
  apiBaseUrl: API_BASE,
  workspace,
  clientPlatform: CLIENT_PLATFORM,
  timeoutMs: 30000,
  logger,
})

// ─── Server 实例 ──────────────────────────────────────────────────
const server = new McpServer({
  name: 'qingshi-mcp-v2',
  version: VERSION,
  description: '青史 AI Agent v2 · MCP stdio server',
}, {
  instructions: [
    '青史工具的返回值里出现的 uid、event_id、org_id、session_id、message_id 等标识，',
    '仅供你内部调用后续工具使用。默认不要把任何 ID 展示给用户，除非用户明确询问。',
    '面向用户时请用姓名、亲属关系、组织名、日期、事件标题等自然语言描述。',
    '当用户用姓名或备注提到某个人时，先用 qingshi_manageable_list / qingshi_friend_list / qingshi_search_user 把称呼解析成 uid；',
    '只有问题确实需要时才拉取该人的资料或生涯，不要为闲聊批量获取隐私数据；同名或同备注有多个候选时，先列出来让用户确认。',
    '不确定该用哪个工具、或不确定调用顺序时，先调 qingshi_guide 看对应主题，不要靠试错。',
  ].join(''),
})

// 注册计数：启动日志里的工具数量按实际注册数打印，避免写死数字后再次对不上
let registeredToolCount = 0
const registerTool = server.tool.bind(server)

// ─── 工具操作性质（MCP annotations）──────────────────────────────
// 目的：让宿主 AI 调用之前就知道「这个工具会不会改数据、能不能重试」，不用从工具名猜。
// 三档与 AGENT_GUIDE.md「工具的操作性质（只读 / 可写 / 不可逆）」一一对应：
//   readonly     只读：不写后端、不改本机业务数据
//   write        可写：会改数据（多数要 confirm=true），但重复调用可以收拾
//   irreversible 不可逆：删除 / 审批 / 邀请 / 换二维码，做完没有撤回入口
// 分类按工具的实际行为定，不按名字。**新增工具时必须归到某一档**：三个集合都没登记时
// 默认按 write 处理（宁可让 AI 多问一句，也不要让它以为删除是只读）。
const READONLY_TOOLS = new Set([
  // 连通 / 指南 / 参考
  'qingshi_ping', 'qingshi_event_tags', 'qingshi_guide',
  // 身份与族谱（读）
  'qingshi_me', 'qingshi_profile', 'qingshi_family_all', 'qingshi_kinship',
  'qingshi_manageable_list', 'qingshi_manageable_user_detail',
  // 生涯（读）与本地打开
  'qingshi_career_list', 'qingshi_career_detail',
  'qingshi_org_career_list', 'qingshi_org_career_detail',
  'qingshi_open_event', 'qingshi_open_page',
  // 组织（读）
  'qingshi_org_list', 'qingshi_org_tree', 'qingshi_org_branch', 'qingshi_org_discover',
  // 照片整理（读）：状态、看缩略图、查同期事件
  'qingshi_import_status', 'qingshi_import_view_images', 'qingshi_import_existing_events',
  // 时光胶囊 / 消息 / 好友 / 分享 / 评论（读）
  'qingshi_time_capsule_list', 'qingshi_time_capsule_detail',
  'qingshi_message_list', 'qingshi_message_unread_count', 'qingshi_message_detail',
  'qingshi_friend_list', 'qingshi_search_user', 'qingshi_share_list', 'qingshi_event_comments',
])

const IRREVERSIBLE_TOOLS = new Set([
  'qingshi_family_remove',        // 移除家庭成员
  'qingshi_family_replace_qr',    // 换邀请码，旧码立即失效
  'qingshi_org_remove_member',    // 移除组织成员
  'qingshi_event_delete',         // 删除事件，不可恢复
  'qingshi_event_comment_delete', // 删除评论
  'qingshi_event_invite',         // 共同经历邀请，发出后不能撤回
  'qingshi_time_capsule_delete',  // 删除胶囊，连媒体一起清
  'qingshi_message_approve',      // 审批同意 / 拒绝，真实改变关系
  'qingshi_friend_remove',        // 取消关注，分组和备注一起没
])

// openWorldHint 统一为 true：所有工具都会触达本机之外的状态（青史后端、对象存储、
// 或宿主 AI）。idempotentHint 只对只读工具置 true —— 读两次结果一样。
const ANNOTATION_SETS = {
  readonly: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
  write: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
  irreversible: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
}

function toolAnnotations(name) {
  if (READONLY_TOOLS.has(name)) return ANNOTATION_SETS.readonly
  if (IRREVERSIBLE_TOOLS.has(name)) return ANNOTATION_SETS.irreversible
  return name.startsWith('qingshi_') ? ANNOTATION_SETS.write : undefined
}

server.tool = (...args) => {
  registeredToolCount += 1
  // 在这一处统一补 annotations：67 个工具逐个手写容易漏，也容易和文档各说一套
  if (args.length === 4 && typeof args[0] === 'string') {
    const [name, description, paramsSchema, cb] = args
    const annotations = toolAnnotations(name)
    if (annotations) return registerTool(name, description, paramsSchema, annotations, cb)
  }
  return registerTool(...args)
}

// ══════════════════════════════════════════════════════════════════
// Phase 1：连通性 + eventTag 参考
// ══════════════════════════════════════════════════════════════════

server.tool(
  'qingshi_ping',
  '连通性测试。返回服务器状态、API 地址、登录状态。',
  {},
  async () => {
    const info = await workspace.info().catch(() => ({}))
    let atMinutes = null
    try {
      const at = await workspace.getAccessToken()
      if (at) {
        const part = String(at).split('.')[1]
        if (part) {
          const exp = JSON.parse(Buffer.from(part.replace(/-/g, '+').replace(/_/g, '/'), 'base64').toString('utf8')).exp
          if (exp) atMinutes = Math.round((exp * 1000 - Date.now()) / 60000)
        }
      }
    } catch {}
    const tokenText = atMinutes === null
      ? '未知'
      : atMinutes <= 0
        ? '已过期，请调 qingshi_login 重新登录'
        : atMinutes >= 60
          ? `${Math.floor(atMinutes / 60)} 小时 ${atMinutes % 60} 分钟`
          : `${atMinutes} 分钟`
    return {
      content: [{
        type: 'text',
        text: [
          `✅ agent-v2 运行中`,
          `版本：${VERSION}`,
          `API：${API_BASE}`,
          `登录状态：${info.uid ? '已登录' : '未登录，请先调 qingshi_login'}`,
          `access_token 剩余：${tokenText}`,
          `工作区：${info.dir || WORKSPACE_DIR}`,
        ].join('\n')
      }]
    }
  }
)

server.tool(
  'qingshi_event_tags',
  `获取完整的 eventTag 列表（${EVENT_TAG_COUNT} 个）。所有涉及 eventTag 的工具都必须从这里选，不能自己想。`,
  {},
  async () => {
    return {
      content: [{
        type: 'text',
        text: [
          `🔴 eventTag 权威来源：前端 useCareerDisplay.js`,
          `共 ${EVENT_TAGS.length} 个，MCP agent 必须从这里选，传不在列表里的值后端会 400：`,
          '',
          formatTagListForAI(),
          '',
          `常用场景参考：`,
          `  旅行 → travel`,
          `  生日聚会 → birthday / party`,
          `  工作变动/退休 → work`,
          `  读书/上学 → study`,
          `  获奖 → achievement`,
          `  疫情/挫折 → challenge`,
          `  搬家/转折 → turning_point`,
          `  公司成立/里程碑 → record（没有组织专用 tag！只能用通用的）`,
          `  团队变动 → work / family`,
          `  王朝建立/更替 → era / politics`,
          `  变法、改革、政策 → politics`,
          `  战争、战役（如安史之乱） → war`,
          `  和谈、盟约、遣使 → diplomacy`,
          `  发明、重大工程（如都江堰） → science`,
          `  著书、思想传播（如《史记》成书） → culture`,
          `  商贸、农业、货币 → economy`,
          `  灾害、疫病、迁徙、教育医疗 → society`,
          `  亲人去世 → death`,
          `  🔴 上面 9 个是「时代/公共事件」类，别拿个人情绪去套：安史之乱是 war，不是 sad`,
        ].join('\n')
      }]
    }
  }
)

// ─── 3. qingshi_guide（按主题读取 AGENT_GUIDE.md）─────────────────
// 唯一事实来源是仓库里的 AGENT_GUIDE.md：这里只做「按标题切章节」，
// 不在代码里再抄一份说明，避免文档和代码各说一套。
const GUIDE_TOPICS = {
  start: '快速上手',
  workflow: '按任务的工作流',
  identity: '称呼与身份',
  family: '族谱与关系',
  'career-read': '生涯：读',
  'career-write': '生涯：写 / 改 / 删',
  org: '组织',
  photo: '照片整理',
  message: '消息与审批',
  social: '好友与分享',
  capsule: '时光胶囊',
  error: '失败处理',
  privacy: '内部标识与隐私',
}

function readGuideSections() {
  let text = ''
  try {
    text = readFileSync(new URL('./AGENT_GUIDE.md', import.meta.url), 'utf8')
  } catch {
    return null
  }
  const map = new Map()
  const parts = text.split(/\r?\n## /)
  for (let i = 1; i < parts.length; i += 1) {
    const part = parts[i]
    const breakAt = part.indexOf('\n')
    const heading = (breakAt === -1 ? part : part.slice(0, breakAt)).trim()
    if (heading) map.set(heading, part.trim())
  }
  return map
}

server.tool(
  'qingshi_guide',
  `读取青史 Agent 使用指南（怎么选工具、按什么顺序调、什么必须先问用户）。

不传 topic：返回主题目录。
传 topic：返回该章节原文。

装不下或不确定该用哪个工具时先看对应主题，比逐个试错更快：
  start=整体原则  workflow=按任务的工作流（含只读/可写/不可逆分类，推荐先看）
  identity=人名/昵称/备注怎么解析成 uid
  family=族谱  career-read=查生涯  career-write=写/改/删生涯
  org=组织  photo=照片整理全流程  message=消息与审批
  social=好友与分享  capsule=时光胶囊  error=失败与重试  privacy=内部标识与隐私`,
  {
    topic: z.string().optional().describe('主题名，见工具描述；不传=先看目录'),
  },
  async ({ topic }) => {
    const sections = readGuideSections()
    if (!sections) {
      return { content: [{ type: 'text', text: '🔴 找不到 AGENT_GUIDE.md（安装包可能不完整），请重新安装或从仓库获取。' }] }
    }
    const key = String(topic || '').trim().toLowerCase()
    const catalog = Object.entries(GUIDE_TOPICS).map(([name, heading]) => `  ${name} ── ${heading}`).join('\n')
    if (!key) {
      return { content: [{ type: 'text', text: `📖 青史 Agent 使用指南（按主题取）\n\n${catalog}\n\n调用示例：qingshi_guide({ topic: "photo" })` }] }
    }
    const heading = GUIDE_TOPICS[key]
    const body = heading ? sections.get(heading) : ''
    if (!body) {
      return { content: [{ type: 'text', text: `⚠️ 没有主题「${key}」。可用主题：\n\n${catalog}` }] }
    }
    return { content: [{ type: 'text', text: `## ${body}` }] }
  }
)

// ══════════════════════════════════════════════════════════════════
// Phase 2：登录 + 身份 + 族谱 + 资料（8 个工具）
// ══════════════════════════════════════════════════════════════════

// ─── 辅助：统一错误格式化 ───────────────────────────────────────
function fmtError(result, fallback = '请求失败') {
  if (!result || result.code === 200) return null
  const msg = result.message || fallback
  if (result.code === 401) return `🔴 ${msg}（access_token 失效，请先调 qingshi_login 重新登录）`
  if (result.code === 403) return `🔴 ${msg}（你没有权限执行这个操作）`
  if (result.code === 404) return `🔴 ${msg}（找不到目标资源）`
  return `⚠️ ${msg}`
}

function fmtData(result) {
  if (!result || result.code !== 200) return null
  const data = result.data
  if (data === undefined || data === null) return result
  // 部分接口把业务字段（如 event_list / career_list）放在顶层，data 只是空对象，
  // 此时回退到顶层，否则调用方会读到空列表。
  if (typeof data === 'object' && !Array.isArray(data) && Object.keys(data).length === 0) {
    return result
  }
  return data
}

// ─── 辅助：面向用户的自然语言输出 ─────────────────────────────────
// uid / event_id 等内部标识默认不展示给用户，只放在末尾「内部标识」块里给宿主 AI 调后续工具用。
async function fetchProfiles(uids) {
  const unique = Array.from(new Set((uids || []).filter(Boolean).map(String)))
  if (!unique.length) return new Map()
  const profileMap = new Map()
  // /get_userinfos 单次最多返回 100 个昵称，超过会静默截断，必须分批查
  for (let i = 0; i < unique.length; i += 100) {
    const chunk = unique.slice(i, i + 100)
    const res = await request.httpRequest('/get_userinfos', { uids: chunk })
    if (!res || res.code !== 200) continue
    const d = fmtData(res) || {}
    const items = Array.isArray(d.items) ? d.items : (Array.isArray(d) ? d : [])
    for (const it of items) profileMap.set(String(it.uid), it)
  }
  return profileMap
}

function personLabel(profiles, uid) {
  if (!uid) return '未记录'
  const p = profiles.get(String(uid)) || {}
  const name = p.nickname || '（姓名未知）'
  const bits = []
  if (p.gender === 1) bits.push('男')
  else if (p.gender === 2) bits.push('女')
  if (p.birthday) bits.push(p.birthday)
  return bits.length ? `${name}（${bits.join('，')}）` : name
}

function internalBlock(pairs) {
  const rows = (pairs || []).filter(row => row && row[1])
  if (!rows.length) return ''
  return '〔内部标识 · 仅供你调用后续工具，默认不要展示给用户〕\n' +
    rows.map(([k, v]) => `  ${k}：${v}`).join('\n')
}

function parseQrBase64(raw) {
  const value = String(raw || '').trim()
  if (!value) return null
  const matched = value.match(/^data:([^;]+);base64,(.*)$/)
  const mimeType = matched ? matched[1] : 'image/png'
  const base64 = (matched ? matched[2] : value).replace(/\s+/g, '')
  if (base64.length <= 100) return null
  return { mimeType, base64 }
}

// 把后端返回的 base64 二维码转成 MCP image content，宿主可直接渲染给用户扫码。
// 后端同时返回两张：
//   qr_code_base64    微信小程序码（扫码直接进小程序）
//   h5_qrcode_base64  H5 二维码（扫码打开网页版）
function qrContentBlocks(data, textLines) {
  const blocks = [{ type: 'text', text: (textLines || []).filter(Boolean).join('\n') }]
  const pushQr = (raw, label) => {
    const qr = parseQrBase64(raw)
    if (!qr) return
    blocks.push({ type: 'text', text: label })
    blocks.push({ type: 'image', data: qr.base64, mimeType: qr.mimeType })
  }
  pushQr(data?.qr_code_base64, '【微信小程序码】（推荐微信扫码）')
  pushQr(data?.h5_qrcode_base64, '【H5 二维码】（其他平台扫码）')
  return blocks
}

// 生成包含「小程序码 + H5 码」的本地 HTML 预览页，并用默认浏览器打开。
// 原因：部分 MCP 宿主不渲染 image content，只能靠本地预览页可靠展示。
async function saveAndOpenQrPreview(data, baseName, extraText = '') {
  const items = [
    ['wechat', data?.qr_code_base64, '微信小程序码（推荐微信扫码）'],
    ['h5', data?.h5_qrcode_base64, 'H5 二维码（其他平台扫码）'],
  ].map(([key, raw, label]) => ({ key, label, qr: parseQrBase64(raw) })).filter(item => item.qr)
  if (!items.length) return { opened: false, reason: 'no-qr' }

  try {
    // 用户要求：base64 → 本地临时目录图片，便于直接在对话里显示
    const dir = join(tmpdir(), 'qingshi-qrcodes')
    await mkdir(dir, { recursive: true })
    const safeName = String(baseName || `qr-${Date.now()}`).replace(/[^\w.-]/g, '_')

    // 1) 逐张写成本地 PNG
    const saved = []
    for (const item of items) {
      const pngFile = join(dir, `${safeName}-${item.key}.png`)
      await writeFile(pngFile, Buffer.from(item.qr.base64, 'base64'))
      saved.push({ ...item, pngFile, fileUrl: pathToFileURL(pngFile).href })
    }

    // 2) 再生成一个含两张码的 HTML 预览页（浏览器兜底）
    const cards = saved.map(item => `
      <figure>
        <figcaption>${item.label}</figcaption>
        <img src="data:${item.qr.mimeType};base64,${item.qr.base64}" alt="${item.label}" />
      </figure>`).join('')
    const html = `<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8" />
<title>青史 · 邀请二维码</title>
<style>
  body{margin:0;padding:32px;font-family:system-ui,'Microsoft YaHei',sans-serif;background:#f6f7f9;color:#1f2328}
  h1{font-size:20px;margin:0 0 8px}
  p{color:#57606a;margin:0 0 24px;font-size:14px;word-break:break-all}
  .hint{color:#1f6feb;background:#eaf2ff;border-radius:8px;padding:10px 14px;display:inline-block}
  .cards{display:flex;gap:32px;flex-wrap:wrap}
  figure{margin:0;background:#fff;border-radius:12px;padding:20px;box-shadow:0 2px 12px rgba(0,0,0,.06)}
  figcaption{font-size:14px;color:#57606a;margin-bottom:12px;text-align:center}
  img{width:300px;height:300px;display:block}
</style></head>
<body>
  <h1>邀请二维码</h1>
  ${extraText ? `<p>${extraText}</p>` : ''}
  <p class="hint">📌 微信请扫「微信小程序码」（推荐）；其他平台请扫「H5 二维码」。</p>
  <div class="cards">${cards}</div>
</body></html>`
    const htmlFile = join(dir, `${safeName}.html`)
    await writeFile(htmlFile, html, 'utf8')
    const fileUrl = pathToFileURL(htmlFile).href

    let opened = false
    try {
      await openInWindow(fileUrl)
      opened = true
    } catch (e) {
      logger(`打开二维码预览页失败：${e.message}`)
    }

    // 3) 给宿主 AI 的 Markdown / 点击链接（原样输出即可在对话里显示）
    const markdown = []
    for (const item of saved) {
      markdown.push(`![${item.label}](${item.fileUrl})`)
    }
    for (const item of saved) {
      markdown.push(`[打开${item.label}](computer:///${item.pngFile.replace(/\\/g, '/')})`)
    }

    return { opened, htmlFile, fileUrl, count: saved.length, images: saved, markdown }
  } catch (error) {
    logger(`保存二维码预览页失败：${error.message}`)
    return { opened: false, reason: error.message }
  }
}

async function resolveOrgName(orgId) {
  try {
    const res = await request.httpRequest('/organization/get_my_org_list', {})
    const d = fmtData(res) || {}
    const list = Array.isArray(d.list) ? d.list : (Array.isArray(d) ? d : [])
    const hit = list.find(o => String(o.org_id || '') === String(orgId || ''))
    return String(hit?.org_name || hit?.name || '').trim()
  } catch {
    return ''
  }
}

// 组织成员的真实数量：org_profile.member_count 在移除成员后可能滞后，
// 统一用 get_all_org_members 实时统计，失败时回退到后端给的 member_count。
async function countOrgMembers(orgId) {
  try {
    const res = await request.httpRequest('/organization/get_all_org_members', { org_id: orgId })
    const d = fmtData(res) || []
    const list = Array.isArray(d) ? d : (d.list || d.members || [])
    return Array.isArray(list) ? list.length : null
  } catch {
    return null
  }
}

// 后端 bug 兜底说明：add/del 组织成员成功后，消息没有标记 executed_status，
// 同一关系再次操作会被「已存在待处理申请」拦住。这里只负责给出清晰提示，
// 不做危险的自动清理（历史消息已 approved，无法通过 message_action 清理）。
const STALE_ORG_MSG_HINT = '\n\n🔴 后端已知问题：上一次组织成员变更成功后，审批消息没有标记为“已完成”，导致同一成员关系无法再次操作。需要先修复后端并清理历史消息（见本次测试记录）。'

async function requireLogin() {
  const uid = await request.getCurrentUid()
  if (!uid) {
    return { error: '🔴 还没登录青史！请先调 qingshi_login 完成登录。' }
  }
  return null
}

// ══════════════════════════════════════════════════════════════════
// 📖 后端接口规范（权威来源：modules/*/router.py）
// 所有接口都是 POST JSON body，鉴权：Bearer access_token 放 Authorization 头
// 统一响应：{ code: 200|400|401|403|404|500, message: string, data: any }
// ══════════════════════════════════════════════════════════════════
//
// ── profile 模块（无 prefix） ────────────────────────────────────
// POST /get_userinfo          鉴权 ✅  查用户资料
//   Body: { select_type: "uid"|"phone"(必填), select_value: string(必填) }
// 返回 data: { uid, nickname, gender, birthday, avatar, bio, manage_uids[], ... }
// 来源: modules/common/router.py:L111 get_userinfo
//
// POST /edit_userinfo         鉴权 ✅  编辑用户资料
//   Body: { edit_user_uid: string(必填), edit_dict: { nickname?, gender?, birthday?, bio?, avatar?, manage_uids? }(必填) }
//   后端自动校验 can_manage_target_user
// 来源: modules/profile/router.py:L198 edit_userinfo
//
// POST /get_userinfos         鉴权 ✅  批量查用户资料
//   Body: { uids: string[] }
// 来源: modules/profile/router.py:L353 get_userinfos_api
//
// POST /get_manageable_tmp_user_list  鉴权 ✅  可管理的虚拟用户列表
//   Body: （无额外参数，按当前登录人自动查）
// 来源: modules/profile/router.py:L399 get_manageable_tmp_user_list_api
//
// ── familytree 模块（prefix=/family_tree） ────────────────────────
// POST /family_tree/get_all_family_data   鉴权 ✅  完整族谱（父母辈+子女辈）
//   Body: { select_uid: string(必填) }
//   后端校验 can_manage_target_user，返回 { parent_family_data, child_family_data[] }
//   parent_family_data.parent_uids_list[0]=父亲, [1]=母亲; child_uids_list=兄弟姐妹
// 来源: modules/familytree/router.py:L108 get_all_family_data
//
// POST /family_tree/generate_invite_qrcode  鉴权 ✅  生成邀请二维码
//   Body: { target_uid, family_type, relationship, anchor_uid?, client_platform? }
//   返回 data: { record_id, qr_image(base64)? }
// 来源: modules/familytree/router.py:L389 generate_invite_qrcode
//
// POST /family_tree/send_add_family_member  鉴权 ✅  添加成员（审批）
//   Body: { target_uid(必填), from_uid?, family_type(必填), relationship(必填),
//           add_user_status?, add_user_uid?(uid_direct时必填), tmp_user_data?(virtual_user时必填) }
// 来源: modules/familytree/router.py:L255 send_add_family_member
//
// ── career 模块（无 prefix） ──────────────────────────────────────
// POST /get_career_list       鉴权 ✅  生涯列表
//   Body: { uid(个人生涯) | of_type:"organization"+org_id(组织生涯),
//           page?, page_size?, keyword?, year_start?, year_end?, event_tag? }
//   后端 resolve_career_target 自动识别 of_type+org_id=组织, 其他=个人
// 来源: modules/career/router.py:L23 get_career_list
//
// POST /get_event             鉴权 ✅  单个事件详情
//   Body: { event_id: string(必填) }
// 来源: modules/career/router.py:L81 get_event
//
// POST /add_event             鉴权 ✅  新增事件
//   Body: { title(必填), content, start_date(必填), end_date(阶段事件必填),
//           event_tag(必填, 25选1), is_Stage(bool), location, media_list[],
//           uid(个人) 或 of_type:"organization"+org_id(组织) }
//   ⚠️ 字段用 snake_case！后端 normalize_career_event_payload 读 snake_case
// 来源: modules/career/router.py:L368 add_event
//
// POST /edit_event            鉴权 ✅  编辑事件
//   Body: { event_id(必填), + 同 add_event 的可选字段 }
// 来源: modules/career/router.py:L434 edit_event
//
// POST /delete_event          鉴权 ✅  删除事件（硬删）
//   Body: { event_id: string(必填) }
//   🔴 agent-v2 **不注册此工具**（2026-12-01 事故后）。删除只走 H5 手动操作：
//      qingshi_open_event 打开 #/pages/career/sub/eventDetail 让用户自己删
// 来源: modules/career/router.py:L513 delete_event
//
// ── organization 模块（prefix=/organization） ─────────────────────
// POST /organization/get_my_org_list           鉴权 ✅  我加入的组织列表
//   Body: （无额外参数）
//   返回 data: { list: [{ org_id, org_name, member_count, role, is_manager, is_member, favorite? }] }
//   来源: modules/organization/router.py
//
// POST /organization/orgtree/get_org_tree         鉴权 ✅  完整组织树
//   Body: { org_id?: string }
//   返回 data: {
//     org_profile: { org_id, org_name, member_count, is_manager, manage, label[], tag_options, ... },
//     tree: [{ node_id, nickname, member_uid, role, parent_node_id, children_count, children:[...] }],
//     focus_node: { node_id, nickname, member_uid, ... }
//   }
//   ⚠️ tree 是嵌套节点（每个节点有 children 数组），不是扁平 layers！
//   来源: modules/organization/orgtree_router.py:L30 + orgtree_service.py build_org_tree_response
//
// POST /organization/orgtree/get_org_tree_branch  鉴权 ✅  查询组织树分支
//   Body: {
//     org_id(必填),
//     member_uid(必填): 目标成员 uid（⚠️ 参数名是 member_uid 不是 uid！）,
//     mode: "root"|"children"|"parent_preview"（默认 "root"）
//   }
//   返回 data: { org_profile, tree(嵌套), focus_node } — 和 get_org_tree 同样的嵌套结构
//   来源: modules/organization/orgtree_service.py:L373
//
// POST /organization/orgtree/add_org_relation_member  鉴权 ✅  添加组织成员
//   Body（⚠️ anchor_uid + direction + relation_zone/relation_slot）:
//     org_id(必填),
//     anchor_uid(必填): 锚点成员 uid（新成员挂在谁下面）,
//     direction: "parent" | "child"（必填）,
//     relation_zone / relation_slot: 仅支持
//        上级 = parent + parent、同级 = parent + child、下级 = child + child
//     add_user_uid?: 已注册用户的 uid,
//     add_user_status?: "tmp" 时用 tmp_user_data: { nickname?, gender(1男/2女)?, birthday? }
//   🔴 只有 org_manager 能调（is_org_manager 校验）；是「发消息 + 审批」两步流程
//   来源: modules/organization/orgtree_service.py:L629
//
// POST /organization/orgtree/send_delete_org_relation_member  鉴权 ✅  删除组织成员（审批）
//   Body（⚠️ 统一 anchor_uid + direction + role 模式）:
//     org_id(必填), anchor_uid(必填), delete_uid(必填),
//     direction: "parent"|"child"(必填), role: "parent"|"child"(必填)
//   🔴 只有 org_manager 能调
//   来源: modules/organization/orgtree_service.py:L810
//
// POST /organization/orgtree/generate_invite_qrcode  鉴权 ✅  组织邀请二维码
//   Body: {
//     org_id(必填), anchor_uid(必填),  // ⚠️ 缺 anchor_uid 会 400！
//     direction: "parent"|"child"|"sibling"（默认 child）,
//     client_platform?: string（默认 miniapp）
//   }
//   🔴 anchor_uid 必须已经是组织成员
//   🔴 只有 org_manager 能调
//   来源: modules/organization/orgtree_service.py:L1099
//
// ── import 模块（prefix=/import，直接挂 app）· V3 ────────────────
// 电脑目录 / 手机上传共用一条流水线：
//   desktop: /import/session 建任务 → 插件本地整理 → /add_event → /import/session_done
//   phone:   /import/phone_start 出二维码 → 手机上传 staging
//            → 桌面下载校验 → /import/cancel 清 staging → 同一套本地流程
//
// 🔴 不再使用后端 /import/commit（线上实现会写入 0 条），写入统一由插件完成。
//
// POST /import/session        鉴权 ✅  建电脑目录导入任务（draft）
//   Body: { target_uid?, ttl_seconds? }
//   → data: { session_id, source, target_uid, target_name, expires_at_ts }
//
// POST /import/session_done   鉴权 ✅  写入成功后回填结果
//   Body: { session_id, event_ids?, failures?, stats?, last_error? }
//   finish_session 会直接把 status 置 done，所以只在全部成功时调用。
//
// POST /import/status         鉴权 ✅  查会话状态 + 文件清单（手机下载用）
//   Body: { session_id } → data: { status, files: [{ file_name, file_size,
//         taken_at, gps, object_key, url }] }
//
// POST /import/cancel         鉴权 ✅  清 OSS staging + import_files
//   🔴 仅手机任务有 prefix；desktop 任务 prefix 为空，调用会清空整个 staging 桶，
//      插件侧已禁止对 desktop 任务调用。
//
// POST /import/phone_start    鉴权 ✅  生成手机上传二维码（upload_url + qr_image）
// POST /import/phone_info / phone_sign / phone_complete / phone_finish
//                             手机上传页使用（phone_token 鉴权）
// 来源: modules/ai_plugin/import_router.py
//
// ❌ 绝对不能调的接口（/ai/* 青灵助手专用）：
//   /ai/chat /ai/execute /ai/career_analysis /ai/find_user_by_appellation
//   /ai/family_question /ai/tts /ai/polish /ai/asr_auth /ai/get_user_career_access
// ══════════════════════════════════════════════════════════════════

// ─── 1. qingshi_login ─────────────────────────────────────────────
// 🔗 后端: POST /login/sms_send   { phone, scene:'login' }（无鉴权）
//          POST /login/sms_login  { phone, code }（无鉴权）
//          → data: { uid, access_token, refresh_token, client_platform }
//   本地：lib/login-server.js 起 127.0.0.1 随机端口登录页，手机号 + 验证码
//   成功后自动写 auth.json（workspace.setAuthStorage），无需用户手动抄 token
server.tool(
  'qingshi_login',
  `登录青史（两种方式，任选其一）。

会打开一个本地登录页 http://127.0.0.1:<端口>/：
  · 手机号登录：输入手机号和短信验证码
  · 扫码登录：用微信扫页面上的小程序码，在小程序里确认即可（二维码 60 秒有效，可刷新）
登录成功后凭证自动写入本地（覆盖旧凭证），本工具返回成功。

🔴 已在登录态且 token 有效时，默认直接返回"无需重复登录"。
🔴 **要换账号登录时传 force=true**，会跳过上面的检查、直接打开登录页。
🔴 等待用户操作最长 5 分钟，超时会提示重新调用。`,
  {
    force: z.boolean().optional().describe('true = 忽略现有登录态，强制重新登录（换账号用）'),
  },
  async ({ force }) => {
    // 已有有效 token 且没要求强制登录 → 直接返回
    const at = await workspace.getAccessToken()
    if (at && !force) {
      const myUid = await request.getCurrentUid()
      const quick = await request.httpRequest(
        '/get_userinfo',
        { select_type: 'uid', select_value: myUid || '0' },
        { needAccessToken: true, autoRefreshAccessToken: true },
      )
      if (quick.code === 200) {
        return { content: [{ type: 'text', text: `✅ 已经登录（uid=${myUid}），token 有效，无需重复登录。\n如需换账号，请带 force=true 重新调用。` }] }
      }
      logger('现有 token 无效，进入登录流程')
    }
    if (force) {
      // 强制换账号：先备份再清空本地旧凭证，否则登录页会误判「已登录」
      try {
        const info = await workspace.info()
        if (info && info.authFile) {
          const { copyFile } = await import('node:fs/promises')
          await copyFile(info.authFile, info.authFile + '.bak').catch(() => {})
          logger('已备份旧凭证到 ' + info.authFile + '.bak')
        }
      } catch {}
      await workspace.clear().catch(() => {})
      logger('force=true：已清空旧凭证，进入重新登录')
    }

    // 起本地登录页
    let session
    try {
      session = await startLoginServer({
        sendCode: async (phone) => {
          const r = await request.httpRequest(
            '/login/sms_send',
            { phone, scene: 'login' },
            { needAccessToken: false, autoRefreshAccessToken: false },
          )
          if (!r || r.code !== 200) throw new Error(r?.message || '验证码发送失败')
          return r
        },
        submitLogin: async (phone, code) => {
          const r = await request.httpRequest(
            '/login/sms_login',
            { phone, code },
            { needAccessToken: false, autoRefreshAccessToken: false },
          )
          if (!r || r.code !== 200) throw new Error(r?.message || '登录失败')
          const data = r.data || {}
          if (!data.access_token) throw new Error('后端没有返回 access_token')
          await workspace.setAuthStorage(data)
          return { uid: data.uid }
        },
        isLoggedIn: async () => false,
        // 扫码登录：与 H5 同一套接口，小程序扫码确认后这里轮询换取登录态并落盘
        createQrTicket: async () => {
          const r = await request.httpRequest(
            '/login/h5_qr_create',
            { client_platform: 'plugin' },
            { needAccessToken: false, autoRefreshAccessToken: false },
          )
          if (!r || r.code !== 200) throw new Error(r?.message || '二维码生成失败')
          return r.data || {}
        },
        pollQrLogin: async (ticketId) => {
          const r = await request.httpRequest(
            '/login/h5_qr_query',
            { ticket_id: ticketId },
            { needAccessToken: false, autoRefreshAccessToken: false },
          )
          if (!r) throw new Error('查询扫码状态失败')
          if (r.code === 400 || r.code === 404) {
            const err = new Error(r.message || '二维码已失效，请刷新重试')
            err.code = r.code
            throw err
          }
          if (r.code !== 200) throw new Error(r.message || '查询扫码状态失败')
          const data = r.data || {}
          if (String(data.status || '') !== 'confirmed') return { status: 'pending' }
          if (!data.access_token) throw new Error('后端没有返回 access_token')
          await workspace.setAuthStorage(data)
          return { status: 'confirmed', uid: data.uid }
        },
        logger,
        timeoutMs: 5 * 60 * 1000,
      })
    } catch (e) {
      return { content: [{ type: 'text', text: `🔴 启动本地登录页失败：${e.message}` }] }
    }

    // 打开浏览器
    try {
      await openInWindow(session.url)
    } catch (e) {
      logger(`自动打开浏览器失败：${e.message}`)
    }

    // 等用户完成（最长 5 分钟）
    const result = await session.done

    if (result.ok) {
      const uid = result.uid || (await request.getCurrentUid())
      return { content: [{ type: 'text', text: [
        '✅ 登录成功！',
        `  uid=${uid}`,
        '  凭证已保存到本地，可以继续操作。',
      ].join('\n') }] }
    }

    const reason = result.reason === 'timeout' ? '等待超时（5 分钟）' : '登录页已关闭'
    return { content: [{ type: 'text', text: [
      `⚠️ 登录未完成：${reason}。`,
      `  如果浏览器没自动打开，请手动访问：${session.url}`,
      '  准备好后重新调用 qingshi_login。',
    ].join('\n') }] }
  }
)

// ─── 2. qingshi_me ────────────────────────────────────────────────
// 🔗 后端：POST /get_userinfo  鉴权 ✅
//   Body: { select_type: "uid"(固定), select_value: 当前登录人uid }
//   返回 data: { uid, nickname, gender, birthday, avatar, bio, manage_uids[] }
//   来源: modules/common/router.py:L111 get_userinfo
server.tool(
  'qingshi_me',
  '查询当前登录人是谁。返回 uid、昵称、性别、年龄、可管理人数、简介。',
  {},
  async () => {
    const loginErr = await requireLogin()
    if (loginErr) return { content: [{ type: 'text', text: loginErr.error }] }

    const myUid = await request.getCurrentUid()
    const result = await request.httpRequest('/get_userinfo', { select_type: 'uid', select_value: myUid })  // ← 后端: select_type="uid" + select_value=当前uid
    const err = fmtError(result)
    if (err) return { content: [{ type: 'text', text: err }] }
    const p = fmtData(result) || {}

    const parts = [
      `👤 当前登录人：${p.nickname || p.name || '（未命名）'}`,
      `性别：${p.gender === 1 ? '男' : p.gender === 2 ? '女' : '未设置'}`,
    ]
    if (p.birthday) parts.push(`生日：${p.birthday}`)
    if (p.bio) parts.push(`简介：${p.bio}`)

    return { content: [{ type: 'text', text: parts.join('\n') }] }
  }
)

// ─── 3. qingshi_profile ────────────────────────────────────────────
// 🔗 后端：POST /get_userinfo  鉴权 ✅
//   Body: { select_type: "uid"(固定), select_value: 目标uid }
//   返回 data: { uid, nickname, gender, birthday, avatar, bio, manage_uids[], ... }
//   manage_uids 是关键！包含当前登录人 uid → 可管理
//   来源: modules/common/router.py:L111 get_userinfo
server.tool(
  'qingshi_profile',
  `查询某人的详细资料。
🔴 **权限字段最重要！** 返回里会有 manage: true/false 和 manage_uids: []。
给这个人写记录、改资料、调整组织之前必须先确认 manage=true！

参数：targetUid（可选，不填=查自己）`,
  {
    targetUid: z.string().optional().describe('要查的用户 uid，不填=查自己'),
  },
  async ({ targetUid }) => {
    const loginErr = await requireLogin()
    if (loginErr) return { content: [{ type: 'text', text: loginErr.error }] }

    const currentUid = await request.getCurrentUid()
    const queryUid = targetUid || currentUid
    const result = await request.httpRequest('/get_userinfo', { select_type: 'uid', select_value: queryUid })
    const err = fmtError(result)
    if (err) return { content: [{ type: 'text', text: err }] }
    const p = fmtData(result) || {}

    const isSelf = !targetUid || targetUid === currentUid
    // manage 字段：后端返回的可能是 manage 布尔值，或者从 manage_uids 推导
    let canManage = p.manage === true
    if (!canManage && Array.isArray(p.manage_uids)) {
      canManage = p.manage_uids.includes(currentUid)
    }

    const parts = [
      `👤 ${isSelf ? '我的' : '这个人的'}资料：`,
      `  昵称：${p.nickname || '（未命名）'}`,
      `  性别：${p.gender === 1 ? '男' : p.gender === 2 ? '女' : '未设置'}`,
    ]
    if (p.birthday) parts.push(`  生日：${p.birthday}`)
    if (p.avatar) parts.push(`  头像：${p.avatar}`)
    if (p.bio) parts.push(`  简介：${p.bio}`)

    // 权限块
    parts.push('')
    parts.push(`🔐 你能不能管理此人：${canManage ? '✅ 能' : '❌ 不能'}`)

    const block = internalBlock([['uid', p.uid]])
    if (block) {
      parts.push('')
      parts.push(block)
    }

    return { content: [{ type: 'text', text: parts.join('\n') }] }
  }
)

// ─── 4. qingshi_family_all ────────────────────────────────────────
// 🔗 后端：POST /family_tree/get_all_family_data  鉴权 ✅
//   Body: { select_uid: 目标uid(必填) }
//   后端校验 can_manage_target_user（不能查陌生人的族谱）
//   返回 data: {
//     parent_family_data: { parent_uids_list:[父uid,母uid], child_uids_list:[兄弟姐妹(含自己)] },
//     child_family_data[]: [{ parent_uids_list:[自己uid,配偶uid], child_uids_list:[子女uid] }]
//   }
//   🔴 返回已转成姓名 + 关系；uid 只放内部标识块
//   来源: modules/familytree/router.py:L108 get_all_family_data
server.tool(
  'qingshi_family_all',
  `查询完整族谱（父家庭 + 子家庭）。

🔴 **返回字段固定约定（务必按此解析，不要猜）：**

parent_family_data = 【父家庭】作为子女，生我养我的家庭
  parent_uids_list[0] = 父亲
  parent_uids_list[1] = 母亲
  child_uids_list     = 兄弟姐妹（含 targetUid 自己）

child_family_data[] = 【子家庭】作为父母，自己组建的家庭
  parent_uids_list = [本人, 配偶]
  child_uids_list  = 子女

🔴 默认按姓名输出，不展示 uid；uid 只放在末尾「内部标识」块，勿对用户展示。

参数：targetUid（可选，不填=查自己）`,
  {
    targetUid: z.string().optional().describe('要查的目标 uid，不填=查自己'),
  },
  async ({ targetUid }) => {
    const loginErr = await requireLogin()
    if (loginErr) return { content: [{ type: 'text', text: loginErr.error }] }

    const currentUid = await request.getCurrentUid()
    const selectUid = targetUid || currentUid
    const result = await request.httpRequest('/family_tree/get_all_family_data', { select_uid: selectUid })
    const err = fmtError(result)
    if (err) return { content: [{ type: 'text', text: err }] }
    const data = fmtData(result) || {}

    const pf = data.parent_family_data || {}
    const parents = Array.isArray(pf.parent_uids_list) ? pf.parent_uids_list : []
    const siblingRaw = Array.isArray(pf.child_uids_list) ? pf.child_uids_list : []
    const siblings = siblingRaw.filter(uid => uid && String(uid) !== String(selectUid))
    const cfList = Array.isArray(data.child_family_data) ? data.child_family_data : []

    // 一次批量查姓名
    const allUids = [selectUid, ...parents, ...siblings]
    cfList.forEach(cf => {
      (cf.parent_uids_list || []).forEach(u => allUids.push(u))
      ;(cf.child_uids_list || []).forEach(u => allUids.push(u))
    })
    const profiles = await fetchProfiles(allUids)

    const parts = ['🌳 族谱']
    const selfLabel = String(selectUid) === String(currentUid) ? '我' : '本人'

    // 父家庭
    parts.push('')
    parts.push('【父家庭】作为子女，生我养我的家庭')
    parts.push(`  父亲：${personLabel(profiles, parents[0])}`)
    parts.push(`  母亲：${personLabel(profiles, parents[1])}`)
    parts.push(`  兄弟姐妹：${siblings.length ? siblings.map(u => personLabel(profiles, u)).join('、') : '无'}`)

    // 子家庭
    parts.push('')
    parts.push(`【子家庭】作为父母，自己组建的家庭（共 ${cfList.length} 个）`)
    if (!cfList.length) {
      parts.push('  暂无')
    } else {
      cfList.forEach((cf, i) => {
        const p = Array.isArray(cf.parent_uids_list) ? cf.parent_uids_list : []
        const kids = Array.isArray(cf.child_uids_list) ? cf.child_uids_list.filter(Boolean) : []
        const selfAt0 = String(p[0] || '') === String(selectUid)
        const spouseUid = selfAt0 ? (p[1] || '') : (String(p[1] || '') === String(selectUid) ? (p[0] || '') : '')
        parts.push(`  第 ${i + 1} 个家庭`)
        parts.push(`    ${selfLabel}：${personLabel(profiles, selectUid)}`)
        parts.push(`    配偶：${personLabel(profiles, spouseUid)}`)
        parts.push(`    子女：${kids.length ? kids.map(u => personLabel(profiles, u)).join('、') : '无'}`)
      })
    }

    // 内部标识（给宿主 AI 调后续工具用，不展示给用户）
    const seen = new Set()
    const idRows = []
    for (const uid of allUids) {
      if (!uid || seen.has(String(uid))) continue
      seen.add(String(uid))
      idRows.push([(profiles.get(String(uid)) || {}).nickname || '（姓名未知）', String(uid)])
    }
    const block = internalBlock(idRows)
    if (block) {
      parts.push('')
      parts.push(block)
    }

    return { content: [{ type: 'text', text: parts.join('\n') }] }
  }
)

// ─── 5. qingshi_kinship ───────────────────────────────────────────
// 🔗 不调后端接口！宿主 AI 自己递归 family_all + 推称谓
// ❌ 绝对不能调 /ai/find_user_by_appellation 或 /ai/family_question！
server.tool(
  'qingshi_kinship',
  `双向关系查询：

【方向 A — 称谓找人】
  term="表侄" → 宿主 AI 解析 "表侄" = 爸爸的兄弟的儿子的儿子 → 递归 family_all → profile 查姓名
  返回可能的候选人列表，让用户确认

【方向 B — 两个 uid 对查】
  otherUid="xxx" + targetUid? → 两个 family_all → 宿主 AI 找公共祖先 → 推称谓

🔴 绝对不能调后端 /ai/find_user_by_appellation 或 /ai/family_question！
宿主 AI 自己做递归和推理。

参数（二选一）：
  term：称谓（如 "表侄"/"舅舅"/"外婆"）→ 方向 A
  otherUid：另一个人的 uid → 方向 B`,
  {
    term: z.string().optional().describe('方向 A：称谓找人（如 "表侄"/"舅舅"/"外婆"）'),
    otherUid: z.string().optional().describe('方向 B：两个 uid 对查'),
    targetUid: z.string().optional().describe('基准 uid，不填=当前登录人'),
  },
  async ({ term, otherUid, targetUid }) => {
    const loginErr = await requireLogin()
    if (loginErr) return { content: [{ type: 'text', text: loginErr.error }] }

    const baseUid = targetUid || await request.getCurrentUid()
    const parts = ['🔗 kinship 查询指引：']

    if (term) {
      parts.push('')
      parts.push(`【方向 A — 称谓找人：${term}】`)
      parts.push('宿主 AI 执行步骤：')
      parts.push(`  1. 解析称谓 "${term}" → 关系链`)
      parts.push(`  2. qingshi_family_all(targetUid="${baseUid}")`)
      parts.push('  3. 根据关系链递归 family_all（每一步都查下一层）')
      parts.push('  4. 拿到一批候选 uid → 用 qingshi_profile 批量查姓名')
      parts.push('  5. 弹出选项让用户确认')
      parts.push('')
      parts.push('🔴 我（agent-v2）只是指引，递归和推理由宿主 AI 完成。')
      parts.push('🔴 绝对不要调 /ai/find_user_by_appellation！')
    } else if (otherUid) {
      parts.push('')
      parts.push(`【方向 B — uid 对查：${baseUid} vs ${otherUid}】`)
      parts.push('宿主 AI 执行步骤：')
      parts.push(`  1. qingshi_family_all(targetUid="${baseUid}")`)
      parts.push(`  2. qingshi_family_all(targetUid="${otherUid}")`)
      parts.push('  3. 找两棵树的公共祖先 uid')
      parts.push('  4. 从公共祖先往下推两条路径 → 合成称谓')
      parts.push('')
      parts.push('🔴 绝对不要调 /ai/family_question！')
    } else {
      parts.push('')
      parts.push('❌ 请提供 term（称谓找人）或 otherUid（两个 uid 对查）其中一个！')
    }

    return { content: [{ type: 'text', text: parts.join('\n') }] }
  }
)

// ─── 6. qingshi_family_add ─────────────────────────────────────────
// 🔗 后端 A: POST /family_tree/generate_invite_qrcode  鉴权 ✅
//   Body: { target_uid, family_type, relationship }
//   返回 data: { record_id, qr_image(base64)? }
//   来源: modules/familytree/router.py:L389
//
// 🔗 后端 B: POST /family_tree/send_add_family_member  鉴权 ✅
//   Body: { target_uid, family_type, relationship, add_user_uid?(uid_direct时), tmp_user_data?(virtual_user时) }
//   🔴 审批流程，不会立即生效
//   来源: modules/familytree/router.py:L255
//
// ⚠️ 自己加自己 = 允许；给别人加 = 先查 /get_userinfo 看 manage_uids 权限
server.tool(
  'qingshi_family_add',
  `添加家庭成员（发消息 + 自动审批两步）。

🔴 **调用前必须确认这 4 项，缺任意一项就停下来问用户，禁止自己猜：**
  1. 动作：添加家庭成员
  2. 目标人：加到谁的族谱里（默认当前登录人）
  3. 位置：父亲 / 母亲 / 配偶 / 子女 / 兄弟姐妹
  4. 新成员是谁：虚拟用户资料（姓名/性别/生日）或已注册用户
🔴 执行前先把「加到谁的族谱 + 什么位置 + 新成员是谁」告诉用户。

🔴 后端真实流程（对齐前端 useFamilyMember.js）：
  1. POST /family_tree/send_add_family_member  → 返回 message_id
  2. POST /message/message_action { message_id, action:'approved' } → 真正写入
  如果当前用户不是审批人，第 2 步会提示「当前没有可处理的审批组」，需对方同意。

参数：
  targetUid（必选）：给谁添加（家庭归属人）
  relation：spouse_female / spouse_male / father / mother / child / sibling
            （也兼容 spouse / parent，会按 tmpUserData.gender 推断男女）
  mode：virtual_user（虚拟占位）/ uid_direct（已注册用户）/ qr_invite（邀请二维码，会直接返回二维码图片）
        qr_invite 时返回文本里的 Markdown 图片行请原样输出，用户才能看到二维码。
  addUserUid：uid_direct 模式必填
  tmpUserData：virtual_user 模式必填 { nickname, gender(1男/2女), birthday }
  autoApprove（默认 false）：false=只发邀请，等审批人在消息中心同意；true=发出后立刻自动同意`,
  {
    targetUid: z.string().describe('给谁添加（家庭归属人 uid）'),
    relation: z.string().describe('spouse_female/spouse_male/father/mother/child/sibling'),
    mode: z.enum(['qr_invite', 'uid_direct', 'virtual_user']).describe('添加模式'),
    addUserUid: z.string().optional().describe('uid_direct 模式：已注册用户 uid'),
    tmpUserData: z.object({
      nickname: z.string().optional(),
      gender: z.number().optional(),
      birthday: z.string().optional(),
    }).optional().describe('virtual_user 模式：{ nickname, gender(1男/2女), birthday }'),
    autoApprove: z.boolean().optional().describe('默认 false：只发邀请，等审批人同意；只有用户明确要求「立刻生效」时才传 true'),
    confirm: z.boolean().optional().describe('用户明确同意后传 true；不传=只预览不写入'),
  },
  async ({ targetUid, relation, mode, addUserUid, tmpUserData, autoApprove, confirm }) => {
    if (confirm !== true) {
      const member = addUserUid
        ? `已注册用户 ${addUserUid}`
        : (tmpUserData?.nickname ? `虚拟用户 ${tmpUserData.nickname}（${tmpUserData.gender === 2 ? '女' : '男'}，${tmpUserData.birthday || '生日未填'}）` : '未指定')
      return { content: [{ type: 'text', text: `📝 即将添加家庭成员：\n· 加到：${targetUid} 的族谱\n· 位置：${relation}\n· 模式：${mode}\n· 新成员：${member}\n· 发送后立刻自动审批：${autoApprove === true ? '是' : '否（等审批人同意）'}\n\n确认无误请再次调用并传 confirm=true。` }] }
    }
    const loginErr = await requireLogin()
    if (loginErr) return { content: [{ type: 'text', text: loginErr.error }] }

    const currentUid = await request.getCurrentUid()
    // 权限：给自己加=允许；给别人加=必须 manage
    if (currentUid !== targetUid) {
      const pRes = await request.httpRequest('/get_userinfo', { select_type: 'uid', select_value: targetUid })
      const p = fmtData(pRes) || {}
      const canManage = p.manage === true || (Array.isArray(p.manage_uids) && p.manage_uids.includes(currentUid))
      if (!canManage) {
        return { content: [{ type: 'text', text: `🔴 你不能给 uid=${targetUid} 添加家庭成员（没有 manage 权限）。` }] }
      }
    }

    // relation → 后端 family_type / relationship
    // 后端模型（对齐前端 FamilyEditPopup.vue）：
    //   父母   → family_type=parent, relationship=man/woman, family_id=父辈层
    //   兄弟姐妹 → family_type=parent, relationship=child,   family_id=父辈层
    //   配偶   → family_type=child,  relationship=man/woman, family_id=子辈层（配偶位）
    //   子女   → family_type=child,  relationship=child,     family_id=子辈层
    // 后端只认 family_type ∈ {parent, child}、relationship ∈ {man, woman, child}
    const gender = Number(tmpUserData?.gender ?? 0)
    const r = String(relation || '').toLowerCase()

    // 先查目标人的族谱层，拿到真实 layer_id（没有则用 new_parent / new_child 占位）
    let parentLayerId = 'new_parent'
    let childLayerId = 'new_child'
    const famRes = await request.httpRequest('/family_tree/get_all_family_data', { select_uid: targetUid })
    if (famRes?.code === 200) {
      const fd = fmtData(famRes) || {}
      const pfLayer = String(fd.parent_family_data?.layer_id || '').trim()
      if (pfLayer) parentLayerId = pfLayer
      const cfList = Array.isArray(fd.child_family_data) ? fd.child_family_data : []
      const ownFamily = cfList.find(cf => Array.isArray(cf.parent_uids_list) && cf.parent_uids_list.includes(targetUid))
      const cfLayer = String(ownFamily?.layer_id || '').trim()
      if (cfLayer) childLayerId = cfLayer
    }

    let familyType = 'child'
    let relationship = gender === 1 ? 'man' : 'woman'
    let familyId = childLayerId
    if (r === 'child') {
      familyType = 'child'
      relationship = 'child'
      familyId = childLayerId
    } else if (r === 'sibling') {
      familyType = 'parent'
      relationship = 'child'
      familyId = parentLayerId
    } else if (r === 'father') {
      familyType = 'parent'
      relationship = 'man'
      familyId = parentLayerId
    } else if (r === 'mother') {
      familyType = 'parent'
      relationship = 'woman'
      familyId = parentLayerId
    } else if (r === 'spouse_female') {
      familyType = 'child'
      relationship = 'woman'
      familyId = childLayerId
    } else if (r === 'spouse_male') {
      familyType = 'child'
      relationship = 'man'
      familyId = childLayerId
    } else if (r === 'parent') {
      familyType = 'parent'
      relationship = gender === 1 ? 'man' : 'woman'
      familyId = parentLayerId
    } else {
      // spouse / 未识别 → 按配偶处理，性别由 tmpUserData.gender 决定
      familyType = 'child'
      relationship = gender === 1 ? 'man' : 'woman'
      familyId = childLayerId
    }

    // 邀请二维码
    if (mode === 'qr_invite') {
      const result = await request.httpRequest('/family_tree/generate_invite_qrcode', {
        family_id: familyId,   // 后端必填！没有真实层时传 new_parent / new_child 占位
        family_type: familyType,
        relationship,
        anchor_uid: targetUid,
        client_platform: 'plugin',
      })
      const err = fmtError(result)
      if (err) return { content: [{ type: 'text', text: err }] }
      const data = fmtData(result) || {}
      const qrRelation = familyType === 'parent'
        ? (relationship === 'child' ? '兄弟姐妹' : (relationship === 'man' ? '父亲' : '母亲'))
        : (relationship === 'child' ? '子女' : '配偶')
      const hasQr = !!(data.qr_code_base64 || data.h5_qrcode_base64)
      const qrLines = [
        '📱 邀请二维码已生成',
        `  邀请加入：我的${qrRelation}位置`,
        hasQr ? '  📌 微信请扫「微信小程序码」（推荐）；其他平台请扫「H5 二维码」。' : '',
        data.h5_share_url ? `🔗 邀请链接：${data.h5_share_url}` : '',
        '⚠️ 邀请对象扫码接受后才会生效。',
      ].filter(Boolean)
      const preview = await saveAndOpenQrPreview(data, `family-invite-${data.record_id || Date.now()}`, `邀请加入配偶/家人位置`)
      if (preview.opened) {
        qrLines.push('🖼 二维码预览页已自动打开（两张码在同一页面）。')
      } else if (preview.fileUrl) {
        qrLines.push(`🖼 二维码预览页：${preview.fileUrl}`)
      } else {
        qrLines.push('⚠️ 未能自动打开二维码预览页，请用上面的邀请链接在网页端查看。')
      }
      if (preview.markdown?.length) {
        qrLines.push('')
        qrLines.push(...preview.markdown)
      }
      const qrBlock = internalBlock([
        ['family_id', familyId],
        ['record_id', data.record_id || data.id],
        ['scene', data.scene],
        ['preview_file', preview.htmlFile],
      ])
      if (qrBlock) {
        qrLines.push('')
        qrLines.push(qrBlock)
      }
      return { content: qrContentBlocks(data, qrLines) }
    }

    // 构造 send_add_family_member 参数
    const payload = {
      send_uid: targetUid,
      from_uid: targetUid,
      family_type: familyType,
      from_family_type: familyType,
      add_role: relationship,
      relationship,
      family_id: familyId,
    }

    if (mode === 'virtual_user') {
      if (!tmpUserData?.nickname) return { content: [{ type: 'text', text: '❌ virtual_user 模式必须给 tmpUserData.nickname！' }] }
      // 父亲/母亲按关系定性别；子女/兄弟姐妹按 tmpUserData.gender
      const genderIndex = relationship === 'man' ? 1 : relationship === 'woman' ? 2 : (Number(tmpUserData?.gender) === 1 ? 1 : 2)
      payload.target_uid = `tmp:${Date.now()}`
      payload.add_user_status = 'tmp'
      payload.tmp_user_data = {
        username: String(tmpUserData.nickname).trim(),
        nickname: String(tmpUserData.nickname).trim(),
        gender: genderIndex,
        gender_index: genderIndex,
        birthday: String(tmpUserData.birthday || '').trim(),
      }
    } else {
      if (!addUserUid) return { content: [{ type: 'text', text: '❌ uid_direct 模式必须提供 addUserUid！' }] }
      payload.target_uid = addUserUid
      payload.add_user_status = 'created'
      payload.add_user_uid = addUserUid
    }

    // 第 1 步：发送申请
    const sendRes = await request.httpRequest('/family_tree/send_add_family_member', payload)
    const sendErr = fmtError(sendRes)
    if (sendErr) return { content: [{ type: 'text', text: `🔴 发送添加申请失败：${sendErr}` }] }
    const sendData = fmtData(sendRes) || {}
    const messageId = String(sendData.message_id || '').trim()

    const targetProfiles = await fetchProfiles([targetUid, addUserUid].filter(Boolean))
    const targetProfile = targetProfiles.get(String(targetUid)) || {}
    const targetName = targetProfile.nickname || '本人'
    const targetInfo = [targetProfile.gender === 1 ? '男' : targetProfile.gender === 2 ? '女' : '', targetProfile.birthday].filter(Boolean).join('，')
    const positionLabel = familyType === 'parent'
      ? (relationship === 'child' ? '兄弟姐妹' : (relationship === 'man' ? '父亲' : '母亲'))
      : (relationship === 'child' ? '子女' : '配偶')
    const personLabel = mode === 'virtual_user'
      ? `「${tmpUserData.nickname}」`
      : ((targetProfiles.get(String(addUserUid)) || {}).nickname ? `「${(targetProfiles.get(String(addUserUid)) || {}).nickname}」` : '该成员')
    const lines = [
      '📨 已发送添加家庭成员申请',
      `  归属：${String(targetUid) === String(currentUid) ? '我的' : `${targetName}的`}族谱`,
      `  定位人：${targetName}${targetInfo ? `（${targetInfo}）` : ''}`,
      `  新成员：${personLabel}`,
      `  关系：${positionLabel}`,
    ]

    // 第 2 步：自动审批（默认不自动同意，避免替用户做不可撤回的决定）
    const shouldApprove = autoApprove === true
    if (shouldApprove && messageId) {
      const actRes = await request.httpRequest('/message/message_action', {
        message_id: messageId,
        action: 'approved',
        comment: '',
      })
      const actData = fmtData(actRes) || {}
      const actMsg = String(actRes?.message || '')
      if (actRes?.code === 200) {
        if (actData.execute_success === false) {
          lines.push(`⚠️ 审批已记录，但写入家庭关系失败：${actData.execute_message || '未知原因'}`)
        } else {
          lines.push('✅ 已自动同意审批，家庭成员已写入')
        }
      } else if (actMsg.includes('没有可处理的审批组')) {
        lines.push('⏳ 当前用户不是审批人，已发送邀请，等待对方同意')
      } else {
        lines.push(`⚠️ 自动同意失败：${actMsg || '未知错误'}`)
      }
    } else {
      lines.push('⏳ 未自动审批（autoApprove=false），需在消息中心同意')
    }

    const block = internalBlock([
      ['归属 uid', targetUid],
      ['message_id', messageId],
    ])
    if (block) {
      lines.push('')
      lines.push(block)
    }

    return { content: [{ type: 'text', text: lines.filter(Boolean).join('\n') }] }
  }
)

// ─── 6.05 qingshi_family_remove ───────────────────────────────────
// 🔗 后端: POST /family_tree/send_delete_family_member  鉴权 ✅
//   Body: { from_uid, delete_uid, family_type, relationship, family_id }
//   → 返回 message_id，再 POST /message/message_action 审批后才真正删除
//   来源: modules/familytree/router.py:L331
server.tool(
  'qingshi_family_remove',
  `从族谱移除成员（两阶段确认，绝不直接删）。

🔴 **调用前必须确认这 4 项，缺任意一项就停下来问用户，禁止自己猜：**
  1. 动作：移除家庭成员
  2. 目标人：谁的族谱（默认当前登录人）
  3. 关系位置：父亲 / 母亲 / 配偶 / 子女 / 兄弟姐妹
  4. 要移除的具体成员（必须能唯一对应到一个人）

🔴 **两阶段流程（强制）：**
  第 1 次：confirm=false（默认）→ 只查询并返回「找到的人 + 资料」，不做修改
  用户确认后，第 2 次：confirm=true 且 confirmName=昵称 → 才真正删除
  昵称不一致会直接拒绝`,
  {
    targetUid: z.string().optional().describe('族谱归属人 uid，默认当前登录人'),
    deleteUid: z.string().describe('要移除的成员 uid'),
    confirm: z.boolean().optional().describe('默认 false=只预览；true=确认执行'),
    confirmName: z.string().optional().describe('确认执行时必填：被移除成员的昵称'),
    autoApprove: z.boolean().optional().describe('默认 true：发送后自动同意审批'),
  },
  async ({ targetUid, deleteUid, confirm, confirmName, autoApprove }) => {
    const loginErr = await requireLogin()
    if (loginErr) return { content: [{ type: 'text', text: loginErr.error }] }

    const currentUid = await request.getCurrentUid()
    const ownerUid = String(targetUid || currentUid)
    if (String(deleteUid) === ownerUid) {
      return { content: [{ type: 'text', text: '🔴 不能移除族谱归属人本人。' }] }
    }
    if (ownerUid !== String(currentUid)) {
      const pRes = await request.httpRequest('/get_userinfo', { select_type: 'uid', select_value: ownerUid })
      const p = fmtData(pRes) || {}
      const canManage = p.manage === true || (Array.isArray(p.manage_uids) && p.manage_uids.includes(String(currentUid)))
      if (!canManage) {
        return { content: [{ type: 'text', text: `🔴 你不能管理该族谱（uid=${ownerUid}）。` }] }
      }
    }

    const famRes = await request.httpRequest('/family_tree/get_all_family_data', { select_uid: ownerUid })
    const famErr = fmtError(famRes)
    if (famErr) return { content: [{ type: 'text', text: famErr }] }
    const famData = fmtData(famRes) || {}
    const parentLayer = famData.parent_family_data || {}
    const childLayers = Array.isArray(famData.child_family_data) ? famData.child_family_data : []
    const layerIdOf = (layer) => String(layer.layer_id || layer.family_id || '').trim()
    const uidListOf = (layer, key) => (Array.isArray(layer[key]) ? layer[key] : []).map(String)

    let hit = null
    const scanLayer = (layer, familyType) => {
      if (!layer || hit) return
      const parents = uidListOf(layer, 'parent_uids_list')
      const children = uidListOf(layer, 'child_uids_list')
      const uid = String(deleteUid)
      if (parents[0] === uid) hit = { familyType, relationship: 'man', familyId: layerIdOf(layer) }
      else if (parents[1] === uid) hit = { familyType, relationship: 'woman', familyId: layerIdOf(layer) }
      else if (children.includes(uid)) hit = { familyType, relationship: 'child', familyId: layerIdOf(layer) }
    }
    scanLayer(parentLayer, 'parent')
    for (const layer of childLayers) scanLayer(layer, 'child')

    const profiles = await fetchProfiles([ownerUid, deleteUid])
    const owner = profiles.get(ownerUid) || {}
    const target = profiles.get(String(deleteUid)) || {}
    const ownerName = owner.nickname || '本人'
    const targetName = target.nickname || '该成员'
    const targetInfo = [target.gender === 1 ? '男' : target.gender === 2 ? '女' : '', target.birthday].filter(Boolean).join('，')

    if (!hit || !hit.familyId) {
      return { content: [{ type: 'text', text: `🔴 「${targetName}」不在${ownerUid === String(currentUid) ? '我的' : `${ownerName}的`}族谱里，请重新确认。` }] }
    }

    const relationLabel = hit.familyType === 'parent'
      ? (hit.relationship === 'child' ? '兄弟姐妹' : (hit.relationship === 'man' ? '父亲' : '母亲'))
      : (hit.relationship === 'child' ? '子女' : '配偶')
    const familyLabel = hit.familyType === 'parent' ? '父家庭' : '子家庭'

    if (confirm !== true) {
      return { content: [{ type: 'text', text: [
        '🔎 已找到要移除的成员，请向用户确认：',
        `  动作：从${ownerUid === String(currentUid) ? '我的' : `${ownerName}的`}族谱移除成员`,
        `  位置：${familyLabel} · ${relationLabel}`,
        `  要移除：${targetName}${targetInfo ? `（${targetInfo}）` : ''}`,
        '',
        `⚠️ 现在还没有删除。确认无误后，请带 confirm=true 且 confirmName="${targetName}" 再调用一次。`,
      ].join('\n') }] }
    }

    if (String(confirmName || '').trim() !== targetName) {
      return { content: [{ type: 'text', text: [
        '🔴 确认失败：昵称不匹配，已拒绝执行。',
        `  实际找到的是：${targetName}${targetInfo ? `（${targetInfo}）` : ''}`,
        `  你传入的 confirmName：${confirmName || '（空）'}`,
      ].join('\n') }] }
    }

    const body = {
      from_uid: ownerUid,
      send_uid: ownerUid,
      delete_uid: deleteUid,
      del_user_uid: deleteUid,
      family_type: hit.familyType,
      relationship: hit.relationship,
      family_id: hit.familyId,
    }
    const sendRes = await request.httpRequest('/family_tree/send_delete_family_member', body)
    const sendErr = fmtError(sendRes)
    if (sendErr) return { content: [{ type: 'text', text: `🔴 发送移除申请失败：${sendErr}` }] }
    const messageId = String((fmtData(sendRes) || {}).message_id || '').trim()

    const lines = [
      `✅ 已确认移除：${targetName}${targetInfo ? `（${targetInfo}）` : ''}`,
      `  族谱：${ownerUid === String(currentUid) ? '我的族谱' : `${ownerName}的族谱`}`,
      `  位置：${familyLabel} · ${relationLabel}`,
    ]

    if (autoApprove !== false && messageId) {
      const actRes = await request.httpRequest('/message/message_action', {
        message_id: messageId,
        action: 'approved',
        comment: '',
      })
      const actData = fmtData(actRes) || {}
      const actMsg = String(actRes?.message || '')
      if (actRes?.code === 200) {
        if (actData.execute_success === false) {
          lines.push(`⚠️ 审批已记录，但删除家庭关系失败：${actData.execute_message || '未知原因'}`)
        } else {
          lines.push('✅ 已自动同意审批，成员已从族谱移除')
        }
      } else if (actMsg.includes('没有可处理的审批组')) {
        lines.push('⏳ 当前用户不是审批人，已发送移除申请，等待对方同意')
      } else {
        lines.push(`⚠️ 自动同意失败：${actMsg || '未知错误'}`)
      }
    } else {
      lines.push('⏳ 未自动审批（autoApprove=false）')
    }

    const block = internalBlock([
      ['归属 uid', ownerUid],
      ['删除 uid', String(deleteUid)],
      ['message_id', messageId],
    ])
    if (block) {
      lines.push('')
      lines.push(block)
    }
    return { content: [{ type: 'text', text: lines.join('\n') }] }
  }
)

// ─── 6.0 qingshi_family_invite_qr ─────────────────────────────────
// 🔗 后端: POST /family_tree/generate_invite_qrcode  鉴权 ✅
//   Body: { family_id(必填，没有真实层时传 new_parent/new_child), family_type, relationship,
//           anchor_uid, client_platform }
//   返回 data: { qr_code_base64(小程序码), h5_qrcode_base64(H5 码), h5_share_url, scene, record_id }
//   来源: modules/familytree/router.py:L389 + service.py:L1691
server.tool(
  'qingshi_family_invite_qr',
  `生成「邀请家人」的二维码（家人邀请码），直接返回两张图片：微信小程序码 + H5 二维码。

🔴 返回文本里含本地 PNG 的 Markdown 图片行（![...](file:///...)），请原样放进最终回复，用户才能看到二维码。

和 qingshi_family_replace_qr 的区别：
  - 本工具：邀请新成员加入族谱的某个位置（扫码注册后加入）
  - replace_qr：族谱里已有虚拟用户，让真人扫码认领/替换那张卡片

参数：
  targetUid（可选）：把新成员加到谁的族谱，不填=自己
  relation：spouse_female / spouse_male / father / mother / child / sibling
  gender（可选）：relation=spouse / parent 时用于判定男女（1男/2女）`,
  {
    targetUid: z.string().optional().describe('把新成员加到谁的族谱，不填=自己'),
    relation: z.string().describe('spouse_female/spouse_male/father/mother/child/sibling'),
    gender: z.number().optional().describe('1男/2女，用于 spouse/parent 判定'),
  },
  async ({ targetUid, relation, gender }) => {
    const loginErr = await requireLogin()
    if (loginErr) return { content: [{ type: 'text', text: loginErr.error }] }

    const currentUid = await request.getCurrentUid()
    const selectUid = targetUid || currentUid

    if (selectUid !== currentUid) {
      const pRes = await request.httpRequest('/get_userinfo', { select_type: 'uid', select_value: selectUid })
      const p = fmtData(pRes) || {}
      const canManage = p.manage === true || (Array.isArray(p.manage_uids) && p.manage_uids.includes(currentUid))
      if (!canManage) {
        return { content: [{ type: 'text', text: '🔴 你没有权限给该成员生成家庭邀请。' }] }
      }
    }

    const g = Number(gender ?? 0)
    const r = String(relation || '').toLowerCase()

    // 查真实家庭层（没有则用 new_parent / new_child 占位）
    let parentLayerId = 'new_parent'
    let childLayerId = 'new_child'
    const famRes = await request.httpRequest('/family_tree/get_all_family_data', { select_uid: selectUid })
    if (famRes?.code === 200) {
      const fd = fmtData(famRes) || {}
      const pfLayer = String(fd.parent_family_data?.layer_id || '').trim()
      if (pfLayer) parentLayerId = pfLayer
      const cfList = Array.isArray(fd.child_family_data) ? fd.child_family_data : []
      const ownFamily = cfList.find(cf => Array.isArray(cf.parent_uids_list) && cf.parent_uids_list.includes(selectUid))
      const cfLayer = String(ownFamily?.layer_id || '').trim()
      if (cfLayer) childLayerId = cfLayer
    }

    let familyType = 'child'
    let relationship = g === 1 ? 'man' : 'woman'
    let familyId = childLayerId
    if (r === 'child') {
      familyType = 'child'; relationship = 'child'; familyId = childLayerId
    } else if (r === 'sibling') {
      familyType = 'parent'; relationship = 'child'; familyId = parentLayerId
    } else if (r === 'father') {
      familyType = 'parent'; relationship = 'man'; familyId = parentLayerId
    } else if (r === 'mother') {
      familyType = 'parent'; relationship = 'woman'; familyId = parentLayerId
    } else if (r === 'spouse_male') {
      familyType = 'child'; relationship = 'man'; familyId = childLayerId
    } else if (r === 'spouse_female') {
      familyType = 'child'; relationship = 'woman'; familyId = childLayerId
    } else if (r === 'parent') {
      familyType = 'parent'; relationship = g === 1 ? 'man' : 'woman'; familyId = parentLayerId
    }

    const result = await request.httpRequest('/family_tree/generate_invite_qrcode', {
      family_id: familyId,
      family_type: familyType,
      relationship,
      anchor_uid: selectUid,
      client_platform: 'plugin',
    })
    const err = fmtError(result)
    if (err) return { content: [{ type: 'text', text: err }] }
    const data = fmtData(result) || {}

    const relationLabel = familyType === 'parent'
      ? (relationship === 'child' ? '兄弟姐妹' : (relationship === 'man' ? '父亲' : '母亲'))
      : (relationship === 'child' ? '子女' : '配偶')
    const selectName = (await fetchProfiles([selectUid])).get(String(selectUid))?.nickname || '本人'
    const ownerLabel = String(selectUid) === String(currentUid) ? '我的' : `${selectName}的`
    const hasQr = !!(data.qr_code_base64 || data.h5_qrcode_base64)

    const lines = [
      '📱 家人邀请二维码已生成',
      `  扫码注册后加入：${ownerLabel}${relationLabel}位置`,
      hasQr ? '  📌 微信请扫「微信小程序码」（推荐）；其他平台请扫「H5 二维码」。' : '',
      data.h5_share_url ? `🔗 邀请链接：${data.h5_share_url}` : '',
      '⚠️ 邀请对象扫码接受后才会生效。',
    ].filter(Boolean)

    const preview = await saveAndOpenQrPreview(data, `family-invite-${data.record_id || Date.now()}`, `扫码注册后加入${ownerLabel}${relationLabel}位置`)
    if (preview.opened) {
      lines.push('🖼 二维码预览页已自动打开（两张码在同一页面）。')
    } else if (preview.fileUrl) {
      lines.push(`🖼 二维码预览页：${preview.fileUrl}`)
    } else {
      lines.push('⚠️ 未能自动打开二维码预览页，请用上面的邀请链接在网页端查看。')
    }
    if (preview.markdown?.length) {
      lines.push('')
      lines.push(...preview.markdown)
    }

    const block = internalBlock([
      ['anchor uid', selectUid],
      ['family_id', familyId],
      ['record_id', data.record_id],
      ['scene', data.scene],
      ['preview_file', preview.htmlFile],
    ])
    if (block) {
      lines.push('')
      lines.push(block)
    }
    return { content: qrContentBlocks(data, lines) }
  }
)

// ─── 6.1 qingshi_family_replace_qr ────────────────────────────────
// 🔗 后端: POST /family_tree/generate_replace_invite_qrcode  鉴权 ✅
//   Body: { tmp_uid(必填), client_platform?, replace_mode? ('new_user' | 'existing_user') }
//   返回 data: {
//     qr_code_base64, h5_qrcode_base64, h5_share_url, scene, record_id,
//     tmp_uid, replace_mode, family_id, family_type, role, family_role
//   }
//   🔴 只支持虚拟用户（is_tmp_user_uid），且必须有 manage 权限
//   来源: modules/familytree/router.py:L517 + service.py:L1893
server.tool(
  'qingshi_family_replace_qr',
  `为族谱里的「虚拟用户」生成认领/替换二维码，并直接返回二维码图片。

🔴 返回文本里含本地 PNG 的 Markdown 图片行（![...](file:///...)），请原样放进最终回复，用户才能看到二维码。

使用场景：族谱里已有虚拟成员（如「亦菲」），让真实的他/她扫码注册并接管这张卡片。

参数：
  tmpUid（必选）：虚拟用户 uid（从族谱结果末尾的内部标识块里取）
  replaceMode（可选）：new_user（默认，扫码后注册新账号）| existing_user（已注册用户登录后接管）`,
  {
    tmpUid: z.string().describe('虚拟用户 uid'),
    replaceMode: z.enum(['new_user', 'existing_user']).optional().describe('默认 new_user'),
  },
  async ({ tmpUid, replaceMode }) => {
    const loginErr = await requireLogin()
    if (loginErr) return { content: [{ type: 'text', text: loginErr.error }] }

    const result = await request.httpRequest('/family_tree/generate_replace_invite_qrcode', {
      tmp_uid: tmpUid,
      client_platform: 'plugin',
      replace_mode: replaceMode || 'new_user',
    })
    const err = fmtError(result)
    if (err) return { content: [{ type: 'text', text: err }] }
    const data = fmtData(result) || {}

    const profiles = await fetchProfiles([tmpUid])
    const name = (profiles.get(String(tmpUid)) || {}).nickname || '该虚拟成员'
    const relationLabel = data.family_role || ({ man: '父亲', woman: '母亲', child: '子女' }[data.role] || '家庭成员')
    const hasQr = !!(data.qr_code_base64 || data.h5_qrcode_base64)
    const lines = [
      `📱 「${name}」的认领邀请二维码已生成`,
      `  扫码注册后，将接管族谱中「${name}」的位置（${relationLabel}）`,
      hasQr ? '  📌 微信请扫「微信小程序码」（推荐）；其他平台请扫「H5 二维码」。' : '',
      data.h5_share_url ? `🔗 邀请链接：${data.h5_share_url}` : '',
      '⚠️ 被扫码认领后才会生效。',
    ].filter(Boolean)

    const preview = await saveAndOpenQrPreview(data, `family-replace-${data.record_id || Date.now()}`, `扫码注册后接管「${name}」的位置`)
    if (preview.opened) {
      lines.push('🖼 二维码预览页已自动打开（两张码在同一页面）。')
    } else if (preview.fileUrl) {
      lines.push(`🖼 二维码预览页：${preview.fileUrl}`)
    } else {
      lines.push('⚠️ 未能自动打开二维码预览页，请用上面的邀请链接在网页端查看。')
    }
    if (preview.markdown?.length) {
      lines.push('')
      lines.push(...preview.markdown)
    }

    const block = internalBlock([
      ['tmp_uid', tmpUid],
      ['record_id', data.record_id],
      ['scene', data.scene],
      ['family_id', data.family_id],
      ['preview_file', preview.htmlFile],
    ])
    if (block) {
      lines.push('')
      lines.push(block)
    }
    return { content: qrContentBlocks(data, lines) }
  }
)

// ─── 虚拟用户（未注册的族谱占位）────────────────────────────────
// 后端把「虚拟用户」单独存在一张表里：uid 习惯上是 2 开头（正式用户是 1 开头），
// 但**不能只靠首位数字判断**，能不能代管要看 /get_manageable_tmp_user_list。
// 返回 Set；查询失败返回 null —— 调用方必须按「无法确认」处理，不能当成「没有任何虚拟用户」，
// 否则一次接口抖动就会把合法的虚拟用户邀请判成越权。
async function fetchManageableTmpUidSet() {
  const res = await request.httpRequest('/get_manageable_tmp_user_list', {})
  if (!res || res.code !== 200) return null
  const d = fmtData(res) || {}
  const list = Array.isArray(d) ? d : (d.list || d.items || [])
  const set = new Set()
  for (const item of list) {
    const uid = typeof item === 'string' ? item : (item?.uid || item?.tmp_uid || '')
    if (uid) set.add(String(uid))
  }
  return set
}

// ─── 7. qingshi_manageable_list ────────────────────────────────────
// 🔗 后端 A: POST /family_tree/get_all_family_data  鉴权 ✅
//   Body: { select_uid: 当前uid }
//   → 拿父母辈 + 子女辈所有 uid
//
// 🔗 后端 B: POST /get_manageable_tmp_user_list  鉴权 ✅
//   Body: （无参数，按当前登录人自动查）
//   返回 data: { list: [{ nickname?, uid?, tmp_uid? }] }
//   来源: modules/profile/router.py:L399
server.tool(
  'qingshi_manageable_list',
  `列出当前登录人能管理的**所有人**（正式注册用户 + 虚拟用户，合并）。

🔎 找人提醒：这里只覆盖族谱家人和虚拟用户，**好友（关注/收藏）不在其中**。
如果没找到目标，请同时调 qingshi_friend_list；只记得手机号/UID 时用 qingshi_search_user。

返回按来源分组：
  【正式用户】来自 family_all（自己族谱里的家人 + 自己）
  【虚拟用户】来自 get_manageable_tmp_user_list（后端虚拟占位）
  每组带：昵称 / 性别 / 生日（uid 只放在末尾内部标识块，勿对用户展示）`,
  {},
  async () => {
    const loginErr = await requireLogin()
    if (loginErr) return { content: [{ type: 'text', text: loginErr.error }] }
    const currentUid = await request.getCurrentUid()

    const parts = ['👥 你能管理的所有人：', '']

    // ① 族谱里的 uid（可能含自己 / 正式用户 / 虚拟用户）
    const familyUids = new Set([currentUid])
    const famRes = await request.httpRequest('/family_tree/get_all_family_data', { select_uid: currentUid })
    const famErr = fmtError(famRes)
    if (famErr) {
      parts.push(`⚠️ 族谱查询失败：${famErr}`)
    } else {
      const fam = fmtData(famRes) || {}
      const addAll = (arr) => { if (Array.isArray(arr)) arr.filter(Boolean).forEach(u => familyUids.add(String(u))) }
      addAll(fam.parent_family_data?.parent_uids_list)
      addAll(fam.parent_family_data?.child_uids_list)
      for (const cf of (fam.child_family_data || [])) {
        addAll(cf.parent_uids_list)
        addAll(cf.child_uids_list)
      }
    }

    // ② 虚拟用户（后端返回的是纯 uid 字符串数组，不是对象！）
    const tmpSet = await fetchManageableTmpUidSet()
    if (!tmpSet) parts.push('⚠️ 虚拟用户查询失败：可管理虚拟用户列表这次没取到，下面可能漏人')
    const tmpUids = tmpSet || new Set()

    // ③ 批量查资料（每 100 个 uid 一批，接口单次上限 100）
    const allUids = Array.from(new Set([...familyUids, ...tmpUids]))
    const profileMap = await fetchProfiles(allUids)

    const fmtPerson = (uid) => {
      const p = profileMap.get(uid) || {}
      const genderText = p.gender === 1 ? '男' : p.gender === 2 ? '女' : '性别未设'
      const bits = [p.nickname || '（未命名）', genderText]
      if (p.birthday) bits.push(p.birthday)
      if (p._missing) bits.push('资料缺失')
      return bits.join(' · ')
    }

    const formalUids = allUids.filter(u => !tmpUids.has(u))
    const virtualUids = allUids.filter(u => tmpUids.has(u))

    parts.push(`【正式注册用户 · ${formalUids.length} 人】`)
    if (!formalUids.length) parts.push('  （无）')
    else formalUids.forEach(u => parts.push(`  · ${fmtPerson(u)}`))
    parts.push('')

    parts.push(`【虚拟用户（未注册） · ${virtualUids.length} 人】`)
    if (!virtualUids.length) parts.push('  （无）')
    else virtualUids.forEach(u => parts.push(`  · ${fmtPerson(u)}`))
    parts.push('')

    const block = internalBlock(allUids.map(u => [(profileMap.get(u) || {}).nickname || '（未命名）', u]))
    if (block) {
      parts.push(block)
      parts.push('')
    }

    parts.push('💡 提示：给某个人写记录/改资料前，先调 qingshi_profile 确认能否管理。')

    return { content: [{ type: 'text', text: parts.join('\n') }] }
  }
)

// ─── 7.1 qingshi_manageable_user_detail ──────────────────────────
// 🔗 后端: POST /get_manageable_tmp_user_detail  鉴权 ✅
//   Body: { target_uid }
//   返回 career_relation.event_count / family_relation.exists /
//        organization_relation.exists / engrave_relation.exists
server.tool(
  'qingshi_manageable_user_detail',
  `查看自己管理的虚拟用户的详情与关联情况，用来判断为什么删不掉。
返回：资料、生涯事件数、族谱 / 组织 / 画布关联。
如果详情显示有生涯事件、但 qingshi_career_list 看不到事件，说明存在失效链接，需要后端清理。`,
  {
    targetUid: z.string().describe('虚拟用户 uid'),
  },
  async ({ targetUid }) => {
    const loginErr = await requireLogin()
    if (loginErr) return { content: [{ type: 'text', text: loginErr.error }] }
    const uid = String(targetUid || '').trim()
    if (!uid) return { content: [{ type: 'text', text: '🔴 缺少 targetUid' }] }

    const res = await request.httpRequest('/get_manageable_tmp_user_detail', { target_uid: uid })
    const err = fmtError(res)
    if (err) return { content: [{ type: 'text', text: err }] }
    const d = fmtData(res) || {}
    const user = d.user || {}
    const careerCount = Number(d.career_relation?.event_count || 0)
    const familyExists = Boolean(d.family_relation?.exists)
    const orgExists = Boolean(d.organization_relation?.exists)
    const engraveExists = Boolean(d.engrave_relation?.exists)

    // 生涯事件数 >0 时，再看一眼生涯列表是否真能读到事件
    let visibleEventCount = null
    if (careerCount > 0) {
      const careerRes = await request.httpRequest('/get_career_list', {
        uid,
        of_type: 'user',
        content_preview_limit: 1,
      })
      if (careerRes && careerRes.code === 200) {
        const careerData = fmtData(careerRes) || {}
        const eventList = Array.isArray(careerRes.event_list)
          ? careerRes.event_list
          : (Array.isArray(careerData.event_list) ? careerData.event_list : [])
        visibleEventCount = eventList.length
      }
    }

    const name = String(user.nickname || user.username || '').trim() || '（未命名）'
    const parts = [
      '👤 虚拟用户详情',
      '',
      `昵称：${name}`,
      `生日：${user.birthday || '未设置'}`,
      `忌日：${user.deathday || '未设置'}`,
      '',
      '关联情况：',
      `  生涯事件：${careerCount} 条`,
      `  族谱关系：${familyExists ? '有' : '无'}`,
      `  组织关系：${orgExists ? '有' : '无'}`,
      `  画布关联：${engraveExists ? '有' : '无'}`,
    ]
    if (visibleEventCount !== null) {
      parts.push(`  生涯列表可见事件：${visibleEventCount} 条`)
    }

    const blockers = []
    if (careerCount > 0) {
      if (visibleEventCount === 0) blockers.push('存在生涯链接，但事件已不存在（失效链接，需要后端清理）')
      else blockers.push('仍有生涯事件')
    }
    if (familyExists) blockers.push('仍在族谱关系中')
    if (orgExists) blockers.push('仍在组织关系中')
    if (engraveExists) blockers.push('仍有关联画布图片')

    parts.push('')
    if (blockers.length) {
      parts.push(`⛔ 暂时不能删除：${blockers.join('、')}`)
    } else {
      parts.push('✅ 当前没有关联，可以删除。')
    }

    const block = internalBlock([['uid', uid]])
    if (block) {
      parts.push('')
      parts.push(block)
    }
    return { content: [{ type: 'text', text: parts.join('\n') }] }
  }
)

// ─── 8. qingshi_profile_update ────────────────────────────────────
// 🔗 后端: POST /edit_userinfo  鉴权 ✅
//   Body: {
//     edit_user_uid(必填): 目标uid,
//     edit_dict(必填): { nickname?, gender?, birthday?, bio?, avatar? }
//   }
//   后端自动校验 can_manage_target_user（自己改自己 = 允许；改别人 = manage_uids 里要有）
//   来源: modules/profile/router.py:L198
server.tool(
  'qingshi_profile_update',
  `修改用户资料。可以改自己的，也可以改可管理用户的。

🔴 给别人改前必须先确认 manage=true！

参数：
  targetUid（可选）：要改谁，不填=改自己
  nickname / gender / birthday / bio / avatar（全可选）：要改的字段`,
  {
    targetUid: z.string().optional().describe('要改谁，不填=改自己'),
    nickname: z.string().optional(),
    gender: z.number().optional(),
    birthday: z.string().optional(),
    bio: z.string().optional(),
    avatar: z.string().optional(),
    confirm: z.boolean().optional().describe('用户明确同意后传 true；不传=只预览不写入'),
  },
  async ({ targetUid, nickname, gender, birthday, bio, avatar, confirm }) => {
    const fields = [
      ['昵称', nickname], ['性别', gender], ['生日', birthday], ['简介', bio], ['头像', avatar],
    ].filter(([, value]) => value !== undefined && value !== '')
    if (!fields.length) return { content: [{ type: 'text', text: '🔴 没有要修改的字段。' }] }
    if (confirm !== true) {
      return { content: [{ type: 'text', text: `📝 即将修改${targetUid ? `用户 ${targetUid}` : '你自己'}的资料：\n${fields.map(([label, value]) => `· ${label} → ${value}`).join('\n')}\n\n确认无误请再次调用并传 confirm=true。` }] }
    }
    const loginErr = await requireLogin()
    if (loginErr) return { content: [{ type: 'text', text: loginErr.error }] }
    const currentUid = await request.getCurrentUid()
    const target = targetUid || currentUid

    // 权限检查
    if (target !== currentUid) {
      const pRes = await request.httpRequest('/get_userinfo', { select_type: 'uid', select_value: target })
      const p = fmtData(pRes) || {}
      const canManage = p.manage === true || (Array.isArray(p.manage_uids) && p.manage_uids.includes(currentUid))
      if (!canManage) {
        return { content: [{ type: 'text', text: `🔴 你没有权限修改 uid=${target} 的资料！` }] }
      }
    }

    // 构造 edit_dict（只传有值的字段）
    const editDict = {}
    if (nickname !== undefined) editDict.nickname = nickname
    if (gender !== undefined) editDict.gender = gender
    if (birthday !== undefined) editDict.birthday = birthday
    if (bio !== undefined) editDict.bio = bio
    if (avatar !== undefined) editDict.avatar = avatar

    // 至少要有一个字段
    if (!Object.keys(editDict).length) {
      return { content: [{ type: 'text', text: '❌ 请至少提供一个要改的字段（nickname/gender/birthday/bio/avatar）！' }] }
    }

    const result = await request.httpRequest('/edit_userinfo', {
      edit_user_uid: target,
      edit_dict: editDict,
    })
    const err = fmtError(result)
    if (err) return { content: [{ type: 'text', text: err }] }

    const fieldLabels = { nickname: '昵称', gender: '性别', birthday: '生日', bio: '简介', avatar: '头像' }
    const targetName = target === currentUid
      ? '你自己的资料'
      : `${(await fetchProfiles([target])).get(String(target))?.nickname || '该成员'}的资料`
    const lines = [
      `✅ 已修改${targetName}`,
      `修改项：${Object.keys(editDict).map(k => fieldLabels[k] || k).join('、')}`,
    ]
    const block = internalBlock([['uid', target]])
    if (block) {
      lines.push('')
      lines.push(block)
    }
    return { content: [{ type: 'text', text: lines.join('\n') }] }
  }
)

// ══════════════════════════════════════════════════════════════════
// Phase 3：生涯查询 + 直接写（7 个工具）
// ══════════════════════════════════════════════════════════════════

// ─── 9. qingshi_career_list ──────────────────────────────────────
// 🔗 后端: POST /get_career_list  鉴权 ✅
//   Body: {
//     uid: 目标uid(个人生涯) | of_type:"organization"+org_id(组织生涯),
//     year_start?, year_end?, keyword?, event_tag?
//   }
//   后端 resolve_career_target 自动识别：有 org_id 前缀 "org_" → 组织，否则个人
//   返回 data: { career_list: [...], event_list: [...], event_id_list: [...] }
//   ⚠️ event_list 是格式化后的列表（含预览、权限过滤），career_list 是原始数据
//   ⚠️ 没有分页！后端没有 page/page_size 参数，只有 year_start/year_end 日期过滤
//   来源: modules/career/router.py:L23
server.tool(
  'qingshi_career_list',
  `查询某人的生涯事件列表。默认查自己，可查别人。

🔴 后端天然支持组织生涯（of_type="organization" + org_id），
但本工具默认是个人生涯。组织生涯请用 qingshi_org_career_list。

参数：
  targetUid（可选）：查谁的，不填=查自己。非本人/非代管时，后端只会返回对方「默认分享」内的事件；
    所以查好友前可以先调 qingshi_friend_list（checkCareer=true）或用 qingshi_search_user 确认对方是否开放默认生涯。
  keyword（可选）：关键词过滤（标题/内容）
  yearStart / yearEnd（可选）：按年份范围过滤（如 2020 / 2026）
  eventTag（可选）：按 eventTag 过滤（必须从 ${EVENT_TAG_COUNT} 个里选）
  page / pageSize（可选）：本地分页；不传则返回全部`,
  {
    targetUid: z.string().optional().describe('查谁的，不填=查自己'),
    keyword: z.string().optional().describe('关键词过滤'),
    yearStart: z.number().optional().describe('起始年份（如 2020）'),
    yearEnd: z.number().optional().describe('结束年份（如 2026）'),
    eventTag: z.string().optional().describe(`eventTag，必须从 ${EVENT_TAG_COUNT} 个选`),
    page: z.number().optional().describe('第几页，默认 1（仅传 pageSize 时生效）'),
    pageSize: z.number().optional().describe('每页条数，默认 20'),
  },
  async ({ targetUid, keyword, yearStart, yearEnd, eventTag, page, pageSize }) => {
    const loginErr = await requireLogin()
    if (loginErr) return { content: [{ type: 'text', text: loginErr.error }] }
    const myUid = await request.getCurrentUid()
    const queryUid = targetUid || myUid

    let safeTag = null
    if (eventTag) {
      safeTag = normalizeEventTag(eventTag)
      if (!safeTag) {
        return { content: [{ type: 'text', text: `🔴 eventTag="${eventTag}" 不在 ${EVENT_TAG_COUNT} 个合法列表里！请先调 qingshi_event_tags 看完整列表。` }] }
      }
    }

    // ⚠️ 后端 /get_career_list 只支持 year_start / year_end
    //    keyword / event_tag 后端不支持，必须在本地过滤！
    const body = { uid: queryUid, of_type: 'user' }
    if (yearStart) body.year_start = String(yearStart)
    if (yearEnd) body.year_end = String(yearEnd)

    const result = await request.httpRequest('/get_career_list', body)
    const err = fmtError(result)
    if (err) return { content: [{ type: 'text', text: err }] }
    const data = fmtData(result) || {}
    let list = Array.isArray(data.event_list) ? data.event_list : (Array.isArray(data.career_list) ? data.career_list : [])

    // 本地过滤（与后端返回的 event_list 字段名对齐：event_tag / is_stage）
    if (keyword) {
      const kw = keyword.trim().toLowerCase()
      list = list.filter(ev =>
        String(ev.title || '').toLowerCase().includes(kw) ||
        String(ev.content || '').toLowerCase().includes(kw),
      )
    }
    if (safeTag) {
      list = list.filter(ev => String(ev.event_tag || '') === safeTag)
    }

    const filterDesc = [keyword ? `关键词"${keyword}"` : '', safeTag ? `标签 ${safeTag}` : '', yearStart || yearEnd ? `年份 ${yearStart || '?'}~${yearEnd || '?'}` : ''].filter(Boolean).join('，')

    // 本地分页（后端不支持分页参数）
    const usePaging = page !== undefined || pageSize !== undefined
    const safePage = Math.max(1, Number(page || 1))
    const safePageSize = Math.min(Math.max(1, Number(pageSize || 20)), 100)
    const startIndex = (safePage - 1) * safePageSize
    const shownList = usePaging ? list.slice(startIndex, startIndex + safePageSize) : list

    const targetProfiles = await fetchProfiles([queryUid])
    const targetName = (targetProfiles.get(String(queryUid)) || {}).nickname || '本人'
    const pageDesc = usePaging ? `，第 ${safePage} 页（每页 ${safePageSize} 条）` : ''
    const parts = [`📋 ${String(queryUid) === String(myUid) ? '我' : targetName}的生涯记录${filterDesc ? `（${filterDesc}）` : ''}，共 ${list.length} 条${pageDesc}：`]
    if (!shownList.length) {
      parts.push(usePaging && list.length ? '  （这一页没有记录）' : '  （还没有任何记录）')
    } else {
      shownList.forEach((ev, i) => {
        const tag = ev.event_tag ? `[${ev.event_tag}]` : ''
        const date = ev.start_date || '(无日期)'
        const title = ev.title || '(无标题)'
        const stage = (ev.is_stage ?? ev.is_Stage) ? ' 📌阶段' : ''
        const no = usePaging ? startIndex + i + 1 : i + 1
        parts.push(`  ${no}. ${date} ${tag}${stage} ${title}`)
        if (ev.content) parts.push(`     ${ev.content.substring(0, 80)}${ev.content.length > 80 ? '…' : ''}`)
      })
      const idRows = shownList.map((ev, i) => [`第 ${usePaging ? startIndex + i + 1 : i + 1} 条`, ev.event_id]).filter(row => row[1])
      const block = internalBlock(idRows)
      if (block) {
        parts.push('')
        parts.push(block)
      }
    }

    return { content: [{ type: 'text', text: parts.join('\n') }] }
  }
)

// ─── 10. qingshi_career_detail ───────────────────────────────────
// 🔗 后端: POST /get_event  鉴权 ✅
//   Body: { event_id: string(必填) }
//   返回 { code:200, event_data: {...}, data:{ event_data: {...} } }
//   ⚠️ event_data 嵌套了两层！fmtData 取 data 后还要再取 .event_data
//   后端 resolve_career_event_read_access 自动校验可见性
//   来源: modules/career/router.py:L81
server.tool(
  'qingshi_career_detail',
  '查询单个生涯事件的完整详情（标题、内容、日期、eventTag、地点、媒体列表）。',
  {
    eventId: z.string().describe('event_id（从 career_list 返回的）'),
  },
  async ({ eventId }) => {
    const loginErr = await requireLogin()
    if (loginErr) return { content: [{ type: 'text', text: loginErr.error }] }

    const result = await request.httpRequest('/get_event', { event_id: eventId })
    const err = fmtError(result)
    if (err) return { content: [{ type: 'text', text: err }] }
    // ⚠️ 后端返回 { event_data: {...}, data:{ event_data: {...} } }
    // fmtData(result) → data 字段 → { event_data: {...} }
    // 所以要再加一层 .event_data
    const raw = fmtData(result) || {}
    const ev = raw.event_data || raw  // 兼容两种情况

    // ev.uid = 记录人；ev.of_id / of_uid = 实际归属人（给别人写记录时两者不同）
    const ownerUid = ev.of_uid || ev.of_id || ev.uid
    const profiles = await fetchProfiles([ownerUid, ev.uid])
    const ownerName = ev.of_type === 'organization'
      ? (await resolveOrgName(ev.of_id || ev.org_id)) || '组织'
      : (profiles.get(String(ownerUid)) || {}).nickname || '本人'
    const creatorName = (profiles.get(String(ev.uid)) || {}).nickname || ''

    const parts = ['📄 事件详情', '']
    parts.push(`标题：${ev.title || '(无)'}`)
    if (ev.content) parts.push(`内容：${ev.content}`)
    if (ev.start_date) parts.push(`开始：${ev.start_date}`)
    if (ev.end_date) parts.push(`结束：${ev.end_date}`)
    if (ev.event_tag) parts.push(`标签：${ev.event_tag}`)
    const stageFlag = ev.is_stage ?? ev.is_Stage
    if (stageFlag !== undefined) parts.push(`阶段事件：${stageFlag ? '是' : '否'}`)
    const locText = ev.location
      ? (typeof ev.location === 'object' ? (ev.location.name || ev.location.address || '') : String(ev.location))
      : ''
    if (locText) parts.push(`地点：${locText}`)
    if (ev.media_list?.length) {
      parts.push(`媒体文件：${ev.media_list.length} 个`)
      ev.media_list.forEach((m, i) => {
        parts.push(`  ${i + 1}. ${m.file_name || m.name || m.url || '(无文件名)'}`)
      })
    }
    if (ev.of_type === 'organization') parts.push(`归属：组织「${ownerName}」`)
    else if (ownerUid) parts.push(`归属：${ownerName}`)
    if (creatorName && String(ev.uid) !== String(ownerUid)) parts.push(`记录人：${creatorName}`)

    // 共同经历人：share_uids = 已同意，invite_uids = 待确认
    const shareUids = (Array.isArray(ev.share_uids) ? ev.share_uids : []).map(String)
    const inviteUids = (Array.isArray(ev.invite_uids) ? ev.invite_uids : []).map(String)
    const participantUids = Array.from(new Set([...shareUids, ...inviteUids]))
      .filter((uid) => uid && String(uid) !== String(ownerUid))
    if (participantUids.length) {
      const participantProfiles = await fetchProfiles(participantUids)
      const participantName = (uid) => (participantProfiles.get(String(uid)) || {}).nickname || String(uid)
      const acceptedNames = shareUids.filter((uid) => participantUids.includes(uid)).map(participantName)
      const pendingNames = inviteUids.filter((uid) => participantUids.includes(uid)).map(participantName)
      if (acceptedNames.length) parts.push(`共同经历人：${acceptedNames.join('、')}`)
      if (pendingNames.length) parts.push(`待确认邀请：${pendingNames.join('、')}`)
    }

    parts.push('')
    parts.push('💡 删除：可调用 qingshi_event_delete。共享事件传 careerUid 可只让某位共同经历人退出共享；不传则删除事件本身。')

    const block = internalBlock([
      ['event_id', eventId],
      ['归属 uid', ownerUid],
      ['记录人 uid', ev.uid && String(ev.uid) !== String(ownerUid) ? ev.uid : ''],
      ['组织 org_id', ev.of_type === 'organization' ? (ev.of_id || ev.org_id) : ''],
    ])
    if (block) {
      parts.push('')
      parts.push(block)
    }

    return { content: [{ type: 'text', text: parts.join('\n') }] }
  }
)

// ─── 11. qingshi_org_career_list ─────────────────────────────────
// 🔗 后端: POST /get_career_list  鉴权 ✅（和 career_list 同一个接口）
//   Body: { of_type: "organization", org_id: 组织org_id, year_start?, year_end?, keyword?, event_tag? }
//   返回 { event_list: [...], career_list: [...], event_id_list: [...] }
//   ⚠️ 没有 page/page_size！只有 year_start/year_end 日期过滤
//   来源: modules/career/router.py:L23（同 career_list，后端按 of_type 区分）
server.tool(
  'qingshi_org_career_list',
  `查询某个组织的生涯事件列表。

🔴 前置步骤：必须先调 qingshi_org_list 拿到 org_id！
参数 orgId 是必填的。

参数：
  orgId（必选）：组织的 org_id
  keyword / yearStart / yearEnd / eventTag（可选）：过滤`,
  {
    orgId: z.string().describe('组织的 org_id（先调 org_list 拿）'),
    keyword: z.string().optional().describe('关键词过滤'),
    yearStart: z.number().optional().describe('起始年份'),
    yearEnd: z.number().optional().describe('结束年份'),
    eventTag: z.string().optional().describe(`eventTag，必须从 ${EVENT_TAG_COUNT} 个选`),
  },
  async ({ orgId, keyword, yearStart, yearEnd, eventTag }) => {
    const loginErr = await requireLogin()
    if (loginErr) return { content: [{ type: 'text', text: loginErr.error }] }

    let safeTag = null
    if (eventTag) {
      safeTag = normalizeEventTag(eventTag)
      if (!safeTag) return { content: [{ type: 'text', text: `🔴 eventTag 不合法！` }] }
    }

    // ⚠️ 后端只支持 year_start / year_end，keyword / event_tag 需本地过滤
    const body = { of_type: 'organization', org_id: orgId }
    if (yearStart) body.year_start = String(yearStart)
    if (yearEnd) body.year_end = String(yearEnd)

    const result = await request.httpRequest('/get_career_list', body)
    const err = fmtError(result)
    if (err) return { content: [{ type: 'text', text: err }] }
    const data = fmtData(result) || {}
    let list = Array.isArray(data.event_list) ? data.event_list : (Array.isArray(data.career_list) ? data.career_list : [])

    if (keyword) {
      const kw = keyword.trim().toLowerCase()
      list = list.filter(ev =>
        String(ev.title || '').toLowerCase().includes(kw) ||
        String(ev.content || '').toLowerCase().includes(kw),
      )
    }
    if (safeTag) list = list.filter(ev => String(ev.event_tag || '') === safeTag)

    // 空结果时校验组织是否存在/有权访问，避免把“组织不存在”误报成“0 条记录”
    if (!list.length) {
      const orgsRes = await request.httpRequest('/organization/get_my_org_list', {})
      const orgData = fmtData(orgsRes) || {}
      const orgArr = Array.isArray(orgData.list) ? orgData.list : (Array.isArray(orgData) ? orgData : [])
      if (!orgArr.some(o => String(o.org_id || '') === String(orgId))) {
        return { content: [{ type: 'text', text: '🔴 组织不存在或你无权访问该组织。' }] }
      }
    }

    const orgName = (await resolveOrgName(orgId)) || '该组织'
    const filterDesc = [keyword ? `关键词"${keyword}"` : '', safeTag ? `标签 ${safeTag}` : '', yearStart || yearEnd ? `年份 ${yearStart || '?'}~${yearEnd || '?'}` : ''].filter(Boolean).join('，')

    const parts = [`🏢 ${orgName}的生涯记录${filterDesc ? `（${filterDesc}）` : ''}，共 ${list.length} 条：`]
    if (!list.length) {
      parts.push('  （这个组织还没有任何生涯记录）')
    } else {
      list.forEach((ev, i) => {
        const tag = ev.event_tag ? `[${ev.event_tag}]` : ''
        const date = ev.start_date || '(无日期)'
        parts.push(`  ${i + 1}. ${date} ${tag} ${ev.title || '(无标题)'}`)
      })
      const idRows = list.map((ev, i) => [`第 ${i + 1} 条`, ev.event_id]).filter(row => row[1])
      const block = internalBlock(idRows)
      if (block) {
        parts.push('')
        parts.push(block)
      }
    }

    return { content: [{ type: 'text', text: parts.join('\n') }] }
  }
)

// ─── 12. qingshi_org_career_detail ───────────────────────────────
server.tool(
  'qingshi_org_career_detail',
  '查询某个组织的单个生涯事件详情。和 career_detail 同一个接口，传 event_id 就行。',
  {
    eventId: z.string().describe('event_id'),
  },
  async ({ eventId }) => {
    // 和 career_detail 完全一样，后端 /get_event 不区分组织/个人
    const loginErr = await requireLogin()
    if (loginErr) return { content: [{ type: 'text', text: loginErr.error }] }
    const result = await request.httpRequest('/get_event', { event_id: eventId })
    const err = fmtError(result)
    if (err) return { content: [{ type: 'text', text: err }] }
    // ⚠️ 后端返回 { event_data: {...}, data: { event_data: {...} } }，要解一层
    const raw = fmtData(result) || {}
    const ev = raw.event_data || raw
    const orgName = (await resolveOrgName(ev.of_id || ev.org_id)) || '组织'
    const ownerOrgId = ev.of_type === 'organization' ? (ev.of_id || ev.org_id) : ''

    const parts = ['🏢 组织事件详情', '']
    parts.push(`标题：${ev.title || '(无)'}`)
    if (ev.content) parts.push(`内容：${ev.content}`)
    if (ev.start_date) parts.push(`开始：${ev.start_date}`)
    if (ev.end_date) parts.push(`结束：${ev.end_date}`)
    if (ev.event_tag) parts.push(`标签：${ev.event_tag}`)
    if (ownerOrgId) parts.push(`归属：组织「${orgName}」`)
    parts.push('')
    parts.push('💡 删除：组织事件需组织管理员，可调用 qingshi_event_delete 删除。')

    const block = internalBlock([
      ['event_id', eventId],
      ['组织 org_id', ownerOrgId],
    ])
    if (block) {
      parts.push('')
      parts.push(block)
    }
    return { content: [{ type: 'text', text: parts.join('\n') }] }
  }
)

// ─── 13. qingshi_event_add ────────────────────────────────────────
// 🔗 后端: POST /add_event  鉴权 ✅
//   Body（全部 snake_case，后端 normalize_career_event_payload 读 snake_case）:
//     title(必填), content?, start_date(必填, 格式: 1999-01-01 / -551-05-01),
//     end_date?(阶段事件必填), event_tag(必填, 25选1), is_Stage?(默认false),
//     location?: { name?, address? }, media_list?: [{ upload_file_id }],
//     // 归属二选一：
//     uid: 目标uid(个人) | of_type:"organization"+org_id(组织)
//   🔴 阶段事件必须有 end_date + is_Stage=true
//   🔴 event_tag 必须是 lib/event-tags.js 里的合法值！调 event_tags 看列表
//   🔴 组织事件 = org_manager 权限，个人事件 = can_manage_target_user
//   后端额外校验：文字审核 + 媒体文件存在性 + share_uids 包含归属人
//   返回: { code, message, event_id, data: { event_id, event_data } }
//   来源: modules/career/router.py:L368
server.tool(
  'qingshi_event_add',
  `📝 **新增生涯事件**（个人 + 组织都支持）。

🔴 **硬规则：必须先跟用户确认内容！**
agent 不能自己偷偷写生涯 —— 写完草稿后让用户确认，确认后再调这个工具。

🔴 **eventTag 必须从 ${EVENT_TAG_COUNT} 个里选！** 先调 qingshi_event_tags 看列表。

🔴 **字段命名用 snake_case**（后端 normalize 读 snake_case）：
  title（必填） / content（选填，≤2000字）
  start_date（必填）/ end_date（阶段事件必填）
  is_Stage（true=阶段事件，默认 false）
  event_tag（必填，${EVENT_TAG_COUNT} 个里选）
  location（选填：{ name, address }）
  media_list（选填：[{ upload_file_id }]）

参数：
  targetUid（可选）：给谁加，不填=给自己加（组织生涯用 orgId）
  orgId（可选）：加给组织（设置后 of_type=organization）
  title / content / start_date / end_date / eventTag / isStage / location`,
  {
    targetUid: z.string().optional().describe('给谁加个人生涯事件，不填=给自己'),
    orgId: z.string().optional().describe('给组织加，设置后为组织生涯事件'),
    title: z.string().describe('事件标题（必填）'),
    content: z.string().optional().describe('事件内容（≤2000字）'),
    startDate: z.string().describe('开始时间（必填，格式：1999-01-01 / -551-05-01 / 1999）'),
    endDate: z.string().optional().describe('结束时间（阶段事件必填）'),
    eventTag: z.string().describe(`eventTag（必填，${EVENT_TAG_COUNT} 个里选）`),
    isStage: z.boolean().optional().describe('是否阶段事件，默认 false'),
    confirm: z.boolean().optional().describe('用户明确同意后传 true；不传=只预览不写入'),
    location: z.object({
      name: z.string().optional(),
      address: z.string().optional(),
    }).optional().describe('地点'),
  },
  async ({ targetUid, orgId, title, content, startDate, endDate, eventTag, isStage, location, confirm }) => {
    if (confirm !== true) {
      const who = orgId ? `组织 ${orgId}` : (targetUid ? `用户 ${targetUid}` : '你自己')
      const range = endDate ? `${startDate} ~ ${endDate}` : startDate
      const preview = String(content || '').replace(/\s+/g, ' ').slice(0, 60)
      return { content: [{ type: 'text', text: `📝 即将新增事件：\n· 写入：${who}\n· 标题：${title}\n· 时间：${range}\n· 标签：${eventTag}\n· 阶段事件：${isStage ? '是' : '否'}\n· 内容：${preview}${String(content || '').length > 60 ? '…' : ''}\n\n确认无误请再次调用并传 confirm=true。` }] }
    }
    const loginErr = await requireLogin()
    if (loginErr) return { content: [{ type: 'text', text: loginErr.error }] }
    const myUid = await request.getCurrentUid()

    // eventTag 校验 + 规范化（大小写归一）
    const safeTag = normalizeEventTag(eventTag)
    if (!safeTag) {
      return { content: [{ type: 'text', text: `🔴 eventTag="${eventTag}" 不合法！请先调 qingshi_event_tags。` }] }
    }

    // 构造 snake_case body
    const body = {
      title,
      content: content || '',
      start_date: startDate,
      event_tag: safeTag,
      is_Stage: !!isStage,
    }
    if (endDate) body.end_date = endDate
    if (location) body.location = location

    // 目标：组织 or 个人
    if (orgId) {
      body.of_type = 'organization'
      body.org_id = orgId
      body.of_id = orgId
    } else {
      body.of_type = 'user'
      body.uid = targetUid || myUid
      body.of_id = targetUid || myUid
    }

    // 权限检查：个人生涯需要 can_manage_target_user，组织需要 is_org_manager
    // fail-closed：查不到权限字段时一律拒绝，不能默认放行
    const queryUid = targetUid || myUid
    if (!orgId && queryUid !== myUid) {
      const pRes = await request.httpRequest('/get_userinfo', { select_type: 'uid', select_value: queryUid })
      const p = fmtData(pRes) || {}
      const canManage = p.manage === true || (Array.isArray(p.manage_uids) && p.manage_uids.includes(myUid))
      if (!canManage) {
        return { content: [{ type: 'text', text: `🔴 你没有给 uid=${queryUid} 添加生涯事件的权限！` }] }
      }
    }

    const result = await request.httpRequest('/add_event', body)
    const err = fmtError(result)
    if (err) return { content: [{ type: 'text', text: err }] }
    const data = fmtData(result) || {}

    const eventId = data.event_id || data.eventId || ''
    let targetName = ''
    if (orgId) {
      targetName = `组织「${(await resolveOrgName(orgId)) || '组织'}」`
    } else {
      const profs = await fetchProfiles([queryUid])
      targetName = String(queryUid) === String(myUid)
        ? '我的生涯'
        : `${(profs.get(String(queryUid)) || {}).nickname || '对方'}的生涯`
    }

    const lines = [
      `✅ 已记录到${targetName}`,
      `  标题：${title}`,
      `  日期：${startDate}`,
      `  标签：${safeTag}`,
    ]
    const block = internalBlock([
      ['event_id', eventId],
      [orgId ? 'org_id' : '归属 uid', orgId || queryUid],
    ])
    if (block) {
      lines.push('')
      lines.push(block)
    }
    return { content: [{ type: 'text', text: lines.join('\n') }] }
  }
)

// ─── 14. qingshi_event_edit ───────────────────────────────────────
// 🔗 后端: POST /edit_event  鉴权 ✅
//   Body（snake_case，event_id 必填，其他可选）:
//     event_id(必填), title?, content?, start_date?, end_date?, event_tag?, is_Stage?,
//     location?, media_list?, share_uids?
//   ⚠️ **后端 normalize_career_event_payload 强制 title + start_date 必填！**
//      而且 edit_event 后端会把 normalize 后的字段全部写入 update_data（覆盖原值）
//      所以 agent-v2 实现：**先 get_event 拿原值 → 合并用户修改 → 再 edit_event**
//   来源: modules/career/router.py:L434 + modules/career/service.py normalize_career_event_payload
server.tool(
  'qingshi_event_edit',
  `编辑已有生涯事件。

🔴 **硬规则：编辑前先跟用户确认改什么！**
先调 qingshi_career_detail 拿详情 → 让用户确认要改哪些字段 → 再调本工具。

参数：
  eventId（必填）
  title / content / startDate / endDate / eventTag / isStage / location（全可选）`,
  {
    eventId: z.string().describe('要改的 event_id'),
    title: z.string().optional(),
    content: z.string().optional(),
    startDate: z.string().optional(),
    endDate: z.string().optional(),
    eventTag: z.string().optional(),
    isStage: z.boolean().optional(),
    location: z.object({
      name: z.string().optional(),
      address: z.string().optional(),
    }).optional(),
    confirm: z.boolean().optional().describe('用户明确同意后传 true；不传=只预览不写入'),
  },
  async ({ eventId, title, content, startDate, endDate, eventTag, isStage, location, confirm }) => {
    if (confirm !== true) {
      const fields = [
        ['标题', title], ['内容', content && String(content).replace(/\s+/g, ' ').slice(0, 60)],
        ['开始', startDate], ['结束', endDate], ['标签', eventTag],
        ['阶段事件', isStage === undefined ? undefined : (isStage ? '是' : '否')],
        ['地点', location?.name],
      ].filter(([, value]) => value !== undefined && value !== '')
      if (!fields.length) return { content: [{ type: 'text', text: '🔴 没有要修改的字段。' }] }
      return { content: [{ type: 'text', text: `📝 即将修改事件 ${eventId}：\n${fields.map(([label, value]) => `· ${label} → ${value}`).join('\n')}\n\n确认无误请再次调用并传 confirm=true。` }] }
    }
    const loginErr = await requireLogin()
    if (loginErr) return { content: [{ type: 'text', text: loginErr.error }] }

    if (eventTag !== undefined) {
      const safeTag = normalizeEventTag(eventTag)
      if (!safeTag) {
        return { content: [{ type: 'text', text: `🔴 eventTag="${eventTag}" 不合法！` }] }
      }
      eventTag = safeTag
    }

    // 至少要有一个修改字段
    const providedFields = {}
    if (title !== undefined) providedFields.title = title
    if (content !== undefined) providedFields.content = content
    if (startDate !== undefined) providedFields.start_date = startDate
    if (endDate !== undefined) providedFields.end_date = endDate
    if (eventTag !== undefined) providedFields.event_tag = eventTag
    if (isStage !== undefined) providedFields.is_Stage = isStage
    if (location !== undefined) providedFields.location = location
    if (!Object.keys(providedFields).length) {
      return { content: [{ type: 'text', text: '❌ 请至少提供一个要改的字段！' }] }
    }

    // 🔴 关键：后端 normalize 强制 title + start_date 必填
    // 所以先 get_event 拿原值，合并后再传给 edit_event
    const getRes = await request.httpRequest('/get_event', { event_id: eventId })
    const getErr = fmtError(getRes)
    if (getErr) return { content: [{ type: 'text', text: `🔴 拿不到事件原值：${getErr}` }] }
    const rawData = fmtData(getRes) || {}
    const old = rawData.event_data || rawData

    // 合并：原值 → 用户修改
    const body = {
      event_id: eventId,
      title: providedFields.title ?? old.title ?? '',
      content: providedFields.content ?? old.content ?? '',
      start_date: providedFields.start_date ?? old.start_date ?? '',
      end_date: providedFields.end_date ?? old.end_date,  // undefined 表示不变
      event_tag: providedFields.event_tag ?? old.event_tag ?? 'record',
      is_Stage: providedFields.is_Stage ?? old.is_Stage ?? false,
      location: providedFields.location ?? old.location,
    }
    // 如果 is_Stage=false，不能传 end_date（后端 normalize 拒绝）
    if (!body.is_Stage && !providedFields.end_date && !old.end_date) {
      delete body.end_date
    }

    const result = await request.httpRequest('/edit_event', body)
    const err = fmtError(result)
    if (err) return { content: [{ type: 'text', text: err }] }

    const fieldLabels = { title: '标题', content: '内容', start_date: '开始日期', end_date: '结束日期', event_tag: '标签', is_Stage: '阶段事件', location: '地点' }
    const lines = [
      '✅ 事件已更新',
      `修改项：${Object.keys(providedFields).map(k => fieldLabels[k] || k).join('、')}`,
    ]
    const block = internalBlock([['event_id', eventId]])
    if (block) {
      lines.push('')
      lines.push(block)
    }
    return { content: [{ type: 'text', text: lines.join('\n') }] }
  }
)

// ─── H5 页面路由表 ───────────────────────────────────────────────
// H5 是 uni-app 的 hash 路由：${H5_BASE}/#/pages/...
// 路径与参数对齐 核心代码/pages.json 及各页面 onLoad 实际读取的字段。
const H5_PAGE_SPECS = {
  career: { label: '生涯', path: '/pages/career/career' },
  familytree: { label: '族谱', path: '/pages/familytree/familytree' },
  discover: { label: '发现', path: '/pages/discover/discover' },
  profile: { label: '个人中心', path: '/pages/profile/profile' },
  ai: { label: 'AI 助手', path: '/pages/ai/ai' },
  eventDetail: {
    label: '事件详情',
    path: '/pages/career/sub/eventDetail',
    required: ['eventId'],
    build: (p) => (p.orgId
      ? `event_id=${encodeURIComponent(p.eventId)}&org_id=${encodeURIComponent(p.orgId)}&type=organization`
      : `event_id=${encodeURIComponent(p.eventId)}${p.targetUid ? `&uid=${encodeURIComponent(p.targetUid)}` : ''}`),
  },
  eventEdit: {
    label: '编辑或新增事件',
    path: '/pages/career/sub/eventEdit',
    build: (p) => {
      const parts = []
      if (p.eventId) parts.push(`event_id=${encodeURIComponent(p.eventId)}`)
      if (p.targetUid) parts.push(`uid=${encodeURIComponent(p.targetUid)}`)
      return parts.join('&')
    },
  },
  messageList: { label: '消息中心', path: '/pages/message/message' },
  messageDetail: {
    label: '消息详情',
    path: '/pages/message/messageDetail',
    required: ['messageId'],
    build: (p) => `message_id=${encodeURIComponent(p.messageId)}`,
  },
  timeCapsuleList: { label: '我的胶囊', path: '/pages/discover/timeCapsule/list' },
  timeCapsuleDetail: {
    label: '胶囊详情',
    path: '/pages/discover/timeCapsule/detail',
    required: ['capsuleId'],
    build: (p) => `capsule_id=${encodeURIComponent(p.capsuleId)}`,
  },
  orgList: { label: '组织列表', path: '/pages/discover/organization/list' },
  orgTree: {
    label: '组织关系树',
    path: '/pages/discover/organization/orgtree/orgtree',
    required: ['orgId'],
    build: (p) => `org_id=${encodeURIComponent(p.orgId)}`,
  },
  orgCareer: {
    label: '组织生涯',
    path: '/pages/career/sub/careerDetail',
    required: ['orgId'],
    build: (p) => `org_id=${encodeURIComponent(p.orgId)}&type=organization`,
  },
  userCareer: {
    label: '某人的生涯',
    path: '/pages/career/sub/careerDetail',
    required: ['targetUid'],
    build: (p) => `uid=${encodeURIComponent(p.targetUid)}`,
  },
  shareView: {
    label: '共享生涯',
    path: '/pages/career/shareView',
    required: ['shareId'],
    build: (p) => `share_id=${encodeURIComponent(p.shareId)}`,
  },
  viewUserinfo: {
    label: '个人资料',
    path: '/pages/profile/sub/viewUserinfo/viewUserinfo',
    build: (p) => (p.targetUid ? `uid=${encodeURIComponent(p.targetUid)}` : ''),
  },
}

const H5_PAGE_KEYS = Object.keys(H5_PAGE_SPECS)

// 按页面名与参数拼出 H5 地址；缺必填参数时返回错误文案，避免跳到页面后报错返回。
function buildH5PageUrl(page, params = {}) {
  const spec = H5_PAGE_SPECS[page]
  if (!spec) return { error: `未知页面：${page}` }
  const missing = (spec.required || []).filter((key) => !String(params[key] || '').trim())
  if (missing.length) return { error: `打开「${spec.label}」需要参数：${missing.join('、')}` }
  const query = spec.build ? spec.build(params) : ''
  return { url: `${H5_BASE}/#${spec.path}${query ? `?${query}` : ''}`, label: spec.label }
}

// ─── 15. qingshi_open_event ──────────────────────────────────────
// 删除能力现状：qingshi_event_delete 已恢复且可用（需 confirm=true）。
//   本工具是「引导用户自己在 H5 上删/看」的补充入口，不是唯一删除路径。
//   H5 路由：/#/pages/career/sub/eventDetail?event_id=xxx&uid=xxx（组织事件用 org_id + type=organization）
//   来源：核心代码/pages/career/sub/eventDetail.vue onLoad(L941-956)
server.tool(
  'qingshi_open_event',
  `打开青史 H5 的事件详情页（系统默认浏览器）。

删除有两条路，按用户意愿选：
  · 直接在对话里删：qingshi_event_delete（需 confirm=true，不可恢复）
  · 让用户自己看着删：调本工具打开页面，由用户在页面上手动删除
共享事件想「只让某位共同经历人退出」时，用 qingshi_event_delete 传那个人的 uid。

参数：
  eventId（必填）：事件 id
  targetUid（可选）：事件归属人，默认当前登录人
  orgId（可选）：组织事件时传组织的 org_id`,
  {
    eventId: z.string().describe('事件 id'),
    targetUid: z.string().optional().describe('事件归属人 uid'),
    orgId: z.string().optional().describe('组织事件时传 org_id'),
  },
  async ({ eventId, targetUid, orgId }) => {
    const loginErr = await requireLogin()
    if (loginErr) return { content: [{ type: 'text', text: loginErr.error }] }

    const myUid = await request.getCurrentUid()
    const built = buildH5PageUrl('eventDetail', { eventId, targetUid: targetUid || myUid, orgId })
    if (built.error) return { content: [{ type: 'text', text: `⚠️ ${built.error}` }] }
    const url = built.url

    try {
      await openInWindow(url)
    } catch (e) {
      return { content: [{ type: 'text', text: `⚠️ 打开浏览器失败：${e.message}\n请手动访问：${url}` }] }
    }

    return { content: [{ type: 'text', text: [
      '🌐 已在系统浏览器打开事件详情页。',
      `  ${url}`,
      '',
      '请在页面上自行确认后删除/编辑。MCP 侧不会执行删除。',
    ].join('\n') }] }
  }
)

// ─── 15.1 qingshi_open_page ──────────────────────────────────────
server.tool(
  'qingshi_open_page',
  `打开青史 H5 的具体页面（系统默认浏览器），把用户带到对应界面查看或自行操作。

页面（page）与所需参数：
  career / familytree / discover / profile / ai  → 底部 Tab 页，无需参数
  eventDetail      → 需 eventId，可选 targetUid / orgId
  eventEdit        → 可选 eventId（传了是编辑，不传是新增）、targetUid
  messageList      → 无需参数
  messageDetail    → 需 messageId
  timeCapsuleList  → 无需参数
  timeCapsuleDetail→ 需 capsuleId
  orgList          → 无需参数
  orgTree          → 需 orgId
  orgCareer        → 需 orgId
  userCareer       → 需 targetUid
  shareView        → 需 shareId
  viewUserinfo     → 可选 targetUid

⚠️ 参数里的 ID 必须先用查询工具拿到真实值，不要凭空编造；缺必填参数会直接报错。`,
  {
    page: z.enum(H5_PAGE_KEYS).describe('要打开的页面'),
    eventId: z.string().optional().describe('事件 id（eventDetail 必填 / eventEdit 可选）'),
    targetUid: z.string().optional().describe('目标用户 uid'),
    orgId: z.string().optional().describe('组织 org_id'),
    messageId: z.string().optional().describe('消息 id'),
    capsuleId: z.string().optional().describe('时光胶囊 id'),
    shareId: z.string().optional().describe('生涯分享 id'),
  },
  async ({ page, eventId, targetUid, orgId, messageId, capsuleId, shareId }) => {
    const loginErr = await requireLogin()
    if (loginErr) return { content: [{ type: 'text', text: loginErr.error }] }

    const built = buildH5PageUrl(page, { eventId, targetUid, orgId, messageId, capsuleId, shareId })
    if (built.error) return { content: [{ type: 'text', text: `⚠️ ${built.error}` }] }

    try {
      await openInWindow(built.url)
    } catch (e) {
      return { content: [{ type: 'text', text: `⚠️ 打开浏览器失败：${e.message}\n请手动访问：${built.url}` }] }
    }

    return { content: [{ type: 'text', text: [
      `🌐 已在系统浏览器打开「${built.label}」。`,
      `  ${built.url}`,
      '',
      '如果浏览器没有自动打开，可以直接复制上面的链接访问。',
    ].join('\n') }] }
  }
)

// ─── Phase 3 完成标记 ────────────────────────────────────────────
const PHASE3_TOOLS = 7
// 后端路径速查：
//   /get_career_list  → get_career_list (career 模块，无 prefix)
//   /get_event        → get_event
//   /add_event        → add_event（snake_case：title, content, start_date, end_date, event_tag, is_Stage, location）
//   /edit_event       → edit_event（event_id 必填 + 同 add_event 的可选字段）
//   /delete_event     → ⛔ agent-v2 不注册（改用 qingshi_open_event 打开 H5 手动删除）
// resolve_career_target 支持 of_type + of_id（组织）或 uid/target_uid（个人）

// ══════════════════════════════════════════════════════════════════
// Phase 4：组织管理（6 个工具）
// ══════════════════════════════════════════════════════════════════

// ─── 16. qingshi_org_list ────────────────────────────────────────
// 🔗 后端: POST /organization/get_my_org_list  鉴权 ✅
//   Body: （无额外参数，按当前登录人自动查）
//   返回 data: { list: [{ org_id, name, role, member_count, favorite? }] }
//   来源: modules/organization/router.py
server.tool(
  'qingshi_org_list',
  '列出当前登录人加入的所有组织。返回 org_id、名称、角色（成员/管理员）、成员数。',
  {},
  async () => {
    const loginErr = await requireLogin()
    if (loginErr) return { content: [{ type: 'text', text: loginErr.error }] }

    const result = await request.httpRequest('/organization/get_my_org_list', {})
    const err = fmtError(result)
    if (err) return { content: [{ type: 'text', text: err }] }
    const data = fmtData(result) || {}
    const list = Array.isArray(data.list) ? data.list : (data.orgs || data.organizations || [])

    const parts = [`🏢 我的组织（共 ${list.length} 个）：`]
    if (!list.length) {
      parts.push('  （还没有加入任何组织）')
    } else {
      for (let i = 0; i < list.length; i += 1) {
        const org = list[i]
        const name = org.name || org.org_name || '（未命名）'
        // 成员数用实时成员列表统计；接口无权限返回 0 时回退到后端 member_count
        const realCount = await countOrgMembers(org.org_id)
        const displayCount = (realCount !== null && realCount > 0) ? realCount : (org.member_count ?? '未知')
        parts.push(`  ${i + 1}. ${name}`)
        if (org.role) parts.push(`     角色：${org.role}`)
        parts.push(`     成员数：${displayCount}`)
      }
      const block = internalBlock(list.map(org => [org.name || org.org_name || '（未命名）', org.org_id]))
      if (block) {
        parts.push('')
        parts.push(block)
      }
    }
    return { content: [{ type: 'text', text: parts.join('\n') }] }
  }
)

// ─── 17. qingshi_org_tree ────────────────────────────────────────
// 🔗 后端: POST /organization/orgtree/get_org_tree_branch  鉴权 ✅
//   Body: { org_id(必填), member_uid(必填), mode: "children" }
//   返回 data: {
//     org_profile: { org_id, org_name, member_count, is_manager, manage, ... },
//     tree: [{ node_id, nickname, role, parent_node_id, children_count, children:[...] }],
//     focus_node: { node_id, nickname, member_uid, ... }
//   }
//   ⚠️ /get_org_tree 只返回 focus 节点（children 恒空），所以这里改用 branch children。
//   来源: modules/organization/orgtree_service.py:L373
server.tool(
  'qingshi_org_tree',
  `查询组织的完整树结构（嵌套节点树）。

返回 org_profile（组织信息 + 权限）+ tree（嵌套节点）+ focus_node（根节点）。

参数：
  orgId（可选）：不传时查第一个可访问的组织`,
  {
    orgId: z.string().optional().describe('组织的 org_id'),
  },
  async ({ orgId }) => {
    const loginErr = await requireLogin()
    if (loginErr) return { content: [{ type: 'text', text: loginErr.error }] }

    // 后端 get_org_tree 只返回 focus 节点（children 恒为空），
    // 真正的层级要调 get_org_tree_branch(mode=children) 才会递归展开。
    let resolvedOrgId = String(orgId || '').trim()
    if (!resolvedOrgId) {
      const listRes = await request.httpRequest('/organization/get_my_org_list', {})
      const listErr = fmtError(listRes)
      if (listErr) return { content: [{ type: 'text', text: listErr }] }
      const listData = fmtData(listRes) || {}
      const orgList = Array.isArray(listData.list) ? listData.list : (Array.isArray(listData) ? listData : [])
      resolvedOrgId = String(orgList[0]?.org_id || '').trim()
      if (!resolvedOrgId) return { content: [{ type: 'text', text: '📭 你还没有加入任何组织。' }] }
    }

    const myUid = await request.getCurrentUid()
    const result = await request.httpRequest('/organization/orgtree/get_org_tree_branch', {
      org_id: resolvedOrgId,
      member_uid: myUid,
      mode: 'children',
    })
    const err = fmtError(result)
    if (err) return { content: [{ type: 'text', text: err }] }
    const data = fmtData(result) || {}

    const parts = ['🌲 组织架构：']
    const op = data.org_profile || {}
    const realMemberCount = await countOrgMembers(resolvedOrgId)
    if (op.org_name) parts.push(`  组织：${op.org_name}`)
    if (realMemberCount !== null && realMemberCount > 0) parts.push(`  成员数：${realMemberCount}`)
    else if (op.member_count !== undefined) parts.push(`  成员数：${op.member_count}`)
    if (op.is_manager) parts.push(`  当前登录人是组织管理员 ✅`)
    else if (op.is_member) parts.push(`  当前登录人是成员`)

    const idRows = []
    const renderNode = (node, depth) => {
      const pad = '  '.repeat(depth + 1)
      const prefix = depth === 0 ? '📌' : '└─'
      parts.push(`${pad}${prefix} ${node.nickname || '（未命名）'}（${node.role || node.appellation || '成员'}，直属下级 ${node.children_count ?? 0}）`)
      if (node.member_uid) idRows.push([node.nickname || '（未命名）', node.member_uid])
      for (const c of (Array.isArray(node.children) ? node.children : [])) renderNode(c, depth + 1)
    }

    const tree = Array.isArray(data.tree) ? data.tree : []
    if (!tree.length) {
      parts.push('')
      parts.push('  （没有可展示的层级，可能当前账号不在该组织）')
    } else {
      parts.push('')
      parts.push('【从当前登录人向下的层级】')
      tree.forEach(node => renderNode(node, 0))
    }

    parts.push('')
    parts.push('💡 同级成员（父层里的其他成员）不在向下的树里，可继续查看上级预览。')

    const block = internalBlock([['org_id', resolvedOrgId], ...idRows])
    if (block) {
      parts.push('')
      parts.push(block)
    }

    return { content: [{ type: 'text', text: parts.join('\n') }] }
  }
)

// ─── 18. qingshi_org_branch ──────────────────────────────────────
// 🔗 后端: POST /organization/orgtree/get_org_tree_branch  鉴权 ✅
//   Body: {
//     org_id(必填),
//     member_uid(必填): 目标成员 uid（⚠️ 参数名是 member_uid 不是 uid！）,
//     mode: "root"|"children"|"parent_preview"（默认 "root"）
//   }
//   返回 data: {
//     org_profile, tree: [{node_id, nickname, role, children[]}], focus_node
//   }
//   ⚠️ 和 org_tree 一模一样的嵌套节点结构！
//   来源: modules/organization/orgtree_service.py:L373
server.tool(
  'qingshi_org_branch',
  `查询组织树某个节点的分支。

🔴 后端返回的也是嵌套 tree 结构（不是扁平列表）。

参数：
  orgId（必选）
  memberUid（必选）：目标成员 uid（⚠️ 参数名 member_uid 不是 uid！）
  mode（可选）：root / children（默认） / parent_preview`,
  {
    orgId: z.string().describe('组织的 org_id'),
    memberUid: z.string().describe('目标成员 uid'),
    mode: z.enum(['root', 'children', 'parent_preview']).optional().describe('查询方向，默认 children'),
  },
  async ({ orgId, memberUid, mode }) => {
    const loginErr = await requireLogin()
    if (loginErr) return { content: [{ type: 'text', text: loginErr.error }] }

    const result = await request.httpRequest('/organization/orgtree/get_org_tree_branch', {
      org_id: orgId,
      member_uid: memberUid,  // ⚠️ 后端参数名是 member_uid！不是 uid
      mode: mode || 'children',
    })
    const err = fmtError(result)
    if (err) return { content: [{ type: 'text', text: err }] }
    const data = fmtData(result) || {}

    const modeLabel = { root: '根节点', children: '下级', parent_preview: '上级与同级' }[mode || 'children'] || '分支'
    const parts = [`🔍 组织关系 · ${modeLabel}`, '']
    const idRows = []
    const seenIds = new Set()
    const pushId = (uid, name) => {
      if (!uid || seenIds.has(String(uid))) return
      seenIds.add(String(uid))
      idRows.push([name || '（未命名）', String(uid)])
    }

    // focus_node（目标节点自身）
    const focus = data.focus_node
    if (focus) {
      parts.push('【目标成员】')
      parts.push(`  ${focus.nickname || '（未命名）'}（${focus.role || focus.appellation || '成员'}，直属下级 ${focus.children_count ?? 0}）`)
      pushId(focus.member_uid, focus.nickname)
    }

    // tree 展开
    const tree = data.tree || []
    if (tree.length > 0) {
      parts.push('')
      parts.push(`【${modeLabel}】`)
      const printNode = (node, depth) => {
        const indent = '  '.repeat(depth)
        // parent_preview 里后端会用 isPlaceholder 造一个空的上级占位节点
        if (node.isPlaceholder) {
          parts.push(`${indent}📌 （上级占位 · 还没有上级成员）`)
        } else {
          parts.push(`${indent}📌 ${node.nickname || '（未命名）'}（${node.role || node.appellation || '成员'}，直属下级 ${node.children_count || 0}）`)
          pushId(node.member_uid, node.nickname)
        }
        if (Array.isArray(node.children) && node.children.length > 0 && depth < 3) {
          node.children.forEach(c => printNode(c, depth + 1))
        }
      }
      tree.forEach(n => printNode(n, 1))
    }

    if (tree.length === 0 && !focus) parts.push('（没有数据）')

    const block = internalBlock([['org_id', orgId], ...idRows])
    if (block) {
      parts.push('')
      parts.push(block)
    }
    return { content: [{ type: 'text', text: parts.join('\n') }] }
  }
)

// ─── 19. qingshi_org_add_member ─────────────────────────────────
// 🔗 后端: POST /organization/orgtree/add_org_relation_member  鉴权 ✅
//   Body: {
//     org_id(必填), anchor_uid(必填): 锚点成员 uid（新成员挂在谁下面）,
//     direction: "parent" | "child"（必填）,
//     relation_zone / relation_slot: 上级 = parent+parent、同级 = parent+child、下级 = child+child,
//     add_user_uid: 要加的人的 uid（uid_direct 模式）,
//     add_user_status: "tmp" + tmp_user_data: { nickname?, gender(1男/2女)?, birthday? }（虚拟用户模式）
//   }
//   ⚠️ **不是 member_uid + parent_uid！** 是 anchor_uid + direction + add_user_uid
//   🔴 只有 org_manager 能调！后端有 is_org_manager 校验
//   🔴 发消息 + 审批两步，审批后 execute_add_org_relation_member 才真正写入
//   来源: modules/organization/orgtree_service.py:L629
server.tool(
  'qingshi_org_add_member',
  `向组织添加成员。

🔴 **调用前必须确认这 4 项，缺任意一项就停下来问用户，禁止自己猜：**
  1. 动作：添加成员
  2. 组织：哪个组织
  3. 定位人：以谁为基准（锚点成员）
  4. 位置：新成员是定位人的 上级 / 同级 / 下级
  并说明新成员是谁（虚拟用户资料，或已注册用户）

🔴 执行前先把「定位人是谁 + 新成员是谁 + 放在什么位置」告诉用户，确认后再调用。
🔴 只有 org_manager 能调。`,
  {
    orgId: z.string().describe('组织的 org_id'),
    anchorUid: z.string().describe('锚点成员 uid'),
    position: z.enum(['superior', 'sibling', 'subordinate']).describe('新成员相对锚点的位置'),
    addUserUid: z.string().optional().describe('已注册用户 uid'),
    tmpUserData: z.object({
      nickname: z.string().optional(),
      gender: z.number().optional(),
      birthday: z.string().optional(),
    }).optional().describe('虚拟用户资料'),
    autoApprove: z.boolean().optional().describe('默认 false：只发邀请，等审批人同意；只有用户明确要求「立刻生效」时才传 true'),
    confirm: z.boolean().optional().describe('用户明确同意后传 true；不传=只预览不写入'),
  },
  async ({ orgId, anchorUid, position, addUserUid, tmpUserData, autoApprove, confirm }) => {
    if (confirm !== true) {
      const member = addUserUid
        ? `已注册用户 ${addUserUid}`
        : (tmpUserData?.nickname ? `虚拟用户 ${tmpUserData.nickname}` : '未指定')
      const where = { superior: '上级', sibling: '同级', subordinate: '下级' }[position] || position
      return { content: [{ type: 'text', text: `📝 即将向组织添加成员：\n· 组织：${orgId}\n· 新成员：${member}\n· 位置：${anchorUid} 的${where}\n· 发送后立刻自动审批：${autoApprove === true ? '是' : '否（等审批人同意）'}\n\n确认无误请再次调用并传 confirm=true。` }] }
    }
    const loginErr = await requireLogin()
    if (loginErr) return { content: [{ type: 'text', text: loginErr.error }] }

    if (!addUserUid && !tmpUserData?.nickname) {
      return { content: [{ type: 'text', text: '❌ 请提供 addUserUid 或 tmpUserData.nickname！' }] }
    }

    // position → 后端 direction / relation_zone / relation_slot
    // 后端仅支持：zone=parent+slot=parent（上级）、zone=parent+slot=child（同级）、zone=child+slot=child（下级）
    let direction = 'parent'
    let relationZone = 'parent'
    let relationSlot = 'child'
    if (position === 'superior') {
      direction = 'parent'; relationZone = 'parent'; relationSlot = 'parent'
    } else if (position === 'subordinate') {
      direction = 'child'; relationZone = 'child'; relationSlot = 'child'
    } else {
      direction = 'parent'; relationZone = 'parent'; relationSlot = 'child'
    }

    const body = {
      org_id: orgId,
      anchor_uid: anchorUid,
      direction,
      relation_zone: relationZone,
      relation_slot: relationSlot,
    }

    if (tmpUserData?.nickname) {
      body.add_user_status = 'tmp'
      body.tmp_user_data = {
        username: String(tmpUserData.nickname).trim(),
        nickname: String(tmpUserData.nickname).trim(),
        birthday: String(tmpUserData.birthday || '').trim(),
        gender: Number(tmpUserData.gender ?? 0),
        gender_index: Number(tmpUserData.gender ?? 0) === 1 ? 1 : 2,
      }
    } else {
      body.add_user_status = 'created'
      body.add_user_uid = addUserUid
    }

    // 第 1 步：发送申请
    const sendRes = await request.httpRequest('/organization/orgtree/add_org_relation_member', body)
    const sendErr = fmtError(sendRes)
    if (sendErr) {
      const hint = String(sendRes?.message || '').includes('已存在待处理') ? STALE_ORG_MSG_HINT : ''
      return { content: [{ type: 'text', text: `🔴 发送添加申请失败：${sendErr}${hint}` }] }
    }
    const sendData = fmtData(sendRes) || {}
    const messageId = String(sendData.message_id || '').trim()

    const orgName = (await resolveOrgName(orgId)) || '组织'
    const anchorProfiles = await fetchProfiles([anchorUid, addUserUid].filter(Boolean))
    const anchorProfile = anchorProfiles.get(String(anchorUid)) || {}
    const anchorName = anchorProfile.nickname || '该成员'
    const anchorInfo = [anchorProfile.gender === 1 ? '男' : anchorProfile.gender === 2 ? '女' : '', anchorProfile.birthday].filter(Boolean).join('，')
    const positionLabel = { superior: '上级', sibling: '同级', subordinate: '下级' }[position] || position
    const memberLabel = tmpUserData?.nickname
      ? `「${tmpUserData.nickname}」${tmpUserData.birthday ? `（${tmpUserData.gender === 1 ? '男' : tmpUserData.gender === 2 ? '女' : '性别未设'}，${tmpUserData.birthday}）` : ''}`
      : (anchorProfiles.get(String(addUserUid))?.nickname ? `「${anchorProfiles.get(String(addUserUid)).nickname}」` : '该成员')
    const lines = [
      `📨 已向组织「${orgName}」发送添加申请`,
      `  定位人：${anchorName}${anchorInfo ? `（${anchorInfo}）` : ''}`,
      `  位置：${anchorName} 的${positionLabel}`,
      `  新成员：${memberLabel}`,
    ]

    // 第 2 步：自动审批（默认不自动同意，避免替用户做不可撤回的决定）
    if (autoApprove === true && messageId) {
      const actRes = await request.httpRequest('/message/message_action', {
        message_id: messageId,
        action: 'approved',
        comment: '',
      })
      const actData = fmtData(actRes) || {}
      const actMsg = String(actRes?.message || '')
      if (actRes?.code === 200) {
        if (actData.execute_success === false) {
          lines.push(`⚠️ 审批已记录，但写入组织关系失败：${actData.execute_message || '未知原因'}`)
        } else {
          lines.push('✅ 已自动同意审批，组织成员已写入')
        }
      } else if (actMsg.includes('没有可处理的审批组')) {
        lines.push('⏳ 当前用户不是审批人，等待对方同意')
      } else {
        lines.push(`⚠️ 自动同意失败：${actMsg || '未知错误'}`)
      }
    } else {
      lines.push('⏳ 未自动审批（autoApprove=false）')
    }

    const block = internalBlock([
      ['org_id', orgId],
      ['锚点 uid', anchorUid],
      ['message_id', messageId],
    ])
    if (block) {
      lines.push('')
      lines.push(block)
    }

    return { content: [{ type: 'text', text: lines.filter(Boolean).join('\n') }] }
  }
)

// ─── 20. qingshi_org_remove_member ───────────────────────────────
// 🔗 后端: POST /organization/orgtree/send_delete_org_relation_member  鉴权 ✅
//   Body: { org_id, anchor_uid, delete_uid, direction(parent|child), role(parent|child) }
//   → 返回 message_id，再 POST /message/message_action 审批后才真正删除
//   position 映射：superior → parent/parent、sibling → parent/child、subordinate → child/child
//   🔴 只有 org_manager 能调
//   来源: modules/organization/orgtree_service.py:L810 / L855
server.tool(
  'qingshi_org_remove_member',
  `从组织移除成员（两阶段确认，绝不直接删）。

🔴 **调用前必须确认这 5 项，缺任意一项就停下来问用户，禁止自己猜：**
  1. 动作：移除成员（删除）
  2. 组织：哪个组织
  3. 定位人：以谁为基准（锚点成员）
  4. 定位关系：定位人的 上级 / 同级 / 下级
  5. 要移除的人：该关系里的具体成员

🔴 **两阶段流程（强制）：**
  第 1 次：confirm=false（默认）→ 只查询并返回「找到的人 + 资料」，不做任何修改
  把结果给用户确认；用户明确同意后
  第 2 次：confirm=true 且 confirmName=该成员昵称 → 才发起移除并自动审批
  confirmName 与查到的人不一致会直接拒绝执行

🔴 只有组织管理员能执行。`,
  {
    orgId: z.string().describe('组织 org_id'),
    anchorUid: z.string().describe('定位人（锚点成员）uid'),
    position: z.enum(['superior', 'sibling', 'subordinate']).describe('要移除的人相对定位人的位置'),
    deleteUid: z.string().describe('要移除的成员 uid'),
    confirm: z.boolean().optional().describe('默认 false=只预览；true=确认执行'),
    confirmName: z.string().optional().describe('确认执行时必填：被移除成员的昵称'),
    autoApprove: z.boolean().optional().describe('默认 true：发送后自动同意审批'),
  },
  async ({ orgId, anchorUid, position, deleteUid, confirm, confirmName, autoApprove }) => {
    const loginErr = await requireLogin()
    if (loginErr) return { content: [{ type: 'text', text: loginErr.error }] }

    let direction = 'parent'
    let role = 'child'
    if (position === 'superior') {
      direction = 'parent'; role = 'parent'
    } else if (position === 'subordinate') {
      direction = 'child'; role = 'child'
    }
    const posLabel = { superior: '上级', sibling: '同级', subordinate: '下级' }[position] || position

    const orgName = (await resolveOrgName(orgId)) || '组织'
    const profiles = await fetchProfiles([anchorUid, deleteUid])
    const anchor = profiles.get(String(anchorUid)) || {}
    const target = profiles.get(String(deleteUid)) || {}
    const anchorName = anchor.nickname || '该成员'
    const targetName = target.nickname || '该成员'
    const describePerson = (p) => {
      const bits = []
      if (p.gender === 1) bits.push('男')
      else if (p.gender === 2) bits.push('女')
      if (p.birthday) bits.push(p.birthday)
      return bits.length ? `（${bits.join('，')}）` : ''
    }

    // 校验两人都在组织里
    const memberRes = await request.httpRequest('/organization/get_all_org_members', { org_id: orgId })
    const memberErr = fmtError(memberRes)
    if (memberErr) return { content: [{ type: 'text', text: memberErr }] }
    const memberData = fmtData(memberRes) || []
    const members = Array.isArray(memberData) ? memberData : (memberData.list || memberData.members || [])
    const memberUidSet = new Set(members.map(m => String(m.uid || '')))
    if (!memberUidSet.has(String(anchorUid))) {
      return { content: [{ type: 'text', text: `🔴 定位人「${anchorName}」不在组织「${orgName}」里，请重新确认。` }] }
    }
    if (!memberUidSet.has(String(deleteUid))) {
      return { content: [{ type: 'text', text: `🔴 要移除的「${targetName}」不在组织「${orgName}」里，请重新确认。` }] }
    }

    // 第一阶段：只预览，不执行
    if (confirm !== true) {
      return { content: [{ type: 'text', text: [
        '🔎 已找到要移除的成员，请向用户确认：',
        `  动作：从组织「${orgName}」移除成员`,
        `  定位人：${anchorName}${describePerson(anchor)}`,
        `  关系：${anchorName} 的${posLabel}`,
        `  要移除：${targetName}${describePerson(target)}`,
        '',
        '⚠️ 现在还没有删除。确认无误后，请带 confirm=true 且 confirmName=' + `"${targetName}"` + ' 再调用一次。',
      ].join('\n') }] }
    }

    // 第二阶段：昵称必须匹配
    if (String(confirmName || '').trim() !== targetName) {
      return { content: [{ type: 'text', text: [
        '🔴 确认失败：昵称不匹配，已拒绝执行。',
        `  实际找到的是：${targetName}${describePerson(target)}`,
        `  你传入的 confirmName：${confirmName || '（空）'}`,
        '  请核对后重新确认。',
      ].join('\n') }] }
    }

    const body = {
      org_id: orgId,
      anchor_uid: anchorUid,
      delete_uid: deleteUid,
      direction,
      role,
    }
    const result = await request.httpRequest('/organization/orgtree/send_delete_org_relation_member', body)
    const err = fmtError(result)
    if (err) {
      const hint = String(result?.message || '').includes('已存在待处理') ? STALE_ORG_MSG_HINT : ''
      return { content: [{ type: 'text', text: `${err}${hint}` }] }
    }
    const sendData = fmtData(result) || {}
    const messageId = String(sendData.message_id || '').trim()

    const lines = [
      `✅ 已确认移除：${targetName}${describePerson(target)}`,
      `  组织：「${orgName}」`,
      `  原关系：${anchorName} 的${posLabel}`,
    ]

    if (autoApprove !== false && messageId) {
      const actRes = await request.httpRequest('/message/message_action', {
        message_id: messageId,
        action: 'approved',
        comment: '',
      })
      const actData = fmtData(actRes) || {}
      const actMsg = String(actRes?.message || '')
      if (actRes?.code === 200) {
        if (actData.execute_success === false) {
          lines.push(`⚠️ 审批已记录，但移除失败：${actData.execute_message || '未知原因'}`)
        } else {
          lines.push('✅ 已通过审批，成员已从组织移除')
        }
      } else if (actMsg.includes('没有可处理的审批组')) {
        lines.push('⏳ 当前用户不是审批人，已发起移除申请，等待审批')
      } else {
        lines.push(`⚠️ 自动同意失败：${actMsg || '未知错误'}`)
      }
    } else {
      lines.push('⏳ 未自动审批（autoApprove=false）')
    }

    const block = internalBlock([
      ['org_id', orgId],
      ['锚点 uid', anchorUid],
      ['被删 uid', deleteUid],
      ['message_id', messageId],
    ])
    if (block) {
      lines.push('')
      lines.push(block)
    }
    return { content: [{ type: 'text', text: lines.join('\n') }] }
  }
)

// ─── 21. qingshi_org_invite_qr ───────────────────────────────────
// 🔗 后端: POST /organization/orgtree/generate_invite_qrcode  鉴权 ✅
//   Body: {
//     org_id(必填), anchor_uid(必填): 邀请挂在哪个成员下,
//     direction: "parent" | "child" | "sibling"（默认 child）,
//     client_platform?: string（默认 miniapp）
//   }
//   ⚠️ **缺 anchor_uid 会 400 "缺少组织或锚点成员"**
//   🔴 只有 org_manager 能调
//   🔴 anchor_uid 必须已经是组织成员
//   来源: modules/organization/orgtree_service.py:L1099
server.tool(
  'qingshi_org_invite_qr',
  `生成组织邀请二维码（直接返回二维码图片，宿主会渲染出来）。

🔴 返回文本里含本地 PNG 的 Markdown 图片行，请原样放进最终回复。

🔴 **缺 anchor_uid 会 400 "缺少组织或锚点成员"！**

参数：
  orgId（必选）
  anchorUid（必选）：新成员接受邀请后挂在谁下面
  direction（可选）：parent（新成员是锚点的上级）| child（默认，新成员是锚点的下级）| sibling（同级）`,
  {
    orgId: z.string().describe('组织的 org_id'),
    anchorUid: z.string().describe('锚点成员 uid（邀请挂在谁下面）'),
    direction: z.enum(['parent', 'child', 'sibling']).optional().describe('默认 child'),
  },
  async ({ orgId, anchorUid, direction }) => {
    const loginErr = await requireLogin()
    if (loginErr) return { content: [{ type: 'text', text: loginErr.error }] }

    const body = {
      org_id: orgId,
      anchor_uid: anchorUid,  // ⚠️ 后端必填！
      direction: direction || 'child',
    }
    const result = await request.httpRequest('/organization/orgtree/generate_invite_qrcode', body)
    const err = fmtError(result)
    if (err) return { content: [{ type: 'text', text: err }] }
    const data = fmtData(result) || {}

    const orgName = (await resolveOrgName(orgId)) || '组织'
    const anchorName = (await fetchProfiles([anchorUid])).get(String(anchorUid))?.nickname || '该成员'
    const posLabel = { parent: '上级', sibling: '同级', child: '下级' }[direction || 'child'] || '下级'
    const hasQr = !!(data.qr_code_base64 || data.h5_qrcode_base64)
    const parts = [
      `📱 「${orgName}」邀请二维码已生成`,
      `  受邀人加入后将成为 ${anchorName} 的${posLabel}`,
      hasQr ? '  📌 微信请扫「微信小程序码」（推荐）；其他平台请扫「H5 二维码」。' : '',
      data.h5_share_url ? `🔗 邀请链接：${data.h5_share_url}` : '',
    ].filter(Boolean)

    const preview = await saveAndOpenQrPreview(data, `org-invite-${data.record_id || Date.now()}`, `受邀人加入后将成为 ${anchorName} 的${posLabel}`)
    if (preview.opened) {
      parts.push('🖼 二维码预览页已自动打开（两张码在同一页面）。')
    } else if (preview.fileUrl) {
      parts.push(`🖼 二维码预览页：${preview.fileUrl}`)
    } else {
      parts.push('⚠️ 未能自动打开二维码预览页，请用上面的邀请链接在网页端查看。')
    }
    if (preview.markdown?.length) {
      parts.push('')
      parts.push(...preview.markdown)
    }

    const block = internalBlock([
      ['org_id', orgId],
      ['锚点 uid', anchorUid],
      ['record_id', data.record_id || data.id],
      ['scene', data.scene],
      ['preview_file', preview.htmlFile],
    ])
    if (block) {
      parts.push('')
      parts.push(block)
    }
    return { content: qrContentBlocks(data, parts) }
  }
)

// ─── Phase 4 完成标记 ────────────────────────────────────────────
const PHASE4_TOOLS = 6

// ══════════════════════════════════════════════════════════════════
// Phase 5：图片录入 V3（9 个工具 · 电脑目录 / 手机上传同一条流水线）
// ══════════════════════════════════════════════════════════════════
//
// 两个入口：
//   A. qingshi_import_local_start  → 电脑目录（只复制，绝不动用户原文件）
//   B. qingshi_import_phone_start + qingshi_import_phone_pull
//      → 手机把照片传到 OSS staging，桌面下载校验后立即清理 staging
//        ↓
//   qingshi_import_places / view_images / existing_events
//        ↓
//   qingshi_import_classify → qingshi_import_status（预览 + 自动刷新）
//        ↓
//   qingshi_import_commit（逐图上传正式桶 + add_event + 回填 + 清理临时目录）
//   qingshi_import_cancel（随时取消）

function fmtBytes(bytes) {
  const n = Number(bytes) || 0
  if (n < 1024) return `${n} B`
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`
  if (n < 1024 * 1024 * 1024) return `${(n / 1024 / 1024).toFixed(1)} MB`
  return `${(n / 1024 / 1024 / 1024).toFixed(2)} GB`
}

function fmtTime(iso) {
  return String(iso || '').replace('T', ' ').slice(0, 16) || '时间未知'
}

function itemLine(item, index) {
  const badge = item.time_source === 'exif' ? '' : '（无 EXIF 拍摄时间）'
  return `${index + 1}. ${fmtTime(item.taken_at)}${badge}  ${item.rel_path}  [item_id=${item.item_id}]`
}

function clusterLine(cluster) {
  const range = cluster.start_date === cluster.end_date
    ? cluster.start_date
    : `${cluster.start_date} ~ ${cluster.end_date}（${cluster.days} 天）`
  return `簇 ${cluster.index + 1}：${range} · ${cluster.count} 张 · item_id：${cluster.item_ids.join(',')}`
}

async function resolveImportState(sessionId) {
  const id = String(sessionId || '').trim() || (await latestSessionId())
  if (!id) return { id: '', state: null }
  return { id, state: await loadState(id) }
}

// ─── 1. qingshi_import_local_start ───────────────────────────────
server.tool(
  'qingshi_import_local_start',
  `整理电脑上某个目录的照片（入口 A）。

🔴 只复制，不动用户原文件：照片会被复制到系统临时目录，之后的无损压缩、上传都只作用于副本，
   用户的原目录一个字节都不会被修改。

🔴 归属人（代管场景）：
   用户说「帮我整理 xxx 目录的图片，记录到 我爸/某某 的生涯」时，
   必须先调 qingshi_manageable_list（或 qingshi_family_all）找到对方 uid，
   确认自己可以管理后，把 uid 传 targetUid。
   ⚠️ 不传 targetUid 会默认记到当前登录人自己名下。
   ⚠️ 提交前必须让用户再确认一次「记到谁」，写错人不会自动回滚。

🔴 HEIC/HEIF（苹果原图格式）会自动转成 JPG 副本再进入后续流程；
   系统没有 HEIC 解码器时（Windows 需装「HEIF 图像扩展」）会跳过这几张并给出原因。

🔴 时间只认 EXIF 拍摄时间：文件名、文件修改时间一律不作为时间依据。
   没有 EXIF 的照片会单独列为「时间待确认」，不要猜日期，必须问用户。

分组优先级（必须遵守，不能颠倒）：
  1. 先用 EXIF 拍摄时间把照片切成事件簇（本工具已给出 48 小时间隔的候选簇）
  2. 簇内再用 GPS 地点 + 画面主体细化；主体连续、间隔 ≤48 小时的可以保持同一簇
  3. 生成标题/正文时再用 GPS 地名、画面主体、日期对应的节日
  4. 最后查被录入人同期的生涯事件：能匹配就追加图片，匹配不到才新建

流程：
  1. 本工具：扫描目录 + 复制副本 + 读取 EXIF + 打开预览页 + 给出时间候选簇
  2. 询问用户是否做无损压缩 → qingshi_import_optimize
  3. GPS 反查地名 → qingshi_import_places（可选）
  4. 如果宿主模型能识图 → qingshi_import_view_images 看画面主体；不能识图就跳过
  5. 查同期已有事件 → qingshi_import_existing_events
  6. 分组 → qingshi_import_classify（新建或追加）
  7. qingshi_import_status 让用户看预览；确认后 qingshi_import_commit

参数：
  path（必填）：要整理的目录（递归）
  targetUid（可选）：照片归属人，默认当前登录人
  maxFiles（可选）：最多处理张数，默认 300
  openPreview（可选）：是否自动打开预览页，默认 true`,
  {
    path: z.string().describe('要整理的目录'),
    targetUid: z.string().optional().describe('照片归属人 uid，默认自己'),
    maxFiles: z.number().optional().describe('最多处理张数，默认 300'),
    openPreview: z.boolean().optional().describe('是否自动打开预览页，默认 true'),
  },
  async ({ path, targetUid, maxFiles, openPreview }) => {
    const loginErr = await requireLogin()
    if (loginErr) return { content: [{ type: 'text', text: loginErr.error }] }
    if (!String(path || '').trim()) {
      return { content: [{ type: 'text', text: '❌ 请提供要整理的目录 path。' }] }
    }

    const myUid = await request.getCurrentUid()
    const target = String(targetUid || myUid).trim()

    // 先在后端登记任务（只记录，不写生涯）
    const created = await request.httpRequest('/import/session', { target_uid: target })
    if (created?.code === 404) {
      return { content: [{ type: 'text', text: [
        '🔴 后端还没有部署 V3：接口 /import/session 不存在。',
        '  请先部署最新后端（import_router.py + service.py）。',
        '  ⚠️ 不要退回旧流程 /import/prepare + /import/commit：',
        '     旧 commit 的 target_type 传错会静默写入 0 条并删掉 staging。',
      ].join('\n') }] }
    }
    const createdErr = fmtError(created)
    if (createdErr) return { content: [{ type: 'text', text: `🔴 创建导入任务失败：${createdErr}` }] }
    const session = fmtData(created) || {}
    if (!session.session_id) {
      return { content: [{ type: 'text', text: '🔴 后端没有返回 session_id。' }] }
    }

    const targetProfile = (await fetchProfiles([target]).catch(() => new Map())).get(String(target)) || {}
    const state = newState({
      sessionId: session.session_id,
      source: 'desktop',
      targetUid: target,
      targetName: session.target_name || targetProfile.nickname || '',
      targetAvatar: targetProfile.avatar_display_url || targetProfile.avatar_url || targetProfile.avatar || '',
    })

    const limit = Math.max(1, Math.min(500, Number(maxFiles) || 300))
    let result
    try {
      result = await importFromPaths(state, { paths: [path], maxFiles: limit, logger })
    } catch (error) {
      return { content: [{ type: 'text', text: `🔴 扫描目录失败：${error.message || error}` }] }
    }

    if (!state.items.length) {
      return { content: [{ type: 'text', text: [
        '📭 这个目录里没有找到可处理的图片。',
        `  目录：${path}`,
        result.skipped.length ? `  跳过：${result.skipped.slice(0, 5).join('；')}` : '',
        '  支持：jpg/jpeg/png/webp/gif/bmp，以及 HEIC/HEIF（自动转 JPG，需要系统有解码器）。',
      ].filter(Boolean).join('\n') }] }
    }

    const preview = await ensurePreviewServer(session.session_id)
    if (openPreview !== false) {
      try { openInWindow(preview.url) } catch (error) { logger(`打开预览页失败：${error.message}`) }
    }

    const timeInfo = buildTimeClusters(state)
    const timedItems = state.items.filter((item) => item.taken_at && item.time_source === 'exif')
    const untimedItems = state.items.filter((item) => !(item.taken_at && item.time_source === 'exif'))
    const bytes = state.items.reduce((sum, item) => sum + item.bytes, 0)

    // 明确告诉用户“记到谁的生涯”，代管场景尤其重要
    let ownerName = String(session.target_name || '').trim()
    if (!ownerName) {
      try { ownerName = String((await fetchProfiles([target])).get(String(target))?.nickname || '').trim() } catch {}
    }
    const isSelf = String(target) === String(myUid)
    const ownerLabel = isSelf ? '我' : (ownerName || '指定的人')

    const lines = [
      '📸 已整理到临时副本（用户原文件未做任何修改）',
      '',
      `  🎯 记录到：${ownerLabel}的生涯${isSelf ? '' : '（代管）'}`,
      `  照片：${state.items.length} 张 · ${fmtBytes(bytes)}${result.truncated ? `（达到上限 ${limit}，还有更多未处理）` : ''}`,
      `  拍摄时间：EXIF ${timedItems.length} 张 · 无 EXIF ${untimedItems.length} 张`,
      timedItems.length
        ? `  EXIF 时间范围：${fmtTime(timedItems[0].taken_at)} ~ ${fmtTime(timedItems[timedItems.length - 1].taken_at)}`
        : '',
      '',
      `🔗 预览页：${preview.url}`,
      '',
      `【时间候选簇】（只按 EXIF，间隔 > ${timeInfo.maxGapHours} 小时切分；可用画面主体合并/拆分）`,
      timeInfo.clusters.length ? '' : '  （没有可用的 EXIF 拍摄时间）',
      ...timeInfo.clusters.map(clusterLine),
      '',
      '【照片清单】（分组时用 item_id 关联，必须全部覆盖）',
      ...state.items.map(itemLine),
    ]
    if (result.skipped.length) {
      lines.push('', `⚠️ 跳过 ${result.skipped.length} 项：${result.skipped.slice(0, 5).join('；')}`)
    }
    if (untimedItems.length) {
      lines.push('')
      lines.push(`⚠️ 有 ${untimedItems.length} 张没有 EXIF 拍摄时间（文件名/文件修改时间不可信，不能拿来分组）：`)
      untimedItems.slice(0, 20).forEach((item, index) => {
        lines.push(`  ${index + 1}. ${item.name} [item_id=${item.item_id}]`)
      })
      if (untimedItems.length > 20) lines.push(`  …还有 ${untimedItems.length - 20} 张`)
      lines.push('   👉 必须问用户这些照片的日期/时间段，不要自己猜；用户给出范围后再和有时间簇一起分组。')
    }

    const anomalyItems = timedItems.filter((item) => {
      const year = Number(String(item.taken_at).slice(0, 4))
      const ms = Date.parse(String(item.taken_at).replace(' ', 'T'))
      return year < 1990 || (Number.isFinite(ms) && ms > Date.now())
    })
    if (anomalyItems.length) {
      lines.push('')
      lines.push(`⚠️ 有 ${anomalyItems.length} 张 EXIF 时间异常（早于 1990 或晚于今天），相机时间可能不准：`)
      anomalyItems.slice(0, 5).forEach((item) => lines.push(`  ${item.name}：${fmtTime(item.taken_at)}`))
      lines.push('   👉 分组时让用户确认这些照片的真实日期。')
    }

    lines.push('')
    lines.push('👉 下一步：')
    lines.push('   1. 先问用户「要不要做无损压缩」，需要就调 qingshi_import_optimize（confirm=true）')
    lines.push('   2. 有 GPS 时调 qingshi_import_places 反查地名（可选，失败就不写地名）')
    lines.push('   3. 如果宿主模型能识图，调 qingshi_import_view_images 看画面主体；不能识图就跳过')
    lines.push('   4. 调 qingshi_import_existing_events 查被录入人同期事件，决定新建还是追加')
    lines.push('   5. 最后调 qingshi_import_classify 提交完整分组')

    const block = internalBlock([
      ['session_id', session.session_id],
      ['归属 uid', target],
    ])
    if (block) lines.push('', block)

    return { content: [{ type: 'text', text: lines.filter((line) => line !== '').join('\n') }] }
  }
)

// ─── 2. qingshi_import_tools_check ───────────────────────────────
server.tool(
  'qingshi_import_tools_check',
  `检查无损压缩工具 jpegtran（JPEG）和 oxipng（PNG）是否可用。

参数：
  install（可选）：用户同意后传 true，会把缺失的工具下载安装到插件 tools/ 目录`,
  {
    install: z.boolean().optional().describe('是否下载安装缺失的工具（需用户同意）'),
  },
  async ({ install }) => {
    const status = install
      ? await installTools(WORKSPACE_DIR, logger)
      : await toolsStatus(WORKSPACE_DIR)
    const lines = ['🧰 无损压缩工具状态：']
    for (const [name, info] of Object.entries(status)) {
      const label = name === 'jpegtran' ? 'JPEG' : 'PNG'
      lines.push(`  ${name}（${label}）：${info.ok ? `可用（${info.path}）${info.installed ? ' · 本次已安装' : ''}` : '未找到'}`)
      if (!info.ok) lines.push(`    ${info.message}`)
    }
    if (!install) lines.push('', '需要安装时，先征得用户同意，再调本工具传 install=true。')
    return { content: [{ type: 'text', text: lines.join('\n') }] }
  }
)

// ─── 3. qingshi_import_optimize ──────────────────────────────────
server.tool(
  'qingshi_import_optimize',
  `对临时副本做无损压缩（JPEG 用 jpegtran，PNG 用 oxipng）。

🔴 必须先征得用户同意再调本工具（confirm=true）。
🔴 只压缩临时副本，用户原文件不会被修改。
🔴 工具缺失时需要用户同意下载：install=true。

参数：
  sessionId（可选）：默认最近一次任务
  confirm（必填）：用户已同意做无损压缩
  install（可选）：允许把工具下载安装到插件 tools/ 目录`,
  {
    sessionId: z.string().optional().describe('任务 session_id，默认最近一次'),
    confirm: z.boolean().describe('用户是否已同意做无损压缩，必须为 true'),
    install: z.boolean().optional().describe('允许自动下载安装压缩工具'),
  },
  async ({ sessionId, confirm, install }) => {
    if (!confirm) {
      return { content: [{ type: 'text', text: '⚠️ 还没得到用户同意。请先问用户「要不要对这批照片做无损压缩（画质不变，只去掉冗余数据）」，用户同意后再调本工具并传 confirm=true。' }] }
    }
    const { id, state } = await resolveImportState(sessionId)
    if (!state) return { content: [{ type: 'text', text: `🔴 找不到导入任务${id ? `：${id}` : '（还没有开始整理）'}` }] }

    // 工具都没装时先别跑：否则每张图都会返回「没有工具」，用户会以为是图片问题
    if (!install) {
      const status = await toolsStatus(WORKSPACE_DIR)
      if (!Object.values(status).some((info) => info.ok)) {
        return { content: [{ type: 'text', text: [
          '⚠️ 这台电脑还没有无损压缩工具（jpegtran / oxipng）。',
          '👉 先征得用户同意下载，再调 qingshi_import_tools_check（install=true），完成后重新调本工具。',
        ].join('\n') }] }
      }
    }

    const result = await optimizeCopies(state, {
      workspaceDir: WORKSPACE_DIR,
      allowInstall: !!install,
      logger,
    })

    const lines = [
      result.saved > 0 ? '✅ 无损压缩完成（只改临时副本，原文件未动）' : 'ℹ️ 无损压缩已执行，没有可继续压缩的图片',
      `  处理前：${fmtBytes(result.before)}`,
      `  处理后：${fmtBytes(result.after)}`,
      `  节省：${fmtBytes(result.saved)}`,
    ]
    if (result.notes.length) {
      lines.push('', '⚠️ 部分图片未压缩：')
      result.notes.slice(0, 8).forEach((note) => lines.push(`  ${note}`))
    }
    lines.push('', '👉 下一步：分组并调 qingshi_import_classify。')
    return { content: [{ type: 'text', text: lines.join('\n') }] }
  }
)

// ─── 4. qingshi_import_classify ──────────────────────────────────
server.tool(
  'qingshi_import_classify',
  `推送照片分组结果（全量重写计划）。

🔴 每次都必须传完整的分组，不能只传改动的那几组。
🔴 eventTag 必须从 ${EVENT_TAG_COUNT} 个里选（先调 qingshi_event_tags）。
🔴 itemIds 用 qingshi_import_local_start / import_status 里的 item_id。

🔴 时间优先级（最高）：
   · 只按 EXIF 拍摄时间分组；文件名、文件修改时间不可信
   · 同一天必合并；相邻日期 ≤48 小时且主体/地点连续 → 合并；>48 小时 → 拆开
   · 7 天旅行中间空 1 天仍可合并；空 2 天以上默认拆开，用户明确说是一次旅行再合并
   · 同一天但地点/主体明显不同 → 允许拆多条
   · 没有 EXIF 的照片必须问用户日期/时间段，不能猜

🔴 阶段与日期：
   · 覆盖 ≥2 个日期 → isStage=true，startDate=最早，endDate=最晚
   · 只覆盖 1 天 → isStage=false，不传 endDate

🔴 标题 / 内容 / 类型：
   · GPS 地名（qingshi_import_places）+ 画面主体 + 日期对应节日
   · 不编造人物关系和事实；地名反查失败就不写地名

🔴 已有事件（先调 qingshi_import_existing_events）：
   · 时间重叠 + 地点/主题相似 → 传 existingEventId，不新建
   · 匹配到多条必须让用户选；都不匹配才新建
   · appendModify：none=只加图片（默认）；dates=允许改日期/阶段；all=允许改标题/内容/标签/地点
   · 追加时默认只加图片，改其它字段必须用户明确确认

参数：
  sessionId（可选）：默认最近一次任务
  plannedEvents（必填）：[{
    title, content?, startDate, eventTag,
    endDate?, isStage?, location?,
    itemIds?: string[], classificationBasis?, discard?,
    existingEventId?, existingEventTitle?, appendModify?, dateSource?
  }]`,
  {
    sessionId: z.string().optional().describe('任务 session_id，默认最近一次'),
    plannedEvents: z.array(z.object({
      title: z.string().describe('事件标题'),
      content: z.string().optional().describe('事件内容（≤2000字）'),
      startDate: z.string().describe('开始日期（1999-01-01 / -551-05-01）'),
      eventTag: z.string().describe('eventTag（25 选 1）'),
      endDate: z.string().optional().describe('结束日期（阶段事件用）'),
      isStage: z.boolean().optional().describe('是否阶段事件'),
      location: z.object({
        name: z.string().optional(),
        address: z.string().optional(),
        latitude: z.number().optional(),
        longitude: z.number().optional(),
      }).optional().describe('地点'),
      itemIds: z.array(z.string()).optional().describe('该组关联照片的 item_id'),
      classificationBasis: z.string().optional().describe('分组依据（给用户看）'),
      discard: z.boolean().optional().describe('true = 这组不录入'),
      existingEventId: z.string().optional().describe('追加到哪条已有事件；不传=新建'),
      existingEventTitle: z.string().optional().describe('已有事件标题（给用户确认）'),
      appendModify: z.enum(['none', 'dates', 'all']).optional().describe('追加时允许修改的范围，默认 none'),
      dateSource: z.enum(['exif', 'user']).optional().describe('日期来源：exif=拍摄时间，user=用户确认'),
    })).describe('完整分组结果'),
  },
  async ({ sessionId, plannedEvents }) => {
    const loginErr = await requireLogin()
    if (loginErr) return { content: [{ type: 'text', text: loginErr.error }] }

    const { id, state } = await resolveImportState(sessionId)
    if (!state) return { content: [{ type: 'text', text: `🔴 找不到导入任务${id ? `：${id}` : '（还没有开始整理）'}` }] }
    if (!state.items.length) return { content: [{ type: 'text', text: '🔴 这个任务里没有照片。' }] }
    if (!plannedEvents?.length) return { content: [{ type: 'text', text: '🔴 plannedEvents 不能为空。' }] }

    const datePattern = /^-?\d{1,4}(-\d{1,2}){0,2}$/
    const itemMap = new Map((state.items || []).map((item) => [item.item_id, item]))
    const normalized = []
    for (let i = 0; i < plannedEvents.length; i += 1) {
      const ev = plannedEvents[i]
      const no = i + 1
      if (ev.discard) {
        normalized.push({ ...ev, eventTag: 'record', startDate: ev.startDate || '' })
        continue
      }

      if ((ev.itemIds || []).length > 100) {
        return { content: [{ type: 'text', text: `🔴 第 ${no} 组有 ${ev.itemIds.length} 张照片，单条事件最多 100 张，请拆成多条。` }] }
      }
      const groupItems = (ev.itemIds || []).map((itemId) => itemMap.get(String(itemId))).filter(Boolean)
      const allExif = groupItems.length > 0 && groupItems.every((item) => item.taken_at && item.time_source === 'exif')
      // 有 EXIF 就用 EXIF；只有模型明确传 dateSource="user" 才允许用户覆盖
      const dateSource = allExif && ev.dateSource !== 'user' ? 'exif' : 'user'
      // EXIF 是最高优先级：有 EXIF 时日期/阶段由照片本身决定，不用模型猜
      if (allExif && dateSource === 'exif') {
        const dates = Array.from(new Set(groupItems.map((item) => String(item.taken_at).slice(0, 10)))).sort()
        ev.startDate = dates[0]
        if (dates.length > 1) {
          ev.endDate = dates[dates.length - 1]
          ev.isStage = true
        } else {
          delete ev.endDate
          ev.isStage = false
        }
      }

      if (!String(ev.title || '').trim()) {
        return { content: [{ type: 'text', text: `🔴 第 ${no} 组缺少标题。` }] }
      }
      const tag = normalizeEventTag(ev.eventTag)
      if (!tag) {
        return { content: [{ type: 'text', text: `🔴 第 ${no} 组 eventTag="${ev.eventTag}" 不合法！先调 qingshi_event_tags 看 ${EVENT_TAG_COUNT} 个合法值。` }] }
      }
      if (!datePattern.test(String(ev.startDate || '').trim())) {
        return { content: [{ type: 'text', text: `🔴 第 ${no} 组「${ev.title}」开始日期不合法：${ev.startDate || '(空)'}` }] }
      }
      if (ev.endDate && !datePattern.test(String(ev.endDate).trim())) {
        return { content: [{ type: 'text', text: `🔴 第 ${no} 组「${ev.title}」结束日期不合法：${ev.endDate}` }] }
      }
      if (String(ev.content || '').length > 2000) {
        return { content: [{ type: 'text', text: `🔴 第 ${no} 组「${ev.title}」正文超过 2000 字，请先精简。` }] }
      }
      if (ev.isStage && !ev.endDate) {
        return { content: [{ type: 'text', text: `🔴 第 ${no} 组「${ev.title}」标记了阶段事件但没有结束日期。` }] }
      }

      const existingEventId = String(ev.existingEventId || '').trim()
      if (existingEventId && !(ev.itemIds || []).length) {
        return { content: [{ type: 'text', text: `🔴 第 ${no} 组标记了追加到已有事件，但没有照片。` }] }
      }
      const appendModify = ['none', 'dates', 'all'].includes(ev.appendModify) ? ev.appendModify : 'none'

      normalized.push({
        ...ev,
        eventTag: tag,
        existingEventId,
        existingEventTitle: String(ev.existingEventTitle || '').trim(),
        appendModify,
        dateSource,
      })
    }

    await applyPlan(state, normalized)
    const preview = await ensurePreviewServer(id)

    const totalImages = state.events.reduce((sum, ev) => sum + (ev.item_ids?.length || 0), 0)
    const lines = [
      '✅ 分组已更新（全量重写）',
      `  🎯 写入目标：${state.target_name || '归属人'}的生涯`,
      `  事件：${state.events.filter((ev) => !ev.discard).length} 条 · 关联照片 ${totalImages} 张 · 未分组 ${state.items.length - totalImages} 张`,
      `  预览页：${preview.url}`,
      '',
    ]
    let untimedGroups = 0
    state.events.forEach((ev) => {
      const no = Number(ev.index) + 1
      if (ev.discard) {
        lines.push(`  #${no} [不录入] ${ev.item_ids.length} 张`)
        return
      }
      const appendText = ev.mode === 'append'
        ? ` → 追加到「${ev.existing_event_title || ev.existing_event_id}」`
        : ''
      lines.push(`  #${no} ${ev.start_date} ${ev.title}（${ev.event_tag}，${ev.item_ids.length} 张）${appendText}`)
      if (ev.mode === 'append') {
        if (ev.append_modify === 'none') lines.push('    ⚠️ 只添加图片，不修改已有事件；提交前请用户确认')
        else if (ev.append_modify === 'dates') lines.push('    ⚠️ 将同时修改日期/阶段，提交前请用户确认')
        else lines.push('    ⚠️ 将同时修改标题/内容/标签/地点，提交前请用户确认')
      }
      if (ev.date_source === 'user') untimedGroups += 1
      if (ev.unknown_items) lines.push(`    ⚠️ 有 ${ev.unknown_items} 个 item_id 不在任务里，已忽略`)
    })
    if (state.plan_duplicates) {
      lines.push('')
      lines.push(`⚠️ 有 ${state.plan_duplicates} 张照片被重复分到多个事件，已保留第一次出现的分组。`)
    }
    if (untimedGroups) {
      lines.push('')
      lines.push(`⚠️ 有 ${untimedGroups} 组包含没有 EXIF 拍摄时间的照片，日期来源标记为“用户确认”；请让用户核对日期。`)
    }
    lines.push('')
    lines.push('👉 让用户看预览页（每条事件带 #编号，用户可按编号指定要改哪条）。追加组会显示「只加图片」提示；用户确认后再调 qingshi_import_commit（confirm=true）。')
    return { content: [{ type: 'text', text: lines.join('\n') }] }
  }
)

// ─── 5. qingshi_import_status ────────────────────────────────────
server.tool(
  'qingshi_import_status',
  `查看导入任务状态 + 预览页（页面每秒自动刷新，标签可直接下拉修改；每条事件带 #编号，用户可按编号提修改）。

参数：
  sessionId（可选）：默认最近一次任务`,
  {
    sessionId: z.string().optional().describe('任务 session_id，默认最近一次'),
  },
  async ({ sessionId }) => {
    const { id, state } = await resolveImportState(sessionId)
    if (!state) return { content: [{ type: 'text', text: `没有进行中的导入任务${id ? `：${id}` : ''}` }] }

    const preview = await ensurePreviewServer(id)
    const items = state.items || []
    const assigned = new Set()
    for (const ev of state.events || []) for (const itemId of ev.item_ids || []) assigned.add(itemId)
    const statusLabel = {
      draft: '刚创建', waiting_phone: '等待手机上传', scanned: '已扫描，待分组',
      classified: '已分组，等用户确认', committing: '正在写入', done: '已完成', canceled: '已取消',
    }[state.status] || state.status

    const lines = [
      `📊 导入任务：${statusLabel}`,
      `  照片：${items.length} 张 · ${fmtBytes(items.reduce((sum, item) => sum + item.bytes, 0))}`,
      `  已上传正式桶：${items.filter((item) => item.upload?.upload_file_id).length} 张`,
      `  事件：${(state.events || []).filter((ev) => !ev.discard).length} 条 · 未分组照片：${items.filter((item) => !assigned.has(item.item_id)).length} 张`,
      `  拍摄时间：EXIF ${items.filter((item) => item.taken_at && item.time_source === 'exif').length} 张 · 无 EXIF ${items.filter((item) => !(item.taken_at && item.time_source === 'exif')).length} 张`,
      state.compression?.done ? `  无损压缩：已执行，节省 ${fmtBytes(state.compression.saved_bytes)}` : '',
      `  预览页：${preview.url}`,
      '',
    ].filter(Boolean)

    for (const ev of state.events || []) {
      if (ev.discard) continue
      const appendText = ev.mode === 'append'
        ? ` → 追加到「${ev.existing_event_title || ev.existing_event_id}」${ev.append_modify === 'none' ? '（只加图片）' : `（同时修改：${ev.append_modify === 'dates' ? '日期/阶段' : '标题/内容/标签'}）`}`
        : ''
      lines.push(`  #${Number(ev.index) + 1} ${ev.start_date} ${ev.title}（${ev.event_tag}，${(ev.item_ids || []).length} 张）${appendText}${ev.status === 'written' ? ' ✅已写入' : ''}${ev.status === 'failed' ? ` ❌${ev.error}` : ''}`)
    }
    if (!(state.events || []).length) lines.push('  （还没有分组结果）')

    // 清单始终给出来：用户在对话里要求「把某张挪到另一组」时，
    // AI 需要 item_id 才能全量重写分组计划。
    if (items.length) {
      lines.push('')
      lines.push('【照片清单】（item_id 用于分组 / 调整）')
      items.forEach((item, index) => lines.push(`  ${itemLine(item, index)}`))
    }

    return { content: [{ type: 'text', text: lines.join('\n') }] }
  }
)

// ─── 6. qingshi_import_commit ────────────────────────────────────
server.tool(
  'qingshi_import_commit',
  `🔒 正式写入生涯（唯一写入路径）。

🔴 必须用户确认后才能调（confirm=true）。
   写入内容：逐张上传正式桶 → 新建 add_event / 追加到已有事件 edit_event → 回填 → 清理临时目录。
🔴 追加组默认只加图片；只有 appendModify=dates/all 才修改已有事件的日期/标题等字段。
🔴 写入目标是任务创建时的 targetUid（代管场景在 local_start / phone_start 就要传对）。

参数：
  sessionId（可选）：默认最近一次任务
  confirm（必填）：用户已确认写入`,
  {
    sessionId: z.string().optional().describe('任务 session_id，默认最近一次'),
    confirm: z.boolean().describe('用户是否已确认写入，必须为 true'),
  },
  async ({ sessionId, confirm }) => {
    const loginErr = await requireLogin()
    if (loginErr) return { content: [{ type: 'text', text: loginErr.error }] }
    if (!confirm) {
      return { content: [{ type: 'text', text: '⚠️ 还没得到用户确认。先让用户看预览页并明确同意写入，再传 confirm=true。' }] }
    }

    const { id, state } = await resolveImportState(sessionId)
    if (!state) return { content: [{ type: 'text', text: `🔴 找不到导入任务${id ? `：${id}` : ''}` }] }
    if (!['classified', 'committing'].includes(state.status)) {
      return { content: [{ type: 'text', text: `🔴 当前状态是「${state.status}」，不能写入。请先调 qingshi_import_classify 完成分组。` }] }
    }

    const result = await commitImport({
      sessionId: id,
      authed: request.httpRequest,
      workspaceDir: WORKSPACE_DIR,
      logger,
    })

    if (!result.ok) {
      const lines = [
        '⚠️ 写入未全部完成',
        `  计划 ${result.planned || 0} 条 · 成功 ${result.written || 0} 条（新增 ${(result.written || 0) - (result.appended || 0)} · 追加 ${result.appended || 0}）`,
      ]
      if (result.failures?.length) {
        lines.push('', '失败明细：')
        result.failures.slice(0, 12).forEach((row) => {
          lines.push(row.type === 'event' ? `  事件「${row.title}」：${row.error}` : `  图片 ${row.name}：${row.error}`)
        })
      }
      lines.push('', '临时副本已保留，可以修好后再次调 qingshi_import_commit 重试（已成功的不会重复写入）。')
      return { content: [{ type: 'text', text: lines.join('\n') }] }
    }

    const lines = [
      `🎉 已写入${state.target_name || '归属人'}的生涯！`,
      `  事件：新增 ${result.stats?.events_created ?? result.written} 条 · 追加 ${result.appended || 0} 条`,
      `  图片：${result.stats?.items_uploaded || 0} 张`,
      result.cleaned ? '  临时目录：已清理（用户原目录始终未改动）' : '',
      '',
      '👉 可以调 qingshi_career_list 查看新记录。',
    ].filter(Boolean)
    return { content: [{ type: 'text', text: lines.join('\n') }] }
  }
)

// ─── 7. qingshi_import_cancel ────────────────────────────────────
server.tool(
  'qingshi_import_cancel',
  `取消当前导入任务：关掉预览、清 OSS staging、删临时目录。
⚠️ 已经 commit 写入的生涯事件不会被删除。

参数：
  sessionId（可选）：默认最近一次任务
  removeBackend（可选）：是否同时结束后端任务（默认 true）`,
  {
    sessionId: z.string().optional().describe('任务 session_id，默认最近一次'),
    removeBackend: z.boolean().optional().describe('是否同时删除后端任务，默认 true'),
  },
  async ({ sessionId, removeBackend }) => {
    const { id, state } = await resolveImportState(sessionId)
    if (!state) {
      stopPreviewServer(id)
      return { content: [{ type: 'text', text: `没有找到可取消的导入任务${id ? `：${id}` : ''}` }] }
    }
    // 正在写入时不能取消：上传和 add_event 交错执行，中断会留下半条记录。
    if (state.status === 'committing') {
      return { content: [{ type: 'text', text: '🔴 这个任务正在写入中，不能中途取消。等 qingshi_import_commit 跑完后再处理。' }] }
    }
    stopPreviewServer(id)
    // 🔴 只有手机任务才有 OSS staging（prefix 非空）。
    //    电脑目录任务的 prefix 是空串，调 /import/cancel 会把整个 staging 桶都清掉。
    if (removeBackend !== false && state.source === 'phone') {
      await request.httpRequest('/import/cancel', { session_id: id }).catch(() => null)
    }
    const cleaned = await cleanupSession(id)
    return { content: [{ type: 'text', text: [
      '✅ 导入任务已取消。',
      `  session_id：${id}`,
      cleaned ? '  临时目录：已清理（用户原目录未改动）' : '  临时目录：清理失败，可稍后手动删除系统临时目录下的 qingshi-import',
    ].join('\n') }] }
  }
)

// ─── 8. qingshi_import_phone_start ───────────────────────────────
server.tool(
  'qingshi_import_phone_start',
  `手机扫码上传（入口 B）：生成二维码，手机把照片传到临时区。

手机只负责把照片送到电脑；下载后走和电脑目录完全相同的本地流程。

🔴 归属人：用户说「手机照片记录到 我爸/某某 的生涯」时，
   必须先调 qingshi_manageable_list（或 qingshi_family_all）找到对方 uid，
   确认可管理后传 targetUid；不传会默认记到当前登录人自己名下。

🔴 HEIC/HEIF（苹果原图格式）在下载后会自动转成 JPG 副本，和电脑目录流程一致；
   系统没有 HEIC 解码器时会跳过这几张并说明原因。

参数：
  targetUid（可选）：照片归属人，默认自己`,
  {
    targetUid: z.string().optional().describe('照片归属人 uid，默认自己'),
  },
  async ({ targetUid }) => {
    const loginErr = await requireLogin()
    if (loginErr) return { content: [{ type: 'text', text: loginErr.error }] }

    const myUid = await request.getCurrentUid()
    const owner = targetUid || myUid
    let result = await request.httpRequest('/import/phone_start', { target_uid: owner })
    if (result?.code === 404) {
      return { content: [{ type: 'text', text: '🔴 后端还没有部署 V3：接口 /import/phone_start 不存在，请先部署最新后端。' }] }
    }
    const err = fmtError(result)
    if (err) return { content: [{ type: 'text', text: `🔴 创建手机上传任务失败：${err}` }] }
    let data = fmtData(result) || {}

    // 防御：如果后端复用了本地已经下载过照片的会话，先作废旧会话再新建，
    // 绝不覆盖本地已有任务（否则已下载的照片记录会丢）。
    const localBefore = data.session_id ? await loadState(data.session_id) : null
    if (localBefore?.items?.length) {
      await request.httpRequest('/import/cancel', { session_id: data.session_id }).catch(() => null)
      result = await request.httpRequest('/import/phone_start', { target_uid: owner })
      data = fmtData(result) || {}
    }

    if (!data.session_id || !data.phone_token) {
      return { content: [{ type: 'text', text: '🔴 后端没有返回 session_id / phone_token。' }] }
    }

    const ownerUid = String(data.target_uid || targetUid || myUid)
    const ownerProfile = (await fetchProfiles([ownerUid]).catch(() => new Map())).get(ownerUid) || {}
    const state = newState({
      sessionId: data.session_id,
      source: 'phone',
      targetUid: ownerUid,
      targetName: data.target_name || ownerProfile.nickname || '',
      targetAvatar: ownerProfile.avatar_display_url || ownerProfile.avatar_url || ownerProfile.avatar || '',
      phoneToken: data.phone_token,
    })
    await saveState(state)
    const isSelf = ownerUid === String(myUid)
    const ownerLabel = isSelf ? '我' : (data.target_name || '指定的人')

    const blocks = [{
      type: 'text',
      text: [
        '📱 手机上传二维码已生成',
        `  🎯 记录到：${ownerLabel}的生涯${isSelf ? '' : '（代管）'}`,
        `  过期时间戳：${data.expires_at_ts || '?'}`,
        '',
        '👉 请用手机扫码上传照片。上传完成后，在电脑上告诉我「传完了」，我再调 qingshi_import_phone_pull 下载。',
      ].join('\n'),
    }]

    const qr = parseQrBase64(data.qr_image)
    if (qr) {
      try {
        const dir = join(tmpdir(), 'qingshi-qrcodes')
        await mkdir(dir, { recursive: true })
        const file = join(dir, `phone-${String(data.session_id).replace(/[^\w.-]/g, '_')}.png`)
        await writeFile(file, Buffer.from(qr.base64, 'base64'))
        const fileUrl = pathToFileURL(file).href
        try { openInWindow(fileUrl) } catch (error) { logger(`打开二维码失败：${error.message}`) }
        blocks.push({ type: 'text', text: `![手机上传二维码](${fileUrl})` })
        blocks.push({ type: 'image', data: qr.base64, mimeType: qr.mimeType })
      } catch (error) {
        logger(`保存二维码失败：${error.message}`)
      }
    } else if (data.upload_url) {
      blocks.push({ type: 'text', text: `二维码图片没生成，可让用户直接打开：${data.upload_url}` })
    }

    const block = internalBlock([['session_id', data.session_id]])
    if (block) blocks.push({ type: 'text', text: block })
    return { content: blocks }
  }
)

// ─── 9. qingshi_import_phone_pull ────────────────────────────────
server.tool(
  'qingshi_import_phone_pull',
  `下载手机上已上传的照片，校验后立即清理 OSS staging，然后进入本地流程。

参数：
  sessionId（可选）：默认最近一次任务
  waitSeconds（可选）：最多等待手机传完的秒数（默认 0，最多 120）`,
  {
    sessionId: z.string().optional().describe('任务 session_id，默认最近一次'),
    waitSeconds: z.number().optional().describe('最多等待多少秒，默认 0'),
  },
  async ({ sessionId, waitSeconds }) => {
    const loginErr = await requireLogin()
    if (loginErr) return { content: [{ type: 'text', text: loginErr.error }] }

    const { id, state } = await resolveImportState(sessionId)
    if (!state) return { content: [{ type: 'text', text: `🔴 找不到手机上传任务${id ? `：${id}` : '，请先调 qingshi_import_phone_start'}` }] }
    if (state.source !== 'phone') return { content: [{ type: 'text', text: '🔴 这个任务不是手机上传任务。' }] }
    if (state.items.length) {
      return { content: [{ type: 'text', text: `ℹ️ 这个任务已经下载过 ${state.items.length} 张照片，请直接调 qingshi_import_classify 分组。` }] }
    }

    const waitMs = Math.min(Math.max(Number(waitSeconds) || 0, 0), 120) * 1000
    const started = Date.now()
    let payload = null
    let ready = false

    while (true) {
      const statusRes = await request.httpRequest('/import/status', { session_id: id })
      payload = fmtData(statusRes)
      const files = Array.isArray(payload?.files) ? payload.files : []
      ready = Boolean(payload && files.length && ['completed', 'prepared'].includes(payload.status))
      if (ready || Date.now() - started >= waitMs) break
      await new Promise((resolveTick) => setTimeout(resolveTick, 2000))
    }

    const files = Array.isArray(payload?.files) ? payload.files : []
    if (!ready) {
      return { content: [{ type: 'text', text: [
        '⏳ 手机还没传完。',
        `  当前状态：${payload?.status || '未知'} · 已收到 ${files.length} 张`,
        '👉 让用户在手机上点「上传完成」，或稍后再调一次本工具（可传 waitSeconds 等待）。',
      ].join('\n') }] }
    }

    // 下载 + 体积校验
    const downloadDir = join(sessionDir(id), 'phone-download')
    await mkdir(downloadDir, { recursive: true })
    const downloaded = []
    const failed = []

    for (let i = 0; i < files.length; i += 1) {
      const file = files[i]
      const name = String(file.file_name || `photo-${i + 1}.jpg`)
      try {
        if (!file.url) throw new Error('没有下载地址')
        const response = await fetch(file.url)
        if (!response.ok) throw new Error(`HTTP ${response.status}`)
        const buffer = Buffer.from(await response.arrayBuffer())
        if (file.file_size && buffer.length !== Number(file.file_size)) {
          throw new Error(`大小不一致（期望 ${file.file_size}，实际 ${buffer.length}）`)
        }
        const safeName = name.replace(/[\\/:*?"<>|]/g, '_')
        const localPath = join(downloadDir, `${i + 1}-${safeName}`)
        await writeFile(localPath, buffer)
        downloaded.push({
          path: localPath,
          name: safeName,
          taken_at: file.taken_at || '',
          gps: file.gps || null,
        })
      } catch (error) {
        failed.push(`${name}：${error.message || error}`)
      }
    }

    if (failed.length) {
      // 有失败就保留 staging，方便重试，不清理
      return { content: [{ type: 'text', text: [
        `⚠️ 下载完成 ${downloaded.length}/${files.length} 张，有 ${failed.length} 张失败。`,
        ...failed.slice(0, 8).map((row) => `  ${row}`),
        '',
        '临时区已保留，可稍后重试。',
      ].join('\n') }] }
    }

    // 先落到本地任务（失败时 staging 还在，可以重试），再清 OSS staging。
    // 顺序不能反：先清 staging 再写本地，一旦本地写盘失败照片就两头都没了。
    try {
      await importDownloadedFiles(state, downloaded)
      if (!state.target_uid) state.target_uid = await request.getCurrentUid()
      await saveState(state)
    } catch (error) {
      return { content: [{ type: 'text', text: [
        `⚠️ 照片已下载，但写入本地任务失败：${error.message || error}`,
        '  OSS 临时区已保留，可以重新调本工具重试。',
      ].join('\n') }] }
    }

    // 本地登记成功 → 立即清理 OSS staging（失败就等后端 TTL）
    const cancelRes = await request.httpRequest('/import/cancel', { session_id: id }).catch(() => null)
    const preview = await ensurePreviewServer(id)

    const lines = [
      '📥 手机照片已下载到电脑（原手机文件不受影响）',
      `  共 ${state.items.length} 张 · ${fmtBytes(state.items.reduce((sum, item) => sum + item.bytes, 0))}`,
      `  OSS 临时区：${cancelRes?.code === 200 ? '已清理' : '清理失败，将按后端过期策略自动清除'}`,
      `  预览页：${preview.url}`,
      '',
      '👉 下一步：先问用户要不要无损压缩（qingshi_import_optimize），再分组（qingshi_import_classify）。',
    ]
    return { content: [{ type: 'text', text: lines.join('\n') }] }
  }
)

// ─── 10. qingshi_import_places ───────────────────────────────────
server.tool(
  'qingshi_import_places',
  `把照片 EXIF 里的 GPS 批量反查成中文地名，辅助生成标题。

🔴 调用第三方服务（BigDataCloud）把坐标发出去，因此默认关闭：
   需要用户明确同意后，让用户在环境变量里设置 QINGSHI_REVERSE_GEOCODE_ENABLE=1 再重启。
   未开启时本工具只报告“未开启”，不会发送任何坐标。
🔴 免费服务，不需要 key；失败就不写地名，绝不编造。
🔴 地名只是参考：标题还要结合画面主体和日期。

参数：
  sessionId（可选）：默认最近一次任务
  itemIds（可选）：只反查这些照片；不传 = 全任务
  maxPlaces（可选）：最多反查多少个不同坐标，默认 20，最多 30`,
  {
    sessionId: z.string().optional().describe('任务 session_id，默认最近一次'),
    itemIds: z.array(z.string()).optional().describe('只反查这些 item_id，默认全部'),
    maxPlaces: z.number().optional().describe('最多反查多少个不同坐标，默认 20'),
  },
  async ({ sessionId, itemIds, maxPlaces }) => {
    const { id, state } = await resolveImportState(sessionId)
    if (!state) return { content: [{ type: 'text', text: `🔴 找不到导入任务${id ? `：${id}` : ''}` }] }

    const wanted = Array.isArray(itemIds) && itemIds.length ? new Set(itemIds.map(String)) : null
    const items = (state.items || []).filter((item) => !wanted || wanted.has(item.item_id))
    const points = new Map()
    for (const item of items) {
      if (!item.gps) continue
      const lat = Number(item.gps.lat ?? item.gps.latitude)
      const lon = Number(item.gps.lon ?? item.gps.longitude)
      const key = placeKey(lat, lon)
      if (!key) continue
      const row = points.get(key) || { key, lat, lon, items: [] }
      row.items.push(item)
      points.set(key, row)
    }
    if (!points.size) {
      return { content: [{ type: 'text', text: '📍 这批照片没有 GPS 信息，无法反查地名；标题请依据画面内容和日期生成。' }] }
    }

    const limit = Math.max(1, Math.min(30, Number(maxPlaces) || 20))
    // 默认关闭：坐标属于位置隐私，没显式开启就一个请求都不发
    if (!reverseGeocodeEnabled()) {
      return { content: [{ type: 'text', text: [
        '🔒 地点反查默认关闭（开启后会把照片的经纬度发给 BigDataCloud）。',
        `  本批照片共 ${points.size} 个坐标点，现在没有发出任何请求。`,
        '  · 需要开启：设置环境变量 QINGSHI_REVERSE_GEOCODE_ENABLE=1 后重启客户端',
        '  · 不想开启：直接用画面内容 + 日期生成标题，不要自己编地名',
      ].join('\n') }] }
    }
    const allPoints = Array.from(points.values())
    const chosen = allPoints.slice(0, limit)
    state.geocode_cache = state.geocode_cache || {}

    const lines = [`🗺️ 地点反查（${chosen.length}/${allPoints.length} 个坐标）`, '']
    let failed = 0
    for (const point of chosen) {
      let cached = state.geocode_cache[point.key]
      if (!cached) {
        cached = await reverseGeocode(point.lat, point.lon)
        state.geocode_cache[point.key] = { ...cached, checked_at: new Date().toISOString() }
      }
      const sample = point.items.slice(0, 5).map((item) => item.item_id).join(',')
      const more = point.items.length > 5 ? ` 等 ${point.items.length} 张` : ''
      if (cached.ok) {
        lines.push(`· ${cached.name}（${cached.city || ''}${cached.district ? ` / ${cached.district}` : ''}）`)
        lines.push(`  ${point.lat.toFixed(4)},${point.lon.toFixed(4)} · ${point.items.length} 张 · item_id：${sample}${more}`)
      } else {
        failed += 1
        lines.push(`· 坐标 ${point.lat.toFixed(4)},${point.lon.toFixed(4)}：反查失败（${cached.reason || '未知'}），不要写地名`)
        lines.push(`  ${point.items.length} 张 · item_id：${sample}${more}`)
      }
    }
    if (allPoints.length > chosen.length) {
      lines.push('', `⚠️ 还有 ${allPoints.length - chosen.length} 个坐标未反查，可再调一次并指定 itemIds。`)
    }
    await saveState(state)
    lines.push('', `✅ 完成：成功 ${chosen.length - failed} 个，失败 ${failed} 个。`)
    return { content: [{ type: 'text', text: lines.join('\n') }] }
  }
)

// ─── 11. qingshi_import_view_images ──────────────────────────────
server.tool(
  'qingshi_import_view_images',
  `把照片缩略图返回给模型看（最多 9 张/次）。

🔴 仅当你（宿主模型）能理解图片内容时调用。
   如果你的工具没有识图能力，不要调用本工具，直接用 EXIF 时间 + GPS + 用户描述分组。

用途：
  · 判断跨天空档的照片主体是否连续（例如 7 天旅行中间空 1 天）
  · 生成标题 / 正文时看画面主体

参数：
  sessionId（可选）：默认最近一次任务
  itemIds（必填）：1~9 个 item_id
  confirm（可选）：本批照片**首次**看图时必须为 true —— 先向用户说明「这几张的缩略图会发送给宿主 AI」
                   并取得同意。同意按 item_id 逐张记录；之后再看别的照片会重新询问。
缩略图固定为最长边 512px 的 JPEG（不提供更大的尺寸参数，识图不需要更大）。`,
  {
    sessionId: z.string().optional().describe('任务 session_id，默认最近一次'),
    itemIds: z.array(z.string()).min(1).max(9).describe('要看图的 item_id，最多 9 个'),
    confirm: z.boolean().optional().describe('本批照片首次识图时必须为 true：需先告诉用户这几张的缩略图会发送给宿主 AI 并取得同意'),
  },
  async ({ sessionId, itemIds, confirm }) => {
    const { id, state } = await resolveImportState(sessionId)
    if (!state) return { content: [{ type: 'text', text: `🔴 找不到导入任务${id ? `：${id}` : ''}` }] }

    // 先校验 itemIds：只认任务里真实存在的照片，避免无效 ID 混进授权名单
    const validIds = []
    const unknownIds = []
    for (const raw of itemIds) {
      const itemId = String(raw)
      const exists = Boolean(previewPathOf(state, itemId))
      if (exists) validIds.push(itemId)
      else unknownIds.push(itemId)
    }
    if (!validIds.length) {
      return { content: [{ type: 'text', text: `🔴 这些 item_id 都不在这个任务里：${unknownIds.join('、')}。先用 qingshi_import_status 看真实的 item_id。` }] }
    }

    // 🔐 识图授权按「照片」记，不按「任务」记：
    // 用户同意看这 3 张，不等于同意看这个任务里的另外 200 张。
    const consented = new Set(
      (Array.isArray(state.view_consented_item_ids) ? state.view_consented_item_ids : []).map(String),
    )
    const pending = validIds.filter((itemId) => !consented.has(itemId))
    if (pending.length) {
      if (confirm !== true) {
        const rows = pending.map((itemId) => {
          const located = previewPathOf(state, itemId)
          if (!located) return `  · ${itemId}（本次任务里没有这张）`
          const when = located.item.taken_at ? String(located.item.taken_at).replace('T', ' ') : '无 EXIF 拍摄时间'
          return `  · ${located.item.name} · ${when} · item_id=${itemId}`
        })
        return { content: [{ type: 'text', text: [
          `🔐 这 ${pending.length} 张照片还没有获得识图授权，需要你先确认：`,
          '',
          ...rows,
          '',
          '同意后会发生什么：',
          '  · 插件把这几张生成**缩略图**（最长边 512px 的 JPEG），作为工具结果交给**你正在使用的 AI**（宿主模型 / AI 服务商）',
          '  · **原图不会发送给 AI**，只在提交时上传到青史',
          '  · 缩略图一旦进入对话，插件无法撤回；AI 服务商是否留存取决于它的隐私政策',
          `  · 只授权这 ${pending.length} 张：以后再看别的照片，会重新问你一次`,
          '',
          '👉 请把上面这份清单念给用户，问「是否允许这些照片的缩略图交给 AI 看」，同意后再调用一次并传 confirm=true。',
          '   用户不同意时不要调用本工具，改用 EXIF 拍摄时间 + 地点 + 用户描述来分组。',
        ].join('\n') }] }
      }
      for (const itemId of pending) {
        consented.add(itemId)
        state.view_consented_at = state.view_consented_at && typeof state.view_consented_at === 'object' ? state.view_consented_at : {}
        state.view_consented_at[itemId] = new Date().toISOString()
      }
      state.view_consented_item_ids = [...consented]
      await saveState(state)
    }

    // 固定 512：授权提示里写的就是 512，发的也必须是 512，不能有一个「可放到 1024」的暗门
    const size = 512
    const blocks = [{
      type: 'text',
      text: `🖼️ 照片缩略图（${validIds.length} 张，最长边 ${size}px）。仅用于判断画面主体，不要把这些图当原图上传。`,
    }]
    for (const itemId of unknownIds) {
      blocks.push({ type: 'text', text: `⚠️ 这个任务里没有这张，已忽略：${itemId}` })
    }
    const thumbDir = join(sessionDir(id), 'thumbs')
    await mkdir(thumbDir, { recursive: true })

    for (const itemId of validIds) {
      const located = previewPathOf(state, String(itemId))
      if (!located) {
        blocks.push({ type: 'text', text: `⚠️ 找不到照片：${itemId}` })
        continue
      }
      const { item, path: imagePath } = located
      const thumbPath = join(thumbDir, `${item.item_id}.jpg`)
      try {
        await makeThumbnail(imagePath, thumbPath, { maxSize: size, quality: 72 })
        const base64 = (await readFile(thumbPath)).toString('base64')
        const place = item.gps
          ? state.geocode_cache?.[placeKey(item.gps.lat, item.gps.lon)]?.name || ''
          : ''
        blocks.push({
          type: 'text',
          text: [
            `第 ${blocks.filter((row) => row.type === 'image').length + 1} 张`,
            `taken_at=${item.taken_at || '无 EXIF'}`,
            `name=${item.name}`,
            item.gps ? `gps=${Number(item.gps.lat).toFixed(4)},${Number(item.gps.lon).toFixed(4)}` : '',
            place ? `place=${place}` : '',
            `item_id=${item.item_id}`,
          ].filter(Boolean).join(' · '),
        })
        blocks.push({ type: 'image', data: base64, mimeType: 'image/jpeg' })
      } catch (error) {
        blocks.push({ type: 'text', text: `⚠️ ${item.name} 生成缩略图失败：${error.message || error}` })
      }
    }
    return { content: blocks }
  }
)

// ─── 12. qingshi_import_existing_events ──────────────────────────
server.tool(
  'qingshi_import_existing_events',
  `查询被录入人（target_uid）在指定时间段内的已有生涯事件，用于判断「新建」还是「追加」。

🔴 匹配规则：时间重叠 + 地点/主题相似 → 可以追加。
🔴 匹配到多条时必须让用户选，不要自动合并。
🔴 只查个人生涯（of_type=user），不查组织生涯。

参数：
  sessionId（可选）：默认最近一次任务
  targetUid（可选）：默认任务归属人
  startDate / endDate（可选）：查询区间；不传则用本任务的 EXIF 时间范围`,
  {
    sessionId: z.string().optional().describe('任务 session_id，默认最近一次'),
    targetUid: z.string().optional().describe('查谁的生涯，默认任务归属人'),
    startDate: z.string().optional().describe('开始日期 YYYY-MM-DD'),
    endDate: z.string().optional().describe('结束日期 YYYY-MM-DD'),
  },
  async ({ sessionId, targetUid, startDate, endDate }) => {
    const loginErr = await requireLogin()
    if (loginErr) return { content: [{ type: 'text', text: loginErr.error }] }
    const { id, state } = await resolveImportState(sessionId)
    if (!state) return { content: [{ type: 'text', text: `🔴 找不到导入任务${id ? `：${id}` : ''}` }] }

    const target = String(targetUid || state.target_uid || '').trim()
    if (!target) return { content: [{ type: 'text', text: '🔴 任务没有归属人，无法查询同期生涯。' }] }

    const timeInfo = buildTimeClusters(state)
    const first = timeInfo.clusters[0]
    const last = timeInfo.clusters[timeInfo.clusters.length - 1]
    const start = String(startDate || first?.start_date || '').trim()
    const end = String(endDate || last?.end_date || '').trim()
    if (!/^\d{4}-\d{2}-\d{2}$/.test(start) || !/^\d{4}-\d{2}-\d{2}$/.test(end)) {
      return { content: [{ type: 'text', text: '🔴 缺少查询日期。请传 startDate / endDate（YYYY-MM-DD），或先把没有 EXIF 的照片日期问清楚。' }] }
    }

    const result = await request.httpRequest('/get_career_list', {
      uid: target,
      of_type: 'user',
      year_start: String(start.slice(0, 4)),
      year_end: String(end.slice(0, 4)),
    })
    const err = fmtError(result)
    if (err) return { content: [{ type: 'text', text: `🔴 查询同期生涯失败：${err}` }] }
    const data = fmtData(result) || {}
    const list = Array.isArray(data.event_list) ? data.event_list : (Array.isArray(data.career_list) ? data.career_list : [])

    const rows = []
    for (const ev of list) {
      const evStart = String(ev.start_date || '').slice(0, 10)
      const evEnd = String(ev.end_date || ev.start_date || '').slice(0, 10)
      if (!/^\d{4}-\d{2}-\d{2}$/.test(evStart) || !/^\d{4}-\d{2}-\d{2}$/.test(evEnd)) continue
      if (evStart <= end && evEnd >= start) rows.push({ ...ev, _start: evStart, _end: evEnd })
    }
    rows.sort((a, b) => a._start.localeCompare(b._start))

    const lines = [
      `📚 被录入人同期已有事件（${start} ~ ${end}）：${rows.length} 条`,
      '',
    ]
    if (!rows.length) {
      lines.push('  （没有时间重叠的事件，可以新建）')
    }
    for (const ev of rows.slice(0, 30)) {
      const location = typeof ev.location === 'object'
        ? (ev.location?.name || ev.location?.address || '')
        : String(ev.location || '')
      const mediaCount = Array.isArray(ev.media_list) ? ev.media_list.length : 0
      const dateText = ev._start === ev._end ? ev._start : `${ev._start} ~ ${ev._end}`
      lines.push(`  [event_id=${ev.event_id}] ${dateText} · ${ev.title || '(无标题)'}（${ev.event_tag || 'record'}${ev.is_Stage ? '，阶段' : ''}，已有 ${mediaCount} 张${location ? `，${location}` : ''}）`)
    }
    lines.push('')
    lines.push('👉 判断：时间重叠 + 地点/主题相似 → 可作为追加候选；')
    lines.push('   匹配到 1 条 → 问用户是否追加；匹配到多条 → 让用户选合并到哪条 / 新建；都不匹配 → 新建。')
    return { content: [{ type: 'text', text: lines.join('\n') }] }
  }
)

// ══════════════════════════════════════════════════════════════════
// Phase 6：时光胶囊（5）
// 后端：modules/time_capsule/router.py
//   POST /time_capsule/create | my_list | received_list | detail | mark_read | delete
// 关键规则（来自产品文档）：
//   · 解锁前正文与媒体对所有人都不可见（发送人也不行），只保留标题/类型/封面/解锁时间
//   · 创建后不可修改，只能删除重建；删除仅发送人可做，硬删除并清理媒体、释放配额
//   · 解锁时间按日期零点判定；选「今天」会立即解锁
// ══════════════════════════════════════════════════════════════════

const CAPSULE_TYPE_TEXT = {
  text_only: '文字胶囊',
  image_only: '图片胶囊',
  image_text: '图文胶囊',
  video_capsule: '影像胶囊',
  mixed_media: '图文胶囊',
}

function capsuleTypeText(value) {
  return CAPSULE_TYPE_TEXT[String(value || '').toLowerCase()] || '图文胶囊'
}

function capsuleCountdown(unlockAt) {
  const text = String(unlockAt || '').trim()
  if (!text) return ''
  const ts = Date.parse(text.replace(' ', 'T'))
  if (!Number.isFinite(ts)) return ''
  const days = Math.ceil((ts - Date.now()) / 86400000)
  if (days <= 0) return '已解锁'
  return days === 1 ? '明天解锁' : `${days} 天后解锁`
}

function todayDateText() {
  const date = new Date()
  const pad = (value) => String(value).padStart(2, '0')
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`
}

// ─── 39. qingshi_time_capsule_list ────────────────────────────────
server.tool(
  'qingshi_time_capsule_list',
  '查询时光胶囊：我发送的、我收到的或全部。只返回元信息（标题、类型、解锁时间、已读状态），未解锁的正文和媒体不可见。用于查看胶囊列表，或先拿到 capsule_id 再打开详情。',
  {
    tab: z.enum(['all', 'mine', 'received']).optional().describe('all=全部（默认），mine=我发送的，received=我收到的'),
    filter: z.enum(['all', 'locked', 'unlocked', 'unread']).optional().describe('all=全部（默认），locked=待解锁，unlocked=已解锁，unread=未读（只对「我收到的」有效）'),
  },
  async ({ tab = 'all', filter = 'all' }) => {
    const loginErr = await requireLogin()
    if (loginErr) return { content: [{ type: 'text', text: loginErr.error }] }

    const matches = (item, direction) => {
      const unlocked = !!item.is_unlocked
      if (filter === 'locked' && unlocked) return false
      if (filter === 'unlocked' && !unlocked) return false
      if (filter === 'unread') return direction === 'received' && !item.is_read
      return true
    }

    let mineList = []
    let receivedList = []

    if (tab === 'all' || tab === 'mine') {
      const result = await request.httpRequest('/time_capsule/my_list', {})
      const err = fmtError(result)
      if (err) return { content: [{ type: 'text', text: `🔴 查询我发送的胶囊失败：${err}` }] }
      const data = fmtData(result) || {}
      mineList = (Array.isArray(data.list) ? data.list : []).filter((item) => matches(item, 'mine'))
    }

    if (tab === 'all' || tab === 'received') {
      const result = await request.httpRequest('/time_capsule/received_list', {})
      const err = fmtError(result)
      if (err) return { content: [{ type: 'text', text: `🔴 查询我收到的胶囊失败：${err}` }] }
      const data = fmtData(result) || {}
      receivedList = (Array.isArray(data.list) ? data.list : []).filter((item) => matches(item, 'received'))
    }

    const uidSet = new Set()
    mineList.forEach((item) => (item.receiver_uid_list || []).forEach((uid) => uidSet.add(String(uid))))
    receivedList.forEach((item) => item.sender_uid && uidSet.add(String(item.sender_uid)))
    const profiles = await fetchProfiles([...uidSet].filter(Boolean))
    const nameOf = (uid) => (profiles.get(String(uid)) || {}).nickname || '某位用户'

    const parts = ['🕰 时光胶囊']
    const idRows = []
    let no = 0

    if (tab === 'all' || tab === 'mine') {
      parts.push('', `📤 我发送的（${mineList.length}）`)
      if (!mineList.length) parts.push('  （没有符合条件的胶囊）')
      for (const item of mineList) {
        no += 1
        const receivers = (item.receiver_uid_list || []).map(nameOf)
        const receiverText = receivers.length > 3
          ? `${receivers.slice(0, 3).join('、')} 等 ${receivers.length} 人`
          : (receivers.join('、') || `${Number(item.receiver_count || 0)} 位接收人`)
        parts.push(`  ${no}. ${item.title || '(无标题)'} · ${capsuleTypeText(item.content_type)} · ${capsuleCountdown(item.unlock_at) || item.unlock_at || item.unlock_date || '-'} · 收件人：${receiverText} · 创建于 ${String(item.create_time || '').slice(0, 10) || '-'}`)
        idRows.push([`第 ${no} 条`, item.capsule_id])
      }
    }

    if (tab === 'all' || tab === 'received') {
      parts.push('', `📥 我收到的（${receivedList.length}）`)
      if (!receivedList.length) parts.push('  （没有符合条件的胶囊）')
      for (const item of receivedList) {
        no += 1
        const readText = item.is_read ? `已读${item.read_at ? `（${item.read_at}）` : ''}` : '未读'
        parts.push(`  ${no}. ${item.title || '(无标题)'} · ${capsuleTypeText(item.content_type)} · ${capsuleCountdown(item.unlock_at) || item.unlock_at || item.unlock_date || '-'} · ${readText} · 来自 ${nameOf(item.sender_uid)}`)
        idRows.push([`第 ${no} 条`, item.capsule_id])
      }
    }

    parts.push('', '👉 打开某条：调 qingshi_time_capsule_detail 并传对应的 capsule_id。')
    parts.push('   未解锁的胶囊看不到正文和媒体，这是产品规则，不是权限问题。')

    const block = internalBlock(idRows)
    if (block) {
      parts.push('')
      parts.push(block)
    }
    return { content: [{ type: 'text', text: parts.join('\n') }] }
  }
)

// ─── 40. qingshi_time_capsule_detail ──────────────────────────────
server.tool(
  'qingshi_time_capsule_detail',
  '查看单个时光胶囊详情。自动判断发送/接收视角；未解锁时只返回标题、类型、解锁时间等元信息，正文和媒体为空。',
  {
    capsuleId: z.string().describe('胶囊 ID（从 qingshi_time_capsule_list 获取）'),
    source: z.enum(['auto', 'send', 'receive']).optional().describe('视角：auto=自动判断（默认），send=我发送的，receive=我收到的'),
    markRead: z.boolean().optional().describe('我收到的胶囊已解锁时，是否顺便标记已读（默认 false）'),
  },
  async ({ capsuleId, source = 'auto', markRead = false }) => {
    const loginErr = await requireLogin()
    if (loginErr) return { content: [{ type: 'text', text: loginErr.error }] }
    const id = String(capsuleId || '').trim()
    if (!id) return { content: [{ type: 'text', text: '🔴 缺少 capsuleId' }] }

    let usedSource = source === 'auto' ? 'send' : source
    let result = await request.httpRequest('/time_capsule/detail', { capsule_id: id, source: usedSource })
    if (source === 'auto' && result?.code !== 200) {
      usedSource = 'receive'
      result = await request.httpRequest('/time_capsule/detail', { capsule_id: id, source: usedSource })
    }
    const err = fmtError(result)
    if (err) return { content: [{ type: 'text', text: err }] }

    const data = fmtData(result) || {}
    const profiles = await fetchProfiles([data.sender_uid, ...(data.receiver_uid_list || [])].filter(Boolean))
    const nameOf = (uid) => (profiles.get(String(uid)) || {}).nickname || '某位用户'
    const receiverNames = (data.receiver_uid_list || []).map(nameOf)
    const receiverText = receiverNames.length > 5
      ? `${receiverNames.slice(0, 5).join('、')} 等 ${receiverNames.length} 人`
      : (receiverNames.join('、') || `${Number(data.receiver_count || 0)} 位接收人`)

    const lines = [
      '🕰 时光胶囊详情',
      '',
      `标题：${data.title || '(无标题)'}`,
      `类型：${capsuleTypeText(data.content_type)}`,
      `发送人：${nameOf(data.sender_uid)}`,
      `接收人：${receiverText}`,
      `创建时间：${data.create_time || '-'}`,
      `解锁时间：${data.unlock_at || data.unlock_date || '-'}（${capsuleCountdown(data.unlock_at) || '未知'}）`,
    ]

    if (data.can_view_content) {
      if (data.text_content) {
        lines.push('', '正文：', data.text_content)
      }
      const mediaList = Array.isArray(data.media_list) ? data.media_list : []
      if (mediaList.length) {
        lines.push('', `媒体（${mediaList.length}）：`)
        mediaList.forEach((media, index) => {
          lines.push(`  ${index + 1}. ${media.media_type === 'video' ? '视频' : '图片'}：${media.url}`)
        })
      }
    } else {
      lines.push('', '🔒 尚未解锁：正文和媒体对所有人都不可见（发送人也不能提前回看）。')
    }

    if (usedSource === 'receive') {
      lines.push('', `已读状态：${data.is_read ? '已读' : '未读'}${data.read_at ? `（${data.read_at}）` : ''}`)
      if (markRead && data.can_view_content && !data.is_read) {
        const readResult = await request.httpRequest('/time_capsule/mark_read', { capsule_id: id })
        const readErr = fmtError(readResult)
        lines.push(readErr ? `标记已读失败：${readErr}` : '✅ 已标记为已读。')
      }
    }

    const block = internalBlock([
      ['capsule_id', id],
      ['发送人 uid', data.sender_uid],
      ['接收人 uid', (data.receiver_uid_list || []).join(',')],
      ['视角', usedSource],
    ])
    if (block) {
      lines.push('')
      lines.push(block)
    }
    return { content: [{ type: 'text', text: lines.join('\n') }] }
  }
)

// ─── 41. qingshi_time_capsule_create ──────────────────────────────
server.tool(
  'qingshi_time_capsule_create',
  '创建时光胶囊（写给未来或他人的信，到解锁日期前正文与媒体对所有人都不可见）。创建后不能修改，只能由发送人删除。必须让用户明确确认后再传 confirm=true。',
  {
    title: z.string().describe('标题（产品建议不超过 30 字）'),
    textContent: z.string().optional().describe('正文（产品建议不超过 500 字；正文与媒体至少填一项）'),
    unlockDate: z.string().describe('解锁日期 YYYY-MM-DD，不能早于今天，最远 2099-12-31；选今天会立即解锁'),
    receiverUids: z.array(z.string()).optional().describe('接收人 uid 列表（只接受正式用户）。不传则默认写给未来的自己'),
    mediaPaths: z.array(z.string()).max(9).optional().describe('可选：本机图片/视频路径，最多 9 个，会先上传再创建'),
    confirm: z.boolean().describe('用户明确同意封存后传 true'),
  },
  async ({ title, textContent = '', unlockDate, receiverUids, mediaPaths = [], confirm }) => {
    if (confirm !== true) {
      return {
        content: [{
          type: 'text',
          text: '🔴 创建时光胶囊不可修改、不可撤回（只能之后删除重建）。请先向用户确认标题、正文、接收人和解锁日期，用户明确同意后再传 confirm=true。',
        }],
      }
    }

    const loginErr = await requireLogin()
    if (loginErr) return { content: [{ type: 'text', text: loginErr.error }] }

    const safeTitle = String(title || '').trim()
    const safeText = String(textContent || '').trim()
    const safeDate = String(unlockDate || '').trim()
    if (!safeTitle) return { content: [{ type: 'text', text: '🔴 缺少标题' }] }
    if (!/^\d{4}-\d{2}-\d{2}$/.test(safeDate)) {
      return { content: [{ type: 'text', text: '🔴 解锁日期格式应为 YYYY-MM-DD' }] }
    }
    const today = todayDateText()
    if (safeDate < today) return { content: [{ type: 'text', text: `🔴 解锁日期不能早于今天（${today}）` }] }
    if (safeDate > '2099-12-31') return { content: [{ type: 'text', text: '🔴 解锁日期最远 2099-12-31' }] }
    if (!safeText && !mediaPaths.length) {
      return { content: [{ type: 'text', text: '🔴 正文和媒体至少填一项' }] }
    }

    const currentUid = await request.getCurrentUid()
    const rawReceivers = Array.isArray(receiverUids) && receiverUids.length ? receiverUids : [currentUid]
    const receivers = Array.from(new Set(rawReceivers.map((uid) => String(uid || '').trim()).filter(Boolean)))
    const badReceivers = receivers.filter((uid) => !/^1\d+$/.test(uid))
    if (badReceivers.length) {
      return { content: [{ type: 'text', text: `🔴 接收人必须是正式用户 uid：${badReceivers.join('、')}` }] }
    }
    if (!receivers.length) return { content: [{ type: 'text', text: '🔴 至少需要一位接收人' }] }

    // 先上传媒体；任一失败就清理已上传文件并中止，避免产生孤儿文件占配额
    const mediaList = []
    const failures = []
    if (mediaPaths.length) {
      const upload = createUploader({ logger })
      for (const filePath of mediaPaths) {
        try {
          const uploaded = await upload(request.httpRequest, filePath, {
            uid: currentUid,
            bizType: 'time_capsule',
            targetType: '',
          })
          if (!uploaded.upload_file_id || !uploaded.url) throw new Error('上传结果缺少 upload_file_id / url')
          const contentType = String(uploaded.content_type || '').toLowerCase()
          mediaList.push({
            upload_file_id: uploaded.upload_file_id,
            url: uploaded.url,
            media_type: contentType.startsWith('video/') ? 'video' : 'image',
            content_type: contentType,
            file_size: Number(uploaded.file_size || 0),
          })
        } catch (error) {
          failures.push(`${filePath}：${error.message || '上传失败'}`)
        }
      }
      if (failures.length) {
        for (const item of mediaList) {
          await request.httpRequest('/delete_oss_file', {
            upload_file_id: item.upload_file_id,
            url: item.url,
          }).catch(() => {})
        }
        return { content: [{ type: 'text', text: `🔴 媒体上传失败，已中止创建：\n${failures.join('\n')}` }] }
      }
    }

    const result = await request.httpRequest('/time_capsule/create', {
      title: safeTitle,
      text_content: safeText,
      receiver_uid_list: receivers,
      unlock_date: safeDate,
      media_list: mediaList,
    })
    const err = fmtError(result)
    if (err) return { content: [{ type: 'text', text: `🔴 创建失败：${err}` }] }

    const data = fmtData(result) || {}
    const capsuleId = String(data.capsule_id || data.capsule_data?.capsule_id || '').trim()
    const profiles = await fetchProfiles(receivers)
    const receiverNames = receivers.map((uid) => (profiles.get(String(uid)) || {}).nickname || uid)
    const lines = [
      '✅ 时光胶囊已封存',
      '',
      `标题：${safeTitle}`,
      `类型：${capsuleTypeText(data.capsule_data?.content_type)}`,
      `接收人：${receiverNames.join('、')}`,
      `解锁时间：${safeDate} 00:00:00（${capsuleCountdown(`${safeDate} 00:00:00`) || '未知'}）`,
      `媒体：${mediaList.length} 个`,
    ]
    if (safeDate === today) lines.push('', '⚠️ 解锁日期选的是今天，按零点判定，胶囊现在已经可读。')
    lines.push('', '⚠️ 创建后不能修改，只能由你删除重建；接收人不会收到站内提醒，需要自己到「我收到的」查看。')

    const block = internalBlock([
      ['capsule_id', capsuleId],
      ['发送人 uid', currentUid],
      ['接收人 uid', receivers.join(',')],
    ])
    if (block) {
      lines.push('')
      lines.push(block)
    }
    return { content: [{ type: 'text', text: lines.join('\n') }] }
  }
)

// ─── 42. qingshi_time_capsule_mark_read ───────────────────────────
server.tool(
  'qingshi_time_capsule_mark_read',
  '把「我收到的」某条已解锁时光胶囊标记为已读。未解锁时会被后端拒绝。',
  {
    capsuleId: z.string().describe('胶囊 ID'),
    confirm: z.boolean().optional().describe('用户明确同意后传 true；不传=只预览不写入'),
  },
  async ({ capsuleId, confirm }) => {
    if (confirm !== true) {
      return { content: [{ type: 'text', text: `📝 即将把胶囊 ${capsuleId} 标记为已读（会改变对方看到的已读状态）。\n\n确认无误请再次调用并传 confirm=true。` }] }
    }
    const loginErr = await requireLogin()
    if (loginErr) return { content: [{ type: 'text', text: loginErr.error }] }
    const id = String(capsuleId || '').trim()
    if (!id) return { content: [{ type: 'text', text: '🔴 缺少 capsuleId' }] }

    const result = await request.httpRequest('/time_capsule/mark_read', { capsule_id: id })
    const err = fmtError(result)
    if (err) return { content: [{ type: 'text', text: err }] }
    const data = fmtData(result) || {}
    return {
      content: [{
        type: 'text',
        text: `✅ 已标记为已读${data.read_at ? `（${data.read_at}）` : ''}。`,
      }],
    }
  }
)

// ─── 43. qingshi_time_capsule_delete ──────────────────────────────
server.tool(
  'qingshi_time_capsule_delete',
  '删除我发送的时光胶囊（仅发送人可操作）。硬删除，接收关系和已上传媒体会一并清理，不可恢复。必须让用户明确确认后再传 confirm=true。',
  {
    capsuleId: z.string().describe('胶囊 ID'),
    confirm: z.boolean().describe('用户明确同意删除后传 true'),
  },
  async ({ capsuleId, confirm }) => {
    const id = String(capsuleId || '').trim()
    if (!id) return { content: [{ type: 'text', text: '🔴 缺少 capsuleId' }] }
    if (confirm !== true) {
      return {
        content: [{
          type: 'text',
          text: '🔴 删除后无法恢复，接收人列表里也会同步消失。请先向用户确认，用户同意后再传 confirm=true。',
        }],
      }
    }

    const loginErr = await requireLogin()
    if (loginErr) return { content: [{ type: 'text', text: loginErr.error }] }

    const result = await request.httpRequest('/time_capsule/delete', { capsule_id: id })
    const err = fmtError(result)
    if (err) return { content: [{ type: 'text', text: err }] }
    const data = fmtData(result) || {}
    const released = Math.max(0, Number(data.released_bytes || 0))
    return {
      content: [{
        type: 'text',
        text: [
          '✅ 时光胶囊已删除',
          `  清理媒体：${Number(data.deleted_media_count || 0)} 个`,
          released ? `  释放空间：${(released / 1024 / 1024).toFixed(1)} MB` : '',
        ].filter(Boolean).join('\n'),
      }],
    }
  }
)

// ══════════════════════════════════════════════════════════════════
// Phase 7：消息与审批（4）
// 后端：modules/message/router.py + action_router.py
//   /message/get_message_list | get_message_detail | get_unread_message_count | read_message
//   /message/message_action { message_id, action: approved|refuse, comment }
// 关键规则：
//   · 只有 7 种审批类消息能操作，系统通知永远没有审批按钮
//   · 当前用户必须是某个「待处理」审批组的成员；组内任一人处理即关闭该组
//   · 多组是「与」：全部通过才执行业务；任一拒绝立即终止
//   · 审批会真实改变族谱/组织/生涯关系，没有撤回，必须逐条确认
// ══════════════════════════════════════════════════════════════════

const MESSAGE_TYPE_TITLES = {
  event_participant_invite: '事件参与邀请',
  add_family_member: '添加家庭成员',
  del_family_member: '删除家庭成员',
  add_org_member_invite: '加入组织邀请',
  add_org_member_apply: '加入组织申请',
  add_org_member: '添加组织关系',
  del_org_member: '删除组织关系',
  system_content_audit_reject: '内容审核通知',
  system_storage_quota_recharge_success: '存储配额充值成功',
  system_storage_sync: '存储空间校验',
  homepage_recharge_success: '主页空间充值成功',
  homepage_audit_pass: '主页审核通过',
  homepage_audit_reject: '主页审核不通过',
  homepage_audit_failed: '主页审核异常',
  homepage_release_pass: '主页新版本已上线',
  homepage_release_reject: '主页新版本未通过',
  homepage_release_failed: '主页新版本处理失败',
  system_invite_quota_reward: '邀请配额到账',
  qrcode_family_member_added_notify: '扫码添加家庭成员',
}

const MESSAGE_APPROVAL_TYPES = new Set([
  'event_participant_invite',
  'add_family_member',
  'del_family_member',
  'add_org_member_invite',
  'add_org_member_apply',
  'add_org_member',
  'del_org_member',
])

function messageTypeTitle(type) {
  return MESSAGE_TYPE_TITLES[String(type || '').trim()] || '消息通知'
}

function isSystemMessageType(type) {
  const value = String(type || '').trim()
  return value.startsWith('system_') || value.startsWith('homepage_') || value.startsWith('qrcode_')
}

function isMessageExecuted(value) {
  return value === true || value === 1 || String(value).toLowerCase() === 'true'
}

function messageStatusLabel(messageData) {
  if (isSystemMessageType(messageData.message_type)) return '系统通知'
  const status = String(messageData.message_status || 'approval')
  const map = {
    approval: '审批中',
    approved: '已审批',
    refuse: '已拒绝',
    rejected: '已拒绝',
    error: '异常',
    success: '已完成',
    done: '已完成',
  }
  return map[status] || '审批中'
}

function pendingApprovalGroup(messageData, uid) {
  const groups = Array.isArray(messageData.approval_groups) ? messageData.approval_groups : []
  return groups.find((group) => {
    const approvers = (group.approver_uids || []).map((item) => String(item || '').trim())
    if (!approvers.includes(String(uid))) return false
    if (!['pending', 'approval'].includes(String(group.approver_status || 'pending'))) return false
    const decisions = Array.isArray(group.approver_decisions) ? group.approver_decisions : []
    return !decisions.some((item) => String(item.uid || '') === String(uid))
  })
}

function canApproveMessage(messageData, uid) {
  if (!MESSAGE_APPROVAL_TYPES.has(String(messageData.message_type || ''))) return false
  if (isMessageExecuted(messageData.executed_status)) return false
  return !!pendingApprovalGroup(messageData, uid)
}

// ─── 44. qingshi_message_list ─────────────────────────────────────
server.tool(
  'qingshi_message_list',
  '查询消息列表：全部 / 接收 / 发送 / 系统通知，可按未读筛选。审批类消息会标出「待我审批」，方便判断哪些需要处理。',
  {
    tab: z.enum(['all', 'received', 'sent', 'system']).optional().describe('all=全部（默认），received=接收，sent=发送，system=系统通知'),
    unreadOnly: z.boolean().optional().describe('只看未读（默认 false）'),
    page: z.number().int().min(1).optional().describe('页码，默认 1'),
    pageSize: z.number().int().min(1).max(50).optional().describe('每页条数，默认 20，最多 50'),
  },
  async ({ tab = 'all', unreadOnly = false, page = 1, pageSize = 20 }) => {
    const loginErr = await requireLogin()
    if (loginErr) return { content: [{ type: 'text', text: loginErr.error }] }
    const currentUid = await request.getCurrentUid()

    const result = await request.httpRequest('/message/get_message_list', {
      tab,
      page,
      page_size: pageSize,
    })
    const err = fmtError(result)
    if (err) return { content: [{ type: 'text', text: `🔴 查询消息失败：${err}` }] }

    const data = fmtData(result) || {}
    let list = Array.isArray(data.list) ? data.list : []
    if (unreadOnly) {
      list = list.filter((item) => {
        const recv = (item.recv_uids || []).map(String)
        const read = (item.read_uids || []).map(String)
        return recv.includes(String(currentUid)) && !read.includes(String(currentUid))
      })
    }

    const senderUids = list.map((item) => item.sender_uid).filter((uid) => uid && uid !== 'system')
    const profiles = await fetchProfiles(senderUids)
    const senderName = (uid) => (String(uid) === 'system'
      ? '管理员'
      : ((profiles.get(String(uid)) || {}).nickname || '某位用户'))

    const tabText = tab === 'received' ? '接收' : tab === 'sent' ? '发送' : tab === 'system' ? '系统' : ''
    const parts = [
      '📨 消息' + (tabText ? '（' + tabText + '）' : '') + (unreadOnly ? ' · 只看未读' : '') + (data.has_more ? ' · 还有更多' : ''),
      '',
    ]
    if (!list.length) parts.push('  （没有符合条件的消息）')

    const idRows = []
    list.forEach((item, index) => {
      const recv = (item.recv_uids || []).map(String)
      const read = (item.read_uids || []).map(String)
      const unread = recv.includes(String(currentUid)) && !read.includes(String(currentUid))
      const status = messageStatusLabel(item)
      const task = canApproveMessage(item, currentUid) ? ' · ⏳待我审批' : ''
      const time = String(item.carete_at || '').slice(0, 16)
      parts.push(`  ${index + 1}. ${unread ? '[未读] ' : ''}${messageTypeTitle(item.message_type)} · ${status} · ${senderName(item.sender_uid)}${time ? ` · ${time}` : ''}${task}`)
      idRows.push([`第 ${index + 1} 条`, item.message_id])
    })

    parts.push('', '👉 查看详情：调 qingshi_message_detail；需要审批时，确认内容后用 qingshi_message_approve。')
    const block = internalBlock(idRows)
    if (block) {
      parts.push('')
      parts.push(block)
    }
    return { content: [{ type: 'text', text: parts.join('\n') }] }
  }
)

// ─── 45. qingshi_message_unread_count ─────────────────────────────
server.tool(
  'qingshi_message_unread_count',
  '查询当前用户未读消息总数（对应小程序 AI 页签角标），并列出最近几条未读消息。',
  {},
  async () => {
    const loginErr = await requireLogin()
    if (loginErr) return { content: [{ type: 'text', text: loginErr.error }] }

    const result = await request.httpRequest('/message/get_unread_message_count', {})
    const err = fmtError(result)
    if (err) return { content: [{ type: 'text', text: `🔴 查询未读数失败：${err}` }] }
    const data = fmtData(result) || {}
    const count = Number(data.unread_count || 0)
    const list = Array.isArray(data.unread_message_list) ? data.unread_message_list.slice(0, 5) : []

    const parts = [`📬 未读消息：${count} 条`]
    if (count === 0) {
      parts.push('  （全部已读）')
    } else if (list.length) {
      parts.push('', '最近的未读：')
      list.forEach((item, index) => {
        parts.push(`  ${index + 1}. ${messageTypeTitle(item.message_type)} · ${String(item.carete_at || '').slice(0, 16)}`)
      })
      if (count > list.length) parts.push(`  …另有 ${count - list.length} 条`)
      parts.push('', '👉 调 qingshi_message_list（unreadOnly=true）查看完整列表。')
    }
    return { content: [{ type: 'text', text: parts.join('\n') }] }
  }
)

// ─── 46. qingshi_message_detail ───────────────────────────────────
server.tool(
  'qingshi_message_detail',
  '查看单条消息详情：类型、发送人、业务内容（人话翻译）、审批组状态，以及当前用户是否可以审批。默认只读，不会改已读状态；用户明确要求「标记已读」时才传 markRead=true。',
  {
    messageId: z.string().describe('消息 ID（从 qingshi_message_list 获取）'),
    markRead: z.boolean().optional().describe('是否同时标记已读，默认 false（不改已读状态）'),
  },
  async ({ messageId, markRead = false }) => {
    const loginErr = await requireLogin()
    if (loginErr) return { content: [{ type: 'text', text: loginErr.error }] }
    const currentUid = await request.getCurrentUid()
    const id = String(messageId || '').trim()
    if (!id) return { content: [{ type: 'text', text: '🔴 缺少 messageId' }] }

    const result = await request.httpRequest('/message/get_message_detail', { message_id: id })
    const err = fmtError(result)
    if (err) return { content: [{ type: 'text', text: err }] }
    const data = (fmtData(result) || {}).message_data || {}
    if (!data.message_id) return { content: [{ type: 'text', text: '🔴 消息不存在' }] }

    const payload = data.payload && typeof data.payload === 'object' ? data.payload : {}
    const relatedUids = new Set([
      data.sender_uid,
      payload.from_uid,
      payload.target_uid,
      payload.add_user_uid,
      payload.delete_uid,
      payload.anchor_uid,
      payload.operator_uid,
    ].filter(Boolean).map(String))
    ;(data.approval_groups || []).forEach((group) => {
      ;(group.approver_uids || []).forEach((uid) => relatedUids.add(String(uid)))
    })
    const profiles = await fetchProfiles([...relatedUids].filter((uid) => uid !== 'system'))
    const nameOf = (uid) => {
      if (!uid) return '未记录'
      if (String(uid) === 'system') return '管理员'
      return (profiles.get(String(uid)) || {}).nickname || String(uid)
    }

    const lines = [
      `📨 ${messageTypeTitle(data.message_type)}`,
      '',
      `发送人：${nameOf(data.sender_uid)}`,
      `时间：${String(data.carete_at || '').slice(0, 19) || '-'}`,
      `状态：${messageStatusLabel(data)}${isMessageExecuted(data.executed_status) ? '（已执行）' : ''}`,
    ]

    const type = String(data.message_type || '')
    if (type === 'event_participant_invite') {
      lines.push('', '业务内容：')
      lines.push(`  事件：${data.event_data?.title || payload.event_id || '-'}`)
      if (data.event_data?.start_date) lines.push(`  日期：${data.event_data.start_date}${data.event_data.end_date ? ` ~ ${data.event_data.end_date}` : ''}`)
      lines.push(`  被邀请人：${nameOf(payload.target_uid)}`)
      lines.push(`  发起人：${nameOf(payload.from_uid)}`)
    } else if (type === 'add_family_member' || type === 'del_family_member') {
      const targetUid = payload.add_user_uid || payload.delete_uid || payload.target_uid
      const targetName = payload.tmp_user_data?.nickname || payload.tmp_user_data?.username || nameOf(targetUid)
      lines.push('', '业务内容：')
      lines.push(`  家庭：${payload.family_id || '-'}`)
      lines.push(`  对象：${targetName}`)
      if (payload.relationship) lines.push(`  关系：${payload.relationship}`)
      if (payload.will_create_new_child_family) lines.push('  ⚠️ 同意后会新建一个子家庭')
    } else if (type === 'add_org_member_invite' || type === 'add_org_member_apply') {
      lines.push('', '业务内容：')
      lines.push(`  组织：${payload.org_name || payload.org_id || '-'}`)
      lines.push(`  对象：${nameOf(payload.target_uid)}`)
      if (payload.target_role_title) lines.push(`  角色：${payload.target_role_title}`)
      lines.push(`  来源：${payload.join_source === 'invite' ? '组织邀请' : '成员申请'}`)
    } else if (type === 'add_org_member' || type === 'del_org_member') {
      lines.push('', '业务内容：')
      lines.push(`  组织：${payload.org_name || payload.org_id || '-'}`)
      lines.push(`  锚点成员：${nameOf(payload.anchor_uid)}`)
      if (payload.direction) lines.push(`  方向：${payload.direction}`)
      lines.push(`  对象：${payload.tmp_user_data?.nickname || nameOf(payload.add_user_uid || payload.delete_uid)}`)
    } else {
      const systemBits = []
      if (payload.biz_type) systemBits.push(`审核场景：${payload.biz_type}`)
      if (payload.package_name) systemBits.push(`套餐：${payload.package_name}`)
      if (payload.quota_display) systemBits.push(`配额：${payload.quota_display}`)
      if (payload.version) systemBits.push(`版本：v${payload.version}`)
      if (payload.new_user_uid) systemBits.push(`新成员：${nameOf(payload.new_user_uid)}`)
      if (systemBits.length) {
        lines.push('', '内容：')
        systemBits.forEach((text) => lines.push(`  ${text}`))
      }
    }

    const groups = Array.isArray(data.approval_groups) ? data.approval_groups : []
    if (groups.length) {
      lines.push('', '审批进度：')
      groups.forEach((group, index) => {
        const statusMap = { pending: '待处理', approved: '已通过', refuse: '已拒绝', rejected: '已拒绝', approval: '审批中' }
        const approvers = (group.approver_uids || []).map(nameOf).join('、') || '（无审批人）'
        const decisions = (group.approver_decisions || []).map((item) => {
          const actionText = String(item.action) === 'approved' ? '同意' : '拒绝'
          return `${nameOf(item.uid)} ${actionText}${item.comment ? `（${item.comment}）` : ''}`
        })
        lines.push(`  组${index + 1}「${group.group_name || '审批'}」：${statusMap[String(group.approver_status || 'pending')] || '待处理'} · 审批人：${approvers}`)
        if (decisions.length) lines.push(`    已处理：${decisions.join('；')}`)
      })
    }

    if (isSystemMessageType(type)) {
      lines.push('', 'ℹ️ 系统通知，没有审批动作。')
    } else if (canApproveMessage(data, currentUid)) {
      lines.push('', '✅ 你是当前待处理的审批人。确认内容后，可以调 qingshi_message_approve 同意或拒绝。')
    } else if (isMessageExecuted(data.executed_status)) {
      lines.push('', 'ℹ️ 该消息已处理完成，不能再审批。')
    } else {
      lines.push('', 'ℹ️ 你当前不是待处理的审批人，只能查看。')
    }

    if (markRead) {
      const recv = (data.recv_uids || []).map(String)
      const read = (data.read_uids || []).map(String)
      if (recv.includes(String(currentUid)) && !read.includes(String(currentUid))) {
        await request.httpRequest('/message/read_message', { message_id: id }).catch(() => {})
      }
    }

    const block = internalBlock([
      ['message_id', id],
      ['message_type', type],
      ['biz_key', data.biz_key],
      ['发送人 uid', data.sender_uid],
    ])
    if (block) {
      lines.push('')
      lines.push(block)
    }
    return { content: [{ type: 'text', text: lines.join('\n') }] }
  }
)

// ─── 47. qingshi_message_approve ──────────────────────────────────
server.tool(
  'qingshi_message_approve',
  '同意或拒绝一条审批消息。会真实改变族谱/组织/生涯关系，且不可撤回。必须先把内容讲清楚、用户明确同意后再传 confirm=true；系统通知不能审批。',
  {
    messageId: z.string().describe('消息 ID'),
    action: z.enum(['approved', 'refuse']).describe('approved=同意，refuse=拒绝'),
    comment: z.string().max(100).optional().describe('审批备注，最多 100 字'),
    confirm: z.boolean().describe('用户明确同意后传 true'),
  },
  async ({ messageId, action, comment = '', confirm }) => {
    if (confirm !== true) {
      return {
        content: [{
          type: 'text',
          text: '🔴 审批会真实改变族谱/组织/生涯关系，且不能撤回。请先把「谁发起的、涉及谁、同意/拒绝后会怎样」讲清楚，用户明确同意后再传 confirm=true。',
        }],
      }
    }
    const loginErr = await requireLogin()
    if (loginErr) return { content: [{ type: 'text', text: loginErr.error }] }
    const currentUid = await request.getCurrentUid()
    const id = String(messageId || '').trim()
    if (!id) return { content: [{ type: 'text', text: '🔴 缺少 messageId' }] }
    const safeComment = String(comment || '').trim()
    if (safeComment.length > 100) return { content: [{ type: 'text', text: '🔴 审批备注最多 100 字' }] }

    const detailResult = await request.httpRequest('/message/get_message_detail', { message_id: id })
    const detailErr = fmtError(detailResult)
    if (detailErr) return { content: [{ type: 'text', text: detailErr }] }
    const data = (fmtData(detailResult) || {}).message_data || {}
    if (!data.message_id) return { content: [{ type: 'text', text: '🔴 消息不存在' }] }
    if (isSystemMessageType(data.message_type) || !MESSAGE_APPROVAL_TYPES.has(String(data.message_type || ''))) {
      return { content: [{ type: 'text', text: '🔴 这条消息是系统通知，没有审批动作。' }] }
    }
    if (isMessageExecuted(data.executed_status)) {
      return { content: [{ type: 'text', text: '🔴 该消息已处理完成，不能再审批。' }] }
    }
    if (!canApproveMessage(data, currentUid)) {
      return { content: [{ type: 'text', text: '🔴 你当前不是这条消息待处理的审批人，不能审批。' }] }
    }

    const result = await request.httpRequest('/message/message_action', {
      message_id: id,
      action,
      comment: safeComment,
    })
    const err = fmtError(result)
    if (err) return { content: [{ type: 'text', text: `🔴 审批失败：${err}` }] }
    const resultData = fmtData(result) || {}
    const messageData = resultData.message_data || {}
    const executed = isMessageExecuted(resultData.executed_status)
    const executeSuccess = resultData.execute_success

    const lines = []
    if (action === 'refuse') {
      lines.push('✅ 已拒绝该申请，业务不会执行。')
    } else if (!executed) {
      lines.push('✅ 你已同意。还有其他审批组未处理，业务要等全部通过后才会执行。')
    } else if (executeSuccess === false) {
      lines.push('⚠️ 审批已记录，但业务执行失败：')
      lines.push(`  ${String(resultData.execute_message || '未知原因').trim()}`)
    } else {
      lines.push('✅ 已同意，业务已执行完成。')
    }
    lines.push(`当前状态：${messageStatusLabel(messageData)}`)

    const pendingGroups = (messageData.approval_groups || []).filter((group) => {
      return ['pending', 'approval'].includes(String(group.approver_status || 'pending'))
    })
    if (pendingGroups.length) {
      lines.push(`仍待处理：${pendingGroups.map((group) => group.group_name || '审批组').join('、')}`)
    }

    const block = internalBlock([
      ['message_id', id],
      ['message_type', data.message_type],
      ['执行状态', executed ? '已执行' : '未执行'],
    ])
    if (block) {
      lines.push('')
      lines.push(block)
    }
    return { content: [{ type: 'text', text: lines.join('\n') }] }
  }
)

// ══════════════════════════════════════════════════════════════════
// Phase 8：好友与找人（2）
// 后端：modules/follow/*、modules/profile（/get_userinfo）、career/share_router（/get_user_default_share）
//   /follow/list | /follow/add | /get_userinfo | /get_user_default_share
// 关键规则：
//   · 「好友」= 单向关注（产品文案叫收藏），不通知对方；只用于选人便捷
//   · 好友是否可看生涯，取决于对方是否设置了「默认分享」；未设置则只能看基础资料
//   · 默认分享只影响无族谱/组织入口时的生涯访问，不改变原有权限
//   · 找人时应同时查 qingshi_manageable_list（家人/虚拟用户）和 qingshi_friend_list（好友）
// ══════════════════════════════════════════════════════════════════

// ─── 48. qingshi_friend_list ──────────────────────────────────────
server.tool(
  'qingshi_friend_list',
  '列出我的好友（关注/收藏）列表，支持按分组和关键词（昵称/备注/UID）筛选。当用户在聊天中提到某个好友的名字或备注、但没给 uid 时，先用本工具把称呼解析成 uid，再判断是否需要拉取资料或生涯；只是闲聊提到人，不要拉数据。找人时请与 qingshi_manageable_list 一起用。',
  {
    keyword: z.string().optional().describe('按昵称、备注或 UID 过滤'),
    groupId: z.string().optional().describe('按好友分组 ID 过滤；不传=全部'),
    checkCareer: z.boolean().optional().describe('是否逐个检查好友是否开放默认生涯（好友多时较慢，默认 false）'),
  },
  async ({ keyword, groupId, checkCareer = false }) => {
    const loginErr = await requireLogin()
    if (loginErr) return { content: [{ type: 'text', text: loginErr.error }] }

    const body = {}
    if (groupId && groupId !== 'all') body.group_id = groupId
    const result = await request.httpRequest('/follow/list', body)
    const err = fmtError(result)
    if (err) return { content: [{ type: 'text', text: `🔴 查询好友失败：${err}` }] }

    const data = fmtData(result) || {}
    const groups = Array.isArray(data.groups) ? data.groups : []
    const groupNameOf = (id) => {
      const matched = groups.find((group) => String(group.group_id) === String(id))
      return matched ? (matched.name || '默认分组') : '默认分组'
    }
    let items = Array.isArray(data.items) ? data.items : []
    const uids = items.map((item) => String(item.target_uid || '')).filter(Boolean)
    const profiles = await fetchProfiles(uids)
    const nameOf = (uid) => (profiles.get(String(uid)) || {}).nickname || `用户${String(uid).slice(-6)}`

    if (keyword) {
      const kw = keyword.trim().toLowerCase()
      items = items.filter((item) => {
        const uid = String(item.target_uid || '')
        return nameOf(uid).toLowerCase().includes(kw)
          || String(item.remark || '').toLowerCase().includes(kw)
          || uid.includes(kw)
      })
    }

    // 可选：批量检查默认生涯（最多 30 个，避免请求过多）
    let careerMap = new Map()
    if (checkCareer && items.length) {
      const targets = items.slice(0, 30)
      const results = await Promise.all(targets.map(async (item) => {
        const share = await request.httpRequest('/get_user_default_share', { target_uid: item.target_uid }).catch(() => null)
        return [String(item.target_uid), {
          hasDefault: Boolean(share?.code === 200 && share?.data?.has_default),
          title: share?.data?.title || '',
        }]
      }))
      careerMap = new Map(results)
    }

    const parts = [
      `👥 我的好友（${items.length} 人${groupId ? ` · 分组：${groupNameOf(groupId)}` : ''}${keyword ? ` · 关键词"${keyword}"` : ''}）`,
    ]
    if (groups.length) {
      parts.push(`分组：${groups.map((group) => `${group.name || '默认分组'}(${group.group_id === 'default' ? '默认' : group.group_id})`).join('、')}`)
    }
    parts.push('')
    if (!items.length) {
      parts.push('  （还没有好友，或没有符合筛选条件的人）')
    } else {
      items.forEach((item, index) => {
        const uid = String(item.target_uid || '')
        const remark = String(item.remark || '').trim()
        const bits = [nameOf(uid)]
        if (remark) bits.push(`备注「${remark}」`)
        bits.push(`分组：${groupNameOf(item.group_id)}`)
        if (careerMap.has(uid)) {
          const careerInfo = careerMap.get(uid) || {}
          bits.push(careerInfo.hasDefault
            ? `可看默认生涯${careerInfo.title ? `（${careerInfo.title}）` : ''}`
            : '未开放默认生涯')
        }
        parts.push(`  ${index + 1}. ${bits.join(' · ')}`)
      })
    }
    if (checkCareer && items.length > 30) parts.push('', `⚠️ 好友超过 30 人，只检查了前 30 位是否开放默认生涯。`)
    parts.push('', '👉 看好友生涯：qingshi_career_list（targetUid 传对方 uid）。对方未开放默认生涯时会看不到事件，这是权限规则。')

    const block = internalBlock(items.map((item, index) => {
      const uid = String(item.target_uid || '')
      return [`第 ${index + 1} 位${String(item.remark || '').trim() ? `（${item.remark}）` : ''}`, uid]
    }))
    if (block) {
      parts.push('')
      parts.push(block)
    }
    return { content: [{ type: 'text', text: parts.join('\n') }] }
  }
)

// ─── 49. qingshi_search_user ──────────────────────────────────────
server.tool(
  'qingshi_search_user',
  '按 18 位 UID 或 11 位手机号精确找人。仅在好友/家人列表都解析不到、或用户直接给出手机号/UID 时使用；返回是否好友、能否管理、是否开放默认生涯。',
  {
    keyword: z.string().describe('18 位 UID 或 11 位手机号'),
  },
  async ({ keyword }) => {
    const loginErr = await requireLogin()
    if (loginErr) return { content: [{ type: 'text', text: loginErr.error }] }
    const currentUid = await request.getCurrentUid()
    const value = String(keyword || '').trim()
    if (!/^1\d{10}$/.test(value) && !/^1\d{17}$/.test(value)) {
      return { content: [{ type: 'text', text: '🔴 请输入 11 位手机号或 18 位 UID' }] }
    }

    const selectType = value.length === 11 ? 'phone' : 'uid'
    const result = await request.httpRequest('/get_userinfo', {
      select_type: selectType,
      select_value: value,
    })
    if (!result || result.code !== 200) {
      return { content: [{ type: 'text', text: `🔴 没有找到这个用户${result?.message ? `：${result.message}` : ''}` }] }
    }
    const info = result.userinfo || (fmtData(result) || {}).userinfo || fmtData(result) || {}
    const uid = String(info.uid || value).trim()
    if (!uid) return { content: [{ type: 'text', text: '🔴 没有找到这个用户' }] }
    if (uid === String(currentUid)) {
      return { content: [{ type: 'text', text: '这是你自己。查看自己的生涯直接用 qingshi_career_list 即可。' }] }
    }

    const [followRes, shareRes] = await Promise.all([
      request.httpRequest('/follow/list', {}).catch(() => null),
      request.httpRequest('/get_user_default_share', { target_uid: uid }).catch(() => null),
    ])
    const followData = fmtData(followRes) || {}
    const followItem = (Array.isArray(followData.items) ? followData.items : [])
      .find((item) => String(item.target_uid || '') === uid)
    const groups = Array.isArray(followData.groups) ? followData.groups : []
    const groupName = followItem
      ? (groups.find((group) => String(group.group_id) === String(followItem.group_id))?.name || '默认分组')
      : ''
    const hasDefault = Boolean(shareRes?.code === 200 && shareRes?.data?.has_default)
    const shareTitle = shareRes?.data?.title || ''
    const canManage = Boolean(info.manage)

    const nickname = String(info.nickname || info.username || `用户${uid.slice(-6)}`).trim()
    const lines = [
      `🔎 ${nickname}`,
      '',
      `好友：${followItem ? `是（${groupName}${followItem.remark ? ` · 备注「${followItem.remark}」` : ''}）` : '否'}`,
      `可管理：${canManage ? '是（本人/代管范围内）' : '否'}`,
      `默认生涯：${hasDefault ? `已开放${shareTitle ? `（${shareTitle}）` : ''}` : '未开放'}`,
    ]
    if (info.gender === 1 || info.gender === 2) lines.push(`性别：${info.gender === 1 ? '男' : '女'}`)
    if (info.birthday) lines.push(`生日：${info.birthday}`)

    lines.push('', '下一步：')
    if (canManage) lines.push('  · 可直接 qingshi_career_list（targetUid）查看完整生涯，也可用 qingshi_profile 查看资料。')
    else if (hasDefault) lines.push('  · 可 qingshi_career_list（targetUid）查看对方默认分享内的生涯事件。')
    else lines.push('  · 对方未开放默认生涯，只能看基础资料；需要本人或族谱/组织入口才能看更多。')
    if (!followItem) lines.push('  · 如果经常要找 TA，可以在小程序「发现 → 用户管理 → 好友管理」里收藏为好友。')

    const block = internalBlock([
      ['uid', uid],
      ['是否好友', followItem ? '是' : '否'],
      ['可管理', canManage ? '是' : '否'],
      ['默认分享', hasDefault ? `是${shareTitle ? `（${shareTitle}）` : ''}` : '否'],
    ])
    if (block) {
      lines.push('')
      lines.push(block)
    }
    return { content: [{ type: 'text', text: lines.join('\n') }] }
  }
)

// ══════════════════════════════════════════════════════════════════
// Phase 9：共同经历邀请（1）
// 后端：modules/career/router.py → POST /add_event_share
//   Body: { event_id, target_uids: [uid...] }
// 规则（来自 docs/career/邀请共同经历人.md）：
//   · 只能邀请自己 / 可管理事件；事件归属者本人、已在 share_uids / invite_uids 的人会被过滤
//   · 被邀请人必须有生日且生卒年覆盖事件时间区间
//   · 审批人不是被邀请人本人，而是 get_user_manager_uids(目标)（本人或监护人）
//   · 同意后：invite_uids 移除、share_uids 追加、事件进入对方生涯时间轴
//   · 没有撤回接口；拒绝后 invite_uids 保留，可重新邀请
//   · 体验用户不能发起邀请（后端拦截）
// ══════════════════════════════════════════════════════════════════

// ─── 50. qingshi_event_invite ─────────────────────────────────────
server.tool(
  'qingshi_event_invite',
  `邀请共同经历人：把某条生涯事件分享给好友、家人或虚拟用户，对方（或其管理者）审批同意后，这条事件会出现在对方的生涯时间轴里。

🔴 邀请发出后不能撤回，必须先让用户明确确认再传 confirm=true。

支持两类被邀请人（不要只看 uid 首位数字判断能不能邀请）：
  · 正式注册用户：通常是好友 / 家人。
  · 虚拟用户：族谱或组织里的未注册占位（例如「华夏通史」里的历史人物档案）。
    虚拟用户必须是你（当前登录人）**能代管**的，不在可管理列表里会被拒绝。
    它的审批人是能管理它的人（通常就是你本人），所以审批消息会出现在**你自己的**消息列表里。
    需要代为同意时：先用 qingshi_message_list / qingshi_message_detail 给用户看清是哪条，
    用户明确同意后再 qingshi_message_approve(confirm=true)，不要自动批。

会自动跳过、不会重复发起：事件归属人本人、已经是共同经历人（share_uids）、已有待确认邀请（invite_uids）。
后端还会过滤掉「没有生日 / 生卒年不覆盖事件时间区间」的人，被过滤的人不会进入待确认名单。`,
  {
    eventId: z.string().describe('事件 ID（qingshi_event_add 或 qingshi_career_list 返回）'),
    targetUids: z.array(z.string()).min(1).max(20).describe('被邀请人 uid 列表，正式用户和虚拟用户都可以；用户只给名字/备注时，先用 qingshi_manageable_list / qingshi_friend_list / qingshi_kinship 解析成 uid'),
    confirm: z.boolean().describe('用户明确同意发出邀请后传 true'),
  },
  async ({ eventId, targetUids, confirm }) => {
    if (confirm !== true) {
      return {
        content: [{
          type: 'text',
          text: '🔴 邀请发出后不能撤回，且会向对方（或其管理者）发送审批消息。请先确认事件、被邀请人和影响，用户明确同意后再传 confirm=true。',
        }],
      }
    }
    const loginErr = await requireLogin()
    if (loginErr) return { content: [{ type: 'text', text: loginErr.error }] }

    const id = String(eventId || '').trim()
    if (!id) return { content: [{ type: 'text', text: '🔴 缺少 eventId' }] }
    const targets = Array.from(new Set(
      (Array.isArray(targetUids) ? targetUids : []).map((uid) => String(uid || '').trim()).filter(Boolean),
    ))
    if (!targets.length) return { content: [{ type: 'text', text: '🔴 至少需要一位被邀请人' }] }

    // ① 只校验格式：uid 是纯数字。用户类型（正式 / 虚拟）不靠首位数字卡，
    //    真正的判断是下面查「可管理虚拟用户列表」和后端的权限校验。
    const badFormat = targets.filter((uid) => !/^\d{6,32}$/.test(uid))
    if (badFormat.length) {
      return {
        content: [{
          type: 'text',
          text: `🔴 这些不是有效 uid：${badFormat.join('、')}。如果用户给的是名字或备注，请先用 qingshi_manageable_list / qingshi_friend_list / qingshi_kinship 解析成 uid。`,
        }],
      }
    }

    // ② 非 1 开头的按虚拟用户处理：必须出现在「我能代管的虚拟用户」列表里
    const maybeVirtual = targets.filter((uid) => !uid.startsWith('1'))
    let tmpSet = null
    if (maybeVirtual.length) {
      tmpSet = await fetchManageableTmpUidSet()
      if (!tmpSet) {
        return {
          content: [{
            type: 'text',
            text: '🔴 暂时查不到「你能代管的虚拟用户」列表，无法确认代管权限，这次没有发出任何邀请。请稍后重试。',
          }],
        }
      }
      const notMine = maybeVirtual.filter((uid) => !tmpSet.has(uid))
      if (notMine.length) {
        return {
          content: [{
            type: 'text',
            text: `🔴 这些人不在你能代管的虚拟用户里，不能替你发起邀请：${notMine.join('、')}。\n· 虚拟用户只能邀请自己账号能管理的人；先确认归属，或用 qingshi_manageable_list 查看可管理范围。`,
          }],
        }
      }
    }

    // ③ 先读事件现状：拿到归属人和已有的共同经历人 / 待确认邀请，避免重复发起
    const evRes = await request.httpRequest('/get_event', { event_id: id })
    const evErr = fmtError(evRes)
    if (evErr) return { content: [{ type: 'text', text: `🔴 查不到这条事件，邀请没有发出：${evErr}` }] }
    const evRaw = fmtData(evRes) || {}
    const ev = evRaw.event_data || evRaw
    const ownerUid = String(ev.of_uid || ev.of_id || ev.uid || '')
    const shareUids = new Set((Array.isArray(ev.share_uids) ? ev.share_uids : []).map(String))
    const inviteUids = new Set((Array.isArray(ev.invite_uids) ? ev.invite_uids : []).map(String))

    const profiles = await fetchProfiles(targets)
    const nameOf = (uid) => {
      const hit = (profiles.get(String(uid)) || {}).nickname
      if (hit) return hit
      return tmpSet && tmpSet.has(uid) ? '虚拟用户（未记录姓名）' : String(uid)
    }

    const skipped = []
    const pending = targets.filter((uid) => {
      if (uid === ownerUid) {
        skipped.push([uid, '事件归属人本人，不需要邀请'])
        return false
      }
      if (shareUids.has(uid)) {
        skipped.push([uid, '已经是共同经历人'])
        return false
      }
      if (inviteUids.has(uid)) {
        skipped.push([uid, '已经发过邀请，正在等对方确认'])
        return false
      }
      return true
    })

    if (!pending.length) {
      const lines = ['🔴 没有需要邀请的人，这次没有发出任何邀请：']
      for (const [uid, why] of skipped) lines.push(`  · ${nameOf(uid)}：${why}`)
      lines.push('', '如果确认要再邀请一次，请先让用户核对事件和人员。')
      return { content: [{ type: 'text', text: lines.join('\n') }] }
    }

    const result = await request.httpRequest('/add_event_share', {
      event_id: id,
      target_uids: pending,
    })
    const err = fmtError(result)
    if (err) return { content: [{ type: 'text', text: `🔴 邀请失败：${err}` }] }

    const data = fmtData(result) || {}
    const pendingAll = (Array.isArray(data.invite_uids) ? data.invite_uids : pending).map(String)
    // 后端按「生日 / 生卒年覆盖事件时间」过滤，没进待确认名单的就是被它挡下的
    const filteredOut = pending.filter((uid) => !pendingAll.includes(uid))
    const virtualInvolved = targets.filter((uid) => tmpSet && tmpSet.has(uid))

    const eventLabel = ev.title
      ? `${ev.title}${ev.start_date ? `（${String(ev.start_date).slice(0, 10)}）` : ''}`
      : id
    const lines = [
      '✅ 共同经历邀请已发出',
      '',
      `事件：${eventLabel}`,
      `被邀请：${pending.map(nameOf).join('、')}（${pending.length} 人）`,
      `当前待确认：${pendingAll.length} 人`,
    ]
    if (skipped.length) {
      lines.push('', '已跳过（没有重复发起）：')
      for (const [uid, why] of skipped) lines.push(`  · ${nameOf(uid)}：${why}`)
    }
    if (filteredOut.length) {
      lines.push('', `⚠️ 后端过滤掉 ${filteredOut.length} 人（缺生日，或生卒年不覆盖事件时间）：${filteredOut.map(nameOf).join('、')}`)
    }

    lines.push('', '接下来：')
    lines.push('  · 审批消息会发给被邀请人本人或其管理者（如父母/监护人），不是一定发给被邀请人。')
    if (virtualInvolved.length) {
      lines.push(`  · ${virtualInvolved.map(nameOf).join('、')} 是虚拟用户，审批人就是能管理它的人（通常是你自己）：`)
      lines.push('    审批消息会出现在你的消息列表里，需要代为同意时先让用户确认是哪条，再调 qingshi_message_approve(confirm=true)。')
    }
    lines.push('  · 对方同意后，这条事件会进入 TA 的生涯时间轴；拒绝后仍可重新邀请。')
    lines.push('  · 目前没有撤回邀请的接口，发出前请确认清楚。')

    const block = internalBlock([
      ['event_id', id],
      ['归属 uid', ownerUid],
      ['被邀请 uid', pending.join(',')],
      ['跳过 uid', skipped.map(([uid]) => uid).join(',')],
    ])
    if (block) {
      lines.push('')
      lines.push(block)
    }
    return { content: [{ type: 'text', text: lines.join('\n') }] }
  }
)

// ══════════════════════════════════════════════════════════════════
// Phase 10：补充业务能力（14）
//   · 好友写操作：follow/add | remove | update | group/create|rename|remove
//   · 生涯分享：create_share | get_share_list | update_share | delete_share | set_default_share
//   · 生涯互动：add_event_comment | get_event_comment_list | get_event_comment_replies
//               | delete_event_comment | add_career_like
//   · 生涯删除 / 隐私：delete_event | edit_career_event_privacy_setting
//   · 族谱设置：family privacy | accept_invite | set_primary_child_family
//   · 组织发现：search_org_list | get_my_favorite_org_list | toggle_org_favorite | get_org_detail
//
// 设计原则（对应用户要求「说明使用场景、不要频繁调用」）：
//   · 每个工具描述里写清「什么时候用 / 什么时候不要用 / 频率约束」
//   · 列表类工具一次会话内拿到结果后复用，不轮询、不为每条数据预取
//   · 写操作要么明确 confirm，要么本身可逆且不会通知别人
// ══════════════════════════════════════════════════════════════════

async function apiCall(label, path, body = {}) {
  const result = await request.httpRequest(path, body)
  const err = fmtError(result)
  if (err) return { ok: false, text: `🔴 ${label}：${err}`, data: {}, message: '' }
  const data = fmtData(result) || {}
  return { ok: true, data, message: String(result?.message || '') }
}

function briefJson(value) {
  let text = ''
  try {
    text = JSON.stringify(value)
  } catch {
    text = String(value)
  }
  return text.length > 400 ? `${text.slice(0, 400)}…` : text
}

function shortDateText(value) {
  const raw = String(value || '').trim()
  if (!raw) return ''
  if (/^\d{13}$/.test(raw)) return new Date(Number(raw)).toISOString().slice(0, 10)
  if (/^\d{10}$/.test(raw)) return new Date(Number(raw) * 1000).toISOString().slice(0, 10)
  return raw.slice(0, 10)
}

const FOLLOW_ACTIONS = new Set(['create', 'rename', 'remove'])

// ─── 51. qingshi_friend_add ───────────────────────────────────────
server.tool(
  'qingshi_friend_add',
  '把某人加入好友（单向关注/收藏），已关注时只更新分组和备注。使用场景：用户明确说「把某人加为好友 / 收藏某人」。不要因为聊天里提到某人就自动调用；一次会话内不要重复添加，先查 qingshi_friend_list。不会通知对方，也不需要对方同意。',
  {
    targetUid: z.string().describe('对方 uid（名字/备注先用 qingshi_friend_list 或 qingshi_kinship 解析）'),
    groupId: z.string().optional().describe('好友分组 ID，不传=默认分组'),
    remark: z.string().optional().describe('备注，最多 20 字'),
    confirm: z.boolean().optional().describe('用户明确同意后传 true；不传=只预览不写入'),
  },
  async ({ targetUid, groupId, remark = '', confirm }) => {
    if (confirm !== true) {
      return { content: [{ type: 'text', text: `📝 即将把 ${targetUid} 加入好友（单向收藏，不会通知对方）。\n· 分组：${groupId || '默认分组'}\n· 备注：${String(remark).trim() || '无'}\n\n确认无误请再次调用并传 confirm=true。` }] }
    }
    const loginErr = await requireLogin()
    if (loginErr) return { content: [{ type: 'text', text: loginErr.error }] }
    const uid = String(targetUid || '').trim()
    if (!/^1\d+$/.test(uid)) return { content: [{ type: 'text', text: '🔴 targetUid 必须是正式用户 uid' }] }
    if (String(remark).trim().length > 20) return { content: [{ type: 'text', text: '🔴 备注最多 20 字' }] }

    const body = { target_uid: uid }
    if (groupId) body.group_id = groupId
    if (String(remark).trim()) body.remark = String(remark).trim()
    const result = await apiCall('添加好友失败', '/follow/add', body)
    if (!result.ok) return { content: [{ type: 'text', text: result.text }] }

    const profiles = await fetchProfiles([uid])
    const name = (profiles.get(String(uid)) || {}).nickname || uid
    return {
      content: [{
        type: 'text',
        text: [
          `✅ 已加入好友：${name}${String(remark).trim() ? `（备注「${String(remark).trim()}」）` : ''}`,
          '说明：单向关注，不会通知对方；重复添加只会更新分组 / 备注。',
          '',
          internalBlock([['uid', uid], ['分组', groupId || 'default']]),
        ].filter(Boolean).join('\n'),
      }],
    }
  }
)

// ─── 52. qingshi_friend_remove ────────────────────────────────────
server.tool(
  'qingshi_friend_remove',
  '取消关注某个好友。使用场景：用户明确说「取消收藏 / 删掉这个好友」。只是移除自己的关注关系，不会删除对方账号，也不会通知对方。必须先确认再调用。',
  {
    targetUid: z.string().describe('要取消关注的好友 uid'),
    confirm: z.boolean().describe('用户明确同意后传 true'),
  },
  async ({ targetUid, confirm }) => {
    if (confirm !== true) {
      return { content: [{ type: 'text', text: '🔴 取消关注后，好友列表和分组里会移除这个人（不会通知对方）。请确认后传 confirm=true。' }] }
    }
    const loginErr = await requireLogin()
    if (loginErr) return { content: [{ type: 'text', text: loginErr.error }] }
    const uid = String(targetUid || '').trim()
    if (!uid) return { content: [{ type: 'text', text: '🔴 缺少 targetUid' }] }

    const result = await apiCall('取消关注失败', '/follow/remove', { target_uid: uid })
    if (!result.ok) return { content: [{ type: 'text', text: result.text }] }
    return { content: [{ type: 'text', text: '✅ 已取消关注。' }] }
  }
)

// ─── 53. qingshi_friend_group ─────────────────────────────────────
server.tool(
  'qingshi_friend_group',
  '管理好友分组：新建 / 重命名 / 删除。使用场景：用户明确要整理好友分组时调用一次。不要每次加好友都顺手建分组；先查 qingshi_friend_list 返回的 groups，避免重复创建同名分组。',
  {
    action: z.enum(['create', 'rename', 'remove']).describe('create=新建，rename=重命名，remove=删除（组内好友移入默认分组）'),
    groupId: z.string().optional().describe('rename / remove 时必填'),
    name: z.string().optional().describe('分组名，1-12 字；create / rename 时必填'),
    confirm: z.boolean().optional().describe('create / rename / remove 都必须为 true；不传=只预览不写入'),
  },
  async ({ action, groupId, name = '', confirm }) => {
    if (!FOLLOW_ACTIONS.has(action)) return { content: [{ type: 'text', text: '🔴 不支持的 action' }] }
    const loginErr = await requireLogin()
    if (loginErr) return { content: [{ type: 'text', text: loginErr.error }] }
    const safeName = String(name || '').trim()
    if ((action === 'create' || action === 'rename') && (!safeName || safeName.length > 12)) {
      return { content: [{ type: 'text', text: '🔴 分组名需要 1-12 字' }] }
    }
    if ((action === 'rename' || action === 'remove') && !groupId) {
      return { content: [{ type: 'text', text: '🔴 缺少 groupId' }] }
    }
    if (action === 'remove' && confirm !== true) {
      return { content: [{ type: 'text', text: '🔴 删除分组会把组内好友移入默认分组。请确认后传 confirm=true。' }] }
    }
    if ((action === 'create' || action === 'rename') && confirm !== true) {
      const what = action === 'create' ? `新建分组「${safeName}」` : `把分组 ${groupId} 重命名为「${safeName}」`
      return { content: [{ type: 'text', text: `📝 即将${what}。\n\n确认无误请再次调用并传 confirm=true。` }] }
    }

    const path = action === 'create'
      ? '/follow/group/create'
      : action === 'rename' ? '/follow/group/rename' : '/follow/group/remove'
    const body = action === 'create'
      ? { name: safeName }
      : action === 'rename' ? { group_id: groupId, name: safeName } : { group_id: groupId }
    const result = await apiCall('分组操作失败', path, body)
    if (!result.ok) return { content: [{ type: 'text', text: result.text }] }

    const text = action === 'create'
      ? `✅ 已创建分组「${safeName}」`
      : action === 'rename' ? `✅ 分组已重命名为「${safeName}」` : '✅ 分组已删除，组内好友已移入默认分组。'
    return { content: [{ type: 'text', text }] }
  }
)

// ─── 54. qingshi_share_list ───────────────────────────────────────
server.tool(
  'qingshi_share_list',
  '查看自己（或可管理用户）已有的生涯分享。使用场景：准备创建、修改、删除或设置默认分享前，先调用一次拿到 share_id。不要轮询，也不要在普通聊天里反复查询；同一会话内结果可复用。',
  {
    targetUid: z.string().optional().describe('查谁的分享，不传=自己'),
  },
  async ({ targetUid }) => {
    const loginErr = await requireLogin()
    if (loginErr) return { content: [{ type: 'text', text: loginErr.error }] }
    const body = {}
    if (targetUid) body.target_uid = targetUid
    const result = await apiCall('查询分享列表失败', '/get_share_list', body)
    if (!result.ok) return { content: [{ type: 'text', text: result.text }] }
    const list = Array.isArray(result.data.share_list) ? result.data.share_list : []
    if (!list.length) {
      return { content: [{ type: 'text', text: '还没有创建过生涯分享。用户需要时可用 qingshi_share_create 创建。' }] }
    }

    const lines = [`🔗 生涯分享（${list.length} 条）`, '']
    const idRows = []
    list.forEach((item, index) => {
      const count = Array.isArray(item.event_ids) ? item.event_ids.length : 0
      lines.push(`  ${index + 1}. ${item.title || '未命名分享'}${item.is_default ? ' · 默认分享' : ''} · ${count} 个事件 · 创建于 ${shortDateText(item.created_at) || '-'}`)
      idRows.push([`第 ${index + 1} 条`, item.share_id])
    })
    lines.push('', '👉 修改 / 删除 / 设为默认：qingshi_share_manage；创建新分享：qingshi_share_create。')
    const block = internalBlock(idRows)
    if (block) {
      lines.push('')
      lines.push(block)
    }
    return { content: [{ type: 'text', text: lines.join('\n') }] }
  }
)

// ─── 55. qingshi_share_create ─────────────────────────────────────
server.tool(
  'qingshi_share_create',
  '创建一条生涯分享（把若干事件打包成可分享的链接/小程序码）。使用场景：用户明确要「分享某几条经历」时调用。创建前先让用户确认标题和事件范围；不要为同一批事件反复创建重复分享，先查 qingshi_share_list。',
  {
    eventIds: z.array(z.string()).min(1).describe('要分享的事件 ID 列表（至少 1 个）'),
    title: z.string().optional().describe('分享标题，不填=未命名分享'),
    hideAge: z.boolean().optional().describe('是否隐藏年龄，默认 false'),
    targetUid: z.string().optional().describe('给可管理用户创建分享时传对方 uid'),
    ofType: z.enum(['user', 'organization']).optional().describe('分享对象类型，默认 user'),
    timeRange: z.any().optional().describe('时间范围过滤（可选，原样传给后端）'),
    confirm: z.boolean().optional().describe('用户明确同意后传 true；不传=只预览不写入'),
  },
  async ({ eventIds, title = '', hideAge = false, targetUid, ofType, timeRange, confirm }) => {
    if (confirm !== true) {
      const list = Array.isArray(eventIds) ? eventIds : []
      if (!list.length) return { content: [{ type: 'text', text: '🔴 至少需要 1 个事件' }] }
      return { content: [{ type: 'text', text: `📝 即将创建分享：\n· 标题：${title || '未命名分享'}\n· 事件数：${list.length}\n· 隐藏年龄：${hideAge ? '是' : '否'}\n· 对象：${ofType === 'organization' ? `组织 ${targetUid || ''}` : (targetUid ? `用户 ${targetUid}` : '你自己')}\n\n确认无误请再次调用并传 confirm=true。` }] }
    }
    const loginErr = await requireLogin()
    if (loginErr) return { content: [{ type: 'text', text: loginErr.error }] }
    if (!Array.isArray(eventIds) || !eventIds.length) {
      return { content: [{ type: 'text', text: '🔴 至少需要 1 个事件' }] }
    }
    const body = {
      event_ids: eventIds,
      title: String(title || '').trim(),
      hide_age: Boolean(hideAge),
    }
    if (targetUid) body.target_uid = targetUid
    if (ofType) body.of_type = ofType
    if (timeRange) body.time_range = timeRange

    const result = await apiCall('创建分享失败', '/create_share', body)
    if (!result.ok) return { content: [{ type: 'text', text: result.text }] }
    const shareId = String(result.data.share_id || '').trim()
    return {
      content: [{
        type: 'text',
        text: [
          '✅ 生涯分享已创建',
          `标题：${String(title || '').trim() || '未命名分享'}`,
          `事件：${eventIds.length} 个`,
          '说明：新分享默认不是「默认分享」，陌生人暂时看不到；需要时用 qingshi_share_manage 设为默认。',
          '',
          internalBlock([['share_id', shareId]]),
        ].filter(Boolean).join('\n'),
      }],
    }
  }
)

// ─── 56. qingshi_share_manage ────────────────────────────────────
server.tool(
  'qingshi_share_manage',
  '修改 / 删除 / 设置默认分享。使用场景：用户明确要调整某条已有分享时调用；先用 qingshi_share_list 拿 share_id。删除和「设为默认」会影响别人能否看到，必须先确认；不要频繁切换默认分享。',
  {
    shareId: z.string().describe('分享 ID（先调 qingshi_share_list）'),
    action: z.enum(['update', 'delete', 'set_default', 'unset_default']).describe('要执行的操作'),
    title: z.string().optional().describe('update 时可选'),
    eventIds: z.array(z.string()).optional().describe('update 时可选，替换事件列表'),
    hideAge: z.boolean().optional().describe('update 时可选'),
    timeRange: z.any().optional().describe('update 时可选'),
    confirm: z.boolean().optional().describe('所有 action 都必须为 true；不传=只预览不写入'),
  },
  async ({ shareId, action, title, eventIds, hideAge, timeRange, confirm }) => {
    const loginErr = await requireLogin()
    if (loginErr) return { content: [{ type: 'text', text: loginErr.error }] }
    const id = String(shareId || '').trim()
    if (!id) return { content: [{ type: 'text', text: '🔴 缺少 shareId' }] }
    if (action === 'delete' && confirm !== true) {
      return { content: [{ type: 'text', text: '🔴 删除分享后链接/二维码会失效。请确认后传 confirm=true。' }] }
    }
    if (action === 'set_default' && confirm !== true) {
      return { content: [{ type: 'text', text: '🔴 设为默认分享后，陌生人或好友搜索到你会看到这条分享。请确认后传 confirm=true。' }] }
    }
    if (action === 'update' && confirm !== true) {
      const changes = [
        title !== undefined ? `标题 → ${title || '（空）'}` : '',
        eventIds !== undefined ? `事件列表 → ${eventIds.length} 条` : '',
        hideAge !== undefined ? `隐藏年龄 → ${hideAge ? '是' : '否'}` : '',
        timeRange !== undefined ? '时间范围 → 已指定' : '',
      ].filter(Boolean)
      if (!changes.length) return { content: [{ type: 'text', text: '🔴 没有要修改的字段。' }] }
      return { content: [{ type: 'text', text: `📝 即将修改这条分享（链接不会变，看到的人会立刻看到新内容）：\n${changes.map((row) => `· ${row}`).join('\n')}\n\n确认无误请再次调用并传 confirm=true。` }] }
    }
    if (action === 'unset_default' && confirm !== true) {
      return { content: [{ type: 'text', text: '📝 即将取消这条分享的默认状态（取消后别人搜到你可能看不到任何分享）。\n\n确认无误请再次调用并传 confirm=true。' }] }
    }

    let path = ''
    let body = {}
    if (action === 'update') {
      path = '/update_share'
      body = { share_id: id }
      if (title !== undefined) body.title = title
      if (eventIds !== undefined) body.event_ids = eventIds
      if (hideAge !== undefined) body.hide_age = hideAge
      if (timeRange !== undefined) body.time_range = timeRange
    } else if (action === 'delete') {
      path = '/delete_share'
      body = { share_id: id }
    } else {
      path = '/set_default_share'
      body = { share_id: id, is_default: action === 'set_default' }
    }

    const result = await apiCall('分享操作失败', path, body)
    if (!result.ok) return { content: [{ type: 'text', text: result.text }] }
    const labels = {
      update: '✅ 分享已更新。',
      delete: '✅ 分享已删除，原链接 / 二维码将失效。',
      set_default: '✅ 已设为默认分享。陌生人或好友搜索到你时可以看到这条分享。',
      unset_default: '✅ 已取消默认分享。',
    }
    return { content: [{ type: 'text', text: labels[action] }] }
  }
)

// ─── 57. qingshi_event_comments ──────────────────────────────────
server.tool(
  'qingshi_event_comments',
  '查看某条生涯事件的评论；传 rootCommentId 时展开某条顶层评论的回复。使用场景：用户明确问「这条事件有什么评论」时调用一次。不要为每条事件预取评论，也不要轮询；回复只在用户点开时再查。',
  {
    eventId: z.string().describe('事件 ID'),
    rootCommentId: z.string().optional().describe('传了就查这条顶层评论的回复'),
    page: z.number().int().min(1).optional().describe('页码，默认 1'),
    pageSize: z.number().int().min(1).max(50).optional().describe('每页条数，默认 20'),
  },
  async ({ eventId, rootCommentId, page = 1, pageSize = 20 }) => {
    const loginErr = await requireLogin()
    if (loginErr) return { content: [{ type: 'text', text: loginErr.error }] }
    const id = String(eventId || '').trim()
    if (!id) return { content: [{ type: 'text', text: '🔴 缺少 eventId' }] }

    const isReplies = Boolean(rootCommentId)
    const result = isReplies
      ? await apiCall('查询回复失败', '/get_event_comment_replies', { event_id: id, root_comment_id: rootCommentId })
      : await apiCall('查询评论失败', '/get_event_comment_list', { event_id: id, page, page_size: pageSize })
    if (!result.ok) return { content: [{ type: 'text', text: result.text }] }

    const list = result.data.comment_list || result.data.list || result.data.comments
      || result.data.reply_list || result.data.replies || []
    const items = Array.isArray(list) ? list : []
    const uids = items.map((item) => item.uid).filter(Boolean)
    const profiles = await fetchProfiles(uids)
    const nameOf = (uid) => (profiles.get(String(uid)) || {}).nickname || '某位用户'

    const lines = [
      isReplies ? `💬 评论回复（${items.length} 条）` : `💬 事件评论（${items.length} 条）`,
      '',
    ]
    if (!items.length) lines.push('  （暂无）')
    items.forEach((item, index) => {
      const replyCount = Number(item.reply_count || item.replies_count || 0)
      lines.push(`  ${index + 1}. ${nameOf(item.uid)}${replyCount ? `（${replyCount} 条回复）` : ''} · ${String(item.created_at || '').slice(0, 16)}`)
      lines.push(`     ${String(item.content || '').slice(0, 200)}`)
      if (item.like_count) lines.push(`     👍 ${item.like_count}`)
    })
    if (!isReplies && items.length) {
      lines.push('', '👉 展开某条顶层评论的回复：再调用一次并传 rootCommentId。')
    }
    const block = internalBlock(items.map((item, index) => [`第 ${index + 1} 条`, item.comment_id]))
    if (block) {
      lines.push('')
      lines.push(block)
    }
    return { content: [{ type: 'text', text: lines.join('\n') }] }
  }
)

// ─── 58. qingshi_event_comment_add ───────────────────────────────
server.tool(
  'qingshi_event_comment_add',
  '给生涯事件发表评论或回复。使用场景：用户明确要求评论某条事件时调用。内容 1-500 字，会经过内容审核；后端有每日互动上限，不要批量刷评论，也不要替用户自动评论。',
  {
    eventId: z.string().describe('事件 ID'),
    content: z.string().describe('评论内容，1-500 字'),
    parentCommentId: z.string().optional().describe('回复某条评论时传对方 comment_id'),
    confirm: z.boolean().optional().describe('用户明确同意后传 true；不传=只预览不写入'),
  },
  async ({ eventId, content, parentCommentId, confirm }) => {
    if (confirm !== true) {
      const text = String(content || '').trim()
      if (!text) return { content: [{ type: 'text', text: '🔴 缺少评论内容' }] }
      return { content: [{ type: 'text', text: `📝 即将发表评论：\n· 事件：${eventId}\n· ${parentCommentId ? `回复评论：${parentCommentId}` : '顶层评论'}\n· 内容：${text.slice(0, 80)}${text.length > 80 ? '…' : ''}\n\n确认无误请再次调用并传 confirm=true。` }] }
    }
    const loginErr = await requireLogin()
    if (loginErr) return { content: [{ type: 'text', text: loginErr.error }] }
    const id = String(eventId || '').trim()
    const text = String(content || '').trim()
    if (!id) return { content: [{ type: 'text', text: '🔴 缺少 eventId' }] }
    if (!text || text.length > 500) return { content: [{ type: 'text', text: '🔴 评论内容需为 1-500 字' }] }

    const body = { event_id: id, content: text }
    if (parentCommentId) body.parent_comment_id = parentCommentId
    const result = await apiCall('发表评论失败', '/add_event_comment', body)
    if (!result.ok) return { content: [{ type: 'text', text: result.text }] }
    const commentId = result.data.comment_id || ''
    return {
      content: [{
        type: 'text',
        text: `✅ 评论已发表。${commentId ? `\n${internalBlock([['comment_id', commentId]])}` : ''}`,
      }],
    }
  }
)

// ─── 59. qingshi_event_comment_delete ────────────────────────────
server.tool(
  'qingshi_event_comment_delete',
  '删除自己发表的评论，或事件归属管理员删除评论（顶层评论会级联删除回复）。使用场景：用户明确要删除某条评论。删除不可恢复，必须先确认；不要批量清理。',
  {
    commentId: z.string().describe('评论 ID（从 qingshi_event_comments 获取）'),
    confirm: z.boolean().describe('用户明确同意后传 true'),
  },
  async ({ commentId, confirm }) => {
    if (confirm !== true) return { content: [{ type: 'text', text: '🔴 删除评论不可恢复（顶层评论会连同回复一起删除）。请确认后传 confirm=true。' }] }
    const loginErr = await requireLogin()
    if (loginErr) return { content: [{ type: 'text', text: loginErr.error }] }
    const id = String(commentId || '').trim()
    if (!id) return { content: [{ type: 'text', text: '🔴 缺少 commentId' }] }

    const result = await apiCall('删除评论失败', '/delete_event_comment', { comment_id: id })
    if (!result.ok) return { content: [{ type: 'text', text: result.text }] }
    return { content: [{ type: 'text', text: '✅ 评论已删除。' }] }
  }
)

// ─── 60. qingshi_event_like ──────────────────────────────────────
server.tool(
  'qingshi_event_like',
  '给生涯事件或评论点赞。使用场景：用户明确说「点赞」时调用一次。注意：接口只累加，没有取消点赞；同一对象不要重复调用，后端有每日互动上限。',
  {
    targetType: z.enum(['event', 'comment']).describe('点赞对象类型'),
    targetId: z.string().describe('事件 ID 或评论 ID'),
    confirm: z.boolean().optional().describe('用户明确同意后传 true；不传=只预览不写入'),
  },
  async ({ targetType, targetId, confirm }) => {
    if (confirm !== true) {
      return { content: [{ type: 'text', text: `📝 即将给${targetType === 'comment' ? '评论' : '事件'} ${targetId} 点赞（接口只累加，没有取消点赞）。\n\n确认无误请再次调用并传 confirm=true。` }] }
    }
    const loginErr = await requireLogin()
    if (loginErr) return { content: [{ type: 'text', text: loginErr.error }] }
    const id = String(targetId || '').trim()
    if (!id) return { content: [{ type: 'text', text: '🔴 缺少 targetId' }] }
    const result = await apiCall('点赞失败', '/add_career_like', { target_type: targetType, target_id: id })
    if (!result.ok) return { content: [{ type: 'text', text: result.text }] }
    return { content: [{ type: 'text', text: '✅ 已点赞（接口只累加，没有取消点赞）。' }] }
  }
)

// ─── 61. qingshi_event_delete ────────────────────────────────────
server.tool(
  'qingshi_event_delete',
  `删除一条生涯事件，或让某位共同经历人退出共享。

使用场景：用户明确要从某人的生涯里删除某条事件时调用；不要批量删除。

careerUid：
  · 不传：删除事件本身，所有共同经历人都会同时失去这条记录（不可恢复）。
  · 传某位共同经历人的 uid：只让 TA 退出共享，原事件保留。
  · 传归属人自己的 uid：等同于删除事件本身。`,
  {
    eventId: z.string().describe('事件 ID'),
    careerUid: z.string().optional().describe('从谁的生涯删除：共同经历人 uid = 退出共享；归属人 uid 或不传 = 删除事件本身'),
    confirm: z.boolean().describe('用户明确同意后传 true'),
  },
  async ({ eventId, careerUid, confirm }) => {
    if (confirm !== true) {
      return { content: [{ type: 'text', text: '🔴 删除事件或退出共享不可恢复，请确认后传 confirm=true。' }] }
    }
    const loginErr = await requireLogin()
    if (loginErr) return { content: [{ type: 'text', text: loginErr.error }] }
    const id = String(eventId || '').trim()
    if (!id) return { content: [{ type: 'text', text: '🔴 缺少 eventId' }] }
    const targetCareerUid = String(careerUid || '').trim()

    // 先读事件：判断是否是共享事件、谁退出共享
    const pre = await request.httpRequest('/get_event', { event_id: id })
    const preErr = fmtError(pre)
    if (preErr) return { content: [{ type: 'text', text: preErr }] }
    const preData = fmtData(pre) || {}
    const ev = preData.event_data || preData
    const ownerUid = String(ev.of_uid || ev.of_id || '').trim()
    const shareUids = (Array.isArray(ev.share_uids) ? ev.share_uids : [])
      .map((uid) => String(uid || '').trim())
      .filter(Boolean)
    const participantUids = Array.from(new Set(shareUids)).filter((uid) => uid && uid !== ownerUid)
    const quitShare = Boolean(targetCareerUid && targetCareerUid !== ownerUid)

    if (quitShare && !participantUids.includes(targetCareerUid)) {
      return { content: [{ type: 'text', text: '🔴 该用户不是这条事件的共同经历人，不能退出共享。' }] }
    }

    const profiles = await fetchProfiles([ownerUid, targetCareerUid, ...participantUids].filter(Boolean))
    const nameOf = (uid) => (profiles.get(String(uid)) || {}).nickname || String(uid)

    const body = { event_id: id }
    if (targetCareerUid) body.career_uid = targetCareerUid
    const result = await apiCall(quitShare ? '退出共同经历失败' : '删除事件失败', '/delete_event', body)
    if (!result.ok) return { content: [{ type: 'text', text: result.text }] }

    if (quitShare) {
      return { content: [{ type: 'text', text: `✅ 已让 ${nameOf(targetCareerUid)} 退出共同经历，原事件保留。` }] }
    }
    const suffix = participantUids.length
      ? `（同时影响 ${participantUids.length} 位共同经历人：${participantUids.map(nameOf).join('、')}）`
      : ''
    return { content: [{ type: 'text', text: `✅ 事件已删除${suffix}。` }] }
  }
)

// ─── 62. qingshi_event_privacy_set ───────────────────────────────
server.tool(
  'qingshi_event_privacy_set',
  '修改单条生涯事件的可见范围：all=所有人，private=仅自己/可管理人，selected=指定人。使用场景：用户明确要求「这条只给某人看 / 设为私密」时调用；不要批量改隐私，也不要默认替用户收紧或放开。',
  {
    eventId: z.string().describe('事件 ID'),
    privacySetting: z.enum(['all', 'private', 'selected']).describe('可见范围'),
    designatedUids: z.array(z.string()).optional().describe('selected 时必填：可查看的 uid 列表'),
    confirm: z.boolean().optional().describe('用户明确同意后传 true；不传=只预览不写入'),
  },
  async ({ eventId, privacySetting, designatedUids = [], confirm }) => {
    if (confirm !== true) {
      const label = { all: '所有人可见', private: '仅自己/可管理人', selected: '仅指定人可见' }[privacySetting] || privacySetting
      const who = privacySetting === 'selected' ? `\n· 可见人：${designatedUids.join('、') || '（未填）'}` : ''
      return { content: [{ type: 'text', text: `📝 即将修改事件 ${eventId} 的可见范围：\n· 设置为：${label}${who}\n\n确认无误请再次调用并传 confirm=true。` }] }
    }
    const loginErr = await requireLogin()
    if (loginErr) return { content: [{ type: 'text', text: loginErr.error }] }
    const id = String(eventId || '').trim()
    if (!id) return { content: [{ type: 'text', text: '🔴 缺少 eventId' }] }
    if (privacySetting === 'selected' && !designatedUids.length) {
      return { content: [{ type: 'text', text: '🔴 selected 模式需要提供 designatedUids' }] }
    }
    const result = await apiCall('修改隐私设置失败', '/edit_career_event_privacy_setting', {
      event_id: id,
      privacy_setting: privacySetting,
      designated_uid: designatedUids,
    })
    if (!result.ok) return { content: [{ type: 'text', text: result.text }] }
    return { content: [{ type: 'text', text: `✅ 已把该事件设为「${privacySetting}」。` }] }
  }
)

// ─── 63. qingshi_family_settings ─────────────────────────────────
server.tool(
  'qingshi_family_settings',
  '族谱相关设置：查看/修改家庭隐私、接受家庭邀请、设置主要子家庭。使用场景：用户明确要调整家庭隐私或处理邀请时调用；不要顺手改隐私。接受邀请会直接建立家庭关系，必须确认。',
  {
    action: z.enum(['get_privacy', 'set_privacy', 'accept_invite', 'set_primary']).describe('要执行的操作'),
    uid: z.string().optional().describe('目标用户 uid；不传=自己'),
    privacySetting: z.string().optional().describe('set_privacy 时必填，取值以后端支持为准'),
    recordId: z.string().optional().describe('accept_invite 时必填：邀请记录 ID'),
    familyId: z.string().optional().describe('set_primary 时必填：family_id'),
    confirm: z.boolean().optional().describe('set_privacy / accept_invite / set_primary 时必须为 true；不传=只预览不写入'),
  },
  async ({ action, uid, privacySetting, recordId, familyId, confirm }) => {
    const loginErr = await requireLogin()
    if (loginErr) return { content: [{ type: 'text', text: loginErr.error }] }
    const currentUid = await request.getCurrentUid()
    const targetUid = String(uid || currentUid)
    let path = ''
    let body = {}
    let label = ''

    if (action === 'get_privacy') {
      path = '/family_tree/get_user_family_privacy_setting'
      body = { uid: targetUid }
      label = '查询家庭隐私失败'
    } else if (action === 'set_privacy') {
      if (!privacySetting) return { content: [{ type: 'text', text: '🔴 缺少 privacySetting' }] }
      if (confirm !== true) {
        return { content: [{ type: 'text', text: `📝 即将修改家庭隐私设置：\n· 用户：${targetUid}\n· 新设置：${privacySetting}\n\n这会影响谁能看到族谱，确认无误请再次调用并传 confirm=true。` }] }
      }
      path = '/family_tree/edit_user_family_privacy_setting'
      body = { uid: targetUid, privacy_setting: privacySetting }
      label = '修改家庭隐私失败'
    } else if (action === 'accept_invite') {
      if (!recordId) return { content: [{ type: 'text', text: '🔴 缺少 recordId' }] }
      if (confirm !== true) return { content: [{ type: 'text', text: '🔴 接受邀请会直接建立家庭关系，且没有撤回入口。请确认后传 confirm=true。' }] }
      path = '/family_tree/accept_invite'
      body = { record_id: recordId }
      label = '接受邀请失败'
    } else {
      if (!familyId) return { content: [{ type: 'text', text: '🔴 缺少 familyId' }] }
      if (confirm !== true) {
        return { content: [{ type: 'text', text: `📝 即将把「${familyId}」设为 ${targetUid} 的主要子家庭。\n\n确认无误请再次调用并传 confirm=true。` }] }
      }
      path = '/family_tree/set_primary_child_family'
      body = { uid: targetUid, family_id: familyId }
      label = '设置主要家庭失败'
    }

    const result = await apiCall(label, path, body)
    if (!result.ok) return { content: [{ type: 'text', text: result.text }] }

    if (action === 'get_privacy') {
      const raw = result.data
      const value = raw.privacy_setting || raw.setting || raw
      return { content: [{ type: 'text', text: `家庭隐私设置：${typeof value === 'string' ? value : briefJson(value)}` }] }
    }
    const labels = {
      set_privacy: '✅ 家庭隐私设置已更新。',
      accept_invite: '✅ 已接受家庭邀请，家庭关系已建立。',
      set_primary: '✅ 已设置主要子家庭。',
    }
    return { content: [{ type: 'text', text: labels[action] || '✅ 操作完成。' }] }
  }
)

// ─── 65. qingshi_org_discover ────────────────────────────────────
server.tool(
  'qingshi_org_discover',
  '发现组织：搜索、看收藏、收藏/取消收藏、看组织详情。使用场景：用户要找组织、看某个组织资料或收藏组织时调用。搜索/详情一次会话内不要反复调用；收藏是切换语义（再调一次会取消），确认后只能调一次。',
  {
    action: z.enum(['search', 'favorites', 'toggle_favorite', 'detail']).describe('要执行的操作'),
    keyword: z.string().optional().describe('search 时的关键词'),
    orgId: z.string().optional().describe('detail / toggle_favorite 时必填'),
    confirm: z.boolean().optional().describe('toggle_favorite 时必须为 true；不传=只预览不写入'),
  },
  async ({ action, keyword = '', orgId, confirm }) => {
    const loginErr = await requireLogin()
    if (loginErr) return { content: [{ type: 'text', text: loginErr.error }] }
    let path = ''
    let body = {}
    let label = ''

    if (action === 'search') {
      path = '/organization/search_org_list'
      body = { keyword: String(keyword || '').trim() }
      label = '搜索组织失败'
    } else if (action === 'favorites') {
      path = '/organization/get_my_favorite_org_list'
      label = '查询收藏组织失败'
    } else if (action === 'toggle_favorite') {
      if (!orgId) return { content: [{ type: 'text', text: '🔴 缺少 orgId' }] }
      if (confirm !== true) {
        return { content: [{ type: 'text', text: `📝 即将切换组织 ${orgId} 的收藏状态（已收藏会取消，未收藏会加上）。\n\n确认无误请再次调用并传 confirm=true。` }] }
      }
      path = '/organization/toggle_org_favorite'
      body = { org_id: orgId }
      label = '切换组织收藏失败'
    } else {
      if (!orgId) return { content: [{ type: 'text', text: '🔴 缺少 orgId' }] }
      path = '/organization/get_org_detail'
      body = { org_id: orgId }
      label = '查询组织详情失败'
    }

    const result = await apiCall(label, path, body)
    if (!result.ok) return { content: [{ type: 'text', text: result.text }] }

    if (action === 'search' || action === 'favorites') {
      const list = result.data.org_list || result.data.list || result.data.items || []
      const items = Array.isArray(list) ? list : []
      const lines = [action === 'search' ? `🔎 组织搜索结果（${items.length}）` : `⭐ 我的收藏组织（${items.length}）`, '']
      if (!items.length) lines.push('  （没有符合条件的组织）')
      const idRows = []
      items.forEach((item, index) => {
        const name = item.name || item.org_name || '未命名组织'
        const count = item.member_count || item.member_num || ''
        lines.push(`  ${index + 1}. ${name}${count ? ` · ${count} 人` : ''}${item.is_favorite ? ' · 已收藏' : ''}`)
        idRows.push([`第 ${index + 1} 个`, item.org_id])
      })
      const block = internalBlock(idRows)
      if (block) {
        lines.push('')
        lines.push(block)
      }
      return { content: [{ type: 'text', text: lines.join('\n') }] }
    }

    if (action === 'toggle_favorite') {
      return { content: [{ type: 'text', text: '✅ 已切换该组织的收藏状态。' }] }
    }
    return { content: [{ type: 'text', text: `组织详情：${briefJson(result.data)}` }] }
  }
)

// ─── 图片录入 V3 完成标记 ────────────────────────────────────────
const IMPORT_V3_TOOLS = 12

// ══════════════════════════════════════════════════════════════════
// 全部工具注册完毕（数量由启动日志按实际注册数打印）
// ══════════════════════════════════════════════════════════════════

// ─── 启动 ──────────────────────────────────────────────────────────
async function main() {
  // 启动时清理放弃的旧任务：超过 24 小时没更新的临时副本直接删（不碰用户原目录）
  const stale = await cleanupStaleSessions({ maxAgeMs: 24 * 60 * 60 * 1000 }).catch(() => ({ removed: 0 }))
  if (stale.removed) logger(`已清理 ${stale.removed} 个超过 24 小时的旧导入任务`)

  const transport = new StdioServerTransport()
  await server.connect(transport)
  logger(`MCP server ready: ${EVENT_TAGS.length} eventTags · API=${API_BASE}`)
  logger(`已注册 ${registeredToolCount} 个工具（其中图片录入 ${IMPORT_V3_TOOLS} 个）`)
}

main().catch((err) => {
  console.error('[qingshi-v2] 启动失败：', err)
  process.exit(1)
})
