export const num = value => typeof value === 'number' && Number.isFinite(value) ? value : 0

export function duration(value) {
  const ms = Math.max(0, num(value))
  return ms < 1000 ? `${Math.round(ms)}ms` : ms < 60000 ? `${(ms / 1000).toFixed(ms < 10000 ? 1 : 0)}s` : `${Math.floor(ms / 60000)}m ${Math.round(ms % 60000 / 1000)}s`
}

export function recentTurn(state) {
  return state?.turns?.find(turn => turn.status === 'running') ?? state?.turns?.[0] ?? null
}

export function byUsageFrequency(rows) {
  return [...(rows || [])].sort((left, right) => num(right.turnCount) - num(left.turnCount) || num(right.totalMs) - num(left.totalMs))
}

export function modelHues(rows, total = 8) {
  const used = new Set()
  return (rows || []).map(row => {
    const name = String(row?.model ?? '')
    let start = 0
    for (let index = 0; index < name.length; index += 1) start = (start * 31 + name.charCodeAt(index)) % total
    let hue = start
    for (let step = 0; step < total; step += 1) {
      const candidate = (start + step) % total
      if (!used.has(candidate)) { hue = candidate; break }
    }
    used.add(hue)
    return hue + 1
  })
}

export function selectView(state, now) {
  const turn = recentTurn(state)
  if (!turn) return { turn: null, recentTurns: [], modelSummary: [] }
  const running = turn.status === 'running'
  const activeTools = turn.tools?.filter(tool => tool.status === 'running') || []
  const activeTool = activeTools[0]
  const tools = (turn.toolSummary || []).map(item => ({ name: item.name, source: item.source, ms: item.totalMs, count: item.callCount }))
  const totalMs = running ? Math.max(num(turn.totalMs), now - turn.startedAt) : turn.totalMs
  return {
    turn: { ...turn, elapsedMs: totalMs, ttftMs: turn.firstTokenMs, toolWallMs: turn.toolMs, toolCoverageMs: turn.toolUnionMs, activeTool, activeTools, tools },
    recentTurns: state.turns.slice(0, 5).map(item => ({ turn: item.id, elapsedMs: item.status === 'running' ? Math.max(num(item.totalMs), now - item.startedAt) : item.totalMs })),
    modelSummary: byUsageFrequency(state.modelSummary),
    coverage: state.coverage || {},
  }
}
