import sharp from 'sharp'
import test from 'node:test'
import { assertV4RowAdmission } from '@deepseek-ai/dsh-session-format-v3-to-v4'
import assert from 'node:assert/strict'
import qrCode from 'qrcode-generator'
import { target, parse, onlyLink } from '../lib/links.js'
import { inputSchema } from '../lib/contract.js'
import { preStep } from '../lib/index.js'
import { watch } from '../lib/watch.js'
import { decodePoster, shareURL, posterFromMessage } from '../lib/poster.js'

const signal = new AbortController().signal
const base = 'https://www.bilibili.com/video/BV1xx411c7mD/',
  short = 'https://b23.tv/Test123'
const root = '9123456789012345678',
  child = '1234567',
  url = base + `?p=4&comment_root_id=${root}#reply${root}`
function fake() {
  const requests = [],
    data = new Map(),
    cache = {
      json: (k) => data.get(k),
      save: (k, v) => data.set(k, v),
      get: (k) => data.get(k),
      put: (k, v) => data.set(k, v),
    }
  const c = {
    oid: 123,
    rpid_str: root,
    type: 1,
    root_str: '0',
    member: { uname: '测试者' },
    like: 50,
    rcount: 21,
    content: {
      message: '原文&amp;评论',
      pictures: Array.from({ length: 8 }, (_, i) => ({
        img_src: `https://i0.hdslb.com/${i + 1}.png`,
        img_height: 2200,
      })),
    },
  }
  const net = {
    signal,
    async json(s) {
      requests.push(s)
      if (s.includes('/x/web-interface/view'))
        return {
          title: '投稿',
          bvid: 'BV1xx411c7mD',
          aid: 123,
          pages: Array(4).fill({ cid: 124, duration: 61 }),
        }
      if (s.includes('opus/detail'))
        return {
          item: {
            basic: { comment_id_str: '123', comment_type: 11 },
            modules: [{ module_title: { text: '图文' } }],
          },
        }
      if (s.includes('reply/detail')) return { root: c }
      if (s.includes('reply/reply'))
        return {
          page: { count: 1 },
          replies: [
            {
              rpid_str: '182',
              member: { uname: '回复者' },
              content: { message: '讨论', pictures: [{}] },
            },
          ],
        }
      throw Error('意外调用')
    },
    async request(s, opts) {
      requests.push(s)
      if (opts.short) return url
      assert.equal(opts.auth, undefined)
      return {
        data: await sharp({ create: { width: 120, height: 2200, channels: 3, background: '#fff' } })
          .png()
          .toBuffer(),
      }
    },
  }
  const run = (args = {}, visual = true) =>
    watch(net, cache, { url, ...args }, async () => assert.fail('意外授权请求'), visual)
  return { requests, run, c }
}
test('评论参数、裸锚点、短链和长编号不丢失，普通视频不变', async () => {
  assert.equal(parse(base + '#reply' + root).focus, root)
  assert.equal(parse(base + '?comment_root_id=' + root).focus, root)
  assert.ok(onlyLink(base + '#reply' + root))
  assert.equal(parse('(' + base + '#reply' + root + ')').focus, root)
  assert.ok(onlyLink('【一条评论】 ' + base + '#reply' + root + '!'))
  assert.equal(parse('(' + base + '?p=4)').p, 4)
  assert.equal(parse(base + '?comment_on=1').focus, undefined)
  assert.deepEqual(await target({ request: async () => url }, short), {
    bvid: 'BV1xx411c7mD',
    p: 4,
    focus: root,
    thread: root,
  })
  assert.equal(parse(`https://m.bilibili.com/video/av123#reply${root}`).aid, '123')
  assert.equal(parse(`https://t.bilibili.com/555#reply${child}`).focus, child)
  await assert.rejects(target({ request: async () => url }, short + '#reply123'), /不一致/)
  assert.throws(() => parse(base + '?comment_root_id=foo'), /无效/)
  assert.throws(() => parse(base + '?comment_root_id=1&comment_root_id=2'), /冲突/)
})
test('只读目标评论原文，不下载图片、字幕或媒体', async () => {
  const { requests, run } = fake()
  const r = await run({ url: short, action: 'comment' })
  assert.match(r.body, /原文&评论/)
  assert.match(r.summary, /共 8 图/)
  assert.equal(requests.length, 3)
  assert.equal(new URL(requests.at(-1)).searchParams.get('root'), root)
  assert.equal((await run({ url: base, action: 'comment', root })).title, '测试者 的主评论')
  await assert.rejects(run({ url: base, action: 'comment' }), /没有具体评论/)
  assert.match((await run({}, false)).summary, /未请求配图/)
})
test('八图按 3+3+2 翻页，保留原图编号；可单独读取长图第二段', async () => {
  const { run, requests } = fake()
  for (const [page, count] of [
    [1, 3],
    [2, 3],
    [3, 2],
  ]) {
    const r = await run({ page })
    assert.equal(r.images.length, count)
    assert.ok(r.images[0].note.includes(`${(page - 1) * 3 + 1}/8`))
  }
  assert.deepEqual(
    requests.filter((s) => s.endsWith('.png')).map((s) => new URL(s).pathname),
    Array.from({ length: 8 }, (_, i) => `/${i + 1}.png`),
  )
  const r = await run({ action: 'picture', picture: 7, section: 2 })
  assert.match(r.images[0].note, /第 2 段/)
  assert.equal((await sharp(r.images[0].data).metadata()).height, 700)
  await assert.rejects(run({ action: 'picture', picture: 9 }), /共 8 张/)
  assert.match((await run({ action: 'picture', picture: 4, section: 3 })).summary, /只有 2 段/)
  await assert.rejects(run({ page: 4 }), /无此预览页/)
})
test('评论不存在、编号冲突、跨视频和错误图片来源均不替换或外发', async () => {
  for (const change of [{ oid: 234 }, { rpid_str: '999' }, { root_str: '123' }, { type: 12 }]) {
    const { run, c, requests } = fake()
    Object.assign(c, change)
    await assert.rejects(run(), /不一致|不匹配/)
    assert.equal(requests.length, 2)
  }
  const { run, c, requests } = fake()
  c.content.pictures = [{ img_src: 'https://other.example/picture.jpg' }]
  assert.match((await run()).summary, /未取得/)
  assert.equal(requests.length, 2)
  await assert.rejects(run({ root: '5', action: 'picture', picture: 1 }), /不符/)
})
test('二级评论精确定位，查讨论自动归属主楼，图文评论复用真实类型', async () => {
  const { run, c, requests } = fake()
  c.rpid_str = child
  c.root_str = root
  const link = base + `?comment_root_id=${root}&comment_secondary_id=${child}#reply${root}`
  assert.match((await run({ url: link, action: 'text' })).body, /楼中楼回复/)
  const r = await run({ url: link, action: 'comments' })
  assert.match(r.body, /讨论〔附 1 图〕/)
  assert.equal(new URL(requests.at(-1)).searchParams.get('root'), root)
  c.type = 11
  assert.match(
    (await run({ url: 'https://t.bilibili.com/55#reply' + child, action: 'comment' })).body,
    /图文/,
  )
  assert.equal(new URL(requests.at(-1)).searchParams.get('type'), '11')
})
test('只允许 B 站内容二维码；去掉跟踪参数，拒绝登录码和外站', () => {
  assert.equal(shareURL(short + '?share_source=foo'), short)
  assert.equal(shareURL(url), url)
  for (const bad of [
    'https://passport.bilibili.com/login',
    short + '?qrcode_key=x',
    'https://b23.tv.evil.test/Test123',
    'https://a@b23.tv/abc',
    'javascript:alert(1)',
    '外链 ' + url,
    'https://b23.tv/abc/xyz',
    base,
  ])
    assert.equal(shareURL(bad), '')
})
test('单张真实二维码样式的模拟海报可在聊天前置步骤离线识别，不读取无关消息', async () => {
  const qr = qrCode(0, 'M')
  qr.addData(short)
  qr.make()
  const tile = Buffer.from(qr.createDataURL(4, 16).split(',')[1], 'base64')
  const data = await sharp({ create: { width: 650, height: 980, channels: 3, background: '#fff' } })
    .composite([
      {
        input: { create: { width: 75, height: 38, channels: 3, background: '#ff75ab' } },
        left: 512,
        top: 64,
      },
      { input: tile, left: 482, top: 810 },
    ])
    .webp()
    .toBuffer()
  const img = { type: 'image', attachment: { bytes: data.length, width: 650, height: 980 } }
  const m = { role: 'user', source: { kind: 'user' }, content: [img] }
  const attachments = {
    readImage: async (ref) => {
      assert.equal(ref, img.attachment)
      return { data }
    },
  }
  const orig = { kind: 'enter', messages: [m], startsRequestSeries: true }
  const result = await preStep(
    { messages: [m], signal },
    async () => orig,
    attachments,
    (x) => x,
  )
  assert.equal(result.messages.length, 2)
  assertV4RowAdmission({ type: 'agent/inbox/spliced', data: { inserted: result.messages } })
  assert.equal(result.messages.at(-1).source.kind, 'plugin:local-bili-view')
  assert.ok(result.messages.at(-1).content[0].text.includes(short))
  assert.ok(result.startsRequestSeries)
  assert.equal(await decodePoster(tile, true, signal), short)
  const fail = { readImage: () => assert.fail('不应读取') }
  for (const msg of [
    { ...m, source: { kind: 'plugin' } },
    { ...m, role: 'assistant' },
    { ...m, content: [img, img] },
    { ...m, content: [img, { type: 'text', text: '不要扫码，只看配图' }] },
  ])
    assert.equal(await posterFromMessage(fail, msg, signal), '')
  assert.equal(
    await preStep({ messages: [m] }, async () => ({ kind: 'reject' }), fail).then((r) => r.kind),
    'reject',
  )
  const bad = { ...m, content: [img, { type: 'text', text: '请识别评论海报' }] }
  const warning = await preStep(
    { messages: [bad], signal },
    async () => orig,
    { readImage: async () => ({ data: Buffer.from('broken') }) },
    (x) => x,
  )
  assert.match(warning.messages.at(-1).content[0].text, /未识别到有效/)
  assertV4RowAdmission({ type: 'user/message', data: warning.messages.at(-1) })
  assert.equal(warning.messages.at(-1).source.kind, 'plugin:local-bili-view')
  assert.ok(inputSchema.properties.action.enum.includes('comment'))
})
