import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { randomUUID } from 'node:crypto'
import { Cache } from '../lib/cache.js'
import { parse, target, onlyLink } from '../lib/links.js'
import { Net, mediaURL, api } from '../lib/net.js'
import { askOnce, preStep, toolOptions } from '../lib/index.js'
import { cues, selection, transcribe, watch } from '../lib/watch.js'
import { parseDm, danmaku, comments } from '../lib/audience.js'
import { budget, segmentAt } from '../lib/frames.js'
import { MB } from '../lib/runtime.js'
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
test('分享文案、短链、分 P 与外站拒绝', async () => {
  assert.equal(
    parse('【安装教程】 https://www.bilibili.com/video/BV1xx411c7mD/?p=4&share_source=copy').p,
    4,
  )
  assert.equal(
    (
      await target(
        { request: async () => `https://www.bilibili.com/video/${video.bvid}?p=4` },
        'https://b23.tv/aBcD',
      )
    ).p,
    4,
  )
  assert.throws(() => parse('https://other.com/video/BV1xx411c7mD'))
  assert.throws(() => mediaURL('https://a.hdslb.com.example.org/1'))
  assert.throws(() => mediaURL('http://localhost/'))
  assert.ok(onlyLink('【课程】 https://b23.tv/aBcD'))
  assert.ok(!onlyLink('查评论 https://b23.tv/aBcD'))
})
test('自动概览保留已有消息和拒绝决定，不改写提问', async () => {
  const messages = [
    { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: video.bvid }] },
  ]
  const decision = { kind: 'enter', messages, startsRequestSeries: true }
  const revised = await preStep(
    { messages },
    async () => decision,
    undefined,
    (x) => x,
  )
  assert.equal(revised.messages.length, 2)
  assert.ok(revised.startsRequestSeries)
  assert.equal((await preStep({ messages }, async () => ({ kind: 'reject' }))).kind, 'reject')
  messages[0].content[0].text += ' 查弹幕'
  assert.equal(
    await preStep(
      { messages },
      async () => decision,
      undefined,
      (x) => x,
    ),
    decision,
  )
})
test('缓存按账号隔离、超限淘汰、过期失效、清理阻止写回', (t) => {
  const c = temp(t, 8),
    user = randomUUID(),
    a = c.session('anon'),
    b = c.session(user)
  a.put('q', 'abcd')
  assert.equal(b.get('q'), undefined)
  b.put('q', 'xx')
  assert.equal(c.sweep(), 6)
  c.clear(user)
  assert.throws(() => b.put('q', 'xx'))
  assert.equal(c.sweep(), 4)
  const s = c.session('anon')
  s.put('r', '123456')
  assert.equal(c.sweep(), 6)
  fs.utimesSync(join(c.dir, fs.readdirSync(c.dir)[0]), 1, 1)
  assert.equal(s.get('r'), undefined)
  assert.equal(c.sweep(), 0)
})
test('只有明确同意本次才可以转写，取消不发请求', async () => {
  for (const mode of ['skip', 'no', 'custom', 'yes']) {
    const service = {
      ask: async ({ questions: [q] }) => ({
        answers: [
          {
            id: q.id,
            selected:
              mode === 'skip' ? [] : [q.options[mode === 'yes' || mode === 'custom' ? 1 : 0].label],
            custom: mode === 'custom' ? '其他' : '',
          },
        ],
      }),
    }
    assert.equal(await askOnce(service, {}, signal, 'speech', 'test'), mode === 'yes')
  }
  let sent = false
  await assert.rejects(
    transcribe(
      {
        json() {
          sent = true
        },
      },
      video,
      {},
      async () => false,
    ),
    /未授权/,
  )
  assert.equal(sent, false)
})
test('未知大小、大流量、硬上限和小片段', async () => {
  const net = { cap: 20 * MB, media: 100 }
  let calls = 0
  const deny = async () => {
    calls++
    return false
  }
  await budget(net, 5000, deny, video)
  assert.equal(calls, 0)
  await assert.rejects(budget(net, 20 * MB, deny, video), /未获/)
  await assert.rejects(budget(net, 0, deny, video), /未获/)
  await assert.rejects(budget(net, 81 * MB, deny, video), /硬上限/)
  assert.equal(calls, 2)
  await budget(net, 30 * MB, async () => true, video)
  assert.equal(net.cap, 80 * MB)
})
test('网络来源隔离、拒绝不符的 Range、超量响应', async () => {
  const requests = []
  const net = new Net(signal, 'dummy', undefined, async (url, opts) => {
    requests.push(opts)
    return new Response('123456', { headers: { 'content-length': 6 } })
  })
  await net.request(api + '/x/player/v2', { auth: true })
  assert.ok(requests[0].headers.Cookie)
  await net.request('https://a.bilivideo.com/v', { auth: true })
  assert.equal(requests[1].headers.Cookie, undefined)
  await assert.rejects(net.request('https://a.bilivideo.com/v', { range: [0, 1] }), /不支持/)
  await assert.rejects(net.request(api + '/x', { max: 2 }), /上限/)
  await assert.rejects(net.request('https://invalid.example/test'))
  assert.equal(requests.length, 4)
})
test('按秒直接读取正确的 DASH 片段', () => {
  const b = Buffer.alloc(56)
  b.writeUInt32BE(56)
  b.write('sidx', 4)
  b.writeUInt32BE(1000, 16)
  b.writeUInt16BE(2, 30)
  b.writeUInt32BE(128, 32)
  b.writeUInt32BE(5000, 36)
  b.writeUInt32BE(246, 44)
  b.writeUInt32BE(5000, 48)
  assert.deepEqual(segmentAt(b, 6.5), { offset: 184, size: 246, seek: 1.5 })
  assert.equal(segmentAt(b, 10), null)
})
test('完整读取时再次验证实际长度，未知或超额时未读正文', async () => {
  for (const headers of [{}, { 'content-length': String(22 * MB) }]) {
    const n = new Net(signal, null, undefined, async () => new Response('mock', { headers }))
    await assert.rejects(
      n.request('https://a.bilivideo.com/v', { media: true, whole: true, max: 20 * MB }),
      (e) => e.recheckSize !== undefined,
    )
    assert.equal(n.bytes, 0)
  }
})
test('登录过期仅匿名重试只读接口', async () => {
  let count = 0
  const n = new Net(signal, 'dummy', undefined, async (_, opts) => {
    count++
    return Response.json(opts.headers.Cookie ? { code: -101 } : { code: 0, data: 'ok' })
  })
  assert.equal(await n.json(api + '/x/player/v2', { auth: true }), 'ok')
  assert.equal(count, 2)
  assert.equal(n.expired, true)
})
test('字幕轨选择、分页检索、时间定位、缓存复用', async (t) => {
  const cache = temp(t).session('anon')
  let loads = 0
  const net = {
    signal,
    json: async (url) =>
      url.includes('web-interface')
        ? { aid: 42, pages: [video] }
        : { subtitle: { subtitles: [{ lan: 'zh', subtitle_url: '//a.hdslb.com/u' }] } },
    request: async () => {
      loads++
      return {
        data: Buffer.from(
          JSON.stringify({
            body: Array.from({ length: 128 }, (_, i) => ({
              from: i,
              to: i + 0.8,
              content: i === 73 ? '自定义安装' : '第' + i + '行',
            })),
          }),
        ),
      }
    },
  }
  const run = (o) => watch(net, cache, { action: 'text', url: video.bvid, ...o }, null, false)
  assert.match((await run({ keyword: '自定义' })).body, /01:13/)
  assert.match((await run({ from: 73, to: 73.5 })).body, /自定义安装/)
  assert.match((await run({ page: 2 })).body, /第60行/)
  assert.equal(loads, 1)
  assert.match((await run({ action: 'overview' })).body, /非全文/)
  assert.match(
    selection(
      {
        source: '必剪',
        rows: cues([{ start_time: 93000, end_time: 94000, transcript: '测试' }], true),
      },
      {},
    ),
    /01:33/,
  )
})
test('弹幕解析、顶底与时间关键词过滤及损坏数据', async () => {
  const data = Buffer.from([10, 9, 16, 100, 24, 5, 58, 3, 97, 98, 99])
  assert.equal(parseDm(data)[0].text, 'abc')
  assert.throws(() => parseDm(data.subarray(0, 6)), /格式异常/)
  const net = { signal, request: async () => ({ data }) }
  assert.match(await danmaku(net, video, { style: 'top', to: 5, keyword: 'AB' }), /匹配 1 条/)
  assert.match(await danmaku(net, video, { style: 'bottom', to: 5 }), /匹配 0 条/)
})
test('评论与楼中楼分开请求，不把空列表当作没有评论', async () => {
  const seen = [],
    net = {
      json: async (url) => {
        seen.push(url)
        return { replies: [] }
      },
    }
  assert.match(await comments(net, video, { order: 'latest', root: '' }), /非全部历史/)
  await comments(net, video, { root: '123', page: 2 })
  assert.match(seen[1], /reply\/reply\?.*pn=2.*root=123/)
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
  const d = toolOptions(ctx, { cache, received: 0 }),
    args = { action: 'frame', url: video.bvid, at: 2 }
  const r = await d.execute(args, { signal })
  assert.equal(d.output.render(args, r)[1].type, 'image')
  assert.ok(d.output.presentationMeta(args, r)['dsh-go/view'])
})
