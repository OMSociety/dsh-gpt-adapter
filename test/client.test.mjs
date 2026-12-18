import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import test from 'node:test'
import vm from 'node:vm'
import { MODEL } from '../transport.js'

const read = path => readFile(new URL(`../${path}`, import.meta.url), 'utf8')
const source = await read('client.js')
const id = 'dsh-gpt-adapter'
const slot = 'settings.models.provider-card'
const ns = 'llm-pi-ai'
const profile = { models: [{ id: MODEL }, { id: 'other' }], api: 'openai-responses', baseURL: 'https://mock.invalid/v1' }
const fresh = () => ({ revision: 7, value: { precision: 'high' } })

// Exercise the same card twice with different directory rows and one shared, revision-fenced form.
function mount(host, { key = 'A', root = false, saved = profile, configured = true, language = 'zh', denied = false } = {}) {
  let component, strings, plugin, feedback = null
  const provider = { provider: key, displayName: 'Relay', settingsNs: root ? 'dedicated' : ns, settingsPath: root ? [] : ['providers', key] }
  let directory = { status: 'ready', value: root ? saved : { providers: { [key]: saved } } }
  const react = {
    createElement: (type, props, ...children) => ({ type, ...props, children }),
    useSyncExternalStore: (_, get) => get(),
    useState: () => [feedback, value => { feedback = value }],
  }
  const form = {
    getSnapshot: () => ({ status: 'ready', writable: true, ...host }),
    async mutate(ops, revision) {
      if (revision !== host.revision) return false
      assert.equal(ops.length, 1)
      const [{ op, path, value }] = structuredClone(ops)
      assert.equal(op, 'set')
      assert.deepEqual(path, ['routes'])
      host.value = { ...host.value, routes: value }
      host.revision++
      return true
    },
  }
  const modules = { react, 'react-dom': {}, '@deepseek-ai/dsh-client-ui-primitives/client': { Checkbox: 'Checkbox' } }
  vm.runInNewContext(source, { crypto, URL, window: { __ModuleLoader__: { load(bundle) {
    assert.equal(bundle.id, id)
    plugin = bundle.factory(name => modules[name])
  } } } })
  plugin.apply({
    configForms: { get(name) {
      if (name === id) return form
      assert.equal(name, provider.settingsNs)
      return { getSnapshot: () => directory }
    } },
    locale: {
      register(name, copy) { assert.equal(name, id); strings = copy },
      bind: () => k => strings[language][k], getSnapshot: () => ({ revision: 0 }),
    },
    slots: {
      inject(name, fn) { assert.equal(name, slot); fn() },
      register(config, page) { assert.deepEqual(structuredClone(config), { name: slot, key: ns }); component = page },
    },
    effect: fn => fn(),
  })
  function render() {
    const tree = component({ provider, configured, useRemoteAccess: action => !denied && action === 'settings/mutate' })
    function flatten(node) { return node?.children ? [node, ...node.children.flatMap(flatten)] : [node] }
    const nodes = flatten(tree)
    const controls = nodes.filter(item => item?.type === 'Checkbox')
    assert.ok(controls.length <= 1)
    return { text: controls[0]?.label, control: controls[0], error: nodes.some(item => item?.role === 'alert') }
  }
  return { render, refresh: () => { directory = { ...directory } } }
}

test('one native checkbox for the model, no standalone settings section', async () => {
  const pkg = JSON.parse(await read('package.json'))
  assert.equal(pkg.private, true)
  assert.ok(pkg.dsh.client.inject.includes('@deepseek-ai/dsh-client-ui-settings-models'))
  assert.match(await read('cordis.patch.yml'), /id: dsh-gpt-adapter\s+name: dsh-gpt-adapter\s*$/)
  for (const language of ['zh', 'en']) {
    const { text, control } = mount(fresh(), { language }).render()
    assert.equal(text, language === 'zh' ? 'OpenAI 音视频' : 'OpenAI audio and video')
    assert.match(control.title, /MP4/)
    assert.doesNotMatch(control.title, /费用|charges/i)
    assert.equal(control.checked, false)
  }
})

