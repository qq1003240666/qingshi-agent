// 本地照片导入任务：把用户目录里的图片**复制**到临时工作区，原文件一个字节都不动。
//
// 为什么复制而不是移动/改名：
//   后续要在临时副本上做无损压缩，上传的是压缩后的副本；
//   用户的原目录必须保持原样，任务结束后只清理临时目录。
//
// 临时目录结构（默认系统 TEMP）：
//   <tmp>/qingshi-import/<session_id>/
//       originals/...   用户照片的副本（保留相对目录结构）
//       state.json      任务状态（items / events / 上传结果 / 提交结果）
//
// state.json 是唯一事实来源：MCP 进程重启后靠它恢复任务。
import { createHash } from 'node:crypto'
import { copyFile, mkdir, open, readFile, readdir, rename, rm, stat, writeFile } from 'node:fs/promises'
import { basename, dirname, extname, join, relative, resolve, sep } from 'node:path'
import { tmpdir } from 'node:os'
import { readMeta } from './exif.js'
import { convertHeicToJpeg } from './heic.js'

const ROOT_DIR = join(tmpdir(), 'qingshi-import')
const STATE_VERSION = 1
const IMAGE_EXTS = new Set(['.jpg', '.jpeg', '.png', '.webp', '.gif', '.bmp'])
// 苹果原图格式：扫描阶段接受，复制时用 lib/heic.js 转成 JPG 副本，
// 这样预览、缩略图、无损压缩、上传走的都是同一条 JPG 链路。
const HEIC_EXTS = new Set(['.heic', '.heif'])

export const SESSION_STATUS = {
  draft: 'draft',
  waitingPhone: 'waiting_phone',
  scanned: 'scanned',
  classified: 'classified',
  committing: 'committing',
  done: 'done',
  canceled: 'canceled',
}

function nowText() {
  return new Date().toISOString()
}

export function sessionDir(sessionId) {
  return join(ROOT_DIR, String(sessionId || '').replace(/[^\w.-]/g, '_'))
}

function statePath(sessionId) {
  return join(sessionDir(sessionId), 'state.json')
}

function itemIdOf(relPath, size) {
  return createHash('sha1').update(`${relPath}\0${size}`).digest('hex').slice(0, 12)
}

/** 文件内容 SHA-1，只用于同尺寸文件的重复检测。 */
async function contentHash(filePath) {
  const hash = createHash('sha1')
  const handle = await open(filePath, 'r')
  try {
    const buffer = Buffer.alloc(1024 * 1024)
    let offset = 0
    while (true) {
      const { bytesRead } = await handle.read(buffer, 0, buffer.length, offset)
      if (!bytesRead) break
      hash.update(buffer.subarray(0, bytesRead))
      offset += bytesRead
    }
  } finally {
    await handle.close()
  }
  return hash.digest('hex')
}

async function pathExists(target) {
  try {
    await stat(target)
    return true
  } catch {
    return false
  }
}

/** 原子写 state.json；每次写都把 version +1，预览页靠它判断要不要重渲染。 */
export async function saveState(state) {
  if (!state || !state.session_id) throw new Error('state 缺少 session_id')
  state.version = (Number(state.version) || 0) + 1
  state.updated_at = nowText()
  const dir = sessionDir(state.session_id)
  await mkdir(dir, { recursive: true })
  const target = statePath(state.session_id)
  const temp = `${target}.tmp`
  await writeFile(temp, JSON.stringify(state, null, 2), 'utf8')
  await rename(temp, target)
  await rememberLast(state.session_id)
  return state
}

export async function loadState(sessionId) {
  if (!sessionId) return null
  try {
    const text = await readFile(statePath(sessionId), 'utf8')
    const parsed = JSON.parse(text)
    return parsed && parsed.session_id ? parsed : null
  } catch {
    return null
  }
}

async function rememberLast(sessionId) {
  try {
    await mkdir(ROOT_DIR, { recursive: true })
    await writeFile(join(ROOT_DIR, 'last-session.json'), JSON.stringify({
      session_id: sessionId,
      updated_at: nowText(),
    }), 'utf8')
  } catch {
    // 记录失败不影响主流程
  }
}

