import sharp from 'sharp'
import test from 'node:test'
import assert from 'node:assert/strict'
import { watch } from '../lib/watch.js'
import { parse, onlyLink } from '../lib/links.js'
import { inputSchema } from '../lib/contract.js'

const uid = '123456789',
  url = 'UID:' + uid,
  home = 'https://space.bilibili.com/' + uid
const nav = {
  code: -101,
  data: {
    wbi_img: {
      img_url: 'https://i0.hdslb.com/' + 'a'.repeat(32) + '.png',
      sub_url: 'https://i0.hdslb.com/' + 'b'.repeat(32) + '.png',
    },
  },
}
const entry = (i, who = uid) => ({
  id: i,
  bv_id: 'BV' + String(i).padStart(10, '0'),
  upper: { mid: who },
  title: '标题' + i,
  intro: i === 5 ? 'Blender NPR' : '其他',
  cnt_info: { play: 1000 - i, danmaku: 0 },
  pubtime: 1797562800,
  duration: 86,
})
function fixture(handler) {
  const calls = [],
    images = [],
    ctrl = new AbortController(),
    storage = new Map()
  const cache = {
    signal: ctrl.signal,
    scope: 'anon',
    epoch: ctrl.signal,
    get: (k) => storage.get(k),
    put: (k, v) => storage.set(k, v),
    json: (k) => storage.get(k),
    save: (k, v) => storage.set(k, v),
  }
  const net = {
    signal: ctrl.signal,
    async request(u, opts) {
      if (u.endsWith('/nav')) {
        assert.ok(!opts.auth)
        return { data: Buffer.from(JSON.stringify(nav)) }
      }
      assert.ok(!opts.auth)
      images.push(u)
      return {
        data: await sharp({ create: { width: 180, height: 120, channels: 3, background: 'blue' } })
          .png()
          .toBuffer(),
      }
    },
    async json(u) {
      const { pathname: path, searchParams: q } = new URL(u)
      calls.push([path, q])
      if (path === '/x/web-interface/card')
        return {
          card: {
            name: '测试 UP',
            mid: uid,
            attention: 0,
            face: 'https://i0.hdslb.com/face.jpg',
            sign: '个人简介',
            Official: { title: '认证' },
          },
          space: { l_img: 'https://i0.hdslb.com/header.jpg' },
          follower: 232,
          archive_count: 181,
          article_count: 0,
          like_num: 900,
        }
      if (path.includes('/wbi/') || path.includes('medialist'))
        assert.ok(q.has('w_rid') && q.has('wts'))
      return handler(path, q)
    },
  }
  return {
    calls,
    images,
    run: (args, visual = true) => watch(net, cache, { url, ...args }, null, visual),
  }
}
test('空间入口：资料、投稿、动态、专栏、合集、系列与栏目链接', () => {
  for (const [path, tab] of [
    ['dynamic', 'feed'],
    ['upload/video', 'videos'],
    ['video', 'videos'],
    ['upload/article', 'articles'],
    ['lists', 'collections'],
    ['lists/321?type=season', 'collections'],
    ['channel/seriesdetail?sid=111&series_id=42', 'collections'],
  ]) {
    assert.ok(onlyLink(home + '/' + path))
    assert.equal(parse(home + '/' + path).tab, tab)
  }
  assert.equal(parse(home + '/lists/321?type=season').collection, 'season:321')
  assert.equal(parse(home + '/channel/seriesdetail?series_id=42').collection, 'series:42')
  assert.throws(() => parse(home + '/lists/123?type=other'))
  const params = inputSchema.properties
  for (const action of ['videos', 'profile', 'articles', 'collections', 'feed', 'cover'])
    assert.ok(params.action.enum.includes(action))
})
test('UID 概览独立获取投稿和动态，单个栏目出错仍保留其他栏目', async () => {
  const { run, calls, images } = fixture((path) => {
    if (path.includes('medialist')) return { media_list: [entry(1)] }
    throw Error('offline')
  })
  const v = await run({ action: 'overview' })
  assert.match(v.body, /个人简介/)
  assert.match(v.body, /标题1/)
  assert.match(v.summary, /未取得动态/)
  assert.ok(calls.some(([p]) => p.includes('feed/space')))
  assert.equal(images.length, 0)
})
test('资料卡投稿和栏目计数分开；无总播放量时不显示假零', async () => {
  const { run } = fixture((p) =>
    p.includes('/upstat')
      ? {}
      : p.includes('article')
        ? { articles: [], count: 9 }
        : { items_lists: { page: { total: 7 }, seasons_list: [] } },
  )
  const r = await run({ action: 'profile' })
  assert.match(r.body, /关注 0/)
  assert.match(r.body, /认证：认证/)
  assert.match(r.body, /视频总播放 未提供/)
  assert.match(r.summary, /资料卡投稿数 181 · 专栏含笔记 9 · 合集及系列 7/)
})
test('独立视频列表可按播放排序、排除非主投、翻页去重、跨页查描述', async () => {
  const { run, calls } = fixture((p, q) => {
    assert.match(p, /medialist/)
    assert.equal(q.get('biz_id'), uid)
    return q.has('oid')
      ? { media_list: [entry(3), entry(5)] }
      : { media_list: [entry(1), entry(2, '333'), entry(3)], has_more: true }
  })
  const a = await run({ action: 'videos', order: 'views' })
  assert.match(a.body, /cursor=3/)
  assert.match(a.body, /另排除 1/)
  assert.doesNotMatch(a.body, /标题2/)
  assert.match(a.body, /01:26/)
  assert.match(a.body, /弹幕 0/)
  assert.equal(calls.at(-1)[1].get('sort_field'), '2')
  const top = await run({ action: 'videos', order: 'views', limit: 1 })
  assert.match(top.summary, /展示前 1 条/)
  assert.doesNotMatch(top.body, /标题3/)
  assert.match(top.body, /skip=1/)
  assert.doesNotMatch(top.body, /下一页 page=/)
  const rest = await run({ action: 'videos', order: 'views', limit: 1, skip: 1 })
  assert.match(rest.body, /标题3/)
  assert.doesNotMatch(rest.body, /标题1/)
  assert.match(rest.body, /cursor=3/)
  const b = await run({ action: 'videos', order: 'latest', pages: 2, keyword: 'blender npr' })
  assert.match(b.summary, /读取 3 条，匹配 1 条/)
  assert.match(b.body, /标题5/)
  assert.equal(calls.at(-1)[1].get('sort_field'), '1')
  assert.equal(calls.at(-1)[1].get('oid'), '3')
  await run({ action: 'videos', page: 7, cursor: '4123456' })
  assert.equal(calls.at(-1)[1].get('oid'), '4123456')
  await assert.rejects(run({ action: 'videos', page: 7 }), /游标/)
  await assert.rejects(run({ action: 'videos', pages: 5 }), /4 页/)
})
test('明确的空末页不是错误，不伪造投稿总数', async () => {
  const { run } = fixture(() => ({ media_list: null, has_more: false, total_count: 164 }))
  const r = await run({ action: 'videos', cursor: '987654321', page: 5 })
  assert.match(r.summary, /空页/)
  assert.doesNotMatch(r.body, /164|下一页 page/)
})
test('动态按类别筛选，跨页保留不透明游标，单页故障不得伪报读完', async () => {
  const item = (id, type, text) => ({
    id_str: String(id),
    type,
    modules: { module_dynamic: { desc: { text } } },
  })
  const { run } = fixture((p, q) => {
    if (q.get('offset') === 'A+B=')
      return { items: [item(2, 'DYNAMIC_TYPE_FORWARD', 'NPR')], has_more: true, offset: 'B=' }
    if (q.get('offset') === 'B=') throw Error('offline')
    return { items: [item(1, 'DYNAMIC_TYPE_DRAW', 'NPR')], has_more: true, offset: 'A+B=' }
  })
  const r = await run({ url: home + '/dynamic', filter: 'forward', pages: 3, keyword: 'npr' })
  assert.match(r.summary, /读取 2 条，匹配 1 条/)
  assert.match(r.body, /转发/)
  assert.match(r.body, /请求未完成/)
  assert.match(r.body, /cursor=B=/)
})
test('重复和缺失的分页位置不能被视为全部读完', async () => {
  const { run } = fixture(() => ({ items: [], has_more: true, offset: 'a' }))
  assert.match((await run({ action: 'feed', pages: 4 })).summary, /不完整/)
  await assert.rejects(run({ action: 'feed', page: 4 }), /重复/)
  const bad = fixture(() => ({ items: [], has_more: true }))
  assert.match((await bad.run({ action: 'feed' })).body, /缺少下一页/)
})
test('区分普通专栏和笔记，按正确页码续查', async () => {
  const { run } = fixture((p, q) => ({
    articles: [
      {
        id: q.get('pn'),
        title: '文章',
        author: { mid: uid },
        category: { id: q.get('pn') === '1' ? 42 : 15 },
        stats: { view: 0 },
      },
    ],
    count: 31,
    ps: 30,
    pn: q.get('pn'),
  }))
  const r = await run({ action: 'articles', pages: 2 })
  assert.match(r.body, /笔记 · cv1/)
  assert.match(r.body, /专栏 · cv2/)
  assert.match(r.summary, /平台共 31 条/)
})
test('查询合集、系列并验证其归属，不把相同数字 ID 混用', async () => {
  const season = { meta: { mid: uid, season_id: 13, total: 2, name: '合集甲' } },
    series = { meta: { mid: uid, series_id: 13, total: 1, name: '系列乙' } }
  const { run } = fixture((p, q) => {
    if (p.endsWith('series_list'))
      return { items_lists: { page: { total: 2 }, seasons_list: [season], series_list: [series] } }
    if (p.endsWith('/series')) return series
    if (p.endsWith('/archives')) return { archives: [entry(5)] }
    return { ...season, archives: [entry(1), entry(2)] }
  })
  const r = await run({ action: 'collections' })
  assert.match(r.body, /season:13/)
  assert.match(r.body, /series:13/)
  assert.match((await run({ url: home + '/lists/13?type=season' })).body, /标题2/)
  assert.match((await run({ action: 'collections', collection: 'series:13' })).body, /标题5/)
  await assert.rejects(run({ action: 'collections', collection: 'season:99' }), /无法确认/)
})
test('按需读取头像、头图与视频封面，不向图床携带登录状态', async () => {
  const { run, images } = fixture(() => ({
    aid: 5,
    title: '测试',
    owner: { name: '甲' },
    pic: 'https://i0.hdslb.com/cover.jpg',
    pages: [{ cid: 1, duration: 20 }],
  }))
  for (const picture of [1, 2])
    assert.equal((await run({ action: 'picture', picture })).images.length, 1)
  assert.match((await run({ action: 'cover', url: 'BV1xx411c7mD' })).summary, /非视频画面/)
  assert.deepEqual(
    images.map((s) => new URL(s).pathname),
    ['/face.jpg', '/header.jpg', '/cover.jpg'],
  )
  await assert.rejects(run({ action: 'picture', picture: 2 }, false), /未下载/)
  await assert.rejects(run({ action: 'videos', url: 'BV1xx411c7mD' }), /UID/)
})
