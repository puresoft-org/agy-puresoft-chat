import type { JsonValue, PluginPanelEvents, PluginRequests, StorageApi } from 'orca'
import type { ChatEvent } from '../vendor/chat-core/chat-protocol.ts'
import type { UiStorageResult } from './broker.ts'
import {
  EVENTS_RESOURCE_URI,
  GET_BROKER_INFO_TOOL,
  MCP_APPS_PROTOCOL_VERSION,
  PLUGIN_NAME,
  PLUGIN_VERSION,
  POLL_EVENTS_TOOL,
  PROBE_PUSH_TOOL,
  SET_VISIBILITY_TOOL,
  UI_STORAGE_TOOL,
  toMcpToolName,
  type BrokerStatusInfo,
  type ChatMethod,
  type PollEventsResult,
  type ToolEnvelope,
} from './types.ts'

export type ThemeMode = 'light' | 'dark'

export interface HostMessageTarget {
  postMessage(message: unknown, targetOrigin: string): void
}

export interface HostAdapterEnv {
  target: HostMessageTarget
  addMessageListener(listener: (event: { data: unknown; source?: unknown }) => void): () => void
  storage?: Pick<Storage, 'getItem' | 'setItem' | 'removeItem'> | null
  initialTheme?: ThemeMode
  onThemeApplied?: (theme: ThemeMode, variables?: Record<string, string>, fontCss?: string) => void
  addExternalThemeListener?: (listener: (theme: ThemeMode) => void) => () => void
  initialDocumentVisible?: boolean
  addVisibilityListener?: (listener: (visible: boolean) => void) => () => void
  defaultTimeoutMs?: number
  visibilityHeartbeatMs?: number
  fallbackPollMs?: number
  longPollWaitMs?: number
  subscribeTimeoutMs?: number
  maxConcurrentToolCalls?: number
}

interface PendingRpc {
  resolve: (value: unknown) => void
  reject: (reason: Error) => void
  timer: ReturnType<typeof setTimeout>
}

interface CallToolResult {
  isError?: boolean
  content?: Array<{ type?: string; text?: string }>
  structuredContent?: unknown
}

interface QueuedPermit {
  priority: number
  grant: () => void
  reject: (err: Error) => void
}

// Antigravity caps concurrent `tools/call` at 4 per MCP App view.
// Keep 1 slot available for the optional long-poll event pump and schedule
// all other tool calls through a 3-slot priority semaphore.
class PrioritySemaphore {
  private active = 0
  private readonly waiters: QueuedPermit[] = []

  constructor(private readonly maxConcurrent: number) {}

  get inFlight(): number {
    return this.active
  }

  get queued(): number {
    return this.waiters.length
  }

  acquire(priority: number): Promise<() => void> {
    if (this.active < this.maxConcurrent) {
      this.active++
      let released = false
      return Promise.resolve(() => {
        if (released) return
        released = true
        this.releaseOne()
      })
    }
    return new Promise<() => void>((resolveFn, rejectFn) => {
      const entry: QueuedPermit = {
        priority,
        reject: rejectFn,
        grant: () => {
          let released = false
          resolveFn(() => {
            if (released) return
            released = true
            this.releaseOne()
          })
        },
      }
      const insertAt = this.waiters.findIndex(w => w.priority > priority)
      if (insertAt === -1) this.waiters.push(entry)
      else this.waiters.splice(insertAt, 0, entry)
    })
  }

  private releaseOne(): void {
    const next = this.waiters.shift()
    if (next) {
      next.grant()
      return
    }
    this.active = Math.max(0, this.active - 1)
  }

  dispose(): void {
    const err = new Error('Host adapter disposed')
    while (this.waiters.length) {
      this.waiters.shift()?.reject(err)
    }
    this.active = 0
  }
}

