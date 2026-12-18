window.__ModuleLoader__.load({
  id: 'dsh-gpt-adapter',
  factory(require) {
    const React = require('react')
    const h = React.createElement
    const NS = 'dsh-gpt-adapter'
    const PRECISIONS = [
      ['compact', 16, 'mono', 32],
      ['balanced', 24, 'mono', 64],
      ['high', 48, 'stereo', 128],
    ]
    const COPY = {
      zh: {
        title: 'GPT 模型适配器',
        intro: '为每个提供商选择允许发送的内容。仅适用于 gpt-6.3-astra 的 Responses 线路。',
        upload: '使用视频时，插件会向该提供商上传 MP4 原片，可能产生费用。',
        provider: '提供商', audio: '音频', video: '视频',
        precision: '音频精度', mono: '单声道', stereo: '双声道',
        compact: '省流', balanced: '标准', high: '高精度',
        empty: '暂无可用提供商。请先在「模型」设置中添加。',
        loadError: '无法读取提供商，请重新打开设置。',
        loading: '正在读取设置…', unavailable: '设置不可用，请检查插件是否已启用。',
        readOnly: '当前设置为只读。', ready: '更改自动保存，下次请求生效。',
        saving: '正在保存…', saved: '已保存，下次请求生效。',
        failed: '无法确认保存结果，请重新打开设置核对后再试。',
      },
      en: {
        title: 'GPT Model Adapter',
        intro: 'Choose what to send to each provider. Only gpt-6.3-astra on Responses routes is supported.',
        upload: 'Video requests upload the original MP4 to the selected provider. Charges may apply.',
        provider: 'Provider', audio: 'Audio', video: 'Video',
        precision: 'Audio quality', mono: 'Mono', stereo: 'Stereo',
        compact: 'Data saver', balanced: 'Standard', high: 'High',
        empty: 'No providers available. Add one in Models first.',
        loadError: 'Could not load providers. Reopen settings to try again.',
        loading: 'Loading settings…', unavailable: 'Settings unavailable. Check that the plugin is enabled.',
        readOnly: 'These settings are read-only.', ready: 'Changes save automatically and apply to the next request.',
        saving: 'Saving…', saved: 'Saved for the next request.',
        failed: 'Could not confirm the change. Reopen settings to check before retrying.',
      },
    }

    const css = `
      .gpt-media { max-width: 720px; font-size: 14px; line-height: 1.5; color: var(--dsw-alias-label-primary); }
      .gpt-media h2 { font-size: 20px; font-weight: 600; margin: 0 0 8px; }
      .gpt-media p, .gpt-media small { margin: 0; font-size: 13px; color: var(--dsw-alias-label-secondary); }
      .gpt-media [role=alert] { color: var(--dsw-alias-state-error-primary); }
      .gpt-media .row { display: grid; grid-template-columns: minmax(0, 1fr) repeat(2, 4em); align-items: center;
        text-align: center; padding: 10px 0; border-bottom: 1px solid var(--dsw-alias-border-l1); }
      .gpt-media .row > :first-child { text-align: start; overflow-wrap: anywhere; }
      .gpt-media .row small { display: block; }
      .gpt-media .columns { margin-top: 12px; font-weight: 600; }
      .gpt-media button { position: relative; justify-self: center; display: grid; place-items: center; width: 44px; height: 36px;
        background: none; border: none; padding: 0; border-radius: 6px; cursor: pointer; }
      .gpt-media button:enabled:hover { background: var(--dsw-alias-bg-layer-2); }
      .gpt-media button:focus-visible, .gpt-media input:focus-visible { outline: 2px solid var(--dsw-alias-brand-primary); outline-offset: 2px; }
      .gpt-media button:disabled { opacity: 0.55; cursor: not-allowed; }
      .gpt-media button::before { content: ''; box-sizing: border-box; width: 34px; height: 20px; border-radius: 10px;
        background: var(--dsw-alias-label-secondary); }
      .gpt-media button::after { content: ''; position: absolute; width: 14px; height: 14px; border-radius: 50%;
        background: var(--dsw-alias-bg-base); transform: translateX(-7px); }
      .gpt-media button[aria-checked=true]::before { background: var(--dsw-alias-brand-primary); }
      .gpt-media button[aria-checked=true]::after { transform: translateX(7px); }
      .gpt-media fieldset { margin: 24px 0 0; padding: 0; border: 0; min-width: 0; }
      .gpt-media legend { font-weight: 600; padding: 0; margin-bottom: 4px; }
      .gpt-media label { display: flex; gap: 8px; align-items: center; min-height: 36px; cursor: pointer; }
      .gpt-media input { margin: 0; accent-color: var(--dsw-alias-brand-primary); }
      .gpt-media label small { margin-inline-start: auto; text-align: end; font-variant-numeric: tabular-nums; }
      .gpt-media .notice { margin-top: 12px; }
    `

    return {
      inject: ['slots', 'configForms', 'locale', 'remote', 'remote.llm'],
      apply(ctx) {
        ctx.effect(() => ctx.locale.register(NS, COPY), `${NS}: settings locale`)
        const t = ctx.locale.bind(NS)
        const form = ctx.configForms.get(NS)
        const subscribe = listener => form.subscribe(listener)
        const subscribeLocale = listener => ctx.locale.subscribe(listener)

        function useProviders(allowed) {
          const [providers, setProviders] = React.useState(null)
          React.useEffect(() => {
            if (!allowed) return
            let generation = 0
            async function refresh() {
              const current = ++generation
              setProviders(null)
              try {
                const result = await ctx.remote.llm.listProviders()
                if (generation !== current) return
                if (!result.ok) return setProviders(false)
                const rows = result.value.filter(row => typeof row?.id === 'string' && row.id.trim() && row.id.trim() === row.id)
                const ids = new Set(rows.map(row => row.id))
                setProviders(ids.size === rows.length ? rows : false)
              } catch {
                if (generation === current) setProviders(false)
              }
            }
            const offAdapters = ctx.remote.$on('llm/adapters-updated', refresh)
            const offReset = ctx.on('connection/reset', refresh)
            void refresh()
            return () => { generation++; offAdapters(); offReset() }
          }, [allowed])
          return allowed ? providers : false
        }

        function Settings({ useRemoteAccess }) {
          React.useSyncExternalStore(subscribeLocale, () => ctx.locale.getSnapshot().revision)
          const snapshot = React.useSyncExternalStore(subscribe, () => form.getSnapshot())
          const providers = useProviders(useRemoteAccess('llm/listProviders'))
          const writable = useRemoteAccess('settings/mutate') && snapshot.writable
          const radioName = React.useId()
          const [feedback, setFeedback] = React.useState(null)
          const routes = snapshot.value?.routes ?? []
          const precision = snapshot.value?.precision ?? 'balanced'
          const disabled = !writable || feedback === 'saving' || snapshot.status !== 'ready'

          async function save(field, value) {
            if (disabled) return
            setFeedback('saving')
            try {
              // Fence a whole-array edit against the version this page actually displayed.
              const ok = await form.mutate([{ op: 'set', path: [field], value }], snapshot.revision)
              setFeedback(ok ? 'saved' : 'failed')
            } catch {
              setFeedback('failed')
            }
          }

          function providerRow({ id, name }) {
            const entries = routes.filter(route => route.provider === id)
            const row = entries.length === 1 && entries[0].revision?.trim() ? entries[0] : null
            function toggle(kind) {
              const checked = row?.[kind] === true
              return h('button', {
                type: 'button', role: 'switch', disabled,
                'aria-label': `${t(kind)} · ${id}`, 'aria-checked': checked,
                'aria-describedby': kind === 'video' ? `${radioName}-upload` : undefined,
                onClick: () => {
                  if (disabled) return
                  if (!globalThis.crypto?.randomUUID) return setFeedback('failed')
                  const next = {
                    provider: id, audio: row?.audio === true, video: row?.video === true,
                    [kind]: !checked, revision: crypto.randomUUID(),
                  }
                  return save('routes', [...routes.filter(route => route.provider !== id), next])
                },
              })
            }
            return h('div', { key: id, className: 'row' },
              h('div', null, name || id, name && name !== id ? h('small', null, id) : null),
              toggle('audio'), toggle('video'))
          }

          const notice = snapshot.status !== 'ready' ? snapshot.status : !writable ? 'readOnly' : feedback ?? 'ready'
          return h('section', { className: 'gpt-media', 'aria-label': t('title') },
            h('style', null, css),
            h('h2', null, t('title')),
            h('p', null, t('intro')),
            h('p', { id: `${radioName}-upload` }, t('upload')),
            h('p', { className: 'notice', role: ['failed', 'unavailable'].includes(notice) ? 'alert' : 'status' }, t(notice)),
            snapshot.status === 'ready' && h(React.Fragment, null,
              providers?.length ? h(React.Fragment, null,
                h('div', { className: 'row columns' }, h('span', null, t('provider')), h('span', null, t('audio')), h('span', null, t('video'))),
                providers.map(providerRow)) : h('p', { className: 'notice', role: providers === false ? 'alert' : 'status' },
                t(providers === false ? 'loadError' : providers === null ? 'loading' : 'empty')),
              h('fieldset', null, h('legend', null, t('precision')),
                PRECISIONS.map(([id, rate, channels, bitrate]) => h('label', { key: id },
                  h('input', {
                    type: 'radio', name: radioName, value: id, disabled, checked: precision === id,
                    onChange: () => save('precision', id),
                  }),
                  t(id), h('small', null, `${rate} kHz · ${t(channels)} · ${bitrate} kbps`))))))
        }

        ctx.slots.inject('settings.section', () => ctx.slots.register({
          name: 'settings.section', id: NS, order: 37, label: () => t('title'),
        }, Settings))
      },
    }
  },
})
