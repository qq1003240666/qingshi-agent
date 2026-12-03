// 本地只读预览页。
//
// 约束（来自产品决策）：
//   · 只 bind 127.0.0.1，端口随机，URL 里带一次性会话密钥
//   · 页面只读：所有编辑都在对话里由 AI 完成，页面只负责「看」
//   · 1 秒轮询 /api/state，version 变了才重渲染
//   · 图片按 item_id 白名单读取，页面和接口都不暴露本地路径
//   · 30 分钟没人访问自动关掉，不长期占端口
import { createServer } from 'node:http'
import { createReadStream } from 'node:fs'
import { randomBytes } from 'node:crypto'
import { loadState, previewPathOf, publicState, saveState } from './local-import.js'
import { EVENT_TAGS } from './event-tags.js'

const IDLE_MS = 30 * 60 * 1000
const servers = new Map()
const TAG_VALUES = new Set(EVENT_TAGS.map((item) => item.value))

const MIME_BY_EXT = {
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  png: 'image/png',
  webp: 'image/webp',
  gif: 'image/gif',
  bmp: 'image/bmp',
  tif: 'image/tiff',
  tiff: 'image/tiff',
  heic: 'image/heic',
  heif: 'image/heif',
}

function mimeOf(filePath) {
  const ext = String(filePath).toLowerCase().split('.').pop()
  return MIME_BY_EXT[ext] || 'application/octet-stream'
}

function readJsonBody(req, limit = 8 * 1024) {
  return new Promise((resolve, reject) => {
    let raw = ''
    req.on('data', (chunk) => {
      raw += chunk
      if (raw.length > limit) {
        reject(new Error('body too large'))
        req.destroy()
      }
    })
    req.on('end', () => {
      try {
        resolve(JSON.parse(raw || '{}'))
      } catch (error) {
        reject(error)
      }
    })
    req.on('error', reject)
  })
}

