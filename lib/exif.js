// 读取图片的拍摄元数据（只读，不修改文件）。
//
// 为什么需要：照片按「拍摄时间」分组是录入的核心依据，但很多照片
// 文件名没有时间、文件属性时间也不准，只能靠 EXIF。
// 本模块提供 upload.js(heic.js) 与 photo-scan.js 共用的两个接口：
//   readMeta(filePath)  → { path, bytes, width, height, format, camera,
//                           takenAt, takenAtMs, timeSource, gps }
//   dateFromName(name)  → ISO 时间字符串或空串
//
// timeSource 语义：
//   exif     —— 图片自带 EXIF 拍摄时间，最可信
//   filename —— 从文件名解析出来（IMG_20230815_091233、mmexport1692000000000 等）
//   mtime    —— 兜底用文件修改时间，最不可信
//
// 只解析 JPEG 的 APP1(Exif)；PNG/HEIC/CGI 等一律按文件名/文件时间兜底，
// 不引第三方依赖，保证插件在任意 Node 环境都能跑。
import { open, stat } from 'node:fs/promises'
import { basename, extname } from 'node:path'

const pad = (n) => String(n).padStart(2, '0')

function isoFromParts(year, month, day, hour = 0, minute = 0, second = 0) {
  if (!(year >= 1 && year <= 9999)) return ''
  if (!(month >= 1 && month <= 12)) return ''
  if (!(day >= 1 && day <= 31)) return ''
  if (!(hour >= 0 && hour <= 23)) return ''
  if (!(minute >= 0 && minute <= 59)) return ''
  if (!(second >= 0 && second <= 59)) return ''
  return `${String(year).padStart(4, '0')}-${pad(month)}-${pad(day)}T${pad(hour)}:${pad(minute)}:${pad(second)}`
}

function isoFromDate(date) {
  if (!(date instanceof Date) || Number.isNaN(date.getTime())) return ''
  return isoFromParts(
    date.getFullYear(), date.getMonth() + 1, date.getDate(),
    date.getHours(), date.getMinutes(), date.getSeconds(),
  )
}

/** 从文件名里找拍摄时间，找不到返回空串。 */
export function dateFromName(name) {
  const text = String(name || '')

  // 1) 完整年月日时分秒：20240501_100000 / 2024-05-01 10.00.00 / 微信图片_20230815091233
  let m = /(20\d{2})[-_.]?(\d{2})[-_.]?(\d{2})[ _T-]?(\d{2})[-_.:]?(\d{2})[-_.:]?(\d{2})/.exec(text)
  if (m) {
    const iso = isoFromParts(+m[1], +m[2], +m[3], +m[4], +m[5], +m[6])
    if (iso) return iso
  }

  // 2) 只有年月日：20240501 / 2024-05-01
  m = /(20\d{2})[-_.]?(\d{2})[-_.]?(\d{2})/.exec(text)
  if (m) {
    const iso = isoFromParts(+m[1], +m[2], +m[3])
    if (iso) return iso
  }

  // 3) 毫秒时间戳（mmexport1692000000000）
  m = /(?<!\d)(1\d{12})(?!\d)/.exec(text)
  if (m) {
    const iso = isoFromDate(new Date(Number(m[1])))
    if (iso) return iso
  }

  // 4) 秒级时间戳（1692000000）
  m = /(?<!\d)(1\d{9})(?!\d)/.exec(text)
  if (m) {
    const iso = isoFromDate(new Date(Number(m[1]) * 1000))
    if (iso) return iso
  }

  return ''
}

// ─── EXIF（JPEG APP1）解析 ────────────────────────────────────────

function readU16(buf, offset, little) {
  return little ? buf.readUInt16LE(offset) : buf.readUInt16BE(offset)
}

function readU32(buf, offset, little) {
  return little ? buf.readUInt32LE(offset) : buf.readUInt32BE(offset)
}

const TYPE_SIZE = { 1: 1, 2: 1, 3: 2, 4: 4, 5: 8, 7: 1, 9: 4, 10: 8 }

