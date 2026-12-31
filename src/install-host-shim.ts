import { createAgyHostAdapter, type ThemeMode } from './host-adapter.ts'

function detectInitialTheme(): ThemeMode {
  const attr = document.documentElement.getAttribute('data-theme')
  if (attr === 'dark' || attr === 'light') return attr
  if (window.matchMedia?.('(prefers-color-scheme: dark)').matches) return 'dark'
  return 'light'
}

function applyThemeToDocument(theme: ThemeMode, variables?: Record<string, string>, fontCss?: string) {
  const root = document.documentElement
  root.classList.toggle('dark', theme === 'dark')
  root.dataset.theme = theme
  root.style.colorScheme = theme
  if (variables) {
    for (const [name, value] of Object.entries(variables)) {
      if (name.startsWith('--') && typeof value === 'string') {
        root.style.setProperty(name, value)
      }
    }
  }
  if (typeof fontCss === 'string' && fontCss.trim()) {
    let tag = document.getElementById('agy-host-fonts') as HTMLStyleElement | null
    if (!tag) {
      tag = document.createElement('style')
      tag.id = 'agy-host-fonts'
      document.head.append(tag)
    }
    if (tag.textContent !== fontCss) tag.textContent = fontCss
  }
}

const adapter = createAgyHostAdapter({
  target: window.parent,
  addMessageListener(listener) {
    const handler = (event: MessageEvent) => {
      if (event.source && event.source !== window.parent) return
      listener({ data: event.data, source: event.source })
    }
    window.addEventListener('message', handler)
    return () => window.removeEventListener('message', handler)
  },
  storage: (() => {
    try { return window.localStorage } catch { return null }
  })(),
  initialTheme: detectInitialTheme(),
  onThemeApplied: applyThemeToDocument,
  addExternalThemeListener(listener) {
    const mq = window.matchMedia?.('(prefers-color-scheme: dark)')
    if (!mq?.addEventListener) return () => {}
    const onChange = (event: MediaQueryListEvent) => listener(event.matches ? 'dark' : 'light')
    mq.addEventListener('change', onChange)
    return () => mq.removeEventListener('change', onChange)
  },
  initialDocumentVisible: document.visibilityState !== 'hidden',
  addVisibilityListener(listener) {
    const onVis = () => listener(document.visibilityState !== 'hidden')
    const onHide = () => listener(false)
    document.addEventListener('visibilitychange', onVis)
    window.addEventListener('pagehide', onHide)
    window.addEventListener('beforeunload', onHide)
    return () => {
      document.removeEventListener('visibilitychange', onVis)
      window.removeEventListener('pagehide', onHide)
      window.removeEventListener('beforeunload', onHide)
    }
  },
})

void adapter.ready.then(() => {
  adapter.reportSize(window.innerWidth || 440, Math.max(window.innerHeight || 680, 640))
}).catch(() => {})

window.orca = adapter.orca
Object.defineProperty(window, '__puresoftAgyHost', {
  value: Object.freeze({
    getDiagnostics: () => adapter.getDiagnostics(),
    getTheme: () => adapter.getTheme(),
    getBrokerInfo: () => adapter.getBrokerInfo(),
    probePush: () => adapter.probePush(),
  }),
  enumerable: false,
  configurable: false,
})
