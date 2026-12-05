import { performanceProjectionDefinition } from './projection.mjs'
import { identifyArguments, installListenerInstrumentation } from './instrumentation.mjs'
import { appendPluginRecord } from './runtime-core.mjs'

export const name = 'dsh-performance-monitor'
export const inject = ['sessions', 'sessionProjections']
export { Config } from './config.js'

const SELF = '@local/dsh-performance-monitor'
const RECORD_TYPE = 'plugin:dsh-performance-monitor/timing'

/** Tool rows are flushed on a short debounce; hook rows only at checkpoints. */
const TOOL_ROW_FLUSH_MS = 2000
const TOOL_ROW_THRESHOLD = 50
const MAX_BACKOFF_MS = 60000
const PROBE_COOLDOWN_MS = 600000
const WARN_INTERVAL_MS = 60000
const SEPARATOR = '\u0000'

const DEFAULTS = {
  checkpointMs: 30000,
  maxRowsPerRecord: 120,
  maxRecordsPerTurn: 8,
  maxRecordsPerSession: 400,
  maxRowsPerSession: 20000,
  maxPendingRows: 500,
  retryBaseMs: 1000,
  maxWriteAttempts: 6,
}

/** A session that can never accept writes again: retrying only burns CPU. */
const PERMANENT_WRITE_ERROR = /closed|disposed|destroyed|not found|unknown session|missing session|read-?only|not writable|sealed|frozen|archived/i

function settledPromise(value, finish) {
  // Only native Promise results get chained. A foreign thenable is returned
  // unchanged: reading its getter or replacing its identity can alter behavior.
  if (!(value instanceof Promise)) { finish(); return value }
  return value.then(
    result => { finish(); return result },
    error => { finish(); throw error },
  )
}

function clampInt(value, min, max, fallback) {
  const numeric = Number(value)
  if (!Number.isFinite(numeric)) return fallback
  return Math.min(max, Math.max(min, Math.trunc(numeric)))
}

function resolveLimits(config) {
  const checkpointMs = clampInt(config?.checkpointMs ?? config?.sampleMs, 0, 600000, DEFAULTS.checkpointMs)
  return {
    checkpointMs,
    toolFlushMs: Math.min(checkpointMs, TOOL_ROW_FLUSH_MS),
    maxRowsPerRecord: clampInt(config?.maxRowsPerRecord, 10, 500, DEFAULTS.maxRowsPerRecord),
    maxRecordsPerTurn: clampInt(config?.maxRecordsPerTurn, 0, 50, DEFAULTS.maxRecordsPerTurn),
    maxRecordsPerSession: clampInt(config?.maxRecordsPerSession, 10, 5000, DEFAULTS.maxRecordsPerSession),
    maxRowsPerSession: clampInt(config?.maxRowsPerSession, 100, 200000, DEFAULTS.maxRowsPerSession),
    maxPendingRows: clampInt(config?.maxPendingRows, 50, 5000, DEFAULTS.maxPendingRows),
    retryBaseMs: clampInt(config?.retryBaseMs, 1, 60000, DEFAULTS.retryBaseMs),
    maxWriteAttempts: clampInt(config?.maxWriteAttempts, 1, 20, DEFAULTS.maxWriteAttempts),
  }
}

function hookKey(phase, source, mode, turn) {
  return `${phase}${SEPARATOR}${source}${SEPARATOR}${mode}${SEPARATOR}${Number.isSafeInteger(turn) ? turn : ''}`
}

/**
 * Local diagnostics only. No prompt, message text, tool arguments or output.
 *
 * Hook observations are aggregated in memory per (phase, source, mode, turn)
 * and persisted as counted rows, so a busy session adds a handful of records
 * instead of one record per listener call. Every persistence path is bounded:
 * per-record row count, per-turn checkpoints, per-session records and rows,
 * pending rows, and write attempts with exponential backoff.
 */
