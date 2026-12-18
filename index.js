import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { MODEL, account, mediaKind, mediaStream, routeFor } from './transport.js'
import { createVideoCache } from './video.js'
import { registerTools } from './tools.js'

export const name = 'dsh-gpt-adapter'
export const inject = ['llm', 'tools', 'attachments', 'workingDirectory', 'fs']
// The upstream plugin calls dispose() on this slot before it wraps current().
// Reserve it for this installation only, regardless of which bundle loads first.
const upstream = Symbol.for('@local/dsh-audio-input/adapter-patch')
const root = process.env.DSH_INSTALL_DIR ? path.dirname(process.env.DSH_INSTALL_DIR)
  : process.resourcesPath && path.join(process.resourcesPath, 'app.asar', 'dsh', 'node_modules', '@deepseek-ai')
const load = (pkg, file = 'index.js') => import(pathToFileURL(path.join(root, pkg, 'lib', file)).href)

async function schema() {
  const { default: z } = await load('schemastery', 'index.mjs')
  return z.object({
    routes: z.array(z.object({
      provider: z.string().required(), model: z.string().default(MODEL), revision: z.string().required(),
      audio: z.boolean().default(false), video: z.boolean().default(false),
    })).default([]).volatile(),
    precision: z.union(['compact', 'balanced', 'high']).default('balanced').volatile(),
  })
}
export const Config = await schema().catch(() => undefined)

export async function apply(ctx, config) {
  const warn = () => ctx.logger.warn('GPT 模型适配器已停用：请检查 DSH、pi-ai 版本及是否同时启用了上游插件。')
  if (!Config) return warn()
  const sdk = await Promise.all([load('dsh-llm-pi-ai'), load('dsh-llm')]).catch(() => null)
  if (!sdk) return warn()
  const [{ PiAiAdapter }, { isAgentLoopRequest, createUserMessage }] = sdk
  const proto = PiAiAdapter?.prototype
  if (!ctx.llm.adapters?.get || !proto || proto[upstream] !== undefined
    || ![proto.streamWithSnapshot, proto.current, proto.modelOf, isAgentLoopRequest, createUserMessage,
      ctx.tools.include, ctx.attachments.readFileStream].every(fn => typeof fn === 'function')) return warn()
  ctx.inject(['settings'], child => { child.effect(() => child.settings.configure({ auto: false }, ctx.fiber)) })
  return install(ctx, config, { PiAiAdapter, isAgentLoopRequest, createUserMessage })
}

const same = (route, current) => route && current && route.key === current.key && route.snapshot === current.snapshot
const selected = (route, call) => route && route.provider === call?.provider && route.model === call.model
const user = message => message.source?.kind === 'user' && !!message.source.rpcId && !message.source.principal
const fileKey = ref => JSON.stringify([ref.attachmentId, ref.name, ref.bytes])

// A restore, steer or interrupted turn can reinsert an old message. Never grant it a new route.
async function firstInsertion(session, message, seq) {
  if (seq < session.firstLiveSeq || !session.isOwnSeq(seq)) return false
  const history = await session.readEvents(0, seq + 1)
  for (const event of history) {
    const inputs = event.type === 'agent/inbox/spliced' ? event.data.inserted : event.type === 'user/message' ? [event.data] : []
    for (const input of inputs) {
      if (input.id === message.id || input.source?.rpcId === message.source.rpcId) {
        return event.seq === seq && input.id === message.id && event.type === 'agent/inbox/spliced'
      }
    }
  }
  return false
}

