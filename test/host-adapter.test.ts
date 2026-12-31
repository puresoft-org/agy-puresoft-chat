import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { ChatEvent } from '../vendor/chat-core/chat-protocol.ts'
import { createAgyHostAdapter, type ThemeMode } from '../src/host-adapter.ts'
import {
  EVENTS_RESOURCE_URI,
  MCP_APPS_PROTOCOL_VERSION,
  POLL_EVENTS_TOOL,
  SET_VISIBILITY_TOOL,
  UI_STORAGE_TOOL,
  toMcpToolName,
} from '../src/types.ts'

function createFakeHost(overrides?: {
  fallbackPollMs?: number
  visibilityHeartbeatMs?: number
  longPollWaitMs?: number
  subscribeTimeoutMs?: number
  maxConcurrentToolCalls?: number
  disableLocalStorage?: boolean
}) {
  const sent: Array<Record<string, unknown>> = []
  let listener: ((event: { data: unknown; source?: unknown }) => void) | undefined
  let externalThemeListener: ((theme: ThemeMode) => void) | undefined
  let visibilityListener: ((visible: boolean) => void) | undefined
  const appliedThemes: Array<{ theme: ThemeMode; fontCss?: string }> = []
  const storageMap = new Map<string, string>()

  const deliverFromHost = (data: unknown) => {
    listener?.({ data })
  }

  let onRequest: (msg: Record<string, unknown>) => void = () => {}

  const adapter = createAgyHostAdapter({
    target: {
      postMessage(message: unknown) {
        const msg = message as Record<string, unknown>
        sent.push(msg)
        queueMicrotask(() => onRequest(msg))
      },
    },
    addMessageListener(fn) {
      listener = fn
      return () => { listener = undefined }
    },
    addExternalThemeListener(fn) {
      externalThemeListener = fn
      return () => { externalThemeListener = undefined }
    },
    initialDocumentVisible: true,
    addVisibilityListener(fn) {
      visibilityListener = fn
      return () => { visibilityListener = undefined }
    },
    storage: overrides?.disableLocalStorage
      ? null
      : {
          getItem: k => storageMap.get(k) ?? null,
          setItem: (k, v) => { storageMap.set(k, v) },
          removeItem: k => { storageMap.delete(k) },
        },
    initialTheme: 'light',
    onThemeApplied: (theme, _vars, fontCss) => appliedThemes.push({ theme, fontCss }),
    defaultTimeoutMs: 3000,
    visibilityHeartbeatMs: overrides?.visibilityHeartbeatMs ?? 0,
    fallbackPollMs: overrides?.fallbackPollMs ?? 0,
    longPollWaitMs: overrides?.longPollWaitMs ?? 0,
    subscribeTimeoutMs: overrides?.subscribeTimeoutMs ?? 500,
    maxConcurrentToolCalls: overrides?.maxConcurrentToolCalls ?? 3,
  })

  return {
    adapter,
    sent,
    appliedThemes,
    storageMap,
    deliverFromHost,
    emitExternalTheme: (theme: ThemeMode) => externalThemeListener?.(theme),
    emitDocumentVisibility: (visible: boolean) => visibilityListener?.(visible),
    setHandler: (fn: (msg: Record<string, unknown>) => void) => { onRequest = fn },
  }
}