export function createMonitor(ctx, config, deps = {}) {
  const append = deps.append ?? appendPluginRecord
  const clock = deps.now ?? (() => Date.now())
  const limits = resolveLimits(config)

  const activeTurns = new Map()
  const currentSteps = new Map()
  const toolTurns = new Map()
  const pending = new Map()
  const writeStates = new Map()
  const timers = new Map()
  const sessions = new Map()
  const preExecuteTimes = new WeakMap()

  let disposed = false
  let droppedRecords = 0
  let writeFailures = 0

  function pendingFor(sessionId) {
    let entry = pending.get(sessionId)
    if (!entry) {
      entry = {
        hooks: new Map(),
        tools: [],
        forced: false,
        turnEnded: false,
        checkpoints: 0,
        records: 0,
        rows: 0,
        dropped: 0,
        failures: 0,
        truncated: false,
        lastWriteAt: 0,
        reportedDropped: 0,
        reportedFailures: 0,
      }
      pending.set(sessionId, entry)
    }
    return entry
  }

  function writeStateFor(sessionId) {
    let state = writeStates.get(sessionId)
    if (!state) {
      state = { attempts: 0, nextAttemptAt: 0, gaveUp: false, probeAt: 0, capped: false, lastWarnAt: 0 }
      writeStates.set(sessionId, state)
    }
    return state
  }

  function pendingRowCount(entry) {
    return entry.hooks.size + entry.tools.length
  }

  function pendingObservationCount(entry) {
    let total = entry.tools.length
    for (const row of entry.hooks.values()) total += row.count
    return total
  }

  function dropPending(sessionId) {
    const entry = pending.get(sessionId)
    if (!entry) return 0
    const dropped = pendingObservationCount(entry)
    entry.hooks.clear()
    entry.tools.length = 0
    if (dropped) {
      entry.dropped += dropped
      entry.truncated = true
      droppedRecords += dropped
    }
    return dropped
  }

  function warnOnce(state, message, ...args) {
    const now = clock()
    if (now - state.lastWarnAt < WARN_INTERVAL_MS) return
    state.lastWarnAt = now
    ctx.logger?.warn?.(message, ...args)
  }

  function resolveTurn(sessionId, identity) {
    if (Number.isSafeInteger(identity.turn)) return identity.turn
    if (typeof identity.callId === 'string') {
      const known = toolTurns.get(sessionId)?.get(identity.callId)
      if (known && Number.isSafeInteger(known.turn)) return known.turn
    }
    const active = activeTurns.get(sessionId)
    return Number.isSafeInteger(active) ? active : null
  }

  function rememberToolCall(identity) {
    if (typeof identity.callId !== 'string' || !identity.sessionId) return
    let calls = toolTurns.get(identity.sessionId)
    if (!calls) { calls = new Map(); toolTurns.set(identity.sessionId, calls) }
    calls.set(identity.callId, { turn: identity.turn, step: identity.step })
  }

  function identityFor(exec) {
    const sessionId = exec?.agent?.id
    const known = typeof exec?.callId === 'string' ? toolTurns.get(sessionId)?.get(exec.callId) : undefined
    return {
      sessionId,
      turn: known?.turn ?? activeTurns.get(sessionId),
      step: known?.step ?? currentSteps.get(sessionId),
      callId: exec?.callId,
      toolName: exec?.name,
    }
  }

  function noteDrop(entry) {
    entry.dropped += 1
    entry.truncated = true
    droppedRecords += 1
  }

  function record(identity, timing) {
    if (disposed || config?.enabled === false || !identity?.sessionId || !timing) return
    const sessionId = identity.sessionId
    const entry = pendingFor(sessionId)
    const state = writeStateFor(sessionId)
    const now = clock()

    if (state.capped || (state.gaveUp && now < state.probeAt)) {
      // Persistence is closed for this session; keep no state for it.
      noteDrop(entry)
      return
    }
    if (state.gaveUp) {
      state.gaveUp = false
      state.attempts = 0
      state.nextAttemptAt = 0
    }

    const ms = Number.isFinite(timing.ms) ? Math.max(0, timing.ms) : 0
    const turn = resolveTurn(sessionId, identity)

    if (timing.kind === 'tool') {
      if (entry.tools.length >= limits.maxPendingRows) { noteDrop(entry); return }
      const row = {
        kind: 'tool',
        phase: timing.phase ?? null,
        source: timing.source || null,
        ms,
        mode: timing.mode ?? null,
      }
      if (Number.isSafeInteger(turn)) row.turn = turn
      if (Number.isSafeInteger(identity.step)) row.step = identity.step
      if (typeof identity.callId === 'string') row.callId = identity.callId
      if (typeof identity.toolName === 'string') row.toolName = identity.toolName
      entry.tools.push(row)
      if (entry.tools.length >= TOOL_ROW_THRESHOLD) {
        entry.forced = true
        schedule(sessionId, 0)
      } else schedule(sessionId, limits.toolFlushMs)
      return
    }

    const phase = typeof timing.phase === 'string' && timing.phase ? timing.phase : 'unknown'
    const source = typeof timing.source === 'string' && timing.source ? timing.source : 'unknown'
    const mode = typeof timing.mode === 'string' && timing.mode ? timing.mode : 'inclusive'
    const key = hookKey(phase, source, mode, turn)
    const existing = entry.hooks.get(key)
    if (existing) {
      existing.count += 1
      existing.sumMs += ms
      if (ms > existing.maxMs) existing.maxMs = ms
    } else {
      if (entry.hooks.size >= limits.maxPendingRows) { noteDrop(entry); return }
      const row = { kind: 'hook', phase, source, mode, count: 1, sumMs: ms, maxMs: ms }
      if (Number.isSafeInteger(turn)) row.turn = turn
      entry.hooks.set(key, row)
    }
    schedule(sessionId, limits.checkpointMs)
  }

  function schedule(sessionId, delay = limits.checkpointMs) {
    if (disposed) return
    const wait = Math.max(0, delay)
    const dueAt = clock() + wait
    const existing = timers.get(sessionId)
    if (existing) {
      if (existing.dueAt <= dueAt) return
      clearTimeout(existing.timer)
      timers.delete(sessionId)
    }
    const timer = setTimeout(() => {
      timers.delete(sessionId)
      flush(sessionId)
    }, wait)
    if (typeof timer.unref === 'function') timer.unref()
    timers.set(sessionId, { timer, dueAt })
  }

  function takeBatch(entry) {
    const rows = []
    if (entry.tools.length) {
      for (const row of entry.tools.splice(0, Math.max(0, limits.maxRowsPerRecord - rows.length))) rows.push(row)
    }
    if (rows.length < limits.maxRowsPerRecord) {
      for (const [key, row] of entry.hooks) {
        if (rows.length >= limits.maxRowsPerRecord) break
        entry.hooks.delete(key)
        rows.push(row)
      }
    }
    return rows
  }

  function restoreBatch(entry, rows) {
    const tools = []
    for (const row of rows) {
      if (row.kind === 'tool') { tools.push(row); continue }
      const key = hookKey(row.phase, row.source, row.mode, row.turn)
      const existing = entry.hooks.get(key)
      if (existing) {
        existing.count += row.count
        existing.sumMs += row.sumMs
        if (row.maxMs > existing.maxMs) existing.maxMs = row.maxMs
      } else entry.hooks.set(key, row)
    }
    if (tools.length) entry.tools.unshift(...tools)
  }

  function diagnosticsFor(entry) {
    if (entry.dropped === entry.reportedDropped && entry.failures === entry.reportedFailures && !entry.truncated) return null
    return { droppedRecords: entry.dropped, writeFailures: entry.failures, truncated: entry.truncated === true }
  }

  function flush(sessionId) {
    if (disposed) return
    const entry = pending.get(sessionId)
    if (!entry) return
    const state = writeStateFor(sessionId)
    const now = clock()

    if (state.gaveUp) {
      if (now < state.probeAt) { dropPending(sessionId); return }
      state.gaveUp = false
      state.attempts = 0
      state.nextAttemptAt = 0
    }
    if (state.capped) { dropPending(sessionId); return }
    if (now < state.nextAttemptAt) { schedule(sessionId, state.nextAttemptAt - now); return }
    if (pendingRowCount(entry) === 0) return

    if (entry.records >= limits.maxRecordsPerSession || entry.rows >= limits.maxRowsPerSession) {
      state.capped = true
      const dropped = dropPending(sessionId)
      warnOnce(state, 'Timing persistence stopped for this session after %d records and %d rows; %d observations were dropped.', entry.records, entry.rows, dropped)
      return
    }

    if (!entry.forced && !entry.turnEnded) {
      // A turn may only write a bounded number of checkpoint records. Leftover
      // rows wait for the next observation, the next turn or the turn-end drain
      // instead of being polled in a loop.
      if (entry.checkpoints >= limits.maxRecordsPerTurn) return
      const wait = entry.lastWriteAt > 0 ? limits.checkpointMs - (now - entry.lastWriteAt) : 0
      if (wait > 0) { schedule(sessionId, wait); return }
    }

    const session = sessions.get(sessionId) ?? ctx.sessions?.get?.(sessionId)
    if (!session) {
      // Nothing can be persisted without a session; retrying cannot help.
      dropPending(sessionId)
      return
    }

    const batch = takeBatch(entry)
    if (batch.length === 0) return
    const diagnostics = diagnosticsFor(entry)
    let wrote = false
    try {
      // The public plugin-record API marks the event ignorable. Ordinary
      // Session.append of an unknown type is rejected when a log is reopened.
      append(session, RECORD_TYPE, diagnostics ? { timings: batch, diagnostics } : { timings: batch })
      wrote = true
    } catch (error) {
      restoreBatch(entry, batch)
      const message = String(error?.message ?? error)
      entry.failures += 1
      writeFailures += 1
      state.attempts += 1
      if (PERMANENT_WRITE_ERROR.test(message) || state.attempts >= limits.maxWriteAttempts) {
        state.gaveUp = true
        state.probeAt = clock() + PROBE_COOLDOWN_MS
        const dropped = dropPending(sessionId)
        warnOnce(state, 'Timing samples could not be saved (%s); pausing persistence for this session and dropping %d observations.', message, dropped)
        return
      }
      const backoff = Math.min(MAX_BACKOFF_MS, limits.retryBaseMs * 2 ** (state.attempts - 1))
      state.nextAttemptAt = clock() + backoff
      warnOnce(state, 'Timing samples could not be saved: %s; retrying in %d ms.', message, backoff)
      schedule(sessionId, backoff)
      return
    }

    if (wrote) {
      entry.records += 1
      entry.rows += batch.length
      entry.lastWriteAt = clock()
      if (!entry.forced && !entry.turnEnded) entry.checkpoints += 1
      entry.reportedDropped = entry.dropped
      entry.reportedFailures = entry.failures
      entry.truncated = false
      entry.forced = false
      if (entry.turnEnded && pendingRowCount(entry) === 0) entry.turnEnded = false
      if (pendingRowCount(entry) > 0) {
        schedule(sessionId, entry.turnEnded ? 0 : limits.checkpointMs)
      }
    }
  }

  ctx.on('session/event', (session, event) => {
    sessions.set(session.id, session)
    if (event.type === RECORD_TYPE) return
    const data = event.data ?? {}
    if (event.type === 'turn/start') {
      activeTurns.set(session.id, data.turn)
      const entry = pendingFor(session.id)
      entry.checkpoints = 0
      if (pendingRowCount(entry) > 0) schedule(session.id, limits.checkpointMs)
    }
    if (event.type === 'step/start') currentSteps.set(session.id, data.step)
    if (event.type === 'tool/call') {
      if (typeof data.callId === 'string') {
        let calls = toolTurns.get(session.id)
        if (!calls) { calls = new Map(); toolTurns.set(session.id, calls) }
        calls.set(data.callId, { turn: data.turn, step: data.step })
      }
    }
    if (event.type === 'tool/result') {
      const callId = data.message?.source?.callId ?? data.message?.callId ?? data.callId
      if (typeof callId === 'string') toolTurns.get(session.id)?.delete(callId)
      schedule(session.id, limits.toolFlushMs)
    }
    if (event.type === 'turn/end') {
      activeTurns.delete(session.id)
      currentSteps.delete(session.id)
      toolTurns.delete(session.id)
      const entry = pendingFor(session.id)
      entry.turnEnded = true
      entry.forced = true
      schedule(session.id, 0)
    }
  }, { prepend: true })

  installListenerInstrumentation(ctx, {
    sourceName: SELF,
    identify: args => identifyArguments(args),
    record: timing => record(timing, timing),
    now: () => performance.now(),
  })

  function toolPhase(phase, measure) {
    return function (...args) {
      const exec = args[0]
      const identity = identityFor(exec)
      const start = performance.now()
      const finish = () => {
        record(identity, { kind: 'tool', phase, source: 'DSH', ms: performance.now() - start, mode: 'wall' })
        rememberToolCall(identity)
      }
      let result
      try { result = Reflect.apply(measure, this, args) }
      catch (error) { finish(); throw error }
      return settledPromise(result, finish)
    }
  }

  ctx.on('tools/pre-execute', toolPhase('preExecute', async (exec, next) => {
    const result = await next()
    preExecuteTimes.set(exec, performance.now())
    return result
  }), { prepend: true })

  ctx.on('tools/execute', toolPhase('execute', (exec, next) => {
    const startedAt = performance.now()
    const preEnd = preExecuteTimes.get(exec)
    if (preEnd !== undefined) {
      record(identityFor(exec), { kind: 'tool', phase: 'approval', source: 'DSH', ms: startedAt - preEnd, mode: 'wall' })
      preExecuteTimes.delete(exec)
    }
    return next()
  }), { prepend: true })

  ctx.on('tools/post-execute', toolPhase('postExecute', (exec, result, next) => next()), { prepend: true })

  ctx.effect(async () => {
    await ctx.sessionProjections.register(performanceProjectionDefinition)
    if (config?.verbose) ctx.logger?.info?.('Local timing monitor active; no remote telemetry is used.')
    return () => {
      disposed = true
      for (const { timer } of timers.values()) clearTimeout(timer)
      timers.clear()
      for (const sessionId of [...pending.keys()]) dropPending(sessionId)
      pending.clear()
      activeTurns.clear()
      currentSteps.clear()
      toolTurns.clear()
      sessions.clear()
      if (droppedRecords || writeFailures) ctx.logger?.warn?.('Timing monitor stopped with %d dropped samples and %d save failures.', droppedRecords, writeFailures)
    }
  }, 'dsh-performance-monitor.register()')

  function stats() {
    let records = 0
    let rows = 0
    for (const entry of pending.values()) { records += entry.records; rows += entry.rows }
    let toolTurnEntries = 0
    for (const calls of toolTurns.values()) toolTurnEntries += calls.size
    return { pendingSessions: pending.size, toolTurnEntries, records, rows, droppedRecords, writeFailures }
  }

  return { stats }
}

export function apply(ctx, config) {
  createMonitor(ctx, config)
}