test('equal display names, distinct provider and model keys; no change to precision', async () => {
  const host = fresh()
  const other = { provider: 'A', model: 'other', audio: true, revision: '1' }
  host.value.routes = [other]
  const a = mount(host), b = mount(host, { key: 'B', root: true })
  await a.render().control.onChange(true)
  const first = host.value.routes[1]
  assert.deepEqual(first, { provider: 'A', model: MODEL, audio: true, video: true, revision: first.revision })
  assert.match(first.revision, /^[a-f0-9-]{36}$/)
  assert.equal(b.render().control.checked, false)
  await b.render().control.onChange(true)
  await a.render().control.onChange(false)
  assert.equal(a.render().control.checked, false)
  assert.equal(b.render().control.checked, true)
  await a.render().control.onChange(true)
  assert.notEqual(host.value.routes.at(-1).revision, first.revision)
  assert.deepEqual(host.value.routes[0], other)
  assert.equal(host.value.precision, 'high')
  assert.equal(mount(structuredClone(host)).render().control.checked, true)
})

test('unsupported, duplicate, unconfigured and insecure profiles have no opt-in', () => {
  for (const fields of [{ models: [] }, { models: [{ id: MODEL + '-preview' }] }, { models: [{ id: MODEL }, { id: MODEL }] },
    { api: 'openai-completions' }, { baseURL: 'http://mock.invalid' }, { baseURL: 'not a URL' }]) {
    assert.equal(mount(fresh(), { saved: { ...profile, ...fields } }).render().control, undefined)
  }
  assert.equal(mount(fresh(), { configured: false }).render().control, undefined)
})

test('only explicit Responses shows the switch, even with a saved grant', () => {
  const host = { revision: 1, value: { routes: [{ provider: 'A', model: MODEL, audio: true, video: true, revision: 'saved' }] } }
  for (const api of [undefined, '', 'openai-completions', 'openai-codex-responses', 'azure-openai-responses', 'anthropic-messages', 'google-generative-ai']) {
    assert.equal(mount(host, { saved: { ...profile, api } }).render().control, undefined)
  }
  assert.equal(mount(host, { saved: { ...profile, models: [] } }).render().control, undefined)
  assert.equal(mount(host).render().control.checked, true)
})

test('legacy partial grants are unchanged on load and revocable', async () => {
  for (const audio of [false, true]) {
    const row = { provider: 'A', revision: 'old', audio, video: !audio }
    const host = { revision: 1, value: { routes: [row] } }
    const ui = mount(host)
    assert.equal(ui.render().control.checked, true)
    assert.match(ui.render().text, audio ? /仅音频/ : /仅视频/)
    assert.deepEqual(host.value.routes, [row])
    await ui.render().control.onChange(false)
    assert.deepEqual(host.value.routes, [])
    assert.equal(ui.render().control.checked, false)
  }
})

test('stale configuration or provider snapshots cannot restore a revoked grant', async () => {
  const host = fresh(), ui = mount(host)
  const stale = ui.render().control
  await ui.render().control.onChange(true)
  await ui.render().control.onChange(false)
  await stale.onChange(true)
  assert.ok(ui.render().error)
  const current = ui.render().control
  ui.refresh()
  await current.onChange(true)
  assert.ok(ui.render().error)
  assert.deepEqual(host.value.routes, [])
})

test('read-only, ambiguous and invalid grants fail closed', async () => {
  const row = { provider: 'A', model: MODEL, revision: 'a', audio: true, video: true }
  for (const routes of [[row, row], [{ ...row, revision: ' ' }]]) {
    const host = { revision: 2, value: { routes } }
    assert.equal(mount(host).render().control.checked, false)
  }
  for (const denied of [true, false]) {
    const host = { ...fresh(), writable: denied }
    const control = mount(host, { denied }).render().control
    assert.equal(control.disabled, true)
    await control.onChange(true)
    assert.equal(host.revision, 7)
  }
})
