import test from 'node:test'
import assert from 'node:assert/strict'
import './setup-import.mjs'
const { Context } = await import('@deepseek-ai/cordis')
const { installListenerInstrumentation } = await import('../instrumentation.mjs')

test('Cordis tool waterfall keeps its result argument and next in order', async () => {
  const ctx = new Context()
  installListenerInstrumentation(ctx, { record() {}, identify: () => ({}) })
  ctx.on('tools/post-execute', async (exec, result, next) => {
    const decision = await next()
    return { ...decision, resultSeen: result.value }
  }, { prepend: true })
  const decision = await ctx.waterfall('tools/post-execute', { callId: 'c', name: 'tool' }, { value: 'result' }, async () => ({ accepted: true }))
  assert.deepEqual(decision, { accepted: true, resultSeen: 'result' })
})

test('Cordis session listeners see completed registrations', async () => {
  const ctx = new Context()
  installListenerInstrumentation(ctx, { record() {}, identify: () => ({}) })
  let received
  ctx.on('session/event', (session, event) => { received = event.type })
  ctx.emit('session/event', { id: 's' }, { type: 'turn/start', data: { turn: 1 } })
  assert.equal(received, 'turn/start')
})

test('actual Cordis preserves wrapped listener results, options, errors and disposal', async () => {
  const ctx = new Context()
  const observed = []
  const timings = []
  const effect = installListenerInstrumentation(ctx, { record: value => timings.push(value), identify: () => ({}) })
  const disposerHolder = []
  function observedTestPlugin(context) {
    disposerHolder.push(context.on('tools/execute', async (exec, next) => {
      assert.equal(exec.callId, 'safe')
      assert.equal(await next(), 'result')
      return 'wrapped-result'
    }, { prepend: true }))
  }
  Object.defineProperty(observedTestPlugin, 'name', { value: 'observed-test-plugin' })
  await ctx.plugin(observedTestPlugin)
  const original = () => 'result'
  const decision = await ctx.waterfall('tools/execute', { callId: 'safe', name: 'tool' }, original)
  assert.equal(decision, 'wrapped-result')
  assert.equal(timings.length, 1)
  assert.equal(timings[0].phase, 'tools/execute')
  assert.equal(timings[0].source, 'observed-test-plugin')
  disposerHolder[0]()
  await ctx.waterfall('tools/execute', { callId: 'disposed', name: 'tool' }, original)
  assert.equal(timings.length, 1)
  effect()
})

test('a hostile then getter is not touched by instrumentation', () => {
  const ctx = new Context()
  installListenerInstrumentation(ctx, { record() {}, identify: () => ({}) })
  const original = { get then() { throw new Error('getter must not run') } }
  ctx.on('turn/start', () => original)
  assert.equal(ctx.emit('turn/start', {}), undefined)
})

test('monitor persistence records are not recursively sampled', () => {
  const ctx = new Context()
  const timings = []
  installListenerInstrumentation(ctx, {
    record: value => timings.push(value),
    identify: () => ({ eventType: 'plugin:dsh-performance-monitor/timing' }),
  })
  ctx.on('session/event', () => {})
  ctx.emit('session/event', { id: 's' }, { type: 'plugin:dsh-performance-monitor/timing', data: { timings: [] } })
  assert.equal(timings.length, 0)
})
