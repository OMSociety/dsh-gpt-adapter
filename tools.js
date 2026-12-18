import { win32 } from 'node:path'
import { account, limit, mediaKind } from './transport.js'

const selection = {
  names: { type: 'array', items: { type: 'string' }, description: 'One to 64 filenames, matched case-insensitively.' },
  all: { type: 'boolean', description: 'Set true instead of names to clear every entry in this scope.' },
}
const output = { schema: { type: 'string' }, render: (_, text) => [{ type: 'text', text }] }

function targets({ names, all = false }) {
  if (all === true && names === undefined) return { all: true }
  if (all !== false || !Array.isArray(names) || !names.length || names.length > 64
    || names.some(name => typeof name !== 'string' || !win32.basename(name).trim())) {
    throw new Error('清理时请指定 1–64 个文件名，或单独指定 all: true。')
  }
  return { names: names.map(name => win32.basename(name).toLowerCase()) }
}

function checkPath(path, kind, state) {
  if (typeof path !== 'string' || !state.paths.has(path) || mediaKind(path) !== kind
    || /^[\\/]{2}/.test(path) || /[:\x00-\x1f]/.test(path.replace(/^[a-z]:[\\/]/i, ''))) {
    throw new Error('请让用户重新附加文件或用 @"路径" 指定对应格式的本地文件，按原文传入路径。')
  }
}

export function registerTools(ctx, { routeOf, stateFor, verify, cache, createUserMessage }) {
  const definitions = new Map()
  function define(kind, name, description, properties, required, run) {
    const tool = {
      name, description, output,
      parameters: { type: 'object', properties, required, additionalProperties: false },
      async execute(args, exec) {
        const { agent, signal } = exec
        if (!agent || exec.host || !routeOf(agent)?.[kind]) throw new Error('当前会话或线路未启用此工具。')
        const state = stateFor(agent)
        const { step } = state
        if (!step?.scope || step.agent !== agent || step.state !== state || !step.route[kind]) throw new Error('没有当前步骤的媒体授权。')
        const check = () => {
          signal.throwIfAborted()
          verify(step)
        }
        async function authorize() {
          check()
          const scope = await account(step.route, signal).catch(() => null)
          check()
          if (scope !== step.scope) throw new Error('当前账号无法确认或已更换，请重新指定文件。')
        }
        await authorize()
        check()
        return run(args, { exec, signal, state, scope: step.scope, check, authorize })
      },
    }
    definitions.set(name, { tool, kind })
  }

  function load(kind, name, format) {
    define(kind, name, `Queue a user-specified local ${format} for native input to this provider next step. Do not claim to have perceived it yet.`,
      { path: { type: 'string', description: 'Exact local path explicitly supplied by the user, without @ or quotes.' } }, ['path'],
      async ({ path }, { exec, signal, state, check, authorize }) => {
        checkPath(path, kind, state)
        const cwd = await ctx.workingDirectory.ensure(exec.agent, signal)
        check()
        if (!/^[a-z]:[\\/]/i.test(path) && cwd !== state.paths.get(path)) {
          throw new Error('工作目录已变，请重新指定文件路径。')
        }
        const target = await ctx.fs.resolve(path, { cwd, signal })
        const info = await ctx.fs.stat(target, signal)
        const cap = limit(kind)
        if (info?.type !== 'file' || info.size === 0 || info.size > cap) {
          throw new Error(`请指定非空普通文件，最大 ${cap / 1024 ** 2} MiB。`)
        }
        check()
        const data = await ctx.fs.readBytes(target, signal, cap)
        check()
        if (!data.byteLength || data.byteLength > cap || (kind === 'video' && (data.byteLength < 12
          || Buffer.from(data.buffer, data.byteOffset + 4, 4).toString('latin1') !== 'ftyp'))) {
          throw new Error('媒体文件大小或 MP4 容器标记不符。')
        }
        const ref = await ctx.attachments.saveFile({ data, name: win32.basename(path) })
        if (mediaKind(ref.name) !== kind || ref.bytes !== data.byteLength) throw new Error('附件保存后格式或长度不匹配。')
        await authorize()
        check()
        checkPath(path, kind, state)
        const message = createUserMessage({ source: { kind: 'dsh-gpt-adapter' }, content: [{ type: 'file', attachment: ref }] })
        // Native and PTC both forward deferred messages. Keep the SDK return value free of media and references.
        exec.deferContext(message)
        state.files.set(`${message.id}:0`, { kind, ref, id: message.id, index: 0, pending: true })
        return '已提交到下一步，尚未确认模型收到媒体。'
      })
  }

  load('audio', 'listen_audio', 'WAV/MP3/M4A/OGG/WebM audio (up to 100 MiB)')
  load('video', 'watch_video', 'MP4 video (up to 256 MiB; uploads the original to the provider)')
  for (const kind of ['audio', 'video']) {
    define(kind, `clear_${kind}`, `Stop sending selected ${kind} context. Does not delete originals, history, or hosted uploads.`,
      selection, [], (args, { state }) => {
        const { all, names } = targets(args)
        let count = 0
        for (const [key, file] of state.files) {
          if (file.kind !== kind || !(all || names.includes(file.ref.name.toLowerCase()))) continue
          state.files.delete(key)
          count++
        }
        return `已清除 ${count} 条媒体上下文；原件、历史和远端文件未删除。`
      })
  }
  define('video', 'manage_video_cache', 'List cached MP4 names or delete hosted copies for this session and provider account only. Clear requires names or all:true; it does not clear context.',
    { action: { type: 'string', enum: ['status', 'clear'] }, ...selection }, ['action'],
    async (args, { scope, check }) => {
      if (args.action === 'status') return JSON.stringify(cache.list(scope))
      if (args.action !== 'clear') throw new Error('请选择 status 或 clear。')
      const { cleared, failed } = await cache.clear(scope, targets(args))
      check()
      return `已清理 ${cleared} 项远端视频缓存，失败 ${failed} 项。${failed ? '请重试或到原提供商删除。' : ''}`
    })

  // ToolStep captures definitions before pre-step. Both native and PTC compare identities at dispatch.
  // The unscoped catalog is for conflict checks and ordering, never an execution grant.
  ctx.tools.include({
    get(name, agent) {
      const entry = definitions.get(name)
      if (entry && (agent === undefined || routeOf(agent)?.[entry.kind])) return entry.tool
    },
    getAll(agent) {
      const route = agent === undefined ? undefined : routeOf(agent)
      return [...definitions.values()].filter(({ kind }) => agent === undefined || route?.[kind]).map(({ tool }) => tool)
    },
  })
}
