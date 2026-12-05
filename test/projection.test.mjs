import test from 'node:test'
import assert from 'node:assert/strict'
import {
  PERF_PROJECTION_KEY,
  TIMING_OBSERVATION_TYPE,
  performanceProjectionDefinition,
} from './setup-import.mjs'

const { init, apply, view } = performanceProjectionDefinition
let nextSeq = 1
const event = (type, data, time, seq = nextSeq++) => ({ type, data, time, seq })
const timing = (timings, time = 100, seq = nextSeq++) => event(TIMING_OBSERVATION_TYPE, { timings }, time, seq)
const reduce = (events) => events.reduce(apply, init())

test('exports the installed-runtime Cordis projection and empty view', () => {
  assert.equal(PERF_PROJECTION_KEY, 'performanceMonitor')
  for (const field of ['key', 'stateVersion', 'stateSchema', 'init', 'apply', 'view', 'wire']) {
    assert.ok(field in performanceProjectionDefinition, `missing ${field}`)
  }
  assert.equal(performanceProjectionDefinition.wire.summary, false)
  const state = init()
  assert.deepEqual(state, { version: 1, turns: [], observations: [] })
  assert.deepEqual(view(state), {
    version: 1,
    turns: [],
    updatedAt: 0,
    modelSummary: [],
    coverage: { historyLimited: false, observationsTruncated: false, incomplete: false },
  })
  const irrelevant = event('other/event', { text: 'not retained' }, 1)
  assert.equal(apply(state, irrelevant), state)
  assert.equal(apply(state, event('turn/end', { turn: 404 }, 2)), state)
  assert.deepEqual(view(state).coverage.historyLimited, false)
})

test('uses the installed canonical first-token time, not an empty stream chunk', () => {
  const secret = 'private assistant content'
  const state = reduce([
    event('turn/start', { turn: 1 }, 100),
    event('step/start', { turn: 1, step: 0 }, 110),
    event('assistant/attempt', {
      turn: 1,
      step: 0,
      stream: [{ type: 'chunk', time: 120, chunk: { type: 'text-delta', index: 0, text: '' } }],
      message: { content: secret },
    }, 120),
    event('assistant/attempt', {
      turn: 1,
      step: 0,
      stream: [{ type: 'chunk', time: 135, chunk: { type: 'text-delta', index: 0, text: secret } }],
      message: { content: secret },
    }, 135),
    event('assistant/message', { turn: 1, step: 0, stream: [], message: { content: secret } }, 150),
    event('turn/end', { turn: 1, reason: { kind: 'completed' } }, 180),
  ])
  const turn = state.turns[0]
  assert.equal(turn.firstTokenMs, 35)
  assert.equal(turn.steps[0].firstTokenMs, 25)
  assert.equal(turn.streamingMs, 15)
  assert.equal(turn.steps[0].endedAt, 180)
  assert.equal(turn.steps[0].llmEndedAt, 150)
  assert.equal(turn.totalMs, 80)
  assert.equal(turn.llmMs, 40)
  assert.equal(turn.otherMs, 40)
  assert.equal(JSON.stringify(state).includes(secret), false)
})

test('recognizes canonical tool-call deltas and spans multiple steps', () => {
  const state = reduce([
    event('turn/start', { turn: 1 }, 0),
    event('step/start', { turn: 1, step: 0 }, 5),
    event('assistant/message', {
      turn: 1,
      step: 0,
      stream: [{ type: 'chunk', time: 15, chunk: { type: 'tool-call-delta', index: 0, id: 'call-a', name: 'secret-tool', argumentsDelta: '' } }],
      message: { content: 'private tool arguments' },
    }, 20),
    event('step/end', { turn: 1, step: 0 }, 35),
    event('step/start', { turn: 1, step: 1 }, 45),
    event('assistant/message', {
      turn: 1,
      step: 1,
      stream: [{ type: 'chunk', time: 55, chunk: { type: 'text-delta', index: 0, text: 'answer' } }],
      message: { content: 'private answer' },
    }, 65),
    event('turn/end', { turn: 1, reason: { kind: 'completed' } }, 85),
  ])
  assert.equal(state.turns[0].firstTokenMs, 15)
  assert.equal(state.turns[0].steps[0].firstTokenMs, 10)
  assert.equal(state.turns[0].steps[1].firstTokenMs, 10)
  assert.equal(state.turns[0].llmMs, 35)
  assert.equal(state.turns[0].streamingMs, 50)
  assert.equal(JSON.stringify(state).includes('private'), false)
})

