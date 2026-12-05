import test from 'node:test'
import assert from 'node:assert/strict'
import './setup-import.mjs'

const { Context } = await import('@deepseek-ai/cordis')
const { createMonitor } = await import('../index.js')

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

async function waitFor(predicate, timeout = 2000) {
  const deadline = Date.now() + timeout
  while (Date.now() < deadline) {
    if (predicate()) return
    await delay(10)
  }
}

function harness(config = {}, deps = {}) {
  const ctx = new Context()
  ctx.provide('sessionProjections', { async register() {} })
  const appended = []
  const append = deps.append ?? ((session, type, data) => { appended.push({ session, type, data }) })
  const monitor = createMonitor(ctx, { enabled: true, checkpointMs: 1000, ...config }, { append, ...deps })
  const session = { id: 'session-1' }
  const emit = (type, data = {}) => ctx.emit('session/event', session, { type, data })
  const exec = (callId = 'call-1') => ({ callId, name: 'slow-tool', agent: session })
  return { ctx, monitor, appended, session, emit, exec }
}

async function withObservedPlugin(ctx, name = 'observed-plugin') {
  function plugin(context) {
    context.on('tools/execute', (execution, next) => next(), { prepend: true })
  }
  Object.defineProperty(plugin, 'name', { value: name })
  await ctx.plugin(plugin)
}

async function runTool(ctx, exec) {
  await ctx.waterfall('tools/pre-execute', exec, async () => ({}))
  await ctx.waterfall('tools/execute', exec, async () => ({}))
  await ctx.waterfall('tools/post-execute', exec, { value: 'result' }, async () => ({}))
}

function startTurn(emit, callId = 'call-1') {
  emit('turn/start', { turn: 1 })
  emit('step/start', { turn: 1, step: 0 })
  emit('tool/call', { turn: 1, step: 0, callId, name: 'slow-tool' })
}

const rowsOf = (appended) => appended.flatMap((entry) => entry.data.timings)

test('hook observations are aggregated into counted rows and one turn writes one record', async () => {
  const { ctx, appended, emit, exec } = harness()
  await withObservedPlugin(ctx)
  startTurn(emit)
  for (let index = 0; index < 10; index += 1) await runTool(ctx, exec())
  emit('turn/end', { turn: 1, reason: { kind: 'completed' } })
  await delay(30)

  assert.equal(appended.length, 1, 'ten tool calls must not become ten records')
  assert.equal(appended[0].data.diagnostics, undefined)
  const rows = rowsOf(appended)
  const hookRows = rows.filter((row) => row.kind === 'hook')
  assert.equal(hookRows.length, 1)
  assert.equal(hookRows[0].source, 'observed-plugin')
  assert.equal(hookRows[0].phase, 'tools/execute')
  assert.equal(hookRows[0].mode, 'inclusive')
  assert.equal(hookRows[0].turn, 1)
  assert.equal(hookRows[0].count, 10)
  assert.ok(hookRows[0].sumMs >= 0)
  assert.ok(hookRows[0].maxMs >= 0 && hookRows[0].maxMs <= hookRows[0].sumMs)
  assert.equal(hookRows[0].callId, undefined, 'aggregated rows must not keep per-call identity')
  assert.equal(hookRows[0].toolName, undefined)
  assert.equal(hookRows[0].step, undefined)

  const toolRows = rows.filter((row) => row.kind === 'tool')
  assert.equal(toolRows.length, 40, 'four phases per call stay individually attributed')
  assert.ok(toolRows.every((row) => row.callId === 'call-1' && row.toolName === 'slow-tool'))
  assert.ok(toolRows.every((row) => row.source === 'DSH' && row.turn === 1 && row.step === 0))
  assert.deepEqual([...new Set(toolRows.map((row) => row.phase))].sort(), ['approval', 'execute', 'postExecute', 'preExecute'])
  assert.equal(JSON.stringify(appended).includes('result'), false)
})

test('a record never exceeds maxRowsPerRecord and splitting drops nothing', async () => {
  const { ctx, monitor, appended, emit, exec } = harness({ maxRowsPerRecord: 10 })
  await withObservedPlugin(ctx)
  startTurn(emit)
  for (let index = 0; index < 10; index += 1) await runTool(ctx, exec())
  emit('turn/end', { turn: 1, reason: { kind: 'completed' } })
  await delay(60)

  assert.equal(appended.length, 5)
  assert.ok(appended.every((entry) => entry.data.timings.length <= 10))
  assert.equal(rowsOf(appended).length, 41)
  assert.equal(monitor.stats().droppedRecords, 0)
})

