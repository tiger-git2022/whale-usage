const $ = id => document.getElementById(id)

const GROUP_COLORS = {
  gemini: 'var(--gemini)',
  gemini_pro: 'var(--gemini)',
  gemini_argon: 'var(--flash)',
  gemini_flash: 'var(--flash)',
  claude: 'var(--claude)',
  other: 'var(--other)',
}

const DEVICE_PALETTE = ['#2f80ed', '#0ea5a4', '#8b5cf6', '#f59e0b', '#ec4899', '#10b981', '#6366f1']

const state = {
  rangePreset: 'today', // 'today' | '24h' | '7d' | '30d' | 'cycle' | 'custom'
  cycleId: 'curr_7d',
  customStart: '',
  customEnd: '',
  windowKind: 'five_hour', // 'five_hour' | 'seven_day'
  groupId: 'all',
  deviceId: 'all',
  stackBy: 'group', // 'group' | 'device'
  search: '',
  sortBy: 'quota', // 'quota' | 'tokens' | 'recent'
  report: null,
  config: null,
}

function el(tag, className, text) {
  const node = document.createElement(tag)
  if (className) node.className = className
  if (text !== undefined) node.textContent = text
  return node
}

function formatPct(n) {
  const v = Math.round((Number(n) || 0) * 10) / 10
  return Number.isInteger(v) ? `${v}%` : `${v.toFixed(1)}%`
}

function formatDeltaPct(n) {
  const v = Math.round((Number(n) || 0) * 10) / 10
  if (v <= 0) return '0%'
  return `+${Number.isInteger(v) ? v : v.toFixed(1)}%`
}

function formatTrimmed(val, digits) {
  return val.toFixed(digits).replace(/\.?0+$/, '')
}

function formatTokens(n) {
  const num = Math.max(0, Number(n) || 0)
  if (num < 1e4) return String(Math.round(num))
  if (num >= 1e12) return `${formatTrimmed(num / 1e12, 2)}万亿`
  if (num >= 1e8) {
    const yi = num / 1e8
    return `${formatTrimmed(yi, yi >= 100 ? 1 : 2)}亿`
  }
  const wan = num / 1e4
  if (wan >= 9999.5) return '1亿'
  if (wan >= 1000) return `${Math.round(wan)}万`
  if (wan >= 100) return `${formatTrimmed(wan, 1)}万`
  return `${formatTrimmed(wan, 2)}万`
}

function formatExactTokens(n) {
  return `${Math.round(Math.max(0, Number(n) || 0)).toLocaleString('zh-CN')} Token`
}

function formatDateInput(ms) {
  const d = new Date(ms)
  const y = d.getFullYear()
  const m = String(d.getMonth() + 1).padStart(2, '0')
  const day = String(d.getDate()).padStart(2, '0')
  return `${y}-${m}-${day}`
}

function formatDateTime(ms) {
  if (!ms) return '-'
  const d = new Date(ms)
  const mm = String(d.getMonth() + 1).padStart(2, '0')
  const dd = String(d.getDate()).padStart(2, '0')
  const hh = String(d.getHours()).padStart(2, '0')
  const mi = String(d.getMinutes()).padStart(2, '0')
  return `${mm}/${dd} ${hh}:${mi}`
}

function shortAgo(ms) {
  if (!ms) return '-'
  const diff = Math.max(0, Date.now() - ms)
  const min = Math.floor(diff / 60000)
  if (min < 1) return '刚刚'
  if (min < 60) return `${min} 分钟前`
  if (min < 24 * 60) return `${Math.floor(min / 60)} 小时前`
  return formatDateTime(ms)
}

