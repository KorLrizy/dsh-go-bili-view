import sharp from 'sharp'
import { spawn } from 'node:child_process'
import { MB, Notice, clock } from './runtime.js'
import { query, mediaURL } from './net.js'

// Crop a few evenly distributed cells instead of sending entire 10x10 contact sheets.
export async function overview(net, v, cache) {
  const key = 'preview:' + v.cid
  const old = cache.get(key),
    note = cache.json(key + ':legend')
  if (old && note) return { data: old, note }
  const info = await net.json(query('/x/player/videoshot', { bvid: v.bvid, cid: v.cid, index: 1 }))
  const { image: urls, img_x_len: x, img_y_len: y, img_x_size: w, img_y_size: h } = info
  if (
    !Array.isArray(urls) ||
    !urls.length ||
    ![x, y, w, h].every((n) => Number.isSafeInteger(n) && n > 0 && n <= 2048) ||
    x * y > 1024 ||
    x * y * w * h > 40e6
  )
    throw new Notice('本集没有可用的进度预览')
  const times = Array.isArray(info.index) ? info.index.slice(1) : []
  const per = x * y,
    count = Math.min(per * urls.length, times.length || per * urls.length)
  const grid = Math.min(count, 12),
    cols = Math.min(3, grid),
    width = 416,
    height = Math.round((width * h) / w)
  if (height > 900 || height < 48) throw new Notice('预览尺寸异常')
  const tiles = [],
    labels = [],
    sheets = new Map()
  // Limit large courses to three sheets, distributed across the selected part.
  const selected =
    urls.length <= 3 ? urls.map((_, i) => i) : [0, Math.floor(urls.length / 2), urls.length - 1]
  const slots = selected.flatMap((i) =>
    Array.from({ length: Math.max(0, Math.min(per, count - i * per)) }, (_, j) => i * per + j),
  )
  for (let i = 0; i < grid && i < slots.length; i++) {
    const k = slots[Math.round((i * (slots.length - 1)) / Math.max(1, grid - 1))],
      sheet = Math.floor(k / per),
      cell = k % per
    if (!sheets.has(sheet)) {
      const { data } = await net.request(mediaURL(urls[sheet]), { max: 6 * MB, media: true })
      sheets.set(sheet, data)
    }
    const input = await sharp(sheets.get(sheet), { limitInputPixels: 40e6 })
      .extract({ left: (cell % x) * w, top: Math.floor(cell / x) * h, width: w, height: h })
      .resize(width, height)
      .jpeg({ quality: 86 })
      .toBuffer()
    tiles.push({ input, left: (i % cols) * width, top: Math.floor(i / cols) * height })
    labels.push(Number.isFinite(times[k]) ? clock(times[k]) : '时间未知')
  }
  const data = await sharp({
    create: {
      width: width * cols,
      height: height * Math.ceil(tiles.length / cols),
      channels: 3,
      background: '#151515',
    },
  })
    .composite(tiles)
    .jpeg({ quality: 88 })
    .toBuffer()
  const legend = `进度预览抽样，每行 ${cols} 格，依次为 ${labels.join('、')}。时间来自预览索引，不代表逐帧观看。`
  cache.put(key, data)
  cache.save(key + ':legend', legend)
  return { data, note: legend }
}

