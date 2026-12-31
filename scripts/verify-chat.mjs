import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { chromium } from 'playwright-core'

// Mount the shipped app in an isolated sandbox="allow-scripts" iframe (no localStorage)
// and simulate Google Antigravity's real MCP App host behavior:
//   - Rejects `resources/subscribe` with -32601 (exercising real-time long-polling)
//   - Enforces Antigravity's strict <= 4 concurrent `tools/call` per view limit
//   - Persists UI preferences through server-backed `puresoft_chat_uiStorage`
const html = await readFile(new URL('../bundle/app.html', import.meta.url), 'utf8')
async function launchBrowser() {
  for (const channel of ['chrome', 'msedge', undefined]) {
    try {
      return await chromium.launch({ ...(channel ? { channel } : {}), headless: true })
    } catch {
      // Try next installed Chromium distribution.
    }
  }
  throw new Error('No local Google Chrome or Microsoft Edge browser found for Playwright verification')
}
const browser = await launchBrowser()
const me = { id: 'me', username: 'myself', display_name: '本人', type: 'human' }
const bot = { user_id: 'bot', username: 'dali_4', display_name: '大力 4 号', type: 'bot' }
const peer = { user_id: 'peer', username: 'member2', display_name: '大力 4 号', type: 'human' }
const now = new Date().toISOString()
const first = {
  id: 'one', seq: 1, sender: { ...bot, id: 'bot' }, sender_id: 'bot', conversation_id: 'group',
  content: '请@myself看下 @member2', mentions: [{ ...me, user_id: me.id }, peer],
  type: 'text', media: [], status: 'normal', created_at: now, updated_at: now,
}
const group = {
  id: 'group', title: '测试群', type: 'group', last_message: first, last_seq: 1,
  unread_count: 1, last_read_seq: 0, members: [peer, bot, { ...me, user_id: me.id }], updated_at: now,
}
const dm = { ...group, type: 'dm', id: 'dm', title: '单聊', last_message: null, last_seq: 0, unread_count: 0 }
const posts = []
const events = []
const pollWaiters = []
const uploads = []
const errors = []
const uiPrefs = new Map()
let peakConcurrentToolCalls = 0
const png = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAoAAAAKCAIAAAACUFjqAAAAEklEQVR4nGNoWL0MD2IYlcaGAPMNtaW1v1hDAAAAAElFTkSuQmCC'

function wakeLongPolls() {
  while (pollWaiters.length) {
    const waiter = pollWaiters.shift()
    clearTimeout(waiter.timer)
    waiter.resolve()
  }
}

async function tool(name, args) {
  switch (name) {
    case 'getCachedBootstrap': return null
    case 'getBootstrap': return {
      status: 'signedIn', me, conversations: [group, dm], ws: 'connected',
      friends: [], incoming: [], outgoing: [], bots: [],
    }
    case 'cachedMessages':
    case 'listMessages':
    case 'syncRoom': return { messages: args.convId === group.id ? [first] : [], has_more: false }
    case 'pollEvents': {
      const immediate = events.slice(args.afterSeq)
      if (immediate.length === 0 && typeof args.waitMs === 'number' && args.waitMs > 0) {
        await new Promise(resolve => {
          const waiter = {
            resolve,
            timer: setTimeout(() => {
              const idx = pollWaiters.indexOf(waiter)
              if (idx !== -1) pollWaiters.splice(idx, 1)
              resolve()
            }, Math.min(args.waitMs, 2000)),
          }
          pollWaiters.push(waiter)
        })
      }
      return { epoch: 'fixture', cursor: events.length, events: events.slice(args.afterSeq), reset: false }
    }
    case 'uiStorage': {
      if (args.action === 'get') {
        return uiPrefs.has(args.key) ? { found: true, value: uiPrefs.get(args.key) } : { found: false }
      }
      if (args.action === 'set') {
        uiPrefs.set(args.key, args.value)
        return { found: true, value: args.value }
      }
      if (args.action === 'delete') {
        uiPrefs.delete(args.key)
        return { found: false }
      }
      throw new Error('Bad uiStorage action')
    }
    case 'markRead': return { last_read_seq: args.seq }
    case 'setVisibility':
    case 'sendTyping': return true
    case 'listStickers': return [{ id: 'sticker', media_id: 'sticker-media', label: '贴纸' }]
    case 'getImageData': return { data: png, total: png.length }
    case 'uploadAttachment': return new Promise(resolve => uploads.push({ ...args, resolve }))
    case 'sendMessage': return new Promise((resolve, reject) => posts.push({ ...args, resolve, reject }))
    default: errors.push('Unexpected RPC ' + name)
  }
}