function readValue(buf, entryOffset, little) {
  const type = readU16(buf, entryOffset + 2, little)
  const count = readU32(buf, entryOffset + 4, little)
  const size = (TYPE_SIZE[type] || 1) * count
  const valueOffset = size > 4 ? readU32(buf, entryOffset + 8, little) : entryOffset + 8
  if (valueOffset < 0 || valueOffset + size > buf.length) return null

  if (type === 2) {
    let end = valueOffset
    while (end < valueOffset + count && buf[end] !== 0) end += 1
    return buf.toString('latin1', valueOffset, end)
  }
  if (type === 3) {
    const out = []
    for (let i = 0; i < count; i += 1) out.push(readU16(buf, valueOffset + i * 2, little))
    return out
  }
  if (type === 4) {
    const out = []
    for (let i = 0; i < count; i += 1) out.push(readU32(buf, valueOffset + i * 4, little))
    return out
  }
  if (type === 5 || type === 10) {
    const out = []
    for (let i = 0; i < count; i += 1) {
      const base = valueOffset + i * 8
      const num = type === 5
        ? readU32(buf, base, little)
        : (little ? buf.readInt32LE(base) : buf.readInt32BE(base))
      const den = readU32(buf, base + 4, little)
      out.push(den ? num / den : 0)
    }
    return out
  }
  return null
}

function parseIfd(buf, offset, little, wanted) {
  if (offset <= 0 || offset + 2 > buf.length) return {}
  const count = readU16(buf, offset, little)
  const out = {}
  for (let i = 0; i < count; i += 1) {
    const entry = offset + 2 + i * 12
    if (entry + 12 > buf.length) break
    const tag = readU16(buf, entry, little)
    const key = wanted[tag]
    if (!key) continue
    const value = readValue(buf, entry, little)
    if (value !== null) out[key] = value
  }
  return out
}

function parseExifDate(text) {
  const m = /^(\d{4}):(\d{2}):(\d{2})[ T](\d{2}):(\d{2}):(\d{2})/.exec(String(text || '').trim())
  if (!m) return ''
  return isoFromParts(+m[1], +m[2], +m[3], +m[4], +m[5], +m[6])
}

function gpsFrom(raw, ref) {
  if (!Array.isArray(raw) || raw.length < 3) return null
  const [deg, min, sec] = raw
  let value = deg + min / 60 + sec / 3600
  if (!Number.isFinite(value)) return null
  const upper = String(ref || '').toUpperCase()
  if (upper === 'S' || upper === 'W') value = -value
  return value
}

/**
 * 从 HEIC/HEIF 容器里读 EXIF。
 *
 * 为什么必须单独处理：HEIC 不是 JPEG，没有 APP1 段；它把 EXIF 存成一个 ISOBMFF item，
 * 数据块大致是「4 字节偏移 + "Exif\0\0" + 标准 TIFF 头」。所以这里按 "Exif\0\0" 锚点定位，
 * 再用 JPEG 同样的 TIFF 解析器解——比完整实现 box 遍历简单，也不受各家封装差异影响。
 *
 * 意义：Windows 的 WIC 转换出来的 JPG 通常不带 EXIF，如果只看转换结果，HEIC 的拍摄时间
 * 就全丢了。直接读原图容器，才能做到「时间只认 EXIF」且不丢信息。
 */
function parseHeicExif(buffer) {
  const marker = Buffer.from('Exif\0\0', 'latin1')
  let from = 0
  while (from < buffer.length) {
    const at = buffer.indexOf(marker, from)
    if (at < 0) return null
    const parsed = parseTiff(buffer.subarray(at + marker.length))
    if (parsed) return parsed
    from = at + marker.length
  }
  return null
}

function parseJpegExif(buffer) {
  if (buffer.length < 4 || buffer[0] !== 0xff || buffer[1] !== 0xd8) return null
  let offset = 2
  while (offset + 4 <= buffer.length) {
    if (buffer[offset] !== 0xff) break
    const marker = buffer[offset + 1]
    if (marker === 0xda || marker === 0xd9) break // 进入图像数据
    const length = buffer.readUInt16BE(offset + 2)
    if (length < 2) break
    const segment = buffer.subarray(offset + 4, offset + 2 + length)
    if (marker === 0xe1 && segment.length > 6 && segment.toString('latin1', 0, 6) === 'Exif\0\0') {
      return parseTiff(segment.subarray(6))
    }
    offset += 2 + length
  }
  return null
}

