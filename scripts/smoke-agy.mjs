import assert from 'node:assert/strict'
import { execFile, spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import net from 'node:net'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { createInterface } from 'node:readline'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { promisify } from 'node:util'

const execFileAsync = promisify(execFile)
const rootDir = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const bundleServerPath = join(rootDir, 'bundle', 'server.js')

function resolveAgyBin() {
  if (process.env.AGY_CLI) return process.env.AGY_CLI
  if (process.platform === 'win32') {
    const localBin = join(process.env.LOCALAPPDATA || '', 'agy', 'bin', 'agy.exe')
    if (existsSync(localBin)) return localBin
  }
  return 'agy'
}

function isProcessAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (err) {
    return err?.code === 'EPERM'
  }
}

async function shutdownBrokerInDir(dataDir) {
  try {
    const meta = JSON.parse(await readFile(join(dataDir, 'broker.json'), 'utf8'))
    if (!isProcessAlive(meta.pid)) return
    await new Promise(resolveFn => {
      const sock = net.connect(meta.pipePath)
      const timer = setTimeout(() => { sock.destroy(); resolveFn() }, 2000)
      sock.once('connect', () => {
        sock.write(JSON.stringify({ type: 'req', id: 1, method: 'broker.auth', params: { token: meta.token } }) + '\n')
        sock.write(JSON.stringify({ type: 'req', id: 2, method: 'broker.shutdown', params: { reason: 'smoke-cleanup' } }) + '\n')
      })
      sock.on('close', () => { clearTimeout(timer); resolveFn() })
      sock.on('error', () => { clearTimeout(timer); resolveFn() })
    })
    const deadline = Date.now() + 3000
    while (Date.now() < deadline && isProcessAlive(meta.pid)) {
      await new Promise(r => setTimeout(r, 40))
    }
  } catch {
    // Already exited.
  }
}

function spawnMcpClient(dataDir, roots = []) {
  const child = spawn(process.execPath, [
    bundleServerPath,
    '--data-dir', dataDir,
    '--idle-timeout-ms', '30000',
  ], {
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true,
    env: {
      ...process.env,
      PLUGIN_ROOT: rootDir,
      PLUGIN_DATA: dataDir,
    },
  })
  const rl = createInterface({ input: child.stdout })
  const pending = new Map()
  let stderr = ''
  let nextId = 1

  child.stderr.on('data', chunk => { stderr += chunk.toString('utf8') })
  rl.on('line', line => {
    const trimmed = line.trim()
    if (!trimmed) return
    const msg = JSON.parse(trimmed)
    // Answer server -> client `roots/list` queries automatically
    if (msg.method === 'roots/list' && msg.id !== undefined) {
      child.stdin.write(JSON.stringify({
        jsonrpc: '2.0',
        id: msg.id,
        result: { roots },
      }) + '\n')
      return
    }
    if (typeof msg.id === 'number' && pending.has(msg.id)) {
      const fn = pending.get(msg.id)
      pending.delete(msg.id)
      fn(msg)
    }
  })

  const send = (method, params = {}) => {
    const id = nextId++
    return new Promise((resolveFn, rejectFn) => {
      const timer = setTimeout(() => {
        pending.delete(id)
        rejectFn(new Error(`Timeout waiting for ${method}; stderr=${stderr}`))
      }, 12_000)
      pending.set(id, msg => {
        clearTimeout(timer)
        resolveFn(msg)
      })
      child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n')
    })
  }

  return {
    send,
    async close() {
      rl.close()
      if (child.exitCode === null) {
        child.stdin.end()
        await new Promise(resolveFn => {
          const timer = setTimeout(() => {
            if (child.exitCode === null) child.kill()
            resolveFn()
          }, 3000)
          child.once('exit', () => { clearTimeout(timer); resolveFn() })
        })
      }
    },
  }
}

