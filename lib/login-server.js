// 插件自带的登录服务（方案 B）：只监听 127.0.0.1，页面在 lib/login-page.js。
// 登录请求从这里发出，所以能带 X-Client-Platform: plugin；凭证写盘也在这里完成，
// 用户登完不需要回对话里再点一次确认。

import { createServer } from 'node:http'
import { renderLoginPage } from './login-page.js'

// ─── 本地登录服务的纵深防御 ──────────────────────────────────────
// 这个服务已经在做的基本保护：只监听 127.0.0.1、随机端口、请求体大小限制、登录成功即关闭、
// 等待超时。下面这些是额外的纵深防御——不是为了挡公网（它本来就上不了公网），
// 而是因为**本机浏览器里任何一个网页都能向 localhost 发请求**：
//   · Host 白名单：只认「本机回环 + 本次随机端口」，挡 DNS rebinding 一类的 Host 伪造；
//   · Origin 白名单：带 Origin 的请求必须来自本登录页自己，挡跨站发起的请求；
//   · 频率限制：短信、扫码接口在短时间内的调用次数上限；
//   · 会话配额：一次登录里总共能发几次验证码、生成几次二维码、试几次登录；
//   · 安全响应头：禁止被 iframe 嵌入、禁止嗅探类型、禁止外链资源。
const LOOPBACK_HOSTNAMES = ['127.0.0.1', 'localhost', '[::1]']

const RATE_LIMITS = new Map([
  // 登录页自己会给「获取验证码」加 60 秒倒计时，这里再兜一层，防止绕过页面直接打接口
  ['/api/sms_send', { windowMs: 60_000, max: 3 }],
  ['/api/sms_login', { windowMs: 60_000, max: 8 }],
  ['/api/qr_ticket', { windowMs: 60_000, max: 6 }],
  // 页面每 2 秒轮询一次，10 秒 20 次足够，再快就是异常
  ['/api/qr_poll', { windowMs: 10_000, max: 20 }],
])

// 整个登录会话的硬上限：超了就结束这次登录、让用户重新发起，而不是让人无限重试
const SESSION_LIMITS = new Map([
  ['/api/sms_send', { total: 8, label: '发送验证码' }],
  ['/api/sms_login', { total: 15, label: '尝试登录' }],
  ['/api/qr_ticket', { total: 10, label: '生成二维码' }],
])

function allowedHosts(port) {
  // 端口是启动时随机分配的，所以合法请求的 Host 一定带端口
  return new Set(LOOPBACK_HOSTNAMES.map((host) => `${host}:${port}`))
}

function allowedOrigins(port) {
  return new Set(LOOPBACK_HOSTNAMES.map((host) => `http://${host}:${port}`))
}

// 页面只用到内联样式 / 内联脚本 + 同源 fetch + data: 图片，其它一律不放行
const PAGE_CSP = [
  "default-src 'none'",
  "style-src 'unsafe-inline'",
  "script-src 'unsafe-inline'",
  "img-src 'self' data:",
  "connect-src 'self'",
  "base-uri 'none'",
  "form-action 'none'",
  "frame-ancestors 'none'",
].join('; ')

function applySecurityHeaders(res) {
  res.setHeader('X-Content-Type-Options', 'nosniff')
  res.setHeader('Referrer-Policy', 'no-referrer')
  res.setHeader('X-Frame-Options', 'DENY')
  res.setHeader('Cross-Origin-Opener-Policy', 'same-origin')
  res.setHeader('Cross-Origin-Resource-Policy', 'same-origin')
  res.setHeader('Permissions-Policy', 'geolocation=(), microphone=(), camera=()')
}

function readBody(req, limit = 64 * 1024) {
  return new Promise((resolve, reject) => {
    let size = 0
    const chunks = []
    req.on('data', (chunk) => {
      size += chunk.length
      if (size > limit) {
        reject(new Error('请求体太大'))
        req.destroy()
        return
      }
      chunks.push(chunk)
    })
    req.on('end', () => {
      const text = Buffer.concat(chunks).toString('utf8').trim()
      if (!text) return resolve({})
      try {
        resolve(JSON.parse(text))
      } catch {
        reject(new Error('请求体不是合法 JSON'))
      }
    })
    req.on('error', reject)
  })
}

function sendJson(res, code, payload) {
  const body = JSON.stringify(payload)
  res.writeHead(code, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
    'Cache-Control': 'no-store',
  })
  res.end(body)
}