function classifyToolPriority(toolName: string): number {
  if (
    toolName === SET_VISIBILITY_TOOL ||
    toolName === toMcpToolName('chat.getImageData') ||
    toolName === toMcpToolName('chat.getVideoData') ||
    toolName === toMcpToolName('chat.sendTyping')
  ) {
    return 2
  }
  if (
    toolName === UI_STORAGE_TOOL ||
    toolName === toMcpToolName('chat.uploadAttachment') ||
    toolName === toMcpToolName('chat.uploadSticker') ||
    toolName === toMcpToolName('chat.uploadImage') ||
    toolName === toMcpToolName('chat.markRead')
  ) {
    return 1
  }
  return 0
}

function normalizeTheme(value: unknown): ThemeMode | undefined {
  if (value === 'dark' || value === 'light') return value
  return undefined
}

function extractHostVisibility(record: Record<string, unknown>): boolean | undefined {
  if (typeof record.appVisible === 'boolean') return record.appVisible
  if (typeof record.visible === 'boolean') return record.visible
  if (typeof record.isVisible === 'boolean') return record.isVisible
  if (typeof record.hidden === 'boolean') return !record.hidden
  if (record.visibility === 'visible') return true
  if (record.visibility === 'hidden') return false
  return undefined
}

function parseToolEnvelope<T>(result: CallToolResult): T {
  let envelope: ToolEnvelope<T> | undefined
  const textBlock = Array.isArray(result?.content)
    ? result.content.find(item => item?.type === 'text' && typeof item.text === 'string')
    : undefined

  if (textBlock?.text) {
    try {
      const parsed = JSON.parse(textBlock.text)
      if (parsed && typeof parsed === 'object' && 'ok' in parsed) {
        envelope = parsed as ToolEnvelope<T>
      }
    } catch {
      if (result.isError) throw new Error(textBlock.text)
    }
  } else if (result?.structuredContent && typeof result.structuredContent === 'object' && 'ok' in result.structuredContent) {
    envelope = result.structuredContent as ToolEnvelope<T>
  }

  if (envelope) {
    if (envelope.ok) return envelope.data
    const error = new Error(envelope.error || '操作失败') as Error & { code?: string; retryAfterMs?: number }
    if (envelope.code) error.code = envelope.code
    if (typeof envelope.retryAfterMs === 'number') error.retryAfterMs = envelope.retryAfterMs
    throw error
  }

  if (result?.isError) {
    throw new Error(textBlock?.text || 'MCP tool call failed')
  }
  return undefined as T
}

export interface HostAdapterDiagnostics {
  protocolVersion: string
  handshakeReady: boolean
  subscribed: boolean
  deliveryMode: 'push' | 'longpoll' | 'idle'
  visible: boolean
  theme: ThemeMode
  eventCursor: number
  eventEpoch: string | null
  pushNotificationCount: number
  inFlightToolCalls: number
  queuedToolCalls: number
  lastError: string | null
}

export interface AgyHostAdapter {
  orca: OrcaFrameWindow
  ready: Promise<void>
  getTheme(): ThemeMode
  getDiagnostics(): HostAdapterDiagnostics
  getBrokerInfo(): Promise<BrokerStatusInfo>
  probePush(): Promise<{ cursor: number; epoch: string }>
  reportSize(width: number, height: number): void
  dispose(): void
}