/** 不传 sessionId 时取最近一次任务（用于 MCP 重启后恢复）。 */
export async function latestSessionId() {
  try {
    const text = await readFile(join(ROOT_DIR, 'last-session.json'), 'utf8')
    const data = JSON.parse(text)
    return String(data.session_id || '') || ''
  } catch {
    return ''
  }
}

/**
 * 启动时清理放弃的旧任务：超过 maxAgeMs（默认 24 小时）没更新过的任务目录直接删。
 * 只清临时目录，不碰用户原目录。
 */
export async function cleanupStaleSessions({ maxAgeMs = 24 * 60 * 60 * 1000 } = {}) {
  let entries = []
  try {
    entries = await readdir(ROOT_DIR, { withFileTypes: true })
  } catch {
    return { removed: 0, kept: 0 }
  }
  const cutoff = Date.now() - maxAgeMs
  let removed = 0
  let kept = 0

  for (const entry of entries) {
    if (!entry.isDirectory()) continue
    const dir = join(ROOT_DIR, entry.name)
    let updated = 0
    try {
      const parsed = JSON.parse(await readFile(join(dir, 'state.json'), 'utf8'))
      updated = Date.parse(parsed.updated_at || parsed.created_at || '') || 0
    } catch {
      // 没有 state.json 或坏文件：用目录 mtime 兜底
    }
    if (!updated) {
      const info = await stat(dir).catch(() => null)
      updated = info ? info.mtimeMs : 0
    }
    if (updated && updated < cutoff) {
      await rm(dir, { recursive: true, force: true }).catch(() => {})
      removed += 1
    } else {
      kept += 1
    }
  }

  // last-session 指向的任务已被清掉时，把指针一起删掉
  const last = await latestSessionId()
  if (last && !(await sessionExists(last))) {
    await rm(join(ROOT_DIR, 'last-session.json'), { force: true }).catch(() => {})
  }
  return { removed, kept }
}

/** 新建一个空任务状态。source = desktop / phone。 */
export function newState({ sessionId, source = 'desktop', targetUid = '', targetName = '', targetAvatar = '', phoneToken = '' }) {
  const created = nowText()
  return {
    version: STATE_VERSION,
    session_id: String(sessionId),
    source,
    status: source === 'phone' ? SESSION_STATUS.waitingPhone : SESSION_STATUS.draft,
    target_uid: String(targetUid || ''),
    target_name: String(targetName || ''),
    target_avatar: String(targetAvatar || ''),
    phone_token: String(phoneToken || ''),
    created_at: created,
    updated_at: created,
    compression: {
      asked: false,
      enabled: false,
      done: false,
      checked_at: '',
      note: '',
      saved_bytes: 0,
      tools: {},
    },
    items: [],
    events: [],
    discarded: [],
    // 逆地理编码缓存：坐标（保留 4 位小数）→ 地名结果，避免重复请求
    geocode_cache: {},
    // 已经过用户同意、可以交给宿主 AI 看的照片 item_id。
    // 逐张记录：后来新增的照片要重新问一次，不能靠「任务级一次同意」全打包。
    view_consented_item_ids: [],
    view_consented_at: {},
    commit: {
      started_at: '',
      finished_at: '',
      event_ids: [],
      failures: [],
    },
  }
}

// ─── 扫描（只读）──────────────────────────────────────────────────

async function walkImages(target, rootIndex, depth, out, skipped, limit) {
  if (out.length >= limit) return
  let info
  try {
    info = await stat(target)
  } catch (error) {
    skipped.push(`${target}（读不到：${error.code || error.message}）`)
    return
  }
  if (info.isDirectory()) {
    if (depth >= 8) {
      skipped.push(`${target}（目录层级过深）`)
      return
    }
    let entries
    try {
      entries = await readdir(target, { withFileTypes: true })
    } catch (error) {
      skipped.push(`${target}（目录打不开：${error.code || error.message}）`)
      return
    }
    entries.sort((a, b) => a.name.localeCompare(b.name))
    for (const entry of entries) {
      if (out.length >= limit) return
      if (entry.name.startsWith('.')) continue
      await walkImages(resolve(target, entry.name), rootIndex, depth + 1, out, skipped, limit)
    }
    return
  }
  if (!info.isFile()) return
  const ext = extname(target).toLowerCase()
  if (!IMAGE_EXTS.has(ext) && !HEIC_EXTS.has(ext)) return
  out.push({ file: target, rootIndex, size: info.size, heic: HEIC_EXTS.has(ext) })
}