function computeRangeMs() {
  const now = Date.now()
  if (state.rangePreset === 'today') {
    const start = new Date(now)
    start.setHours(0, 0, 0, 0)
    return { startMs: start.getTime(), endMs: now, bucketMode: 'hour' }
  }
  if (state.rangePreset === '24h') {
    return { startMs: now - 24 * 60 * 60 * 1000, endMs: now, bucketMode: 'hour' }
  }
  if (state.rangePreset === '7d') {
    const start = new Date(now - 6 * 24 * 60 * 60 * 1000)
    start.setHours(0, 0, 0, 0)
    return { startMs: start.getTime(), endMs: now, bucketMode: 'day' }
  }
  if (state.rangePreset === '30d') {
    const start = new Date(now - 29 * 24 * 60 * 60 * 1000)
    start.setHours(0, 0, 0, 0)
    return { startMs: start.getTime(), endMs: now, bucketMode: 'day' }
  }
  if (state.rangePreset === 'cycle') {
    const start = new Date(now - 6 * 24 * 60 * 60 * 1000)
    start.setHours(0, 0, 0, 0)
    return { startMs: start.getTime(), endMs: now, bucketMode: 'auto', cycleId: state.cycleId }
  }
  // custom
  const s = state.customStart ? new Date(`${state.customStart}T00:00:00`).getTime() : now - 7 * 24 * 60 * 60 * 1000
  const e = state.customEnd ? new Date(`${state.customEnd}T23:59:59.999`).getTime() : now
  const startMs = Number.isFinite(s) ? s : now - 7 * 24 * 60 * 60 * 1000
  const endMs = Number.isFinite(e) ? Math.max(startMs + 3600000, e) : now
  return { startMs, endMs, bucketMode: 'auto' }
}

function applyTheme(theme) {
  if (!theme) return
  document.documentElement.classList.toggle('dark', Boolean(theme.dark))
  if (theme.accent) {
    document.documentElement.style.setProperty('--accent', theme.accent)
  }
}

function groupColor(id) {
  return GROUP_COLORS[id] || 'var(--other)'
}

function deviceColorMap(devices) {
  const map = new Map()
  let idx = 0
  for (const d of devices || []) {
    if (d.isUnattributed) {
      map.set(d.deviceId, 'var(--unattr)')
    } else {
      map.set(d.deviceId, DEVICE_PALETTE[idx % DEVICE_PALETTE.length])
      idx += 1
    }
  }
  return map
}

function renderHeader() {
  const cfg = state.config
  const rep = state.report
  if (!cfg || !rep) return

  $('current-device-label').textContent = cfg.deviceName || '本机'

  const badge = $('sync-badge')
  const count = rep.summary.deviceCount || 1
  if (cfg.isCustomDir) {
    badge.textContent = cfg.isOneDrive ? `OneDrive 同步 · ${count} 台设备` : `共享目录 · ${count} 台设备`
    badge.className = 'badge synced'
  } else {
    badge.textContent = count > 1 ? `本地目录 · ${count} 台设备` : '仅本机记录'
    badge.className = 'badge'
  }

  const startStr = formatDateTime(rep.range.startMs)
  const endStr = formatDateTime(rep.range.displayEndMs || rep.range.endMs)
  const updatedStr = rep.meta?.generatedAt ? shortAgo(rep.meta.generatedAt) : ''
  const cyclePrefix = rep.range.cycleLabel ? `${rep.range.cycleLabel} · ` : ''
  $('range-caption').textContent = `${cyclePrefix}${startStr} – ${endStr} · 共采样 ${rep.meta?.quotaEventCount || 0} 次额度变化 · ${updatedStr}刷新`
}

function formatCycleOption(item) {
  const startStr = formatDateTime(item.startMs)
  const endStr = item.isCurrent ? '现在' : formatDateTime(item.displayEndMs || item.endMs)
  return `${item.label}（${startStr} – ${endStr}）`
}

function renderCycleSelect() {
  const select = $('cycle-select')
  const items = state.report?.cycles?.items || []
  if (items.length === 0) {
    const opt = el('option', '', '暂无重置时间记录（先按近 7 天）')
    opt.value = ''
    select.replaceChildren(opt)
    select.disabled = true
    return
  }
  select.disabled = false
  const hasCurrent = items.some(c => c.id === state.cycleId)
  if (!hasCurrent) {
    const fallback = items.find(c => c.id === 'curr_7d') || items[0]
    state.cycleId = fallback.id
  }
  const nodes = items.map(item => {
    const opt = el('option', '', formatCycleOption(item))
    opt.value = item.id
    if (item.id === state.cycleId) opt.selected = true
    return opt
  })
  select.replaceChildren(...nodes)
}

