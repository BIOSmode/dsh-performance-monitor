import assert from 'node:assert/strict'
import { test } from 'node:test'
import { byUsageFrequency, selectView } from '../view-model.mjs'
import { loadInstalledClient } from './load-installed-client.mjs'

test('browser component returns a visible timing trigger from session projection props', () => {
  const module = loadInstalledClient(undefined, id => {
    if (id === 'react') return {
      createElement: (type, props, ...children) => ({ type, props, children }),
      memo: value => value,
      useEffect: () => {}, useId: () => ':test:', useRef: value => ({ current: value }),
      useState: initial => [typeof initial === 'function' ? initial() : initial, () => {}],
    }
    if (id === 'react-dom') return { createPortal: () => null }
    throw new Error(`Unexpected external ${id}`)
  })
  const tree = module.TimingPill({
    t: text => text,
    useProjection: key => {
      assert.equal(key, 'performanceMonitor')
      return null
    },
  })
  const html = JSON.stringify(tree)
  assert.match(html, /dsh-perf-trigger/)
  assert.match(html, /耗时/)
  assert.match(html, /完成一次任务后查看耗时/)
})

test('browser module has a client export, DSH factory registration and slot cleanup', () => {
  let injected
  let registered
  let disposed = false
  let removed = false
  const document = { createElement: () => ({ dataset: {}, remove: () => { removed = true } }), head: { appendChild: () => {} } }
  const module = loadInstalledClient(document, id => {
    if (id === 'react') return { memo: value => value }
    if (id === 'react-dom') return {}
    throw new Error(`Unexpected external ${id}`)
  })
  const ctx = {
    slots: {
      inject: (name, factory) => { injected = name; registered = factory() },
      register: (descriptor, content) => ({ ...descriptor, content }),
    },
    effect: (setup) => { const cleanup = setup(); return () => { cleanup(); disposed = true } },
  }
  const previous = globalThis.document
  globalThis.document = document
  try {
    assert.deepEqual(Array.from(module.inject), ['slots', 'locale'])
    const dispose = module.apply(ctx)
    assert.equal(injected, 'conversation.composer.dock')
    assert.equal(registered.id, 'dsh-performance-monitor')
    assert.equal(registered.name, 'conversation.composer.dock')
    assert.equal(typeof registered.content, 'function')
    dispose()
    assert.equal(disposed, true)
    assert.equal(removed, true)
  } finally {
    if (previous === undefined) delete globalThis.document
    else globalThis.document = previous
  }
})

test('UI view distinguishes parallel tool cumulative time from wall-clock coverage', () => {
  const view = selectView({ turns: [{ id: 1, status: 'completed', startedAt: 1000, endedAt: 10000, totalMs: 9000, firstTokenMs: 300, toolMs: 8000, toolUnionMs: 5000, otherMs: 0, tools: [], toolSummary: [{ name: 'web', callCount: 2, totalMs: 8000, source: null }], sources: [] }] }, 11000)
  assert.equal(view.turn.elapsedMs, 9000)
  assert.equal(view.turn.toolWallMs, 8000)
  assert.equal(view.turn.toolCoverageMs, 5000)
  assert.equal(view.turn.tools[0].ms, 8000)
})

test('running view uses current time and does not pretend an unknown tool owner is a culprit', () => {
  const view = selectView({ turns: [{ id: 2, status: 'running', startedAt: 1000, totalMs: null, firstTokenMs: null, toolMs: 0, toolUnionMs: 0, otherMs: 0, tools: [{ callId: 'a', name: 'slow', source: 'unknown', status: 'running', startedAt: 2000 }], toolSummary: [], sources: [] }] }, 6000)
  assert.equal(view.turn.elapsedMs, 5000)
  assert.equal(view.turn.ttftMs, null)
  assert.equal(view.turn.activeTool.source, 'unknown')
})

test('empty view is distinct from zero-duration measured data', () => {
  assert.deepEqual(selectView({ turns: [] }, 1), { turn: null, recentTurns: [], modelSummary: [] })
  assert.equal(selectView({ turns: [{ id: 1, status: 'completed', startedAt: 1, totalMs: 0, tools: [], toolSummary: [] }] }, 1).turn.elapsedMs, 0)
})

