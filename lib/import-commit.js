// 唯一写入路径：插件本地任务 → 正式桶上传 → /add_event → 回填 /import/session_done。
//
// 为什么不用后端 /import/commit：
//   线上后端的 commit 内部调用 add_event 的 token/字段问题尚未部署修复，
//   走它会出现「staging 被清空但写入 0 条」。所以上传和写入都由插件完成。
//
// 幂等：
//   · 图片上传成功后把 upload_file_id / url 写进 state.json，重试时直接复用
//   · 事件写入成功后标记 status=written + event_id，重试时跳过
import { stat } from 'node:fs/promises'
import { join } from 'node:path'
import { createUploader } from './upload.js'
import { cleanupSession, loadState, saveState, sessionDir, SESSION_STATUS } from './local-import.js'
import { stopPreviewServer } from './preview-server.js'

function itemFilePath(state, item) {
  return join(sessionDir(state.session_id), 'originals', ...String(item.rel_path).split('/'))
}

function pickEventData(result) {
  const data = result?.data && typeof result.data === 'object' ? result.data : {}
  return data.event_data || result?.event_data || (data.event_id ? data : {})
}

function mergeMediaList(oldList, newList) {
  const map = new Map()
  for (const row of [...(Array.isArray(oldList) ? oldList : []), ...(Array.isArray(newList) ? newList : [])]) {
    const uploadFileId = String(row?.upload_file_id || '').trim()
    if (!uploadFileId) continue
    map.set(uploadFileId, {
      upload_file_id: uploadFileId,
      url: String(row.url || ''),
      content_type: String(row.content_type || 'image/jpeg'),
    })
  }
  return Array.from(map.values())
}

/**
 * 把新图片追加到已有事件：读取原事件 → 合并 media_list → edit_event。
 * 默认只改 media_list；append_modify=dates/all 才改日期或其它字段。
 */
async function appendToExistingEvent(state, ev, newMedia, authed, logger) {
  const eventId = String(ev.existing_event_id || '').trim()
  if (!eventId) return { ok: false, error: '缺少 existing_event_id' }

  const got = await authed('/get_event', { event_id: eventId })
  if (got?.code !== 200) {
    return { ok: false, error: `读取已有事件失败：${got?.message || got?.code || '未知'}` }
  }
  const old = pickEventData(got)
  if (!old || !old.event_id) return { ok: false, error: '已有事件不存在' }

  const owner = String(old.of_uid || old.of_id || old.uid || '').trim()
  if (owner && owner !== String(state.target_uid)) {
    return { ok: false, error: '这条事件不属于任务归属人，不能追加' }
  }

  const mediaList = mergeMediaList(old.media_list, newMedia)
  const modify = ev.append_modify || 'none'
  const useDates = modify === 'dates' || modify === 'all'
  const useAll = modify === 'all'
  const oldIsStage = Boolean(old.is_Stage ?? old.is_stage)

  const body = {
    event_id: eventId,
    title: useAll && ev.title ? ev.title : (old.title || ev.title || ''),
    content: useAll ? (ev.content ?? old.content ?? '') : (old.content || ''),
    start_date: useDates && ev.start_date ? ev.start_date : (old.start_date || ev.start_date || ''),
    event_tag: useAll && ev.event_tag ? ev.event_tag : (old.event_tag || ev.event_tag || 'record'),
    is_Stage: useDates ? Boolean(ev.is_Stage) : oldIsStage,
    media_list: mediaList,
  }
  const nextEndDate = useDates
    ? (ev.is_Stage ? (ev.end_date || '') : '')
    : (oldIsStage ? (old.end_date || '') : '')
  if (nextEndDate) body.end_date = nextEndDate

  const location = useAll && ev.location?.name ? ev.location : old.location
  if (location && (location.name || location.address || location.latitude)) body.location = location

  let lastError = ''
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const result = await authed('/edit_event', body)
    if (result?.code === 200) {
      logger?.(`已追加图片到事件：${old.title || eventId}（${newMedia.length} 张）`)
      return { ok: true, eventId, title: old.title || ev.title || '' }
    }
    lastError = String(result?.message || `追加失败（${result?.code ?? '?'}）`)
  }
  return { ok: false, error: lastError || '追加失败' }
}

async function uploadItemOnce(state, item, authed, upload, logger) {
  const filePath = itemFilePath(state, item)
  const info = await stat(filePath)
  if (!info.isFile() || info.size <= 0) throw new Error('本地副本不存在或为空')
  const uploaded = await upload(authed, filePath, {
    uid: state.target_uid,
    fileName: item.name,
    bizType: 'career_media',
    targetType: 'user_profile',
  })
  item.upload = {
    upload_file_id: uploaded.upload_file_id || '',
    url: uploaded.url || '',
    content_type: uploaded.content_type || 'image/jpeg',
    object_key: uploaded.object_key || '',
  }
  if (!item.upload.upload_file_id || !item.upload.url) throw new Error('上传结果缺少 upload_file_id / url')
  logger?.(`已上传 ${item.name}`)
}

/**
 * 执行整个任务的写入。
 * @param {object} options
 * @param {string} options.sessionId
 * @param {Function} options.authed  request.httpRequest
 * @param {string} options.workspaceDir
 * @param {Function} [options.onProgress]
 */