function renderFilterChips() {
  const rep = state.report
  if (!rep) return

  // Model pool chips
  const groupChips = $('group-chips')
  const gNodes = []
  const allG = el('button', `chip${state.groupId === 'all' ? ' active' : ''}`, '全部模型池')
  allG.type = 'button'
  allG.addEventListener('click', () => {
    if (state.groupId !== 'all') {
      state.groupId = 'all'
      loadReport()
    }
  })
  gNodes.push(allG)

  for (const g of rep.groups || []) {
    const btn = el('button', `chip${state.groupId === g.id ? ' active' : ''}`)
    btn.type = 'button'
    const dot = el('span', 'color-dot')
    dot.style.background = groupColor(g.id)
    btn.append(dot, el('span', '', g.label))
    btn.addEventListener('click', () => {
      state.groupId = state.groupId === g.id ? 'all' : g.id
      loadReport()
    })
    gNodes.push(btn)
  }
  groupChips.replaceChildren(...gNodes)

  // Device chips
  const deviceChips = $('device-chips')
  const dNodes = []
  const allD = el('button', `chip${state.deviceId === 'all' ? ' active' : ''}`, '全部设备')
  allD.type = 'button'
  allD.addEventListener('click', () => {
    if (state.deviceId !== 'all') {
      state.deviceId = 'all'
      loadReport()
    }
  })
  dNodes.push(allD)

  for (const d of rep.devices || []) {
    const label = d.isCurrent ? `${d.name} (本机)` : d.name
    const btn = el('button', `chip${state.deviceId === d.deviceId ? ' active' : ''}`, label)
    btn.type = 'button'
    btn.addEventListener('click', () => {
      state.deviceId = state.deviceId === d.deviceId ? 'all' : d.deviceId
      loadReport()
    })
    dNodes.push(btn)
  }
  deviceChips.replaceChildren(...dNodes)
}

function renderKpis() {
  const rep = state.report
  if (!rep) return
  const s = rep.summary
  const isWeekly = state.windowKind === 'seven_day'

  $('kpi-quota-label').textContent = isWeekly ? '每周池累计消耗' : '5 小时池累计消耗'
  $('kpi-quota-val').textContent = formatDeltaPct(s.primary)
  $('kpi-quota-sub').textContent = isWeekly
    ? `同期 5 小时池累计 ${formatDeltaPct(s.fiveHour)}`
    : `同期每周池累计 ${formatDeltaPct(s.sevenDay)}`

  const pills = (s.byGroup || [])
    .filter(g => g.primary > 0 || g.tokens > 0)
    .map(g => {
      const pill = el('span', 'mini-pill')
      const dot = el('span', 'color-dot')
      dot.style.background = groupColor(g.id)
      pill.append(dot, el('span', '', `${g.shortLabel} ${formatDeltaPct(g.primary)}`))
      return pill
    })
  $('kpi-group-pills').replaceChildren(...pills)

  const tokVal = $('kpi-tokens-val')
  tokVal.textContent = formatTokens(s.tokens.total)
  tokVal.title = s.tokens.total > 0 ? formatExactTokens(s.tokens.total) : ''
  const tokParts = []
  if (s.tokens.input) tokParts.push(`输入 ${formatTokens(s.tokens.input)}`)
  if (s.tokens.cacheRead) tokParts.push(`缓存读 ${formatTokens(s.tokens.cacheRead)}`)
  if (s.tokens.cacheCreation) tokParts.push(`缓存写 ${formatTokens(s.tokens.cacheCreation)}`)
  if (s.tokens.output) tokParts.push(`输出 ${formatTokens(s.tokens.output)}`)
  $('kpi-tokens-sub').textContent = tokParts.length > 0 ? tokParts.join(' · ') : '暂无 Token 增量记录'

  $('kpi-convs-val').textContent = String(s.conversationCount)
  $('kpi-convs-sub').textContent = `共 ${s.tokens.calls || 0} 次模型调用`

  $('kpi-devices-val').textContent = `${s.deviceCount} 台`
  $('kpi-devices-sub').textContent =
    s.primary > 0
      ? `已归因到具体对话 ${s.attributedRatio}%`
      : state.config?.isCustomDir
        ? '同步目录已就绪'
        : '可在右上角配置 OneDrive 同步'
}

