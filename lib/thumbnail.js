// 生成给模型看的缩略图（只用于看图，不参与上传）。
//
// 不引第三方依赖，复用系统能力：
//   Windows  PowerShell + WIC（和 HEIC 转换同一套）
//   macOS    sips
//   Linux    magick / ffmpeg
// 输出统一为 JPEG；失败时抛出错误，由调用方决定是否跳过。
import { execFile } from 'node:child_process'
import { copyFile, mkdir, readFile, stat, unlink, writeFile } from 'node:fs/promises'
import { dirname, extname, join } from 'node:path'
import { tmpdir } from 'node:os'

const WINDOWS_SCRIPT = `param([string]$InPath,[string]$OutPath,[int]$MaxSize,[int]$Quality)
Add-Type -AssemblyName PresentationCore
$stream = [System.IO.File]::OpenRead($InPath)
try {
  $decoder = [System.Windows.Media.Imaging.BitmapDecoder]::Create($stream, 'None', 'OnLoad')
  $frame = $decoder.Frames[0]
  $pw = [double]$frame.PixelWidth
  $ph = [double]$frame.PixelHeight
  if ($pw -le 0 -or $ph -le 0) { throw '图片尺寸为 0' }
  $scale = [Math]::Min(1.0, [Math]::Min([double]$MaxSize / $pw, [double]$MaxSize / $ph))
  if ($scale -le 0) { $scale = 1.0 }
  $transform = New-Object System.Windows.Media.ScaleTransform($scale, $scale)
  $resized = New-Object System.Windows.Media.Imaging.TransformedBitmap($frame, $transform)
  $encoder = New-Object System.Windows.Media.Imaging.JpegBitmapEncoder
  $encoder.QualityLevel = $Quality
  $encoder.Frames.Add([System.Windows.Media.Imaging.BitmapFrame]::Create($resized))
  $out = [System.IO.File]::Create($OutPath)
  try { $encoder.Save($out) } finally { $out.Dispose() }
} finally { $stream.Dispose() }
`

function run(command, args, timeout = 30000) {
  return new Promise((resolve, reject) => {
    execFile(command, args, { windowsHide: true, timeout }, (error, _stdout, stderr) => {
      if (error) reject(new Error(`${command} 失败：${String(stderr || error.message).trim().slice(0, 200)}`))
      else resolve()
    })
  })
}

async function isJpeg(filePath) {
  try {
    const buffer = await readFile(filePath)
    return buffer.length > 512 && buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff
  } catch {
    return false
  }
}

async function windowsThumb(src, dest, { maxSize, quality }) {
  const scriptPath = join(tmpdir(), `qingshi-thumb-${Date.now()}-${Math.random().toString(36).slice(2)}.ps1`)
  await writeFile(scriptPath, WINDOWS_SCRIPT, 'utf8')
  try {
    await run('powershell.exe', [
      '-NoProfile',
      '-NonInteractive',
      '-ExecutionPolicy',
      'Bypass',
      '-File',
      scriptPath,
      '-InPath',
      src,
      '-OutPath',
      dest,
      '-MaxSize',
      String(maxSize),
      '-Quality',
      String(quality),
    ])
    return 'windows-wic'
  } finally {
    await unlink(scriptPath).catch(() => {})
  }
}

async function macThumb(src, dest, { maxSize, quality }) {
  await run('sips', ['-Z', String(maxSize), '-s', 'format', 'jpeg', '-s', 'formatOptions', String(quality), src, '--out', dest])
  return 'sips'
}

async function linuxThumb(src, dest, { maxSize, quality }) {
  try {
    await run('magick', [src, '-resize', `${maxSize}x${maxSize}>`, '-quality', String(quality), dest])
    return 'magick'
  } catch {
    await run('ffmpeg', ['-y', '-loglevel', 'error', '-i', src, '-frames:v', '1', '-q:v', '4', dest])
    return 'ffmpeg'
  }
}

/**
 * 生成缩略图。返回 { path, tool, bytes }。
 */
export async function makeThumbnail(src, dest, { maxSize = 512, quality = 72 } = {}) {
  await mkdir(dirname(dest), { recursive: true })
  const attempts = []
  const strategies = process.platform === 'win32'
    ? [windowsThumb]
    : process.platform === 'darwin'
      ? [macThumb]
      : [linuxThumb]

  for (const strategy of strategies) {
    try {
      const tool = await strategy(src, dest, { maxSize, quality })
      if (await isJpeg(dest)) {
        const info = await stat(dest)
        return { path: dest, tool, bytes: info.size }
      }
      attempts.push(`${tool}：输出不是有效 JPEG`)
    } catch (error) {
      attempts.push(error.message)
    }
    await unlink(dest).catch(() => {})
  }

  // 兜底：原图本身很小且是 JPEG，直接复用
  try {
    const info = await stat(src)
    if (['.jpg', '.jpeg'].includes(extname(src).toLowerCase()) && info.size <= 400 * 1024) {
      await copyFile(src, dest)
      return { path: dest, tool: 'copy-small-jpeg', bytes: info.size }
    }
  } catch {
    // ignore
  }

  throw new Error(`无法生成缩略图：${attempts.join('；') || '没有可用的图片处理工具'}`)
}