async function main() {
  for (const file of ['plugin.json', 'mcp_config.json', 'assets/logo.svg', 'skills/puresoft-chat/SKILL.md', 'bundle/server.js', 'bundle/app.html']) {
    if (!existsSync(join(rootDir, file))) {
      throw new Error(`Missing ${file}; run "npm run build" first.`)
    }
  }

  console.log('1. Validating plugin directory with `agy plugin validate --strict --json`...')
  const agyBin = resolveAgyBin()
  const { stdout } = await execFileAsync(agyBin, ['plugin', 'validate', '--strict', '--json', rootDir], {
    windowsHide: true,
    timeout: 30_000,
  })
  const report = JSON.parse(stdout.trim())
  const badFindings = (report.findings || []).filter(f => f.severity === 'error' || f.severity === 'warning')
  if (badFindings.length > 0) {
    throw new Error('agy plugin validate --strict reported errors/warnings: ' + JSON.stringify(badFindings, null, 2))
  }
  console.log(`   validate OK (errors: 0, warnings: 0, notes: ${(report.findings || []).length})`)

  console.log('2. Verifying Antigravity App UI client vs Antigravity CLI text-only client + shared Broker + long-poll...')
  const dataDir = await mkdtemp(join(tmpdir(), 'puresoft-agy-smoke-'))
  const appClient = spawnMcpClient(dataDir, [{ uri: pathToFileURL(rootDir).href, name: 'agy-puresoft-chat' }])
  const cliClient = spawnMcpClient(dataDir, [])

  try {
    await appClient.send('initialize', {
      protocolVersion: '2025-11-25',
      capabilities: {
        roots: { listChanged: true },
        extensions: {
          'io.modelcontextprotocol/ui': { mimeTypes: ['text/html;profile=mcp-app'] },
          'com.google.antigravity/ui': { entrypoints: ['aux_pane', 'global', 'file'], tabKeys: ['resourceUri'] },
        },
      },
    })

    await cliClient.send('initialize', {
      protocolVersion: '2025-11-25',
      capabilities: {},
    })

    const appTools = (await appClient.send('tools/list')).result.tools
    const cliTools = (await cliClient.send('tools/list')).result.tools
    const openTool = appTools.find(t => t.name === 'open_chat')
    assert.ok(openTool, 'Missing open_chat entrypoint tool')
    assert.equal(openTool._meta?.ui?.resourceUri, 'ui://puresoft-chat/main.html')
    const entrypoints = openTool._meta?.['com.google.antigravity/ui']?.entrypoints || []
    assert.ok(entrypoints.some(e => e.type === 'aux_pane' && e.hideFloatingComposer === true))
    assert.ok(entrypoints.some(e => e.type === 'global'))
    assert.equal(cliTools.length, 1, 'CLI client must only expose open_chat (0 leaked internal UI RPCs)')
    assert.equal(cliTools[0].name, 'open_chat')
    console.log(`   tools/list OK (App tools: ${appTools.length} with 1 model tool + ${appTools.length - 1} app-only RPCs; CLI tools: ${cliTools.length})`)

    // Verify dynamic MCP `roots/list` workspace context discovery
    const wsRes = await appClient.send('tools/call', { name: 'puresoft_chat_getWorkspaceContext', arguments: {} })
    const wsEnvelope = JSON.parse(wsRes.result.content[0].text)
    assert.equal(wsEnvelope.ok, true)
    assert.ok(String(wsEnvelope.data).includes('agy-puresoft-chat'), `Unexpected workspace context: ${wsEnvelope.data}`)
    console.log(`   roots/list workspace context OK: "${wsEnvelope.data}"`)

    // Verify shared broker & real-time long-poll wakeup (< 500ms for a 5000ms waitMs)
    const startTs = Date.now()
    const longPollPromise = appClient.send('tools/call', {
      name: 'puresoft_chat_pollEvents',
      arguments: { afterSeq: 0, waitMs: 5000 },
    })
    await new Promise(r => setTimeout(r, 80))
    const probeRes = await cliClient.send('tools/call', { name: 'puresoft_chat_probePush', arguments: {} })
    const probe = JSON.parse(probeRes.result.content[0].text).data
    const polled = JSON.parse((await longPollPromise).result.content[0].text).data
    const elapsedMs = Date.now() - startTs
    assert.equal(polled.cursor, probe.cursor)
    assert.ok(polled.events.length >= 1)
    assert.ok(elapsedMs < 2500, `Expected instant long-poll wakeup, took ${elapsedMs}ms`)
    console.log(`   shared broker real-time long-poll wakeup OK (${elapsedMs}ms, cursor=${polled.cursor})`)
  } finally {
    await Promise.all([appClient.close(), cliClient.close()])
    await shutdownBrokerInDir(dataDir)
    await rm(dataDir, { recursive: true, force: true })
  }

  console.log('AGY PLUGIN SMOKE & STRICT VALIDATION PASSED')
}

main().catch(error => {
  console.error('SMOKE TEST FAILED:', error instanceof Error ? error.message : String(error))
  process.exit(1)
})