test('parallel tool intervals use wall-time union and dispatch sum independently', () => {
  const state = reduce([
    event('turn/start', { turn: 1 }, 0),
    event('tool/call', { turn: 1, step: 0, callId: 'shared', name: 'reader', arguments: { path: 'secret-a' } }, 10),
    event('tool/call', { turn: 1, step: 0, callId: 'other', name: 'writer', arguments: { path: 'secret-b' } }, 20),
    event('tool/result', { turn: 1, message: { source: { callId: 'shared' }, output: 'private result' } }, 70),
    event('tool/result', { turn: 1, message: { source: { callId: 'other' } } }, 90),
    timing([{ kind: 'tool', callId: 'shared', phase: 'dispatch', ms: 100, source: 'measured', turn: 1 }], 100),
    timing([{ kind: 'tool', callId: 'other', phase: 'dispatch', ms: 30, source: 'measured', turn: 1 }], 101),
    event('turn/end', { turn: 1, reason: { kind: 'completed' } }, 120),
  ])
  const turn = state.turns[0]
  assert.equal(turn.toolCount, 2)
  assert.equal(turn.toolUnionMs, 80)
  assert.equal(turn.toolMs, 130)
  assert.equal(turn.otherMs, 40)
  assert.deepEqual(turn.tools.map((tool) => [tool.callId, tool.dispatchMs]), [['shared', 100], ['other', 30]])
  assert.deepEqual(view(state).turns[0].toolSummary, [
    { name: 'reader', source: 'measured', callCount: 1, totalMs: 100 },
    { name: 'writer', source: 'measured', callCount: 1, totalMs: 30 },
  ])
  const serialized = JSON.stringify(state)
  assert.equal(serialized.includes('secret-a'), false)
  assert.equal(serialized.includes('private result'), false)
})

test('closes an unfinished step at turn/end and maps terminal reasons', () => {
  const completed = reduce([
    event('turn/start', { turn: 1 }, 100),
    event('step/start', { turn: 1, step: 3 }, 140),
    event('turn/end', { turn: 1, reason: { kind: 'completed' } }, 200),
  ])
  assert.equal(completed.turns[0].status, 'completed')
  assert.deepEqual(completed.turns[0].steps[0], {
    index: 3, startedAt: 140, endedAt: 200, totalMs: 60, firstTokenMs: null, _firstTokenAt: null, llmEndedAt: null,
  })
  assert.equal(completed.turns[0].totalMs, 100)
  const failed = reduce([
    event('turn/start', { turn: 2 }, 10),
    event('turn/end', { turn: 2, reason: { kind: 'error', message: 'not retained' } }, 25),
  ])
  assert.equal(failed.turns[0].status, 'failed')
  const cancelled = reduce([
    event('turn/start', { turn: 3 }, 10),
    event('turn/end', { turn: 3, reason: { kind: 'aborted' } }, 25),
  ])
  assert.equal(cancelled.turns[0].status, 'cancelled')
})

test('failed tools close without negative otherMs and preserve raw output exclusion', () => {
  const state = reduce([
    event('turn/start', { turn: 1 }, 100),
    event('step/start', { turn: 1, step: 0 }, 100),
    event('tool/call', { turn: 1, callId: 'bad', name: 'execute' }, 110),
    event('tool/result', { turn: 1, error: { message: 'tool exploded' }, message: { source: { callId: 'bad' }, output: 'large secret' } }, 210),
    event('turn/end', { turn: 1, reason: { kind: 'error' } }, 200),
  ])
  const turn = state.turns[0]
  assert.equal(turn.status, 'failed')
  assert.equal(turn.tools[0].status, 'failed')
  assert.equal(turn.tools[0].endedAt, 210)
  assert.equal(turn.toolUnionMs, 100)
  assert.equal(turn.otherMs, 0)
  assert.equal(JSON.stringify(state).includes('large secret'), false)
  assert.equal(JSON.stringify(state).includes('tool exploded'), false)
})

