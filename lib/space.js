import { clean, clock, Notice, reason } from './runtime.js'
import { query } from './net.js'
import { feedPage, snapshot } from './posts.js'
import { spaceQuery } from './space-api.js'
import { picture } from './photos.js'

export const spaceActions = {
  profile: '主页资料',
  videos: '视频投稿',
  feed: '空间动态',
  articles: '专栏与笔记',
  collections: '合集与系列',
}
const head = (uid) => `https://space.bilibili.com/${uid}`
const date = (n) =>
  Number(n) > 0 && Number(n) < 1e11
    ? new Date((Number(n) + 28800) * 1000).toISOString().slice(0, 10)
    : '日期未知'
const numeric = (n) => (n !== null && n !== undefined && /^\d+$/.test(String(n)) ? String(n) : '')
const val = (n) => numeric(n) || '未提供'
const validId = (n) =>
  (typeof n === 'string' && /^[1-9]\d{0,19}$/.test(n)) || (Number.isSafeInteger(n) && n > 0)
    ? String(n)
    : ''
const bv = (id) => (/^BV[a-z\d]{10}$/i.test(id) ? id : '')
const shortTitle = (s) => clean(s, 150)
const words = (s) => clean(s, 80).toLowerCase().split(/\s+/).filter(Boolean)
const matches = (text, terms) => terms.every((w) => text.toLowerCase().includes(w))
const join = (lines) => lines.filter(Boolean).join('\n')
function checkOwner(mid, uid) {
  if (mid != null && String(mid) !== uid)
    throw new Notice('平台返回的作者与指定 UID 不一致，未混入该内容')
}
function result(uid, title, summary, lines, images = []) {
  return { title, summary, body: join([title, head(uid), summary, ...lines]), images }
}
async function optional(net, fn) {
  try {
    return await fn()
  } catch (e) {
    net.signal.throwIfAborted()
    return { warning: reason(e) }
  }
}
async function cardFor(net, cache, uid) {
  return snapshot(cache, 'card:' + uid, async () => {
    const d = await net.json(query('/x/web-interface/card', { mid: uid, photo: 1 }))
    if (!d?.card?.name) throw new Notice('未取得该 UID 的公开资料')
    const c = d.card
    checkOwner(c.mid, uid)
    return {
      name: clean(c.name, 70),
      sign: clean(c.sign, 500),
      cert: clean(c.Official?.title || c.Official?.desc || c.official_verify?.desc, 180),
      followers: d.follower ?? c.fans,
      following: c.attention,
      count: d.archive_count,
      likes: d.like_num,
      avatar: c.face,
      banner: d.space?.l_img || d.space?.s_img,
    }
  })
}
async function totalStats(net, cache, uid) {
  return snapshot(cache, 'totals:' + uid, async () => {
    const d = await net.json(query('/x/space/upstat', { mid: uid }), { auth: true })
    return { views: d?.archive?.view, reads: d?.article?.view, likes: d?.likes }
  })
}
function cardLines(card, stat) {
  if (card.warning) return ['资料暂不可用：' + card.warning]
  return [
    card.sign ? '简介：' + card.sign : '未提供个人简介',
    card.cert ? '认证：' + card.cert : '',
    `粉丝 ${val(card.followers)} · 关注 ${val(card.following)} · 资料卡投稿数 ${val(card.count)} · 获赞 ${val(stat?.likes ?? card.likes)}`,
    stat
      ? `视频总播放 ${val(stat.views)} · 专栏总阅读 ${val(stat.reads)}${stat.warning ? '（' + stat.warning + '）' : ''}`
      : '',
  ]
}
function videoInfo(item) {
  const id = bv(item.bv_id || item.bvid),
    counts = item.cnt_info || item.stat || {}
  return {
    id,
    title: shortTitle(item.title),
    intro: clean(item.intro ?? item.desc, 800),
    time: date(item.pubtime ?? item.pubdate),
    duration: Number(item.duration) > 0 ? clock(item.duration) : '时长未知',
    play: counts.play ?? counts.view,
    dm: counts.danmaku,
    cover: item.cover || item.pic,
  }
}
function videoLine(x) {
  return `${x.time} · ${x.duration} · ${x.id} · ${x.title} · 播放 ${val(x.play)}${numeric(x.dm) ? ' · 弹幕 ' + x.dm : ''}`
}
async function uploads(net, cache, uid, sort, offset) {
  return snapshot(cache, `uploads:${uid}:${sort}:${offset}`, async () => {
    const d = await spaceQuery(net, cache, '/x/v2/medialist/resource/list', {
      mobi_app: 'web',
      type: 1,
      biz_id: uid,
      otype: 2,
      ps: 50,
      direction: false,
      desc: true,
      sort_field: sort === 'views' ? 2 : 1,
      tid: 0,
      with_current: false,
      ...(offset ? { oid: offset } : {}),
    })
    if (d?.media_list === null && d.has_more === false)
      return { items: [], next: '', warning: '平台返回空页并停止翻页，不能据此推算全部投稿数' }
    if (!Array.isArray(d?.media_list))
      throw new Notice('未取得独立投稿目录，不能用动态代替投稿列表')
    const items = []
    let excluded = 0
    for (const row of d.media_list) {
      // Creator playlists can also contain collaborations submitted by someone else.
      if (validId(row.upper?.mid) !== uid) {
        excluded++
        continue
      }
      const item = videoInfo(row)
      if (item.id) items.push(item)
      else excluded++
    }
    const next = d.has_more ? validId(d.media_list.at(-1)?.id) : ''
    return {
      items,
      next,
      excluded,
      warning: d.has_more && !next ? '没有取得后续投稿游标，列表不完整' : '',
    }
  })
}
async function articlePage(net, cache, uid, page) {
  return snapshot(cache, `columns:${uid}:${page}`, async () => {
    const d = await spaceQuery(net, cache, '/x/space/wbi/article', {
      mid: uid,
      pn: page,
      ps: 30,
      sort: 'publish_time',
    })
    if (!Array.isArray(d?.articles) && d?.count !== 0)
      throw new Notice('专栏列表未返回，无法判断数量')
    if (d.pn && Number(d.pn) !== page) throw new Notice('平台未返回请求的专栏页码')
    const items = []
    for (const col of d.articles || []) {
      checkOwner(col.author?.mid, uid)
      const id = validId(col.id)
      if (!id) continue
      const note =
        [41, 42].includes(Number(col.category?.id)) || Number(col.category?.parent_id) === 41
      items.push({
        id: 'cv' + id,
        kind: note ? '笔记' : '专栏',
        title: shortTitle(col.title),
        time: date(col.publish_time),
        intro: clean(col.summary, 400),
        reads: col.stats?.view,
      })
    }
    return {
      items,
      total: d.count,
      next: page * (Number(d.ps) || 30) < d.count ? String(page + 1) : '',
    }
  })
}
async function collectionPage(net, cache, uid, page) {
  return snapshot(cache, `collections:${uid}:${page}`, async () => {
    const d = (
      await net.json(
        query('/x/polymer/web-space/seasons_series_list', {
          mid: uid,
          page_num: page,
          page_size: 20,
        }),
        { auth: true },
      )
    )?.items_lists
    if (
      !d?.page ||
      (!Array.isArray(d.seasons_list) && !Array.isArray(d.series_list) && d.page.total !== 0)
    )
      throw new Notice('平台没有提供合集列表')
    if (d.page.page_num && Number(d.page.page_num) !== page) throw new Notice('合集页码不匹配')
    const items = []
    for (const [kind, rows] of [
      ['season', d.seasons_list],
      ['series', d.series_list],
    ])
      for (const row of rows || []) {
        const m = row.meta || {}
        checkOwner(m.mid, uid)
        const id = validId(m[kind + '_id'])
        if (!id) continue
        items.push({
          id: `${kind}:${id}`,
          title: shortTitle(m.title || m.name),
          intro: clean(m.description, 200),
          total: m.total,
          kind: kind === 'season' ? '合集' : '系列',
        })
      }
    return {
      items,
      total: d.page.total,
      next: page * (Number(d.page.page_size) || 20) < d.page.total ? String(page + 1) : '',
    }
  })
}
async function contents(net, cache, uid, collection, page) {
  if (!/^(season|series):[1-9]\d{0,19}$/.test(collection))
    throw new Notice('请从合集目录选择编号，如 season:12345 或 series:67890')
  const [kind, id] = collection.split(':'),
    series = kind === 'series'
  return snapshot(cache, `contents:${uid}:${collection}:${page}`, async () => {
    const get = (path, args) => net.json(query(path, args), { auth: true })
    const meta = series ? (await get('/x/series/series', { series_id: id }))?.meta : null
    const verify = (m) => {
      if (validId(m?.mid) !== uid || validId(m?.[kind + '_id']) !== id)
        throw new Notice('无法确认该合集或系列属于此 UID，请核对编号')
    }
    if (series) verify(meta)
    const d = series
      ? await get('/x/series/archives', { mid: uid, series_id: id, pn: page, ps: 30, sort: 'desc' })
      : await get('/x/polymer/web-space/seasons_archives_list', {
          mid: uid,
          season_id: id,
          page_num: page,
          page_size: 30,
          sort_reverse: false,
        })
    const m = meta || d?.meta
    verify(m)
    if (!Array.isArray(d.archives)) throw new Notice('未获取到合集视频目录')
    if (Number(d.page?.num ?? d.page?.page_num ?? page) !== page)
      throw new Notice('合集未返回请求页码')
    const items = d.archives.map(videoInfo).filter((x) => x.id)
    const total = d.page?.total ?? m.total
    return {
      items,
      total,
      name: shortTitle(m.title || m.name),
      next: page * Number(d.page?.size || d.page?.page_size || 30) < total ? String(page + 1) : '',
    }
  })
}

