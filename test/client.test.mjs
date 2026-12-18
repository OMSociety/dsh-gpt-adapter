import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import test from 'node:test'
import vm from 'node:vm'

const read = path => readFile(new URL(`../${path}`, import.meta.url), 'utf8')
const source = await read('client.js')
const id = 'dsh-gpt-adapter'
const providers = [{ id: 'A', name: 'Relay' }, { id: 'B', name: 'Relay' }]

// Invoke the registered slot without a DOM. The fake Host commits JSON only on
// a matching namespace revision and survives replacing the page instance.
async function mount(host, { writable = true, denied, language = 'zh', list = () => ({ ok: true, value: providers }) } = {}) {
  const listeners = new Map()
  const on = (name, fn) => { listeners.set(name, fn); return () => listeners.delete(name) }
  const state = []
  let cursor, cleanup, component, slot, strings, plugin
  const react = {
    createElement: (type, props, ...children) => ({ type, ...props, children: children.flat() }),
    Fragment: Symbol('fragment'),
    useId: () => 'group',
    useSyncExternalStore: (_, get) => get(),
    useEffect: fn => { cleanup ??= fn() },
    useState(initial) {
      const i = cursor++
      if (i === state.length) state.push(initial)
      return [state[i], value => { state[i] = value }]
    },
  }
  const form = {
    getSnapshot: () => ({ status: 'ready', writable, ...host }),
    async mutate(ops, revision) {
      if (!writable || revision !== host.revision) return false
      const [{ op, path, value }] = structuredClone(ops)
      if (op !== 'set' || path.length !== 1 || !['precision', 'routes'].includes(path[0])) throw Error('Invalid write')
      host.value = { ...host.value, [path[0]]: value }
      host.revision++
      return true
    },
  }
  vm.runInNewContext(source, { crypto, window: { __ModuleLoader__: { load(bundle) {
    assert.equal(bundle.id, id)
    plugin = bundle.factory(name => { assert.equal(name, 'react'); return react })
  } } } })
  plugin.apply({
    configForms: { get(key) { assert.equal(key, id); return form } },
    locale: {
      register(key, copy) { assert.equal(key, id); strings = copy },
      bind: () => key => strings[language][key], getSnapshot: () => ({ revision: 0 }),
    },
    slots: {
      inject(key, fn) { assert.equal(key, 'settings.section'); fn() },
      register(config, page) { slot = config; component = page },
    },
    on, effect: fn => fn(), remote: { $on: on, llm: { listProviders: list } },
  })
  assert.equal(slot.id, id)
  assert.equal(slot.name, 'settings.section')
  const render = () => {
    cursor = 0
    const tree = component({ useRemoteAccess: action => action !== denied })
    function flatten(node) { return node?.children ? [node, ...node.children.flatMap(flatten)] : [node] }
    const nodes = flatten(tree)
    return {
      text: nodes.filter(item => typeof item === 'string').join(' '),
      switches: nodes.filter(item => item?.role === 'switch'),
      radios: nodes.filter(item => item?.type === 'radio'),
      error: nodes.some(item => item?.role === 'alert'),
    }
  }
  render()
  await new Promise(resolve => setImmediate(resolve))
  return { render, slot, listeners, close: () => cleanup?.() }
}

const fresh = () => ({ revision: 7, value: {} })
const flags = ui => ui.render().switches.map(item => item['aria-checked'])

test('bundle, patch, locale and settings share one private identity', async () => {
  const pkg = JSON.parse(await read('package.json'))
  assert.equal(pkg.name, id)
  assert.equal(pkg.private, true)
  assert.equal(pkg.engines.dsh, '*')
  assert.ok(pkg.dsh.client.inject.includes('@deepseek-ai/dsh-api-remotes'))
  assert.match(await read('cordis.patch.yml'), /id: dsh-gpt-adapter\s+name: dsh-gpt-adapter\s*$/)
  for (const language of ['zh', 'en']) {
    const ui = await mount(fresh(), { language })
    assert.equal(ui.slot.label(), JSON.parse(await read(`locale/${language}.json`)).meta.title)
    assert.match(ui.render().text, /MP4/)
    ui.close()
    assert.equal(ui.listeners.size, 0)
  }
})

