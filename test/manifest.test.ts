import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import {
  createMcpConfig,
  createPluginManifest,
  validateMcpConfig,
  validatePluginManifest,
} from '../src/manifest.ts'
import { PLUGIN_DISPLAY_NAME, PLUGIN_NAME, PLUGIN_SCHEMA_URL, SERVER_NAME } from '../src/types.ts'

test('createPluginManifest and createMcpConfig match emitted Antigravity plugin manifests', () => {
  const manifest = createPluginManifest()
  const onDiskManifest = JSON.parse(readFileSync(new URL('../plugin.json', import.meta.url), 'utf8'))
  assert.deepEqual(onDiskManifest, manifest)
  assert.deepEqual(validatePluginManifest(manifest), [])
  assert.equal(manifest.$schema, PLUGIN_SCHEMA_URL)
  assert.equal(manifest.name, PLUGIN_NAME)
  assert.equal(manifest.displayName, PLUGIN_DISPLAY_NAME)
  assert.equal(manifest.logo, 'assets/logo.svg')
  assert.equal(manifest.suggestedPrompts.length, 3)

  const mcpConfig = createMcpConfig()
  const onDiskMcp = JSON.parse(readFileSync(new URL('../mcp_config.json', import.meta.url), 'utf8'))
  assert.deepEqual(onDiskMcp, mcpConfig)
  assert.deepEqual(validateMcpConfig(mcpConfig), [])
  assert.equal(mcpConfig.mcpServers[SERVER_NAME].command, 'node')
  assert.deepEqual(mcpConfig.mcpServers[SERVER_NAME].args, [
    '${PLUGIN_ROOT}/bundle/server.js',
    '--data-dir',
    '${PLUGIN_DATA}',
  ])
})

test('validatePluginManifest and validateMcpConfig catch Antigravity schema and branding violations', () => {
  const badManifest = {
    ...createPluginManifest(),
    name: 'antigravity-puresoft',
    displayName: 'Antigravity Puresoft Chat',
    logo: 'https://example.com/logo.svg',
    suggestedPrompts: ['1', '2', '3', '4'],
    unknownExtraField: true,
  }
  const errors = validatePluginManifest(badManifest)
  assert.ok(errors.some(e => e.includes('unknown top-level field')))
  assert.ok(errors.some(e => e.includes('name must not start with Antigravity')))
  assert.ok(errors.some(e => e.includes('displayName must not start with Antigravity')))
  assert.ok(errors.some(e => e.includes('logo must be a relative path')))
  assert.ok(errors.some(e => e.includes('suggestedPrompts')))

  const badMcp = {
    mcpServers: {
      [SERVER_NAME]: {
        command: 'node',
        args: ['${PLUGIN_ROOT}/bundle/server.js'],
        env: { PLUGIN_DATA: '${PLUGIN_DATA}' },
      },
    },
  }
  const mcpErrors = validateMcpConfig(badMcp)
  assert.ok(mcpErrors.some(e => e.includes('PLUGIN_DATA')))
})