export async function commitImport({ sessionId, authed, workspaceDir, logger, onProgress }) {
  const state = await loadState(sessionId)
  if (!state) return { ok: false, message: '任务不存在或已被清理' }
  if (!state.items?.length) return { ok: false, message: '任务里没有照片' }

  const planned = (state.events || []).filter((ev) => !ev.discard)
  if (!planned.length) return { ok: false, message: '还没有分组结果，先调 qingshi_import_classify' }

  state.status = SESSION_STATUS.committing
  state.commit.started_at = new Date().toISOString()
  await saveState(state)

  const upload = createUploader({ logger })
  const failures = []

  // ① 逐张上传（已上传的复用），把结果落盘。
  //    只上传被分到“要录入”的事件里的照片；discard 组的照片不进正式桶。
  const neededIds = new Set(planned.flatMap((ev) => ev.item_ids || []))
  const uploadItems = state.items.filter((item) => neededIds.has(item.item_id))
  const total = uploadItems.length
  for (let i = 0; i < uploadItems.length; i += 1) {
    const item = uploadItems[i]
    if (item.upload?.upload_file_id && item.upload?.url) {
      onProgress?.(i + 1, total, item.name)
      continue
    }
    try {
      await uploadItemOnce(state, item, authed, upload, logger)
    } catch (firstError) {
      // 单张重试一次，仍然失败就记账，不中断其它图片
      try {
        await uploadItemOnce(state, item, authed, upload, logger)
      } catch (secondError) {
        item.upload = { ...item.upload, error: String(secondError?.message || secondError) }
        failures.push({ type: 'upload', name: item.name, error: item.upload.error })
      }
    }
    await saveState(state)
    onProgress?.(i + 1, total, item.name)
  }

  // ② 逐条写生涯（新建 add_event / 追加 edit_event）
  const eventIds = []
  let appended = 0
  for (const ev of state.events) {
    if (ev.discard) continue
    const isAppend = ev.mode === 'append' && ev.existing_event_id
    if (ev.status === 'written' && ev.event_id && (!isAppend || ev.append_done)) {
      eventIds.push(ev.event_id)
      continue
    }
    const assigned = (ev.item_ids || [])
      .map((id) => (state.items || []).find((item) => item.item_id === id))
      .filter(Boolean)
    // 这一组还有图片没上传成功时先不写事件，避免写出一条缺图的事件；
    // 重试时 upload 会先补传，成功后再写。
    const missing = assigned.filter((item) => !item.upload?.upload_file_id || !item.upload?.url)
    if (missing.length) {
      ev.status = 'failed'
      ev.error = `${missing.length} 张图片上传失败`
      failures.push({ type: 'event', title: ev.title, error: ev.error })
      await saveState(state)
      continue
    }
    const media_list = assigned.map((item) => ({
      upload_file_id: item.upload.upload_file_id,
      url: item.upload.url,
      content_type: item.upload.content_type || 'image/jpeg',
    }))

    if (isAppend) {
      const appendedResult = await appendToExistingEvent(state, ev, media_list, authed, logger)
      if (appendedResult.ok) {
        ev.status = 'written'
        ev.event_id = appendedResult.eventId
        ev.append_done = true
        ev.appended_media_count = media_list.length
        ev.error = ''
        eventIds.push(appendedResult.eventId)
        appended += 1
      } else {
        ev.status = 'failed'
        ev.error = appendedResult.error || '追加失败'
        failures.push({ type: 'event', title: ev.title, error: ev.error })
      }
      await saveState(state)
      continue
    }

    const body = {
      title: ev.title,
      content: ev.content || '',
      start_date: ev.start_date,
      event_tag: ev.event_tag,
      is_Stage: !!ev.is_Stage,
      of_type: 'user',
      uid: state.target_uid,
      of_id: state.target_uid,
      media_list,
    }
    if (ev.is_Stage && ev.end_date) body.end_date = ev.end_date
    if (ev.location && (ev.location.name || ev.location.address)) body.location = ev.location

    let lastError = ''
    let eventId = ''
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const result = await authed('/add_event', body)
      if (result?.code === 200) {
        eventId = String(result.event_id || result.data?.event_id || '')
        break
      }
      lastError = String(result?.message || `写入失败（${result?.code ?? '?'}）`)
    }

    if (eventId) {
      ev.status = 'written'
      ev.event_id = eventId
      ev.error = ''
      eventIds.push(eventId)
      logger?.(`已写入事件：${ev.title}`)
    } else {
      ev.status = 'failed'
      ev.error = lastError || '写入失败'
      failures.push({ type: 'event', title: ev.title, error: ev.error })
    }
    await saveState(state)
  }

  // ③ 回填后端任务（记录结果，不是写入路径）
  const stats = {
    items_total: state.items.length,
    items_uploaded: state.items.filter((item) => item.upload?.upload_file_id).length,
    events_written: eventIds.length,
    events_created: eventIds.length - appended,
    events_appended: appended,
    events_failed: failures.filter((row) => row.type === 'event').length,
  }
  // finish_session 会无条件把后端状态置 done，所以只在全部成功时回填；
  // 有失败时保留任务状态，方便重试和排查。
  const done = failures.length
    ? null
    : await authed('/import/session_done', {
      session_id: state.session_id,
      event_ids: eventIds,
      failures: [],
      stats,
      last_error: '',
    }).catch(() => null)

  state.commit.finished_at = new Date().toISOString()
  state.commit.event_ids = eventIds
  state.commit.failures = failures
  state.status = failures.length ? SESSION_STATUS.committing : SESSION_STATUS.done
  await saveState(state)

  // ④ 全部成功才清理临时目录；有失败时保留，方便重试
  let cleaned = false
  if (!failures.length) {
    stopPreviewServer(state.session_id)
    cleaned = await cleanupSession(state.session_id)
  }

  return {
    ok: failures.length === 0,
    sessionId,
    eventIds,
    written: eventIds.length,
    appended,
    planned: planned.length,
    failures,
    stats,
    cleaned,
    backendRecorded: done?.code === 200,
  }
}
