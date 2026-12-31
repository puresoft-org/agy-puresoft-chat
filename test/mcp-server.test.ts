import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import { test } from 'node:test'
import { pathToFileURL } from 'node:url'
import { McpChatServer } from '../src/mcp-server.ts'
import { SecureDataStore } from '../src/secure-store.ts'
import {
  AGY_UI_EXTENSION_ID,
  CHAT_METHODS,
  EVENTS_RESOURCE_URI,
  GET_BROKER_INFO_TOOL,
  INTERNAL_APP_TOOLS,
  MCP_APPS_EXTENSION_ID,
  OPEN_CHAT_TOOL,
  PANEL_TITLE,
  POLL_EVENTS_TOOL,
  PROBE_PUSH_TOOL,
  SET_VISIBILITY_TOOL,
  UI_RESOURCE_MIME,
  UI_RESOURCE_URI,
  UI_STORAGE_TOOL,
  toMcpToolName,
  type JsonRpcNotification,
  type JsonRpcSuccess,
} from '../src/types.ts'

async function createTestServer(customOpts?: {
  sendClientRequest?: (method: string, params?: Record<string, unknown>, timeoutMs?: number) => Promise<unknown>
  readWorkspaceContext?: (rootHint?: string) => Promise<{ displayName?: string; branch?: string } | null>
}) {
  const dir = await mkdtemp(join(tmpdir(), 'puresoft-agy-mcp-'))
  const notifications: JsonRpcNotification[] = []
  const store = new SecureDataStore({
    dataDir: dir,
    cipher: false,
    hardenAcl: async () => {},
  })
  const server = new McpChatServer({
    store,
    loadAppHtml: () => '<!doctype html><html><body>puresoft-chat-agy-test</body></html>',
    sendNotification: note => notifications.push(note),
    sendClientRequest: customOpts?.sendClientRequest,
    readWorkspaceContext: customOpts?.readWorkspaceContext ?? (async () => ({ displayName: 'puresoft-chat', branch: 'main' })),
    eventCoalesceMs: 0,
  })
  return {
    dir,
    server,
    notifications,
    cleanup: async () => {
      await server.close()
      await rm(dir, { recursive: true, force: true })
    },
  }
}

test('MCP server exposes Antigravity aux_pane + global entrypoints to UI hosts and hides app-only tools on CLI hosts', async () => {
  const { server, cleanup } = await createTestServer()
  try {
    const init = await server.handleMessage({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: {
        protocolVersion: '2025-11-25',
        capabilities: {
          extensions: {
            [MCP_APPS_EXTENSION_ID]: { mimeTypes: [UI_RESOURCE_MIME] },
            [AGY_UI_EXTENSION_ID]: { entrypoints: ['aux_pane', 'global', 'file'], tabKeys: ['resourceUri'] },
          },
        },
      },
    }) as JsonRpcSuccess
    assert.equal(init.id, 1)
    const initResult = init.result as { capabilities: { resources: { subscribe: boolean }; tools: object } }
    assert.equal(initResult.capabilities.resources.subscribe, true)

    const toolsRes = await server.handleMessage({ jsonrpc: '2.0', id: 2, method: 'tools/list' }) as JsonRpcSuccess
    const { tools } = toolsRes.result as {
      tools: Array<{
        name: string
        _meta?: {
          ui?: { resourceUri?: string; visibility?: string[] }
          [AGY_UI_EXTENSION_ID]?: { entrypoints?: Array<{ type: string; title?: string; tabKey?: string; hideFloatingComposer?: boolean }> }
        }
      }>
    }
    assert.equal(tools.length, 1 + CHAT_METHODS.length + INTERNAL_APP_TOOLS.length)

    const openTool = tools.find(t => t.name === OPEN_CHAT_TOOL)
    assert.ok(openTool, 'Expected open_chat entrypoint tool')
    assert.equal(openTool._meta?.ui?.resourceUri, UI_RESOURCE_URI)
    const entrypoints = openTool._meta?.[AGY_UI_EXTENSION_ID]?.entrypoints ?? []
    assert.deepEqual(entrypoints, [
      { type: 'aux_pane', title: PANEL_TITLE, tabKey: 'resourceUri', hideFloatingComposer: true },
      { type: 'global', title: PANEL_TITLE },
    ])

    for (const tool of tools.filter(t => t.name !== OPEN_CHAT_TOOL)) {
      assert.match(tool.name, /^[a-zA-Z0-9_-]+$/)
      assert.deepEqual(tool._meta?.ui?.visibility, ['app'], `tool ${tool.name} must be app-only`)
    }

    const uiRead = await server.handleMessage({
      jsonrpc: '2.0',
      id: 4,
      method: 'resources/read',
      params: { uri: UI_RESOURCE_URI },
    }) as JsonRpcSuccess
    const content = (uiRead.result as {
      contents: Array<{ uri: string; mimeType: string; text: string; _meta?: { ui?: { prefersBorder?: boolean; permissions?: Record<string, object> } } }>
    }).contents[0]
    assert.equal(content.uri, UI_RESOURCE_URI)
    assert.equal(content.mimeType, UI_RESOURCE_MIME)
    assert.ok(content.text.includes('puresoft-chat-agy-test'))
    assert.equal(content._meta?.ui?.prefersBorder, false)
    assert.deepEqual(content._meta?.ui?.permissions, { clipboardWrite: {} })

    // Re-initializing as a text-only client (such as `agy` CLI without io.modelcontextprotocol/ui)
    // must hide internal `visibility: ["app"]` helpers from tools/list.
    await server.handleMessage({
      jsonrpc: '2.0',
      id: 5,
      method: 'initialize',
      params: {
        protocolVersion: '2025-11-25',
        capabilities: {},
      },
    })
    const cliToolsRes = await server.handleMessage({ jsonrpc: '2.0', id: 6, method: 'tools/list' }) as JsonRpcSuccess
    const cliTools = (cliToolsRes.result as { tools: Array<{ name: string; _meta?: unknown }> }).tools
    assert.equal(cliTools.length, 1)
    assert.equal(cliTools[0].name, OPEN_CHAT_TOOL)
    assert.equal(cliTools[0]._meta, undefined)
  } finally {
    await cleanup()
  }
})

