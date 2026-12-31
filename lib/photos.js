import sharp from 'sharp'
import { MB, Notice } from './runtime.js'
import { mediaURL } from './net.js'

// Decode exactly one static frame. Section mode keeps small text legible on
// unusually tall screenshots and leaves the normal whole-image path unchanged.
export async function picture(net, cache, raw, full, section = 0) {
  if (typeof raw !== 'string' || !raw) throw new Notice('图片地址缺失')
  const url = mediaURL(raw)
  if (!/(^|\.)(hdslb\.com|biliimg\.com)$/.test(new URL(url).hostname))
    throw new Notice('不支持的图片来源')
  if (!Number.isSafeInteger(section) || section < 0 || section > 100)
    throw new Notice('长图分段请用 1 到 100，整图用 0')
  const key = 'post-image:' + (section ? `slice:${section}:` : full ? 'detail:' : 'preview:') + url
  const prev = cache.get(key)
  if (prev) return prev
  const { data } = await net.request(url, { media: true, max: full ? 12 * MB : 6 * MB })
  const edge = full ? 2600 : 1280
  const source = sharp(data, { limitInputPixels: 40000000, animated: false })
  const meta = await source.metadata()
  if (!['jpeg', 'webp', 'png', 'gif', 'avif', 'heif'].includes(meta.format))
    throw new Notice('不支持的图片格式')
  if (section) {
    const top = (section - 1) * 1500
    if (top >= meta.height) throw new Notice(`此图只有 ${Math.ceil(meta.height / 1500)} 段`)
    source.extract({ left: 0, top, width: meta.width, height: Math.min(1600, meta.height - top) })
  }
  const output = await source
    .rotate()
    .resize({ width: edge, height: edge, fit: 'inside', withoutEnlargement: true })
    .flatten({ background: '#fff' })
    .jpeg({ quality: full ? 91 : 84 })
    .toBuffer()
  cache.put(key, output)
  return output
}
