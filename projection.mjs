import { assistantStreamFirstTokenTime } from './runtime-core.mjs'
import { PERF_PROJECTION_KEY, stateSchema, viewSchema } from './schema.mjs'

export { PERF_PROJECTION_KEY } from './schema.mjs'

export const TIMING_OBSERVATION_TYPE = 'plugin:dsh-performance-monitor/timing'

const MAX_OBSERVATIONS = 3000
const MAX_VIEW_TURNS = 20
const MAX_STATE_TURNS = 20
const MIN_OBSERVATION_SEQ = 1_000_000
const UNKNOWN_SOURCE = '来源未识别'

const timestamp = (value) => typeof value === 'number' && Number.isFinite(value) ? value : null
const duration = (value) => typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : null
const text = (value) => typeof value === 'string' && value.length > 0 ? value : null
const elapsed = (start, end) => start == null || end == null ? null : Math.max(0, end - start)
const maxTime = (left, right) => timestamp(left) == null ? timestamp(right) : timestamp(right) == null ? left : Math.max(left, right)
const identity = (left, right) => left === right

function initialTurn(data, startedAt) {
  const id = data.turn
  const parentTurnId = data.parentTurnId ?? data.parentId ?? null
  return {
    id,
    status: 'running',
    model: null,
    _modelCounts: {},
    rootTurnId: data.rootTurnId ?? id,
    parentTurnId,
    predecessorTurnId: data.predecessorTurnId ?? data.predecessorId ?? null,
    startedAt,
    endedAt: null,
    totalMs: null,
    firstTokenMs: null,
    streamingMs: null,
    llmMs: 0,
    toolMs: 0,
    otherMs: 0,
    toolUnionMs: 0,
    toolCount: 0,
    steps: [],
    tools: [],
    hooks: [],
    observations: [],
    observationCount: 0,
    sessionId: data.sessionId ?? null,
    updatedAt: startedAt,
    _firstTokenAt: null,
    _lastAssistantAt: null,
  }
}

function initialStep(data, startedAt) {
  return {
    index: data.step,
    startedAt,
    endedAt: null,
    totalMs: null,
    firstTokenMs: null,
    _firstTokenAt: null,
    llmEndedAt: null,
  }
}

function initialTool(data, turnId, startedAt) {
  return {
    callId: data.callId,
    rootCallId: data.rootCallId ?? data.callId,
    turnId,
    name: text(data.name) ?? text(data.tool),
    source: 'unknown',
    startedAt,
    endedAt: null,
    dispatchMs: null,
    phaseMs: null,
    phases: {},
    observedAt: null,
    status: 'running',
    childCallIds: [],
    step: data.step ?? null,
  }
}

function copyTurn(turn) {
  return {
    ...turn,
    steps: turn.steps.map((step) => ({ ...step })),
    tools: turn.tools.map((tool) => ({
      ...tool,
      phases: { ...tool.phases },
      childCallIds: [...(tool.childCallIds ?? [])],
    })),
    hooks: turn.hooks.map((hook) => ({ ...hook })),
    observations: [...turn.observations],
    _modelCounts: { ...(turn._modelCounts ?? {}) },
  }
}

function cloneState(state) {
  return {
    ...state,
    turns: state.turns.map((turn) => {
      const copy = copyTurn(turn)
      copy.observations = [...turn.observations]
      return copy
    }),
    observations: [...state.observations],
    observationCount: state.observationCount ?? 0,
    observationsTruncated: state.observationsTruncated === true,
  }
}

function eventTime(event, data = event.data) {
  return timestamp(event.time) ?? timestamp(data?.at) ?? 0
}

function updateClock(state, turn, at) {
  state.updatedAt = maxTime(state.updatedAt, at)
  if (turn) turn.updatedAt = maxTime(turn.updatedAt, at)
}

function unionMs(intervals) {
  const sorted = intervals
    .filter(([start, end]) => timestamp(start) != null && timestamp(end) != null && end >= start)
    .sort((left, right) => left[0] - right[0] || left[1] - right[1])
  let total = 0
  let start = null
  let end = null
  for (const interval of sorted) {
    if (start == null) {
      ;[start, end] = interval
    } else if (interval[0] <= end) {
      end = Math.max(end, interval[1])
    } else {
      total += end - start
      ;[start, end] = interval
    }
  }
  return start == null ? 0 : total + end - start
}