async function collectImages(paths, { maxFiles = 200 } = {}) {
  const collected = []
  const skipped = []
  const hardLimit = maxFiles + 1
  for (let i = 0; i < paths.length; i += 1) {
    if (collected.length >= hardLimit) break
    await walkImages(resolve(String(paths[i])), i, 0, collected, skipped, hardLimit)
  }
  const truncated = collected.length > maxFiles
  if (truncated) collected.length = maxFiles
  return { files: collected, skipped, truncated }
}

function relPathFor(file, rootIndex, sourceRoot, totalRoots) {
  const raw = String(relative(sourceRoot, file) || '')
  const clean = (raw && !raw.startsWith('..') ? raw : basename(file)).split(sep).join('/')
  return totalRoots > 1 ? `${rootIndex + 1}/${clean}` : clean
}

// ─── 导入目录 ─────────────────────────────────────────────────────

/**
 * 把用户目录里的图片复制到临时工作区，并写入拍摄信息。
 * 🔴 只读源目录：只 copyFile，不 rename / 不删除 / 不写源文件。
 */
export async function importFromPaths(state, { paths, maxFiles = 200, logger } = {}) {
  const list = (Array.isArray(paths) ? paths : [paths]).map((p) => String(p || '').trim()).filter(Boolean)
  if (!list.length) throw new Error('没有给出要整理的目录')

  const scan = await collectImages(list, { maxFiles })
  const originalsDir = join(sessionDir(state.session_id), 'originals')
  await mkdir(originalsDir, { recursive: true })

  const seen = new Set()
  // 同尺寸的文件才可能内容重复；只对这些文件算内容哈希，避免全量读盘。
  const sizeCounts = new Map()
  for (const entry of scan.files) sizeCounts.set(entry.size, (sizeCounts.get(entry.size) || 0) + 1)
  const seenContent = new Set()
  const items = []
  const skipped = [...scan.skipped]

  for (const entry of scan.files) {
    // HEIC/HEIF 副本统一存成 .jpg，避免 heic 后缀流进预览、压缩和 OSS
    let rel_path = relPathFor(entry.file, entry.rootIndex, resolve(String(list[entry.rootIndex])), list.length)
    if (entry.heic) rel_path = rel_path.replace(/\.(heic|heif)$/i, '.jpg')
    const item_id = itemIdOf(rel_path, entry.size)
    if (seen.has(item_id)) {
      skipped.push(`${entry.file}（重复文件，已跳过）`)
      continue
    }
    seen.add(item_id)

    if ((sizeCounts.get(entry.size) || 0) > 1) {
      const hash = await contentHash(entry.file).catch(() => '')
      if (hash && seenContent.has(hash)) {
        skipped.push(`${entry.file}（内容重复，已跳过）`)
        continue
      }
      if (hash) seenContent.add(hash)
    }

    const dest = join(originalsDir, ...rel_path.split('/'))
    let bytes = entry.size
    try {
      await mkdir(dirname(dest), { recursive: true })
      if (entry.heic) {
        // 转换失败（系统没有 HEIC 解码器）就跳过这一张，其它照片照常导入
        let converted = null
        try {
          converted = await convertHeicToJpeg(entry.file)
          await copyFile(converted.path, dest)
          bytes = (await stat(dest)).size
          logger?.(`HEIC 已转 JPG（${converted.strategy}）：${rel_path}`)
        } catch (error) {
          skipped.push(`${entry.file}（${String(error.message || error).split('\n')[0]}）`)
          continue
        } finally {
          if (converted?.cleanup) await converted.cleanup()
        }
      } else {
        await copyFile(entry.file, dest)
      }
    } catch (error) {
      skipped.push(`${entry.file}（复制失败：${error.code || error.message}）`)
      continue
    }

    // 拍摄信息只认 EXIF。
    // · 普通照片：从**原文件**读，避免副本 mtime 变成复制时间
    // · HEIC：先读原图容器里的 EXIF（exif.js 支持 HEIF 的 Exif item），
    //   容器里没有再看转换后的 JPG 有没有被解码器保留 EXIF（Windows WIC 常常不保留）。
    //   两处都没有就是「时间待确认」，绝不按文件名或文件时间补。
    let meta = await readMeta(entry.file, { exifOnly: true }).catch(() => null)
    if (entry.heic && !meta?.takenAt) {
      meta = await readMeta(dest, { exifOnly: true }).catch(() => null)
    }
    const item = {
      item_id,
      rel_path,
      name: basename(dest),
      bytes,
      format: extname(rel_path).replace('.', '').toLowerCase(),
      taken_at: meta?.takenAt || '',
      time_source: meta?.timeSource || '',
      gps: meta?.gps || null,
      camera: meta?.camera || '',
      width: meta?.width || 0,
      height: meta?.height || 0,
      thumb: '',
      compressed: null,
      converted_from: entry.heic ? 'heic' : '',
      upload: { upload_file_id: '', url: '', content_type: '', object_key: '' },
    }

    items.push(item)
    logger?.(`已复制 ${rel_path}`)
  }

  items.sort((a, b) => String(a.taken_at).localeCompare(String(b.taken_at)) || a.rel_path.localeCompare(b.rel_path))

  state.items = items
  state.status = SESSION_STATUS.scanned
  state.scan = {
    paths: list,
    total: items.length,
    truncated: scan.truncated,
    skipped: skipped.slice(0, 40),
    scanned_at: nowText(),
  }
  await saveState(state)
  return { state, skipped, truncated: scan.truncated }
}

