import { fileURLToPath } from 'node:url'
import type { JsonValue } from 'orca'
import type { PuresoftUserClient, UserClientOptions } from '../vendor/chat-core/sdk/user.ts'
import { DirectChatBackend, type ChatBackend } from './broker.ts'
import type { ChatEventQueue } from './event-queue.ts'
import type { SecureDataStore } from './secure-store.ts'
import {
  AGY_UI_EXTENSION_ID,
  CHAT_METHODS,
  EVENTS_RESOURCE_URI,
  GET_BROKER_INFO_TOOL,
  MCP_APPS_EXTENSION_ID,
  OPEN_CHAT_TOOL,
  PANEL_TITLE,
  PLUGIN_NAME,
  PLUGIN_VERSION,
  POLL_EVENTS_TOOL,
  PROBE_PUSH_TOOL,
  SERVER_NAME,
  SET_VISIBILITY_TOOL,
  UI_RESOURCE_MIME,
  UI_RESOURCE_URI,
  UI_STORAGE_TOOL,
  fromMcpToolName,
  toMcpToolName,
  type JsonRpcError,
  type JsonRpcMessage,
  type JsonRpcNotification,
  type JsonRpcRequest,
  type JsonRpcSuccess,
  type PollEventsResult,
  type ToolEnvelope,
  type UiStorageAction,
} from './types.ts'

export interface WorkspaceContext {
  displayName?: string
  branch?: string
}

export interface McpChatServerOptions {
  backend?: ChatBackend
  store?: SecureDataStore
  loadAppHtml: () => Promise<string> | string
  sendNotification: (notification: JsonRpcNotification) => void
  sendClientRequest?: (method: string, params?: Record<string, unknown>, timeoutMs?: number) => Promise<unknown>
  readWorkspaceContext?: (rootPathHint?: string) => Promise<WorkspaceContext | null>
  createUserClient?: (options: UserClientOptions) => PuresoftUserClient
  log?: (message: string) => void
  eventCoalesceMs?: number
}

const DEFAULT_MCP_PROTOCOL_VERSION = '2025-11-25'
const MAX_LONG_POLL_WAIT_MS = 15_000

function jsonRpcOk(id: string | number, result: unknown): JsonRpcSuccess {
  return { jsonrpc: '2.0', id, result }
}

function jsonRpcError(id: string | number | null, code: number, message: string, data?: unknown): JsonRpcError {
  return {
    jsonrpc: '2.0',
    id,
    error: data === undefined ? { code, message } : { code, message, data },
  }
}

function toolResult(envelope: ToolEnvelope, isError = false) {
  return {
    ...(isError ? { isError: true } : {}),
    content: [{ type: 'text', text: JSON.stringify(envelope) }],
  }
}

interface LongPollWaiter {
  wake: (updated: boolean) => void
  timer: ReturnType<typeof setTimeout>
}

export class McpChatServer {
  private readonly backend: ChatBackend
  private readonly directBackend?: DirectChatBackend
  private readonly loadAppHtml: () => Promise<string> | string
  private readonly sendNotification: (notification: JsonRpcNotification) => void
  private readonly sendClientRequest?: (method: string, params?: Record<string, unknown>, timeoutMs?: number) => Promise<unknown>
  private readonly readWorkspaceContext?: (rootPathHint?: string) => Promise<WorkspaceContext | null>
  private readonly log: (message: string) => void
  private readonly waiters = new Set<LongPollWaiter>()
  private unsubscribeEvents?: () => Promise<void>
  private resourceSubscribed = false
  private clientSupportsUi = true
  private clientSupportsRoots = false
  private cachedRootPath?: string | null
  private waitersAborted = false
  private closed = false

  constructor(options: McpChatServerOptions) {
    this.loadAppHtml = options.loadAppHtml
    this.sendNotification = options.sendNotification
    this.sendClientRequest = options.sendClientRequest
    this.readWorkspaceContext = options.readWorkspaceContext
    this.log = options.log ?? (() => {})

    if (options.backend) {
      this.backend = options.backend
      if (options.backend instanceof DirectChatBackend) {
        this.directBackend = options.backend
      }
    } else if (options.store) {
      const direct = new DirectChatBackend({
        store: options.store,
        createUserClient: options.createUserClient,
        readWorkspaceContext: () => this.resolveWorkspaceContext(),
        eventCoalesceMs: options.eventCoalesceMs ?? 16,
        log: this.log,
      })
      this.backend = direct
      this.directBackend = direct
    } else {
      throw new Error('McpChatServer requires either backend or store')
    }
  }