function toolWallMs(tool) {
  return elapsed(tool.startedAt, tool.endedAt)
}

function recalculate(turn) {
  turn.llmMs = unionMs(turn.steps
    .filter((step) => step.llmEndedAt != null)
    .map((step) => [step.startedAt, step.llmEndedAt]))
  const completedTools = turn.tools.filter((tool) => tool.endedAt != null)
  turn.toolUnionMs = unionMs(completedTools.map((tool) => [tool.startedAt, tool.endedAt]))
  turn.toolMs = completedTools.reduce((sum, tool) => sum + (duration(tool.dispatchMs) ?? toolWallMs(tool) ?? 0), 0)
  turn.toolCount = turn.tools.length
  turn.otherMs = turn.totalMs == null ? 0 : Math.max(0, turn.totalMs - turn.llmMs - turn.toolUnionMs)
}

function isToolCallType(value) {
  return value === 'tool-call' || value === 'function-call'
}

function hasDirectToken(node) {
  if (!node || typeof node !== 'object') return false
  if (typeof node.text === 'string' && node.text.length > 0) return true
  return isToolCallType(node.type)
}

function assistantFirstTokenTime(data) {
  // The canonical helper also returns the event time for an empty snapshot.
  // Only a non-empty text delta or an actual tool-call counts as first output.
  const chunks = Array.isArray(data.stream) ? data.stream : []
  const actual = chunks.some((item) => {
    const chunk = item?.chunk ?? item
    return (chunk?.type === 'text-delta' && ((typeof chunk.delta === 'string' && chunk.delta.length > 0) || (typeof chunk.text === 'string' && chunk.text.length > 0)))
      || (chunk?.type === 'reasoning-delta' && typeof chunk.text === 'string' && chunk.text.length > 0)
      || (chunk?.type === 'tool-call-delta' && ((typeof chunk.argumentsDelta === 'string' && chunk.argumentsDelta.length > 0) || chunk.name !== undefined))
      || (item?.type === 'tool-call-chunks' && item.name !== undefined)
      || (Array.isArray(item?.fragments) && item.fragments.some((fragment) => fragment !== ''))
  })
  return actual ? assistantStreamFirstTokenTime(data.stream) ?? null : null
}

function applyAssistantMessage(state, turn, data, at) {
  const tokenAt = assistantFirstTokenTime(data)
  if (tokenAt != null) {
    turn._firstTokenAt = turn._firstTokenAt == null ? tokenAt : Math.min(turn._firstTokenAt, tokenAt)
    turn.firstTokenMs = elapsed(turn.startedAt, turn._firstTokenAt)
    turn._lastAssistantAt = maxTime(turn._lastAssistantAt, tokenAt)
    const step = turn.steps.find((candidate) => identity(candidate.index, data.step))
    if (step) {
      step._firstTokenAt = step._firstTokenAt == null ? tokenAt : Math.min(step._firstTokenAt, tokenAt)
      step.firstTokenMs = elapsed(step.startedAt, step._firstTokenAt)
      step.llmEndedAt = maxTime(step.llmEndedAt, at)
    }
  }
  turn._lastAssistantAt = maxTime(turn._lastAssistantAt, at)
  turn.streamingMs = turn._firstTokenAt == null ? null : elapsed(turn._firstTokenAt, turn._lastAssistantAt)
}

function timingSource(timing) {
  const source = text(timing.source)
  return source == null || source === 'unknown' ? UNKNOWN_SOURCE : source
}

function normalizeTiming(timing) {
  const normalized = {}
  for (const key of ['kind', 'phase', 'source', 'tool', 'toolName', 'callId', 'turnId', 'turn', 'sessionId', 'phaseMs', 'ms', 'totalMs', 'status', 'detail', 'mode', 'count', 'sumMs', 'maxMs']) {
    if (timing[key] !== undefined) normalized[key] = timing[key]
  }
  if (normalized.turnId == null && normalized.turn != null) normalized.turnId = normalized.turn
  if (normalized.tool == null && normalized.toolName != null) normalized.tool = normalized.toolName
  if (normalized.phaseMs == null && duration(normalized.ms) != null) normalized.phaseMs = normalized.ms
  return normalized
}

