// Flexoki 对比度实算：面板用色必须过 WCAG，不能凭变量名宣称合格。
// 用法：node verify-contrast.mjs
//       ELECTRON_RUN_AS_NODE=1 "$DSH_NODE_EXECUTABLE" verify-contrast.mjs   （额外解析宿主 composer 背景）
import fs from 'node:fs'
import path from 'node:path'

const srgb = hex => { const v = hex.replace('#', ''); return [0, 2, 4].map(i => parseInt(v.slice(i, i + 2), 16) / 255) }
const chan = c => (c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4)
const lum = hex => { const [r, g, b] = srgb(hex).map(chan); return 0.2126 * r + 0.7152 * g + 0.0722 * b }
export const contrast = (a, b) => { const x = lum(a); const y = lum(b); return (Math.max(x, y) + 0.05) / (Math.min(x, y) + 0.05) }

const F = {
  paper: '#FFFCF0', black: '#100F0F',
  n50: '#F2F0E5', n100: '#E6E4D9', n200: '#CECDC3', n300: '#B7B5AC',
  n400: '#9F9D96', n500: '#878580', n600: '#6F6E69', n700: '#575653', n800: '#403E3C', n900: '#282726', n950: '#1C1B1A',
  red600: '#AF3029', red500: '#C03E35', red400: '#D14D41', red300: '#E8705F', red50: '#FFE1D5', red950: '#261312',
  orange700: '#9D4310', orange500: '#CB6120', orange400: '#DA702C',
  yellow600: '#AD8301', yellow400: '#D0A215',
  green600: '#66800B', green500: '#768D21', green400: '#879A39', green50: '#EDEECF', green950: '#1A1E0C',
  cyan600: '#24837B', cyan500: '#2F968D', cyan400: '#3AA99F', cyan50: '#DDF1E4', cyan950: '#101F1D',
  blue600: '#205EA6', blue500: '#3171B2', blue400: '#4385BE',
  purple600: '#5E409D', purple500: '#735EB5', purple400: '#8B7EC8',
  magenta500: '#B74583', magenta400: '#CE5D97',
}

// 与 client.css 的 --dsh-perf-* 一一对应
export const LIGHT = {
  bg: F.paper, bgSubtle: F.n50, bgMuted: F.n100, border: F.n200, borderStrong: F.n300,
  text: F.black, text2: F.n700, text3: F.n600, link: F.blue600,
  success: F.green600, successSoft: F.green50, danger: F.red600, dangerSoft: F.red50,
  info: F.cyan600, infoSoft: F.cyan50, neutral: F.n600, neutralSoft: F.n100,
  llm: F.blue500, tool: F.orange500, other: F.n500, hook: F.purple500,
  llmText: F.blue600, toolText: F.orange700, hookText: F.purple600,
  hues: [F.blue500, F.orange500, F.green500, F.purple500, F.red500, F.cyan500, F.yellow600, F.magenta500],
}
export const DARK = {
  bg: F.black, bgSubtle: F.n950, bgMuted: F.n900, border: F.n800, borderStrong: F.n700,
  text: F.n50, text2: F.n400, text3: F.n500, link: F.blue400,
  success: F.green400, successSoft: F.green950, danger: F.red300, dangerSoft: F.red950,
  info: F.cyan400, infoSoft: F.cyan950, neutral: F.n400, neutralSoft: F.n900,
  llm: F.blue400, tool: F.orange400, other: F.n500, hook: F.purple400,
  llmText: F.blue400, toolText: F.orange400, hookText: F.purple400,
  hues: [F.blue400, F.orange400, F.green400, F.purple400, F.red400, F.cyan400, F.yellow400, F.magenta400],
}

const TEXT = 4.5
const NONTEXT = 3

function pairs(mode, p) {
  const out = []
  const text = (label, fg, bg = p.bg) => out.push({ mode, label, fg, bg, min: TEXT })
  const mark = (label, fg, bg = p.bg) => out.push({ mode, label, fg, bg, min: NONTEXT })
  const info = (label, fg, bg = p.bg) => out.push({ mode, label, fg, bg, min: 0 })
  text('正文', p.text)
  text('次要文字', p.text2)
  text('三级文字', p.text3)
  // 禁止组合：text-3 不得放在 subtle / muted 底上（实算 <4.5）。只告警、不计入失败，避免有人误以为可用。
  out.push({ mode, label: '三级文字 on subtle（禁止组合）', fg: p.text3, bg: p.bgSubtle, min: 0, warn: TEXT })
  out.push({ mode, label: '三级文字 on muted（禁止组合）', fg: p.text3, bg: p.bgMuted, min: 0, warn: TEXT })
  text('次要文字 on subtle', p.text2, p.bgSubtle)
  text('徽章文字 on successSoft', p.text, p.successSoft)
  text('徽章文字 on dangerSoft', p.text, p.dangerSoft)
  text('徽章文字 on infoSoft', p.text, p.infoSoft)
  text('徽章文字 on neutralSoft', p.text, p.neutralSoft)
  text('图例 模型', p.llmText)
  text('图例 工具', p.toolText)
  text('图例 来源(hook)', p.hookText)
  mark('状态点 success on soft', p.success, p.successSoft)
  mark('状态点 danger on soft', p.danger, p.dangerSoft)
  mark('状态点 info on soft', p.info, p.infoSoft)
  mark('状态点 neutral on soft', p.neutral, p.neutralSoft)
  mark('条形 模型', p.llm)
  mark('条形 工具', p.tool)
  mark('条形 其他', p.other)
  mark('圆点 来源(hook)', p.hook)
  mark('进行中工具条 info', p.info)
  mark('焦点环 link', p.link)
  p.hues.forEach((hue, index) => mark(`模型色相 ${index + 1}`, hue))
  info('面板外框 borderStrong（另有阴影）', p.borderStrong)
  info('分隔线 border（装饰性）', p.border)
  return out
}