test('MCP server executes open_chat, uiStorage, roots/list workspace discovery, and wraps errors cleanly', async () => {
  let currentRootUri = ''
  const { dir, server, cleanup } = await createTestServer({
    sendClientRequest: async method => {
      assert.equal(method, 'roots/list')
      return { roots: currentRootUri ? [{ uri: currentRootUri, name: 'ws' }] : [] }
    },
    readWorkspaceContext: async rootHint => (rootHint ? { displayName: basename(rootHint), branch: 'feat/agy' } : null),
  })
  try {
    currentRootUri = pathToFileURL(dir).href
    await server.handleMessage({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: {
        protocolVersion: '2025-11-25',
        capabilities: { roots: { listChanged: true } },
      },
    })

    const openRes = await server.handleMessage({
      jsonrpc: '2.0',
      id: 2,
      method: 'tools/call',
      params: { name: OPEN_CHAT_TOOL, arguments: {} },
    }) as JsonRpcSuccess
    const openData = openRes.result as { content: Array<{ text: string }>; structuredContent: { ok: boolean; signedIn: boolean } }
    assert.equal(openData.structuredContent.ok, true)
    assert.equal(openData.structuredContent.signedIn, false)
    assert.ok(openData.content[0].text.includes('Personal Key'))

    const wsCtx = await server.handleMessage({
      jsonrpc: '2.0',
      id: 3,
      method: 'tools/call',
      params: { name: toMcpToolName('chat.getWorkspaceContext'), arguments: {} },
    }) as JsonRpcSuccess
    const wsPayload = JSON.parse((wsCtx.result as { content: Array<{ text: string }> }).content[0].text)
    assert.equal(wsPayload.ok, true)
    assert.equal(wsPayload.data, `${basename(dir)} / feat/agy`)

    // UI storage persistence round-trip
    await server.handleMessage({
      jsonrpc: '2.0',
      id: 4,
      method: 'tools/call',
      params: { name: UI_STORAGE_TOOL, arguments: { action: 'set', key: 'chat:inlineImages', value: true } },
    })
    const gotPref = await server.handleMessage({
      jsonrpc: '2.0',
      id: 5,
      method: 'tools/call',
      params: { name: UI_STORAGE_TOOL, arguments: { action: 'get', key: 'chat:inlineImages' } },
    }) as JsonRpcSuccess
    assert.deepEqual(JSON.parse((gotPref.result as { content: Array<{ text: string }> }).content[0].text), {
      ok: true,
      data: { found: true, value: true },
    })
    await server.handleMessage({
      jsonrpc: '2.0',
      id: 6,
      method: 'tools/call',
      params: { name: UI_STORAGE_TOOL, arguments: { action: 'delete', key: 'chat:inlineImages' } },
    })
    const afterDel = await server.handleMessage({
      jsonrpc: '2.0',
      id: 7,
      method: 'tools/call',
      params: { name: UI_STORAGE_TOOL, arguments: { action: 'get', key: 'chat:inlineImages' } },
    }) as JsonRpcSuccess
    assert.deepEqual(JSON.parse((afterDel.result as { content: Array<{ text: string }> }).content[0].text), {
      ok: true,
      data: { found: false },
    })

    const vis = await server.handleMessage({
      jsonrpc: '2.0',
      id: 8,
      method: 'tools/call',
      params: { name: SET_VISIBILITY_TOOL, arguments: { visible: true } },
    }) as JsonRpcSuccess
    assert.deepEqual(JSON.parse((vis.result as { content: Array<{ text: string }> }).content[0].text), {
      ok: true,
      data: { visible: true },
    })

    const info = await server.handleMessage({
      jsonrpc: '2.0',
      id: 9,
      method: 'tools/call',
      params: { name: GET_BROKER_INFO_TOOL, arguments: {} },
    }) as JsonRpcSuccess
    const infoPayload = JSON.parse((info.result as { content: Array<{ text: string }> }).content[0].text)
    assert.equal(infoPayload.ok, true)
    assert.equal(infoPayload.data.visibleClientCount, 1)

    const badLogin = await server.handleMessage({
      jsonrpc: '2.0',
      id: 10,
      method: 'tools/call',
      params: { name: toMcpToolName('chat.loginKey'), arguments: { accessKey: 'invalid-key' } },
    }) as JsonRpcSuccess
    const badResult = badLogin.result as { isError?: boolean; content: Array<{ text: string }> }
    assert.equal(badResult.isError, true)
    assert.match(JSON.parse(badResult.content[0].text).error, /Personal Key/)
  } finally {
    await cleanup()
  }
})

