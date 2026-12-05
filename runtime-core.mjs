import { pathToFileURL } from 'node:url'
import { resolve } from 'node:path'

const root = process.env.DSH_INSTALL_DIR
  ?? (process.resourcesPath ? resolve(process.resourcesPath, 'app.asar/dsh/node_modules/@deepseek-ai/dsh') : null)
if (!root) throw new Error('dsh-performance-monitor requires the DSH installation runtime')

const nativeImport = (relativePath) => import(pathToFileURL(resolve(root, '../..', relativePath)).href)
// Load only the installed runtime; no downloaded copies or dependency guessing.
export const { z } = await nativeImport('zod/index.js')
export const { assistantStreamFirstTokenTime } = await nativeImport('@deepseek-ai/dsh-llm/lib/index.js')
export const { appendPluginRecord } = await nativeImport('@deepseek-ai/dsh-session/lib/index.js')
