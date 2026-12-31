import sharp from 'sharp'
import { Worker } from 'node:worker_threads'
import { MB } from './runtime.js'
import { parse } from './links.js'

// Never forward opaque QR data, query strings, tracking parameters or login codes.
export function shareURL(raw) {
  if (typeof raw !== 'string' || raw.length > 2048 || !/^https?:\/\/[^\s\\]+$/i.test(raw)) return ''
  try {
    const u = new URL(raw)
    if (u.username || u.password || u.port || u.searchParams.has('qrcode_key')) return ''
    const short = u.hostname === 'b23.tv' && /^\/[a-zA-Z0-9]{3,32}\/?$/.test(u.pathname)
    const post =
      ['www.bilibili.com', 'm.bilibili.com', 'bilibili.com'].includes(u.hostname) &&
      /^\/(?:video\/(?:BV[a-z0-9]{10}|av\d+)|opus\/\d+|dynamic\/\d+|read\/cv\d+)\/?$/i.test(
        u.pathname,
      )
    const dynamic = u.hostname === 't.bilibili.com' && /^\/\d+\/?$/.test(u.pathname)
    if (!short && !post && !dynamic) return ''
    const t = parse(raw)
    if (!t.short && !t.focus) return ''
    const safe = new URL('https://' + u.hostname + u.pathname)
    if (Number.isSafeInteger(t.p) && t.p > 0) safe.searchParams.set('p', t.p)
    if (t.thread) safe.searchParams.set('comment_root_id', t.thread)
    if (t.focus) safe.hash = 'reply' + t.focus
    return safe.href
  } catch {
    return ''
  }
}

async function scan(source, edge, signal) {
  const { data, info } = await source
    .resize({ width: edge, height: edge, fit: 'inside', withoutEnlargement: true })
    .toColourspace('srgb')
    .ensureAlpha()
    .raw()
    .toBuffer({ resolveWithObject: true })
  signal?.throwIfAborted()
  const pixels = new Uint8ClampedArray(data)
  return new Promise((resolve) => {
    const worker = new Worker(new URL('./scan-worker.js', import.meta.url), {
      workerData: { pixels, width: info.width, height: info.height },
      transferList: [pixels.buffer],
      execArgv: [],
      env: {},
      resourceLimits: { maxOldGenerationSizeMb: 64 },
    })
    let finished = false
    function finish(result = '') {
      if (finished) return
      finished = true
      clearTimeout(timer)
      signal?.removeEventListener('abort', cancel)
      void worker.terminate().catch(() => {})
      resolve(result)
    }
    const cancel = () => finish(),
      timer = setTimeout(cancel, 2500)
    worker.once('message', finish)
    worker.once('error', cancel)
    worker.once('exit', cancel)
    signal?.addEventListener('abort', cancel, { once: true })
  })
}

export async function decodePoster(data, explicit = false, signal) {
  if (!data?.length || data.length > 12 * MB) return ''
  const img = sharp(data, { limitInputPixels: 32e6, animated: false })
  const { width: w, height: h, format } = await img.metadata()
  if (!['jpeg', 'webp', 'png', 'gif', 'heif', 'avif'].includes(format) || Math.min(w, h) < 100)
    return ''
  // Bilibili comment cards have a pink logo at top right and a QR at bottom right.
  // Auto mode avoids decoding arbitrary personal photos, tickets or QR screenshots.
  if (!explicit) {
    if (h / w < 1.05 || h / w > 2.8) return ''
    const top = await img
      .clone()
      .extract({
        left: Math.floor(w * 0.65),
        top: 0,
        width: Math.floor(w * 0.35),
        height: Math.floor(h * 0.19),
      })
      .resize(72, 48, { fit: 'fill' })
      .removeAlpha()
      .toColourspace('srgb')
      .raw()
      .toBuffer()
    let pink = 0
    for (let i = 0; i < top.length; i += 3)
      if (top[i] > 205 && top[i] - top[i + 1] > 60 && top[i + 2] > top[i + 1] + 10) pink++
    if (pink < 8) return ''
  }
  const side = Math.floor(Math.min(w, h) * 0.34)
  const code = await scan(
    img.clone().extract({ left: w - side, top: h - side, width: side, height: side }),
    580,
    signal,
  )
  if (code || !explicit) return shareURL(code)
  return shareURL(await scan(img.clone().rotate(), 1100, signal))
}

export async function posterFromMessage(attachments, m, signal) {
  if (!attachments || m.source?.kind !== 'user' || m.role !== 'user' || !Array.isArray(m.content))
    return ''
  const images = m.content.filter((p) => p.type === 'image' && p.attachment)
  if (images.length !== 1) return ''
  const text = m.content
    .filter((p) => p.type === 'text')
    .map((p) => p.text)
    .join(' ')
    .trim()
  if (text && !/评论|海报|哔哩|[bB]\s*站|二维码|扫码|楼中楼|配图|原图|这条|bilibili/i.test(text))
    return ''
  if (/不要扫|别扫|不用扫|不扫码|不要识别|不识别|不用识别/.test(text)) return ''
  const ref = images[0].attachment
  const missing =
    /评论海报|评论分享|分享评论|B\s*站.*(?:评论|二维码|海报)|(?:二维码|海报).*评论/i.test(text)
      ? null
      : ''
  if (ref.bytes > 12 * MB || ref.width * ref.height > 32e6) return missing
  try {
    const { data } = await attachments.readImage(ref, signal)
    return (await decodePoster(data, !!text, signal)) || missing
  } catch {
    return missing
  }
}