/** Observations represented by one persisted row: raw rows are one, aggregates carry a count. */
function timingObservationCount(timing) {
  return Number.isSafeInteger(timing?.count) && timing.count > 0 ? timing.count : 1
}

/** Total listener time represented by one row: aggregated sumMs first, raw phaseMs second. */
function timingInclusiveMs(timing) {
  return duration(timing?.sumMs) ?? duration(timing?.phaseMs) ?? 0
}

function normalizeObservation(event, timing) {
  return {
    type: TIMING_OBSERVATION_TYPE,
    seq: MIN_OBSERVATION_SEQ + 1,
    time: eventTime(event),
    data: { timings: [normalizeTiming(timing)] },
  }
}

function observationSeq(state, eventSeq, offset) {
  const proposed = Number.isSafeInteger(eventSeq) && eventSeq > MIN_OBSERVATION_SEQ ? eventSeq + offset : null
  const previous = state.observations.at(-1)?.seq ?? MIN_OBSERVATION_SEQ
  const fallback = Number.isSafeInteger(previous) && previous >= MIN_OBSERVATION_SEQ ? previous + 1 : MIN_OBSERVATION_SEQ + 1
  return Number.isSafeInteger(proposed) && proposed > previous ? proposed : fallback
}

function pushCapped(items, observation, limit = MAX_OBSERVATIONS) {
  items.push(observation)
  return items.length > limit ? (items.splice(0, items.length - limit), true) : false
}

function toolTurnByCallId(state, callId) {
  if (callId == null) return null
  const matches = []
  for (const turn of state.turns) {
    if (turn.tools.some((tool) => identity(tool.callId, callId))) matches.push(turn)
  }
  return matches.length === 1 ? matches[0] : null
}

function modelOf(data) {
  return text(data?.model) ?? text(data?.header?.config?.model) ?? null
}

function dominantModel(counts) {
  let best = null
  let bestN = -1
  for (const [model, count] of Object.entries(counts ?? {})) {
    if (count > bestN) { best = model; bestN = count }
  }
  return best
}

function latestRunningTurn(state) {
  return state.turns
    .filter((turn) => turn.status === 'running')
    .sort((left, right) => right.startedAt - left.startedAt)[0] ?? null
}

function applyModelEvent(state, data, at) {
  const model = modelOf(data)
  if (!model) return state
  const turn = latestRunningTurn(state)
  if (!turn) return state
  const next = cloneState(state)
  const target = next.turns.find((candidate) => identity(candidate.id, turn.id))
  target._modelCounts = { ...(target._modelCounts ?? {}) }
  target._modelCounts[model] = (target._modelCounts[model] ?? 0) + 1
  target.model = dominantModel(target._modelCounts)
  updateClock(next, target, at)
  return next
}

function latestOpenTurn(state, sessionId) {
  let candidates = state.turns.filter((turn) => turn.status === 'running')
  if (sessionId != null) {
    const exact = candidates.filter((turn) => identity(turn.sessionId, sessionId))
    if (exact.length > 0) candidates = exact
    else if (candidates.some((turn) => turn.sessionId != null)) return null
  }
  return candidates.sort((left, right) => right.startedAt - left.startedAt)[0] ?? null
}

function observationTurn(state, timing) {
  if (timing.turnId != null) {
    const explicit = state.turns.find((turn) => identity(turn.id, timing.turnId))
    if (explicit) return explicit
    return toolTurnByCallId(state, timing.callId)
  }
  const byCall = toolTurnByCallId(state, timing.callId)
  if (byCall) return byCall
  if (timing.callId != null) return null
  if (timing.sessionId != null) return latestOpenTurn(state, timing.sessionId)
  if (timing.kind === 'hook' && timing.phase?.startsWith('agent/')) return latestOpenTurn(state)
  return null
}

