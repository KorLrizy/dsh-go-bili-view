import sharp from 'sharp'
import test from 'node:test'
import assert from 'node:assert/strict'
import { parse, target, onlyLink } from '../lib/links.js'
import { Net } from '../lib/net.js'
import { opusPost, dynamicPost } from '../lib/posts.js'
import { watch } from '../lib/watch.js'
import { toolOptions } from '../lib/index.js'

const id = '1000000000000000001',
  url = 'https://www.bilibili.com/opus/' + id
const signal = new AbortController().signal
const paragraph = (words) => ({
  text: { nodes: [{ word: { words } }, { rich: { text: '[赞]' } }] },
})
const pics = (n) =>
  Array.from({ length: n }, (_, i) => ({ url: `http://i0.hdslb.com/bfs/new_dyn/${i}.jpg` }))
function sample(text = '你好') {
  return {
    basic: { comment_type: 11, comment_id_str: '12345678' },
    modules: [
      { module_top: { display: { album: { pics: pics(2) } } } },
      { module_title: { text: '例子' } },
      { module_author: { name: '作者', mid: 123, pub_ts: '1797902017' } },
      {
        module_content: {
          paragraphs: [
            paragraph(text),
            { pic: { pics: pics(4) } },
            { code: { content: 'print(1)' } },
          ],
        },
      },
      { module_stat: { like: { count: 0 }, comment: { count: 30 }, forward: { count: 1 } } },
    ],
  }
}
function session() {
  const m = new Map()
  return {
    get: (k) => m.get(k),
    put: (k, v) => m.set(k, v),
    epoch: new AbortController().signal,
    scope: 'anon',
    signal,
  }
}
test('图片动态、主页、CV、移动端专栏及短链，保留长编号', async () => {
  for (const [s, k, v] of [
    [url, 'opus', id],
    ['https://t.bilibili.com/' + id, 'dynamic', id],
    ['https://m.bilibili.com/dynamic/' + id, 'dynamic', id],
    ['cv1234567', 'article', '1234567'],
    ['https://www.bilibili.com/read/cv1234567/', 'article', '1234567'],
    ['https://www.bilibili.com/read/mobile?id=215', 'article', '215'],
    ['https://m.bilibili.com/read/mobile/215', 'article', '215'],
    ['UID:123', 'space', '123'],
    ['https://space.bilibili.com/123/dynamic', 'space', '123'],
    ['https://m.bilibili.com/space/123', 'space', '123'],
  ]) {
    assert.deepEqual(parse(s), {
      kind: k,
      id: v,
      ...(s.endsWith('/dynamic') ? { tab: 'feed' } : {}),
    })
    assert.ok(onlyLink(s), s)
  }
  assert.deepEqual(
    await target(
      { request: async () => `https://m.bilibili.com/opus/${id}?share_session_id=ignore` },
      'https://b23.tv/Example',
    ),
    { kind: 'opus', id },
  )
  await assert.rejects(
    target({ request: async () => `https://outside.invalid/?next=${url}` }, 'https://b23.tv/aa'),
  )
  assert.throws(() => parse('https://t.bilibili.com.evil.invalid/' + id))
  assert.throws(() => parse('https://www.bilibili.com/opus/123abc'))
  assert.ok(!onlyLink('只查楼中楼 ' + url))
})
test('图文标题、作者、统计、顶部相册和文内图片去重', () => {
  const p = opusPost(sample())
  assert.equal(p.pics.length, 4)
  assert.equal(p.reply.aid, '12345678')
  assert.match(p.stats, /赞 0 · 评论 30 · 转发 1/)
  assert.ok(p.lines.includes('你好[赞]'))
  assert.ok(p.lines.includes('print(1)'))
  assert.throws(() => opusPost({ modules: [{ module_blocked: {} }] }), /不可见/)
})
test('图文预览限三张，指定图片、无视觉、缓存及缺图提示', async () => {
  const data = await sharp({ create: { width: 20, height: 90, channels: 3, background: 'white' } })
    .png()
    .toBuffer()
  const fetched = []
  let lookups = 0
  const net = {
    signal,
    json: async () => {
      lookups++
      return { item: sample() }
    },
    request: async (u, opts) => {
      assert.ok(!opts.auth)
      fetched.push(u)
      return { data }
    },
  }
  const c = session(),
    run = (a, visual = true) => watch(net, c, { url, ...a }, null, visual)
  assert.equal((await run({})).images.length, 3)
  assert.equal(fetched.length, 3)
  const r = await run({ action: 'picture', picture: 4 })
  assert.match(r.images[0].note, /图 4/)
  assert.match(fetched.at(-1), /3.jpg$/)
  await run({})
  assert.equal(lookups, 1)
  assert.equal(fetched.length, 4)
  assert.match((await run({}, false)).summary, /未下载/)
  await assert.rejects(run({ action: 'picture', picture: 5 }), /共 4 张/)
  net.request = async () => {
    throw new Error('offline')
  }
  assert.match((await run({ action: 'picture', picture: 1 })).summary, /未取得/)
})
test('工具呈现多张图片且卡片不超出预算', () => {
  const d = toolOptions({}, {}),
    v = { title: '图文', status: '测试', text: '预览', images: [{ name: '1' }, { name: '2' }] }
  assert.deepEqual(
    d.output.render({}, v).map((i) => i.type),
    ['text', 'image', 'image'],
  )
  assert.ok(Buffer.byteLength(JSON.stringify(d.output.presentationMeta({}, v))) < 8192)
})
test('正文长文续页、关键词和纯文字模式', async () => {
  const net = { signal, json: async () => ({ item: sample('图'.repeat(4850) + '尾段') }) },
    c = session()
  const run = (args) => watch(net, c, { url, action: 'text', ...args })
  assert.match((await run({})).body, /page=2/)
  assert.match((await run({ page: 2 })).body, /尾段/)
  assert.doesNotMatch((await run({ keyword: 'print' })).body, /尾段/)
  await assert.rejects(run({ page: 3 }), /仅有 2 页/)
})
test('转发分层、原帖链接、删除状态和转发评论归属', async () => {
  const item = {
    type: 'DYNAMIC_TYPE_FORWARD',
    basic: { comment_type: 17, comment_id_str: id },
    modules: { module_author: { name: '甲' }, module_dynamic: { desc: { text: '转一下' } } },
    orig: {
      id_str: '123',
      modules: {
        module_author: { name: '乙' },
        module_dynamic: { major: { opus: { summary: { text: '原文' }, pics: pics(1) } } },
      },
    },
  }
  const net = {
    signal,
    json: async (u) => (u.includes('opus/detail') ? { fallback: {} } : { item }),
  }
  const out = await watch(net, session(), { url, action: 'text' })
  assert.match(out.body, /甲[\s\S]*转一下[\s\S]*原帖卡片[\s\S]*乙[\s\S]*原文/)
  assert.equal(dynamicPost(item).reply.aid, id)
  assert.equal(opusPost({ ...sample(), orig: item.orig }).original.author, '乙')
  assert.match(dynamicPost({ ...item, orig: null }).warnings.join(''), /原帖不可见/)
})
test('评论、楼中楼用动态自己的类型和编号，末页不诱导翻页', async () => {
  const calls = [],
    net = {
      signal,
      json: async (u) => {
        calls.push(u)
        return u.includes('opus/detail')
          ? { item: sample() }
          : { page: { count: 1, size: 20 }, replies: [{ rpid: 1, content: { message: '好' } }] }
      },
    }
  const r = await watch(net, session(), { url, action: 'comments', root: '420' })
  assert.match(calls[1], /reply\/reply\?type=11&oid=12345678.*root=420/)
  assert.doesNotMatch(r.body, /page=2/)
})
test('专栏迁移到新图文及旧 HTML 只读提取', async () => {
  const item = sample()
  item.basic.comment_type = 12
  const net = { signal, request: async () => url, json: async () => ({ item }) }
  const read = () => watch(net, session(), { url: 'cv123', action: 'text' })
  assert.match((await read()).body, /专栏/)
  net.request = async () => null
  net.json = async () => ({
    title: '旧版',
    content:
      '<p>原文&amp;图片</p><script>IGNORE</script><img data-src="https://i0.hdslb.com/a.jpg">',
  })
  const old = await read()
  assert.match(old.body, /原文&图片/)
  assert.doesNotMatch(old.body, /IGNORE/)
  net.request = async () => `https://other.invalid/opus/${id}`
  await assert.rejects(read(), /未跳转/)
})
test('UP 主页按游标翻页，并且仅在该页筛选关键词', async () => {
  const net = {
    signal,
    json: async (u) => {
      if (u.includes('/card')) return { card: { name: '甲', sign: '示例' }, follower: 2 }
      const next = new URL(u).searchParams.get('offset') === '222'
      return {
        items: [
          {
            id_str: id,
            modules: { module_dynamic: { desc: { text: next ? '下一条' : '第一条' } } },
          },
        ],
        has_more: !next,
        offset: '222',
      }
    },
  }
  const read = (page, keyword) => watch(net, session(), { url: 'UID:123', page, keyword })
  assert.match((await read(2, '下')).body, /下一条/)
  assert.match((await read(1, '下')).body, /匹配 0 条/)
  await assert.rejects(read(3), /前 2 页/)
})
test('验证码或访问受限不被当成空文稿，不向外站发凭据', async () => {
  let calls = 0
  const net = new Net(signal, 'mock', undefined, async (u, opts) => {
    calls++
    if (u.hostname === 'www.bilibili.com') {
      assert.ok(!opts.headers.Cookie)
      return new Response(null, { status: 301, headers: { location: url } })
    }
    assert.equal(u.hostname, 'api.bilibili.com')
    return Response.json({ code: -352 })
  })
  await assert.rejects(watch(net, session(), { url: 'cv123' }), /要求验证/)
  assert.equal(calls, 2)
})
