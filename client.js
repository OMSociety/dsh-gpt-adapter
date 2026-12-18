window.__ModuleLoader__.load({
  id: 'dsh-gpt-adapter',
  factory(require) {
    const React = require('react')
    const { createPortal } = require('react-dom')
    const { Checkbox } = require('@deepseek-ai/dsh-client-ui-primitives/client')
    const h = React.createElement
    const NS = 'dsh-gpt-adapter'
    const MODEL = 'gpt-6.3-astra'
    const COPY = {
      zh: {
        media: 'OpenAI 音视频', audio: '仅音频', video: '仅视频',
        hint: '立即保存，取消编辑不会撤销。发送视频时上传 MP4 原片。',
        partial: '关闭后再开启将同时启用音频和视频。',
        saving: '正在保存…', failed: '无法确认更改，请重新打开设置核对。',
        unavailable: '无法读取音视频设置，请重新打开设置。',
      },
      en: {
        media: 'OpenAI audio and video', audio: 'Audio only', video: 'Video only',
        hint: 'Saved immediately, even if you cancel editing. Sending video uploads the original MP4.',
        partial: 'Turning this off and back on enables both audio and video.',
        saving: 'Saving…', failed: 'Change not confirmed. Reopen settings to check.',
        unavailable: 'Media settings unavailable. Reopen settings to retry.',
      },
    }

    function supportsModel(profile, fallbackURL) {
      if (profile?.api !== 'openai-responses') return false
      if (!Array.isArray(profile?.models) || profile.models.filter(m => m?.id === MODEL).length !== 1) return false
      try {
        const address = profile.baseURL || fallbackURL
        const url = new URL(address)
        return url.protocol === 'https:' && !url.username && !url.password && !/[?#]/.test(address)
      } catch { return false }
    }

    // rc.4 exposes only the provider slot. Locate the input group inside its own card,
    // never using a draft field as the authority for the provider or the model.
    function inputGroup(card) {
      const protocol = card.querySelector('option[value="openai-responses"]')?.closest('select')
      if (protocol && protocol.value !== 'openai-responses') return null
      const rows = [...card.querySelectorAll('[data-row-key] > [data-expanded="true"]')].filter(row => {
        const id = row.querySelector(':scope > label:first-child > input[type="text"]')
        return id && !id.disabled && id.value === MODEL && !row.closest('[data-invalid="true"]')
      })
      if (rows.length !== 1) return null
      const group = rows[0].querySelector('fieldset[aria-label] > legend + div')
      return group?.querySelectorAll('input[type="checkbox"]').length >= 2 ? group : null
    }

    function InputChoice({ children }) {
      const anchor = React.useRef(null)
      const [group, setGroup] = React.useState(null)
      React.useLayoutEffect(() => {
        const card = anchor.current.closest('li')
        if (!card) return
        const update = () => setGroup(inputGroup(card))
        const observer = new MutationObserver(update)
        observer.observe(card, { subtree: true, childList: true, attributes: true,
          attributeFilter: ['data-expanded', 'data-invalid', 'disabled', 'value'] })
        card.addEventListener('input', update)
        card.addEventListener('change', update)
        update()
        return () => {
          observer.disconnect()
          card.removeEventListener('input', update)
          card.removeEventListener('change', update)
        }
      }, [])
      return h(React.Fragment, null, h('template', { ref: anchor }), group && createPortal(children, group))
    }

    return {
      inject: ['slots', 'configForms', 'locale'],
      apply(ctx) {
        ctx.effect(() => ctx.locale.register(NS, COPY), `${NS}: settings locale`)
        const t = ctx.locale.bind(NS)
        const form = ctx.configForms.get(NS)
        const subscribeLocale = listener => ctx.locale.subscribe(listener)
        function useForm(source) {
          return React.useSyncExternalStore(listener => source.subscribe(listener), () => source.getSnapshot())
        }

        function ModelSwitch({ provider, configured, useRemoteAccess }) {
          React.useSyncExternalStore(subscribeLocale, () => ctx.locale.getSnapshot().revision)
          const source = ctx.configForms.get(provider.settingsNs)
          const directory = useForm(source)
          const snapshot = useForm(form)
          const writable = useRemoteAccess('settings/mutate') && snapshot.writable
          const [feedback, setFeedback] = React.useState(null)
          const id = provider.provider
          if (!configured || !id || id.trim() !== id || directory.status !== 'ready') return null
          const profile = provider.settingsPath.reduce((value, key) => value?.[key], directory.value)
          if (provider.error || !supportsModel(profile, provider.defaultBaseURL)) return null
          const matches = route => route.provider === id && (route.model === undefined || route.model === MODEL)
          const routes = snapshot.value?.routes ?? []
          const entries = routes.filter(matches)
          const row = entries.length === 1 && entries[0].revision?.trim() ? entries[0] : null
          const audio = row?.audio === true
          const video = row?.video === true
          const checked = audio || video
          if (snapshot.status === 'loading') return null
          if (snapshot.status !== 'ready') return h(InputChoice, null, h('small', { role: 'alert' }, t('unavailable')))
          const disabled = !writable || feedback === 'saving'
          const label = audio === video ? t('media') : `${t('media')} (${t(audio ? 'audio' : 'video')})`

          async function toggle(next) {
            if (disabled || next === checked) return
            setFeedback('saving')
            try {
              if (source.getSnapshot() !== directory) return setFeedback('failed')
              const value = routes.filter(route => !matches(route))
              if (next) value.push({ provider: id, model: MODEL, audio: true, video: true, revision: crypto.randomUUID() })
              const ok = await form.mutate([{ op: 'set', path: ['routes'], value }], snapshot.revision)
              setFeedback(ok ? null : 'failed')
            } catch { setFeedback('failed') }
          }

          return h(InputChoice, null,
            h(Checkbox, { checked, disabled, label, onChange: toggle,
              title: audio !== video ? `${t('partial')} ${t('hint')}` : t('hint') }),
            feedback && h('small', { role: feedback === 'failed' ? 'alert' : 'status' }, t(feedback)))
        }

        ctx.slots.inject('settings.models.provider-card', () => ctx.slots.register({
          name: 'settings.models.provider-card', key: 'llm-pi-ai',
        }, ModelSwitch))
      },
    }
  },
})