function renderHtml(title) {
  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>${title}</title>
<style>
  :root{
    --bg:#f5f6f8;--card:#fff;--text:#1f2328;--muted:#6b7280;--line:#e5e7eb;
    --accent:#2563eb;--accent-soft:#eaf2ff;--ok:#15803d;--warn:#b45309;--bad:#b91c1c;
  }
  *{box-sizing:border-box}
  body{margin:0;background:var(--bg);color:var(--text);font-family:system-ui,-apple-system,"Microsoft YaHei",sans-serif}
  header{position:sticky;top:0;z-index:5;background:rgba(255,255,255,.94);backdrop-filter:blur(8px);border-bottom:1px solid var(--line);padding:16px 24px}
  .row{display:flex;align-items:center;gap:12px;flex-wrap:wrap}
  h1{font-size:17px;margin:0;font-weight:600}
  .pill{font-size:12px;padding:3px 10px;border-radius:999px;background:var(--accent-soft);color:var(--accent)}
  .pill.ok{background:#e9f9ef;color:var(--ok)}
  .pill.warn{background:#fff7e6;color:var(--warn)}
  .pill.bad{background:#fdecec;color:var(--bad)}
  .readonly{font-size:12px;color:var(--muted);margin-left:auto}
  main{max-width:1080px;margin:0 auto;padding:24px}
  .person{display:flex;align-items:center;gap:14px;background:var(--card);border:1px solid var(--line);border-radius:14px;padding:14px 18px;margin-bottom:18px}
  .person-avatar{position:relative;width:56px;height:56px;border-radius:50%;overflow:hidden;background:#e8edf5;display:flex;align-items:center;justify-content:center;font-size:22px;font-weight:600;color:#64748b;flex:0 0 56px}
  .person-avatar img{position:absolute;inset:0;width:100%;height:100%;object-fit:cover;display:block}
  .person-label{font-size:12px;color:var(--muted)}
  .person-name{font-size:19px;font-weight:700;line-height:1.3}
  .summary{display:grid;grid-template-columns:repeat(auto-fit,minmax(130px,1fr));gap:12px;margin-bottom:20px}
  .stat{background:var(--card);border:1px solid var(--line);border-radius:12px;padding:14px 16px}
  .stat b{display:block;font-size:20px;margin-top:4px}
  .stat span{font-size:12px;color:var(--muted)}
  .notice{background:var(--accent-soft);color:#1e40af;border-radius:10px;padding:12px 16px;font-size:13px;margin-bottom:20px;line-height:1.6}
  .event{background:var(--card);border:1px solid var(--line);border-radius:14px;margin-bottom:16px;overflow:hidden}
  .event-head{display:flex;align-items:flex-start;gap:12px;padding:16px 18px;cursor:pointer;text-align:left}
  .event-head:hover{background:#fafbfc}
  .event-head-main{flex:1;min-width:0}
  .event-title-row{display:flex;align-items:center;gap:8px;flex-wrap:wrap}
  .event-no{font-size:12px;font-weight:700;color:var(--accent);background:var(--accent-soft);border-radius:6px;padding:2px 7px;white-space:nowrap}
  .event-title{font-size:17px;font-weight:700;min-width:0;word-break:break-word}
  .stage-badge{font-size:11px;padding:2px 8px;border-radius:999px;background:#eef2f7;color:#475569;white-space:nowrap}
  .stage-badge.is-stage{background:#e9f9ef;color:var(--ok)}
  .stage-badge.is-append{background:#fff7e6;color:var(--warn)}
  .event-date-row{display:flex;gap:6px;flex-wrap:wrap;margin-top:7px}
  .date-chip{font-size:12px;background:#f3f5f8;color:#475569;border-radius:6px;padding:2px 8px}
  .date-chip.is-end{background:#eef6ff;color:#1e40af}
  .event-tag-row{display:flex;align-items:center;gap:8px;margin-top:8px;flex-wrap:wrap}
  .tag-badge{font-size:12px;color:var(--muted)}
  .tag-static{font-size:12px;padding:3px 9px;border-radius:999px;background:var(--accent-soft);color:var(--accent)}
  .event-count{font-size:12px;color:var(--muted);margin-left:auto}
  .chev{color:var(--muted);font-size:12px;transition:transform .15s;padding-top:4px}
  .event.open .chev{transform:rotate(180deg)}
  .event-body{display:none;padding:0 18px 18px}
  .event.open .event-body{display:block}
  .append-note{background:#fff8e6;border:1px solid #f0c36d;color:#8a5a00;border-radius:8px;padding:8px 12px;font-size:13px;line-height:1.6;margin:0 0 12px}
  .tag-row{display:flex;align-items:center;gap:10px;margin:0 0 12px;font-size:13px;color:var(--muted)}
  .tag-select{font:inherit;font-size:13px;color:var(--text);padding:5px 10px;border:1px solid var(--line);border-radius:8px;background:#fff;cursor:pointer}
  .meta{font-size:12px;color:var(--muted);display:flex;gap:10px;flex-wrap:wrap;margin-bottom:10px}
  .content{font-size:14px;line-height:1.7;white-space:pre-wrap;margin:0 0 12px}
  .grid{display:grid;grid-template-columns:repeat(auto-fill,minmax(150px,1fr));gap:3px}
  .thumb{position:relative;margin:0;aspect-ratio:1;border-radius:6px;overflow:hidden;background:#eef1f5}
  .thumb{cursor:zoom-in}
  .thumb img{width:100%;height:100%;object-fit:cover;display:block}
  .thumb span{position:absolute;left:0;right:0;bottom:0;background:linear-gradient(transparent,rgba(0,0,0,.65));color:#fff;font-size:10px;padding:12px 6px 4px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
  .view-toggle{display:inline-flex;border:1px solid var(--line);border-radius:8px;overflow:hidden;margin:0 0 12px}
  .view-btn{background:#fff;border:0;padding:5px 11px;font:inherit;font-size:12px;color:var(--muted);cursor:pointer}
  .view-btn.active{background:var(--accent-soft);color:var(--accent);font-weight:600}
  .list{display:flex;flex-direction:column;gap:8px}
  .list-item{display:flex;gap:12px;border:1px solid var(--line);border-radius:10px;padding:10px;background:#fff}
  .list-thumb{width:92px;height:92px;flex:0 0 92px;border-radius:8px;overflow:hidden;background:#eef1f5;cursor:zoom-in}
  .list-thumb img{width:100%;height:100%;object-fit:cover;display:block}
  .list-info{flex:1;min-width:0;display:flex;flex-direction:column;gap:4px}
  .li-name{font-size:12px;color:var(--muted);white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
  .li-row{display:flex;gap:8px;font-size:13px;line-height:1.55}
  .li-label{flex:0 0 64px;color:var(--muted)}
  .li-value{flex:1;min-width:0;word-break:break-word;color:#374151}
  .li-analysis .li-value{color:#1f2328}
  @media (max-width:560px){.grid{grid-template-columns:repeat(auto-fill,minmax(104px,1fr))}.list-thumb{width:78px;height:78px;flex-basis:78px}.li-label{flex-basis:56px}}
  .viewer{position:fixed;inset:0;z-index:50;background:rgba(10,12,16,.9);display:flex;flex-direction:column;align-items:center;justify-content:center;padding:24px}
  .viewer[hidden]{display:none}
  .viewer img{max-width:96vw;max-height:82vh;object-fit:contain;border-radius:8px;box-shadow:0 10px 40px rgba(0,0,0,.5);background:#111}
  .viewer .cap{color:#fff;font-size:13px;margin-top:14px;word-break:break-all;text-align:center;opacity:.9}
  .viewer .close{position:absolute;top:18px;right:22px;background:rgba(255,255,255,.16);color:#fff;border:0;border-radius:999px;width:38px;height:38px;font-size:20px;line-height:1;cursor:pointer}
  .viewer .close:hover{background:rgba(255,255,255,.28)}
  .empty{color:var(--muted);font-size:13px;padding:8px 0}
  .discard{border-style:dashed}
  .discard .event-title{color:var(--muted)}
  .discard .event-head:hover{background:#fcfcfd}
  .foot{text-align:center;color:var(--muted);font-size:12px;padding:24px 0 40px}
  .dot{width:7px;height:7px;border-radius:50%;background:var(--ok);display:inline-block;margin-right:5px}
</style>
</head>
<body>
<header>
  <div class="row">
    <h1>青史 · 照片整理预览</h1>
    <span class="pill" id="status">加载中</span>
    <span class="readonly"><span class="dot"></span>每秒自动刷新 · 标签可直接下拉选择 · 其他修改请在对话里告诉 AI</span>
  </div>
</header>
<main>
  <div class="person" id="person" style="display:none"></div>
  <div class="summary" id="summary"></div>
  <div class="notice" id="notice" style="display:none"></div>
  <div id="events"></div>
  <div class="foot" id="foot"></div>
</main>
<div class="viewer" id="viewer" hidden>
  <button class="close" id="viewerClose" aria-label="关闭">×</button>
  <img id="viewerImg" alt="" />
  <div class="cap" id="viewerCap"></div>
</div>
<script>
(function(){
  var KEY = new URLSearchParams(location.search).get('k') || ''
  var lastVersion = -1
  var lastState = null
  // 卡片展开状态：默认展开，用户折叠后记住
  var openCards = {}
  // 每个事件的图片显示方式：grid（缩略图）/ list（列表）
  var viewModes = {}
  var EVENT_TAG_OPTIONS = ${JSON.stringify(EVENT_TAGS)}
  var statusMap = {
    draft:'草稿', waiting_phone:'等待手机上传', scanned:'已扫描', classified:'已分组',
    committing:'正在写入', done:'已完成', canceled:'已取消'
  }
  var statusClass = { done:'ok', classified:'', committing:'warn', canceled:'bad' }
  function esc(value){
    return String(value == null ? '' : value).replace(/[&<>"']/g, function(ch){
      return {'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[ch]
    })
  }
  function bytes(n){
    n = Number(n) || 0
    if (n < 1024) return n + ' B'
    if (n < 1048576) return (n/1024).toFixed(1) + ' KB'
    if (n < 1073741824) return (n/1048576).toFixed(1) + ' MB'
    return (n/1073741824).toFixed(2) + ' GB'
  }
  function thumb(item){
    return '<figure class="thumb" data-id="' + esc(item.item_id) + '" data-name="' + esc(item.name) + '">'
      + '<img loading="lazy" decoding="async" src="/img/' + encodeURIComponent(item.item_id) + '?k=' + encodeURIComponent(KEY) + '" alt="" />'
      + '<span>' + esc(item.name) + '</span></figure>'
  }
  function itemsFor(state, ids){
    var map = {}
    ;(state.items || []).forEach(function(item){ map[item.item_id] = item })
    return (ids || []).map(function(id){ return map[id] }).filter(Boolean)
  }
  function timeText(item){
    return item.taken_at ? String(item.taken_at).replace('T', ' ').slice(0, 19) : '无 EXIF 拍摄时间'
  }
  function placeText(item){
    if (item.place) return item.place
    if (item.gps) return Number(item.gps.lat).toFixed(4) + ',' + Number(item.gps.lon).toFixed(4)
    return '无 GPS'
  }
  function deviceText(item){
    return item.camera || '未知设备'
  }
  function listItem(item){
    return '<div class="list-item" data-id="' + esc(item.item_id) + '" data-name="' + esc(item.name) + '">'
      + '<div class="list-thumb" data-id="' + esc(item.item_id) + '" data-name="' + esc(item.name) + '">'
      + '<img loading="lazy" decoding="async" src="/img/' + encodeURIComponent(item.item_id) + '?k=' + encodeURIComponent(KEY) + '" alt="" />'
      + '</div>'
      + '<div class="list-info">'
      + '<div class="li-name">' + esc(item.name) + '</div>'
      + '<div class="li-row"><span class="li-label">拍摄时间</span><span class="li-value">' + esc(timeText(item)) + '</span></div>'
      + '<div class="li-row"><span class="li-label">拍摄地点</span><span class="li-value">' + esc(placeText(item)) + '</span></div>'
      + '<div class="li-row"><span class="li-label">设备</span><span class="li-value">' + esc(deviceText(item)) + '</span></div>'
      + '<div class="li-row li-analysis"><span class="li-label">内容分析</span><span class="li-value">' + esc(item.analysis || '暂无分析结果') + '</span></div>'
      + '</div></div>'
  }
  function tagOptions(current, index){
    return '<select class="tag-select" data-index="' + index + '">'
      + EVENT_TAG_OPTIONS.map(function(opt){
        return '<option value="' + esc(opt.value) + '"' + (opt.value === current ? ' selected' : '') + '>'
          + esc(opt.label) + '（' + esc(opt.value) + '）</option>'
      }).join('')
      + '</select>'
  }
  function tagLabel(value){
    var found = EVENT_TAG_OPTIONS.filter(function(opt){ return opt.value === value })[0]
    return found ? found.label : (value || '未设置')
  }
  function render(state){
    document.getElementById('status').textContent = statusMap[state.status] || state.status
    document.getElementById('status').className = 'pill ' + (statusClass[state.status] || '')

    var person = document.getElementById('person')
    if (state.target_name || state.target_avatar) {
      var personName = state.target_name || '未命名'
      var initial = String(personName).slice(0, 1)
      person.innerHTML = '<div class="person-avatar"><span>' + esc(initial) + '</span>'
        + (state.target_avatar
          ? '<img src="' + esc(state.target_avatar) + '" alt="" onerror="this.remove()" />'
          : '')
        + '</div><div><div class="person-label">本次录入归属</div><div class="person-name">' + esc(personName) + '</div></div>'
      person.style.display = 'flex'
    } else {
      person.style.display = 'none'
      person.innerHTML = ''
    }

    var s = state.stats || {}
    document.getElementById('summary').innerHTML = [
      ['照片', s.items],
      ['事件', s.events],
      ['已上传', (s.uploaded || 0) + '/' + s.items],
      ['已写入', s.written || 0],
      ['总大小', bytes(s.bytes)],
      ['未分组', state.unassigned]
    ].map(function(pair){
      return '<div class="stat"><span>' + pair[0] + '</span><b>' + esc(pair[1]) + '</b></div>'
    }).join('')

    var notice = document.getElementById('notice')
    var notes = []
    if (state.source === 'phone') notes.push('来源：手机上传（已下载到电脑后走同一套流程）')
    if (state.compression && state.compression.done) notes.push('已完成无损压缩，节省 ' + bytes(state.compression.saved_bytes))
    if (state.compression && state.compression.note) notes.push(esc(state.compression.note))
    if (state.status === 'done') notes.push('已经写入生涯，可以在青史里查看。')
    notice.innerHTML = notes.join(' · ')
    notice.style.display = notes.length ? 'block' : 'none'

    var html = ''
    ;(state.events || []).forEach(function(ev){
      var list = itemsFor(state, ev.item_ids)
      var isOpen = openCards[ev.index] !== false
      var isAppend = ev.mode === 'append'
      var appendTitle = ev.existing_event_title || ev.existing_event_id || '已有事件'
      var mode = viewModes[ev.index] || 'grid'
      var stageBadge = ev.discard ? '不录入' : (ev.is_Stage ? '阶段事件' : '单次事件')
      html += '<section class="event' + (ev.discard ? ' discard' : '') + (isOpen ? ' open' : '') + '" data-index="' + ev.index + '">'
      html += '<div class="event-head" data-index="' + ev.index + '" role="button" tabindex="0">'
      html += '<div class="event-head-main">'
      html += '<div class="event-title-row">'
      html += '<span class="event-no">#' + (Number(ev.index) + 1) + '</span>'
      html += '<span class="event-title">' + esc(ev.discard ? '（不录入）' : ev.title) + '</span>'
      html += '<span class="stage-badge' + (ev.is_Stage ? ' is-stage' : '') + '">' + esc(stageBadge) + '</span>'
      if (isAppend) html += '<span class="stage-badge is-append">追加</span>'
      html += '</div>'
      html += '<div class="event-date-row">'
      html += '<span class="date-chip">开始 ' + esc(ev.start_date || '未设置') + '</span>'
      if (ev.is_Stage && ev.end_date) html += '<span class="date-chip is-end">结束 ' + esc(ev.end_date) + '</span>'
      html += '</div>'
      html += '<div class="event-tag-row">'
      if (!ev.discard) {
        if (!isAppend || ev.append_modify === 'all') {
          html += '<span class="tag-badge">事件标签</span>' + tagOptions(ev.event_tag, ev.index)
        } else {
          html += '<span class="tag-badge">事件标签</span><span class="tag-static">' + esc(tagLabel(ev.event_tag)) + '</span>'
        }
      } else {
        html += '<span class="tag-static">不录入</span>'
      }
      html += '<span class="event-count">' + list.length + ' 张</span>'
      html += '</div></div>'
      html += '<span class="chev">▾</span>'
      html += '</div>'
      html += '<div class="event-body">'
      if (isAppend) {
        var modifyText = ev.append_modify === 'none'
          ? '只添加图片，不修改已有事件的标题、内容、日期和标签'
          : ev.append_modify === 'dates'
            ? '添加图片，并同时修改日期 / 阶段'
            : '添加图片，并同时修改标题 / 内容 / 标签 / 地点'
        html += '<div class="append-note">↪ 追加到已有事件「' + esc(appendTitle) + '」：' + esc(modifyText) + '。</div>'
      }
      html += '<div class="meta">'
      if (ev.location && (ev.location.name || ev.location.address)) html += '<span>地点：' + esc(ev.location.name || ev.location.address) + '</span>'
      if (ev.classification_basis) html += '<span>' + esc(ev.classification_basis) + '</span>'
      if (ev.status === 'written') html += '<span style="color:var(--ok)">已写入</span>'
      if (ev.status === 'failed') html += '<span style="color:var(--bad)">写入失败：' + esc(ev.error || '') + '</span>'
      html += '</div>'
      if (ev.content) html += '<p class="content">' + esc(ev.content) + '</p>'
      html += '<div class="view-toggle" data-index="' + ev.index + '">'
      html += '<button type="button" class="view-btn' + (mode === 'grid' ? ' active' : '') + '" data-mode="grid">缩略图</button>'
      html += '<button type="button" class="view-btn' + (mode === 'list' ? ' active' : '') + '" data-mode="list">列表</button>'
      html += '</div>'
      if (mode === 'list') {
        html += '<div class="list">' + list.map(listItem).join('') + '</div>'
      } else {
        html += '<div class="grid">' + list.map(thumb).join('') + '</div>'
      }
      if (!list.length) html += '<div class="empty">这一组还没有照片</div>'
      html += '</div></section>'
    })

    var assigned = {}
    ;(state.events || []).forEach(function(ev){ (ev.item_ids || []).forEach(function(id){ assigned[id] = true }) })
    var loose = (state.items || []).filter(function(item){ return !assigned[item.item_id] })
    if (loose.length) {
      html += '<section class="event"><h2>还没有分组的照片</h2><div class="grid">' + loose.map(thumb).join('') + '</div></section>'
    }
    if (!(state.events || []).length && !loose.length) {
      html += '<div class="empty">还没有分组结果。等 AI 分好组，这里会自动刷新。</div>'
    }

    document.getElementById('events').innerHTML = html
    document.getElementById('foot').textContent = '更新于 ' + (state.updated_at || '').replace('T',' ').slice(0,19)
  }
  // 点击缩略图看大图
  var viewer = document.getElementById('viewer')
  var viewerImg = document.getElementById('viewerImg')
  var viewerCap = document.getElementById('viewerCap')
  function openViewer(figure){
    viewerImg.src = '/img/' + encodeURIComponent(figure.getAttribute('data-id')) + '?k=' + encodeURIComponent(KEY)
    viewerCap.textContent = figure.getAttribute('data-name') || ''
    viewer.hidden = false
    document.body.style.overflow = 'hidden'
  }
  function closeViewer(){
    viewer.hidden = true
    viewerImg.removeAttribute('src')
    document.body.style.overflow = ''
  }
  var eventsRoot = document.getElementById('events')
  eventsRoot.addEventListener('click', function(event){
    var target = event.target
    var closest = target.closest ? function(sel){ return target.closest(sel) } : function(){ return null }

    // 视图切换：缩略图 / 列表
    var toggle = closest('.view-btn')
    if (toggle) {
      var toggleCard = toggle.closest('.event')
      var toggleIndex = toggleCard ? toggleCard.getAttribute('data-index') : ''
      if (toggleIndex !== '') {
        viewModes[toggleIndex] = toggle.getAttribute('data-mode')
        if (lastState) render(lastState)
      }
      return
    }

    // 看大图：缩略图或列表缩略图
    var figure = closest('.thumb') || closest('.list-thumb')
    if (figure) {
      openViewer(figure)
      return
    }

    // 标签下拉不触发卡片折叠
    if (closest('.tag-select')) return

    // 点击事件头部折叠 / 展开
    var head = closest('.event-head')
    if (head) {
      var card = head.closest('.event')
      var index = card.getAttribute('data-index')
      var willOpen = !card.classList.contains('open')
      card.classList.toggle('open', willOpen)
      openCards[index] = willOpen
    }
  })
  eventsRoot.addEventListener('change', function(event){
    var select = event.target
    if (!select.classList || !select.classList.contains('tag-select')) return
    var index = Number(select.getAttribute('data-index'))
    select.disabled = true
    fetch('/api/event-tag?k=' + encodeURIComponent(KEY), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ index: index, tag: select.value }),
    }).then(function(res){ return res.json() }).then(function(result){
      if (result && result.ok) {
        lastVersion = -1
        poll()
      } else {
        alert('标签修改失败：' + ((result && result.message) || '未知错误'))
      }
    }).catch(function(){
      alert('标签修改失败，请稍后重试')
    }).then(function(){ select.disabled = false })
  })
  viewer.addEventListener('click', function(event){ if (event.target === viewer) closeViewer() })
  document.getElementById('viewerClose').addEventListener('click', closeViewer)
  document.addEventListener('keydown', function(event){ if (event.key === 'Escape') closeViewer() })

  function poll(){
    fetch('/api/state?k=' + encodeURIComponent(KEY), { cache:'no-store' })
      .then(function(res){ return res.ok ? res.json() : null })
      .then(function(state){
        if (!state || state.version === lastVersion) return
        lastVersion = state.version
        lastState = state
        render(state)
      })
      .catch(function(){})
  }
  poll()
  setInterval(poll, 1000)
})()
</script>
</body>
</html>`
}

async function readStateOf(sessionId) {
  return loadState(sessionId)
}

/**
 * 启动（或复用）某个任务的本地预览服务。
 * @returns {{ url: string, port: number }}
 */
export async function ensurePreviewServer(sessionId) {
  const existing = servers.get(sessionId)
  if (existing) {
    existing.lastHit = Date.now()
    return { url: existing.url, port: existing.port }
  }

  const key = randomBytes(16).toString('hex')
  const stateProvider = () => readStateOf(sessionId)

  const server = createServer(async (req, res) => {
    const entry = servers.get(sessionId)
    if (entry) entry.lastHit = Date.now()
    try {
      const url = new URL(req.url || '/', 'http://127.0.0.1')
      if (url.searchParams.get('k') !== key) {
        res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8' })
        res.end('forbidden')
        return
      }

      if (url.pathname === '/' || url.pathname === '/index.html') {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' })
        res.end(renderHtml('青史 · 照片整理预览'))
        return
      }

      if (url.pathname === '/api/state') {
        const state = await stateProvider()
        if (!state) {
          res.writeHead(404, { 'Content-Type': 'application/json; charset=utf-8' })
          res.end('{"error":"not_found"}')
          return
        }
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' })
        res.end(JSON.stringify(publicState(state)))
        return
      }

      if (url.pathname === '/api/event-tag') {
        if (req.method !== 'POST') {
          res.writeHead(405, { 'Content-Type': 'application/json; charset=utf-8' })
          res.end('{"ok":false,"message":"method not allowed"}')
          return
        }
        let body
        try {
          body = await readJsonBody(req)
        } catch {
          res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' })
          res.end('{"ok":false,"message":"请求格式错误"}')
          return
        }
        const index = Number(body.index)
        const tag = String(body.tag || '')
        if (!Number.isInteger(index) || index < 0 || !TAG_VALUES.has(tag)) {
          res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' })
          res.end('{"ok":false,"message":"参数不合法"}')
          return
        }
        const state = await stateProvider()
        const event = state?.events?.[index]
        if (!state || !event || event.discard) {
          res.writeHead(404, { 'Content-Type': 'application/json; charset=utf-8' })
          res.end('{"ok":false,"message":"事件不存在"}')
          return
        }
        event.event_tag = tag
        await saveState(state)
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' })
        res.end(JSON.stringify({ ok: true, version: state.version }))
        return
      }

      const match = /^\/img\/([\w-]+)$/.exec(url.pathname)
      if (match) {
        const state = await stateProvider()
        const found = state ? previewPathOf(state, match[1]) : null
        if (!found) {
          res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' })
          res.end('not found')
          return
        }
        res.writeHead(200, { 'Content-Type': mimeOf(found.path), 'Cache-Control': 'no-store' })
        createReadStream(found.path).on('error', () => {
          if (!res.headersSent) res.writeHead(500)
          res.end()
        }).pipe(res)
        return
      }

      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' })
      res.end('not found')
    } catch {
      res.writeHead(500, { 'Content-Type': 'text/plain; charset=utf-8' })
      res.end('server error')
    }
  })

  await new Promise((resolvePromise, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', resolvePromise)
  })
  server.unref?.()

  const port = server.address().port
  const url = `http://127.0.0.1:${port}/?k=${key}`
  const entry = { server, port, key, url, lastHit: Date.now() }
  servers.set(sessionId, entry)

  const timer = setInterval(() => {
    const current = servers.get(sessionId)
    if (!current) return clearInterval(timer)
    if (Date.now() - current.lastHit > IDLE_MS) {
      try { current.server.close() } catch {}
      servers.delete(sessionId)
      clearInterval(timer)
    }
  }, 60 * 1000)
  timer.unref?.()
  entry.timer = timer

  return { url, port }
}

export function stopPreviewServer(sessionId) {
  const entry = servers.get(sessionId)
  if (!entry) return false
  try { entry.server.close() } catch {}
  if (entry.timer) clearInterval(entry.timer)
  servers.delete(sessionId)
  return true
}