export function createAgyHostAdapter(env: HostAdapterEnv): AgyHostAdapter {
  const defaultTimeoutMs = env.defaultTimeoutMs ?? 60_000
  const visibilityHeartbeatMs = env.visibilityHeartbeatMs ?? 15_000
  const fallbackPollMs = env.fallbackPollMs ?? 4_000
  const longPollWaitMs = env.longPollWaitMs ?? 8_000
  const subscribeTimeoutMs = env.subscribeTimeoutMs ?? 1_500
  // Reserve 1 of Antigravity's 4 concurrent `tools/call` slots for the single-flight event pump.
  const semaphore = new PrioritySemaphore(Math.max(1, Math.min(3, env.maxConcurrentToolCalls ?? 3)))

  const pending = new Map<number, PendingRpc>()
  const eventListeners = new Set<(event: ChatEvent) => void>()
  const themeListeners = new Set<(theme: { colorScheme: ThemeMode }) => void>()
  let nextRpcId = 1
  let currentTheme: ThemeMode = env.initialTheme ?? 'light'
  let docVisible = env.initialDocumentVisible ?? true
  let hostVisible: boolean | undefined
  let effectiveVisible = docVisible
  let eventCursor = 0
  let eventEpoch: string | null = null
  let pushNotificationCount = 0
  let lastDrainAt = 0
  let draining = false
  let drainRequested = false
  let longPollActive = false
  let longPollLoopRunning = false
  let subscribeSettled = false
  let disposed = false
  let handshakeReady = false
  let subscribed = false
  let hostCapabilities: Record<string, unknown> = {}
  let negotiatedProtocolVersion = MCP_APPS_PROTOCOL_VERSION
  let lastError: string | null = null
  let visibilityTimer: ReturnType<typeof setInterval> | undefined
  let fallbackPollTimer: ReturnType<typeof setInterval> | undefined

  function applyTheme(next: ThemeMode, variables?: Record<string, string>, fontCss?: string) {
    currentTheme = next
    env.onThemeApplied?.(next, variables, fontCss)
    for (const listener of themeListeners) {
      try { listener({ colorScheme: next }) } catch { /* isolate listener errors */ }
    }
  }

  function sendNotification(method: string, params: Record<string, unknown> = {}) {
    if (disposed) return
    env.target.postMessage({ jsonrpc: '2.0', method, params }, '*')
  }

  function sendRequest<T = unknown>(
    method: string,
    params: Record<string, unknown>,
    timeoutMs = defaultTimeoutMs,
  ): Promise<T> {
    if (disposed) return Promise.reject(new Error('Host adapter disposed'))
    const id = nextRpcId++
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        pending.delete(id)
        reject(new Error(`MCP App request timed out: ${method}`))
      }, timeoutMs)
      pending.set(id, {
        resolve: value => resolve(value as T),
        reject,
        timer,
      })
      try {
        env.target.postMessage({ jsonrpc: '2.0', id, method, params }, '*')
      } catch (error) {
        clearTimeout(timer)
        pending.delete(id)
        reject(error instanceof Error ? error : new Error(String(error)))
      }
    })
  }

  function emitChatEvent(event: ChatEvent) {
    for (const listener of eventListeners) {
      try { listener(event) } catch { /* isolate UI listener errors */ }
    }
  }

  async function callToolUnthrottled<T>(name: string, args: Record<string, unknown>, timeoutMs?: number): Promise<T> {
    const raw = await sendRequest<CallToolResult>('tools/call', { name, arguments: args }, timeoutMs)
    return parseToolEnvelope<T>(raw)
  }

  async function callToolRaw<T>(name: string, args: Record<string, unknown>, timeoutMs?: number): Promise<T> {
    const release = await semaphore.acquire(classifyToolPriority(name))
    try {
      return await callToolUnthrottled<T>(name, args, timeoutMs)
    } finally {
      release()
    }
  }

  function applyPollResult(result: PollEventsResult | undefined): void {
    lastDrainAt = Date.now()
    if (result?.reset) {
      eventCursor = typeof result.cursor === 'number' && result.cursor >= 0 ? result.cursor : 0
      if (typeof result.epoch === 'string' && result.epoch) eventEpoch = result.epoch
      emitChatEvent({ event: 'reload', data: null })
      return
    }
    if (typeof result?.cursor === 'number' && result.cursor >= eventCursor) {
      eventCursor = result.cursor
    }
    if (typeof result?.epoch === 'string' && result.epoch) {
      eventEpoch = result.epoch
    }
    if (Array.isArray(result?.events)) {
      for (const event of result.events) {
        emitChatEvent(event)
      }
    }
  }

  async function drainEvents(): Promise<void> {
    if (disposed) return
    if (draining) {
      drainRequested = true
      return
    }
    draining = true
    try {
      do {
        drainRequested = false
        const args: Record<string, unknown> = { afterSeq: eventCursor }
        if (eventEpoch) args.epoch = eventEpoch
        const result = await callToolRaw<PollEventsResult>(POLL_EVENTS_TOOL, args, 30_000)
        if (disposed) return
        const wasReset = Boolean(result?.reset)
        applyPollResult(result)
        if (wasReset) continue
      } while (drainRequested && !disposed)
    } catch {
      // Transient drain error; next notification, long-poll iteration, or safety-net poll catches up.
    } finally {
      draining = false
    }
  }

  async function runLongPollLoop(): Promise<void> {
    if (longPollLoopRunning || disposed) return
    longPollLoopRunning = true
    try {
      while (!disposed && handshakeReady && subscribeSettled && !subscribed && effectiveVisible && longPollWaitMs > 0) {
        const args: Record<string, unknown> = {
          afterSeq: eventCursor,
          waitMs: longPollWaitMs,
        }
        if (eventEpoch) args.epoch = eventEpoch
        longPollActive = true
        try {
          const result = await callToolUnthrottled<PollEventsResult>(
            POLL_EVENTS_TOOL,
            args,
            Math.max(15_000, longPollWaitMs + 10_000),
          )
          if (disposed) return
          applyPollResult(result)
        } catch {
          if (disposed || !effectiveVisible || subscribed) break
          await new Promise(r => setTimeout(r, 450))
        } finally {
          longPollActive = false
        }
      }
    } finally {
      longPollLoopRunning = false
    }
  }

  function reportVisibility(visible: boolean): void {
    if (disposed || !handshakeReady) return
    void callToolRaw(SET_VISIBILITY_TOOL, { visible }, 10_000).catch(() => {})
  }

  function syncEventPump(): void {
    if (visibilityTimer) {
      clearInterval(visibilityTimer)
      visibilityTimer = undefined
    }
    if (fallbackPollTimer) {
      clearInterval(fallbackPollTimer)
      fallbackPollTimer = undefined
    }
    if (disposed || !handshakeReady || !effectiveVisible) return

    if (visibilityHeartbeatMs > 0) {
      visibilityTimer = setInterval(() => {
        if (!disposed && effectiveVisible) reportVisibility(true)
      }, visibilityHeartbeatMs)
    }

    if (subscribeSettled && !subscribed && longPollWaitMs > 0) {
      void runLongPollLoop()
      return
    }

    if (fallbackPollMs > 0) {
      fallbackPollTimer = setInterval(() => {
        if (disposed || !effectiveVisible) return
        if (!subscribed && subscribeSettled && longPollWaitMs > 0) {
          void runLongPollLoop()
          return
        }
        if (Date.now() - lastDrainAt >= Math.max(1_000, fallbackPollMs - 500)) {
          void drainEvents()
        }
      }, fallbackPollMs)
    }
  }

  function updateEffectiveVisibility(reconcileOnShow: boolean): void {
    const next = (hostVisible ?? true) && docVisible
    const changed = next !== effectiveVisible
    effectiveVisible = next
    if (!handshakeReady) return
    if (changed) {
      reportVisibility(next)
      syncEventPump()
      if (next && reconcileOnShow) {
        if (subscribed || longPollWaitMs <= 0) void drainEvents()
        emitChatEvent({ event: 'reload', data: null })
      }
    }
  }

  function applyHostContext(ctx: unknown, reconcileOnShow = true) {
    if (!ctx || typeof ctx !== 'object') return
    const record = ctx as Record<string, unknown>
    const theme = normalizeTheme(record.theme)
    const styles = record.styles as { variables?: Record<string, string>; css?: { fonts?: string } } | undefined
    const vars = styles && typeof styles.variables === 'object' ? styles.variables : undefined
    const fontCss = typeof styles?.css?.fonts === 'string' ? styles.css.fonts : undefined
    if (theme || vars || fontCss) {
      applyTheme(theme ?? currentTheme, vars, fontCss)
    }
    const nextHostVisible = extractHostVisibility(record)
    if (nextHostVisible !== undefined) {
      hostVisible = nextHostVisible
      updateEffectiveVisibility(reconcileOnShow)
    }
  }

  const removeMessageListener = env.addMessageListener(event => {
    const data = event.data
    if (!data || typeof data !== 'object') return
    const msg = data as Record<string, unknown>
    if (msg.jsonrpc !== '2.0') return

    // Response to an outgoing request from View -> Host
    if (typeof msg.id === 'number' && ('result' in msg || 'error' in msg)) {
      const entry = pending.get(msg.id)
      if (!entry) return
      pending.delete(msg.id)
      clearTimeout(entry.timer)
      if ('error' in msg && msg.error && typeof msg.error === 'object') {
        const errObj = msg.error as { message?: string; code?: string | number; data?: { code?: string; retryAfterMs?: number } }
        const error = new Error(errObj.message || 'MCP App request failed') as Error & { code?: string; retryAfterMs?: number }
        if (typeof errObj.data?.code === 'string') error.code = errObj.data.code
        else if (typeof errObj.code === 'string') error.code = errObj.code
        if (typeof errObj.data?.retryAfterMs === 'number') error.retryAfterMs = errObj.data.retryAfterMs
        entry.reject(error)
      } else {
        entry.resolve(msg.result)
      }
      return
    }

    // Incoming notification or request from Host -> View
    if (typeof msg.method === 'string') {
      const params = (msg.params && typeof msg.params === 'object')
        ? msg.params as Record<string, unknown>
        : {}

      if (msg.method === 'ping' && (typeof msg.id === 'string' || typeof msg.id === 'number')) {
        env.target.postMessage({ jsonrpc: '2.0', id: msg.id, result: {} }, '*')
        return
      }

      if (msg.method === 'ui/resource-teardown') {
        if (typeof msg.id === 'string' || typeof msg.id === 'number') {
          env.target.postMessage({ jsonrpc: '2.0', id: msg.id, result: {} }, '*')
        }
        dispose()
        return
      }

      if (msg.method === 'ui/notifications/host-context-changed') {
        applyHostContext(params, true)
        return
      }

      if (msg.method === 'notifications/resources/updated') {
        if (params.uri === EVENTS_RESOURCE_URI) {
          pushNotificationCount++
          subscribed = true
          subscribeSettled = true
          void drainEvents()
        }
        return
      }

      // Standard MCP Apps tool lifecycle notifications (`tool-input`, `tool-result`, `tool-cancelled`)
      if (msg.method.startsWith('ui/notifications/')) {
        return
      }

      // Reply cleanly to any unexpected JSON-RPC request from host so the host never stalls.
      if (typeof msg.id === 'string' || typeof msg.id === 'number') {
        env.target.postMessage({
          jsonrpc: '2.0',
          id: msg.id,
          error: { code: -32601, message: `Method not found: ${msg.method}` },
        }, '*')
      }
    }
  })

  const removeExternalThemeListener = env.addExternalThemeListener?.(theme => {
    applyTheme(theme)
  })

  const removeVisibilityListener = env.addVisibilityListener?.(visible => {
    docVisible = visible
    updateEffectiveVisibility(true)
  })

  env.onThemeApplied?.(currentTheme)

  async function probeEventSubscription(): Promise<void> {
    if (disposed) return
    if (subscribeTimeoutMs <= 0) {
      subscribed = false
      subscribeSettled = true
      syncEventPump()
      return
    }
    try {
      await sendRequest('resources/subscribe', { uri: EVENTS_RESOURCE_URI }, subscribeTimeoutMs)
      if (disposed) return
      subscribed = true
      subscribeSettled = true
      syncEventPump()
      void drainEvents()
    } catch (error) {
      if (disposed) return
      subscribed = false
      subscribeSettled = true
      lastError = error instanceof Error ? error.message : String(error)
      // Antigravity / standard SEP-1865 hosts do not proxy `resources/subscribe` to iframes;
      // switch seamlessly to real-time long-polling (`puresoft_chat_pollEvents` with `waitMs`).
      syncEventPump()
      if (longPollWaitMs <= 0 && effectiveVisible) {
        void drainEvents()
      }
    }
  }

  const ready = (async () => {
    try {
      const initResult = await sendRequest<{
        protocolVersion?: string
        hostCapabilities?: Record<string, unknown>
        hostContext?: unknown
      }>('ui/initialize', {
        appInfo: { name: PLUGIN_NAME, version: PLUGIN_VERSION },
        appCapabilities: {
          availableDisplayModes: ['inline', 'fullscreen'],
        },
        protocolVersion: MCP_APPS_PROTOCOL_VERSION,
      }, 15_000)
      if (disposed) return
      if (typeof initResult?.protocolVersion === 'string') {
        negotiatedProtocolVersion = initResult.protocolVersion
      }
      if (initResult?.hostCapabilities && typeof initResult.hostCapabilities === 'object') {
        hostCapabilities = initResult.hostCapabilities
      }
      applyHostContext(initResult?.hostContext, false)
      sendNotification('ui/notifications/initialized', {})
      handshakeReady = true
      effectiveVisible = (hostVisible ?? true) && docVisible
      reportVisibility(effectiveVisible)
      // Start event subscription probe asynchronously so UI bootstrap never blocks on hosts
      // that reject or drop `resources/subscribe`.
      void probeEventSubscription()
    } catch (error) {
      lastError = error instanceof Error ? error.message : String(error)
      throw error
    }
  })()
  ready.catch(() => {})

  const storage: StorageApi = (() => {
    const prefix = 'puresoft-chat:'
    const memory = new Map<string, string>()

    return {
      async get(key: string): Promise<JsonValue | undefined> {
        const fullKey = prefix + key
        if (memory.has(fullKey)) {
          try { return JSON.parse(memory.get(fullKey)!) as JsonValue } catch { return undefined }
        }
        try {
          const localRaw = env.storage ? env.storage.getItem(fullKey) : null
          if (localRaw !== null) {
            memory.set(fullKey, localRaw)
            return JSON.parse(localRaw) as JsonValue
          }
        } catch {
          // Isolated iframe blocked localStorage; fall through to server-backed storage.
        }
        try {
          await ready
          const remote = await callToolRaw<UiStorageResult>(UI_STORAGE_TOOL, { action: 'get', key }, 3_000)
          if (remote?.found && remote.value !== undefined) {
            const serialized = JSON.stringify(remote.value)
            if (!memory.has(fullKey)) {
              memory.set(fullKey, serialized)
              try { env.storage?.setItem(fullKey, serialized) } catch { /* ignore */ }
            }
            return JSON.parse(memory.get(fullKey)!) as JsonValue
          }
        } catch {
          // Server storage unavailable or unsupported by mock host.
        }
        return undefined
      },
      async set(key: string, value: JsonValue): Promise<void> {
        const fullKey = prefix + key
        const serialized = JSON.stringify(value)
        memory.set(fullKey, serialized)
        try { env.storage?.setItem(fullKey, serialized) } catch { /* ignore */ }
        void ready
          .then(() => callToolRaw(UI_STORAGE_TOOL, { action: 'set', key, value }, 5_000))
          .catch(() => {})
      },
      async delete(key: string): Promise<void> {
        const fullKey = prefix + key
        memory.delete(fullKey)
        try { env.storage?.removeItem(fullKey) } catch { /* ignore */ }
        void ready
          .then(() => callToolRaw(UI_STORAGE_TOOL, { action: 'delete', key }, 5_000))
          .catch(() => {})
      },
    }
  })()

  function reportSize(width: number, height: number): void {
    if (disposed || !handshakeReady) return
    if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) return
    sendNotification('ui/notifications/size-changed', {
      width: Math.round(width),
      height: Math.round(height),
    })
  }

  function dispose(): void {
    if (disposed) return
    if (handshakeReady && effectiveVisible) {
      void callToolUnthrottled(SET_VISIBILITY_TOOL, { visible: false }, 3_000).catch(() => {})
    }
    disposed = true
    if (visibilityTimer) clearInterval(visibilityTimer)
    if (fallbackPollTimer) clearInterval(fallbackPollTimer)
    visibilityTimer = undefined
    fallbackPollTimer = undefined
    semaphore.dispose()
    removeMessageListener()
    removeExternalThemeListener?.()
    removeVisibilityListener?.()
    for (const entry of pending.values()) {
      clearTimeout(entry.timer)
      entry.reject(new Error('Host adapter disposed'))
    }
    pending.clear()
    eventListeners.clear()
    themeListeners.clear()
  }

  const orca: OrcaFrameWindow = {
    plugin: {
      async request<K extends keyof PluginRequests>(
        method: K,
        ...args: unknown[]
      ) {
        await ready
        const input = args[0]
        const options = args[1] as { timeoutMs?: number } | undefined
        const toolName = toMcpToolName(method as ChatMethod)
        const payload = input && typeof input === 'object' && !Array.isArray(input)
          ? input as Record<string, unknown>
          : {}
        return callToolRaw(toolName, payload, options?.timeoutMs) as never
      },
      on<K extends keyof PluginPanelEvents>(_panelId: K, listener: (event: PluginPanelEvents[K]) => void) {
        const fn = listener as (event: ChatEvent) => void
        eventListeners.add(fn)
        return () => { eventListeners.delete(fn) }
      },
    },
    storage,
    shell: {
      async openExternal(url: string): Promise<void> {
        await ready
        if (hostCapabilities && Object.keys(hostCapabilities).length > 0 && !('openLinks' in hostCapabilities)) {
          throw new Error('Host does not advertise openLinks capability')
        }
        await sendRequest('ui/open-link', { url }, 10_000)
      },
    },
    on(event: 'theme', listener: (theme: { colorScheme: ThemeMode }) => void) {
      if (event !== 'theme') return () => {}
      themeListeners.add(listener)
      listener({ colorScheme: currentTheme })
      return () => { themeListeners.delete(listener) }
    },
  }

  return {
    orca,
    ready,
    getTheme: () => currentTheme,
    getDiagnostics: () => ({
      protocolVersion: negotiatedProtocolVersion,
      handshakeReady,
      subscribed,
      deliveryMode: subscribed ? 'push' : (longPollLoopRunning ? 'longpoll' : 'idle'),
      visible: effectiveVisible,
      theme: currentTheme,
      eventCursor,
      eventEpoch,
      pushNotificationCount,
      inFlightToolCalls: semaphore.inFlight + (longPollActive ? 1 : 0),
      queuedToolCalls: semaphore.queued,
      lastError,
    }),
    async getBrokerInfo(): Promise<BrokerStatusInfo> {
      await ready
      return callToolRaw<BrokerStatusInfo>(GET_BROKER_INFO_TOOL, {}, 10_000)
    },
    async probePush(): Promise<{ cursor: number; epoch: string }> {
      await ready
      return callToolRaw<{ cursor: number; epoch: string }>(PROBE_PUSH_TOOL, {}, 10_000)
    },
    reportSize,
    dispose,
  }
}
