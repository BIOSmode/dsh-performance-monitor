import { test } from 'node:test'
import assert from 'node:assert/strict'
import { identifyArguments, installListenerInstrumentation, isMonitoredEvent, wrapListener } from '../instrumentation.mjs'

const target = (name = 'tools/execute') => name

test('listener filter includes task-relevant families, not unrelated UI', () => {
  for (const name of ['tools/execute', 'llm/call', 'session/event', 'agent/loop', 'turn/end', 'subagent/finish']) assert.equal(isMonitoredEvent(name), true)
  for (const name of ['internal/listener', 'ui/update', 'http/request', '']) assert.equal(isMonitoredEvent(name), false)
})

test('sync listener preserves this, arguments, return value and thrown errors', () => {
  const measurements = []
  let now = 100
  const receiver = { marker: 42 }
  const listener = wrapListener({ listener: function (arg) { assert.equal(this, receiver); if (arg === 'error') throw new Error('original'); return this.marker }, phase: 'tools/execute', source: 'some-plugin', identify: () => ({ sessionId: 's1', turn: 2 }), record: item => measurements.push(item), now: () => now += 3 })
  assert.equal(listener.call(receiver, 'value'), 42)
  assert.throws(() => listener.call(receiver, 'error'), /original/)
  assert.deepEqual(measurements.map(item => ({ ms: item.ms, turn: item.turn, mode: item.mode })), [{ ms: 3, turn: 2, mode: 'inclusive' }, { ms: 3, turn: 2, mode: 'inclusive' }])
})

test('Promise listener resolves only after measured completion and propagates rejection', async () => {
  const measurements = []
  let clock = 0
  let resolve
  const wrapped = wrapListener({ listener: () => new Promise(done => { resolve = done }), phase: 'llm/call', source: 'provider', identify: () => ({}), record: item => measurements.push(item), now: () => clock })
  const result = wrapped()
  assert.equal(measurements.length, 0)
  clock = 17
  resolve('done')
  assert.equal(await result, 'done')
  assert.equal(measurements[0].ms, 17)
  const failure = new Error('original async failure')
  await assert.rejects(wrapListener({ listener: async () => { throw failure }, phase: 'tools/execute', source: 'provider', identify: () => ({}), record: () => {}, now: () => 1 })(), error => error === failure)
})

test('waterfall next remains callable with original context and exact return', async () => {
  const context = { factor: 3 }
  const wrapped = wrapListener({ listener: async function (exec, next) { return (await next()) * this.factor }, phase: 'tools/execute', source: 'middleware', identify: () => ({}), record: () => {}, now: () => 0 })
  assert.equal(await wrapped.call(context, {}, async () => 7), 21)
})

test('identity extraction is metadata-only and resolves Session or ToolExecution', () => {
  const identity = identifyArguments([{ type: 'tool/call', data: { turn: 3, step: 2, callId: 'call-1', name: 'demo', arguments: { secret: 'never-store' } }, time: 1 }])
  assert.deepEqual(identity, { turn: 3, step: 2, callId: 'call-1', toolName: 'demo', eventType: 'tool/call' })
  assert.deepEqual(identifyArguments([{ callId: 'call-2', name: 'demo', agent: { id: 'session-1' }, input: { secret: 'never-store' } }]), { sessionId: 'session-1', callId: 'call-2', toolName: 'demo' })
  const serialized = JSON.stringify(identity)
  assert.equal(serialized.includes('secret'), false)
  assert.equal(serialized.includes('never-store'), false)
})

test('Cordis internal/listener intercept registers through host, preserves disposer, and excludes itself', () => {
  const registered = []
  const disposers = []
  const ctx = {
    fiber: { name: '@local/dsh-performance-monitor' },
    on(name, listener, options) {
      if (name === 'internal/listener') return () => {}
      registered.push({ name, listener, options })
      const dispose = () => disposers.push(name)
      return dispose
    },
  }
  installListenerInstrumentation(ctx, { record: () => {}, identify: identifyArguments, now: () => 0 })
  assert.equal(registered.length, 0, 'the bail listener itself is not recursively registered')
  // Simulate Cordis calling the interception with the registering fiber as this.
  // The exact interception is obtained by replacing ctx.on after installation.
  let intercept
  const interceptCtx = { ...ctx, on(name, listener) { if (name === 'internal/listener') { intercept = listener; return () => {} }; return ctx.on(name, listener) } }
  interceptCtx.on = interceptCtx.on.bind(interceptCtx)
  installListenerInstrumentation(interceptCtx, { record: () => {}, identify: identifyArguments, now: () => 0 })
  assert.equal(typeof intercept, 'function')
  const dispose = intercept.call({ ...ctx, fiber: { name: 'other-plugin' } }, 'tools/execute', async () => 'ok', { prepend: true })
  assert.equal(registered.length, 1)
  assert.deepEqual(registered[0].options, { prepend: true })
  dispose()
  assert.deepEqual(disposers, ['tools/execute'])
})