test('late tool observations attach by callId without inventing attribution', () => {
  const state = reduce([
    event('turn/start', { turn: 1 }, 0),
    timing([{ kind: 'tool', callId: 'late', toolName: 'shell', phase: 'dispatch', ms: 42 }], 40),
    event('tool/call', { turn: 1, step: 0, callId: 'late', name: 'shell', arguments: { secret: true } }, 50),
    event('tool/result', { turn: 1, message: { source: { callId: 'late' } } }, 80),
    timing([{ kind: 'tool', callId: 'late', phase: 'execute', ms: 21, source: 'host/execute' }], 90),
    event('turn/end', { turn: 1, reason: { kind: 'completed' } }, 100),
  ])
  const tool = state.turns[0].tools[0]
  assert.equal(tool.name, 'shell')
  assert.equal(tool.dispatchMs, 42)
  assert.equal(tool.phases.execute, 21)
  assert.equal(tool.source, 'host/execute')
  assert.equal(tool.observedAt, 90)
  assert.equal(state.turns[0].observations.length, 2)
  assert.equal(state.turns[0].toolMs, 42)
  assert.equal(state.observations.every((record) => record.seq > 1_000_000 && Number.isSafeInteger(record.seq)), true)
  assert.equal(JSON.stringify(state).includes('secret'), false)
})

test('batch observations are counted and routed per timing item', () => {
  const state = reduce([
    event('turn/start', { turn: 1 }, 0),
    event('turn/start', { turn: 2 }, 1),
    timing([
      { kind: 'hook', phase: 'agent/request', source: 'alpha', ms: 4, turn: 1 },
      { kind: 'hook', phase: 'agent/request', source: 'alpha', ms: 6, turn: 2 },
      { kind: 'tool', callId: 'missing', toolName: 'unknown-tool', phase: 'execute', ms: 9 },
    ], 10),
  ])
  assert.equal(state.observations.length, 3)
  assert.equal(state.turns[0].observations.length, 1)
  assert.equal(state.turns[1].observations.length, 1)
  assert.equal(state.turns[0].hooks[0].inclusiveMs, 4)
  assert.equal(state.turns[1].hooks[0].inclusiveMs, 6)
  assert.equal(state.turns.some((turn) => turn.tools.some((tool) => tool.callId === 'missing')), false)
})

test('aggregates hooks by source, phase and kind and does not assign blame to unknown sources', () => {
  const state = reduce([
    event('turn/start', { turn: 1 }, 0),
    timing([
      { kind: 'hook', phase: 'agent/pre-step', source: 'plugin-a', ms: 5, turn: 1 },
      { kind: 'hook', phase: 'agent/pre-step', source: 'plugin-a', ms: 7, turn: 1 },
      { kind: 'hook', phase: 'agent/request', ms: 3, turn: 1 },
      { kind: 'hook', phase: 'tools/pre-execute', source: 'plugin-b', callId: 'c', ms: 2, turn: 1 },
    ], 30),
  ])
  assert.deepEqual(state.turns[0].hooks, [
    { source: 'plugin-a', phase: 'agent/pre-step', kind: 'agent', callCount: 2, inclusiveMs: 12 },
    { source: '来源未识别', phase: 'agent/request', kind: 'agent', callCount: 1, inclusiveMs: 3 },
    { source: 'plugin-b', phase: 'tools/pre-execute', kind: 'tool', callCount: 1, inclusiveMs: 2 },
  ])
  assert.equal(view(state).turns[0].observations, undefined)
})

test('does not attach a known session observation to an unrelated running turn', () => {
  const state = reduce([
    event('turn/start', { turn: 1, sessionId: 'session-a' }, 0),
    timing([{ kind: 'hook', phase: 'agent/request', sessionId: 'session-b', ms: 8 }], 10),
  ])
  assert.equal(state.turns[0].hooks.length, 0)
  assert.equal(state.turns[0].observations.length, 0)
  assert.equal(state.observations.length, 1)
  const matched = apply(state, event('turn/start', { turn: 2, sessionId: 'session-b' }, 20))
  assert.equal(matched.turns[1].hooks.length, 0)
})