/**
 * 起一个只服务本机登录页的 http 服务。
 * 除「只绑 127.0.0.1 + 随机端口 + 体积限制 + 登录后关闭 + 等待超时」外，还做这几层防御：
 * Host 白名单、Origin 白名单、登录接口频率限制、整场登录的会话配额、安全响应头。
 * @param {object} options
 * @param {(phone:string)=>Promise<object>} options.sendCode  发验证码（失败要抛错或返回 code!==200）
 * @param {(phone:string, code:string)=>Promise<object>} options.submitLogin 登录并落盘，返回 {uid}
 * @param {()=>Promise<object>} [options.createQrTicket] 生成扫码登录凭证，返回 { ticket_id, qrcode_base64, expire_seconds }
 * @param {(ticketId:string)=>Promise<{status:'pending'|'confirmed', uid?:string}>} [options.pollQrLogin] 轮询扫码状态，确认后必须完成凭证落盘
 * @param {()=>Promise<boolean>} [options.isLoggedIn]
 * @param {number} [options.timeoutMs] 0 = 一直等
 */
export async function startLoginServer({ sendCode, submitLogin, createQrTicket, pollQrLogin, isLoggedIn, logger, timeoutMs = 0 } = {}) {
  if (typeof sendCode !== 'function' || typeof submitLogin !== 'function') {
    throw new Error('startLoginServer 需要 sendCode 和 submitLogin')
  }
  const qrEnabled = typeof createQrTicket === 'function' && typeof pollQrLogin === 'function'

  let settled = false
  let resolveDone
  const done = new Promise((resolve) => {
    resolveDone = resolve
  })

  // 频率和配额只在这一次登录会话内有效，服务关掉就一起没了
  const rateHits = new Map()
  const sessionHits = new Map()

  /** 短时间内调用太密？超限返回 true。 */
  function tooFrequent(path) {
    const limit = RATE_LIMITS.get(path)
    if (!limit) return false
    const now = Date.now()
    const list = (rateHits.get(path) || []).filter((t) => now - t < limit.windowMs)
    list.push(now)
    rateHits.set(path, list)
    return list.length > limit.max
  }

  /** 整场登录的总调用次数超了？超限返回 true。 */
  function overSessionQuota(path) {
    const quota = SESSION_LIMITS.get(path)
    if (!quota) return false
    const used = (sessionHits.get(path) || 0) + 1
    sessionHits.set(path, used)
    return used > quota.total
  }

  const server = createServer(async (req, res) => {
    const url = new URL(req.url || '/', 'http://127.0.0.1')
    const path = url.pathname
    const port = server.address()?.port || 0

    // ── 请求准入：Host / Origin / 方法 ──────────────────────────
    // 这三步都放在业务逻辑之前，任何一条不满足就不读请求体、不调后端。
    const host = String(req.headers.host || '').toLowerCase()
    if (!allowedHosts(port).has(host)) {
      logger?.('登录服务拒绝了 Host：' + host)
      applySecurityHeaders(res)
      sendJson(res, 403, { code: 403, message: 'Host 不被允许' })
      return
    }
    const origin = String(req.headers.origin || '').toLowerCase()
    if (origin && !allowedOrigins(port).has(origin)) {
      logger?.('登录服务拒绝了 Origin：' + origin)
      applySecurityHeaders(res)
      sendJson(res, 403, { code: 403, message: '来源不被允许' })
      return
    }
    if (req.method !== 'GET' && req.method !== 'POST') {
      applySecurityHeaders(res)
      sendJson(res, 405, { code: 405, message: 'Method Not Allowed' })
      return
    }
    applySecurityHeaders(res)

    try {
      if (req.method === 'GET' && (path === '/' || path === '/index.html')) {
        const html = renderLoginPage({ port, qrEnabled })
        res.writeHead(200, {
          'Content-Type': 'text/html; charset=utf-8',
          'Content-Length': Buffer.byteLength(html),
          'Cache-Control': 'no-store',
          'Content-Security-Policy': PAGE_CSP,
        })
        res.end(html)
        return
      }

      if (req.method === 'GET' && path === '/api/state') {
        let loggedIn = false
        try {
          loggedIn = typeof isLoggedIn === 'function' ? Boolean(await isLoggedIn()) : false
        } catch {
          loggedIn = false
        }
        sendJson(res, 200, { loggedIn, settled })
        return
      }

      // ── 登录相关的 POST：先过频率和会话配额，再进业务 ──────────
      if (req.method === 'POST' && (path === '/api/sms_send' || path === '/api/sms_login' || path === '/api/qr_ticket' || path === '/api/qr_poll')) {
        if (tooFrequent(path)) {
          logger?.('登录服务拒绝了过于频繁的请求：' + path)
          sendJson(res, 429, { code: 429, message: '请求太频繁，请稍候再试' })
          return
        }
        if (overSessionQuota(path)) {
          const label = SESSION_LIMITS.get(path).label
          logger?.('登录服务达到会话配额上限：' + path)
          sendJson(res, 429, {
            code: 429,
            message: `本次登录「${label}」次数过多，请关掉这个页面后重新发起登录`,
          })
          return
        }
      }

      if (req.method === 'POST' && path === '/api/sms_send') {
        const body = await readBody(req)
        const phone = String(body.phone || '').trim()
        if (!/^1[3-9]\d{9}$/.test(phone)) {
          sendJson(res, 200, { code: 400, message: '手机号格式不正确' })
          return
        }
        try {
          const result = await sendCode(phone)
          sendJson(res, 200, { code: 200, message: (result && result.message) || '验证码已发送' })
        } catch (error) {
          sendJson(res, 200, { code: 400, message: error.message || '验证码发送失败' })
        }
        return
      }

      if (req.method === 'POST' && path === '/api/sms_login') {
        const body = await readBody(req)
        const phone = String(body.phone || '').trim()
        const code = String(body.code || '').trim()
        if (!/^1[3-9]\d{9}$/.test(phone)) {
          sendJson(res, 200, { code: 400, message: '手机号格式不正确' })
          return
        }
        if (!/^\d{4,6}$/.test(code)) {
          sendJson(res, 200, { code: 400, message: '验证码是 4~6 位数字' })
          return
        }
        try {
          const session = await submitLogin(phone, code)
          settled = true
          sendJson(res, 200, { code: 200, message: '登录成功', uid: session && session.uid })
          resolveDone?.({ ok: true, uid: (session && session.uid) || '' })
          setTimeout(() => close(), 1500)
        } catch (error) {
          sendJson(res, 200, { code: 400, message: error.message || '登录失败' })
        }
        return
      }

      if (req.method === 'POST' && path === '/api/qr_ticket') {
        if (!qrEnabled) {
          sendJson(res, 200, { code: 400, message: '当前环境不支持扫码登录' })
          return
        }
        try {
          const ticket = await createQrTicket()
          sendJson(res, 200, { code: 200, data: ticket || {} })
        } catch (error) {
          sendJson(res, 200, { code: 400, message: error.message || '二维码生成失败' })
        }
        return
      }

      if (req.method === 'POST' && path === '/api/qr_poll') {
        if (!qrEnabled) {
          sendJson(res, 200, { code: 400, message: '当前环境不支持扫码登录' })
          return
        }
        const body = await readBody(req)
        const ticketId = String(body.ticket_id || '').trim()
        if (!ticketId) {
          sendJson(res, 200, { code: 400, message: '缺少 ticket_id' })
          return
        }
        try {
          const result = await pollQrLogin(ticketId)
          if (result && result.status === 'confirmed') {
            settled = true
            sendJson(res, 200, { code: 200, status: 'confirmed', uid: (result && result.uid) || '' })
            resolveDone?.({ ok: true, uid: (result && result.uid) || '' })
            setTimeout(() => close(), 1500)
            return
          }
          sendJson(res, 200, { code: 200, status: 'pending' })
        } catch (error) {
          sendJson(res, 200, { code: error.code || 400, message: error.message || '查询扫码状态失败' })
        }
        return
      }

      sendJson(res, 404, { code: 404, message: 'Not Found' })
    } catch (error) {
      logger?.('登录服务出错：' + (error && error.message))
      sendJson(res, 500, { code: 500, message: error.message || '服务出错' })
    }
  })

  let closed = false
  let timer = null
  function close() {
    if (closed) return
    closed = true
    if (timer) clearTimeout(timer)
    try {
      server.close()
    } catch {
      /* 已经关了 */
    }
    if (!settled) resolveDone?.({ ok: false, reason: 'closed' })
  }

  await new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => {
      server.removeListener('error', reject)
      resolve()
    })
  })

  const port = server.address().port
  const url = `http://127.0.0.1:${port}/`

  if (timeoutMs > 0) {
    timer = setTimeout(() => {
      logger?.('登录等待超时，关掉本地登录页')
      if (!settled) resolveDone?.({ ok: false, reason: 'timeout' })
      close()
    }, timeoutMs)
    timer.unref?.()
  }

  logger?.('本地登录页已就绪 ' + url)
  return { port, url, done, close, status: () => ({ settled, closed }) }
}
