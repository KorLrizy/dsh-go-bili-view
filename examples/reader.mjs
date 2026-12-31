// Single JSON request/response over stdio. This is a process bridge, not an MCP server.
import { readBili, inputSchema, description } from '../lib/core.js'

async function main() {
  if (process.argv[2] === '--schema') return { name: 'bili_view', description, inputSchema }
  const parts = []
  let size = 0
  for await (const chunk of process.stdin) {
    size += chunk.length
    if (size > 16384) throw new Error('input')
    parts.push(chunk)
  }
  const input = JSON.parse(Buffer.concat(parts).toString('utf8'))
  // The caller, not the model, chooses the image policy. No credentials or
  // approval callbacks are accepted over stdio. Image bytes are not logged.
  const result = await readBili(input, { images: process.argv[2] === '--images' })
  return {
    ...result,
    images: result.images.map(({ data, ...info }) => ({
      ...info,
      base64: data.toString('base64'),
    })),
  }
}
try {
  const result = await main()
  process.stdout.write(JSON.stringify(result) + '\n')
  if (result.ok === false) process.exitCode = 1
} catch {
  process.stdout.write(
    JSON.stringify({ ok: false, text: '输入必须为单个 JSON 对象（最多 16 KiB）', images: [] }) +
      '\n',
  )
  process.exitCode = 2
}