function renderChart() {
  const rep = state.report
  const body = $('chart-body')
  const empty = $('chart-empty')
  const tooltip = $('chart-tooltip')
  const legend = $('stack-legend')
  if (!rep) return

  $('chart-granularity').textContent = rep.range.granularity === 'hour' ? '按小时汇总' : '按天汇总'

  const buckets = rep.buckets || []
  const maxVal = Math.max(0, ...buckets.map(b => b.total || 0))
  const hasAny = maxVal > 0

  empty.classList.toggle('hidden', hasAny)
  body.classList.toggle('hidden', !hasAny)
  tooltip.classList.add('hidden')

  // Determine series list (byGroup or byDevice)
  const devColors = deviceColorMap(rep.devices)
  const series = []
  if (state.stackBy === 'device') {
    for (const d of rep.devices || []) {
      const hasVal = buckets.some(b => (b.byDevice?.[d.deviceId] || 0) > 0)
      if (hasVal) series.push({ id: d.deviceId, label: d.isCurrent ? `${d.name} (本机)` : d.name, color: devColors.get(d.deviceId) || 'var(--other)' })
    }
  } else {
    for (const g of rep.groups || []) {
      const hasVal = buckets.some(b => (b.byGroup?.[g.id] || 0) > 0)
      if (hasVal) series.push({ id: g.id, label: g.label, color: groupColor(g.id) })
    }
  }

  legend.replaceChildren(
    ...series.map(s => {
      const item = el('span', 'legend-item')
      const dot = el('span', 'color-dot')
      dot.style.background = s.color
      item.append(dot, el('span', '', s.label))
      return item
    }),
  )

  if (!hasAny) {
    body.replaceChildren()
    return
  }

  // Nice Y-axis ceiling
  const niceMax = maxVal <= 1 ? 1 : maxVal <= 5 ? Math.ceil(maxVal) : Math.ceil(maxVal / 5) * 5

  const yAxis = el('div', 'chart-yaxis')
  yAxis.append(
    el('span', '', formatPct(niceMax)),
    el('span', '', formatPct(niceMax * 0.66)),
    el('span', '', formatPct(niceMax * 0.33)),
    el('span', '', '0%'),
  )

  const plot = el('div', 'chart-plot')
  const barsArea = el('div', 'chart-bars-area')
  const xAxis = el('div', 'chart-xaxis')

  const labelStep = buckets.length <= 12 ? 1 : buckets.length <= 24 ? 3 : Math.ceil(buckets.length / 10)

  buckets.forEach((b, idx) => {
    const col = el('div', 'bar-col')
    const stack = el('div', 'bar-stack')
    const totalPctHeight = Math.min(100, (b.total / niceMax) * 100)
    stack.style.height = b.total > 0 ? `${Math.max(2, totalPctHeight)}%` : '0%'

    const map = state.stackBy === 'device' ? b.byDevice || {} : b.byGroup || {}
    for (const s of series) {
      const v = Number(map[s.id]) || 0
      if (v <= 0) continue
      const seg = el('div', 'bar-seg')
      seg.style.height = `${(v / Math.max(b.total, 0.0001)) * 100}%`
      seg.style.background = s.color
      stack.appendChild(seg)
    }

    col.appendChild(stack)

    col.addEventListener('mouseenter', e => {
      showChartTooltip(b, series, e)
    })
    col.addEventListener('mousemove', e => {
      positionChartTooltip(e)
    })
    col.addEventListener('mouseleave', () => {
      tooltip.classList.add('hidden')
    })

    barsArea.appendChild(col)

    const showLabel = idx % labelStep === 0 || idx === buckets.length - 1
    xAxis.appendChild(el('span', 'x-tick', showLabel ? b.shortLabel : ''))
  })

  plot.append(barsArea, xAxis)
  body.replaceChildren(yAxis, plot)
}

