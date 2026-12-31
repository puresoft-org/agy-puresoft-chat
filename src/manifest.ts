import {
  PLUGIN_DISPLAY_NAME,
  PLUGIN_NAME,
  PLUGIN_SCHEMA_URL,
  PLUGIN_VERSION,
  SERVER_NAME,
} from './types.ts'

export interface PluginAuthor {
  name: string
  email?: string
  url?: string
}

export interface AntigravityPluginManifest {
  $schema: string
  name: string
  displayName: string
  version: string
  description: string
  logo: string
  suggestedPrompts: string[]
  author: PluginAuthor
  homepage: string
  repository: string
  license: string
  keywords: string[]
}

export interface AntigravityMcpServerConfig {
  command: string
  args: string[]
  env?: Record<string, string>
}

export interface AntigravityMcpConfig {
  mcpServers: Record<string, AntigravityMcpServerConfig>
}

const ALLOWED_PLUGIN_MANIFEST_KEYS = new Set([
  '$schema',
  'name',
  'displayName',
  'description',
  'version',
  'disabled',
  'logo',
  'suggestedPrompts',
  'skills',
  'author',
  'homepage',
  'repository',
  'license',
  'keywords',
  'extensions',
])

const DISALLOWED_BRAND_PREFIX = /^(antigravity|gemini|claude|cursor)\b/i

export function createPluginManifest(): AntigravityPluginManifest {
  return {
    $schema: PLUGIN_SCHEMA_URL,
    name: PLUGIN_NAME,
    displayName: PLUGIN_DISPLAY_NAME,
    version: PLUGIN_VERSION,
    description: '在 Google Antigravity 侧边栏或全屏视图收发 Puresoft 私聊与群聊消息、图文、视频和表情包，并在多个工作区之间共享登录状态。',
    logo: 'assets/logo.svg',
    suggestedPrompts: [
      '打开 Puresoft 侧边栏',
      '查看 Puresoft 本地共享进程和连接状态',
      '说明如何使用 Personal Key 登录并配置 Puresoft',
    ],
    author: {
      name: 'puresoft-org',
      url: 'https://github.com/puresoft-org',
    },
    homepage: 'https://github.com/puresoft-org/agy-puresoft-chat',
    repository: 'https://github.com/puresoft-org/agy-puresoft-chat',
    license: 'MIT',
    keywords: ['puresoft', 'chat', 'messaging', 'im', 'mcp-app'],
  }
}

export function createMcpConfig(): AntigravityMcpConfig {
  return {
    mcpServers: {
      [SERVER_NAME]: {
        command: 'node',
        args: [
          '${PLUGIN_ROOT}/bundle/server.js',
          '--data-dir',
          '${PLUGIN_DATA}',
        ],
      },
    },
  }
}

export function validatePluginManifest(manifest: unknown): string[] {
  const errors: string[] = []
  if (!manifest || typeof manifest !== 'object' || Array.isArray(manifest)) {
    return ['plugin.json must be a JSON object']
  }
  const m = manifest as Record<string, unknown>

  for (const key of Object.keys(m)) {
    if (!ALLOWED_PLUGIN_MANIFEST_KEYS.has(key)) {
      errors.push(`unknown top-level field in plugin.json: ${key}`)
    }
  }

  if (typeof m.name !== 'string' || !/^[a-z0-9]+(-[a-z0-9]+)*$/.test(m.name)) {
    errors.push('name must be lowercase kebab-case matching ^[a-z0-9]+(-[a-z0-9]+)*$')
  } else if (DISALLOWED_BRAND_PREFIX.test(m.name)) {
    errors.push('name must not start with Antigravity, Gemini, Claude, or Cursor')
  }

  if (typeof m.displayName !== 'string' || !m.displayName.trim()) {
    errors.push('displayName must be a non-empty string')
  } else if (DISALLOWED_BRAND_PREFIX.test(m.displayName.trim())) {
    errors.push('displayName must not start with Antigravity, Gemini, Claude, or Cursor')
  }

  if (typeof m.version !== 'string' || !/^\d+\.\d+\.\d+/.test(m.version)) {
    errors.push('version must be a valid semver string')
  }

  if (typeof m.description !== 'string' || !m.description.trim()) {
    errors.push('description must be a non-empty string')
  }

  if (m.logo !== undefined) {
    if (
      typeof m.logo !== 'string' ||
      /^https?:\/\//i.test(m.logo) ||
      m.logo.startsWith('/') ||
      /^[a-zA-Z]:[\\/]/.test(m.logo) ||
      !/\.(svg|png|jpg|jpeg|webp)$/i.test(m.logo)
    ) {
      errors.push('logo must be a relative path ending in .svg, .png, .jpg, .jpeg, or .webp')
    }
  }

  if (m.suggestedPrompts !== undefined) {
    if (
      !Array.isArray(m.suggestedPrompts) ||
      m.suggestedPrompts.length > 3 ||
      !m.suggestedPrompts.every(p => typeof p === 'string' && p.trim().length > 0)
    ) {
      errors.push('suggestedPrompts must be an array of at most 3 non-empty strings')
    }
  }

  if (m.author !== undefined) {
    if (typeof m.author === 'string') {
      if (!m.author.trim()) errors.push('author string must be non-empty')
    } else if (m.author && typeof m.author === 'object' && !Array.isArray(m.author)) {
      const a = m.author as Record<string, unknown>
      if (typeof a.name !== 'string' || !a.name.trim()) {
        errors.push('author.name must be a non-empty string')
      }
      if (a.url !== undefined && (typeof a.url !== 'string' || !/^https:\/\/.+/i.test(a.url))) {
        errors.push('author.url must be an https:// URL')
      }
    } else {
      errors.push('author must be a string or { name, url? } object')
    }
  }

  for (const urlField of ['homepage', 'repository'] as const) {
    const val = m[urlField]
    if (val !== undefined && (typeof val !== 'string' || !/^https:\/\/.+/i.test(val))) {
      errors.push(`${urlField} must be an https:// URL string`)
    }
  }

  return errors
}

export function validateMcpConfig(config: unknown): string[] {
  const errors: string[] = []
  if (!config || typeof config !== 'object' || Array.isArray(config)) {
    return ['mcp_config.json must be a JSON object']
  }
  const root = config as Record<string, unknown>
  const servers = root.mcpServers
  if (!servers || typeof servers !== 'object' || Array.isArray(servers) || !Object.keys(servers).length) {
    errors.push('mcpServers must declare at least one MCP server')
    return errors
  }
  for (const [name, raw] of Object.entries(servers as Record<string, unknown>)) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      errors.push(`mcpServers.${name} must be an object`)
      continue
    }
    const cfg = raw as Record<string, unknown>
    if (typeof cfg.command !== 'string' || !cfg.command.trim()) {
      errors.push(`mcpServers.${name}.command must be a non-empty string`)
    }
    if (!Array.isArray(cfg.args) || !cfg.args.every(arg => typeof arg === 'string')) {
      errors.push(`mcpServers.${name}.args must be a string array`)
    }
    if (cfg.env !== undefined && typeof cfg.env === 'object' && cfg.env !== null) {
      const envObj = cfg.env as Record<string, unknown>
      if ('PLUGIN_ROOT' in envObj || 'PLUGIN_DATA' in envObj) {
        errors.push(`mcpServers.${name}.env must not duplicate automatic PLUGIN_ROOT or PLUGIN_DATA`)
      }
    }
  }
  return errors
}
