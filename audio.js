import { spawn } from 'node:child_process'
import { mkdtemp, open, readdir, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'

const profiles = {
  compact: { sampleRate: 16000, channels: 1, kbps: 32 },
  balanced: { sampleRate: 24000, channels: 1, kbps: 64 },
  high: { sampleRate: 48000, channels: 2, kbps: 128 },
}
const maxSeconds = 1200
const maxDecoded = 59 * 1024 * 1024
const unavailable = '未找到可用的 FFmpeg。请用 DSH_FFMPEG_PATH 指定支持 fd 和 libmp3lame 的可执行文件绝对路径。'
const invalid = '音频转码失败，请检查音轨、文件格式及 FFmpeg 的 fd 和 libmp3lame 支持。'
class AudioError extends Error {}

export async function findFfmpeg() {
  const override = process.env.DSH_FFMPEG_PATH
  if (override) {
    if (!path.isAbsolute(override)) throw new AudioError(unavailable)
    return override
  }
  const windows = process.platform === 'win32'
  const local = process.env.LOCALAPPDATA
  if (windows && local && path.isAbsolute(local)) {
    const dir = path.join(local, 'Programs/Python/Python313/Lib/site-packages/imageio_ffmpeg/binaries')
    const names = await readdir(dir).catch(() => [])
    const exe = names.find(name => /^ffmpeg-win-x86_64-v[\d.]+\.exe$/i.test(name))
    if (exe) return path.join(dir, exe)
  }
  // Never resolve an executable relative to an untrusted workspace.
  for (const dir of (process.env.PATH || '').split(path.delimiter)) {
    if (!path.isAbsolute(dir)) continue
    const file = path.join(dir, windows ? 'ffmpeg.exe' : 'ffmpeg')
    if ((await stat(file).catch(() => null))?.isFile()) return file
  }
  throw new AudioError(unavailable)
}

function checkAbort(signal) {
  if (signal?.aborted) throw new DOMException('音频转码已取消。', 'AbortError')
}

async function transcode(exe, file, precision, signal) {
  const { sampleRate, channels, kbps } = profiles[precision]
  // Count actual samples instead of trusting duration tags or discontinuous timestamps.
  // One extra sample distinguishes an overlong recording from an exact fit.
  const seconds = precision === 'high' ? Math.ceil(maxDecoded / (sampleRate * channels * 2)) : maxSeconds
  const args = [
    '-nostdin', '-v', 'quiet', '-xerror', '-progress', 'pipe:2',
    '-protocol_whitelist', 'fd', '-format_whitelist', 'wav,mp3,ogg,matroska,webm,mov,mp4,m4a,3gp,3g2,mj2',
    '-i', 'fd:', '-map', '0:a:0', '-map_metadata', '-1', '-map_chapters', '-1',
    '-af', `aresample=${sampleRate},asetpts=N/SR/TB,atrim=end_sample=${seconds * sampleRate + 1}`,
    '-ar', String(sampleRate), '-ac', String(channels), '-c:a', 'libmp3lame', '-b:a', `${kbps}k`,
    '-id3v2_version', '0', '-write_xing', '0', '-f', 'mp3', 'pipe:1',
  ]
  const input = await open(file, 'r')
  try {
    checkAbort(signal)
    return await new Promise((resolve, reject) => {
      const child = spawn(exe, args, {
        stdio: [input.fd, 'pipe', 'pipe'], windowsHide: true,
        env: process.platform === 'win32' ? { SystemRoot: process.env.SystemRoot } : {},
        timeout: 120000, killSignal: 'SIGKILL', signal,
      })
      const chunks = []
      let bytes = 0
      let progress = ''
      let failed = false
      const stop = () => { failed = true; child.kill('SIGKILL') }
      child.on('error', () => { failed = true })
      child.stdout.on('error', stop).on('data', chunk => {
        bytes += chunk.length
        if (bytes > (seconds + 1) * kbps * 125) return stop()
        chunks.push(chunk)
      })
      child.stderr.on('error', stop).on('data', chunk => {
        progress = (progress + chunk).slice(-2048)
      })
      // Wait for close even on abort so the inherited file handle is released.
      child.once('close', code => {
        if (!child.pid) return reject(new AudioError(unavailable))
        if (child.killed && !failed) return reject(new AudioError('音频转码超时，请分段后重试。'))
        const duration = Number([...progress.matchAll(/^out_time_us=(\d+)/gm)].at(-1)?.[1]) / 1e6
        if (failed || code !== 0 || !bytes || !(duration > 0) || !progress.includes('progress=end')) {
          return reject(new AudioError(invalid))
        }
        // Headerless constant-rate MP3 includes encoder delay and whole-frame padding.
        const decodedBytes = Math.ceil(bytes * sampleRate / (kbps * 125)) * channels * 2
        resolve({ duration, decodedBytes, mp3: Buffer.concat(chunks, bytes) })
      })
    })
  } finally {
    await input.close()
  }
}

export async function encodeAudio(data, config = {}, signal) {
  checkAbort(signal)
  if (!Buffer.isBuffer(data) || !data.length) throw new AudioError(invalid)
  // A seekable stdin permits M4A with a trailing index, without granting file: access.
  let dir
  try {
    const field = config.precision
    const value = typeof field?.get === 'function' ? field.get() : field
    const requestedPrecision = value === 'compact' || value === 'high' ? value : 'balanced'
    const exe = await findFfmpeg()
    checkAbort(signal)
    dir = await mkdtemp(path.join(tmpdir(), 'dsh-gpt-audio-'))
    const file = path.join(dir, 'input')
    await writeFile(file, data, { flag: 'wx', mode: 0o600, signal })
    let precision = requestedPrecision
    let result = await transcode(exe, file, precision, signal)
    if (precision === 'high' && result.decodedBytes > maxDecoded) {
      precision = 'balanced'
      result = await transcode(exe, file, precision, signal)
    }
    if (result.duration > maxSeconds) throw new AudioError('单段音频最多 20 分钟，请分段后重试。')
    if (result.decodedBytes > maxDecoded) throw new AudioError(invalid)
    const { sampleRate, channels, kbps } = profiles[precision]
    return {
      item: { type: 'input_audio', audio_url: `data:audio/mpeg;base64,${result.mp3.toString('base64')}` },
      decodedBytes: result.decodedBytes, duration: result.duration,
      precision, requestedPrecision, sampleRate, channels, bitrate: `${kbps}k`,
    }
  } catch (error) {
    if (error instanceof AudioError) throw error
    throw new AudioError(invalid)
  } finally {
    if (dir) await rm(dir, { recursive: true, force: true, maxRetries: 3 }).catch(() => {
      throw new AudioError('音频临时文件清理失败，请检查系统临时目录。')
    })
    checkAbort(signal)
  }
}
