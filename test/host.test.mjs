import test from 'node:test'
import assert from 'node:assert/strict'
import { performanceProjectionDefinition } from './setup-import.mjs'
const { Context } = await import('@deepseek-ai/cordis')
const { SessionStore } = await import('@deepseek-ai/dsh-session')
const { apply } = await import('../index.js')

test('host records real Session events through the public safe plugin-record API', async () => {
  const ctx = new Context()
  ctx.provide('typert', { lookups: { register() {} } })
  const sessions = new SessionStore(ctx)
  ctx.provide('sessionProjections', { async register() {} })
  apply(ctx, { enabled: true, sampleMs: 0 })
  const session = ctx.sessions.create('test-monitor')
  session.append('turn/start', { turn: 1 })
  session.append('step/start', { turn: 1, step: 0 })
  session.append('tool/call', { turn: 1, step: 0, callId: 'call-1', name: 'slow-tool', arguments: { secret: true } })
  const exec = { callId: 'call-1', name: 'slow-tool', agent: session }
  function observedToolPlugin(context) {
    context.on('tools/execute', (execution, next) => next(), { prepend: true })
  }
  Object.defineProperty(observedToolPlugin, 'name', { value: 'observed-host-plugin' })
  await ctx.plugin(observedToolPlugin)
  await ctx.waterfall('tools/pre-execute', exec, async () => ({}))
  await ctx.waterfall('tools/execute', exec, async () => ({}))
  await ctx.waterfall('tools/post-execute', exec, { value: 'not retained' }, async () => ({}))
  session.append('turn/end', { turn: 1, reason: { kind: 'completed' } })
  await new Promise(resolve => setTimeout(resolve, 50))
  const records = session.log.filter(event => event.type === 'plugin:dsh-performance-monitor/timing')
  assert.ok(records.length > 0, 'actual host must append observations')
  assert.ok(records.every(event => event.ignorable === true))
  const state = session.log.reduce(performanceProjectionDefinition.apply, performanceProjectionDefinition.init())
  const view = performanceProjectionDefinition.view(state)
  assert.equal(view.turns[0].toolCount, 1)
  assert.equal(view.turns[0].tools[0].name, 'slow-tool')
  assert.equal(view.turns[0].hooks[0]?.source, 'observed-host-plugin', 'real Host wiring must persist listener timings')
  assert.ok(view.turns[0].tools[0].phases.execute >= 0)
  assert.equal(JSON.stringify(view).includes('not retained'), false)
  assert.equal(JSON.stringify(view).includes('secret'), false)
  const { Session } = await import('@deepseek-ai/dsh-session')
  const restored = Session.fromRestore(session.id, session.log, session.header)
  assert.equal(restored.log.filter(event => event.type === 'plugin:dsh-performance-monitor/timing').length, records.length)

})