function aggregateHook(turn, timing) {
  const phase = text(timing.phase) ?? '未标识阶段'
  const kind = phase.startsWith('tools/') || (!phase.startsWith('agent/') && timing.callId != null) ? 'tool' : 'agent'
  const source = timingSource(timing)
  let hook = turn.hooks.find((candidate) => candidate.source === source && candidate.phase === phase && candidate.kind === kind)
  if (!hook) {
    hook = { source, phase, kind, callCount: 0, inclusiveMs: 0 }
    turn.hooks.push(hook)
  }
  hook.callCount += timingObservationCount(timing)
  hook.inclusiveMs += timingInclusiveMs(timing)
}

function normalizedToolPhase(phase) {
  if (phase === 'approval') return 'approval'
  if (phase === 'execute' || phase === 'tools/execute') return 'execute'
  if (phase === 'postExecute' || phase === 'post-execute' || phase === 'tools/post-execute') return 'postExecute'
  return null
}

function applyToolTiming(tool, timing, at) {
  tool.observedAt = maxTime(tool.observedAt, at)
  tool.source = text(timing.source) ?? tool.source ?? UNKNOWN_SOURCE
  const phaseMs = duration(timing.phaseMs)
  if (phaseMs != null) tool.phaseMs = phaseMs
  const phase = normalizedToolPhase(timing.phase)
  if (phase && phaseMs != null) tool.phases[phase] = (tool.phases[phase] ?? 0) + phaseMs
  const totalMs = duration(timing.totalMs)
  if (totalMs != null) tool.dispatchMs = totalMs
  else if (timing.phase === 'dispatch' && phaseMs != null) tool.dispatchMs = phaseMs
  if (timing.status != null) {
    const status = String(timing.status)
    if (status === 'error' || status === 'failed') tool.status = 'failed'
    else if (status === 'aborted' || status === 'cancelled') tool.status = 'cancelled'
    else if (tool.endedAt != null && ['ok', 'success', 'completed'].includes(status)) tool.status = 'completed'
  }
}

function attachObservation(state, turn, observation) {
  if (turn.observations.some((candidate) => candidate.seq === observation.seq)) return
  if (pushCapped(turn.observations, observation, 600)) state.observationsTruncated = true
  for (const timing of observation.data.timings) {
    if (timing.kind === 'hook') aggregateHook(turn, timing)
    if (timing.kind === 'tool' && timing.callId != null) {
      const tool = turn.tools.find((candidate) => identity(candidate.callId, timing.callId))
      if (tool) {
        applyToolTiming(tool, timing, observation.time)
        recalculate(turn)
      }
    }
  }
  turn.updatedAt = maxTime(turn.updatedAt, observation.time)
}

function closeStep(step, at) {
  if (step.endedAt != null) return
  step.endedAt = at
  step.totalMs = elapsed(step.startedAt, at)
}

function endTurn(turn, data, at) {
  if (turn.status !== 'running') return
  for (const step of turn.steps) if (step.endedAt == null) closeStep(step, at)
  turn.endedAt = at
  turn.totalMs = elapsed(turn.startedAt, at)
  const kind = data.reason?.kind
  turn.status = data.error != null || kind === 'error' ? 'failed'
    : ['aborted', 'cancelled', 'canceled'].includes(kind) ? 'cancelled' : 'completed'
  recalculate(turn)
}

function toolResultCallId(data) {
  return data.message?.source?.callId ?? data.message?.callId ?? data.callId ?? null
}

function toolResultFailed(data) {
  return data.error != null || data.message?.error != null || data.message?.isError === true
}

function viewStep(step) {
  return {
    index: step.index,
    startedAt: step.startedAt,
    endedAt: step.endedAt,
    totalMs: step.totalMs,
    firstTokenMs: step.firstTokenMs,
  }
}

function viewTool(tool) {
  return {
    callId: tool.callId,
    rootCallId: tool.rootCallId,
    turnId: tool.turnId,
    name: tool.name,
    source: tool.source,
    startedAt: tool.startedAt,
    endedAt: tool.endedAt,
    dispatchMs: tool.dispatchMs,
    phaseMs: tool.phaseMs ?? null,
    phases: { ...tool.phases },
    observedAt: tool.observedAt ?? null,
    status: tool.status,
    childCallIds: [...tool.childCallIds],
    wallMs: toolWallMs(tool),
  }
}

