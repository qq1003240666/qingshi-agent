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
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { tmpdir } from 'node:os'

import { createRequest } from './lib/request.js'
import { createWorkspace, defaultWorkspaceDir } from './lib/workspace.js'
import { openInWindow } from './lib/open-browser.js'
import { EVENT_TAGS, validateEventTag, normalizeEventTag, formatTagListForAI } from './lib/event-tags.js'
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
import { reverseGeocode, placeKey } from './lib/geocode.js'
import { makeThumbnail } from './lib/thumbnail.js'

// ─── 配置 ────────────────────────────────────────────────────────
const API_BASE = process.env.QINGSHI_API_BASE || 'https://api.iyouwc.cn'
const H5_BASE = process.env.QINGSHI_H5_BASE || 'https://qingshi.iyouwc.cn'
const CLIENT_PLATFORM = 'plugin'
const VERSION = '0.1.0'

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
  ].join(''),
})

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
  '获取完整的 eventTag 列表（25 个）。所有涉及 eventTag 的工具都必须从这里选，不能自己想。',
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
        ].join('\n')
      }]
    }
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
  const res = await request.httpRequest('/get_userinfos', { uids: unique.slice(0, 100) })
  if (!res || res.code !== 200) return new Map()
  const d = fmtData(res) || {}
  const items = Array.isArray(d.items) ? d.items : (Array.isArray(d) ? d : [])
  return new Map(items.map(it => [String(it.uid), it]))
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
  `登录青史（手机号 + 短信验证码）。

会打开一个本地登录页 http://127.0.0.1:<端口>/，用户在页面上输入手机号和验证码，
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
  autoApprove（默认 true）：发送后自动同意审批`,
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
    autoApprove: z.boolean().optional().describe('发送后自动同意审批，默认 true'),
  },
  async ({ targetUid, relation, mode, addUserUid, tmpUserData, autoApprove }) => {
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

    // 第 2 步：自动审批
    const shouldApprove = autoApprove !== false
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
    const tmpUids = new Set()
    const tmpRes = await request.httpRequest('/get_manageable_tmp_user_list', {})
    const tmpErr = fmtError(tmpRes)
    if (tmpErr) {
      parts.push(`⚠️ 虚拟用户查询失败：${tmpErr}`)
    } else {
      const tmpData = fmtData(tmpRes) || {}
      const rawList = Array.isArray(tmpData) ? tmpData : (tmpData.list || tmpData.items || [])
      rawList.forEach(item => {
        const uid = typeof item === 'string' ? item : (item?.uid || item?.tmp_uid || '')
        if (uid) tmpUids.add(String(uid))
      })
    }

    // ③ 批量查资料（一次请求，避免 N 次 /get_userinfo）
    const allUids = Array.from(new Set([...familyUids, ...tmpUids]))
    let profileMap = new Map()
    if (allUids.length) {
      const infoRes = await request.httpRequest('/get_userinfos', { uids: allUids.slice(0, 100) })
      const infoData = fmtData(infoRes) || {}
      const items = Array.isArray(infoData.items) ? infoData.items : (Array.isArray(infoData) ? infoData : [])
      profileMap = new Map(items.map(it => [String(it.uid), it]))
    }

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
  },
  async ({ targetUid, nickname, gender, birthday, bio, avatar }) => {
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
  targetUid（可选）：查谁的，不填=查自己
  keyword（可选）：关键词过滤（标题/内容）
  yearStart / yearEnd（可选）：按年份范围过滤（如 2020 / 2026）
  eventTag（可选）：按 eventTag 过滤（必须从 25 个里选）
  page / pageSize（可选）：本地分页；不传则返回全部`,
  {
    targetUid: z.string().optional().describe('查谁的，不填=查自己'),
    keyword: z.string().optional().describe('关键词过滤'),
    yearStart: z.number().optional().describe('起始年份（如 2020）'),
    yearEnd: z.number().optional().describe('结束年份（如 2026）'),
    eventTag: z.string().optional().describe('eventTag，必须从 25 个选'),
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
        return { content: [{ type: 'text', text: `🔴 eventTag="${eventTag}" 不在 25 个合法列表里！请先调 qingshi_event_tags 看完整列表。` }] }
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

    parts.push('')
    parts.push('💡 删除事件：本插件不提供删除，请让用户在 H5 事件详情页手动删除。')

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
    eventTag: z.string().optional().describe('eventTag，必须从 25 个选'),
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
    parts.push('💡 删除事件：本插件不提供删除，请让用户在 H5 事件详情页手动删除。')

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
//   🔴 event_tag 必须从 25 个选！调 event_tags 看列表
//   🔴 组织事件 = org_manager 权限，个人事件 = can_manage_target_user
//   后端额外校验：文字审核 + 媒体文件存在性 + share_uids 包含归属人
//   返回: { code, message, event_id, data: { event_id, event_data } }
//   来源: modules/career/router.py:L368
server.tool(
  'qingshi_event_add',
  `📝 **新增生涯事件**（个人 + 组织都支持）。

🔴 **硬规则：必须先跟用户确认内容！**
agent 不能自己偷偷写生涯 —— 写完草稿后让用户确认，确认后再调这个工具。

🔴 **eventTag 必须从 25 个里选！** 先调 qingshi_event_tags 看列表。

🔴 **字段命名用 snake_case**（后端 normalize 读 snake_case）：
  title（必填） / content（选填，≤2000字）
  start_date（必填）/ end_date（阶段事件必填）
  is_Stage（true=阶段事件，默认 false）
  event_tag（必填，25 个里选）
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
    eventTag: z.string().describe('eventTag（必填，25 个里选）'),
    isStage: z.boolean().optional().describe('是否阶段事件，默认 false'),
    location: z.object({
      name: z.string().optional(),
      address: z.string().optional(),
    }).optional().describe('地点'),
  },
  async ({ targetUid, orgId, title, content, startDate, endDate, eventTag, isStage, location }) => {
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
  },
  async ({ eventId, title, content, startDate, endDate, eventTag, isStage, location }) => {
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

// ─── 15. qingshi_open_event ──────────────────────────────────────
// 🔴 已移除 qingshi_event_delete（2026-12-01 生产事故后）：MCP 不再提供任何删除生涯的入口。
//   删除唯一路径：打开青史 H5 事件详情页，由用户手动删除。
//   H5 路由：/#/pages/career/sub/eventDetail?event_id=xxx&uid=xxx（组织事件用 org_id + type=organization）
//   来源：核心代码/pages/career/sub/eventDetail.vue onLoad(L941-956)
server.tool(
  'qingshi_open_event',
  `打开青史 H5 的事件详情页（系统默认浏览器）。

🔴 **MCP 已不提供删除接口。**
   要删除事件时，调用本工具打开页面，让用户自己在页面上确认并删除。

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
    const base = H5_BASE
    let url
    if (orgId) {
      url = `${base}/#/pages/career/sub/eventDetail?event_id=${encodeURIComponent(eventId)}&org_id=${encodeURIComponent(orgId)}&type=organization`
    } else {
      url = `${base}/#/pages/career/sub/eventDetail?event_id=${encodeURIComponent(eventId)}&uid=${encodeURIComponent(targetUid || myUid)}`
    }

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
    autoApprove: z.boolean().optional().describe('默认 true'),
  },
  async ({ orgId, anchorUid, position, addUserUid, tmpUserData, autoApprove }) => {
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

    // 第 2 步：自动审批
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

🔴 HEIC/HEIF（苹果原图格式）不支持：扫描时会跳过并提示用户先导出为 JPG。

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
        '  支持：jpg/jpeg/png/webp/gif/bmp（HEIC/HEIF 不支持，请先导出为 JPG）。',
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
🔴 eventTag 必须从 25 个里选（先调 qingshi_event_tags）。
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
        return { content: [{ type: 'text', text: `🔴 第 ${no} 组 eventTag="${ev.eventTag}" 不合法！先调 qingshi_event_tags 看 25 个合法值。` }] }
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
    stopPreviewServer(id)
    if (!state) {
      return { content: [{ type: 'text', text: `没有找到可取消的导入任务${id ? `：${id}` : ''}` }] }
    }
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

🔴 HEIC/HEIF（苹果原图格式）不支持，手机上传页会直接拒绝；请先导出为 JPG。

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
      const ext = name.toLowerCase().split('.').pop()
      if (ext === 'heic' || ext === 'heif') {
        failed.push(`${name}：HEIC/HEIF 不支持，请手机导出为 JPG 后重新上传`)
        continue
      }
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

🔴 用免费服务（BigDataCloud），不需要 key；失败就不写地名，绝不编造。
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
  maxSize（可选）：缩略图最长边，默认 512`,
  {
    sessionId: z.string().optional().describe('任务 session_id，默认最近一次'),
    itemIds: z.array(z.string()).min(1).max(9).describe('要看图的 item_id，最多 9 个'),
    maxSize: z.number().optional().describe('缩略图最长边，默认 512'),
  },
  async ({ sessionId, itemIds, maxSize }) => {
    const { id, state } = await resolveImportState(sessionId)
    if (!state) return { content: [{ type: 'text', text: `🔴 找不到导入任务${id ? `：${id}` : ''}` }] }

    const size = Math.max(256, Math.min(1024, Number(maxSize) || 512))
    const blocks = [{
      type: 'text',
      text: `🖼️ 照片缩略图（${itemIds.length} 张，最长边 ${size}px）。仅用于判断画面主体，不要把这些图当原图上传。`,
    }]
    const thumbDir = join(sessionDir(id), 'thumbs')
    await mkdir(thumbDir, { recursive: true })

    for (const itemId of itemIds) {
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

// ─── 图片录入 V3 完成标记 ────────────────────────────────────────
const IMPORT_V3_TOOLS = 12

// ══════════════════════════════════════════════════════════════════
// Phase 1-5 全部完成！共 38 个工具注册完毕
// ══════════════════════════════════════════════════════════════════

// ─── 启动 ──────────────────────────────────────────────────────────
async function main() {
  // 启动时清理放弃的旧任务：超过 24 小时没更新的临时副本直接删（不碰用户原目录）
  const stale = await cleanupStaleSessions({ maxAgeMs: 24 * 60 * 60 * 1000 }).catch(() => ({ removed: 0 }))
  if (stale.removed) logger(`已清理 ${stale.removed} 个超过 24 小时的旧导入任务`)

  const transport = new StdioServerTransport()
  await server.connect(transport)
  logger(`MCP server ready: ${EVENT_TAGS.length} eventTags · API=${API_BASE}`)
  logger(`已注册 38 个工具：`)
  logger(`  Phase 1（2）：ping + event_tags`)
  logger(`  Phase 2（8）：login + me + profile + family_all + kinship + family_add + manageable_list + profile_update`)
  logger(`  Phase 3（7）：career_list + career_detail + org_career_list + org_career_detail + event_add + event_edit + open_event`)
  logger(`  ⛔ 已禁用：event_delete（删除只能由用户在 H5 页面手动操作）`)
  logger(`  Phase 4（6）：org_list + org_tree + org_branch + org_add_member + org_remove_member + org_invite_qr`)
  logger(`  Phase 5（12）：import_local_start + import_tools_check + import_optimize + import_classify + import_status + import_commit + import_cancel + import_phone_start + import_phone_pull + import_places + import_view_images + import_existing_events`)
}

main().catch((err) => {
  console.error('[qingshi-v2] 启动失败：', err)
  process.exit(1)
})