/** 手机上传的文件已经下载到 originals 后，登记成 items。 */
export async function importDownloadedFiles(state, files = [], { logger } = {}) {
  const originalsDir = join(sessionDir(state.session_id), 'originals')
  await mkdir(originalsDir, { recursive: true })
  const items = []
  const usedNames = new Map()
  const sizeList = []
  for (const file of files) {
    const info = await stat(file.path).catch(() => null)
    if (info) sizeList.push(info.size)
  }
  const sizeCounts = new Map()
  for (const size of sizeList) sizeCounts.set(size, (sizeCounts.get(size) || 0) + 1)
  const seenContent = new Set()

  for (const file of files) {
    const rawName = String(file.name || basename(file.path) || 'photo.jpg')
    // 手机端可能直接把 iPhone 原图（HEIC/HEIF）传上来，这里和电脑目录走同一条转换链路
    const isHeic = HEIC_EXTS.has(extname(rawName).toLowerCase()) || HEIC_EXTS.has(extname(file.path).toLowerCase())
    const fileName = isHeic ? rawName.replace(/\.(heic|heif)$/i, '.jpg') : rawName
    const count = usedNames.get(fileName) || 0
    usedNames.set(fileName, count + 1)
    const safeName = count ? `${fileName.replace(/(\.[^.]+)$/, '')}_${count + 1}${extname(fileName)}` : fileName
    const rel_path = safeName.split(sep).join('/')
    const dest = join(originalsDir, ...rel_path.split('/'))

    const srcInfo = await stat(file.path)
    if ((sizeCounts.get(srcInfo.size) || 0) > 1) {
      const hash = await contentHash(file.path).catch(() => '')
      if (hash && seenContent.has(hash)) continue
      if (hash) seenContent.add(hash)
    }

    if (isHeic) {
      let converted = null
      try {
        converted = await convertHeicToJpeg(file.path)
        await mkdir(dirname(dest), { recursive: true })
        await copyFile(converted.path, dest)
        logger?.(`HEIC 已转 JPG（${converted.strategy}）：${safeName}`)
      } catch (error) {
        logger?.(`HEIC 转换失败，已跳过 ${safeName}：${String(error.message || error).split('\n')[0]}`)
        continue
      } finally {
        if (converted?.cleanup) await converted.cleanup()
      }
    } else {
      await mkdir(dirname(dest), { recursive: true })
      await copyFile(file.path, dest)
    }
    const info = await stat(dest)
    const item_id = itemIdOf(rel_path, info.size)

    // 手机下载的文件同样只认 EXIF：先读原文件，HEIC 容器读不到再看转换后的 JPG。
    // 后端不解析拍摄时间，file.taken_at 只是预留字段，这里不采信。
    let meta = await readMeta(file.path, { exifOnly: true }).catch(() => null)
    if (isHeic && !meta?.takenAt) {
      meta = await readMeta(dest, { exifOnly: true }).catch(() => null)
    }
    items.push({
      item_id,
      rel_path,
      name: safeName,
      bytes: info.size,
      format: extname(safeName).replace('.', '').toLowerCase(),
      taken_at: meta?.takenAt || '',
      time_source: meta?.timeSource || '',
      gps: meta?.gps || file.gps || null,
      camera: meta?.camera || '',
      width: meta?.width || 0,
      height: meta?.height || 0,
      thumb: '',
      compressed: null,
      converted_from: isHeic ? 'heic' : '',
      upload: { upload_file_id: '', url: '', content_type: '', object_key: '' },
    })
    logger?.(`已下载 ${safeName}`)
  }

  items.sort((a, b) => String(a.taken_at).localeCompare(String(b.taken_at)) || a.rel_path.localeCompare(b.rel_path))
  state.items = items
  state.status = SESSION_STATUS.scanned
  state.phone_token = ''
  await saveState(state)
  return items
}

