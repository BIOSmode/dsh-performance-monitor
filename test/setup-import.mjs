import { register } from 'node:module'
import { pathToFileURL } from 'node:url'

// ESM package lookup cannot enter the ASAR through ordinary test node_modules
// junctions. Resolve only the dependencies already installed with DSH.
const installedRoot = new URL('../../../node_modules/', pathToFileURL(`${process.env.DSH_INSTALL_DIR}/`))
register(`data:text/javascript,${encodeURIComponent(`
export async function resolve(specifier, context, nextResolve) {
  const paths = {
    zod: new URL('zod/index.js', ${JSON.stringify(installedRoot.href)}).href,
    '@deepseek-ai/dsh-llm': new URL('@deepseek-ai/dsh-llm/lib/index.js', ${JSON.stringify(installedRoot.href)}).href,
    '@deepseek-ai/cordis': new URL('@deepseek-ai/cordis/lib/index.js', ${JSON.stringify(installedRoot.href)}).href,
    '@deepseek-ai/dsh-session': new URL('@deepseek-ai/dsh-session/lib/index.js', ${JSON.stringify(installedRoot.href)}).href,
    '@deepseek-ai/dsh-session-persistence': new URL('@deepseek-ai/dsh-session-persistence/lib/index.js', ${JSON.stringify(installedRoot.href)}).href,
  }
  if (paths[specifier]) return { url: paths[specifier], shortCircuit: true }
  return nextResolve(specifier, context)
}
`)}`)

export const {
  PERF_PROJECTION_KEY,
  TIMING_OBSERVATION_TYPE,
  performanceProjectionDefinition,
} = await import('../projection.mjs')
