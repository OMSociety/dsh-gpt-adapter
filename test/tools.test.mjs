import assert from 'node:assert/strict'
import test from 'node:test'
import { registerTools } from '../tools.js'
import { account, limit, routeFor } from '../transport.js'

const audio = 'voice sample.wav'
const video = 'D:\\clips\\demo.mp4'

async function fixture() {
  let registry
  const calls = [], messages = [], states = new WeakMap()
  const settings = { provider: 'A', audio: true, video: true, revision: '1' }
  const config = { routes: { get: () => [settings] } }
  const session = { id: 'one' }
  const selected = { provider: 'A', model: 'gpt-6.3-astra' }
  const agent = { session, model: { current: () => selected } }
  const auth = { key: 'test-account' }
  const snapshot = {
    profiles: new Map([['A', {}]]),
    models: { applyAuth: (requestModel, requestOptions) => ({ requestModel, requestOptions }) },
  }
  class Adapter {
    config = { resolveApiKey: () => auth.key }
    current() { return snapshot }
    modelOf(_, provider, id) { return { provider, id, api: 'openai-responses', baseUrl: 'https://example.invalid/v1' } }
  }
  const ctx = {
    llm: { adapters: new Map([['A', { adapter: new Adapter() }]]) },
    tools: { include(source) { registry = source } },
    workingDirectory: { ensure(...args) { calls.push(['ensure', ...args]); return 'D:\\media' } },
    fs: {
      resolve(path, opts) { calls.push(['resolve', path, opts]); return { displayPath: path } },
      stat(...args) { calls.push(['stat', ...args]); return { type: 'file', size: 12 } },
      readBytes(...args) { calls.push(['read', ...args]); return Buffer.from('0000ftypisom') },
    },
    attachments: { saveFile({ data, name }) {
      calls.push(['save', name]); return { attachmentId: 'sha256:fixture', name, bytes: data.byteLength }
    } },
  }
  const cache = {
    list(scope) { calls.push(['list', scope]); return ['demo.mp4'] },
    clear(scope, targets) { calls.push(['clear', scope, targets]); return { cleared: 1, failed: 2 } },
  }
  const routeOf = target => routeFor(ctx, config, Adapter, target)
  const route = routeOf(agent)
  const controller = new AbortController()
  const { signal } = controller
  const scope = await account(route, signal)
  const state = { files: new Map() }
  state.step = { route, scope, agent, state, signal }
  states.set(agent, state)
  registerTools(ctx, {
    routeOf, cache, stateFor: target => states.get(target) ?? {},
    verify(step) {
      if (step !== state.step || step.route.key !== routeOf(step.agent)?.key || step.signal.aborted) throw new Error('授权已失效')
    },
    createUserMessage: input => ({ ...input, role: 'user', id: `message-${messages.length}` }),
  })
  const exec = { agent, signal, deferContext: message => messages.push(message) }
  const run = (name, args, overrides) => registry.get(name).execute(args, { ...exec, ...overrides })
  return { registry, agent, session, selected, settings, auth, run, state, calls, messages, ctx, scope, controller }
}

test('dynamic native and SDK catalog uses the viewing agent and stable definition identities before pre-step', async () => {
  const { registry, agent, selected, settings, state } = await fixture()
  delete state.step
  const names = () => registry.getAll(agent).map(tool => tool.name).sort()
  assert.equal(registry.getAll().length, 5)
  for (const tool of registry.getAll(agent)) assert.equal(registry.get(tool.name, agent), tool)
  for (const name of ['read_audio', 'read_video']) {
    const { parameters, description } = registry.get(name, agent)
    assert.deepEqual(parameters.required, ['file_path'])
    assert.deepEqual(Object.keys(parameters.properties), ['file_path'])
    assert.match(description, /^Read .*next model step/)
    assert.doesNotMatch(JSON.stringify({ parameters, description }), /user-specified|explicitly supplied/i)
  }
  settings.video = false
  assert.deepEqual(names(), ['clear_audio', 'read_audio'])
  assert.equal(registry.get('read_video', agent), undefined)
  Object.assign(settings, { audio: false, video: true })
  assert.deepEqual(names(), ['clear_video', 'manage_video_cache', 'read_video'])
  settings.video = false
  assert.deepEqual(names(), [])
  settings.audio = true
  selected.provider = 'B'
  assert.deepEqual(names(), [])
  Object.assign(selected, { provider: 'A', model: 'gpt-unknown' })
  assert.deepEqual(names(), [])
})

test('captured handles are not grants: scope, session, switches, credentials, cancellation and remote bindings', async () => {
  for (const change of [
    f => { f.settings.audio = false }, f => { f.settings.revision = '2' }, f => { f.selected.provider = 'B' },
    f => { f.session.id = 'two' }, f => { f.auth.key = 'other' }, f => { f.controller.abort() },
    f => { delete f.state.step }, f => { f.state.step.scope = 'forged' },
    () => ({ agent: undefined }), f => ({ agent: { ...f.agent } }), () => ({ host: { id: 'remote' } }),
  ]) {
    const f = await fixture()
    await assert.rejects(f.run('read_audio', { file_path: audio }, change(f)))
    assert.deepEqual(f.calls, [])
    assert.deepEqual(f.messages, [])
  }
})

