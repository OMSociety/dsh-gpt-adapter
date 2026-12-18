import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import test from 'node:test'
import { createVideoCache } from '../video.js'

const video = await readFile(new URL('./video-probe.mp4', import.meta.url))
const source = {
  name: 'clip.mp4', bytes: video.length,
  sha256: createHash('sha256').update(video).digest('hex'),
  read: async () => video,
}
const cleared = { cleared: 1, failed: 0 }
const failed = { cleared: 0, failed: 1 }

function route(overrides = {}) {
  const calls = []
  return {
    provider: 'A', scope: 'session:1|A|v1', baseUrl: 'https://a.example/api/v1/',
    headers: new Headers({ authorization: 'Bearer mock-A', 'content-type': 'application/json', 'content-length': '10' }),
    check() {}, calls,
    async fetch(url, init) {
      calls.push({ url, ...init })
      return init.method === 'POST' ? Response.json({ id: `file-${calls.length}` }) : new Response(null, { status: 204 })
    },
    ...overrides,
  }
}

test('concurrent calls reuse one multipart upload; listing and name selection do not expose IDs', async () => {
  const cache = createVideoCache()
  const a = route()
  let reads = 0
  const clip = { ...source, read: async () => { reads++; return video } }
  const ids = await Promise.all([cache.resolve(clip, a), cache.resolve({ ...clip, name: 'copy.mp4' }, a)])
  assert.deepEqual(ids, ['file-1', 'file-1'])
  assert.equal(reads, 1)
  assert.equal(a.calls.length, 1)
  const [post] = a.calls
  assert.equal(post.url, 'https://a.example/api/v1/files')
  assert.equal(post.redirect, 'error')
  assert.equal(post.headers.get('authorization'), 'Bearer mock-A')
  assert.equal(post.headers.has('content-type'), false)
  assert.equal(post.headers.has('content-length'), false)
  assert.equal(a.headers.get('content-type'), 'application/json')
  assert.equal(post.body.get('purpose'), 'user_data')
  const file = post.body.get('file')
  assert.equal(file.name, source.name)
  assert.equal(file.type, 'video/mp4')
  assert.deepEqual(Buffer.from(await file.arrayBuffer()), video)
  assert.deepEqual(cache.list(a.scope), ['clip.mp4', 'copy.mp4'])
  assert.deepEqual(await cache.clear(a.scope, { names: ['other.mp4'] }), { cleared: 0, failed: 0 })
  assert.deepEqual(await cache.clear(a.scope, { names: ['COPY.MP4'] }), cleared)
  assert.deepEqual(cache.list(a.scope), [])
  assert.equal(a.calls[1].url, `${post.url}/file-1`)
  assert.equal(a.calls[1].redirect, 'error')
  assert.equal(await cache.resolve(clip, a), 'file-3')
})

test('scope isolates session/account/revision; disabling a provider deletes only via the original routes', async () => {
  const cache = createVideoCache()
  const a = route()
  const b = route({ provider: 'B', scope: 'session:1|B|v1', baseUrl: 'https://b.example/v1' })
  await cache.resolve(source, a)
  await cache.resolve(source, b)
  for (const scope of ['session:2|A|v1', 'session:1|A|v2']) await cache.resolve(source, { ...a, scope })
  assert.equal(a.calls.length, 3)
  a.headers.set('authorization', 'Bearer mock-B')
  a.baseUrl = b.baseUrl
  a.fetch = b.fetch
  a.check = () => { throw new Error('disabled') }
  assert.deepEqual(await cache.clearProvider('A'), { cleared: 3, failed: 0 })
  assert.deepEqual(cache.list(a.scope), [])
  assert.deepEqual(cache.list(b.scope), ['clip.mp4'])
  assert.equal(b.calls.length, 1)
  assert.deepEqual(a.calls.slice(3).map(call => [call.url, call.headers.get('authorization')]),
    [1, 2, 3].map(id => [`https://a.example/api/v1/files/file-${id}`, 'Bearer mock-A']))
  assert.deepEqual(await cache.dispose(), cleared)
  await assert.rejects(cache.resolve(source, b), /关闭/)
})