// ─── 时间聚类（只按 EXIF）────────────────────────────────────────
//
// 只把 time_source=exif 的照片纳入时间聚类；没有 EXIF 的照片放进 untimed，
// 由 AI 问用户要日期后再分组。默认间隔超过 48 小时就切成新簇。
const HOUR_MS = 60 * 60 * 1000

function gpsOf(item) {
  const lat = Number(item?.gps?.lat ?? item?.gps?.latitude)
  const lon = Number(item?.gps?.lon ?? item?.gps?.longitude)
  if (!Number.isFinite(lat) || !Number.isFinite(lon)) return null
  return { lat, lon }
}

/**
 * 生成时间候选簇，供 AI 在此基础上用画面主体做合并/拆分。
 * @returns {{ maxGapHours:number, clusters:Array, untimed:Array }}
 */
export function buildTimeClusters(state, { maxGapHours = 48 } = {}) {
  const timed = []
  const untimed = []
  for (const item of state.items || []) {
    if (item.taken_at && item.time_source === 'exif') timed.push(item)
    else untimed.push(item)
  }
  timed.sort((a, b) => String(a.taken_at).localeCompare(String(b.taken_at)) || a.rel_path.localeCompare(b.rel_path))

  const groups = []
  let current = null
  for (const item of timed) {
    const ms = Date.parse(String(item.taken_at).replace(' ', 'T'))
    if (!Number.isFinite(ms)) {
      untimed.push(item)
      continue
    }
    if (!current || ms - current.lastMs > maxGapHours * HOUR_MS) {
      current = { lastMs: ms, items: [] }
      groups.push(current)
    }
    current.items.push(item)
    current.lastMs = ms
  }

  const clusters = groups.map((group, index) => {
    const list = group.items
    const dates = Array.from(new Set(list.map((item) => String(item.taken_at).slice(0, 10)))).sort()
    const gpsMap = new Map()
    for (const item of list) {
      const point = gpsOf(item)
      if (!point) continue
      const key = `${point.lat.toFixed(4)},${point.lon.toFixed(4)}`
      const row = gpsMap.get(key) || { lat: Number(point.lat.toFixed(4)), lon: Number(point.lon.toFixed(4)), count: 0 }
      row.count += 1
      gpsMap.set(key, row)
    }
    return {
      index,
      start_at: list[0]?.taken_at || '',
      end_at: list[list.length - 1]?.taken_at || '',
      start_date: dates[0] || '',
      end_date: dates[dates.length - 1] || '',
      days: dates.length,
      count: list.length,
      item_ids: list.map((item) => item.item_id),
      gps: Array.from(gpsMap.values()).sort((a, b) => b.count - a.count).slice(0, 6),
      stage_hint: dates.length >= 2,
    }
  })

  return { maxGapHours, clusters, untimed }
}

/** item 对应的可预览本地文件（就是 originals 里的副本）。 */
export function previewPathOf(state, itemId) {
  const item = (state.items || []).find((row) => row.item_id === itemId)
  if (!item) return null
  const dir = sessionDir(state.session_id)
  const rel = item.thumb || join('originals', ...String(item.rel_path).split('/'))
  const full = resolve(dir, rel)
  // 防穿越：必须落在任务目录内
  if (!full.startsWith(resolve(dir) + sep)) return null
  return { path: full, item }
}