test('identically named providers use distinct IDs; reopening preserves independent switches and precision', async () => {
  const host = fresh()
  const ui = await mount(host)
  assert.deepEqual(flags(ui), [false, false, false, false])
  assert.equal(ui.render().radios.find(r => r.checked).value, 'balanced')
  const toggle = i => ui.render().switches[i].onClick()
  await toggle(0)
  assert.deepEqual(flags(ui), [true, false, false, false])
  const [first] = host.value.routes
  assert.equal(first.provider, 'A')
  assert.match(first.revision, /^[a-f0-9-]{36}$/)
  await toggle(3)
  assert.deepEqual(flags(ui), [true, false, false, true])
  assert.deepEqual(host.value.routes.find(row => row.provider === 'A'), first)
  await toggle(0)
  assert.deepEqual(flags(ui), [false, false, false, true])
  await toggle(0)
  assert.notEqual(host.value.routes.find(row => row.provider === 'A').revision, first.revision)
  await toggle(1)
  const before = structuredClone(host.value.routes)
  await ui.render().radios.find(r => r.value === 'high').onChange()
  assert.deepEqual(host.value.routes, before)
  ui.close()
  const next = await mount(JSON.parse(JSON.stringify(host)))
  assert.deepEqual(flags(next), [true, true, false, true])
  assert.equal(next.render().radios.find(r => r.checked).value, 'high')
})

test('a stale edit cannot resurrect a previously disabled route', async () => {
  const host = fresh()
  const ui = await mount(host)
  await ui.render().switches[0].onClick()
  const outdated = ui.render().switches[3]
  await ui.render().switches[0].onClick()
  await outdated.onClick()
  assert.equal(ui.render().error, true)
  assert.deepEqual(flags(ui), [false, false, false, false])
})

test('ambiguous or unversioned grants never carry an unselected input into an edit', async () => {
  const row = { provider: 'A', audio: true, video: true, revision: crypto.randomUUID() }
  for (const routes of [[row, row], [{ ...row, revision: ' ' }]]) {
    const host = { revision: 3, value: { routes } }
    const ui = await mount(host)
    assert.deepEqual(flags(ui), [false, false, false, false])
    await ui.render().switches[0].onClick()
    assert.deepEqual(flags(ui), [true, false, false, false])
    assert.equal(host.value.routes.length, 1)
  }
})

test('read-only access, directory errors and ambiguous IDs fail closed', async () => {
  for (const opts of [{ writable: false }, { denied: 'settings/mutate' }]) {
    const host = fresh()
    const ui = await mount(host, opts)
    const { switches, radios } = ui.render()
    assert.ok([...switches, ...radios].every(item => item.disabled))
    await switches[0].onClick()
    await radios[0].onChange()
    assert.deepEqual(host, fresh())
  }
  for (const opts of [
    { denied: 'llm/listProviders' },
    { list: () => ({ ok: false, error: { message: 'raw transport failure' } }) },
    { list: () => ({ ok: true, value: [providers[0], providers[0]] }) },
  ]) {
    const ui = await mount(fresh(), opts)
    assert.equal(ui.render().error, true)
    assert.equal(ui.render().switches.length, 0)
    assert.doesNotMatch(ui.render().text, /raw transport failure/)
  }
})

test('a late provider result cannot replace new IDs after a connection reset', async () => {
  let result = providers
  const ui = await mount(fresh(), { list: async () => ({ ok: true, value: await result }) })
  let resolve
  result = new Promise(done => { resolve = done })
  const stale = ui.listeners.get('llm/adapters-updated')()
  result = [{ id: 'C', name: 'Relay' }, { id: ' ', name: 'Unknown' }]
  await ui.listeners.get('connection/reset')()
  resolve(providers)
  await stale
  assert.deepEqual(flags(ui), [false, false])
  assert.match(ui.render().switches[0]['aria-label'], /C/)
})
