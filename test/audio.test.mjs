import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { encodeAudio, findFfmpeg } from '../audio.js'

const exe = await findFfmpeg()
const ffmpeg = (args, input) => execFileSync(exe, ['-v', 'error', '-nostdin', ...args], { input, windowsHide: true })
const sample = ['-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=16000:duration=0.25']

async function temporary(t) {
  const dir = await mkdtemp(path.join(tmpdir(), 'audio-test-'))
  t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 3 }))
  return dir
}

function useEnv(t, key, value) {
  const before = process.env[key]
  process.env[key] = value
  t.after(() => {
    if (before === undefined) delete process.env[key]
    else process.env[key] = before
  })
}

test('live audio precision sends MP3 and budgets actual decoded PCM, including padding', async t => {
  const file = path.join(await temporary(t), 'tone.wav')
  ffmpeg([...sample, file])
  const wav = await readFile(file)
  let precision
  const config = { precision: { get: () => precision } }
  for (const [value, rate, channels, kbps] of [[undefined, 24000, 1, 64], ['compact', 16000, 1, 32], ['high', 48000, 2, 128]]) {
    precision = value
    const audio = await encodeAudio(wav, config)
    assert.equal(audio.precision, value ?? 'balanced')
    assert.equal(audio.duration, 0.25)
    assert.equal(audio.item.type, 'input_audio')
    assert.match(audio.item.audio_url, /^data:audio\/mpeg;base64,/)
    const mp3 = Buffer.from(audio.item.audio_url.split(',')[1], 'base64')
    const pcm = ffmpeg(['-i', 'pipe:0', '-f', 's16le', 'pipe:1'], mp3)
    assert.equal(audio.decodedBytes, pcm.length)
    assert.equal(pcm.length, mp3.length * rate * channels * 2 / (kbps * 125))
    assert.ok(pcm.some(byte => byte !== 0))
  }
})

test('MP3, M4A with trailing index, Ogg and WebM work without ffprobe or metadata forwarding', async t => {
  const dir = await temporary(t)
  for (const ext of ['mp3', 'm4a', 'ogg', 'webm']) {
    const file = path.join(dir, `tone.${ext}`)
    ffmpeg([...sample, '-metadata', 'title=private-metadata', file])
    const audio = await encodeAudio(await readFile(file))
    assert.ok(Math.abs(audio.duration - 0.25) < 0.1, ext)
    assert.equal(Buffer.from(audio.item.audio_url.split(',')[1], 'base64').includes('private-metadata'), false)
  }
})

test('long high precision clips fall back in full; oversize clips are rejected, not truncated', async t => {
  const dir = await temporary(t)
  for (const seconds of [330, 1200, 1201]) {
    const file = path.join(dir, `silence-${seconds}.wav`)
    ffmpeg(['-f', 'lavfi', '-i', 'anullsrc=r=8000:cl=mono', '-t', String(seconds), '-c:a', 'pcm_u8', file])
    const pending = encodeAudio(await readFile(file), { precision: seconds === 330 ? 'high' : 'balanced' })
    if (seconds > 1200) {
      await assert.rejects(pending, /20 分钟/)
    } else {
      const audio = await pending
      assert.equal(audio.precision, 'balanced')
      assert.equal(audio.duration, seconds)
      assert.ok(audio.item.audio_url.length <= 50 * 1024 * 1024)
      assert.ok(audio.decodedBytes <= 59 * 1024 * 1024)
    }
  }
})

test('invalid data, playlists, abort and missing executable do not leak input, paths or temp files', async t => {
  const dir = await temporary(t)
  for (const key of ['TMPDIR', 'TMP', 'TEMP']) useEnv(t, key, dir)
  for (const text of ['private-data', '#EXTM3U\n#EXTINF:5,\nhttps://invalid.invalid/private-data\n', "ffconcat version 1.0\nfile 'private-data.wav'\n"]) {
    await assert.rejects(encodeAudio(Buffer.from(text)), error => {
      assert.match(error.message, /音频转码失败/)
      assert.doesNotMatch(error.message, /private-data|audio-test-/)
      return true
    })
  }
  const file = path.join(dir, 'long.wav')
  ffmpeg(['-f', 'lavfi', '-i', 'anullsrc=r=8000:cl=mono', '-t', '300', file])
  const data = await readFile(file)
  const controller = new AbortController()
  const pending = encodeAudio(data, {}, controller.signal)
  setTimeout(() => controller.abort(new Error('private-data')), 50)
  await assert.rejects(pending, { name: 'AbortError', message: '音频转码已取消。' })
  await assert.rejects(encodeAudio(data, {}, controller.signal), { name: 'AbortError' })
  useEnv(t, 'DSH_FFMPEG_PATH', path.join(dir, 'missing.exe'))
  await assert.rejects(encodeAudio(data), /未找到可用的 FFmpeg/)
  assert.deepEqual(await readdir(dir), ['long.wav'])
})