test('write failures back off, stop at maxWriteAttempts and pause without a retry storm', async () => {
  const attempts = []
  let offset = 0
  const { ctx, monitor, emit, exec } = harness(
    { checkpointMs: 0, retryBaseMs: 5, maxWriteAttempts: 3 },
    {
      now: () => Date.now() + offset,
      append: (session, type, data) => {
        attempts.push({ rows: data.timings.length, at: Date.now() })
        throw new Error('temporary write failure')
      },
    },
  )
  await withObservedPlugin(ctx)
  startTurn(emit)
  await runTool(ctx, exec())
  emit('turn/end', { turn: 1, reason: { kind: 'completed' } })
  await delay(80)

  assert.equal(attempts.length, 3, 'retries must stop at maxWriteAttempts')
  assert.equal(monitor.stats().writeFailures, 3)
  assert.ok(monitor.stats().droppedRecords > 0, 'a paused session must not keep buffering')
  const firstWindow = attempts.length

  await runTool(ctx, exec('call-2'))
  await delay(40)
  assert.equal(attempts.length, firstWindow, 'no writes during the pause window')

  offset += 700000
  await runTool(ctx, exec('call-3'))
  await delay(60)
  assert.ok(attempts.length > firstWindow, 'one probe is allowed after the pause')
  assert.ok(attempts.length <= firstWindow + 3, 'the probe window is bounded too')
})

test('a permanent write error stops persistence immediately', async () => {
  const attempts = []
  const { monitor, emit, exec, ctx } = harness(
    { checkpointMs: 0, retryBaseMs: 5, maxWriteAttempts: 6 },
    { append: () => { attempts.push(1); throw new Error('session log is closed') } },
  )
  await withObservedPlugin(ctx)
  startTurn(emit)
  await runTool(ctx, exec())
  emit('turn/end', { turn: 1, reason: { kind: 'completed' } })
  await delay(60)

  assert.equal(attempts.length, 1, 'a closed log must not be retried')
  assert.equal(monitor.stats().writeFailures, 1)
  assert.ok(monitor.stats().droppedRecords > 0)
})

test('session caps stop persistence and drop pending rows', async () => {
  const { ctx, monitor, appended, emit, exec } = harness({ checkpointMs: 0, maxRowsPerRecord: 10, maxRecordsPerSession: 10 })
  await withObservedPlugin(ctx)
  startTurn(emit)
  for (let index = 0; index < 30; index += 1) await runTool(ctx, exec(`call-${index}`))
  emit('turn/end', { turn: 1, reason: { kind: 'completed' } })
  await waitFor(() => monitor.stats().droppedRecords > 0)

  assert.equal(appended.length, 10)
  assert.ok(monitor.stats().droppedRecords > 0)
  const before = appended.length
  await runTool(ctx, exec('call-late'))
  await delay(30)
  assert.equal(appended.length, before, 'a capped session must stay capped')
})

test('pending rows are bounded by maxPendingRows', async () => {
  const { ctx, monitor, appended, emit, exec } = harness({ checkpointMs: 600000, maxPendingRows: 50 })
  for (let index = 0; index < 60; index += 1) await withObservedPlugin(ctx, `observed-plugin-${index}`)
  startTurn(emit)
  await runTool(ctx, exec())

  assert.equal(appended.length, 0, 'nothing is written before a checkpoint or turn end')
  assert.equal(monitor.stats().droppedRecords, 10, 'the pending buffer must not grow without bound')

  emit('turn/end', { turn: 1, reason: { kind: 'completed' } })
  await delay(40)
  assert.equal(appended.length, 1)
  assert.equal(rowsOf(appended).length, 54)
})

test('tool call context is released at tool result and turn end', async () => {
  const { ctx, monitor, emit, exec } = harness()
  emit('turn/start', { turn: 1 })
  for (const callId of ['a', 'b', 'c']) emit('tool/call', { turn: 1, step: 0, callId, name: 'tool' })
  assert.equal(monitor.stats().toolTurnEntries, 3)

  emit('tool/result', { turn: 1, message: { source: { callId: 'a' } } })
  assert.equal(monitor.stats().toolTurnEntries, 2)

  await runTool(ctx, exec('b'))
  assert.equal(monitor.stats().toolTurnEntries, 2, 'a finished call must not be re-registered')

  emit('turn/end', { turn: 1, reason: { kind: 'completed' } })
  assert.equal(monitor.stats().toolTurnEntries, 0)
})

test('observations without a session are discarded instead of buffered forever', async () => {
  const { ctx, monitor, appended, exec } = harness({ checkpointMs: 0 })
  await withObservedPlugin(ctx)
  await runTool(ctx, { ...exec('orphan'), agent: { id: 'unknown-session' } })
  await delay(40)

  assert.equal(appended.length, 0)
  assert.ok(monitor.stats().droppedRecords > 0)
})
