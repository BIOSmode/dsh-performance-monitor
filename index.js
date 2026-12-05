import { performanceProjectionDefinition } from './projection.mjs'
import { identifyArguments, installListenerInstrumentation } from './instrumentation.mjs'
import { appendPluginRecord } from './runtime-core.mjs'

export const name = 'dsh-performance-monitor'
export const inject = ['sessions', 'sessionProjections']
export { Config } from './config.js'

const SELF = '@local/dsh-performance-monitor'

function settledPromise(value, finish) {
  // Only native Promise results get chained. A foreign thenable is returned
  // unchanged: reading its getter or replacing its identity can alter behavior.
  if (!(value instanceof Promise)) { finish(); return value }
  return value.then(
    result => { finish(); return result },
    error => { finish(); throw error },
  )
}

/** Local diagnostics only. No prompt, message text, tool arguments or output. */
export function apply(ctx, config) {
  const activeTurns = new Map()
  const currentSteps = new Map()
  const toolContexts = new WeakMap()
  const queues = new Map()
  const scheduled = new Set()
  const timers = new Set()
  const preExecuteTimes = new WeakMap()

  let disposed = false
  let droppedRecords = 0
  let writeFailures = 0
  let lastFailureAt = 0
  let pendingFlush = Promise.resolve()
  const sessions = new Map()
  const toolTurns = new Map()
  const RECORD_TYPE = 'plugin:dsh-performance-monitor/timing'
  function identityFor(exec) {
    const sessionId = exec.agent?.id
    const known = toolContexts.get(exec) ?? toolTurns.get(sessionId + ':' + exec.callId)
    return { ...known, sessionId, turn: known?.turn ?? activeTurns.get(sessionId), step: known?.step ?? currentSteps.get(sessionId), callId: exec.callId, toolName: exec.name }
  }

  function record(identity, timing) {
    if (disposed || config?.enabled === false || !identity?.sessionId || !timing) return
    const item = {
      kind: timing.kind,
      phase: timing.phase,
      source: timing.source || null,
      ms: Number.isFinite(timing.ms) ? Math.max(0, timing.ms) : 0,
      mode: timing.mode,
    }
    if (Number.isSafeInteger(identity.turn)) item.turn = identity.turn
    if (Number.isSafeInteger(identity.step)) item.step = identity.step
    if (typeof identity.callId === 'string') item.callId = identity.callId
    if (typeof identity.toolName === 'string') item.toolName = identity.toolName
    const queue = queues.get(identity.sessionId) ?? []
    if (queue.length >= 2000) { droppedRecords += 1; return }
    queue.push(item)
    queues.set(identity.sessionId, queue)
    schedule(identity.sessionId, timing.kind === 'tool' ? 0 : config?.sampleMs)
  }

  function schedule(sessionId, delay = config?.sampleMs ?? 1000) {
    if (disposed || scheduled.has(sessionId)) return
    scheduled.add(sessionId)
    const timer = setTimeout(() => {
      timers.delete(timer)
      scheduled.delete(sessionId)
      void flush(sessionId)
    }, Math.max(0, delay))
    timers.add(timer)
  }

  async function flush(sessionId) {
    pendingFlush = pendingFlush.then(async () => {
      const queue = queues.get(sessionId)
      const session = sessions.get(sessionId) ?? ctx.sessions.get(sessionId)
      if (!queue?.length || disposed || !session) return
      // The public plugin-record API marks the event ignorable. Ordinary
      // Session.append of an unknown type is rejected when a log is reopened.
      const timings = queue.slice(0, 100)
      try {
        appendPluginRecord(session, RECORD_TYPE, { timings, diagnostics: { droppedRecords, writeFailures } })
        queue.splice(0, timings.length)
      } catch (error) {
        writeFailures += 1
        if (Date.now() - lastFailureAt > 30000) {
          ctx.logger.warn('Timing samples could not be saved: %s', error.message)
          lastFailureAt = Date.now()
        }
      }
      if (queue.length) queues.set(sessionId, queue)
      else queues.delete(sessionId)
      if (queue.length && !disposed) schedule(sessionId, 1000)
    })
    return pendingFlush
  }

  ctx.on('session/event', (session, event) => {
    sessions.set(session.id, session)
    if (event.type === RECORD_TYPE) return
    if (event.type === 'turn/start') activeTurns.set(session.id, event.data.turn)
    if (event.type === 'step/start') currentSteps.set(session.id, event.data.step)
    if (event.type === 'tool/call') toolTurns.set(session.id + ':' + event.data.callId, { turn: event.data.turn, step: event.data.step })
    if (event.type === 'turn/end') {
      activeTurns.delete(session.id)
      currentSteps.delete(session.id)
    }
    if (event.type === 'turn/end' || event.type === 'tool/result') schedule(session.id, 0)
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
        if (exec.callId) toolTurns.set(identity.sessionId + ':' + exec.callId, identity)
        if (phase === 'postExecute') toolContexts.delete(exec)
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
    if (config?.verbose) ctx.logger.info('Local timing monitor active; no remote telemetry is used.')
    return () => {
      disposed = true
      for (const timer of timers) clearTimeout(timer)
      timers.clear()
      activeTurns.clear()
      currentSteps.clear()
      if (droppedRecords || writeFailures) ctx.logger.warn('Timing monitor stopped with %d dropped samples and %d save failures.', droppedRecords, writeFailures)
    }
  }, 'dsh-performance-monitor.register()')
}