  get eventQueue(): ChatEventQueue {
    if (!this.directBackend) {
      throw new Error('eventQueue is only directly accessible in direct backend mode')
    }
    return this.directBackend.eventQueue
  }

  abortWaiters(): void {
    this.waitersAborted = true
    this.flushWaiters(false)
  }

  private flushWaiters(updated: boolean): void {
    for (const waiter of this.waiters) {
      clearTimeout(waiter.timer)
      waiter.wake(updated)
    }
    this.waiters.clear()
  }

  async close(): Promise<void> {
    if (this.closed) return
    this.closed = true
    this.abortWaiters()
    this.resourceSubscribed = false
    if (this.unsubscribeEvents) {
      const unsub = this.unsubscribeEvents
      this.unsubscribeEvents = undefined
      await unsub().catch(() => {})
    }
    await this.backend.close()
  }

  private async ensureBackendListener(): Promise<void> {
    if (this.unsubscribeEvents || this.closed) return
    this.unsubscribeEvents = await this.backend.subscribeEvents(() => {
      if (this.closed) return
      this.flushWaiters(true)
      if (this.resourceSubscribed) {
        this.sendNotification({
          jsonrpc: '2.0',
          method: 'notifications/resources/updated',
          params: { uri: EVENTS_RESOURCE_URI },
        })
      }
    })
  }

  private async maybeDropBackendListener(): Promise<void> {
    if (this.resourceSubscribed || this.waiters.size > 0 || !this.unsubscribeEvents) return
    const unsub = this.unsubscribeEvents
    this.unsubscribeEvents = undefined
    await unsub().catch(() => {})
  }

  private waitForUpdate(waitMs: number): Promise<boolean> {
    if (this.closed || this.waitersAborted || waitMs <= 0) {
      return Promise.resolve(false)
    }
    return new Promise<boolean>(resolveFn => {
      const waiter: LongPollWaiter = {
        wake: updated => {
          this.waiters.delete(waiter)
          resolveFn(updated)
        },
        timer: setTimeout(() => {
          this.waiters.delete(waiter)
          resolveFn(false)
        }, waitMs),
      }
      waiter.timer.unref?.()
      this.waiters.add(waiter)
    })
  }

  private async pollWithOptionalWait(
    afterSeq: number,
    epoch: string | undefined,
    waitMs: number,
  ): Promise<PollEventsResult> {
    const initial = await this.backend.pollEvents(afterSeq, epoch)
    if (initial.reset || initial.events.length > 0 || waitMs <= 0 || this.closed || this.waitersAborted) {
      return initial
    }

    await this.ensureBackendListener()
    try {
      // Re-check after subscribing so no event emitted during setup is missed.
      const rechecked = await this.backend.pollEvents(afterSeq, epoch)
      if (rechecked.reset || rechecked.events.length > 0 || this.closed || this.waitersAborted) {
        return rechecked
      }
      const updated = await this.waitForUpdate(waitMs)
      if (!updated || this.closed) return rechecked
      return await this.backend.pollEvents(afterSeq, epoch)
    } finally {
      await this.maybeDropBackendListener()
    }
  }

  private async resolveClientRootPath(): Promise<string | undefined> {
    if (!this.clientSupportsRoots || !this.sendClientRequest) return undefined
    if (this.cachedRootPath !== undefined) return this.cachedRootPath ?? undefined
    try {
      const raw = await this.sendClientRequest('roots/list', {}, 1_500)
      const roots = (raw && typeof raw === 'object' && Array.isArray((raw as { roots?: unknown }).roots))
        ? (raw as { roots: Array<{ uri?: unknown }> }).roots
        : []
      for (const entry of roots) {
        if (typeof entry?.uri === 'string' && entry.uri.startsWith('file://')) {
          try {
            const fsPath = fileURLToPath(entry.uri)
            this.cachedRootPath = fsPath
            return fsPath
          } catch {
            // Try next root URI.
          }
        }
      }
      this.cachedRootPath = null
    } catch {
      // Client timed out or rejected roots/list; fall back cleanly.
    }
    return undefined
  }

  private async resolveWorkspaceContext(): Promise<WorkspaceContext | null> {
    if (!this.readWorkspaceContext) return null
    const rootHint = await this.resolveClientRootPath()
    return this.readWorkspaceContext(rootHint)
  }

