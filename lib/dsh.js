import { createRequire } from 'node:module'
import { join } from 'node:path'

// Only the DSH adapter may resolve host packages. A linked mobile plugin lives
// outside the engine tree. Prefer the launcher-provided anchor when available.
export const host = createRequire(
  join(process.env.DSH_INSTALL_DIR || '/opt/dsh/node_modules/@deepseek-ai/dsh', 'package.json'),
)