test('duplicate turn IDs preserve history and duplicate call IDs remain scoped by turn', () => {
  const duplicate = reduce([
    event('turn/start', { turn: 1 }, 0),
    event('turn/start', { turn: 1 }, 100),
  ])
  assert.equal(duplicate.turns.length, 1)
  assert.equal(duplicate.turns[0].startedAt, 0)
  const state = reduce([
    event('turn/start', { turn: 1 }, 0),
    event('turn/start', { turn: 2 }, 0),
    event('tool/call', { turn: 1, callId: 'same', name: 'one' }, 10),
    event('tool/call', { turn: 2, callId: 'same', name: 'two' }, 20),
  ])
  assert.deepEqual(state.turns.map((turn) => turn.tools[0].name), ['one', 'two'])
})

test('global observation history is capped at 3000 and per-turn raw history at 600', () => {
  const timings = Array.from({ length: 3001 }, (_, index) => ({
    kind: 'hook', phase: 'agent/request', source: 'bulk', ms: 1, turn: 1,
    marker: `discard-${index}`,
  }))
  const state = reduce([
    event('turn/start', { turn: 1 }, 0),
    timing(timings, 10),
  ])
  assert.equal(state.observations.length, 3000)
  assert.equal(state.turns[0].observations.length, 600)
  assert.equal(state.observationCount, 3001)
  assert.equal(view(state).coverage.observationsTruncated, true)
  assert.equal(view(state).turns[0].hooks[0].callCount, 3001)
  assert.equal(state.observations[0].data.timings[0].marker, undefined)
})

test('view returns only the latest 20 turns, JSON-safe aggregates and no private content', () => {
  let state = init()
  for (let index = 1; index <= 22; index += 1) {
    state = apply(state, event('turn/start', { turn: index }, index * 100))
    state = apply(state, event('assistant/message', {
      turn: index,
      message: { content: `private-reply-${index}`, parts: [{ type: 'text', text: `private-reply-${index}` }] },
    }, index * 100 + 1))
    state = apply(state, event('tool/call', { turn: index, callId: `call-${index}`, name: 'shell', arguments: { command: `secret-command-${index}` } }, index * 100 + 2))
    state = apply(state, event('tool/result', { turn: index, message: { source: { callId: `call-${index}` }, output: `private-output-${index}` } }, index * 100 + 3))
  }
  const projected = view(state)
  assert.doesNotThrow(() => performanceProjectionDefinition.wire.viewSchema.parse(projected))
  assert.equal(projected.turns.length, 20)
  assert.deepEqual(projected.turns.map((turn) => turn.id), Array.from({ length: 20 }, (_, index) => 22 - index))
  assert.equal(projected.updatedAt, 2203)
  assert.doesNotThrow(() => JSON.stringify(projected))
  const serialized = JSON.stringify(projected)
  for (const forbidden of ['private-reply', 'secret-command', 'private-output', 'arguments']) {
    assert.equal(serialized.includes(forbidden), false, `view leaked ${forbidden}`)
  }
  for (const turn of projected.turns) {
    assert.equal(turn.observations, undefined)
    assert.equal(turn.toolSummary[0].name, 'shell')
    assert.equal(turn.toolSummary[0].callCount, 1)
  }
})