test('agent-selected files resolve with session cwd and bounded host reads in native and PTC calls', async () => {
  const f = await fixture()
  for (const [kind, name, path, parent] of [['audio', 'read_audio', './tracks/' + audio], ['video', 'read_video', video, { name: 'run_code' }]]) {
    f.calls.length = 0
    const value = await f.run(name, { file_path: path }, { parent })
    assert.doesNotMatch(value, /sha256|ftyp/)
    const signal = f.controller.signal
    const target = { displayPath: path }
    assert.deepEqual(f.calls, [['ensure', f.agent, signal], ['resolve', path, { cwd: 'D:\\media', signal }],
      ['stat', target, signal], ['read', target, signal, limit(kind)], ['save', parent ? 'demo.mp4' : audio]])
    const { id, source, content } = f.messages.at(-1)
    assert.notEqual(source.kind, 'user')
    assert.equal(content[0].type, 'file')
    assert.deepEqual(f.state.files.get(`${id}:0`), { kind, ref: content[0].attachment, id, index: 0, pending: true })
  }
  assert.equal(f.messages.length, 2)
})

test('only local files of the right kind readable under host policy; no fallback', async () => {
  const f = await fixture()
  for (const path of [undefined, '', video, 'https://example.invalid/a.wav', '\\\\server\\share\\a.wav', 'clip:stream.wav']) {
    await assert.rejects(f.run('read_audio', { file_path: path }), /路径/)
  }
  assert.deepEqual(f.calls, [])
  f.ctx.fs.readBytes = () => { throw new Error('host denied') }
  await assert.rejects(f.run('read_audio', { file_path: audio }), /host denied/)
  await assert.rejects(f.run('read_video', { file_path: video }), /host denied/)
  f.ctx.fs.stat = () => ({ type: 'file', size: limit('audio') + 1 })
  await assert.rejects(f.run('read_audio', { file_path: audio }), /100 MiB/)
  f.ctx.fs.stat = () => ({ type: 'directory' })
  await assert.rejects(f.run('read_video', { file_path: video }), /普通文件/)
  f.ctx.fs.stat = () => ({ type: 'file' })
  f.ctx.fs.readBytes = () => new Uint8Array(12)
  await assert.rejects(f.run('read_video', { file_path: video }), /MP4/)
  assert.equal(f.state.files.size, 0)
  assert.deepEqual(f.messages, [])
})

test('route or account changes during I/O prevent context delivery, including PTC', async () => {
  for (const invalidate of [f => { f.auth.key = 'replaced' }, f => { f.settings.revision = '2' }, f => f.controller.abort()]) {
    const f = await fixture()
    const save = f.ctx.attachments.saveFile
    f.ctx.attachments.saveFile = input => { invalidate(f); return save(input) }
    await assert.rejects(f.run('read_video', { file_path: video }, { parent: { name: 'run_code' } }))
    assert.deepEqual(f.messages, [])
    assert.equal(f.state.files.size, 0)
  }
})

test('context clear only affects matching media, including pending files; reload uses a new identity', async () => {
  const { state, run, calls } = await fixture()
  await run('read_audio', { file_path: audio })
  await run('read_video', { file_path: video })
  for (const args of [{}, { names: [] }, { all: true, names: [audio] }, { all: 'true' }]) {
    await assert.rejects(run('clear_audio', args))
  }
  assert.equal(state.files.size, 2)
  await run('clear_audio', { names: ['dir/' + audio.toUpperCase()] })
  assert.deepEqual([...state.files.keys()], ['message-1:0'])
  await run('read_audio', { file_path: audio })
  await run('clear_video', { all: true })
  assert.deepEqual([...state.files.keys()], ['message-2:0'])
  assert.ok(!calls.some(([op]) => op === 'clear'))
})

test('cache status and explicit deletion stay within the authenticated scope and report failures', async () => {
  const { run, calls, scope, auth, settings } = await fixture()
  const manage = args => run('manage_video_cache', args)
  assert.equal(await manage({ action: 'status' }), '["demo.mp4"]')
  await assert.rejects(manage({ action: 'clear' }))
  await assert.rejects(manage({ action: 'unknown', all: true }))
  assert.match(await manage({ action: 'clear', names: [video] }), /失败 2/)
  await manage({ action: 'clear', all: true })
  auth.key = 'new-account'
  await assert.rejects(manage({ action: 'clear', all: true }))
  settings.video = false
  await assert.rejects(manage({ action: 'status' }))
  assert.deepEqual(calls, [['list', scope], ['clear', scope, { names: ['demo.mp4'] }], ['clear', scope, { all: true }]])
})