test('denied, invalid and oversized uploads never reach Files; recheck after reading catches revocation', async () => {
  const cache = createVideoCache()
  const a = route()
  let reads = 0
  const clip = { ...source, read: async () => { reads++; return video } }
  for (const baseUrl of ['http://a.example', 'https://user@a.example', 'https://a.example/v1?key=private', 'invalid']) {
    await assert.rejects(cache.resolve(clip, { ...a, baseUrl }), /HTTPS/)
  }
  for (const input of [{ bytes: 256 * 1024 * 1024 + 1 }, { name: 'a.mov' }, { name: '../a.mp4' }, { sha256: '' }]) {
    await assert.rejects(cache.resolve({ ...clip, ...input }, a), /MP4/)
  }
  await assert.rejects(cache.resolve(clip, { ...a, signal: AbortSignal.abort('private') }), { name: 'AbortError' })
  const deny = () => { throw new Error('private') }
  await assert.rejects(cache.resolve(clip, { ...a, check: deny }), /授权/)
  assert.equal(reads, 0)
  await assert.rejects(cache.resolve({ ...source, bytes: video.length + 1 }, a), /MP4/)
  await assert.rejects(cache.resolve({ ...source, read: async () => Buffer.alloc(video.length) }, a), /MP4/)
  await assert.rejects(cache.resolve({ ...source, read: async () => { a.check = deny; return video } }, a), /授权/)
  assert.deepEqual(cache.list(a.scope), [])
  assert.equal(a.calls.length, 0)
})

test('read, HTTP, transport and untrusted response errors are sanitized and retryable', async () => {
  const cache = createVideoCache()
  const a = route()
  const validate = error => !String(error).includes('private') && /读取|上传/.test(error.message)
  const reject = async () => { throw new Error('private') }
  await assert.rejects(cache.resolve({ ...source, read: reject }, a), validate)
  for (const fetch of [reject, async () => new Response('private', { status: 403 }),
    async () => new Response('private'), async () => Response.json({ id: '../private' })]) {
    await assert.rejects(cache.resolve(source, { ...a, fetch }), validate)
    assert.deepEqual(cache.list(a.scope), [])
  }
  assert.equal(await cache.resolve(source, a), 'file-1')
})

test('failed deletes are retryable, not reusable, including a failed disposal', async () => {
  const cache = createVideoCache()
  const results = [Response.json({ deleted: false }), new Response(null, { status: 404 }),
    new Response(null, { status: 503 }), Response.json({ deleted: true, id: 'file-2' })]
  let uploads = 0
  const a = route({ fetch: async (_, { method }) => method === 'DELETE' ? results.shift() : Response.json({ id: `file-${++uploads}` }) })
  await cache.resolve(source, a)
  assert.deepEqual(await cache.clear(a.scope, { all: true }), failed)
  assert.deepEqual(cache.list(a.scope), [source.name])
  assert.equal(await cache.resolve(source, a), 'file-2')
  assert.deepEqual(await cache.dispose(), { cleared: 1, failed: 1 })
  assert.deepEqual(await cache.dispose(), cleared)
  assert.deepEqual(cache.list(a.scope), [])
})

test('an aborted waiter leaves the original upload running; a revoked cache hit cannot return the ID', async () => {
  const cache = createVideoCache()
  const response = Promise.withResolvers()
  const a = route({ fetch: () => response.promise })
  const first = cache.resolve(source, a)
  const caller = new AbortController()
  const second = cache.resolve(source, { ...a, signal: caller.signal })
  caller.abort('private')
  await assert.rejects(second, { name: 'AbortError' })
  response.resolve(Response.json({ id: 'file-original' }))
  assert.equal(await first, 'file-original')
  const hit = cache.resolve(source, a)
  a.check = () => { throw new Error('private') }
  await assert.rejects(hit, /授权/)
})

test('external cancellation reaches the POST and allows a clean retry', async () => {
  const cache = createVideoCache()
  const started = Promise.withResolvers()
  const caller = new AbortController()
  const a = route({ signal: caller.signal, fetch: (_, { signal }) => new Promise((_, reject) => {
    signal.addEventListener('abort', () => reject(signal.reason), { once: true })
    started.resolve()
  }) })
  const pending = cache.resolve(source, a)
  await started.promise
  caller.abort(new Error('private'))
  await assert.rejects(pending, { name: 'AbortError', message: '视频上传已取消。' })
  assert.deepEqual(cache.list(a.scope), [])
  assert.equal(await cache.resolve(source, route()), 'file-1')
})

test('clear during upload cancels the request and deletes a late file ID exactly once', async () => {
  const cache = createVideoCache()
  const started = Promise.withResolvers()
  const late = Promise.withResolvers()
  const deletes = []
  const a = route({ fetch: async (url, { method, signal }) => {
    if (method === 'POST') {
      started.resolve(signal)
      return late.promise
    }
    deletes.push([url, signal.aborted])
    return new Response(null, { status: 204 })
  } })
  const pending = cache.resolve(source, a)
  const signal = await started.promise
  const clearing = cache.clearProvider(a.provider)
  assert.equal(signal.aborted, true)
  late.resolve(Response.json({ id: 'file-late' }))
  await assert.rejects(pending, { name: 'AbortError' })
  assert.deepEqual(await clearing, cleared)
  assert.deepEqual(deletes, [['https://a.example/api/v1/files/file-late', false]])
  assert.deepEqual(cache.list(a.scope), [])
})