// ISO BMFF Segment Index: read only the initialization prefix and one independently
// decodable fragment. No remote URL or authorization data is passed to ffmpeg.
export function segmentAt(buf, at) {
  const mark = buf.indexOf('sidx', 4, 'ascii')
  if (mark < 4 || mark + 28 > buf.length) return null
  const end = mark - 4 + buf.readUInt32BE(mark - 4),
    version = buf[mark + 4],
    scale = buf.readUInt32BE(mark + 12)
  if (!scale || end > buf.length || version > 1 || mark + (version ? 36 : 28) > end) return null
  let pos = mark + 16
  function number() {
    const n = version ? Number(buf.readBigUInt64BE(pos)) : buf.readUInt32BE(pos)
    pos += version ? 8 : 4
    return n
  }
  let start = number(),
    offset = end + number()
  pos += 2
  const refs = buf.readUInt16BE(pos)
  pos += 2
  if (pos + 12 * refs > end || !Number.isSafeInteger(offset) || !Number.isSafeInteger(start))
    return null
  for (let i = 0; i < refs; i++, pos += 12) {
    const size = buf.readUInt32BE(pos),
      ticks = buf.readUInt32BE(pos + 4)
    if (size >= 2 ** 31 || !size || !ticks || !Number.isSafeInteger(offset + size)) return null
    if (at * scale >= start && at * scale < start + ticks)
      return { offset, size, seek: at - start / scale }
    start += ticks
    offset += size
  }
  return null
}
export function decode(data, seek, signal) {
  return new Promise((resolve, reject) => {
    const ff = spawn(
      'ffmpeg',
      [
        '-v',
        'error',
        '-nostdin',
        '-threads',
        '2',
        '-protocol_whitelist',
        'pipe',
        '-f',
        'mov',
        '-i',
        'pipe:0',
        '-ss',
        String(seek),
        '-frames:v',
        '1',
        '-vf',
        'scale=min(1600\\,iw):-2',
        '-threads',
        '1',
        '-q:v',
        '3',
        '-c:v',
        'mjpeg',
        '-f',
        'image2pipe',
        'pipe:1',
      ],
      {
        env: { PATH: process.env.PATH },
        signal,
        timeout: 25000,
        stdio: ['pipe', 'pipe', 'ignore'],
      },
    )
    const out = []
    let n = 0
    ff.on('error', () => reject(new Notice('无法运行 FFmpeg，未核实画面')))
    ff.stdout.on('data', (b) => {
      n += b.length
      if (n > 5 * MB) ff.kill()
      else out.push(b)
    })
    ff.stdin.on('error', () => {})
    ff.stdin.end(data)
    ff.on('close', (code) =>
      code === 0 && n && n <= 5 * MB
        ? resolve(Buffer.concat(out))
        : reject(new Notice('该秒解码失败，请尝试前后 1 秒')),
    )
  })
}
export async function tracks(net, v) {
  const response = await net.json(
    query('/x/player/playurl', { bvid: v.bvid, cid: v.cid, qn: 80, fnval: 16, fnver: 0, fourk: 0 }),
    { auth: true },
  )
  if (!response?.dash) throw new Notice('当前没有可读取的音视频轨道，请检查权限')
  return response.dash
}
export async function budget(net, size, ask, v) {
  const known = Number.isSafeInteger(size) && size > 0
  if (known && net.media + size <= net.cap) return
  if (known && net.media + size > 80 * MB) throw new Notice('超过手机单次 80 MB 硬上限，已停止读取')
  const hint = known
    ? `预计本次共需 ${((net.media + size) / MB).toFixed(2)} MB`
    : '下载大小未知，可能要读取整条视频轨道'
  if (!(await ask('traffic', `${v.bvid} 第 ${v.p} 集：${hint}。仅这一次允许最多 80 MB 吗？`)))
    throw new Notice('未获本次流量授权，已停止补看；请勿再次自动尝试')
  net.cap = 80 * MB
}
export async function frame(net, v, cache, at, ask) {
  if (!Number.isFinite(at) || at < 0 || at >= v.duration) throw new Notice('时间不在当前分集内')
  const key = `frame:${v.cid}:${at}`,
    old = cache.get(key)
  if (old) return old
  const dash = await tracks(net, v)
  const stream = dash.video
    ?.filter((t) => t.codecid === 7 && t.id <= 80)
    .sort((a, b) => b.height - a.height)[0]
  if (!stream) throw new Notice('没有可解码的 AVC 视频轨')
  const url = mediaURL(stream.baseUrl || stream.base_url)
  const index = stream.SegmentBase?.indexRange || stream.segment_base?.index_range
  const spans = /^(\d+)-(\d+)$/.exec(index)
  let bytes,
    seek = at
  if (spans && Number(spans[2]) < MB) {
    const end = Number(spans[2])
    let prefix, seg
    try {
      prefix = (await net.request(url, { range: [0, end], media: true, max: end + 1 })).data
      seg = segmentAt(prefix, at)
    } catch (e) {
      net.signal.throwIfAborted()
      if (e.code !== 'RANGE_UNSUPPORTED') throw e
    }
    if (seg) {
      await budget(net, seg.size, ask, v)
      const part = await net.request(url, {
        range: [seg.offset, seg.offset + seg.size - 1],
        max: seg.size,
        media: true,
        timeout: 30000,
      })
      bytes = Buffer.concat([prefix.subarray(0, Number(spans[1])), part.data])
      seek = seg.seek
    }
  }
  if (!bytes) {
    let size = 0
    try {
      size = Number((await net.request(url, { method: 'HEAD' })).get('content-length'))
    } catch {
      net.signal.throwIfAborted()
    }
    await budget(net, size, ask, v)
    const readWhole = () =>
      net.request(url, { media: true, whole: true, max: net.cap - net.media, timeout: 45000 })
    try {
      bytes = (await readWhole()).data
    } catch (e) {
      if (e.recheckSize === undefined) throw e
      await budget(net, e.recheckSize, ask, v)
      bytes = (await readWhole()).data
    }
  }
  const image = await decode(bytes, seek, net.signal)
  cache.put(key, image)
  return image
}
