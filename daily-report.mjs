/**
 * 每晚/每晨复盘 DSH 各环节耗时。
 * 扫描全部工作区的会话日志（最近 WINDOW_MS 内），复用 performanceProjectionDefinition
 * 折叠每个会话，产出跨会话的 Markdown 复盘报告。数字与 composer「耗时」弹层同源。
 *
 * 运行（需 Electron 读取 ASAR 内 zod/dsh-llm/dsh-session）：
 *   ELECTRON_RUN_AS_NODE=1 "$DSH_NODE_EXECUTABLE" node daily-report.mjs
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { zstdDecompressSync } from 'node:zlib'
import { performanceProjectionDefinition } from './projection.mjs'

const DSH_HOME = process.env.DSH_HOME
  || (process.env.DSH_PROFILE_DIR ? path.resolve(process.env.DSH_PROFILE_DIR, '..', '..') : path.join(os.homedir(), '.dsh'))
const SESSIONS_ROOT = process.env.DSH_SESSIONS_ROOT || path.join(DSH_HOME, 'sessions')
const REPORT_DIR = process.env.DSH_PERF_REPORT_DIR || path.join(DSH_HOME, 'reports', 'ds-performance')
const WINDOW_MS = 24 * 60 * 60 * 1000
const TOP_TOOLS = 10
const TOP_SESSIONS = 15

// ---- zstd 帧扫描（与 inspect-local.mjs 同源，已验证） ----
function scanZstdFrames(buffer) {
  const frames = []
  let offset = 0
  while (offset + 4 <= buffer.length) {
    const start = offset
    if (buffer.readUInt32LE(offset) !== 0xfd2fb528) return { frames }
    const descriptor = buffer[offset + 4]
    const dictionaryBytes = [0, 1, 2, 4][descriptor & 3]
    const contentSizeFlag = descriptor >>> 6
    const contentSizeBytes = contentSizeFlag === 0 ? ((descriptor & 0x20) ? 1 : 0) : 1 << contentSizeFlag
    offset += 5 + ((descriptor & 0x20) ? 0 : 1) + dictionaryBytes + contentSizeBytes
    while (offset + 3 <= buffer.length) {
      const header = buffer.readUIntLE(offset, 3)
      offset += 3
      const type = (header >>> 1) & 3
      const payloadBytes = type === 1 ? 1 : header >>> 3
      offset += payloadBytes
      if (offset > buffer.length) return { frames }
      if (header & 1) break
    }
    offset += (descriptor & 4) ? 4 : 0
    if (offset > buffer.length) return { frames }
    frames.push({ start, end: offset })
  }
  return { frames }
}

// ---- 会话文件发现 ----
function collectSessionFiles(now) {
  const files = []
  let workspaceDir
  for (const ws of fs.readdirSync(SESSIONS_ROOT)) {
    workspaceDir = path.join(SESSIONS_ROOT, ws)
    let st
    try { st = fs.statSync(workspaceDir) } catch { continue }
    if (!st.isDirectory()) continue
    for (const sid of fs.readdirSync(workspaceDir)) {
      const sessionDir = path.join(workspaceDir, sid)
      const file = path.join(sessionDir, 'session.v4.jsonl.zstd')
      let fst
      try { fst = fs.statSync(file) } catch { continue }
      if (!fst.isFile()) continue
      if (now - fst.mtimeMs > WINDOW_MS) continue
      files.push({ file, workspace: ws, sessionId: sid, mtimeMs: fst.mtimeMs, bytes: fst.size })
    }
  }
  return files.sort((a, b) => b.mtimeMs - a.mtimeMs)
}

// ---- 折叠单个会话 ----
function foldSession(file) {
  const buffer = fs.readFileSync(file)
  const { frames } = scanZstdFrames(buffer)
  let state = performanceProjectionDefinition.init()
  let eventCount = 0
  let timingCount = 0
  let decodeErrors = 0
  let currentTurn = null
  const turnModelCount = new Map() // turn -> Map(model -> count)
  for (const frame of frames) {
    let text
    try { text = zstdDecompressSync(buffer.subarray(frame.start, frame.end)).toString('utf8') }
    catch { decodeErrors += 1; continue }
    for (const line of text.split(/\r?\n/)) {
      if (!line.trim()) continue
      let event
      try { event = JSON.parse(line) } catch { continue }
      eventCount += 1
      if (event.type === 'plugin:dsh-performance-monitor/timing') timingCount += 1
      // 归因模型：turn/start 维护当前 turn；model/selection 与 request/header 提供权威 model
      if (event.type === 'turn/start') currentTurn = event.data?.turn ?? currentTurn
      let model = null
      if (event.type === 'model/selection') model = event.data?.model
      else if (event.type === 'request/header') model = event.data?.header?.config?.model
      if (model && currentTurn != null) {
        if (!turnModelCount.has(currentTurn)) turnModelCount.set(currentTurn, new Map())
        const m = turnModelCount.get(currentTurn)
        m.set(model, (m.get(model) || 0) + 1)
      }
      state = performanceProjectionDefinition.apply(state, event)
    }
  }
  const view = performanceProjectionDefinition.wire.view(state)
  // 每个 turn 归因到出现次数最多的模型（避免切换模型的 turn 被重复计入多个模型）
  const turnModel = new Map() // turn -> dominant model string
  for (const [turn, m] of turnModelCount) {
    let best = null
    let bestN = -1
    for (const [model, n] of m) {
      if (n > bestN) { best = model; bestN = n }
    }
    if (best != null) turnModel.set(turn, best)
  }
  return { view, eventCount, timingCount, decodeErrors, turnModel }
}

// ---- 格式化 ----
function fmtMs(ms) {
  if (ms == null || !Number.isFinite(ms)) return '—'
  const s = ms / 1000
  if (s < 60) return `${s.toFixed(1)}s`
  const m = Math.floor(s / 60)
  if (m < 60) return `${m}m ${Math.round(s - m * 60)}s`
  const h = Math.floor(m / 60)
  return `${h}h ${m - h * 60}m`
}
function pct(part, whole) {
  if (!whole) return '0%'
  return `${((part / whole) * 100).toFixed(1)}%`
}
function median(values) {
  if (!values.length) return null
  const sorted = [...values].sort((a, b) => a - b)
  const mid = Math.floor(sorted.length / 2)
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2
}
function isoDate(ts) {
  const d = new Date(ts)
  const pad = (n) => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`
}
function shortId(sid) {
  return sid.length > 12 ? `${sid.slice(0, 8)}…${sid.slice(-4)}` : sid
}

// ---- 关注点规则（保守，宁缺勿滥） ----
function assess(allTurns, aggTools, aggSources, firstTokens) {
  const notes = []
  const totalMs = allTurns.reduce((s, t) => s + (t.totalMs || 0), 0)
  const llmMs = allTurns.reduce((s, t) => s + (t.llmMs || 0), 0)
  const toolUnionMs = allTurns.reduce((s, t) => s + (t.toolUnionMs || 0), 0)

  if (totalMs >= 30 * 60 * 1000 && llmMs / totalMs > 0.9) {
    notes.push(`模型推理占 ${pct(llmMs, totalMs)}：主要耗时在 LLM 生成/思考，而非工具或插件。若想提速，优先考虑精简上下文或降低思考深度。`)
  }
  const slowTools = aggTools.filter((t) => t.totalMs >= 5 * 60 * 1000)
  if (slowTools.length) {
    notes.push(`以下工具累计耗时 ≥5 分钟，值得关注：${slowTools.map((t) => `${t.name}（${t.source ?? '来源未识别'} · ${fmtMs(t.totalMs)} × ${t.callCount} 次）`).join('、')}。`)
  }
  // hook 归因：只看「非基础设施」来源的含下游累计，且明确口径
  const infra = new Set(['DSH', 'scope', 'SessionController', '来源未识别'])
  const heavyHooks = aggSources.filter((s) => !infra.has(s.source) && s.inclusiveMs >= 3 * 60 * 1000)
  if (heavyHooks.length) {
    notes.push(`以下插件监听器「含下游累计」较高（≥3 分钟，注意该值包含其下游调用、不可相加、不等于该插件单独耗时）：${heavyHooks.map((s) => `${s.source}（${fmtMs(s.inclusiveMs)}）`).join('、')}。建议结合对应工具耗时进一步排查。`)
  }
  const medFirst = median(firstTokens)
  if (medFirst != null && medFirst >= 30 * 1000) {
    notes.push(`首字延迟中位数 ${fmtMs(medFirst)}（≥30s）：模型从提交到首个输出的等待偏长。`)
  }
  if (!notes.length) notes.push('未发现明显异常环节。各环节耗时均在常规范围内。')
  return notes
}

// ---- 主流程 ----
function main() {
  const now = Date.now()
  const files = collectSessionFiles(now)
  const sessions = []
  let decodeTotalErrors = 0
  let timingSessions = 0

  for (const entry of files) {
    let folded
    try { folded = foldSession(entry.file) } catch { continue }
    const turns = folded.view.turns.filter((t) => t.totalMs != null)
    // 给每个 turn 打上模型标签（归因到出现次数最多的模型）
    const modelTurns = turns.map((t) => {
      const model = folded.turnModel.get(t.id)
      return { ...t, models: model ? [model] : [] }
    })
    sessions.push({
      ...entry,
      turns: modelTurns,
      timingCount: folded.timingCount,
      eventCount: folded.eventCount,
      decodeErrors: folded.decodeErrors,
      totalMs: modelTurns.reduce((s, t) => s + (t.totalMs || 0), 0),
      llmMs: modelTurns.reduce((s, t) => s + (t.llmMs || 0), 0),
      toolMs: modelTurns.reduce((s, t) => s + (t.toolUnionMs || 0), 0),
      otherMs: modelTurns.reduce((s, t) => s + (t.otherMs || 0), 0),
      firstTokens: modelTurns.map((t) => t.firstTokenMs).filter((v) => v != null),
    })
    decodeTotalErrors += folded.decodeErrors
    if (folded.timingCount > 0) timingSessions += 1
  }

  const allTurns = sessions.flatMap((s) => s.turns)
  const totalMs = allTurns.reduce((s, t) => s + (t.totalMs || 0), 0)
  const llmMs = allTurns.reduce((s, t) => s + (t.llmMs || 0), 0)
  const toolMs = allTurns.reduce((s, t) => s + (t.toolUnionMs || 0), 0)
  const otherMs = allTurns.reduce((s, t) => s + (t.otherMs || 0), 0)
  const firstTokens = allTurns.map((t) => t.firstTokenMs).filter((v) => v != null)

  // 工具聚合（toolSummary 已按 name+source 分组）
  const toolMap = new Map()
  for (const turn of allTurns) {
    for (const t of (turn.toolSummary || [])) {
      const key = `${t.name}\0${t.source ?? ''}`
      const cur = toolMap.get(key) || { name: t.name, source: t.source, callCount: 0, totalMs: 0 }
      cur.callCount += t.callCount
      cur.totalMs += t.totalMs
      toolMap.set(key, cur)
    }
  }
  const aggTools = [...toolMap.values()].sort((a, b) => b.totalMs - a.totalMs).slice(0, TOP_TOOLS)

  // 来源聚合：tool 真实墙钟(ms) 与 hook 含下游累计(inclusiveMs) 分开
  const sourceMap = new Map()
  for (const turn of allTurns) {
    for (const s of (turn.sources || [])) {
      const name = s.source ?? '来源未识别'
      const cur = sourceMap.get(name) || { source: name, ms: 0, count: 0, inclusiveMs: 0 }
      cur.ms += s.ms || 0
      cur.count += s.count || 0
      cur.inclusiveMs += s.inclusiveMs || 0
      sourceMap.set(name, cur)
    }
  }
  const aggSources = [...sourceMap.values()].sort((a, b) => (b.ms + b.inclusiveMs) - (a.ms + a.inclusiveMs))

  // 模型聚合：按 turn 归因的模型分组对比
  const modelMap = new Map()
  for (const turn of allTurns) {
    const models = (turn.models && turn.models.length) ? turn.models : ['未识别']
    for (const m of models) {
      const cur = modelMap.get(m) || { model: m, turnCount: 0, totalMs: 0, llmMs: 0, toolMs: 0, otherMs: 0, firstTokens: [], toolCount: 0 }
      cur.turnCount += 1
      cur.totalMs += turn.totalMs || 0
      cur.llmMs += turn.llmMs || 0
      cur.toolMs += turn.toolUnionMs || 0
      cur.otherMs += turn.otherMs || 0
      cur.toolCount += turn.toolCount || 0
      if (turn.firstTokenMs != null) cur.firstTokens.push(turn.firstTokenMs)
      modelMap.set(m, cur)
    }
  }
  const aggModels = [...modelMap.values()].sort((a, b) => b.turnCount - a.turnCount || b.totalMs - a.totalMs)

  const notes = assess(allTurns, aggTools, aggSources, firstTokens)

  const lines = []
  lines.push(`# DSH 耗时复盘 · ${isoDate(now)}`)
  lines.push('')
  lines.push(`> 统计区间：最近 24 小时（${isoDate(now - WINDOW_MS)} ~ ${isoDate(now)}）。数据来自各会话的本地时序记录，仅统计安装「DSH 耗时监控」插件后采集到的数据；无阶段数据的历史会话不计入。`)
  lines.push('')
  lines.push('## 总览')
  lines.push('')
  lines.push(`- 扫描会话：${files.length} 个（其中 ${timingSessions} 个含阶段耗时数据）`)
  lines.push(`- 完成任务 turn：${allTurns.length} 个`)
  lines.push(`- 累计 turn 墙钟：${fmtMs(totalMs)}`)
  lines.push('')
  lines.push('## 时间构成（按所有 turn 占比，跨会话求和仅作宏观比例参考）')
  lines.push('')
  lines.push('| 环节 | 累计 | 占比 |')
  lines.push('| --- | --- | --- |')
  lines.push(`| 模型（LLM 生成/思考） | ${fmtMs(llmMs)} | ${pct(llmMs, totalMs)} |`)
  lines.push(`| 工具（去重墙钟区间） | ${fmtMs(toolMs)} | ${pct(toolMs, totalMs)} |`)
  lines.push(`| 其他/未归因 | ${fmtMs(otherMs)} | ${pct(otherMs, totalMs)} |`)
  const medFirst = median(firstTokens)
  lines.push('')
  lines.push(`- 首字延迟中位数：${fmtMs(medFirst)}`)
  lines.push('')
  lines.push('## 最慢工具（累计）')
  lines.push('')
  if (aggTools.length) {
    lines.push('| 工具 | 来源 | 次数 | 累计 |')
    lines.push('| --- | --- | --- | --- |')
    for (const t of aggTools) lines.push(`| ${t.name} | ${t.source ?? '来源未识别'} | ${t.callCount} | ${fmtMs(t.totalMs)} |`)
  } else {
    lines.push('无工具耗时记录。')
  }
  lines.push('')
  lines.push('## 来源归因')
  lines.push('')
  lines.push('> 「含下游累计」是监听器墙钟区间，瀑布式层层包含、**不可相加**，也不等于该插件单独耗时，可能含网络/外部服务/调度等待。')
  lines.push('')
  if (aggSources.length) {
    lines.push('| 来源 | 工具真实耗时 | 工具次数 | 监听器含下游累计 |')
    lines.push('| --- | --- | --- | --- |')
    for (const s of aggSources) {
      lines.push(`| ${s.source} | ${fmtMs(s.ms)} | ${s.count} | ${fmtMs(s.inclusiveMs)} |`)
    }
  } else {
    lines.push('无来源归因记录。')
  }
  lines.push('')
  lines.push('## 模型对比')
  lines.push('')
  lines.push('> 模型按每个 turn 出现次数最多的请求头归因（一个 turn 内切换过模型时归给主模型）。样本量小时差异不具统计意义。')
  lines.push('')
  if (aggModels.length) {
    lines.push('| 模型 | turn 数 | 累计 | 模型耗时 | 工具耗时 | 其他 | 首字中位 |')
    lines.push('| --- | --- | --- | --- | --- | --- | --- |')
    for (const m of aggModels) {
      const fm = median(m.firstTokens)
      lines.push(`| ${m.model} | ${m.turnCount} | ${fmtMs(m.totalMs)} | ${fmtMs(m.llmMs)} | ${fmtMs(m.toolMs)} | ${fmtMs(m.otherMs)} | ${fmtMs(fm)} |`)
    }
  } else {
    lines.push('无模型归因记录。')
  }
  lines.push('')
  lines.push('## 各会话（按耗时降序，Top ' + TOP_SESSIONS + '）')
  lines.push('')
  const ranked = sessions.filter((s) => s.turns.length).sort((a, b) => b.totalMs - a.totalMs)
  if (ranked.length) {
    lines.push('| 工作区 | 会话 | turn 数 | 总耗时 | 模型 | 工具 | 其他 |')
    lines.push('| --- | --- | --- | --- | --- | --- | --- |')
    for (const s of ranked.slice(0, TOP_SESSIONS)) {
      lines.push(`| ${s.workspace.replace(/^--|--$/g, '')} | ${shortId(s.sessionId)} | ${s.turns.length} | ${fmtMs(s.totalMs)} | ${fmtMs(s.llmMs)} | ${fmtMs(s.toolMs)} | ${fmtMs(s.otherMs)} |`)
    }
    if (ranked.length > TOP_SESSIONS) {
      const rest = ranked.slice(TOP_SESSIONS)
      lines.push(`| …其余 ${rest.length} 个会话合计 | | ${rest.reduce((s, x) => s + x.turns.length, 0)} | ${fmtMs(rest.reduce((s, x) => s + x.totalMs, 0))} | ${fmtMs(rest.reduce((s, x) => s + x.llmMs, 0))} | ${fmtMs(rest.reduce((s, x) => s + x.toolMs, 0))} | ${fmtMs(rest.reduce((s, x) => s + x.otherMs, 0))} |`)
    }
  } else {
    lines.push('近 24 小时内无已完成的 turn 数据。')
  }
  lines.push('')
  lines.push('## 值得关注')
  lines.push('')
  for (const n of notes) lines.push(`- ${n}`)
  lines.push('')
  if (decodeTotalErrors) lines.push(`> 注：${decodeTotalErrors} 个不完整帧因会话仍在写入被跳过。`)
  lines.push('')

  const report = lines.join('\n')
  fs.mkdirSync(REPORT_DIR, { recursive: true })
  const outFile = path.join(REPORT_DIR, `report-${isoDate(now)}.md`)
  fs.writeFileSync(outFile, report, 'utf8')
  console.log(report)
  console.log(`\n[report] written: ${outFile}`)
  return outFile
}

main()