function summarizeTools(tools) {
  const groups = new Map()
  for (const tool of tools) {
    const name = tool.name ?? '未命名工具'
    const source = tool.source === 'unknown' ? null : tool.source
    const key = `${name}\0${source ?? ''}`
    if (!groups.has(key)) groups.set(key, { name, source, callCount: 0, totalMs: 0 })
    const group = groups.get(key)
    group.callCount += 1
    if (tool.endedAt != null) group.totalMs += duration(tool.dispatchMs) ?? toolWallMs(tool) ?? 0
  }
  return [...groups.values()].sort((left, right) => right.totalMs - left.totalMs || left.name.localeCompare(right.name))
}

function sourceSummary(turn) {
  const groups = new Map()
  const add = (source, ms, count, inclusive) => {
    const name = source === 'unknown' ? null : source || null
    if (!groups.has(name)) groups.set(name, { source: name, ms: 0, count: 0, inclusiveMs: 0 })
    const group = groups.get(name)
    group.count += count
    if (inclusive) group.inclusiveMs += ms
    else group.ms += ms
  }
  for (const tool of turn.tools) add(tool.source, duration(tool.dispatchMs) ?? toolWallMs(tool) ?? 0, 1, false)
  for (const hook of turn.hooks) add(hook.source, hook.inclusiveMs, hook.callCount, true)
  return [...groups.values()].sort((left, right) => right.inclusiveMs - left.inclusiveMs || right.ms - left.ms)
}

function viewTurn(turn) {
  return {
    id: turn.id,
    status: turn.status,
    model: turn.model ?? null,
    rootTurnId: turn.rootTurnId,
    parentTurnId: turn.parentTurnId,
    predecessorTurnId: turn.predecessorTurnId,
    startedAt: turn.startedAt,
    endedAt: turn.endedAt,
    totalMs: turn.totalMs,
    firstTokenMs: turn.firstTokenMs,
    streamingMs: turn.streamingMs,
    llmMs: turn.llmMs,
    toolMs: turn.toolMs,
    otherMs: turn.otherMs,
    toolUnionMs: turn.toolUnionMs,
    toolCount: turn.toolCount,
    steps: turn.steps.map(viewStep),
    tools: turn.tools.map(viewTool),
    toolSummary: summarizeTools(turn.tools),
    sources: sourceSummary(turn),
    hooks: turn.hooks.map((hook) => ({ ...hook })),
  }
}

function init() {
  return { version: 1, turns: [], observations: [] }
}

function apply(state, event) {
  if (!event || typeof event.type !== 'string' || !event.data || typeof event.data !== 'object') return state
  const next = applyEvent(state, event)
  if (next === state || next.turns.length <= MAX_STATE_TURNS) return next
  const completed = next.turns.filter((turn) => turn.status !== 'running')
  const removeCount = next.turns.length - MAX_STATE_TURNS
  if (completed.length < removeCount) return next // Never discard an active turn.
  const removed = new Set(completed.slice(0, removeCount).map((turn) => turn.id))
  return { ...next, turns: next.turns.filter((turn) => !removed.has(turn.id)), historyLimited: true }
}