function hostSurfaces() {
  const root = process.env.DSH_INSTALL_DIR
  if (!root) return { note: 'DSH_INSTALL_DIR 未设置：跳过宿主 composer 背景解析', light: null, dark: null }
  const base = path.resolve(root, '../..', '@deepseek-ai/dsh-client-ui-theme')
  const decls = new Map()
  const walk = dir => {
    let entries = []
    try { entries = fs.readdirSync(dir, { withFileTypes: true }) } catch { return }
    for (const entry of entries) {
      const full = path.join(dir, entry.name)
      if (entry.isDirectory()) { walk(full); continue }
      if (!entry.name.endsWith('.css')) continue
      let text = ''
      try { text = fs.readFileSync(full, 'utf8') } catch { continue }
      for (const m of text.matchAll(/(--[\w-]+)\s*:\s*([^;{}]+);/g)) if (!decls.has(m[1])) decls.set(m[1], m[2].trim())
    }
  }
  walk(base)
  const resolve = (name, depth = 0) => {
    const raw = decls.get(name)
    if (!raw || depth > 6) return null
    const varMatch = raw.match(/^var\((--[\w-]+)(?:\s*,\s*(.+))?\)$/)
    if (!varMatch) return raw
    return resolve(varMatch[1], depth + 1) ?? varMatch[2] ?? null
  }
  const toHex = value => {
    if (!value) return null
    const hex = value.match(/^#([0-9a-f]{3}|[0-9a-f]{6})$/i)
    if (hex) {
      const v = hex[1]
      return v.length === 3 ? `#${v.split('').map(c => c + c).join('')}`.toUpperCase() : `#${v}`.toUpperCase()
    }
    const rgb = value.match(/rgba?\(([^)]+)\)/i)
    if (!rgb) return null
    const [r, g, b, a] = rgb[1].split(',').map(part => Number.parseFloat(part))
    if (![r, g, b].every(Number.isFinite)) return null
    if (Number.isFinite(a) && a < 1) return null
    return `#${[r, g, b].map(c => Math.round(c).toString(16).padStart(2, '0')).join('')}`.toUpperCase()
  }
  return {
    note: '宿主 composer 表面色已解析',
    light: toHex(resolve('--dsw-static-neutral-bluish-60')),
    dark: toHex(resolve('--dsw-static-neutral-bluish-800')),
  }
}

const rows = [...pairs('light', LIGHT), ...pairs('dark', DARK)]
const host = hostSurfaces()
const triggerDots = (mode, p, surface) => {
  if (!surface) return
  rows.push({ mode, label: '触发器状态点 running on composer', fg: p.info, bg: surface, min: NONTEXT })
  rows.push({ mode, label: '触发器状态点 completed on composer', fg: p.success, bg: surface, min: NONTEXT })
  rows.push({ mode, label: '触发器状态点 failed on composer', fg: p.danger, bg: surface, min: NONTEXT })
}
triggerDots('hostL', LIGHT, host.light)
triggerDots('hostD', DARK, host.dark)

let failed = 0
let warned = 0
const scored = rows.filter(row => !row.warn).length
for (const row of rows) {
  const ratio = contrast(row.fg, row.bg)
  let tag = 'INFO'
  let need = '仅记录'
  if (row.warn) {
    // 禁止组合：达标不奖励，不达标只告警，never 计入失败
    if (ratio < row.warn) { tag = 'WARN'; warned += 1 } else tag = 'OK  '
    need = `期望 ≥${row.warn}，不达标仅告警`
  } else if (row.min) {
    const ok = ratio >= row.min
    if (!ok) failed += 1
    tag = ok ? 'PASS' : 'FAIL'
    need = `需 ≥${row.min}`
  }
  console.log(`${tag}  ${row.mode.padEnd(5)} ${row.label.padEnd(32)} ${row.fg} on ${row.bg}  ${ratio.toFixed(2)}:1  (${need})`)
}
console.log(`\n宿主：${host.note} light=${host.light} dark=${host.dark}`)
console.log(`\n${scored - failed}/${scored} 通过；失败 ${failed}；禁止组合告警 ${warned}`)
process.exit(failed ? 1 : 0)
