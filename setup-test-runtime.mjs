import fs from 'node:fs/promises'
import path from 'node:path'

const root = path.resolve(process.env.DSH_INSTALL_DIR, '../..')
import { fileURLToPath } from 'node:url'
const tests = fileURLToPath(new URL('./test/', import.meta.url))
await fs.mkdir(tests, { recursive: true })
for (const pkg of ['zod', '@deepseek-ai/dsh-llm', '@deepseek-ai/cordis', '@deepseek-ai/dsh-session', 'react', 'react-dom']) {
  const target = path.join(tests, 'node_modules', pkg)
  await fs.mkdir(path.dirname(target), { recursive: true })
  try {
    await fs.lstat(target)
    continue
  } catch (error) {
    if (error?.code !== 'ENOENT') throw error
  }
  await fs.symlink(path.join(root, pkg), target, 'junction')
}
console.log('Test-only junctions point to the installed DSH 0.2.2-rc.5 dependencies; no download or production dependency installation.')