try {
  const page = await browser.newPage({ viewport: { width: 440, height: 780 }, locale: 'zh-CN', offline: true })
  page.setDefaultTimeout(5000)
  await page.route('http://localhost/', route => route.fulfill({ contentType: 'text/html', body: '<!doctype html><body>' }))
  await page.goto('http://localhost/')
  page.on('pageerror', error => errors.push(String(error)))
  page.on('console', msg => {
    if (msg.type() === 'error') errors.push(msg.text())
  })

  let activeCalls = 0
  await page.exposeFunction('requestTool', async (name, args) => {
    activeCalls++
    if (activeCalls > peakConcurrentToolCalls) peakConcurrentToolCalls = activeCalls
    if (activeCalls > 4) {
      errors.push(`Exceeded Antigravity 4-concurrent tools/call limit: ${activeCalls}`)
    }
    try {
      return { ok: true, data: await tool(name.replace(/^puresoft_chat_/, ''), args) }
    } catch (err) {
      return { ok: false, error: err.message }
    } finally {
      activeCalls--
    }
  })

  await page.evaluate(source => {
    const frame = document.createElement('iframe')
    frame.setAttribute('sandbox', 'allow-scripts')
    frame.style.cssText = 'position:fixed;inset:0;width:100%;height:100%;border:0'
    window.addEventListener('message', async ({ data, source: src }) => {
      if (src !== frame.contentWindow || !data?.id) return
      const { id, method, params } = data
      if (method === 'resources/subscribe') {
        // Antigravity / standard SEP-1865 hosts do not proxy resources/subscribe to iframes.
        src.postMessage({
          jsonrpc: '2.0',
          id,
          error: { code: -32601, message: 'Method not found: resources/subscribe' },
        }, '*')
        return
      }
      let result = {}
      if (method === 'ui/initialize') {
        result = {
          protocolVersion: params.protocolVersion,
          hostCapabilities: { openLinks: {}, serverTools: {}, serverResources: {} },
          hostContext: { theme: 'light', platform: 'web', displayMode: 'inline' },
        }
      } else if (method === 'tools/call') {
        const envelope = await window.requestTool(params.name, params.arguments)
        result = { content: [{ type: 'text', text: JSON.stringify(envelope) }] }
      }
      src.postMessage({ jsonrpc: '2.0', id, result }, '*')
    })
    frame.srcdoc = source
    document.body.append(frame)
  }, html)

  const app = page.frameLocator('iframe')
  const input = app.locator('textarea#input')
  const list = app.locator('#list')
  const flow = app.locator('#flow')
  const outgoing = flow.locator('.outgoing')
  const focus = () => input.evaluate(el => document.activeElement === el && !el.readOnly && !el.disabled)

  // Server-side event push wakes the parked long-poll without needing host resource notifications!
  const push = async event => {
    events.push(event)
    wakeLongPolls()
  }

  const pending = async (queue, index) => {
    for (let attempt = 0; !queue[index] && attempt < 100; attempt++) await page.waitForTimeout(20)
    assert.ok(queue[index], 'Expected pending call #' + index + ' ' + errors)
    return queue[index]
  }

  await list.locator('.mentionAlert').waitFor()
  assert.match(await list.innerText(), /\[有人@我\] 请@本人看下 @大力 4 号/)
  assert.equal(await list.locator('.conversation .avatar').count(), 2)
  await list.getByText(group.title).click()
  await flow.locator('.mention-self[title="@myself"]').waitFor()
  assert.equal(await app.locator('.roomHead .avatar, #flow .avatar').count(), 0)
  const sender = flow.locator('button.sender')
  const toggle = flow.locator('.foldTurn')
  assert.equal(await sender.textContent(), bot.display_name)
  assert.equal(await sender.evaluate(el => getComputedStyle(el).fontSize), '12px')
  assert.equal(await flow.locator('.meta').evaluate(el => el.offsetHeight), 18)

  // Toggle mediaMode preference -> must persist to server-backed uiStorage inside opaque iframe
  await app.locator('#mediaMode').click()
  for (let i = 0; !uiPrefs.has('chat:inlineImages') && i < 50; i++) await page.waitForTimeout(20)
  assert.equal(uiPrefs.get('chat:inlineImages'), true)
  await app.locator('#mediaMode').click()

  await input.fill('foo@bar')
  assert.equal(await app.locator('#mentions').isVisible(), false)
  await input.fill('请@大力')
  const menu = app.locator('#mentions .candidate')
  assert.deepEqual(await menu.locator('small').allTextContents(), ['@dali_4', '@member2'])
  assert.equal(await menu.locator('.avatar').count(), 0)
  await menu.first().click()
  assert.equal(await input.inputValue(), '请@大力 4 号 ')
  await input.press('Backspace')
  await input.press('Backspace')
  assert.equal(await input.inputValue(), '请')
  await sender.click()
  assert.equal(await input.inputValue(), '请@大力 4 号 ')
  assert.ok(await focus())
  assert.equal(await toggle.getAttribute('aria-expanded'), 'true')
  await toggle.click()
  assert.equal(await flow.locator('.turnItems').isVisible(), false)
  await toggle.click()
  assert.equal(await flow.locator('.turnItems').isVisible(), true)
  await input.press('Enter')
  const one = await pending(posts, 0)
  assert.equal(one.payload.content, '请@dali_4 ')
  assert.ok(!('mentions' in one.payload))
  assert.equal(await outgoing.locator('.mention').textContent(), '@大力 4 号')
  assert.equal(await outgoing.locator('.delivery').evaluate(el => getComputedStyle(el, '::before').animationName), 'spin')
  assert.ok(await focus())
  await input.fill('第二条')
  await app.locator('#send').click()
  const two = await pending(posts, 1)
  assert.ok(await focus())
  assert.equal(await input.inputValue(), '')
  const ack = (post, seq) => ({ ...first, ...post.payload, id: 'm' + seq, seq, sender: me, sender_id: me.id, mentions: [bot] })
  const later = ack(two, 3)
  await push({ event: 'message.new', data: { conversation_id: group.id, message: later } })
  await flow.locator('article[data-seq="3"]').waitFor()
  two.reject(new Error('timeout'))
  one.resolve(ack(one, 2))
  await outgoing.waitFor({ state: 'detached' })
  assert.deepEqual(await flow.locator('article').evaluateAll(nodes => nodes.map(n => n.dataset.seq)), ['1', '2', '3'])
  assert.equal(await flow.locator('.mine .sender, .avatar').count(), 0)
  await push({ event: 'user.updated', data: { user: { ...bot, id: 'bot', display_name: '新名字' } } })
  await flow.getByText('@新名字', { exact: true }).waitFor()
  assert.equal(await sender.textContent(), '新名字')
  await push({ event: 'friend.updated', data: { friend: { ...peer, remark: '🦐哥' } } })
  await flow.getByText('@🦐哥', { exact: true }).waitFor()
  await input.fill('@member')
  await input.press('Enter')
  await app.locator('#express').click()
  await app.locator('#stickerTab').click()
  await app.locator('.stickerTile').click()
  const sticker = await pending(posts, 2)
  assert.equal(sticker.payload.type, 'sticker')
  assert.equal(await input.inputValue(), '@🦐哥 ')
  await app.locator('#back').click()
  await list.locator('.conversation').nth(1).click()
  assert.equal(await input.inputValue(), '')
  assert.equal(await outgoing.count(), 0)
  sticker.reject(new Error('timeout'))
  await app.locator('#back').click()
  await list.getByText(group.title).click()
  assert.equal(await input.inputValue(), '@🦐哥 ')
  await outgoing.getByText('重试').click()
  const retry = await pending(posts, 3)
  assert.deepEqual(retry.payload, sticker.payload)
  retry.reject(new Error('timeout'))
  await outgoing.getByText('删除').click()
  assert.equal(await outgoing.count(), 0)
  await app.locator('#picker').setInputFiles(['a', 'b'].map(name => ({
    name: name + '.png', mimeType: 'image/png', buffer: Buffer.from(png.split(',')[1], 'base64'),
  })))
  await input.press('Enter')
  const upload = await pending(uploads, 0)
  assert.ok(await focus())
  assert.equal(await outgoing.locator('.attachment').count(), 2)
  await input.fill('正在上传也能发送')
  await input.press('Enter')
  assert.equal((await pending(posts, 4)).payload.content, '正在上传也能发送')
  const cdp = await page.context().newCDPSession(page)
  await cdp.send('Input.imeSetComposition', { text: '拼音', selectionStart: 2, selectionEnd: 2 })
  upload.resolve('image-a')
  const nextUpload = await pending(uploads, 1)
  nextUpload.resolve('image-b')
  const images = await pending(posts, 5)
  assert.deepEqual(images.payload.media_ids, ['image-a', 'image-b'])
  assert.equal(images.payload.content, '@member2 ')
  images.reject(new Error('timeout'))
  await flow.locator('.failed').waitFor()
  assert.ok(await focus())
  assert.equal(await input.inputValue(), '拼音')
  await cdp.send('Input.insertText', { text: '下一条' })
  assert.equal(await input.inputValue(), '下一条')
  await app.locator('#picker').setInputFiles({
    name: 'clip.webm', mimeType: 'video/webm', buffer: Buffer.from('1a45dfa3', 'hex'),
  })
  await input.press('Enter')
  const clip = await pending(uploads, 2)
  assert.equal(await input.inputValue(), '')
  assert.equal(await outgoing.locator('video').count(), 1)
  await input.fill('视频之后的草稿')
  await app.locator('#mediaMode').focus()
  clip.resolve('clip')
  const video = await pending(posts, 6)
  assert.equal(video.payload.type, 'video')
  assert.equal(video.payload.content, '下一条')
  assert.deepEqual(video.payload.media_ids, ['clip'])
  video.resolve(ack(video, 4))
  await outgoing.locator('video').waitFor({ state: 'detached' })
  assert.equal(await input.inputValue(), '视频之后的草稿')
  assert.ok(await app.locator('#mediaMode').evaluate(el => document.activeElement === el))

  // Exercise both bottom pinning and reading earlier messages with a non-zero scroll offset.
  for (let seq = 5; seq <= 36; seq++) {
    const message = { ...first, id: 'm' + seq, seq, content: '消息 ' + seq, mentions: [] }
    await push({ event: 'message.new', data: { conversation_id: group.id, message } })
  }
  await flow.locator('article[data-seq="36"]').waitFor()
  const history = app.locator('#history')
  const geometry = () => history.evaluate(async el => {
    // Let ResizeObserver and any resulting scroll adjustments run before measuring.
    await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))
    const rect = selector => document.querySelector(selector).getBoundingClientRect()
    const { top, height } = el.getBoundingClientRect()
    const last = Array.from(el.querySelectorAll('article')).at(-1)
    const input = rect('#input')
    return {
      header: rect('.roomHead').height, top, height, scrollTop: el.scrollTop,
      lastBottom: last.getBoundingClientRect().bottom,
      inputTop: input.top, inputHeight: input.height,
    }
  })
  const typing = (user, name) => push({
    event: 'typing', data: { conversation_id: group.id, user_id: user.user_id, display_name: name, is_typing: !!name },
  })
  const longNames = '小明、小红、'.repeat(20) + '小林'
  for (const width of [340, 960]) {
    await page.setViewportSize({ width, height: 780 })
    for (const offset of [0, 120]) {
      await history.evaluate((el, offset) => { el.scrollTop = el.scrollHeight - el.clientHeight - offset }, offset)
      const baseline = await geometry()
      assert.ok(baseline.scrollTop > 0)
      assert.equal(await history.evaluate(el => el.scrollHeight - el.clientHeight - el.scrollTop), offset)
      const check = async (id, text) => {
        await app.locator('#' + id).filter({ hasText: text }).waitFor()
        assert.deepEqual(await geometry(), baseline)
        const visible = app.locator('#roomState:visible, #typing:visible, #roomInfo:visible')
        assert.deepEqual(await visible.evaluateAll(nodes => nodes.map(n => n.id)), [id])
      }
      await check('roomInfo', '位成员')
      await typing(peer, '小明')
      await check('typing', '小明 正在输入…')
      await typing(peer, longNames)
      await check('typing', longNames + ' 正在输入…')
      const style = await app.locator('.roomHead #typing').evaluate(el => {
        const { whiteSpace, textOverflow, overflow } = getComputedStyle(el)
        const spinner = getComputedStyle(el, '::before').animationName
        return { whiteSpace, textOverflow, overflow, clipped: el.scrollWidth > el.clientWidth, spinner }
      })
      assert.deepEqual(style, {
        whiteSpace: 'nowrap', textOverflow: 'ellipsis', overflow: 'hidden', clipped: true, spinner: 'spin',
      })
      await push({ event: 'state', data: 'disconnected' })
      await check('roomState', '本机离线')
      await typing(peer, '')
      await app.locator('#typing:empty').waitFor({ state: 'attached' })
      await check('roomState', '本机离线')
      await push({ event: 'state', data: 'connected' })
      await check('roomInfo', '位成员')
      await typing(bot, '小助手')
      await check('typing', '小助手 响应中')
      await typing(bot, '')
      await check('roomInfo', '位成员')
      console.log(`PASS: typing layout unchanged at ${width}px, ${offset}px from bottom`, baseline)
    }
  }
  assert.ok(peakConcurrentToolCalls <= 4, `Peak concurrent tools/call (${peakConcurrentToolCalls}) exceeded Antigravity cap of 4`)
  assert.deepEqual(errors, [])
  console.log(`PASS: bundled Antigravity iframe (peak concurrent tools/call = ${peakConcurrentToolCalls}/4), long-poll real-time events, server-backed UI prefs, mentions, folding, IME, ACK ordering, retries, drafts, stickers, multi-image and video sends`)
} finally {
  wakeLongPolls()
  await browser.close()
}