function showChartTooltip(bucket, series, event) {
  const tooltip = $('chart-tooltip')
  const map = state.stackBy === 'device' ? bucket.byDevice || {} : bucket.byGroup || {}
  const nodes = [el('div', 'tt-title', bucket.key)]

  const sumRow = el('div', 'tt-row')
  sumRow.append(el('span', '', state.windowKind === 'seven_day' ? '每周池增量' : '5 小时池增量'), el('b', '', formatDeltaPct(bucket.total)))
  nodes.push(sumRow)

  for (const s of series) {
    const v = Number(map[s.id]) || 0
    if (v <= 0) continue
    const row = el('div', 'tt-row')
    const name = el('span', 'tt-name')
    const dot = el('span', 'color-dot')
    dot.style.background = s.color
    name.append(dot, el('span', '', s.label))
    row.append(name, el('span', '', formatDeltaPct(v)))
    nodes.push(row)
  }

  if (bucket.tokens > 0) {
    const tokRow = el('div', 'tt-row')
    tokRow.append(el('span', '', 'Token'), el('span', '', formatTokens(bucket.tokens)))
    nodes.push(tokRow)
  }

  tooltip.replaceChildren(...nodes)
  tooltip.classList.remove('hidden')
  positionChartTooltip(event)
}

function positionChartTooltip(event) {
  const wrap = document.querySelector('.chart-wrap')
  const tooltip = $('chart-tooltip')
  const rect = wrap.getBoundingClientRect()
  const tw = tooltip.offsetWidth || 180
  const th = tooltip.offsetHeight || 90
  let x = event.clientX - rect.left + 12
  let y = event.clientY - rect.top - th - 8
  if (x + tw > rect.width - 4) x = Math.max(4, event.clientX - rect.left - tw - 12)
  if (y < 4) y = Math.min(rect.height - th - 4, event.clientY - rect.top + 14)
  tooltip.style.left = `${x}px`
  tooltip.style.top = `${Math.max(0, y)}px`
}

function renderDevices() {
  const rep = state.report
  const grid = $('devices-grid')
  if (!rep) return
  const list = rep.devices || []
  const maxPrimary = Math.max(0.1, ...list.map(d => d.primary || 0))
  const colors = deviceColorMap(list)

  const cards = list.map(d => {
    const card = el('div', `device-card${state.deviceId === d.deviceId ? ' active' : ''}`)
    card.addEventListener('click', () => {
      state.deviceId = state.deviceId === d.deviceId ? 'all' : d.deviceId
      loadReport()
    })

    const head = el('div', 'device-head')
    head.appendChild(el('span', 'device-name', d.name))
    if (d.isCurrent) head.appendChild(el('span', 'tag primary', '本机'))
    else if (d.isUnattributed) head.appendChild(el('span', 'tag', '未同步'))
    card.appendChild(head)

    const nums = el('div', 'device-nums')
    const tokSpan = el('span', 'muted', d.tokens > 0 ? `${formatTokens(d.tokens)} tok` : d.isUnattributed ? '无本地对话记录' : '0 tok')
    if (d.tokens > 0) tokSpan.title = formatExactTokens(d.tokens)
    nums.append(el('span', 'device-pct', formatDeltaPct(d.primary)), tokSpan)
    card.appendChild(nums)

    const bar = el('div', 'progress')
    const fill = el('i')
    fill.style.width = `${d.primary > 0 ? Math.max(4, Math.min(100, (d.primary / maxPrimary) * 100)) : 0}%`
    fill.style.background = colors.get(d.deviceId) || 'var(--accent)'
    bar.appendChild(fill)
    card.appendChild(bar)

    const meta = el('div', 'device-meta')
    const leftText = d.isUnattributed ? '其他电脑 / 网页端' : `${d.conversationCount} 个对话 · ${d.calls} 次`
    const rightText = d.lastSeenAt ? shortAgo(d.lastSeenAt) : '暂无活动'
    meta.append(el('span', '', leftText), el('span', '', rightText))
    card.appendChild(meta)

    return card
  })

  grid.replaceChildren(...cards)
}