export function install(ctx, config, { PiAiAdapter, isAgentLoopRequest, createUserMessage, encode }) {
  const proto = PiAiAdapter.prototype
  if (proto[upstream] !== undefined) throw new Error('已有音视频插件正在运行')
  const owner = { dispose() { throw new Error('请先停用 GPT 模型适配器，再加载其他音视频插件。') } }
  const original = proto.streamWithSnapshot
  const stop = new AbortController()
  const cache = createVideoCache()
  const states = new WeakMap()
  const steps = new WeakMap()
  const requests = new WeakMap()
  const routeOf = agent => !stop.signal.aborted && proto[upstream] === owner && routeFor(ctx, config, PiAiAdapter, agent)
  const report = ({ failed }) => {
    if (failed) ctx.logger.warn(`GPT 模型适配器：${failed} 个远端文件删除失败，${stop.signal.aborted ? '' : '停用插件时将重试，'}请在原提供商核对。`)
  }
  let rows = config.routes.get()
  ctx.on('loader/volatile-update', () => {
    const next = config.routes.get()
    for (const row of rows) {
      if (row.video && !next.some(r => r.provider === row.provider && r.model === row.model && r.video && r.revision === row.revision)) {
        void cache.clearProvider(row.provider).then(report)
      }
    }
    rows = next
  })
  function stateFor(agent) {
    if (!states.has(agent)) states.set(agent, { queue: new Map(), files: new Map() })
    return states.get(agent)
  }
  ctx.on('agent/inbox/inserted', ({ agent, message }) => {
    if (!user(message)) return
    if (!message.content.some(b => b.type === 'file' && mediaKind(b.attachment.name))) return
    const route = routeOf(agent)
    if (!route) return
    const { queue } = stateFor(agent)
    if (queue.has(message.id)) return
    const fresh = firstInsertion(agent.session, message, agent.session.seq - 1)
    const scope = Promise.all([fresh, account(route, stop.signal)]).then(([ok, id]) => ok && id).catch(() => false)
    queue.set(message.id, { route, scope, message })
  })
  ctx.on('agent/inbox/discarded', ({ agent, message }) => states.get(agent)?.queue.delete(message.id))
  ctx.on('agent/pre-step', async ({ agent, signal, messages, modelSelection }, next) => {
    steps.delete(signal)
    const state = stateFor(agent)
    const route = routeOf(agent)
    state.step = undefined
    const decision = await next()
    const grants = new Map()
    for (const message of messages) {
      grants.set(message.id, state.queue.get(message.id))
      state.queue.delete(message.id)
    }
    if (decision.kind !== 'enter' || !selected(route, modelSelection) || !same(route, routeOf(agent))) {
      state.files.clear()
      return decision
    }
    const scope = await account(route, signal).catch(() => undefined)
    if (!scope || scope !== state.scope || !same(route, state.route)) state.files.clear()
    if (!scope) return decision
    const step = { agent, route, scope, signal, state }
    Object.assign(state, { step, scope, route })
    steps.set(signal, step)
    for (const [key, file] of state.files) {
      if (file.pending) file.pending = false
      else if (file.kind === 'video') state.files.delete(key)
    }
    for (const claimed of messages) {
      const grant = grants.get(claimed.id)
      if (!grant || !same(grant.route, route) || await grant.scope !== scope
        || !user(claimed) || !decision.messages.some(m => m.id === claimed.id && user(m))) continue
      for (const [index, block] of grant.message.content.entries()) {
        if (block.type !== 'file') continue
        const ref = block.attachment
        const kind = mediaKind(ref.name)
        if (kind && route[kind]) state.files.set(`${claimed.id}:${index}`, { kind, ref, id: claimed.id, index })
      }
    }
    return decision
  })
  function verify(step) {
    if (!step || step.signal.aborted || step.state.step !== step || !same(step.route, routeOf(step.agent))) {
      throw new Error('授权已失效，请重新附加文件。')
    }
  }
  ctx.on('llm/stream', (options, next) => {
    const step = steps.get(options.signal)
    if (!step || !isAgentLoopRequest(options) || options.sessionId !== step.route.sessionId || !selected(step.route, options)) return next()
    const files = new Map()
    for (const message of options.messages) {
      if (message.role !== 'user' || !message.id) continue
      for (const [index, block] of message.content.entries()) {
        if (block.type !== 'file') continue
        const file = step.state.files.get(`${message.id}:${index}`)
        if (!file || fileKey(block.attachment) !== fileKey(file.ref)) continue
        if (!files.has(message.id)) files.set(message.id, new Map())
        files.get(message.id).set(index, file.ref)
      }
    }
    // Only committed, successful root results can carry reads. Bind once to the
    // durable message ID so replaying a call ID cannot revive a removed result.
    const results = new Map()
    for (const message of options.messages) {
      if (message.role !== 'tool') continue
      const id = message.toolCallId
      results.set(id, results.has(id) || message.isError ? undefined : message.id)
    }
    const reads = new Map()
    for (const [key, file] of step.state.files) {
      if (!file.callId || file.pending) continue
      const id = results.get(file.callId)
      if (!id || (file.id && file.id !== id)) {
        step.state.files.delete(key)
        continue
      }
      file.id = id
      if (!reads.has(id)) reads.set(id, [])
      reads.get(id).push(file.ref)
    }
    if (!files.size && !reads.size) return next()
    const job = { ...step, files, reads, createUserMessage, check: () => verify(step) }
    return (async function* () {
      requests.set(options.signal, job)
      try { yield* next() } finally { requests.delete(options.signal) }
    })()
  })
  const wrapped = async function* (options, snapshot) {
    const job = requests.get(options.signal)
    if (!job || this !== job.route.adapter || snapshot !== job.route.snapshot || !selected(job.route, options)
      || options.sessionId !== job.route.sessionId || !same(job.route, routeOf(job.agent))) {
      return yield* original.call(this, options, snapshot)
    }
    requests.delete(options.signal)
    if (await account(job.route, options.signal).catch(() => null) !== job.scope) return yield* original.call(this, options, snapshot)
    try {
      job.check()
      yield* mediaStream(original, options, job, { store: ctx.attachments, cache, config, stop: stop.signal, ...(encode && { encode }) })
    } catch (error) {
      job.state.files.clear()
      throw error
    }
  }
  registerTools(ctx, { routeOf, stateFor, verify, cache })
  proto[upstream] = owner
  proto.streamWithSnapshot = wrapped
  return async () => {
    stop.abort()
    if (proto.streamWithSnapshot === wrapped) proto.streamWithSnapshot = original
    if (proto[upstream] === owner) delete proto[upstream]
    report(await cache.dispose())
  }
}