/** 供预览页展示的只读数据：不含任何本地路径 / token。 */
export function publicState(state) {
  const items = state.items || []
  const eventByItem = new Map()
  for (const ev of state.events || []) {
    for (const id of ev.item_ids || []) {
      if (!eventByItem.has(id)) eventByItem.set(id, ev)
    }
  }
  return {
    version: state.version,
    session_id: state.session_id,
    source: state.source,
    status: state.status,
    target_name: state.target_name || '',
    target_avatar: state.target_avatar || '',
    created_at: state.created_at,
    updated_at: state.updated_at,
    stats: {
      items: items.length,
      events: (state.events || []).filter((ev) => !ev.discard).length,
      bytes: items.reduce((sum, item) => sum + (item.bytes || 0), 0),
      uploaded: items.filter((item) => item.upload?.upload_file_id).length,
      written: (state.events || []).filter((ev) => ev.status === 'written').length,
    },
    compression: {
      asked: !!state.compression?.asked,
      enabled: !!state.compression?.enabled,
      done: !!state.compression?.done,
      saved_bytes: state.compression?.saved_bytes || 0,
      note: state.compression?.note || '',
    },
    events: (state.events || []).map((ev) => ({
      index: ev.index,
      title: ev.title,
      content: ev.content,
      event_tag: ev.event_tag,
      start_date: ev.start_date,
      end_date: ev.end_date || '',
      is_Stage: !!ev.is_Stage,
      location: ev.location || { name: '', address: '' },
      classification_basis: ev.classification_basis || '',
      mode: ev.mode || 'new',
      existing_event_id: ev.existing_event_id || '',
      existing_event_title: ev.existing_event_title || '',
      append_modify: ev.append_modify || 'none',
      date_source: ev.date_source || '',
      discard: !!ev.discard,
      status: ev.status || 'planned',
      error: ev.error || '',
      image_count: (ev.item_ids || []).length,
      item_ids: ev.item_ids || [],
    })),
    discarded: state.discarded || [],
    items: items.map((item) => {
      const ev = eventByItem.get(item.item_id)
      const gps = item.gps || null
      const lat = Number(gps?.lat ?? gps?.latitude)
      const lon = Number(gps?.lon ?? gps?.longitude)
      const placeKey = Number.isFinite(lat) && Number.isFinite(lon)
        ? `${lat.toFixed(4)},${lon.toFixed(4)}`
        : ''
      return {
        item_id: item.item_id,
        name: item.name,
        taken_at: item.taken_at,
        time_source: item.time_source,
        bytes: item.bytes,
        format: item.format,
        width: item.width || 0,
        height: item.height || 0,
        camera: item.camera || '',
        gps: Number.isFinite(lat) && Number.isFinite(lon) ? { lat, lon } : null,
        place: placeKey ? (state.geocode_cache?.[placeKey]?.name || '') : '',
        // 单张没有独立分析时，用所属事件的分类依据/内容兜底
        analysis: String(item.analysis || ev?.classification_basis || ev?.content || '')
          .replace(/\s+/g, ' ').trim().slice(0, 300),
        has_preview: true,
        event_index: ev ? ev.index : -1,
      }
    }),
    unassigned: items.filter((item) => !(state.events || []).some((ev) => (ev.item_ids || []).includes(item.item_id))).length,
  }
}

// ─── 分组计划 ─────────────────────────────────────────────────────

/**
 * 全量重写分组计划。AI 每次改分类都传完整的 plannedEvents，
 * 避免增量补丁出现「旧分组残留」。
 */
