import { spawnSync } from 'node:child_process'
import { readdirSync } from 'node:fs'

const runtime = spawnSync(process.execPath, ['build-client.mjs'], { stdio: 'inherit' })
if (runtime.status !== 0) process.exit(runtime.status ?? 1)
const contrastGate = spawnSync(process.execPath, ['verify-contrast.mjs'], { stdio: 'inherit' })
if (contrastGate.status !== 0) process.exit(contrastGate.status ?? 1)
const setup = spawnSync(process.execPath, ['setup-test-runtime.mjs'], { stdio: 'inherit' })
if (setup.status !== 0) process.exit(setup.status ?? 1)
const electron = process.env.DSH_NODE_EXECUTABLE
if (!electron) throw new Error('DSH_NODE_EXECUTABLE is required to read the installed DSH ASAR')
const files = readdirSync('test').filter(name => name.endsWith('.test.mjs')).map(name => `test/${name}`)
const tests = spawnSync(electron, ['--test', ...files], {
  stdio: 'inherit',
  env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
})
process.exit(tests.status ?? 1)