test('MCP server supports both resources/subscribe push and low-latency waitMs long-polling without leaking notifications', async () => {
  const { server, notifications, cleanup } = await createTestServer()
  try {
    // Long-poll WITHOUT resources/subscribe must wake immediately on event push AND emit 0 resource notifications
    const started = Date.now()
    const longPoll = server.handleMessage({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name: POLL_EVENTS_TOOL, arguments: { afterSeq: 0, waitMs: 5_000 } },
    }) as Promise<JsonRpcSuccess>

    await new Promise(r => setTimeout(r, 40))
    server.eventQueue.push({ event: 'state', data: 'connecting' })
    const longPollRes = await longPoll
    assert.ok(Date.now() - started < 1_500, 'long-poll must wake up immediately when an event arrives')
    const lpData = JSON.parse((longPollRes.result as { content: Array<{ text: string }> }).content[0].text).data
    assert.equal(lpData.cursor, 1)
    assert.equal(lpData.events.length, 1)
    assert.equal(notifications.length, 0, 'long-poll without resources/subscribe must not emit notifications/resources/updated')

    // Now test explicit resources/subscribe push + stale cursor/epoch reset
    await server.handleMessage({
      jsonrpc: '2.0',
      id: 2,
      method: 'resources/subscribe',
      params: { uri: EVENTS_RESOURCE_URI },
    })
    const probe = await server.handleMessage({
      jsonrpc: '2.0',
      id: 3,
      method: 'tools/call',
      params: { name: PROBE_PUSH_TOOL, arguments: {} },
    }) as JsonRpcSuccess
    const probeData = JSON.parse((probe.result as { content: Array<{ text: string }> }).content[0].text)
    assert.equal(probeData.data.cursor, 2)
    assert.equal(notifications.length, 1)
    assert.equal(notifications[0].method, 'notifications/resources/updated')

    const wrongEpochPoll = await server.handleMessage({
      jsonrpc: '2.0',
      id: 4,
      method: 'tools/call',
      params: { name: POLL_EVENTS_TOOL, arguments: { afterSeq: 1, epoch: 'stale-epoch' } },
    }) as JsonRpcSuccess
    assert.equal(JSON.parse((wrongEpochPoll.result as { content: Array<{ text: string }> }).content[0].text).data.reset, true)

    await server.handleMessage({
      jsonrpc: '2.0',
      id: 5,
      method: 'resources/unsubscribe',
      params: { uri: EVENTS_RESOURCE_URI },
    })
    server.eventQueue.push({ event: 'signedOut', data: null })
    assert.equal(notifications.length, 1)
  } finally {
    await cleanup()
  }
})