const kinds = { post: '图文', video: '视频动态', forward: '转发' }
function entry(x, tab, terms) {
  if (tab === 'feed') {
    const at = terms.length ? x.text.toLowerCase().indexOf(terms[0]) : 0,
      start = Math.max(0, at - 40)
    return `${x.pinned ? '[置顶] ' : ''}${x.time} ${kinds[x.kind]} ${x.href}\n${start ? '…' : ''}${clean(x.text.slice(start), 230) || '未取得摘要'}${start + 230 < x.text.length ? '…' : ''} ${x.stats}`
  }
  if (tab === 'articles')
    return `${x.time} · ${x.kind} · ${x.id} · ${x.title} · 阅读 ${val(x.reads)}\n${clean(x.intro, 100)}`
  if (tab === 'collections') return `${x.kind} ${x.id} · ${x.title} · ${val(x.total)} 个视频`
  return videoLine(x)
}
function spaceTitle(card, uid) {
  return `${card.name || 'UP 主'} · UID ${uid}`
}
async function list(net, cache, uid, tab, a, card) {
  const page = a.page ?? 1,
    pages = a.pages ?? 1,
    terms = words(a.keyword),
    sort = a.order === 'views' ? 'views' : 'latest'
  const limit = a.limit ?? 60,
    skip = a.skip ?? 0
  if (!Number.isInteger(limit) || limit < 1 || limit > 60)
    throw new Notice('空间每次可展示 1 至 60 条')
  const cursorBased = tab === 'feed' || tab === 'videos',
    cursor = a.cursor?.trim() || ''
  if (!Number.isInteger(pages) || pages < 1 || pages > 4)
    throw new Notice('每次可连续查看 1 到 4 页')
  const validCursor = (s) =>
    tab === 'feed' ? /^[a-zA-Z0-9_.~:+/=%-]{1,512}$/.test(s) : !!validId(s)
  if (cursor && (!cursorBased || !validCursor(cursor)))
    throw new Notice('仅视频或动态可使用上次返回的有效续读游标')
  if (cursorBased && !cursor && page > 6) throw new Notice('较远的页请使用前一次查询返回的续读游标')
  const load = (n, key) => {
    if (tab === 'feed') return feedPage(net, cache, uid, key)
    if (tab === 'videos') return uploads(net, cache, uid, sort, key)
    if (tab === 'articles') return articlePage(net, cache, uid, n)
    if (tab === 'contents') return contents(net, cache, uid, a.collection, n)
    return collectionPage(net, cache, uid, n)
  }
  const seen = new Set(),
    visited = new Set(),
    entries = []
  let offset = cursor,
    warning = '',
    total,
    scanned = 0,
    rows = 0,
    matched = 0,
    used = 0,
    label = spaceActions[tab],
    next = '',
    excluded = 0
  for (let n = cursorBased && !cursor ? 1 : page; n < page + pages; n++) {
    if (cursorBased && visited.has(offset)) throw new Notice('游标重复，已停止，无法定位目标页')
    visited.add(offset)
    const d = await optional(net, () => load(n, offset))
    if (!d.items) {
      if (!scanned) throw new Notice(d.warning || '列表暂不可用')
      warning = d.warning
      break
    }
    if (n < page) {
      if (d.warning) throw new Notice(d.warning)
      if (!d.next) throw new Notice(`平台只提供了前 ${n} 页${label}`)
      if (!validCursor(d.next)) throw new Notice('当前页无法继续，请重新查看第一页')
      offset = d.next
      continue
    }
    if (tab === 'contents') label = `${d.name} · ${a.collection}`
    scanned++
    total = d.total
    next = d.next || ''
    excluded += d.excluded || 0
    for (const x of d.items) {
      if (x.id && seen.has(x.id)) continue
      if (x.id) seen.add(x.id)
      rows++
      if (tab === 'feed' && a.filter && a.filter !== 'all' && a.filter !== x.kind) continue
      if (!matches(x.text ?? `${x.title} ${x.intro || ''}`, terms)) continue
      matched++
      if (matched <= skip) continue
      const s = entry(x, tab, terms)
      if (
        entries.length === matched - skip - 1 &&
        used + s.length <= 12500 &&
        entries.length < limit
      ) {
        entries.push(s)
        used += s.length
      }
    }
    if (d.warning) {
      warning = d.warning
      break
    }
    if (!next) break
    if (cursorBased && (!validCursor(next) || visited.has(next))) {
      warning = '后续游标无效，列表不完整'
      next = ''
      break
    }
    offset = next
  }
  const title = spaceTitle(card, uid)
  const shown = skip + entries.length,
    moreMatches = shown < matched
  const summary = [
    label,
    tab === 'videos' ? (sort === 'views' ? '按播放量' : '按发布时间') : '',
    `第 ${page}${scanned > 1 ? '–' + (page + scanned - 1) : ''} 页`,
    numeric(total) ? `平台共 ${total} 条` : '',
    `读取 ${rows} 条，匹配 ${matched} 条`,
    skip
      ? `跳过 ${skip} 条，展示 ${entries.length} 条`
      : moreMatches
        ? `展示前 ${entries.length} 条`
        : '',
    warning,
  ]
    .filter(Boolean)
    .join(' · ')
  const tips = [
    tab === 'videos' ? '独立投稿目录，按平台返回顺序；不含转发。视频可用 BV 号继续查看。' : '',
    excluded ? `另排除 ${excluded} 条非此 UID 主投或编号不完整的记录。` : '',
    tab === 'feed' ? '动态卡片摘要，不代表原帖全文。' : '',
    tab === 'collections' ? '用 collections 加 collection=所列编号，按平台顺序查看目录。' : '',
    terms.length
      ? `仅匹配所读页的标题与简介或动态摘要：${terms.join(' + ')}，不含视频台词或图片文字。`
      : '',
    !rows ? '本次没有取得可展示条目，不能据此推断没有发布。' : '',
    moreMatches
      ? `本批尚有 ${matched - shown} 条匹配；保持原参数，仅改 skip=${shown} 续读，不要直接跳到下一批。`
      : '',
    !moreMatches &&
      (next
        ? `下一页 page=${page + scanned}${cursorBased ? '，cursor=' + next : ''}，保持同一 UID、排序与筛选，重置 skip=0。`
        : '平台未给出后续页，不代表全部历史均可见。'),
  ]
  return result(uid, title, summary, [...tips, ...entries])
}