test('AgyHostAdapter completes handshake without blocking on resources/subscribe, syncs themes/fonts and handles push', async () => {
  const host = createFakeHost()
  let pollCount = 0
  const openedLinks: string[] = []
  const visibilityReports: boolean[] = []
  const serverUiPrefs = new Map<string, unknown>()

  host.setHandler(msg => {
    const id = msg.id
    if (msg.method === 'ui/initialize') {
      assert.equal((msg.params as { protocolVersion: string }).protocolVersion, MCP_APPS_PROTOCOL_VERSION)
      host.deliverFromHost({
        jsonrpc: '2.0',
        id,
        result: {
          protocolVersion: MCP_APPS_PROTOCOL_VERSION,
          hostInfo: { name: 'Google Antigravity', version: '2.0.0' },
          hostCapabilities: { openLinks: {}, serverTools: {}, serverResources: {} },
          hostContext: {
            theme: 'dark',
            visible: true,
            styles: { css: { fonts: '@font-face { font-family: "Inter"; }' } },
          },
        },
      })
      return
    }
    if (msg.method === 'resources/subscribe') {
      host.deliverFromHost({ jsonrpc: '2.0', id, result: {} })
      return
    }
    if (msg.method === 'ui/open-link') {
      openedLinks.push((msg.params as { url: string }).url)
      host.deliverFromHost({ jsonrpc: '2.0', id, result: {} })
      return
    }
    if (msg.method === 'tools/call') {
      const params = msg.params as { name: string; arguments: Record<string, unknown> }
      if (params.name === SET_VISIBILITY_TOOL) {
        visibilityReports.push(Boolean(params.arguments.visible))
        host.deliverFromHost({
          jsonrpc: '2.0',
          id,
          result: { content: [{ type: 'text', text: JSON.stringify({ ok: true, data: { visible: params.arguments.visible } }) }] },
        })
        return
      }
      if (params.name === UI_STORAGE_TOOL) {
        const action = params.arguments.action
        const key = String(params.arguments.key)
        let data: unknown = { found: false }
        if (action === 'set') {
          serverUiPrefs.set(key, params.arguments.value)
          data = { found: true, value: params.arguments.value }
        } else if (action === 'get') {
          data = serverUiPrefs.has(key) ? { found: true, value: serverUiPrefs.get(key) } : { found: false }
        } else if (action === 'delete') {
          serverUiPrefs.delete(key)
        }
        host.deliverFromHost({
          jsonrpc: '2.0',
          id,
          result: { content: [{ type: 'text', text: JSON.stringify({ ok: true, data }) }] },
        })
        return
      }
      if (params.name === POLL_EVENTS_TOOL) {
        pollCount++
        const payload = pollCount === 1
          ? { ok: true, data: { cursor: 5, epoch: 'e1', reset: false, events: [] } }
          : pollCount === 2
            ? { ok: true, data: { cursor: 6, epoch: 'e1', reset: false, events: [{ event: 'state', data: 'connected' }] } }
            : { ok: true, data: { cursor: 1, epoch: 'e2', reset: true, events: [] } }
        host.deliverFromHost({
          jsonrpc: '2.0',
          id,
          result: { content: [{ type: 'text', text: JSON.stringify(payload) }] },
        })
        return
      }
      if (params.name === toMcpToolName('chat.getBootstrap')) {
        host.deliverFromHost({
          jsonrpc: '2.0',
          id,
          result: { content: [{ type: 'text', text: JSON.stringify({ ok: true, data: { status: 'signedOut' } }) }] },
        })
        return
      }
      if (params.name === toMcpToolName('chat.getImageData')) {
        host.deliverFromHost({
          jsonrpc: '2.0',
          id,
          result: {
            isError: true,
            content: [{
              type: 'text',
              text: JSON.stringify({ ok: false, error: 'too busy', code: 'rate_limited', retryAfterMs: 1500 }),
            }],
          },
        })
      }
    }
  })

  try {
    await host.adapter.ready
    assert.ok(host.sent.some(m => m.method === 'ui/notifications/initialized'))
    assert.equal(host.adapter.getTheme(), 'dark')
    assert.ok(host.appliedThemes.some(t => t.fontCss?.includes('Inter')))
    await new Promise(resolve => setTimeout(resolve, 25))
    assert.equal(host.adapter.getDiagnostics().subscribed, true)
    assert.deepEqual(visibilityReports, [true])

    const boot = await host.adapter.orca.plugin.request('chat.getBootstrap')
    assert.deepEqual(boot, { status: 'signedOut' })

    await assert.rejects(
      () => host.adapter.orca.plugin.request('chat.getImageData', { mediaId: 'm1', offset: 0 }),
      (err: Error & { code?: string; retryAfterMs?: number }) =>
        err.message === 'too busy' && err.code === 'rate_limited' && err.retryAfterMs === 1500,
    )

    const received: ChatEvent[] = []
    host.adapter.orca.plugin.on('chat', ev => received.push(ev))
    host.deliverFromHost({
      jsonrpc: '2.0',
      method: 'notifications/resources/updated',
      params: { uri: EVENTS_RESOURCE_URI },
    })
    await new Promise(resolve => setTimeout(resolve, 25))
    assert.deepEqual(received, [{ event: 'state', data: 'connected' }])

    // Epoch change resets cursor downward and triggers reload
    host.deliverFromHost({
      jsonrpc: '2.0',
      method: 'notifications/resources/updated',
      params: { uri: EVENTS_RESOURCE_URI },
    })
    await new Promise(resolve => setTimeout(resolve, 25))
    assert.equal(host.adapter.getDiagnostics().eventCursor, 1)
    assert.equal(host.adapter.getDiagnostics().eventEpoch, 'e2')
    assert.deepEqual(received.at(-1), { event: 'reload', data: null })

    // Host ping gets answered
    host.deliverFromHost({ jsonrpc: '2.0', id: 777, method: 'ping', params: {} })
    assert.ok(host.sent.some(m => m.id === 777 && 'result' in m))

    await host.adapter.orca.shell!.openExternal('https://antigravity.google/docs')
    assert.deepEqual(openedLinks, ['https://antigravity.google/docs'])
  } finally {
    host.adapter.dispose()
  }
})