export async function applyPlan(state, plannedEvents = []) {
  const known = new Set((state.items || []).map((item) => item.item_id))
  const events = []
  const discarded = []
  // 一张照片只能属于一个事件：重复出现的 item_id 以第一次为准，后面的忽略
  const used = new Set()
  let duplicates = 0

  plannedEvents.forEach((raw, index) => {
    const requested = (raw.itemIds || []).map(String)
    let unknown = 0
    const itemIds = requested.filter((id) => {
      if (!known.has(id)) {
        unknown += 1
        return false
      }
      if (used.has(id)) {
        duplicates += 1
        return false
      }
      used.add(id)
      return true
    })
    const event = {
      index,
      title: String(raw.title || '').trim(),
      content: String(raw.content || ''),
      event_tag: String(raw.eventTag || raw.event_tag || '').trim(),
      start_date: String(raw.startDate || raw.start_date || '').trim(),
      end_date: String(raw.endDate || raw.end_date || ''),
      is_Stage: Boolean(raw.isStage ?? raw.is_Stage) || Boolean(raw.endDate || raw.end_date),
      location: {
        name: String(raw.location?.name || '').trim(),
        address: String(raw.location?.address || '').trim(),
        latitude: Number(raw.location?.latitude) || 0,
        longitude: Number(raw.location?.longitude) || 0,
      },
      item_ids: itemIds,
      classification_basis: String(raw.classificationBasis || raw.classification_basis || ''),
      // 追加到已有事件：mode=append；append_modify 控制允许改哪些字段
      //   none  = 只加图片（默认）
      //   dates = 加图片 + 允许改日期 / 阶段
      //   all   = 加图片 + 允许改标题 / 内容 / 标签 / 地点
      mode: String(raw.existingEventId || raw.existing_event_id || '').trim() ? 'append' : 'new',
      existing_event_id: String(raw.existingEventId || raw.existing_event_id || '').trim(),
      existing_event_title: String(raw.existingEventTitle || raw.existing_event_title || '').trim(),
      append_modify: ['none', 'dates', 'all'].includes(String(raw.appendModify || raw.append_modify || ''))
        ? String(raw.appendModify || raw.append_modify)
        : 'none',
      append_done: false,
      date_source: String(raw.dateSource || raw.date_source || '').trim(),
      discard: Boolean(raw.discard),
      status: 'planned',
      event_id: '',
      error: '',
      unknown_items: unknown,
    }
    if (!event.is_Stage) event.end_date = ''
    if (event.discard) discarded.push(...itemIds)
    events.push(event)
  })

  state.events = events
  state.discarded = Array.from(new Set(discarded))
  state.plan_duplicates = duplicates
  state.status = SESSION_STATUS.classified
  await saveState(state)
  return state
}

// ─── 无损压缩 ─────────────────────────────────────────────────────

/** 查看 jpegtran / oxipng 是否可用（不发请求、不安装）。 */
export async function toolsStatus(workspaceDir) {
  const { ensureTool } = await import('./lossless-tools.js')
  const out = {}
  for (const name of ['jpegtran', 'oxipng']) {
    out[name] = await ensureTool(name, { workspaceDir, allowInstall: false })
  }
  return out
}

/** 提前把工具下载安装到插件 tools/（用户同意后用，配套 tools_check 的 install）。 */
export async function installTools(workspaceDir, logger) {
  const { ensureTool } = await import('./lossless-tools.js')
  const out = {}
  for (const name of ['jpegtran', 'oxipng']) {
    out[name] = await ensureTool(name, { workspaceDir, allowInstall: true, logger })
  }
  return out
}

/**
 * 对临时副本做无损压缩（绝不碰用户原文件）。
 * 只处理 jpg/jpeg/png；其它格式原样保留。
 */
export async function optimizeCopies(state, { workspaceDir, allowInstall = false, logger } = {}) {
  const { optimizeImageInPlace } = await import('./lossless-tools.js')
  const originalsDir = join(sessionDir(state.session_id), 'originals')
  let before = 0
  let after = 0
  const notes = []

  for (const item of state.items || []) {
    if (!['jpg', 'jpeg', 'png'].includes(item.format)) continue
    const filePath = join(originalsDir, ...String(item.rel_path).split('/'))
    const result = await optimizeImageInPlace(filePath, { workspaceDir, allowInstall, logger })
    before += result.bytesBefore || 0
    after += result.bytesAfter || 0
    if (result.tool) {
      item.bytes = result.bytesAfter
      item.compressed = {
        tool: result.tool,
        bytes_before: result.bytesBefore,
        bytes_after: result.bytesAfter,
      }
    }
    if (result.note) notes.push(`${item.name}：${result.note}`)
  }

  state.compression = {
    ...state.compression,
    asked: true,
    enabled: true,
    done: true,
    checked_at: nowText(),
    saved_bytes: Math.max(before - after, 0),
    note: notes.slice(0, 3).join('；'),
  }
  await saveState(state)
  return { before, after, saved: Math.max(before - after, 0), notes }
}

export async function cleanupSession(sessionId) {
  try {
    await rm(sessionDir(sessionId), { recursive: true, force: true })
    return true
  } catch {
    return false
  }
}

export async function sessionExists(sessionId) {
  return pathExists(statePath(sessionId))
}