function attributionBadge(mode) {
  if (mode === 'exact') return { text: '单对话', cls: 'tag exact', tip: '该时间段仅此对话活跃，额度增量 100% 归属于它' }
  if (mode === 'split') return { text: '并发分摊', cls: 'tag split', tip: '同一时段有多个对话并发，按加权 Token 比例分摊' }
  if (mode === 'mixed') return { text: '含分摊', cls: 'tag split', tip: '部分时段单跑精确归属，部分时段与其它对话并发分摊' }
  if (mode === 'unattributed') return { text: '未归因', cls: 'tag', tip: '额度上涨时所有已同步设备均无活跃对话' }
  return null
}

function renderConversations() {
  const rep = state.report
  const tbody = $('convs-tbody')
  const empty = $('convs-empty')
  if (!rep) return

  $('th-quota').textContent = state.windowKind === 'seven_day' ? '消耗额度 (本周)' : '消耗额度 (5h)'

  const q = state.search.trim().toLowerCase()
  let rows = (rep.conversations || []).filter(c => {
    if (!q) return true
    return (
      String(c.title || '').toLowerCase().includes(q) ||
      String(c.workspace || '').toLowerCase().includes(q) ||
      String(c.deviceName || '').toLowerCase().includes(q) ||
      String(c.model || '').toLowerCase().includes(q)
    )
  })

  rows = [...rows].sort((a, b) => {
    if (a.isUnattributed !== b.isUnattributed) return a.isUnattributed ? 1 : -1
    if (state.sortBy === 'tokens') {
      if (b.tokens.total !== a.tokens.total) return b.tokens.total - a.tokens.total
      return b.primary - a.primary
    }
    if (state.sortBy === 'recent') {
      return (b.lastActiveAt || 0) - (a.lastActiveAt || 0)
    }
    if (b.primary !== a.primary) return b.primary - a.primary
    return b.tokens.total - a.tokens.total
  })

  const realCount = rows.filter(r => !r.isUnattributed).length
  $('convs-count').textContent = `${realCount} 个对话`

  empty.classList.toggle('hidden', rows.length > 0)
  if (rows.length === 0) {
    tbody.replaceChildren()
    return
  }

  const maxPrimary = Math.max(0.1, ...rows.map(r => r.primary || 0))
  const showDeviceTag = state.deviceId === 'all' && (rep.devices?.length || 0) > 1

  const trNodes = rows.map(c => {
    const tr = el('tr', c.isUnattributed ? 'unattributed' : '')

    // Title & meta
    const tdTitle = el('td', 'col-title')
    const titleEl = el('div', 'conv-title', c.title)
    titleEl.title = c.title
    tdTitle.appendChild(titleEl)

    const sub = el('div', 'conv-sub')
    if (showDeviceTag) {
      sub.appendChild(el('span', c.isCurrentDevice ? 'tag primary' : 'tag', c.deviceName))
    }
    if (c.workspace) sub.appendChild(el('span', 'tag', c.workspace))
    if (c.model) sub.appendChild(el('span', 'muted', c.model))
    if (sub.childNodes.length > 0) tdTitle.appendChild(sub)
    tr.appendChild(tdTitle)

    // Groups
    const tdGroup = el('td', 'col-group')
    const gWrap = el('div', 'conv-sub')
    for (const g of c.groups || []) {
      const pill = el('span', 'mini-pill')
      const dot = el('span', 'color-dot')
      dot.style.background = groupColor(g.id)
      pill.append(dot, el('span', '', g.shortLabel || g.label))
      gWrap.appendChild(pill)
    }
    tdGroup.appendChild(gWrap)
    tr.appendChild(tdGroup)

    // Quota
    const tdQuota = el('td', 'col-quota')
    const qCell = el('div', 'quota-cell')
    const qTop = el('div', 'quota-top')
    const qVal = el('span', 'quota-val', formatDeltaPct(c.primary))
    qVal.title = `5 小时池 ${formatDeltaPct(c.fiveHour)} · 每周池 ${formatDeltaPct(c.sevenDay)}`
    qTop.appendChild(qVal)
    const badgeInfo = attributionBadge(c.attributionMode)
    if (badgeInfo && c.primary > 0) {
      const b = el('span', badgeInfo.cls, badgeInfo.text)
      b.title = badgeInfo.tip
      qTop.appendChild(b)
    }
    qCell.appendChild(qTop)
    if (c.primary > 0) {
      const qBar = el('div', 'quota-bar')
      const qFill = el('i')
      qFill.style.width = `${Math.max(4, Math.min(100, (c.primary / maxPrimary) * 100))}%`
      qFill.style.background = c.isUnattributed ? 'var(--unattr)' : groupColor(c.groups?.[0]?.id)
      qBar.appendChild(qFill)
      qCell.appendChild(qBar)
    }
    tdQuota.appendChild(qCell)
    tr.appendChild(tdQuota)

    // Tokens
    const tdTok = el('td', 'col-tokens')
    if (c.isUnattributed) {
      tdTok.appendChild(el('span', 'muted', '-'))
    } else {
      const tokMain = el('div', 'tok-main', `${formatTokens(c.tokens.total)} · ${c.calls} 次`)
      if (c.tokens.total > 0) tokMain.title = formatExactTokens(c.tokens.total)
      tdTok.appendChild(tokMain)
      const detail = []
      if (c.tokens.input) detail.push(`输 ${formatTokens(c.tokens.input)}`)
      if (c.tokens.cacheRead) detail.push(`缓 ${formatTokens(c.tokens.cacheRead)}`)
      if (c.tokens.output) detail.push(`出 ${formatTokens(c.tokens.output)}`)
      if (detail.length > 0) tdTok.appendChild(el('div', 'tok-sub', detail.join(' · ')))
    }
    tr.appendChild(tdTok)

    // Last active
    const tdTime = el('td', 'col-time muted', c.lastActiveAt ? shortAgo(c.lastActiveAt) : '-')
    if (c.lastActiveAt) tdTime.title = formatDateTime(c.lastActiveAt)
    tr.appendChild(tdTime)

    return tr
  })

  tbody.replaceChildren(...trNodes)
}

