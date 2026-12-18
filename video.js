const MAX_BYTES = 256 * 1024 * 1024

function filesRoute({ provider, scope, baseUrl, headers, fetch }) {
  try {
    const url = new URL(baseUrl)
    if (url.protocol !== 'https:' || url.username || url.password || /[?#]/.test(baseUrl)
      || typeof provider !== 'string' || !provider.trim() || typeof scope !== 'string' || !scope.trim()
      || typeof fetch !== 'function' || !headers) throw new Error()
    const snapshot = new Headers(headers)
    snapshot.delete('content-type')
    snapshot.delete('content-length')
    snapshot.set('accept', 'application/json')
    return { provider, scope, endpoint: `${url.href.replace(/\/+$/, '')}/files`, headers: snapshot, fetch }
  } catch {
    throw new Error('视频线路不完整，请检查当前提供商的 HTTPS API 地址和认证设置。')
  }
}

function verify(transport, signal = transport.signal) {
  if (signal?.aborted) throw new DOMException('视频上传已取消。', 'AbortError')
  try {
    transport.check()
  } catch {
    throw new Error('视频授权已失效，请在当前线路重新添加视频。')
  }
}

async function upload(entry, source, transport, name, bytes) {
  const signal = AbortSignal.any([transport.signal, entry.stop.signal, AbortSignal.timeout(600_000)].filter(Boolean))
  let data
  try {
    data = await source.read()
  } catch {
    verify(transport, signal)
    throw new Error('视频读取或校验失败，请重新添加文件。')
  }
  verify(transport, signal)
  if (!Buffer.isBuffer(data) || data.length !== bytes || data.toString('latin1', 4, 8) !== 'ftyp') {
    throw new Error('视频大小或 MP4 容器标记不符，请检查原文件。')
  }
  const body = new FormData()
  body.append('purpose', 'user_data')
  body.append('file', new Blob([data], { type: 'video/mp4' }), name)
  verify(transport, signal)
  try {
    const { fetch } = entry
    const response = await fetch(entry.endpoint, {
      method: 'POST', headers: new Headers(entry.headers), body, redirect: 'error', signal,
    })
    if (!response.ok || response.redirected) {
      await response.body?.cancel()
      throw new Error()
    }
    const { id } = await response.json()
    if (typeof id !== 'string' || !/^[A-Za-z0-9_-]{1,256}$/.test(id)) throw new Error()
    // A transport may deliver the ID despite cancellation. Keep it for DELETE, never for reuse.
    entry.fileId = id
  } catch {
    verify(transport, signal)
    throw new Error('视频上传失败，请确认当前线路支持 Files API 和 user_data 后重试。')
  }
  verify(transport, signal)
}

async function deleteRemote({ fetch, endpoint, fileId, headers }) {
  // Cleanup must use the upload's route even when its settings or request signal have expired.
  const response = await fetch(`${endpoint}/${fileId}`, {
    method: 'DELETE', headers: new Headers(headers), redirect: 'error', signal: AbortSignal.timeout(30_000),
  })
  if (response.redirected || response.status !== 200) {
    await response.body?.cancel()
    return !response.redirected && (response.status === 204 || response.status === 404)
  }
  const result = await response.json()
  return result?.deleted === true && (result.id === undefined || result.id === fileId)
}

// A second request can stop waiting without cancelling the first request's upload.
async function joinUpload(pending, signal) {
  if (!signal) return pending
  const { promise, reject } = Promise.withResolvers()
  const abort = () => reject(new DOMException('视频上传已取消。', 'AbortError'))
  signal.addEventListener('abort', abort, { once: true })
  try {
    await Promise.race([pending, promise])
  } finally {
    signal.removeEventListener('abort', abort)
  }
}

export function createVideoCache() {
  const entries = new Set()
  let disposed = false

  async function remove(entry) {
    entry.stop.abort()
    await Promise.allSettled([entry.upload])
    if (entry.fileId && !await deleteRemote(entry)) return false
    entries.delete(entry)
    return true
  }

  // Retire synchronously, share concurrent deletions, and keep failed entries for a later retry.
  function retire(entry) {
    entry.removal ??= remove(entry).catch(() => false).finally(() => { entry.removal = undefined })
    return entry.removal
  }

  async function resolve(source, transport) {
    if (disposed) throw new Error('视频缓存已关闭。')
    verify(transport)
    const route = filesRoute(transport)
    const { name, bytes, sha256 } = source
    if (typeof name !== 'string' || !/^[^/\\:\x00-\x1f]+\.mp4$/i.test(name)
      || !Number.isSafeInteger(bytes) || bytes < 12 || bytes > MAX_BYTES
      || typeof sha256 !== 'string' || !/^[0-9a-f]{64}$/i.test(sha256)) {
      throw new Error('仅支持有完整摘要且不超过 256 MiB 的 MP4 文件。')
    }
    let entry = [...entries].find(item => !item.stop.signal.aborted && item.scope === route.scope
      && item.provider === route.provider && item.endpoint === route.endpoint && item.sha256 === sha256)
    if (entry) {
      await joinUpload(entry.upload, transport.signal)
    } else {
      entry = { ...route, sha256, names: new Set([name]), stop: new AbortController() }
      entries.add(entry)
      entry.upload = upload(entry, source, transport, name, bytes)
      try {
        await entry.upload
      } catch (error) {
        if (entry.fileId) await retire(entry)
        else entries.delete(entry)
        throw error
      }
    }
    verify(transport)
    if (entry.stop.signal.aborted) throw new Error('视频缓存已清理，请重新添加视频。')
    entry.names.add(name)
    return entry.fileId
  }

  function list(scope) {
    return [...new Set([...entries].filter(entry => entry.scope === scope).flatMap(entry => [...entry.names]))]
  }

  async function removeMatching(matches) {
    const results = await Promise.all([...entries].filter(matches).map(retire))
    const cleared = results.filter(Boolean).length
    return { cleared, failed: results.length - cleared }
  }

  function clear(scope, { names = [], all = false } = {}) {
    const wanted = new Set(names.map(name => name.toLowerCase()))
    return removeMatching(entry => entry.scope === scope
      && (all === true || [...entry.names].some(name => wanted.has(name.toLowerCase()))))
  }

  function clearProvider(provider) {
    return removeMatching(entry => entry.provider === provider)
  }

  function dispose() {
    disposed = true
    return removeMatching(() => true)
  }

  return { resolve, list, clear, clearProvider, dispose }
}
