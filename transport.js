import { createHash, randomUUID } from 'node:crypto'
import { encodeAudio } from './audio.js'

export const MODEL = 'gpt-6.3-astra'
const hash = value => createHash('sha256').update(value).digest('hex')
export const mediaKind = name => /\.mp4$/i.test(name) ? 'video' : /\.(wav|mp3|m4a|ogg|webm)$/i.test(name) ? 'audio' : undefined
export const limit = kind => (kind === 'audio' ? 100 : 256) * 1024 ** 2

function endpoint(value) {
  const url = new URL(value)
  if (url.protocol !== 'https:' || url.username || url.password || /[?#]/.test(value)) throw new Error('HTTPS required')
  return url.href.replace(/\/+$/, '')
}

export function routeFor(ctx, config, PiAiAdapter, agent) {
  try {
    const { provider, model } = agent.model.current()
    const sessionId = agent.session.id
    if (!sessionId || !provider || model !== MODEL) return
    const rows = config.routes.get().filter(row => row.provider === provider && (row.model === undefined || row.model === model))
    const [row] = rows
    if (rows.length !== 1 || typeof row.revision !== 'string' || !row.revision.trim()) return
    const audio = row.audio === true
    const video = row.video === true
    if (!audio && !video) return
    const adapter = ctx.llm.adapters.get(provider)?.adapter
    if (!(adapter instanceof PiAiAdapter)) return
    const snapshot = adapter.current()
    const selected = adapter.modelOf(snapshot, provider, model)
    if (selected.api !== 'openai-responses' || selected.provider !== provider || selected.id !== model) return
    const profile = snapshot.profiles.get(provider)
    if (!profile || typeof snapshot.models.applyAuth !== 'function') return
    const baseUrl = endpoint(selected.baseUrl)
    const key = JSON.stringify([sessionId, provider, model, baseUrl, row.revision, audio, video])
    return { key, adapter, snapshot, selected, profile, sessionId, provider, model, audio, video, baseUrl }
  } catch { return undefined }
}

// Resolve identity at admission; a later replay may already be using another account.
export async function account(route, signal) {
  const { adapter, snapshot, selected, profile, provider, sessionId } = route
  const apiKey = await adapter.config.resolveApiKey(provider, profile)
  const { requestModel, requestOptions } = await snapshot.models.applyAuth(selected, {
    apiKey, headers: profile.headers, sessionId, signal,
  })
  if (requestModel.provider !== provider || requestModel.id !== route.model || requestModel.api !== selected.api
    || endpoint(requestModel.baseUrl) !== route.baseUrl) throw new Error('线路不匹配')
  const headers = new Headers(requestModel.headers)
  for (const [name, value] of new Headers(requestOptions.headers)) headers.set(name, value)
  if (!headers.has('authorization') && requestOptions.apiKey) headers.set('authorization', `Bearer ${requestOptions.apiKey}`)
  if (!headers.get('authorization')?.trim()) throw new Error('无法确认当前账号')
  return wireScope(route, headers)
}

function wireScope(route, headers) {
  const expected = new Headers()
  for (const [name, value] of headers) {
    // SDK-generated fields are transport metadata, not authentication overrides.
    if (/^(?:accept|accept-encoding|content-type|content-length|user-agent|session-id|x-session-id|x-client-request-id|x-stainless-.+|openai-beta)$/i.test(name)) continue
    expected.set(name, value)
  }
  return hash(JSON.stringify([route.key, [...expected]]))
}

export async function readAttachment(store, ref, signal) {
  const kind = mediaKind(ref.name)
  if (!kind || !Number.isSafeInteger(ref.bytes) || ref.bytes <= 0 || ref.bytes > limit(kind)) throw new Error('附件大小超限')
  const data = Buffer.allocUnsafe(ref.bytes)
  let offset = 0
  for await (const chunk of store.readFileStream(ref, signal)) {
    signal.throwIfAborted()
    data.set(chunk, offset)
    offset += chunk.byteLength
  }
  if (offset !== ref.bytes || `sha256:${hash(data)}` !== ref.attachmentId) throw new Error('附件完整性校验失败')
  return data
}

// DSH replaces a FileBlock one-for-one. Only replace positions proven by the unprojected request.
function mark(options, { files, reads, createUserMessage }) {
  const pending = new Map()
  function marker(ref) {
    const text = `dsh-media:${randomUUID()}`
    pending.set(text, ref)
    return { type: 'text', text }
  }
  const messages = []
  let batch = []
  for (const [i, message] of options.messages.entries()) {
    if (message.role === 'tool') {
      messages.push(message)
      if (!message.isError && reads.has(message.id)) batch.push(...reads.get(message.id))
      // Keep parallel tool results together. This message lives only in the adapter request.
      if (batch.length && options.messages[i + 1]?.role !== 'tool') {
        messages.push(createUserMessage({ source: { kind: 'dsh-gpt-adapter' }, content: batch.map(marker) }))
        batch = []
      }
      continue
    }
    const parts = files.get(message.id)
    if (!parts || message.role !== 'user') {
      messages.push(message)
      continue
    }
    const content = message.content.map((block, index) => {
      const ref = parts.get(index)
      return ref && block.type === 'text' ? marker(ref) : block
    })
    messages.push({ ...message, content })
  }
  return { messages, pending }
}

async function inject(body, pending, transport, services) {
  const occurrences = []
  for (const message of body.input) {
    if (message.role !== 'user' || !Array.isArray(message.content)) continue
    for (const [index, part] of message.content.entries()) {
      const ref = part.type === 'input_text' && pending.get(part.text)
      if (ref) occurrences.push({ content: message.content, index, ref })
    }
  }
  if (occurrences.length !== pending.size) throw new Error('媒体投影不匹配')
  let budget = 60 * 1024 ** 2
  let video = false
  for (const { content, index, ref } of occurrences.reverse()) {
    transport.check()
    const read = async () => {
      const bytes = await readAttachment(services.store, ref, transport.signal)
      // A credential can rotate while reading a large attachment, without a new adapter snapshot.
      await transport.authorize()
      return bytes
    }
    if (mediaKind(ref.name) === 'audio') {
      services.stage = '音频读取或转码失败，请检查格式、长度与 FFmpeg'
      const audio = budget > 0 && await services.encode(await read(), services.config, transport.signal)
      if (!audio || audio.decodedBytes > budget) {
        content[index] = { type: 'input_text', text: '这段音频超过本次总预算，未发送。请勿声称听过。' }
        budget = 0
      } else {
        budget -= audio.decodedBytes
        content[index] = audio.item
      }
    } else {
      services.stage = '视频读取或上传失败，请检查 MP4 和当前线路的 Files API（user_data）'
      const file_id = await services.cache.resolve({ ...ref, sha256: ref.attachmentId.slice(7), read }, transport)
      content[index] = { type: 'input_video_reference', execution: 'server', file_id }
      video = true
    }
  }
  if (video) {
    body.tools = (body.tools ?? []).filter(t => t.execution === 'server' && t.type !== 'video_read')
    body.tools.push({ type: 'video_read', execution: 'server' })
    delete body.tool_choice
  }
}

// Work on one prepared snapshot only. pi-ai resolves OAuth lazily; the SDK fetch boundary
// sees the final destination, auth and JSON *after* any existing onPayload callback.
export async function* mediaStream(original, options, job, services) {
  const { route, scope, check } = job
  const { snapshot } = route
  const { messages, pending } = mark(options, job)
  const state = { encode: encodeAudio, ...services, stage: '媒体授权或请求格式已变，请重新附加' }
  const models = Object.create(snapshot.models)
  models.streamSimple = (model, context, opts) => {
    const send = opts.fetch ?? globalThis.fetch
    const guarded = async (url, init) => {
      check()
      const headers = new Headers(init.headers)
      const body = JSON.parse(init.body)
      if (String(url) !== `${route.baseUrl}/responses` || init.method !== 'POST' || body.model !== route.model
        || model.provider !== route.provider || model.id !== route.model || model.api !== 'openai-responses'
        || opts.sessionId !== route.sessionId || wireScope(route, headers) !== scope) throw new Error('媒体线路已变')
      const signal = AbortSignal.any([opts.signal, init.signal, services.stop].filter(Boolean))
      const verify = () => { signal.throwIfAborted(); check() }
      const authorize = async () => {
        const stage = state.stage
        state.stage = '媒体线路或账号已变，请重新附加'
        if (await account(route, signal) !== scope) throw new Error('账号不匹配')
        verify()
        state.stage = stage
      }
      const transport = { provider: route.provider, scope, headers, baseUrl: route.baseUrl, fetch: send, signal, check: verify, authorize }
      await inject(body, pending, transport, state)
      await authorize()
      state.stage = '原生媒体请求失败，请检查线路是否支持 Responses 音视频，或关闭对应开关后继续对话'
      headers.delete('content-length')
      return send(url, { ...init, headers, signal, redirect: 'error', body: JSON.stringify(body) })
    }
    return snapshot.models.streamSimple(model, context, { ...opts, fetch: guarded })
  }
  try {
    for await (const chunk of original.call(route.adapter, { ...options, messages }, { ...snapshot, models })) {
      if (chunk.type === 'finish' && chunk.reason.kind === 'error') throw new Error()
      yield chunk
    }
  } catch {
    options.signal.throwIfAborted()
    throw new Error(`GPT 模型适配器：${state.stage}。`)
  }
}