function renderAll() {
  renderHeader()
  renderCycleSelect()
  renderFilterChips()
  renderKpis()
  renderChart()
  renderDevices()
  renderConversations()
}

let loading = false
let reloadQueued = false

async function loadReport() {
  if (loading) {
    reloadQueued = true
    return
  }
  loading = true
  try {
    const range = computeRangeMs()
    const res = await window.statsApi.getReport({
      startMs: range.startMs,
      endMs: range.endMs,
      cycleId: range.cycleId,
      bucketMode: range.bucketMode,
      windowKind: state.windowKind,
      deviceId: state.deviceId,
      groupId: state.groupId,
    })
    state.report = res.report
    state.config = res.config
    applyTheme(res.config)
    renderAll()
  } finally {
    loading = false
    if (reloadQueued) {
      reloadQueued = false
      loadReport()
    }
  }
}

// ---------- Sync & Device dialog ----------

function showSyncMessage(text, isError = false) {
  const box = $('sync-status-msg')
  if (!text) {
    box.classList.add('hidden')
    return
  }
  box.textContent = text
  box.className = `sync-msg${isError ? ' error' : ''}`
}

function populateSyncDialog() {
  const cfg = state.config
  if (!cfg) return
  $('input-device-name').value = cfg.deviceName || ''
  $('meta-device-id').textContent = cfg.deviceId || '-'
  $('meta-history-dir').textContent = cfg.historyDir || '-'
  $('btn-reset-dir').disabled = !cfg.isCustomDir
}

function openSyncDialog() {
  showSyncMessage('')
  populateSyncDialog()
  const dlg = $('sync-dialog')
  if (!dlg.open) dlg.showModal()
}

// ---------- Wiring ----------

