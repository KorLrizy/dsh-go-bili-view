import { description, inputSchema, readBili } from '../lib/core.js'

// Bind this definition and handler to your SDK's *existing* tool transport.
// Only grant image access if the destination supports actual image blocks.
export const spec = { name: 'bili_view', description, inputSchema }
export function createHandler({ images = false, confirm } = {}) {
  return async function handle(args, signal) {
    const r = await readBili(args, { signal, images, confirm })
    const content = [{ type: 'text', text: r.text }]
    for (const image of r.images) {
      content.push({ type: 'text', text: image.note })
      content.push({ type: 'image', mimeType: image.mimeType, data: image.data.toString('base64') })
    }
    return { content, isError: !r.ok }
  }
}