test('model comparison is ranked by usage frequency, not by duration', () => {
  const heavy = { model: 'Heavy-Model', turnCount: 1, totalMs: 90000, llmMs: 0, toolMs: 0, otherMs: 90000, firstTokenMedianMs: null }
  const frequent = { model: 'Frequent-Model', turnCount: 3, totalMs: 3000, llmMs: 0, toolMs: 0, otherMs: 3000, firstTokenMedianMs: null }
  assert.deepEqual(byUsageFrequency([heavy, frequent]).map(row => row.model), ['Frequent-Model', 'Heavy-Model'])
  assert.deepEqual(byUsageFrequency([]), [])
  assert.deepEqual(byUsageFrequency(undefined), [])

  // 同一轮数时，累计耗时高的排前面
  const tie = [{ model: 'A', turnCount: 2, totalMs: 10 }, { model: 'B', turnCount: 2, totalMs: 50 }]
  assert.deepEqual(byUsageFrequency(tie).map(row => row.model), ['B', 'A'])

  const view = selectView({
    turns: [{ id: 1, status: 'completed', startedAt: 1, totalMs: 10, tools: [], toolSummary: [] }],
    modelSummary: [heavy, frequent],
  }, 2)
  assert.deepEqual(view.modelSummary.map(row => row.model), ['Frequent-Model', 'Heavy-Model'])
  assert.equal(view.modelSummary[0].turnCount, 3)
})

test('timing panel renders Flexoki-coded breakdown bar, status, tool share, source and model hues', () => {
  const module = loadInstalledClient(
    { body: {}, addEventListener() {}, removeEventListener() {} },
    id => {
      if (id === 'react') return {
        createElement: (type, props, ...children) => ({ type, props, children }),
        memo: value => value,
        useEffect: () => {}, useId: () => ':test:', useRef: value => ({ current: value }),
        useState: initial => [typeof initial === 'function' ? initial() : initial, () => {}],
      }
      if (id === 'react-dom') return { createPortal: node => node }
      throw new Error(`Unexpected external ${id}`)
    },
  )
  const view = selectView({
    turns: [{
      id: 7, status: 'completed', startedAt: 1000, endedAt: 11000, totalMs: 10000, firstTokenMs: 400,
      llmMs: 4000, toolMs: 8000, toolUnionMs: 5000, otherMs: 1000,
      tools: [], toolSummary: [{ name: 'web_search', source: 'modsearch', callCount: 2, totalMs: 8000 }],
      sources: [{ source: 'dsh-ops', ms: 0, count: 3, inclusiveMs: 1200 }],
    }],
    modelSummary: [
      { model: 'Frequent', turnCount: 3, totalMs: 3000, llmMs: 1000, toolMs: 1500, otherMs: 500, firstTokenMedianMs: 200 },
      { model: 'Heavy', turnCount: 1, totalMs: 9000, llmMs: 9000, toolMs: 0, otherMs: 0, firstTokenMedianMs: null },
    ],
  }, 12000)
  const tree = module.Details({ view, liveMs: 12000, onClose: () => {}, buttonRef: { current: null }, panelRef: { current: null }, anchorName: '--dsh-perf-test' })
  const html = JSON.stringify(tree)

  // 时间构成：三段堆叠条，宽度按去重口径相加等于总计
  assert.match(html, /"className":"dsh-perf-bar"/)
  assert.equal((html.match(/dsh-perf-bar-seg/g) || []).length, 3)
  assert.deepEqual([...html.matchAll(/"flexGrow":(\d+)/g)].map(match => Number(match[1])), [4000, 5000, 1000])
  assert.match(html, /工具（去重）/)

  // 状态徽章：语义只落在圆点，文字保持正文色
  assert.match(html, /"data-status":"completed"/)
  assert.match(html, /"data-tone":"completed"/)

  // 最慢步骤：按占比的细条 + 来源标签
  assert.match(html, /--dsh-perf-share":"100%"/)
  assert.match(html, /来源：modsearch/)

  // 来源归因：监听器圆点 + 含下游累计口径
  assert.match(html, /"data-tone":"hook"/)
  assert.match(html, /含下游累计 · 3 次/)

  // 模型对比：按使用频率排序 + 稳定且互不撞色的色相
  assert.match(html, /Frequent/)
  const hues = [...html.matchAll(/var\(--dsh-perf-hue-(\d)\)/g)].map(match => match[1])
  assert.equal(hues.length, 2)
  assert.equal(new Set(hues).size, 2)

  // 隐私声明
  assert.match(html, /不含消息、参数或模型输出/)
})