test('attributes each turn to its dominant model and ranks models by usage frequency', () => {
  const idle = init()
  assert.equal(apply(idle, event('request/header', { header: { config: { model: 'Nobody' } } }, 5)), idle)

  const state = reduce([
    event('turn/start', { turn: 1 }, 1000),
    event('request/header', { header: { config: { model: 'Heavy-Model', provider: 'mb-token' } } }, 1010),
    event('turn/end', { turn: 1, reason: { kind: 'completed' } }, 91000),
    event('turn/start', { turn: 2 }, 100000),
    event('model/selection', { provider: 'mb-token', model: 'Frequent-Model' }, 100010),
    event('request/header', { header: { config: { model: 'Heavy-Model' } } }, 100020),
    event('model/selection', { provider: 'mb-token', model: 'Frequent-Model' }, 100030),
    event('turn/end', { turn: 2, reason: { kind: 'completed' } }, 101000),
    event('turn/start', { turn: 3 }, 200000),
    event('request/header', { header: { config: { model: 'Frequent-Model' } } }, 200010),
    event('turn/end', { turn: 3, reason: { kind: 'completed' } }, 201000),
  ])

  // 一个 turn 内切换过模型时，归给出现次数最多的那个；不重复计入多个模型
  assert.deepEqual(state.turns.map((turn) => turn.model), ['Heavy-Model', 'Frequent-Model', 'Frequent-Model'])

  // 没有模型信息的请求头不改变状态
  const running = reduce([event('turn/start', { turn: 9 }, 300000)])
  assert.equal(apply(running, event('request/header', { header: { config: {} } }, 300010)), running)

  const summary = view(state).modelSummary
  assert.deepEqual(summary.map((row) => [row.model, row.turnCount]), [['Frequent-Model', 2], ['Heavy-Model', 1]])
  assert.ok(summary[1].totalMs > summary[0].totalMs, 'usage frequency must outrank total duration')
  assert.equal(summary[0].turnCount + summary[1].turnCount, state.turns.length)
  for (const row of summary) {
    assert.equal(Object.prototype.hasOwnProperty.call(row, 'firstTokenMs'), false, 'raw samples must stay private')
    assert.equal(row.firstTokenMedianMs, null)
  }
})

test('counted hook rows aggregate identically to raw rows', () => {
  const raw = reduce([
    event('turn/start', { turn: 1 }, 0),
    timing([
      { kind: 'hook', phase: 'agent/pre-step', source: 'plugin-a', mode: 'inclusive', ms: 5, turn: 1 },
      { kind: 'hook', phase: 'agent/pre-step', source: 'plugin-a', mode: 'inclusive', ms: 7, turn: 1 },
      { kind: 'hook', phase: 'agent/pre-step', source: 'plugin-a', mode: 'inclusive', ms: 9, turn: 1 },
    ], 10),
  ])
  const counted = reduce([
    event('turn/start', { turn: 1 }, 0),
    timing([{ kind: 'hook', phase: 'agent/pre-step', source: 'plugin-a', mode: 'inclusive', turn: 1, count: 3, sumMs: 21, maxMs: 9 }], 10),
  ])

  assert.deepEqual(counted.turns[0].hooks, raw.turns[0].hooks)
  assert.deepEqual(view(counted).turns[0].sources, view(raw).turns[0].sources)
  assert.equal(counted.observationCount, 3)
  assert.equal(raw.observationCount, 3)
  assert.equal(view(counted).coverage.observationsTruncated, false)
})

test('persistence diagnostics mark the observation coverage as truncated', () => {
  const empty = reduce([
    event('turn/start', { turn: 1 }, 0),
    event(TIMING_OBSERVATION_TYPE, { timings: [], diagnostics: { droppedRecords: 4, writeFailures: 0, truncated: true } }, 10),
  ])
  assert.equal(view(empty).coverage.observationsTruncated, true)
  assert.equal(view(empty).coverage.incomplete, true)

  const withRows = reduce([
    event('turn/start', { turn: 1 }, 0),
    event(TIMING_OBSERVATION_TYPE, {
      timings: [{ kind: 'hook', phase: 'agent/request', source: 'plugin-a', ms: 1, turn: 1 }],
      diagnostics: { droppedRecords: 2, writeFailures: 1, truncated: false },
    }, 10),
  ])
  assert.equal(view(withRows).coverage.observationsTruncated, true)
  assert.equal(withRows.turns[0].hooks[0].callCount, 1)

  const clean = reduce([
    event('turn/start', { turn: 1 }, 0),
    timing([{ kind: 'hook', phase: 'agent/request', source: 'plugin-a', ms: 1, turn: 1 }], 10),
  ])
  assert.equal(view(clean).coverage.observationsTruncated, false)
  assert.equal(view(clean).coverage.incomplete, false)
})
