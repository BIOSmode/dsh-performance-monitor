import fs from 'node:fs'
import vm from 'node:vm'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
export function loadInstalledClient(document = globalThis.document, runtimeRequire = () => ({})) {
  const manifest = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'))
  if (manifest.exports?.['./client'] !== './client.js') throw new Error('Manifest must export the browser client')
  let module
  const window = { __ModuleLoader__: { load(descriptor) { module = descriptor } } }
  vm.runInNewContext(fs.readFileSync(path.join(root, 'client.js'), 'utf8'), { window, document, require: () => ({}) })
  if (module.id !== '@local/dsh-performance-monitor') throw new Error('Wrong browser module id')
  return module.factory(runtimeRequire)
}
