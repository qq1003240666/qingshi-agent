// 免费逆地理编码：BigDataCloud 的 client 接口，不需要 key。
//
// 只用于把 EXIF 里的经纬度转成中文地名，辅助生成事件标题。
// 设计原则：
//   1. 默认关闭（QINGSHI_REVERSE_GEOCODE_ENABLE=1 才启用），避免在用户不知情时把坐标发给第三方
//   2. 免费、无 key；失败就返回 ok=false，调用方不要写地名，绝不编造
//   3. 串行 + 间隔 1.1 秒，避免触发限流
//   4. 结果由调用方按坐标缓存到 state.geocode_cache，重复坐标不重复请求
const ENDPOINT = 'https://api.bigdatacloud.net/data/reverse-geocode-client'
const MIN_INTERVAL_MS = 1100
const TIMEOUT_MS = 8000

/** 是否允许调用第三方逆地理编码；默认关闭。 */
export function reverseGeocodeEnabled() {
  const raw = String(process.env.QINGSHI_REVERSE_GEOCODE_ENABLE || '').trim().toLowerCase()
  return raw === '1' || raw === 'true' || raw === 'yes' || raw === 'on'
}

let gate = Promise.resolve()
let lastCallAt = 0

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

function schedule(task) {
  const run = gate.then(async () => {
    const wait = MIN_INTERVAL_MS - (Date.now() - lastCallAt)
    if (wait > 0) await sleep(wait)
    lastCallAt = Date.now()
    return task()
  })
  gate = run.catch(() => {})
  return run
}

export function placeKey(lat, lon) {
  const latitude = Number(lat)
  const longitude = Number(lon)
  if (!Number.isFinite(latitude) || !Number.isFinite(longitude)) return ''
  return `${latitude.toFixed(4)},${longitude.toFixed(4)}`
}

function isGeneric(name) {
  const text = String(name || '').trim()
  if (!text) return true
  return /^(亚洲|歐洲|欧洲|非洲|北美洲|南美洲|大洋洲|中国大陆|中国|中华人民共和国|邮政编码|時區|时区)$/.test(text)
    || /^\d{5,6}$/.test(text)
}

function pickSpecificAdmin(administrative = []) {
  const rows = (Array.isArray(administrative) ? administrative : [])
    .filter((row) => row && row.name && !isGeneric(row.name))
  if (!rows.length) return null
  // 优先取“区/县/风景区”级别（adminLevel<=7），避免落到街道；
  // 没有时再退到最细一级。
  const preferred = rows.filter((row) => Number(row.adminLevel || 0) > 4 && Number(row.adminLevel || 0) <= 7)
  const pool = preferred.length ? preferred : rows
  return pool.slice().sort((a, b) => Number(b.order || 0) - Number(a.order || 0))[0] || null
}

function pickPoi(informative = []) {
  const rows = (Array.isArray(informative) ? informative : [])
    .filter((row) => row && row.name && !isGeneric(row.name))
  if (!rows.length) return null
  const preferred = rows.filter((row) => Number(row.order || 0) >= 9)
  return (preferred.length ? preferred : rows)
    .slice()
    .sort((a, b) => Number(b.order || 0) - Number(a.order || 0))[0] || null
}

function composeName({ city, district, admin, poi }) {
  const safeCity = String(city || '').trim()
  const safeDistrict = String(district || '').trim()
  const safeAdmin = String(admin || '').trim()
  const safePoi = String(poi || '').trim()

  // 有可靠 POI 时用 POI；POI 不含城市名时补城市（如「西湖·杭州市」）
  if (safePoi) {
    const cityCore = safeCity.replace(/[市省]$/, '')
    const hasCity = safeCity && (safePoi.includes(safeCity) || (cityCore && safePoi.includes(cityCore)))
    return safeCity && !hasCity ? `${safePoi}·${safeCity}` : safePoi
  }

  // 没有 POI：按「市 + 区/县/风景区」拼，避免出现「东城区·北京市」这种倒序
  const specific = safeAdmin || safeDistrict
  if (safeCity && specific) {
    if (specific.includes(safeCity)) return specific
    if (safeCity.includes(specific)) return safeCity
    return `${safeCity}${specific}`
  }
  return safeCity || specific
}

/**
 * 反查地名。永不抛错，失败返回 { ok:false, reason }。
 * @returns {{ ok:boolean, name?:string, city?:string, district?:string, admin?:string, poi?:string, reason?:string }}
 */
export async function reverseGeocode(lat, lon) {
  if (!reverseGeocodeEnabled()) {
    return { ok: false, reason: '逆地理编码未开启（需设置 QINGSHI_REVERSE_GEOCODE_ENABLE=1）' }
  }
  const latitude = Number(lat)
  const longitude = Number(lon)
  if (!Number.isFinite(latitude) || !Number.isFinite(longitude)) {
    return { ok: false, reason: '坐标不合法' }
  }
  if (Math.abs(latitude) > 90 || Math.abs(longitude) > 180) {
    return { ok: false, reason: '坐标超出范围' }
  }

  return schedule(async () => {
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), TIMEOUT_MS)
    try {
      const url = `${ENDPOINT}?latitude=${encodeURIComponent(latitude)}&longitude=${encodeURIComponent(longitude)}&localityLanguage=zh-Hans`
      const response = await fetch(url, {
        signal: controller.signal,
        headers: { Accept: 'application/json' },
      })
      if (!response.ok) {
        return { ok: false, reason: `HTTP ${response.status}` }
      }
      const data = await response.json()
      const city = String(data.city || '').trim()
      const district = String(data.locality || '').trim()
      const adminRow = pickSpecificAdmin(data.localityInfo?.administrative)
      const poiRow = pickPoi(data.localityInfo?.informative)
      // 只有在 POI 比行政区更细时才采用 POI。
      // 例：武汉东湖（POI order 10 > 东湖风景区 order 9）→ 用「武汉东湖」；
      //     北京「北京城池」（order 9 < 东城区 order 10）→ 丢掉，用「北京市东城区」。
      const poi = poiRow && Number(poiRow.order || 0) > Number(adminRow?.order || 0)
        ? String(poiRow.name || '').trim()
        : ''
      const admin = String(adminRow?.name || '').trim()
      const name = composeName({ city, district, admin, poi })
      if (!name) return { ok: false, reason: '没有解析出地名' }
      return {
        ok: true,
        name,
        city,
        district,
        admin,
        poi,
        source: 'bigdatacloud',
      }
    } catch (error) {
      return {
        ok: false,
        reason: error?.name === 'AbortError' ? '请求超时' : String(error?.message || error),
      }
    } finally {
      clearTimeout(timer)
    }
  })
}