  async handleMessage(raw: unknown): Promise<JsonRpcSuccess | JsonRpcError | null> {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      return jsonRpcError(null, -32600, 'Invalid Request')
    }
    const msg = raw as Partial<JsonRpcRequest>
    if (msg.jsonrpc !== '2.0' || typeof msg.method !== 'string') {
      return jsonRpcError(msg.id ?? null, -32600, 'Invalid JSON-RPC 2.0 message')
    }
    // Notifications have no id and expect no reply.
    if (msg.id === undefined || msg.id === null) {
      if (msg.method === 'notifications/roots/list_changed') {
        this.cachedRootPath = undefined
      }
      return null
    }
    const id = msg.id
    const params = (msg.params && typeof msg.params === 'object' && !Array.isArray(msg.params))
      ? msg.params as Record<string, unknown>
      : {}

    try {
      switch (msg.method) {
        case 'initialize': {
          const requestedVersion = typeof params.protocolVersion === 'string' && params.protocolVersion.trim()
            ? params.protocolVersion
            : DEFAULT_MCP_PROTOCOL_VERSION

          if (params.capabilities && typeof params.capabilities === 'object' && !Array.isArray(params.capabilities)) {
            const caps = params.capabilities as Record<string, unknown>
            this.clientSupportsRoots = Boolean(caps.roots && typeof caps.roots === 'object')
            const extensions = (caps.extensions && typeof caps.extensions === 'object' && !Array.isArray(caps.extensions))
              ? caps.extensions as Record<string, unknown>
              : undefined
            this.clientSupportsUi = Boolean(extensions && extensions[MCP_APPS_EXTENSION_ID])
          } else {
            this.clientSupportsUi = true
          }

          return jsonRpcOk(id, {
            protocolVersion: requestedVersion,
            capabilities: {
              tools: {},
              resources: { subscribe: true },
            },
            serverInfo: {
              name: SERVER_NAME,
              version: PLUGIN_VERSION,
            },
          })
        }

        case 'ping':
          return jsonRpcOk(id, {})

        case 'resources/list':
          return jsonRpcOk(id, {
            resources: [
              {
                uri: UI_RESOURCE_URI,
                name: 'Puresoft Chat UI',
                description: 'Puresoft Chat MCP App panel for Google Antigravity',
                mimeType: UI_RESOURCE_MIME,
              },
              {
                uri: EVENTS_RESOURCE_URI,
                name: 'Puresoft Chat Events',
                description: 'Incremental real-time Puresoft Chat event stream',
                mimeType: 'application/json',
              },
            ],
          })

        case 'resources/templates/list':
          return jsonRpcOk(id, { resourceTemplates: [] })

        case 'resources/read': {
          const uri = typeof params.uri === 'string' ? params.uri : ''
          if (uri === UI_RESOURCE_URI) {
            const html = await this.loadAppHtml()
            return jsonRpcOk(id, {
              contents: [
                {
                  uri: UI_RESOURCE_URI,
                  mimeType: UI_RESOURCE_MIME,
                  text: html,
                  _meta: {
                    ui: {
                      prefersBorder: false,
                      permissions: {
                        clipboardWrite: {},
                      },
                    },
                  },
                },
              ],
            })
          }
          if (uri === EVENTS_RESOURCE_URI) {
            const polled = await this.backend.pollEvents(0)
            return jsonRpcOk(id, {
              contents: [
                {
                  uri: EVENTS_RESOURCE_URI,
                  mimeType: 'application/json',
                  text: JSON.stringify(polled),
                },
              ],
            })
          }
          return jsonRpcError(id, -32002, `Resource not found: ${uri}`)
        }

        case 'resources/subscribe': {
          const uri = typeof params.uri === 'string' ? params.uri : ''
          if (uri !== EVENTS_RESOURCE_URI) {
            return jsonRpcError(id, -32002, `Unsupported subscription URI: ${uri}`)
          }
          this.resourceSubscribed = true
          await this.ensureBackendListener()
          return jsonRpcOk(id, {})
        }

        case 'resources/unsubscribe': {
          const uri = typeof params.uri === 'string' ? params.uri : ''
          if (uri === EVENTS_RESOURCE_URI) {
            this.resourceSubscribed = false
            await this.maybeDropBackendListener()
            await this.backend.setVisibility(false).catch(() => {})
          }
          return jsonRpcOk(id, {})
        }

        case 'tools/list': {
          const openChatTool: Record<string, unknown> = {
            name: OPEN_CHAT_TOOL,
            title: PANEL_TITLE,
            description:
              '打开 Puresoft 面板（Antigravity 右侧边栏或 Plugins 全屏视图），收发私聊和群聊消息、图片、视频与表情包。登录请在打开的面板中输入 Personal Key（psc_...），切勿在对话中询问或发送密钥。',
            inputSchema: {
              type: 'object',
              properties: {},
              additionalProperties: false,
            },
          }

          if (this.clientSupportsUi) {
            openChatTool._meta = {
              ui: {
                resourceUri: UI_RESOURCE_URI,
              },
              [AGY_UI_EXTENSION_ID]: {
                entrypoints: [
                  {
                    type: 'aux_pane',
                    title: PANEL_TITLE,
                    tabKey: 'resourceUri',
                    hideFloatingComposer: true,
                  },
                  {
                    type: 'global',
                    title: PANEL_TITLE,
                  },
                ],
              },
            }
          }

          if (!this.clientSupportsUi) {
            // Non-UI MCP clients (such as `agy` CLI) ignore _meta.ui.visibility, so keep internal
            // iframe RPC tools off the model tool list on text-only surfaces.
            return jsonRpcOk(id, { tools: [openChatTool] })
          }

          const tools = [
            openChatTool,
            ...CHAT_METHODS.map(method => ({
              name: toMcpToolName(method),
              description: `Internal Puresoft Chat MCP App UI RPC (${method})`,
              inputSchema: { type: 'object', additionalProperties: true },
              _meta: { ui: { visibility: ['app'] } },
            })),
            {
              name: POLL_EVENTS_TOOL,
              description: 'Drain or long-poll incremental Puresoft Chat events since cursor',
              inputSchema: {
                type: 'object',
                properties: {
                  afterSeq: { type: 'number', minimum: 0 },
                  epoch: { type: 'string' },
                  waitMs: { type: 'number', minimum: 0, maximum: MAX_LONG_POLL_WAIT_MS },
                },
                additionalProperties: false,
              },
              _meta: { ui: { visibility: ['app'] } },
            },
            {
              name: SET_VISIBILITY_TOOL,
              description: 'Report Puresoft Chat panel visibility to local broker for background notification suppression',
              inputSchema: {
                type: 'object',
                properties: {
                  visible: { type: 'boolean' },
                  activeConversationId: { type: 'string' },
                },
                required: ['visible'],
                additionalProperties: false,
              },
              _meta: { ui: { visibility: ['app'] } },
            },
            {
              name: GET_BROKER_INFO_TOOL,
              description: 'Inspect local Puresoft Chat broker status and shared instance identity',
              inputSchema: { type: 'object', additionalProperties: false },
              _meta: { ui: { visibility: ['app'] } },
            },
            {
              name: PROBE_PUSH_TOOL,
              description: 'Emit a benign state event on the local broker to verify end-to-end event delivery',
              inputSchema: { type: 'object', additionalProperties: false },
              _meta: { ui: { visibility: ['app'] } },
            },
            {
              name: UI_STORAGE_TOOL,
              description: 'Persist UI panel preferences in the shared local data directory across isolated iframe views',
              inputSchema: {
                type: 'object',
                properties: {
                  action: { type: 'string', enum: ['get', 'set', 'delete'] },
                  key: { type: 'string' },
                  value: {},
                },
                required: ['action', 'key'],
                additionalProperties: false,
              },
              _meta: { ui: { visibility: ['app'] } },
            },
          ]
          return jsonRpcOk(id, { tools })
        }

        case 'tools/call': {
          const name = typeof params.name === 'string' ? params.name : ''
          const args = params.arguments && typeof params.arguments === 'object' && !Array.isArray(params.arguments)
            ? params.arguments as Record<string, unknown>
            : {}

          if (name === OPEN_CHAT_TOOL) {
            try {
              const info = await this.backend.getBrokerInfo()
              const statusSummary = info.signedIn
                ? `Puresoft 面板已就绪（已登录，连接状态：${info.wsState}，运行模式：${info.mode}）。请在 Google Antigravity 右侧边栏（+ 菜单 → ${PANEL_TITLE}）或左侧栏 Plugins 全屏视图中使用。`
                : `Puresoft 面板已就绪（当前未登录）。请在 Google Antigravity 右侧边栏或 Plugins 全屏视图的「${PANEL_TITLE}」面板输入框中粘贴 Personal Key（psc_...）登录，请勿将密钥发送到聊天对话中。`
              return jsonRpcOk(id, {
                content: [{ type: 'text', text: statusSummary }],
                structuredContent: {
                  ok: true,
                  plugin: PLUGIN_NAME,
                  title: PANEL_TITLE,
                  signedIn: info.signedIn,
                  wsState: info.wsState,
                  mode: info.mode,
                },
              })
            } catch (error) {
              return jsonRpcOk(id, {
                isError: true,
                content: [{
                  type: 'text',
                  text: `无法连接本地 Puresoft Chat 服务：${error instanceof Error ? error.message : String(error)}`,
                }],
              })
            }
          }

          if (name === POLL_EVENTS_TOOL) {
            const afterSeq = typeof args.afterSeq === 'number' && Number.isSafeInteger(args.afterSeq) && args.afterSeq >= 0
              ? args.afterSeq
              : 0
            const epoch = typeof args.epoch === 'string' ? args.epoch : undefined
            const rawWait = typeof args.waitMs === 'number' && Number.isFinite(args.waitMs) && args.waitMs > 0
              ? Math.min(MAX_LONG_POLL_WAIT_MS, Math.floor(args.waitMs))
              : 0
            try {
              const data = await this.pollWithOptionalWait(afterSeq, epoch, rawWait)
              return jsonRpcOk(id, toolResult({ ok: true, data }))
            } catch (error) {
              return jsonRpcOk(id, toolResult(toErrorEnvelope(error), true))
            }
          }

          if (name === SET_VISIBILITY_TOOL) {
            const visible = Boolean(args.visible)
            const activeConversationId = typeof args.activeConversationId === 'string'
              ? args.activeConversationId
              : undefined
            try {
              await this.backend.setVisibility(visible, activeConversationId)
              return jsonRpcOk(id, toolResult({ ok: true, data: { visible } }))
            } catch (error) {
              return jsonRpcOk(id, toolResult(toErrorEnvelope(error), true))
            }
          }

          if (name === GET_BROKER_INFO_TOOL) {
            try {
              const info = await this.backend.getBrokerInfo()
              return jsonRpcOk(id, toolResult({ ok: true, data: info }))
            } catch (error) {
              return jsonRpcOk(id, toolResult(toErrorEnvelope(error), true))
            }
          }

          if (name === PROBE_PUSH_TOOL) {
            try {
              const res = await this.backend.probePush()
              return jsonRpcOk(id, toolResult({ ok: true, data: res }))
            } catch (error) {
              return jsonRpcOk(id, toolResult(toErrorEnvelope(error), true))
            }
          }

          if (name === UI_STORAGE_TOOL) {
            const action = args.action as UiStorageAction
            const key = typeof args.key === 'string' ? args.key : ''
            const value = args.value as JsonValue | undefined
            if (action !== 'get' && action !== 'set' && action !== 'delete') {
              return jsonRpcOk(id, toolResult({ ok: false, error: 'Invalid uiStorage action' }, true))
            }
            try {
              const res = await this.backend.uiStorage(action, key, value)
              return jsonRpcOk(id, toolResult({ ok: true, data: res }))
            } catch (error) {
              return jsonRpcOk(id, toolResult(toErrorEnvelope(error), true))
            }
          }

          const method = fromMcpToolName(name)
          if (!method) {
            return jsonRpcError(id, -32601, `Unknown tool: ${name}`)
          }

          if (method === 'chat.getWorkspaceContext') {
            try {
              const ctx = await this.resolveWorkspaceContext()
              const formatted = ctx ? [ctx.displayName, ctx.branch].filter(Boolean).join(' / ') : ''
              return jsonRpcOk(id, toolResult({ ok: true, data: formatted }))
            } catch (error) {
              return jsonRpcOk(id, toolResult(toErrorEnvelope(error), true))
            }
          }

          try {
            const result = await this.backend.invoke(method, args)
            return jsonRpcOk(id, toolResult({ ok: true, data: result === undefined ? null : result }))
          } catch (error) {
            return jsonRpcOk(id, toolResult(toErrorEnvelope(error), true))
          }
        }

        case 'prompts/list':
          return jsonRpcOk(id, { prompts: [] })

        default:
          return jsonRpcError(id, -32601, `Method not found: ${msg.method}`)
      }
    } catch (error) {
      return jsonRpcError(id, -32603, error instanceof Error ? error.message : String(error))
    }
  }
}

function toErrorEnvelope(error: unknown): ToolEnvelope {
  const err = error as { message?: string; code?: string; retryAfterMs?: number }
  return {
    ok: false,
    error: err instanceof Error ? err.message : String(err?.message ?? error),
    ...(typeof err?.code === 'string' ? { code: err.code } : {}),
    ...(typeof err?.retryAfterMs === 'number' ? { retryAfterMs: err.retryAfterMs } : {}),
  }
}

export function serializeJsonRpcLine(message: JsonRpcMessage): string {
  return JSON.stringify(message) + '\n'
}
