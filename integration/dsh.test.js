import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import { join } from 'node:path'
import { tmpdir, homedir } from 'node:os'
import { Cache } from '../lib/cache.js'
import { management, account } from '../lib/panel.js'
import { tool, preStep } from '../lib/index.js'
import { inputSchema } from '../lib/contract.js'
import { host } from '../lib/dsh.js'
const signal = new AbortController().signal
const video = { bvid: 'BV1xx411c7mD', aid: 42, p: 4, cid: 123, duration: 400 }
function temp(t, cap) {
  const dir = fs.mkdtempSync(join(tmpdir(), 'local-bili-unittest-'))
  t.after(() => {
    assert.equal(fs.realpathSync(dir), dir)
    assert.ok(dir.startsWith(join(tmpdir(), 'local-bili-unittest-')))
    fs.rmSync(dir, { recursive: true })
  })
  return new Cache(dir, cap)
}
test('扫码、取消、确认、退出仅用模拟数据，校验手机桥接效果', async (t) => {
  const { createTestHost } = await import(
    join(process.env.DSH_HOME || join(homedir(), '.dsh'), 'skills/dsh-go-plugin/kit/lib/testing.js')
  )
  let grant
  const store = {
    describeRecord: async () => ({ configured: !!grant }),
    readRecord: async () => grant,
    modifyRecord: async (k, f) => {
      grant = await f()
    },
    deleteRecord: async () => {
      grant = undefined
    },
  }
  const bridge = createTestHost({ dir: process.cwd(), services: { credentials: store } })
  const state = { cache: temp(t), received: 0 }
  bridge.ctx.inject(['dshGo'], (app) =>
    management(app, state, () => ({
      json: async () => ({ url: 'https://passport.bilibili.com/test', qrcode_key: 'test' }),
      request: async () => ({
        data: Buffer.from('{"code":0,"data":{"code":0}}'),
        headers: new Headers({ 'set-cookie': 'SESSDATA=test-only; Secure' }),
      }),
    })),
  )
  const panel = async () => JSON.stringify((await bridge.view('bili-manage')).view)
  const tap = async (action) => {
    const x = await bridge.invoke('bili-manage', { action, surface: 'panel' })
    return x.settled ? await x.settled : x
  }
  assert.match(await panel(), /匿名浏览/)
  await tap('begin')
  assert.match(await panel(), /data:image\/gif/)
  await tap('cancel')
  assert.doesNotMatch(await panel(), /data:image/)
  await tap('begin')
  await tap('check')
  assert.match(await panel(), /退出并清除/)
  assert.doesNotMatch(await panel(), /test-only/)
  state.cache.session((await account(store)).scope).put('demo', '1')
  await tap('logout')
  assert.equal(state.cache.sweep(), 0)
  assert.equal(grant, undefined)
  assert.deepEqual(bridge.violations, [])
})
test('DSH 工具返回结构与图片附件', async (t) => {
  const cache = temp(t),
    s = cache.session('anon')
  s.save('video:' + video.bvid, {
    ...video,
    title: '示例',
    author: 'UP',
    desc: '示例',
    pages: [{ ...video, part: '测试' }],
  })
  s.save('cues:' + video.cid, { source: '站内字幕', rows: [] })
  s.put('frame:123:2', 'example')
  const ctx = {
    tools: { get: () => true },
    attachments: { saveImage: async () => ({ name: 'frame.jpg' }) },
  }
  const d = tool(ctx, { cache, received: 0 }),
    args = { action: 'frame', url: video.bvid, at: 2 }
  const r = await d.execute(args, { signal })
  assert.equal(d.output.render(args, r)[1].type, 'image')
  assert.ok(d.output.presentationMeta(args, r)['dsh-go/view'])
})

test('DSH 参数与便携定义一致，自动提示通过当前宿主的 v4 入库校验', async () => {
  const d = tool({}, {})
  assert.deepEqual(d.parameters.properties.action.enum, inputSchema.properties.action.enum)
  const { createUserMessage } = host('@deepseek-ai/dsh-llm')
  const { assertV4RowAdmission, assertReleasedV4Relationships } = host(
    '@deepseek-ai/dsh-session-format-v3-to-v4',
  )
  const messages = [
    createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: video.bvid }] }),
  ]
  const result = await preStep({ messages, signal }, async () => ({ kind: 'enter', messages }))
  const events = result.messages.map((data, seq) => ({
    seq,
    type: 'user/message',
    surfaceOp: 'append',
    data,
  }))
  for (const event of events) assertV4RowAdmission(event)
  assertReleasedV4Relationships(
    { events, inheritedEventCount: 0, header: { id: 'test' } },
    new Set(['user/message']),
  )
  assert.equal(result.messages.at(-1).source.kind, 'plugin:local-bili-view')
  assert.ok(!Object.hasOwn(result.messages.at(-1).source, 'plugin'))
})