export async function space(net, cache, t, a, visual) {
  const uid = t.id,
    action = a.action || 'overview'
  const explicit =
    t.tab || (a.keyword?.trim() || a.page > 1 || a.pages > 1 || a.cursor ? 'feed' : 'overview')
  let tab = action === 'overview' ? explicit : action === 'text' ? 'feed' : action
  if (!['overview', 'picture', ...Object.keys(spaceActions)].includes(tab))
    throw new Notice('请先选空间里的具体投稿，再查询评论、字幕或画面')
  const collection = a.collection?.trim() || t.collection
  if (tab === 'collections' && collection) {
    if (t.collection && t.collection !== collection) throw new Notice('指定编号与链接中的合集不符')
    tab = 'contents'
  }
  const card = await optional(net, () => cardFor(net, cache, uid))
  const title = spaceTitle(card, uid)
  if (tab === 'picture') {
    const key = { 1: 'avatar', 2: 'banner' }[a.picture],
      label = a.picture === 1 ? '头像' : '空间头图'
    if (!key) throw new Notice('查看空间图片：1 头像，2 头图')
    if (!card[key]) throw new Notice(card.warning || '该空间未提供' + label)
    if (!visual) throw new Notice('当前模型不能读图，未下载' + label)
    return result(
      uid,
      title,
      label,
      ['这是空间资料图片，不是视频画面。'],
      [{ data: await picture(net, cache, card[key], true), note: label }],
    )
  }
  if (!['overview', 'profile'].includes(tab))
    return list(net, cache, uid, tab, { ...a, collection }, card)
  if (tab === 'profile') {
    if (card.warning) throw new Notice(card.warning)
    const stat = await optional(net, () => totalStats(net, cache, uid))
    const articles = await optional(net, () => articlePage(net, cache, uid, 1))
    const groups = await optional(net, () => collectionPage(net, cache, uid, 1))
    const summary = `粉丝 ${val(card.followers)} · 资料卡投稿数 ${val(card.count)} · 专栏含笔记 ${val(articles.total)} · 合集及系列 ${val(groups.total)}`
    return result(uid, title, summary, [
      ...cardLines(card, stat),
      articles.warning,
      groups.warning,
      '统计按栏目分别展示，资料卡与可见列表口径可能不同。picture=1 头像，2 头图。',
    ])
  }
  const videos = await optional(net, () => uploads(net, cache, uid, 'latest', ''))
  const feed = await optional(net, () => feedPage(net, cache, uid, ''))
  const samples = videos.items?.slice(0, 5) || [],
    posts = feed.items?.slice(0, 5) || []
  const summary = `空间概览 · ${samples.length ? '投稿样本 ' + samples.length : '未取得投稿样本'} · ${posts.length ? '动态样本 ' + posts.length : '未取得动态样本'}`
  return result(uid, title, summary, [
    ...cardLines(card),
    '【近期视频 · 独立投稿目录】',
    videos.warning || (!samples.length ? '未返回可见视频' : ''),
    ...samples.map(videoLine),
    '【近期动态 · 包括转发和视频分享】',
    feed.warning || (!posts.length ? '未返回可见动态' : ''),
    ...posts.map((i) => entry(i, 'feed', [])),
    '仅展示样本。查完整栏目请分别用 videos、feed、articles、collections；统计用 profile。',
  ])
}
