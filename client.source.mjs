import { createElement as h, memo, useEffect, useId, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { num, duration, modelHues, selectView } from './view-model.mjs'
import { NS, zh, en } from './locale.js'
import './client.css'
const statusLabel = status => ({ running: '运行中', completed: '已完成', cancelled: '已取消', failed: '失败' })[status] || '尚无任务'
const localizeChildren = (t, children) => children.map(child => typeof child === 'string' && Object.hasOwn(zh, child) ? t(child) : child)
const localizedH = t => (type, props, ...children) => h(type, props, ...localizeChildren(t, children))

// 宿主顶栏高度（--dsh-frame-overlay-top）随主题/窗口变化；读不到时按宿主同样口径退回 12px。
const readTopInset = () => {
  if (typeof getComputedStyle !== 'function' || typeof document === 'undefined') return 12
  const raw = [document.body, document.documentElement]
    .filter(Boolean)
    .map(node => getComputedStyle(node).getPropertyValue('--dsh-frame-overlay-top'))
    .find(value => value && value.trim())
  const px = Number.parseFloat(raw || '')
  return Number.isFinite(px) ? Math.max(12, px) : 12
}

function Section(title, children, note, className) {
  return h('section', className ? { className } : null, h('h3', null, title), children, note ? h('p', { className: 'dsh-perf-note' }, note) : null)
}

export function Details({ view, liveMs, onClose, buttonRef, panelRef, anchorName }) {
  const [, setTick] = useState(0)
  useEffect(() => {
    if (view.turn?.status !== 'running') return
    const timer = setInterval(() => setTick(value => value + 1), 500)
    return () => clearInterval(timer)
  }, [view.turn?.status])
  useEffect(() => {
    panelRef.current?.focus()
    const dismiss = () => { onClose(); buttonRef.current?.focus() }
    const keydown = event => { if (event.key === 'Escape') dismiss() }
    const click = event => {
      if (event.target instanceof Node && !panelRef.current?.contains(event.target) && !buttonRef.current?.contains(event.target)) onClose()
    }
    document.addEventListener('keydown', keydown)
    document.addEventListener('click', click, true)
    return () => { document.removeEventListener('keydown', keydown); document.removeEventListener('click', click, true) }
  }, [onClose, buttonRef, panelRef])
  // 面板高度按「触发器上缘 - 8px - 顶部 chrome」实测收紧，绝不顶到窗口外框。
  // 用内联 maxHeight/height（而非只靠样式表），避免任何样式层覆盖导致面板撑满整窗；
  // 内容高于可用空间时固定高度并内部滚动，内容更矮时保持内容高度、底部仍贴触发器。
  const [box, setBox] = useState(null)
  useEffect(() => {
    const panel = panelRef.current
    const trigger = buttonRef.current
    if (!panel || !trigger || typeof trigger.getBoundingClientRect !== 'function') return
    const measure = () => {
      const inset = readTopInset()
      const viewport = typeof window === 'undefined' ? Number.POSITIVE_INFINITY : window.innerHeight
      const avail = Math.max(120, Math.floor(Math.min(trigger.getBoundingClientRect().top - 8 - inset, viewport - inset - 12)))
      const natural = panel.scrollHeight
      const next = { maxHeight: `${avail}px`, height: natural > avail ? `${avail}px` : '' }
      setBox(previous => (previous && previous.maxHeight === next.maxHeight && previous.height === next.height ? previous : next))
    }
    measure()
    if (typeof window === 'undefined' || typeof window.addEventListener !== 'function') return
    window.addEventListener('resize', measure)
    return () => window.removeEventListener('resize', measure)
  }, [buttonRef, panelRef, view, liveMs])
  const panelStyle = { positionAnchor: anchorName, overflowX: 'hidden', overflowY: 'auto', ...(box || {}) }
  const turn = view.turn
  const close = h('button', { type: 'button', onClick: onClose, 'aria-label': '关闭耗时详情' }, '×')
  const header = h('header', null, h('div', null, h('h2', null, '本轮耗时'), turn ? h('span', { className: 'dsh-perf-status', 'data-status': turn.status }, h('i', { className: 'dsh-perf-dot', 'data-tone': turn.status }), statusLabel(turn.status)) : null), close)
  if (!turn) return createPortal(h('section', { className: 'dsh-perf-panel', ref: panelRef, tabIndex: -1, role: 'dialog', 'aria-label': '本轮耗时', style: panelStyle }, header, h('p', { className: 'dsh-perf-empty' }, '完成一次任务后，这里会显示各阶段耗时。')), document.body)
  const running = turn.status === 'running'
  const total = running ? Math.max(num(turn.elapsedMs), liveMs - turn.startedAt) : num(turn.elapsedMs)
  const toolMs = num(turn.toolWallMs)
  const other = running ? Math.max(0, total - num(turn.llmMs) - num(turn.toolCoverageMs)) : num(turn.otherMs)
  const llmMs = num(turn.llmMs)
  const toolUnionMs = num(turn.toolCoverageMs)
  const segTotal = llmMs + toolUnionMs + other
  const breakdownBar = segTotal > 0 ? h('div', { className: 'dsh-perf-bar', role: 'img', 'aria-label': `时间构成：模型 ${duration(llmMs)}，工具（去重）${duration(toolUnionMs)}，其他 ${duration(other)}` },
    h('span', { className: 'dsh-perf-bar-seg', 'data-tone': 'llm', style: { flexGrow: llmMs } }),
    h('span', { className: 'dsh-perf-bar-seg', 'data-tone': 'tool', style: { flexGrow: toolUnionMs } }),
    h('span', { className: 'dsh-perf-bar-seg', 'data-tone': 'other', style: { flexGrow: other } })) : null
  const breakdownLegend = h('div', { className: 'dsh-perf-breakdown' },
    h('span', null, h('i', { className: 'dsh-perf-dot', 'data-tone': 'llm' }), '模型 ', h('b', null, duration(llmMs))),
    h('span', null, h('i', { className: 'dsh-perf-dot', 'data-tone': 'tool' }), '工具（去重）', h('b', null, duration(toolUnionMs))),
    h('span', null, h('i', { className: 'dsh-perf-dot', 'data-tone': 'other' }), '其他/未归因 ', h('b', null, duration(other))))
  const active = (turn.activeTools || (turn.activeTool ? [turn.activeTool] : [])).map(tool => ({ name: tool.name, source: tool.source, startedAt: tool.startedAt, count: 0, active: true }))
  const tools = [...active, ...(turn.tools || [])].slice(0, 5)
  const toolMsOf = item => (item.active ? Math.max(0, liveMs - item.startedAt) : num(item.ms))
  const maxToolMs = tools.reduce((max, item) => Math.max(max, toolMsOf(item)), 0)
  const summary = h('div', { className: 'dsh-perf-summary' },
    h('div', null, h('strong', null, duration(total)), h('span', null, '总计 · 从 turn 开始')),
    h('div', null, h('strong', null, turn.ttftMs == null ? '—' : duration(turn.ttftMs)), h('span', null, running && turn.ttftMs == null ? '等待首字' : '首字延迟')),
    h('div', null, h('strong', null, duration(toolMs)), h('span', null, '工具累计')))
  const toolRows = tools.length ? h('ol', { className: 'dsh-perf-tools' }, tools.map((item, index) => {
    const ms = toolMsOf(item)
    const share = maxToolMs > 0 ? Math.round(ms / maxToolMs * 100) : 0
    return h('li', { key: `${item.name}-${index}`, 'data-active': item.active ? 'true' : 'false', style: { '--dsh-perf-share': `${share}%` } },
      h('span', { className: 'dsh-perf-rank' }, index + 1),
      h('span', { className: 'dsh-perf-tool' }, h('strong', null, item.name), h('small', null, `来源：${item.source || '来源未识别'}`)),
      h('span', { className: 'dsh-perf-metric' }, h('strong', null, duration(ms)), h('small', null, item.active ? '进行中 · 已用时' : `${item.count} 次 · 工具累计`)))
  })) : h('p', { className: 'dsh-perf-empty' }, '暂无可归因工具数据')
  const sources = turn.sources?.length ? h('ul', { className: 'dsh-perf-sources' }, turn.sources.slice(0, 5).map((item, index) => h('li', { key: `${item.source}-${index}` },
    h('span', { title: item.source || '来源未识别' }, item.source || '来源未识别'),
    h('span', null, h('i', { className: 'dsh-perf-dot', 'data-tone': 'hook' }), `${duration(item.inclusiveMs)} 含下游累计 · ${item.count} 次`)))) : h('p', { className: 'dsh-perf-empty' }, '暂无可归因来源数据')
  const modelData = (view.modelSummary || []).slice(0, 6)
  const hues = modelHues(modelData)
  const modelRows = modelData.length ? h('ul', { className: 'dsh-perf-models' }, modelData.map((item, index) => h('li', { key: `${item.model}-${index}` },
    h('span', { className: 'dsh-perf-model-name' }, h('i', { className: 'dsh-perf-dot', style: { background: `var(--dsh-perf-hue-${hues[index]})` } }), h('span', { className: 'dsh-perf-model-label', title: item.model || '来源未识别' }, item.model || '来源未识别')),
    h('span', { className: 'dsh-perf-model-metric' }, h('strong', null, duration(item.totalMs)), h('small', null, `${item.turnCount} 轮`)),
    h('span', { className: 'dsh-perf-model-metric' }, h('strong', null, duration(item.llmMs)), h('small', { 'data-tone': 'llm' }, '模型')),
    h('span', { className: 'dsh-perf-model-metric' }, h('strong', null, duration(item.toolMs)), h('small', { 'data-tone': 'tool' }, '工具')),
    h('span', { className: 'dsh-perf-model-metric' }, h('strong', null, item.firstTokenMedianMs == null ? '—' : duration(item.firstTokenMedianMs)), h('small', null, '首字中位'))))) : h('p', { className: 'dsh-perf-empty' }, '暂无模型对比数据（完成带模型信息的任务后显示）')
  const recent = view.recentTurns?.length ? h('div', { className: 'dsh-perf-recent' }, view.recentTurns.map((item, index) => h('span', { key: item.turn, 'data-current': index === 0 ? 'true' : 'false' }, `#${item.turn} ${duration(item.elapsedMs)}`))) : h('p', { className: 'dsh-perf-empty' }, '尚无历史任务')
  return createPortal(h('section', { className: 'dsh-perf-panel', ref: panelRef, tabIndex: -1, role: 'dialog', 'aria-label': '本轮耗时', style: panelStyle },
    header, summary,
    Section('时间构成', h('div', null, breakdownBar, breakdownLegend), '三项按去重后的工具区间相加等于总计；上方「工具累计」含并行重叠，可能大于此值。'),
    Section('模型对比', modelRows, '按使用轮数从高到低。跨会话累计（当前投影窗口内）。同一轮若切换模型，按出现次数最多的模型归因；耗时不等同模型本身速度，含网络与调度。', 'dsh-perf-wide'),
    Section('最慢步骤', toolRows),
    Section('来源归因', sources, '耗时关联不代表插件本身导致，可能包含网络、模型、外部服务及调度。监听器为含下游累计，不可相加。'),
    Section('近期任务', recent),
    h('footer', null, `${view.coverage?.incomplete ? '数据已裁剪，仅显示已采集事件 · ' : ''}不含消息、参数或模型输出`)), document.body)
}

export const TimingPill = memo(function TimingPill(props) {
  if (typeof props.useProjection !== 'function') return null
  const t = props.t || (text => text)
  const h = localizedH(t)
  const view = props.useProjection('performanceMonitor', state => selectView(state, Date.now())) || { turn: null, recentTurns: [] }
  const [open, setOpen] = useState(false)
  const [liveMs, setLiveMs] = useState(() => Date.now())
  const buttonRef = useRef(null)
  const panelRef = useRef(null)
  const anchorName = `--dsh-perf-${useId().replaceAll(':', '')}`
  const turn = view.turn
  const running = turn?.status === 'running'
  useEffect(() => {
    if (!running) return
    const timer = setInterval(() => setLiveMs(Date.now()), 500)
    return () => clearInterval(timer)
  }, [running, turn?.id])
  useEffect(() => { setLiveMs(Date.now()) }, [turn?.id, turn?.status])
  const total = running ? Math.max(num(turn.elapsedMs), liveMs - turn.startedAt) : num(turn?.elapsedMs)
  const text = turn ? `本轮 ${duration(total)} · 首字 ${turn.ttftMs == null ? (running ? '等待中' : '—') : duration(turn.ttftMs)} · 工具 ${duration(turn.toolWallMs)}` : '完成一次任务后查看耗时'
  return h('span', { className: 'dsh-perf-anchor', style: { anchorName } },
    h('button', { ref: buttonRef, type: 'button', className: `dsh-perf-trigger ${running ? 'running' : ''}`, 'aria-expanded': open, 'aria-haspopup': 'dialog', 'aria-label': text, onClick: () => setOpen(value => !value), title: '查看本地 DSH 耗时拆分，不上传遥测' },
      h('i', { className: 'dsh-perf-dot', 'data-tone': turn?.status || 'none' }),
      h('svg', { width: 14, height: 14, viewBox: '0 0 24 24', fill: 'none', 'aria-hidden': true }, h('circle', { cx: 12, cy: 13, r: 8, stroke: 'currentColor', strokeWidth: 1.6 }), h('path', { d: 'M12 9v4l3 2M9 2h6', stroke: 'currentColor', strokeWidth: 1.6, strokeLinecap: 'round' })),
      h('span', null, '耗时'), h('span', { className: 'dsh-perf-trigger-text' }, text)),
    open ? h(Details, { view, liveMs, onClose: () => setOpen(false), buttonRef, panelRef, anchorName }) : null)
})

export const inject = ['slots', 'locale']

export function apply(ctx) {
  // locale 可能缺席（宿主差异 / 测试替身）：取值与注册全部容错，失败退回浏览器语言。
  let localeService = null
  try { localeService = ctx.locale } catch (err) { localeService = null }
  if (!localeService && typeof ctx.get === 'function') {
    try { localeService = ctx.get('locale') } catch (err) { localeService = null }
  }
  if (localeService && typeof localeService.register === 'function') {
    try { localeService.register(NS, { zh, en }) } catch (err) { /* 注册失败：退回内置文案 */ }
  }
  const t = (localeService && typeof localeService.bind === 'function') ? localeService.bind(NS) : (text => text)

  const Component = memo(function LocalizedTimingPill(props) {
    return h(TimingPill, { ...props, t })
  })

  let slotDispose = null

  const styleCleanup = ctx.effect(() => {
    const style = document.createElement('style')
    style.dataset.owner = '@local/dsh-performance-monitor'
    style.textContent = styleText
    document.head.appendChild(style)
    return () => style.remove()
  }, 'dsh-performance-monitor: styles')

  // slots 服务可能晚于 apply 就绪：优先 ctx.slots（inject 注入属性），回退 ctx.get('slots')；
  // 渐进退避等待（300ms 起步增至 1s，约 45s）。同步取不到就抛错是此前「耗时」入口不显示的最可能根因。
  registerWhenReady()

  async function registerWhenReady() {
    let slots = ctx.slots
    if (slots === undefined && typeof ctx.get === 'function') {
      try { slots = ctx.get('slots') } catch (err) { slots = undefined }
    }
    for (let i = 0; slots === undefined && i < 80; i++) {
      const delay = Math.min(300 + i * 20, 1000)
      await new Promise(resolve => setTimeout(resolve, delay))
      slots = ctx.slots
      if (slots === undefined && typeof ctx.get === 'function') {
        try { slots = ctx.get('slots') } catch (err) { slots = undefined }
      }
    }
    if (slots === undefined) {
      console.warn('[dsh-performance-monitor] slots 服务 45s 内未就绪，耗时入口未注册')
      return
    }
    slotDispose = slots.inject('conversation.composer.dock', () => slots.register(
      { name: 'conversation.composer.dock', id: 'dsh-performance-monitor', order: 50, locale: NS },
      Component
    ))
  }

  return () => {
    if (typeof slotDispose === 'function') slotDispose()
    if (typeof styleCleanup === 'function') styleCleanup()
  }
}