function applyEvent(state, event) {
  const data = event.data
  if (event.type === TIMING_OBSERVATION_TYPE) {
    const timings = Array.isArray(data.timings) ? data.timings.filter((timing) => timing && typeof timing === 'object') : []
    const diagnostics = data.diagnostics
    const flagged = Boolean(diagnostics) && typeof diagnostics === 'object'
      && (diagnostics.truncated === true || (Number.isFinite(diagnostics.droppedRecords) && diagnostics.droppedRecords > 0))
    if (timings.length === 0) return flagged ? { ...state, observationsTruncated: true } : state
    const next = cloneState(state)
    if (flagged) next.observationsTruncated = true
    const at = eventTime(event)
    for (let index = 0; index < timings.length; index += 1) {
      const observation = normalizeObservation(event, timings[index])
      observation.seq = observationSeq(next, event.seq, index)
      if (pushCapped(next.observations, observation)) next.observationsTruncated = true
      next.observationCount = (next.observationCount ?? 0) + timingObservationCount(observation.data.timings[0])
      const turn = observationTurn(next, observation.data.timings[0])
      if (turn) attachObservation(next, turn, observation)
      updateClock(next, turn, at)
    }
    return next
  }

  if (event.type === 'turn/start') {
    if (data.turn == null || state.turns.some((turn) => identity(turn.id, data.turn))) return state
    const at = timestamp(data.submitAt) ?? eventTime(event, data)
    const next = cloneState(state)
    const turn = initialTurn(data, at)
    if (turn.parentTurnId != null) {
      const parent = next.turns.find((candidate) => identity(candidate.id, turn.parentTurnId))
      if (parent && data.rootTurnId == null) turn.rootTurnId = parent.rootTurnId
    }
    next.turns.push(turn)
    for (const observation of next.observations) {
      if (observation.data.timings.some((timing) => identity(timing.turnId, turn.id))) attachObservation(next, turn, observation)
    }
    updateClock(next, turn, eventTime(event, data))
    return next
  }

  if (event.type === 'turn/end') {
    const existing = state.turns.find((turn) => identity(turn.id, data.turn))
    if (!existing || existing.status !== 'running') return state
    const next = cloneState(state)
    const turn = next.turns.find((candidate) => identity(candidate.id, data.turn))
    const at = eventTime(event, data)
    endTurn(turn, data, at)
    updateClock(next, turn, at)
    return next
  }

  if (event.type === 'model/selection' || event.type === 'request/header') {
    return applyModelEvent(state, data, eventTime(event, data))
  }

  const turn = state.turns.find((candidate) => identity(candidate.id, data.turn))
  if (!turn) return state

  if (event.type === 'step/start') {
    if (data.step == null || turn.steps.some((step) => identity(step.index, data.step))) return state
    const next = cloneState(state)
    const target = next.turns.find((candidate) => identity(candidate.id, data.turn))
    const at = eventTime(event, data)
    target.steps.push(initialStep(data, at))
    updateClock(next, target, at)
    return next
  }

  if (event.type === 'step/end') {
    const existingStep = turn.steps.find((step) => identity(step.index, data.step) && step.endedAt == null)
    if (!existingStep) return state
    const next = cloneState(state)
    const target = next.turns.find((candidate) => identity(candidate.id, data.turn))
    const at = eventTime(event, data)
    closeStep(target.steps.find((step) => identity(step.index, data.step)), at)
    recalculate(target)
    updateClock(next, target, at)
    return next
  }

  if (event.type === 'assistant/attempt') {
    const step = turn.steps.find((candidate) => identity(candidate.index, data.step) && candidate._firstTokenAt == null)
    const tokenAt = assistantFirstTokenTime(data)
    if (!step || tokenAt == null) return state
    const next = cloneState(state)
    const target = next.turns.find((candidate) => identity(candidate.id, data.turn))
    const targetStep = target.steps.find((candidate) => identity(candidate.index, data.step))
    targetStep._firstTokenAt = tokenAt
    targetStep.firstTokenMs = elapsed(targetStep.startedAt, tokenAt)
    if (target._firstTokenAt == null) {
      target._firstTokenAt = tokenAt
      target.firstTokenMs = elapsed(target.startedAt, tokenAt)
    }
    return next
  }

  if (event.type === 'assistant/message') {
    const step = turn.steps.find((candidate) => identity(candidate.index, data.step) && candidate.llmEndedAt == null)
    if (!step) return state
    const next = cloneState(state)
    const target = next.turns.find((candidate) => identity(candidate.id, data.turn))
    const targetStep = target.steps.find((candidate) => identity(candidate.index, data.step))
    const at = eventTime(event, data)
    const tokenAt = targetStep._firstTokenAt ?? assistantFirstTokenTime(data)
    if (targetStep._firstTokenAt == null && tokenAt != null) {
      targetStep._firstTokenAt = tokenAt
      targetStep.firstTokenMs = elapsed(targetStep.startedAt, tokenAt)
      if (target._firstTokenAt == null) {
        target._firstTokenAt = tokenAt
        target.firstTokenMs = elapsed(target.startedAt, tokenAt)
      }
    }
    applyAssistantMessage(next, target, data, at)
    targetStep.llmEndedAt = at
    recalculate(target)
    updateClock(next, target, at)
    return next
  }

  if (event.type === 'tool/call') {
    if (data.callId == null || turn.tools.some((tool) => identity(tool.callId, data.callId))) return state
    const next = cloneState(state)
    const target = next.turns.find((candidate) => identity(candidate.id, data.turn))
    const at = eventTime(event, data)
    const tool = initialTool(data, target.id, at)
    if (data.parentCallId != null) {
      const parent = target.tools.find((candidate) => identity(candidate.callId, data.parentCallId))
      if (parent) {
        tool.rootCallId = parent.rootCallId
        if (!parent.childCallIds.some((callId) => identity(callId, tool.callId))) parent.childCallIds.push(tool.callId)
      }
    }
    target.tools.push(tool)
    recalculate(target)
    for (const observation of next.observations) {
      if (!observation.data.timings.some((timing) => identity(timing.callId, data.callId))) continue
      const timing = observation.data.timings.find((candidate) => identity(candidate.callId, data.callId))
      const owner = observationTurn(next, timing)
      if (owner) attachObservation(next, owner, observation)
    }
    updateClock(next, target, at)
    return next
  }

  if (event.type === 'tool/result') {
    const callId = toolResultCallId(data)
    const existingTool = turn.tools.find((tool) => identity(tool.callId, callId) && tool.endedAt == null)
    if (!existingTool) return state
    const next = cloneState(state)
    const target = next.turns.find((candidate) => identity(candidate.id, data.turn))
    const tool = target.tools.find((candidate) => identity(candidate.callId, callId))
    const at = eventTime(event, data)
    tool.endedAt = at
    tool.status = toolResultFailed(data) ? 'failed' : 'completed'
    recalculate(target)
    updateClock(next, target, at)
    return next
  }

  return state
}