function parseTiff(tiff) {
  if (tiff.length < 8) return null
  const order = tiff.toString('latin1', 0, 2)
  const little = order === 'II'
  if (!little && order !== 'MM') return null
  if (readU16(tiff, 2, little) !== 42) return null

  const ifd0Offset = readU32(tiff, 4, little)
  const ifd0 = parseIfd(tiff, ifd0Offset, little, {
    0x010f: 'make',
    0x0110: 'model',
    0x0132: 'dateTime',
    0x8769: 'exifIfd',
    0x8825: 'gpsIfd',
  })
  // readValue 对单值 LONG 返回数组，IFD 指针要取数组里的第一个元素，
  // 否则 offset 会变成数组，解析子 IFD 时抛错，导致拍摄时间 / GPS 全部丢失。
  const ifdOffset = (value) => (Array.isArray(value) ? value[0] : value) || 0
  const exifIfd = parseIfd(tiff, ifdOffset(ifd0.exifIfd), little, {
    0x9003: 'dateOriginal',
    0x9004: 'dateDigitized',
    0xa002: 'pixelX',
    0xa003: 'pixelY',
  })
  const gpsIfd = parseIfd(tiff, ifdOffset(ifd0.gpsIfd), little, {
    0x0001: 'latRef',
    0x0002: 'lat',
    0x0003: 'lonRef',
    0x0004: 'lon',
  })

  const lat = gpsFrom(gpsIfd.lat, gpsIfd.latRef)
  const lon = gpsFrom(gpsIfd.lon, gpsIfd.lonRef)
  const gps = lat !== null && lon !== null
    ? { lat, lon, latitude: lat, longitude: lon }
    : null

  return {
    takenAt: parseExifDate(exifIfd.dateOriginal || exifIfd.dateDigitized || ifd0.dateTime),
    width: Array.isArray(exifIfd.pixelX) ? exifIfd.pixelX[0] : (exifIfd.pixelX || 0),
    height: Array.isArray(exifIfd.pixelY) ? exifIfd.pixelY[0] : (exifIfd.pixelY || 0),
    camera: [ifd0.make, ifd0.model].filter(Boolean).join(' ').trim(),
    gps,
  }
}

/**
 * 读取单张图片的元数据。
 * @returns {{ path, bytes, width, height, format, camera, takenAt, takenAtMs, timeSource, gps }}
 */
export async function readMeta(filePath, { exifOnly = false } = {}) {
  const info = await stat(filePath)
  const format = extname(String(filePath)).replace('.', '').toLowerCase()
  let exif = null

  if (format === 'jpg' || format === 'jpeg') {
    try {
      const fh = await open(filePath, 'r')
      try {
        // EXIF 一般在文件头部，读前 128KB 足够覆盖 APP1
        const size = Math.min(info.size, 128 * 1024)
        const buf = Buffer.alloc(size)
        await fh.read(buf, 0, size, 0)
        exif = parseJpegExif(buf)
      } finally {
        await fh.close()
      }
    } catch {
      exif = null
    }
  } else if (format === 'heic' || format === 'heif') {
    try {
      const fh = await open(filePath, 'r')
      try {
        // HEIF 的 Exif item 在 meta box 里，一般也靠前；多读一些更稳
        const size = Math.min(info.size, 512 * 1024)
        const buf = Buffer.alloc(size)
        await fh.read(buf, 0, size, 0)
        exif = parseHeicExif(buf)
      } finally {
        await fh.close()
      }
    } catch {
      exif = null
    }
  }

  let takenAt = exif?.takenAt || ''
  let timeSource = takenAt ? 'exif' : ''
  // exifOnly：照片录入只信 EXIF，不再用文件名 / 文件修改时间兜底。
  if (!takenAt && !exifOnly) {
    takenAt = dateFromName(basename(String(filePath)))
    if (takenAt) timeSource = 'filename'
  }
  if (!takenAt && !exifOnly) {
    takenAt = isoFromDate(info.mtime)
    timeSource = 'mtime'
  }

  return {
    path: filePath,
    bytes: info.size,
    width: Number(exif?.width) || 0,
    height: Number(exif?.height) || 0,
    format,
    camera: exif?.camera || '',
    takenAt,
    takenAtMs: Date.parse(takenAt) || 0,
    timeSource,
    gps: exif?.gps || null,
  }
}