$('range-presets').addEventListener('click', e => {
  const btn = e.target.closest('button[data-range]')
  if (!btn) return
  const preset = btn.dataset.range
  if (state.rangePreset === preset && preset !== 'custom') return
  state.rangePreset = preset
  for (const b of $('range-presets').querySelectorAll('.seg')) {
    b.classList.toggle('active', b === btn)
  }
  const customBox = $('custom-range')
  const cycleBox = $('cycle-range')
  if (preset === 'custom') {
    cycleBox.classList.add('hidden')
    if (!state.customStart || !state.customEnd) {
      const now = Date.now()
      state.customEnd = formatDateInput(now)
      state.customStart = formatDateInput(now - 6 * 24 * 60 * 60 * 1000)
      $('date-start').value = state.customStart
      $('date-end').value = state.customEnd
    }
    customBox.classList.remove('hidden')
  } else if (preset === 'cycle') {
    customBox.classList.add('hidden')
    cycleBox.classList.remove('hidden')
    loadReport()
  } else {
    customBox.classList.add('hidden')
    cycleBox.classList.add('hidden')
    loadReport()
  }
})

$('cycle-select').addEventListener('change', e => {
  if (!e.target.value) return
  state.cycleId = e.target.value
  loadReport()
})

$('btn-apply-custom').addEventListener('click', () => {
  state.customStart = $('date-start').value
  state.customEnd = $('date-end').value
  loadReport()
})

$('window-toggle').addEventListener('click', e => {
  const btn = e.target.closest('button[data-window]')
  if (!btn) return
  const next = btn.dataset.window
  if (next === state.windowKind) return
  state.windowKind = next
  for (const b of $('window-toggle').querySelectorAll('.seg')) {
    b.classList.toggle('active', b === btn)
  }
  loadReport()
})

$('stack-toggle').addEventListener('click', e => {
  const btn = e.target.closest('button[data-stack]')
  if (!btn) return
  const next = btn.dataset.stack
  if (next === state.stackBy) return
  state.stackBy = next
  for (const b of $('stack-toggle').querySelectorAll('.seg')) {
    b.classList.toggle('active', b === btn)
  }
  renderChart()
})

$('conv-search').addEventListener('input', e => {
  state.search = e.target.value
  renderConversations()
})

$('conv-sort').addEventListener('change', e => {
  state.sortBy = e.target.value
  renderConversations()
})

$('btn-refresh').addEventListener('click', async () => {
  await window.statsApi.refreshNow()
  await loadReport()
})

$('btn-device').addEventListener('click', openSyncDialog)
$('btn-sync').addEventListener('click', openSyncDialog)
$('btn-close-dialog').addEventListener('click', () => $('sync-dialog').close())
$('sync-dialog').addEventListener('click', e => {
  if (e.target === $('sync-dialog')) $('sync-dialog').close()
})

$('btn-save-device').addEventListener('click', async () => {
  const res = await window.statsApi.setDeviceName($('input-device-name').value)
  if (!res.ok) {
    showSyncMessage(res.error || '保存失败', true)
    return
  }
  state.config = res.config
  populateSyncDialog()
  showSyncMessage(`已更新本机名称为「${res.config.deviceName}」`)
  await loadReport()
})

$('btn-choose-dir').addEventListener('click', async () => {
  const res = await window.statsApi.chooseSyncDir()
  if (res.canceled) return
  if (!res.ok) {
    showSyncMessage(`切换目录失败：${res.error || '未知错误'}`, true)
    return
  }
  state.config = res.config
  populateSyncDialog()
  const note = res.copiedFiles > 0 ? `（已迁移本机 ${res.copiedFiles} 个历史文件）` : ''
  showSyncMessage(`已切换到同步目录${note}`)
  await loadReport()
})

$('btn-reset-dir').addEventListener('click', async () => {
  const res = await window.statsApi.resetSyncDir()
  if (!res.ok) {
    showSyncMessage(`恢复失败：${res.error || '未知错误'}`, true)
    return
  }
  state.config = res.config
  populateSyncDialog()
  const note = res.copiedFiles > 0 ? `（已迁移 ${res.copiedFiles} 个文件）` : ''
  showSyncMessage(`已恢复为默认本地目录${note}`)
  await loadReport()
})

$('btn-open-dir').addEventListener('click', () => {
  window.statsApi.openSyncDir()
})

window.statsApi.onTheme(theme => applyTheme(theme))
window.statsApi.onHistoryUpdated(() => loadReport())

loadReport()
setInterval(() => {
  if (!document.hidden) loadReport()
}, 30000)