function modelSummary(turns) {
  const groups = new Map()
  for (const turn of turns) {
    const model = turn.model ?? null
    const key = model ?? '__unattributed__'
    if (!groups.has(key)) groups.set(key, { model, turnCount: 0, totalMs: 0, llmMs: 0, toolMs: 0, otherMs: 0, firstTokenMs: [] })
    const group = groups.get(key)
    group.turnCount += 1
    group.totalMs += duration(turn.totalMs) ?? 0
    group.llmMs += duration(turn.llmMs) ?? 0
    group.toolMs += duration(turn.toolUnionMs) ?? 0
    group.otherMs += duration(turn.otherMs) ?? 0
    if (turn.firstTokenMs != null) group.firstTokenMs.push(turn.firstTokenMs)
  }
  return [...groups.values()]
    .map((group) => ({
      model: group.model,
      turnCount: group.turnCount,
      totalMs: group.totalMs,
      llmMs: group.llmMs,
      toolMs: group.toolMs,
      otherMs: group.otherMs,
      firstTokenMedianMs: median(group.firstTokenMs),
    }))
    .sort((left, right) => right.turnCount - left.turnCount || right.totalMs - left.totalMs)
}

function median(values) {
  if (!values.length) return null
  const sorted = [...values].sort((a, b) => a - b)
  const mid = Math.floor(sorted.length / 2)
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2
}

function view(state) {
  const turns = [...state.turns]
    .sort((left, right) => right.startedAt - left.startedAt)
    .slice(0, MAX_VIEW_TURNS)
    .map(viewTurn)
  let updatedAt = timestamp(state.updatedAt) ?? 0
  for (const observation of state.observations) updatedAt = maxTime(updatedAt, observation.time) ?? 0
  for (const turn of state.turns) updatedAt = maxTime(updatedAt, turn.updatedAt) ?? 0
  return {
    version: 1,
    turns,
    updatedAt,
    modelSummary: modelSummary(state.turns),
    coverage: {
      historyLimited: state.historyLimited === true,
      observationsTruncated: state.observationsTruncated === true,
      incomplete: state.observationsTruncated === true || state.historyLimited === true,
    },
  }
}

export const performanceProjectionDefinition = {
  key: PERF_PROJECTION_KEY,
  stateVersion: 1,
  stateSchema,
  init,
  apply,
  view,
  wire: { viewSchema, view, summary: false },
}