test('AgyHostAdapter seamlessly switches to real-time long-polling, enforces <=4 concurrent tools/call, and persists UI prefs without localStorage', async () => {
  const sharedServerPrefs = new Map<string, unknown>([['chat:botCollapseEnabled', false]])
  const host = createFakeHost({
    longPollWaitMs: 4_000,
    disableLocalStorage: true,
    maxConcurrentToolCalls: 3,
  })

  let inFlightOnHost = 0
  let peakInFlightOnHost = 0
  const executionOrder: string[] = []
  const deferredMedia: Array<() => void> = []
  let parkedLongPoll: ((events: ChatEvent[], cursor: number) => void) | undefined

  host.setHandler(msg => {
    const id = msg.id
    if (msg.method === 'ui/initialize') {
      host.deliverFromHost({
        jsonrpc: '2.0',
        id,
        result: {
          protocolVersion: MCP_APPS_PROTOCOL_VERSION,
          hostCapabilities: { openLinks: {}, serverTools: {}, serverResources: {} },
          hostContext: { theme: 'light' },
        },
      })
      return
    }
    if (msg.method === 'resources/subscribe') {
      // Standard Antigravity / SEP-1865 host rejects resources/subscribe from iframe
      host.deliverFromHost({
        jsonrpc: '2.0',
        id,
        error: { code: -32601, message: 'Method not found: resources/subscribe' },
      })
      return
    }
    if (msg.method === 'tools/call') {
      inFlightOnHost++
      if (inFlightOnHost > peakInFlightOnHost) peakInFlightOnHost = inFlightOnHost
      const finish = (payload: unknown) => {
        inFlightOnHost--
        host.deliverFromHost({
          jsonrpc: '2.0',
          id,
          result: { content: [{ type: 'text', text: JSON.stringify(payload) }] },
        })
      }

      const params = msg.params as { name: string; arguments: Record<string, unknown> }
      if (params.name === SET_VISIBILITY_TOOL) {
        finish({ ok: true, data: { visible: params.arguments.visible } })
        return
      }
      if (params.name === UI_STORAGE_TOOL) {
        const key = String(params.arguments.key)
        if (params.arguments.action === 'get') {
          finish({
            ok: true,
            data: sharedServerPrefs.has(key) ? { found: true, value: sharedServerPrefs.get(key) } : { found: false },
          })
        } else if (params.arguments.action === 'set') {
          sharedServerPrefs.set(key, params.arguments.value)
          finish({ ok: true, data: { found: true, value: params.arguments.value } })
        } else {
          sharedServerPrefs.delete(key)
          finish({ ok: true, data: { found: false } })
        }
        return
      }
      if (params.name === POLL_EVENTS_TOOL) {
        parkedLongPoll = (events, cursor) => {
          parkedLongPoll = undefined
          finish({ ok: true, data: { cursor, epoch: 'agy-epoch', reset: false, events } })
        }
        return
      }
      if (params.name === toMcpToolName('chat.getImageData')) {
        executionOrder.push('image:' + String(params.arguments.mediaId))
        deferredMedia.push(() => finish({ ok: true, data: { data: 'data:image/png;base64,AA==', total: 26 } }))
        return
      }
      if (params.name === toMcpToolName('chat.sendMessage')) {
        executionOrder.push('sendMessage')
        finish({ ok: true, data: { id: 'm1', seq: 1 } })
      }
    }
  })

  try {
    const received: ChatEvent[] = []
    host.adapter.orca.plugin.on('chat', ev => received.push(ev))
    await host.adapter.ready
    await new Promise(r => setTimeout(r, 30))

    assert.equal(host.adapter.getDiagnostics().subscribed, false)
    assert.equal(host.adapter.getDiagnostics().deliveryMode, 'longpoll')
    assert.ok(parkedLongPoll, 'Expected active long-poll request parked on host')

    // Deliver event via parked long-poll -> must arrive immediately
    parkedLongPoll!([{ event: 'state', data: 'connected' }], 1)
    await new Promise(r => setTimeout(r, 20))
    assert.deepEqual(received, [{ event: 'state', data: 'connected' }])
    assert.equal(host.adapter.getDiagnostics().eventCursor, 1)

    // Isolated iframe without localStorage must read & write server-backed UI preferences
    assert.equal(await host.adapter.orca.storage.get('chat:botCollapseEnabled'), false)
    await host.adapter.orca.storage.set('chat:sidebarCollapsed', true)
    await new Promise(r => setTimeout(r, 20))
    assert.equal(sharedServerPrefs.get('chat:sidebarCollapsed'), true)

    // Fire 5 slow image downloads + 1 interactive sendMessage while long-poll is also parked:
    // Total concurrent `tools/call` on host must NEVER exceed 4 (1 long-poll + 3 semaphore slots),
    // and interactive `sendMessage` (priority 0) must overtake queued image downloads (priority 2)!
    const imgPromises = ['1', '2', '3', '4', '5'].map(n =>
      host.adapter.orca.plugin.request('chat.getImageData', { mediaId: n, offset: 0 }),
    )
    await new Promise(r => setTimeout(r, 10))
    assert.equal(deferredMedia.length, 3, 'At most 3 media calls may run concurrently alongside 1 long-poll')
    assert.ok(peakInFlightOnHost <= 4, `Expected <= 4 concurrent tools/call, saw ${peakInFlightOnHost}`)

    const sendPromise = host.adapter.orca.plugin.request('chat.sendMessage', {
      convId: 'c1',
      payload: { type: 'text', content: 'hi' },
    })

    // Release one media slot -> high-priority sendMessage must run BEFORE queued image:4 and image:5!
    deferredMedia.shift()!()
    await sendPromise
    while (deferredMedia.length) {
      deferredMedia.shift()!()
      await new Promise(r => setTimeout(r, 5))
    }
    await Promise.all(imgPromises)

    assert.ok(peakInFlightOnHost <= 4, `Peak concurrent tools/call (${peakInFlightOnHost}) exceeded Antigravity cap of 4`)
    assert.equal(executionOrder.indexOf('sendMessage'), 3, `Expected sendMessage right after first 3 images: ${executionOrder.join(',')}`)
  } finally {
    parkedLongPoll?.([], 1)
    host.adapter.dispose()
  }
})
