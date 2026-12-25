const stage = document.getElementById('stage')
const pet = document.getElementById('pet')
const avatar = document.getElementById('avatar')
const videoLayer = document.getElementById('video-layer')
const videoSlots = [document.getElementById('video-a'), document.getElementById('video-b')]
const bubble = document.getElementById('bubble')
const bubbleTitle = document.getElementById('bubble-title')
const modelBar = document.getElementById('model-bar')
const rows = document.getElementById('rows')
const empty = document.getElementById('empty')
const updated = document.getElementById('updated')
const note = document.getElementById('note')
const badges = document.getElementById('badges')

const LABELS = { five_hour: '5 小时', seven_day: '本周', spend_limit: '消费上限', quota: '周期额度' }
const ORDER = ['five_hour', 'seven_day', 'spend_limit', 'quota']
const GROUP_SHORT = {
  gemini: { label: 'Gem', color: 'gemini' },
  gemini_argon: { label: 'Argon', color: 'flash' },
  gemini_pro: { label: 'Pro', color: 'gemini' },
  gemini_flash: { label: 'Flash', color: 'flash' },
  claude: { label: 'Cla', color: 'claude' },
  third_party: { label: 'Cla', color: 'claude' },
}
const ALERT_AT = [80, 95]
const AUTO_HIDE_MS = 7000
const TURN_NOTE_MS = 20000 // how long a finished-turn note stays; the pointer on it holds it

let usage = null
let soundOn = true
let pinned = false
let hideTimer = null
let shownPercent = {} // what each row currently displays, for the rolling animation
let lastAlertLevel = {}
let initializedHosts = new Set()

// ---------- animated WebM skin controller ----------

const PetMotion = window.PetMotion
const {
  WORK_STATES: WORK_ACTION_SET,
  SLEEP_AFTER_MS,
  ONE_SHOT_MAX_MS,
  AMBIENT_MAX_MS,
  isHighQuotaUsage,
  detectQuotaReset,
  pickNextAmbient,
  resolvePetMotion,
  shouldInterruptPlayback,
  chooseTurnReaction,
} = PetMotion

const RETURN_WAVE_AFTER_MS = 60 * 1000
const AMBIENT_SURPRISE_CHANCE = 0.4
const RUB_WINDOW_MS = 1500
const RUB_DIST_PX = 120
const RUB_REVERSALS = 2
const RUB_COOLDOWN_MS = 4000

let animatedSkin = false
let skinVideos = null
let windowVisible = true
let hiddenAt = 0
let pausedAt = 0
let activeVideoIndex = 0
let activeClip = null // { key, id, loop, source, token, workBase, rotateWork, startedAt, ended }
let loadingClipKey = ''
let loadSeq = 0
let playingActionId = null
let playingToken = 0
let motionState = { host: 'claude', activity: null, runningTaskCount: 0 }
let hasActiveWait = false
let lastInteractAt = Date.now()
let oneShot = null // { id, token, until, urgent, started }
let ambientClip = null // { id, token, until, started }
let activeWorkBase = null
let workCycle = 0
let nextAmbientAt = Date.now() + 18_000
let recentAmbient = []
let pokeTimestamps = []
let lastHookEventId = null
let quotaWindowState = {}
let rubState = { lastX: null, lastDir: 0, dist: 0, reversals: 0, since: 0, cooldownUntil: 0 }

function nextToken() {
  playingToken += 1
  return playingToken
}

function scheduleNextAmbient(now = Date.now()) {
  nextAmbientAt = now + 10_000 + Math.floor(Math.random() * 8_000)
}

function touchActivity(now = Date.now()) {
  lastInteractAt = now
  scheduleNextAmbient(now)
}

function triggerOneShot(id, { maxMs = ONE_SHOT_MAX_MS, urgent = false } = {}) {
  if (!animatedSkin || !skinVideos) return
  const resolved = skinVideos[id] ? id : null
  if (!resolved) return
  const now = Date.now()
  ambientClip = null
  oneShot = { id: resolved, token: nextToken(), until: now + maxMs, urgent: Boolean(urgent), started: false }
  scheduleNextAmbient(now)
  syncMotion(now)
}

function trackQuotaTransitions(u) {
  if (!u) return
  if (detectQuotaReset(quotaWindowState, { ...u, host: hostOf(u) }, Date.now())) {
    triggerOneShot('reset_hype', { urgent: false })
  }
}

function pickAmbientId() {
  if (!skinVideos) return null
  const id = pickNextAmbient({
    availableVideos: skinVideos,
    recentIds: recentAmbient,
    surpriseChance: AMBIENT_SURPRISE_CHANCE,
  })
  if (id) recentAmbient = [...recentAmbient.slice(-2), id]
  return id
}

function currentWorkBaseOf(now = Date.now()) {
  const act = motionState.activity
  if (act && WORK_ACTION_SET.has(act.state) && Number.isFinite(act.until) && act.until > now) {
    return act.state
  }
  if (motionState.runningTaskCount > 0) return 'thinking'
  return null
}

function desiredMotion(now = Date.now()) {
  if (oneShot && oneShot.until <= now) oneShot = null
  if (ambientClip && ambientClip.until <= now) {
    ambientClip = null
    scheduleNextAmbient(now)
  }

  const curWorkBase = currentWorkBaseOf(now)
  const effectiveCycle = curWorkBase && curWorkBase === activeWorkBase ? workCycle : 0

  let target = resolvePetMotion({
    now,
    dragging: Boolean(press?.moved),
    activity: motionState.activity,
    runningTaskCount: motionState.runningTaskCount,
    hasWait: hasActiveWait,
    highQuota: isHighQuotaUsage(usage, now),
    lastInteractAt,
    oneShot,
    ambient: ambientClip,
    workCycle: effectiveCycle,
    sleepingAfterMs: SLEEP_AFTER_MS,
  })

  // Only roll a new idle ambient clip when we are actually in idle (or current clip has finished),
  // so we never start an ambient countdown while another animation is still finishing its cycle.
  const canStartAmbient = !activeClip || activeClip.ended || activeClip.id === 'idle'
  if (target.source === 'idle' && windowVisible && canStartAmbient && now >= nextAmbientAt) {
    const id = pickAmbientId()
    if (id) {
      const token = nextToken()
      ambientClip = { id, token, until: now + AMBIENT_MAX_MS, started: false }
      target = { id, loop: false, token, source: 'ambient' }
    }
  }

  return target
}

function clearVideoHandlers(v) {
  v.onended = null
  v.onloadeddata = null
  v.onseeked = null
  v.onerror = null
}

function stopVideos() {
  loadSeq += 1
  loadingClipKey = ''
  activeClip = null
  activeWorkBase = null
  workCycle = 0
  playingActionId = null
  for (const v of videoSlots) {
    clearVideoHandlers(v)
    v.pause()
    v.classList.remove('active')
    v.removeAttribute('src')
    delete v.dataset.src
    v.load()
  }
}

function showVideoSlot(slotIndex, clip) {
  activeVideoIndex = slotIndex
  activeClip = clip
  playingActionId = clip.id
  if (loadingClipKey === clip.key) loadingClipKey = ''
  for (let i = 0; i < videoSlots.length; i++) {
    const active = i === slotIndex
    videoSlots[i].classList.toggle('active', active)
    if (!active) {
      clearVideoHandlers(videoSlots[i])
      videoSlots[i].pause()
    }
  }
  avatar.classList.add('hidden-by-video')
}

function onActiveClipEnded(endedKey) {
  if (!activeClip || activeClip.key !== endedKey || activeClip.ended) return
  const now = Date.now()
  activeClip.ended = true
  if (oneShot && activeClip.source === 'oneShot' && oneShot.token === activeClip.token) {
    oneShot = null
  }
  if (ambientClip && activeClip.source === 'ambient' && ambientClip.token === activeClip.token) {
    ambientClip = null
    scheduleNextAmbient(now)
  }
  if (activeClip.rotateWork) {
    const curBase = currentWorkBaseOf(now)
    if (curBase && curBase === activeClip.workBase) {
      workCycle += 1
    } else {
      workCycle = 0
    }
  }
  syncMotion(now)
}

function bindActiveVideoEvents(video, clip) {
  video.loop = Boolean(clip.loop)
  video.onended = () => onActiveClipEnded(clip.key)
  video.onerror = () => onActiveClipEnded(clip.key)
}

function markClipActivated(clip) {
  if (clip.source === 'work') {
    if (activeWorkBase !== clip.workBase) {
      activeWorkBase = clip.workBase
      workCycle = 0
    }
  } else if (clip.source !== 'oneShot') {
    activeWorkBase = null
    workCycle = 0
  }
  if (clip.source === 'oneShot' && oneShot && oneShot.token === clip.token) {
    oneShot.started = true
    oneShot.until = clip.startedAt + ONE_SHOT_MAX_MS
  }
  if (clip.source === 'ambient' && ambientClip && ambientClip.token === clip.token) {
    ambientClip.started = true
    ambientClip.until = clip.startedAt + AMBIENT_MAX_MS
  }
}

// Quietly preloads the upcoming clip into the standby video slot while the current clip finishes
// its cycle, so the transition at `ended` happens with zero frame stall.
function preloadStandby(url) {
  if (!url || loadingClipKey) return
  const standby = videoSlots[1 - activeVideoIndex]
  if (standby.dataset.src === url) {
    if (standby.readyState >= 2 && standby.currentTime > 0.05 && !standby.seeking) {
      standby.currentTime = 0
    }
    return
  }
  clearVideoHandlers(standby)
  standby.pause()
  standby.loop = false
  standby.dataset.src = url
  standby.src = url
  standby.load()
}

function syncMotion(now = Date.now()) {
  if (!animatedSkin || !skinVideos) return
  if (!windowVisible) {
    loadSeq += 1
    loadingClipKey = ''
    for (const v of videoSlots) {
      v.onloadeddata = null
      v.onseeked = null
      v.pause()
    }
    return
  }

  const target = desiredMotion(now)
  const resolvedId = skinVideos[target.id] ? target.id : 'idle'
  const url = skinVideos[resolvedId]
  if (!url) return

  const keyPart = target.loop
    ? 'loop'
    : target.token ?? `${target.source || 'clip'}:${target.workBase || ''}:${target.cycle ?? 0}`
  const key = `${resolvedId}:${keyPart}`

  const curVideo = videoSlots[activeVideoIndex]
  if (activeClip && !activeClip.ended && curVideo && curVideo.ended) {
    onActiveClipEnded(activeClip.key)
    return
  }
  const curPlaying = Boolean(activeClip && !activeClip.ended && curVideo && !curVideo.ended && curVideo.readyState >= 2)
  const isUrgentRestart = Boolean(
    target.urgent &&
      target.source === 'oneShot' &&
      target.token !== undefined &&
      activeClip &&
      target.token !== activeClip.token,
  )

  // Same clip already playing and no urgent restart requested: keep playing uninterrupted.
  if (curPlaying && activeClip.id === resolvedId && !isUrgentRestart) {
    // Cancel any stale background load so an outdated clip can never swap in later.
    if (loadingClipKey) {
      loadSeq += 1
      loadingClipKey = ''
      clearVideoHandlers(videoSlots[1 - activeVideoIndex])
    }
    activeClip.loop = Boolean(target.loop)
    activeClip.source = target.source || activeClip.source
    activeClip.workBase = target.workBase || null
    activeClip.rotateWork = Boolean(target.rotateWork)
    if (target.token !== undefined) activeClip.token = target.token
    bindActiveVideoEvents(curVideo, activeClip)
    if (curVideo.paused) curVideo.play().catch(() => {})
    if (activeClip.rotateWork && activeClip.workBase) {
      const nextPose = PetMotion.pickWorkPose(activeClip.workBase, now, 0, workCycle + 1)
      if (nextPose && nextPose !== resolvedId && skinVideos[nextPose]) {
        preloadStandby(skinVideos[nextPose])
      }
    }
    return
  }

  // Decide whether we can switch immediately or should let the current clip finish its full cycle.
  const canInterrupt =
    !curPlaying || shouldInterruptPlayback(activeClip, { ...target, id: resolvedId }, { now })

  if (!canInterrupt) {
    // Cancel any stale pending load and let the current video finish naturally at `ended`.
    if (loadingClipKey) {
      loadSeq += 1
      loadingClipKey = ''
      clearVideoHandlers(videoSlots[1 - activeVideoIndex])
    }
    activeClip.loop = false
    bindActiveVideoEvents(curVideo, activeClip)
    if (curVideo.paused) curVideo.play().catch(() => {})
    preloadStandby(url)
    return
  }

  // If the current clip just finished naturally and the next clip is the same video,
  // replay in place without swapping slots.
  if (activeClip && activeClip.ended && activeClip.id === resolvedId && curVideo.dataset.src === url && curVideo.readyState >= 2) {
    loadSeq += 1
    loadingClipKey = ''
    const nextClip = {
      key,
      id: resolvedId,
      loop: Boolean(target.loop),
      source: target.source || 'idle',
      token: target.token,
      workBase: target.workBase || null,
      rotateWork: Boolean(target.rotateWork),
      startedAt: Date.now(),
      ended: false,
    }
    activeClip = nextClip
    playingActionId = nextClip.id
    markClipActivated(nextClip)
    bindActiveVideoEvents(curVideo, nextClip)
    curVideo.currentTime = 0
    curVideo.play().catch(() => {})
    return
  }

  if (key === loadingClipKey) return

  loadingClipKey = key
  const seq = ++loadSeq
  const nextIndex = 1 - activeVideoIndex
  const nextVideo = videoSlots[nextIndex]
  clearVideoHandlers(nextVideo)

  const activate = () => {
    if (seq !== loadSeq || loadingClipKey !== key || !animatedSkin || !windowVisible) return
    const nextClip = {
      key,
      id: resolvedId,
      loop: Boolean(target.loop),
      source: target.source || 'idle',
      token: target.token,
      workBase: target.workBase || null,
      rotateWork: Boolean(target.rotateWork),
      startedAt: Date.now(),
      ended: false,
    }
    markClipActivated(nextClip)
    bindActiveVideoEvents(nextVideo, nextClip)
    nextVideo.play().catch(() => {})
    showVideoSlot(nextIndex, nextClip)
  }

  if (nextVideo.dataset.src === url && nextVideo.readyState >= 2) {
    if (nextVideo.currentTime <= 0.05 && !nextVideo.seeking) {
      activate()
    } else {
      nextVideo.onseeked = () => {
        nextVideo.onseeked = null
        activate()
      }
      nextVideo.currentTime = 0
    }
  } else {
    nextVideo.dataset.src = url
    nextVideo.onloadeddata = () => {
      nextVideo.onloadeddata = null
      activate()
    }
    nextVideo.onerror = () => {
      nextVideo.onerror = null
      if (seq === loadSeq) loadingClipKey = ''
    }
    nextVideo.src = url
    nextVideo.load()
  }
}

function applyAnimatedConfig(config) {
  const nextAnimated = Boolean(config.animated && config.videos && config.videos.idle)
  skinVideos = nextAnimated ? config.videos : null
  if (nextAnimated === animatedSkin && nextAnimated) {
    syncMotion()
    return
  }
  animatedSkin = nextAnimated
  stage.classList.toggle('animated-skin', animatedSkin)
  pet.classList.toggle('animated', animatedSkin)
  videoLayer.classList.toggle('hidden', !animatedSkin)
  if (animatedSkin) {
    avatar.classList.remove('hidden-by-video')
    activeClip = null
    loadingClipKey = ''
    loadSeq += 1
    activeWorkBase = null
    workCycle = 0
    touchActivity()
    if (skinVideos?.wave) triggerOneShot('wave', { urgent: true })
    else syncMotion()
  } else {
    avatar.classList.remove('hidden-by-video')
    stopVideos()
  }
}

function handlePetClickReaction() {
  if (!animatedSkin) return
  const now = Date.now()
  const wasSleeping = playingActionId === 'sleeping'
  touchActivity(now)
  if (wasSleeping) {
    triggerOneShot('wave', { urgent: true })
    return
  }
  pokeTimestamps = pokeTimestamps.filter(ts => now - ts < 5000)
  pokeTimestamps.push(now)
  const act = motionState.activity
  const busy = Boolean((act && WORK_ACTION_SET.has(act.state) && act.until > now) || motionState.runningTaskCount > 0)
  if ((!busy && pokeTimestamps.length >= 3) || (busy && pokeTimestamps.length >= 2)) {
    pokeTimestamps = []
    triggerOneShot('pout_turn', { urgent: true })
    return
  }
  triggerOneShot(busy ? 'sweat' : 'petting', { urgent: true })
}

function handlePetRubMove(clientX) {
  if (!animatedSkin || press) return
  const now = Date.now()
  if (now < rubState.cooldownUntil) return
  if (rubState.since === 0 || now - rubState.since > RUB_WINDOW_MS) {
    rubState = { lastX: clientX, lastDir: 0, dist: 0, reversals: 0, since: now, cooldownUntil: rubState.cooldownUntil }
    return
  }
  const dx = clientX - (rubState.lastX ?? clientX)
  if (Math.abs(dx) < 3) return
  const dir = dx > 0 ? 1 : -1
  if (rubState.lastDir !== 0 && dir !== rubState.lastDir) rubState.reversals += 1
  rubState.lastDir = dir
  rubState.lastX = clientX
  rubState.dist += Math.abs(dx)
  if (rubState.dist >= RUB_DIST_PX && rubState.reversals >= RUB_REVERSALS) {
    rubState = { lastX: null, lastDir: 0, dist: 0, reversals: 0, since: 0, cooldownUntil: now + RUB_COOLDOWN_MS }
    touchActivity(now)
    triggerOneShot('petting', { urgent: true })
  }
}

// ---------- numbers ----------

function effectivePercent(limit) {
  if (limit.resetsAt && Date.parse(limit.resetsAt) <= Date.now()) return 0
  return limit.percentUsed
}

function level(percent) {
  return percent >= 90 ? 'bad' : percent >= 70 ? 'warn' : ''
}

function resetText(limit) {
  if (!limit.resetsAt) return ''
  const at = new Date(limit.resetsAt)
  const ms = at - Date.now()
  if (ms <= 0) return '已重置'
  const minutes = Math.round(ms / 60000)
  if (minutes < 60) return `${minutes} 分钟后重置`
  if (minutes < 24 * 60) return `${Math.floor(minutes / 60)} 小时 ${minutes % 60} 分后重置`
  const day = '日一二三四五六'[at.getDay()]
  const hh = String(at.getHours()).padStart(2, '0')
  const mm = String(at.getMinutes()).padStart(2, '0')
  return `周${day} ${hh}:${mm} 重置`
}

function agoText(ms) {
  const minutes = Math.floor((Date.now() - ms) / 60000)
  if (minutes < 1) return '刚刚更新'
  if (minutes < 60) return `${minutes} 分钟前更新`
  if (minutes < 24 * 60) return `${Math.floor(minutes / 60)} 小时前更新`
  return `${Math.floor(minutes / 1440)} 天前更新`
}

// Rolls a number from its last shown value to the new one.
function rollTo(el, key, target) {
  const from = shownPercent[key] ?? 0
  shownPercent[key] = target
  const start = performance.now()
  const step = now => {
    const t = Math.min(1, (now - start) / 700)
    const eased = 1 - Math.pow(1 - t, 3)
    el.textContent = `${Math.round(from + (target - from) * eased)}%`
    if (t < 1) requestAnimationFrame(step)
  }
  requestAnimationFrame(step)
}

// ---------- drawing ----------

function hostOf(u) {
  return u?.host === 'antigravity' ? 'antigravity' : 'claude'
}

function sortedLimits(list) {
  if (!Array.isArray(list)) return []
  return [...list].sort((a, b) => {
    const ai = ORDER.indexOf(a.kind)
    const bi = ORDER.indexOf(b.kind)
    return (ai < 0 ? 99 : ai) - (bi < 0 ? 99 : bi)
  })
}

function createRowElement(key, limit, color, inlineReset = false) {
  const row = document.createElement('div')
  row.className = 'row'
  row.dataset.key = key
  row.dataset.kind = limit.kind
  if (color) row.dataset.color = color
  row.innerHTML = inlineReset
    ? `
    <div class="row-top"><span class="row-label"><span class="name"></span><span class="muted reset"></span></span><b class="pct">0%</b></div>
    <div class="bar"><i></i></div>`
    : `
    <div class="row-top"><span class="name"></span><b class="pct">0%</b></div>
    <div class="bar"><i></i></div>
    <div class="muted reset"></div>`
  return row
}

function updateRowElement(row, key, limit, labelOverride, inlineReset = false) {
  const percent = Math.round(effectivePercent(limit))
  row.querySelector('.name').textContent = labelOverride || limit.label || LABELS[limit.kind] || limit.kind
  const fill = row.querySelector('.bar i')
  fill.style.width = `${Math.min(100, percent)}%`
  fill.className = level(percent)
  const rst = resetText(limit)
  row.querySelector('.reset').textContent = inlineReset && rst ? `· ${rst}` : rst
  const pctEl = row.querySelector('.pct')
  if (shownPercent[key] !== percent) rollTo(pctEl, key, percent)
  else pctEl.textContent = `${percent}%`
}

function emptyMessageFor(u) {
  if (hostOf(u) !== 'antigravity') {
    return '还没有数据。在 Claude 的 Code 标签页里发一条消息，额度就会出现在这里。'
  }
  if (u?.quotaStatus === 'not-running') {
    return '未检测到正在运行的反重力。启动反重力后会自动读取每周限额和 5 小时限额。'
  }
  if (u?.quotaStatus === 'missing-cli') {
    return '未检测到反重力本地额度接口，也没有可用的外部命令。请先启动反重力，或在右键菜单查看说明。'
  }
  if (u?.quotaStatus === 'needs-login') {
    return '需要登录一次 Google 账号以读取反重力额度：右键点击鲸鱼，选择「登录 Google 账号，读取反重力额度…」。'
  }
  if (u?.quotaStatus === 'logging-in') {
    return '正在浏览器中登录 Google 账号，完成后额度会自动出现…'
  }
  if (u?.quotaStatus === 'error') {
    return `读取 Antigravity 额度失败：${u.quotaError || '请查看日志'}`
  }
  return '还没有 Antigravity 额度数据。启动反重力后会自动读取，也可以写入 ~/.gemini/antigravity/whale/usage.json。'
}

function renderClaude() {
  const limits = sortedLimits(usage?.limits)
  bubbleTitle.textContent = 'Claude 额度'
  modelBar.classList.add('hidden')
  empty.textContent = emptyMessageFor(usage)
  empty.classList.toggle('hidden', limits.length > 0)
  updated.textContent = usage?.updatedAt ? agoText(usage.updatedAt) : ''

  // Remove any Antigravity group wrappers before updating flat rows
  for (const node of rows.querySelectorAll('.group')) node.remove()

  for (const limit of limits) {
    const key = `claude:${limit.kind}`
    let row = rows.querySelector(`.row[data-key="${key}"]`)
    if (!row) {
      row = createRowElement(key, limit, null)
      rows.appendChild(row)
    }
    updateRowElement(row, key, limit)
  }
  for (const row of rows.querySelectorAll(':scope > .row')) {
    if (!limits.some(l => `claude:${l.kind}` === row.dataset.key)) row.remove()
  }

  // Pills under the pet: 5h (blue) + 7d (purple)
  const pillNodes = []
  for (const kind of ['five_hour', 'seven_day']) {
    const limit = limits.find(l => l.kind === kind)
    if (!limit) continue
    const percent = Math.round(effectivePercent(limit))
    const pill = document.createElement('span')
    pill.dataset.kind = kind
    pill.className = `pill ${level(percent)}`
    pill.textContent = `${percent}%`
    pill.title = `${LABELS[kind]}：${percent}%`
    pillNodes.push(pill)
  }
  badges.replaceChildren(...pillNodes)
}

function renderAntigravity() {
  const groups = Array.isArray(usage?.groups) ? usage.groups : []

  bubbleTitle.textContent = 'Antigravity 额度'
  updated.textContent = usage?.updatedAt ? agoText(usage.updatedAt) : ''

  if (usage?.activeModel || (usage?.overrideGroup && usage.overrideGroup !== 'auto')) {
    const parts = []
    if (usage.activeModel) parts.push(`模型：${usage.activeModel}`)
    if (usage.overrideGroup && usage.overrideGroup !== 'auto') parts.push(`已固定：${usage.activeGroupLabel || usage.overrideGroup}`)
    modelBar.textContent = parts.join(' · ')
    modelBar.title = modelBar.textContent
    modelBar.classList.remove('hidden')
  } else {
    modelBar.classList.add('hidden')
  }

  const nodes = []
  for (const group of groups) {
    const card = document.createElement('div')
    card.className = `group${group.active ? ' active' : ''}`
    card.dataset.group = group.id
    if (group.color) card.dataset.color = group.color

    const head = document.createElement('div')
    head.className = 'group-head'
    const locked = usage?.overrideGroup === group.id
    head.title = locked ? '点此恢复按模型自动切换' : '点此固定查看该分组额度'
    head.append(el('span', '', group.label || group.id))
    if (group.active) {
      head.append(el('span', 'group-tag', locked ? '已固定' : '当前'))
    }
    head.addEventListener('click', e => {
      e.stopPropagation()
      window.whale.selectGroup(locked ? 'auto' : group.id)
    })
    card.appendChild(head)

    for (const limit of sortedLimits(group.limits)) {
      const key = `antigravity:${group.id}:${limit.kind}`
      const row = createRowElement(key, limit, group.color, true)
      updateRowElement(row, key, limit, null, true)
      card.appendChild(row)
    }
    nodes.push(card)
  }

  rows.replaceChildren(...nodes)

  const isEmpty = nodes.length === 0
  if (isEmpty) empty.textContent = emptyMessageFor(usage)
  empty.classList.toggle('hidden', !isEmpty)

  // Pills under the pet: active model's quota group
  const activeLimits = sortedLimits(usage?.limits).slice(0, 2)
  const quotaPills = activeLimits.map((limit, idx) => {
    const percent = Math.round(effectivePercent(limit))
    const pill = document.createElement('span')
    pill.dataset.kind = limit.kind
    if (limit.color) pill.dataset.color = limit.color
    pill.className = `pill ${level(percent)}`
    const prefix = idx === 0 && limit.shortLabel ? `${limit.shortLabel} ` : ''
    pill.textContent = `${prefix}${percent}%`
    const winLabel = limit.label || LABELS[limit.kind] || limit.kind
    pill.title = `${limit.groupLabel || ''} ${winLabel}：${percent}%`.trim()
    return pill
  })
  badges.replaceChildren(...quotaPills)
}

function render() {
  if (hostOf(usage) === 'antigravity') renderAntigravity()
  else renderClaude()
}

// ---------- bubble ----------

function showBubble({ pin = false } = {}) {
  hideNote({ dismiss: true })
  render()
  bubble.classList.remove('hidden')
  clearTimeout(hideTimer)
  pinned = pin
  if (!pin) hideTimer = setTimeout(hideBubble, AUTO_HIDE_MS)
}

function hideBubble() {
  bubble.classList.add('hidden')
  pinned = false
}

function alertEntries(u) {
  if (!u) return []
  if (hostOf(u) === 'antigravity') {
    const out = []
    for (const g of u.groups || []) {
      for (const limit of g.limits || []) {
        out.push({ key: `antigravity:${g.id}:${limit.kind}`, limit })
      }
    }
    return out
  }
  return sortedLimits(u.limits).map(limit => ({ key: `claude:${limit.kind}`, limit }))
}

// Pops the bubble once when a window first crosses 80% or 95%.
function checkAlerts() {
  const host = hostOf(usage)
  const entries = alertEntries(usage)
  if (!initializedHosts.has(host)) {
    if (entries.length > 0) initializedHosts.add(host)
    for (const { key, limit } of entries) {
      lastAlertLevel[key] = ALERT_AT.filter(a => effectivePercent(limit) >= a).pop() ?? 0
    }
    return
  }
  for (const { key, limit } of entries) {
    const percent = effectivePercent(limit)
    const reached = ALERT_AT.filter(a => percent >= a).pop() ?? 0
    const before = lastAlertLevel[key]
    lastAlertLevel[key] = reached
    if (before !== undefined && reached > before) {
      showBubble()
      bounce()
    }
  }
}

// ---------- sound ----------

let audio = null
function pop(high) {
  if (!soundOn) return
  audio ??= new AudioContext()
  const t = audio.currentTime
  const osc = audio.createOscillator()
  const gain = audio.createGain()
  osc.type = 'sine'
  osc.frequency.setValueAtTime(high ? 720 : 520, t)
  osc.frequency.exponentialRampToValueAtTime(high ? 1100 : 260, t + 0.09)
  gain.gain.setValueAtTime(0.0001, t)
  gain.gain.exponentialRampToValueAtTime(0.18, t + 0.01)
  gain.gain.exponentialRampToValueAtTime(0.0001, t + 0.12)
  osc.connect(gain).connect(audio.destination)
  osc.start(t)
  osc.stop(t + 0.13)
}

// A tone for the reminders, starting `at` seconds from now
function tone(freq, at, length, type = 'sine', volume = 0.14) {
  const t = audio.currentTime + at
  const osc = audio.createOscillator()
  const gain = audio.createGain()
  osc.type = type
  osc.frequency.setValueAtTime(freq, t)
  gain.gain.setValueAtTime(0.0001, t)
  gain.gain.exponentialRampToValueAtTime(volume, t + 0.012)
  gain.gain.exponentialRampToValueAtTime(0.0001, t + length)
  osc.connect(gain).connect(audio.destination)
  osc.start(t)
  osc.stop(t + length + 0.02)
}

// 'done': two rising notes when a turn ends. 'wait': two short beeps and a higher one, to get attention.
function chime(kind) {
  if (!soundOn) return
  audio ??= new AudioContext()
  if (audio.state === 'suspended') audio.resume()
  if (kind === 'done') {
    tone(784, 0.02, 0.35)
    tone(1047, 0.14, 0.55)
  } else {
    tone(988, 0.02, 0.12, 'triangle')
    tone(988, 0.18, 0.12, 'triangle')
    tone(1319, 0.34, 0.3, 'triangle')
  }
}

function bounce() {
  pet.classList.remove('bounce')
  void pet.offsetWidth
  pet.classList.add('bounce')
}

// ---------- reminders ----------

let noteKind = null // 'wait' or 'turn' while the note shows
let noteTimer = null
let noteLeft = 0 // ms the note has left to show; 0 when it stays until answered
let noteDeadline = 0
let overNote = false
let dismissedWait = null // the wait the person closed; it stays closed until another one opens

function el(tag, className, text) {
  const node = document.createElement(tag)
  if (className) node.className = className
  if (text !== undefined) node.textContent = text
  return node
}

function showNote(kind, children, ms) {
  bubble.classList.add('hidden')
  pinned = false
  note.replaceChildren(...children)
  note.className = kind
  noteKind = kind
  clearTimeout(noteTimer)
  noteLeft = ms ?? 0
  if (noteLeft && !overNote) startNoteTimer()
}

function startNoteTimer() {
  noteDeadline = Date.now() + noteLeft
  noteTimer = setTimeout(hideNote, noteLeft)
}

// The pointer on the note holds it; leaving runs the rest of its time
function holdNote(over) {
  if (over === overNote) return
  overNote = over
  if (!noteKind || !noteLeft) return
  clearTimeout(noteTimer)
  if (over) noteLeft = Math.max(noteDeadline - Date.now(), 0)
  else startNoteTimer()
}

function hideNote({ dismiss = false } = {}) {
  if (dismiss && noteKind === 'wait') dismissedWait = note.dataset.key
  clearTimeout(noteTimer)
  note.className = 'hidden'
  noteKind = null
}

function waitLines(wait, others) {
  const name = wait.host === 'antigravity' ? 'Antigravity' : 'Claude'
  const [title, detail] =
    wait.kind === 'question' ? [`${name} 在等你回答问题`, '']
    : wait.tool === 'ExitPlanMode' ? [`${name} 在等你确认计划`, '']
    : [`${name} 在等你批准`, wait.tool ? `要用 ${wait.tool}` : '']
  const lines = [el('b', '', title)]
  if (detail) lines.push(el('span', 'muted', detail))
  if (others > 0) lines.push(el('span', 'muted', `还有 ${others} 个会话也在等你`))
  return lines
}

// Open waits from every session, newest last; `fresh` when one just opened.
function onWaits({ active, fresh }) {
  hasActiveWait = active.length > 0
  if (fresh) touchActivity()
  syncMotion()
  const wait = active[active.length - 1]
  if (!wait) {
    dismissedWait = null
    if (noteKind === 'wait') hideNote()
    return
  }
  const key = `${wait.host || 'claude'}:${wait.session}:${wait.since}`
  if (fresh) {
    chime('wait')
    bounce()
  }
  if (key === dismissedWait) return
  if (noteKind === 'wait' && note.dataset.key === key) return
  // An old wait does not cover the usage bubble the person opened
  if (!fresh && pinned && !bubble.classList.contains('hidden')) return
  note.dataset.key = key
  showNote('wait', waitLines(wait, active.length - 1))
}

// A finished turn that used at least 1% of a window
function onTurn(payload) {
  const deltas = payload?.deltas ? payload.deltas : payload
  if (!deltas) return
  chime('done')
  bounce()
  const totalDelta = Object.values(deltas).reduce((sum, v) => sum + (Number.isFinite(v) ? v : 0), 0)
  const now = Date.now()
  const activePlayedMs =
    oneShot && activeClip && !activeClip.ended && activeClip.source === 'oneShot' && activeClip.token === oneShot.token
      ? Math.max(0, now - activeClip.startedAt)
      : 0
  const reaction = chooseTurnReaction({
    totalDelta,
    currentOneShot: oneShot,
    now,
    activePlayedMs,
  })
  if (reaction) {
    const canReplaceEarly = Boolean(
      activeClip && !activeClip.ended && activeClip.source === 'oneShot' && activePlayedMs < 400,
    )
    triggerOneShot(reaction, { urgent: canReplaceEarly })
  }
  if (noteKind === 'wait') return // the wait matters more
  const children = [el('span', '', '回复完了，这轮用了')]
  const entries = Object.entries(deltas).filter(([, v]) => v > 0)
  entries.sort(([a], [b]) => {
    const ai = ORDER.indexOf(a.includes(':') ? a.split(':')[1] : a)
    const bi = ORDER.indexOf(b.includes(':') ? b.split(':')[1] : b)
    return (ai < 0 ? 99 : ai) - (bi < 0 ? 99 : bi)
  })
  for (const [rawKey, delta] of entries) {
    if (rawKey.includes(':')) {
      const [groupId, kind] = rawKey.split(':')
      const meta = GROUP_SHORT[groupId] || { label: groupId, color: 'gemini' }
      const chip = el('span', 'delta', `${meta.label} +${delta}%`)
      chip.dataset.kind = kind
      chip.dataset.color = meta.color
      chip.title = `${meta.label} ${LABELS[kind] || kind}`
      children.push(chip)
    } else {
      const chip = el('span', 'delta', `+${delta}%`)
      chip.dataset.kind = rawKey
      chip.title = LABELS[rawKey] ?? rawKey
      children.push(chip)
    }
  }
  showNote('turn', children, TURN_NOTE_MS)
}

note.addEventListener('click', () => hideNote({ dismiss: true }))

// ---------- pointer: click, press, drag ----------

let press = null

pet.addEventListener('pointerdown', e => {
  if (e.button !== 0) return
  pet.setPointerCapture(e.pointerId)
  press = { x: e.screenX, y: e.screenY, moved: false }
  pet.classList.add('pressed')
  pop(false)
})

pet.addEventListener('pointermove', e => {
  if (!press) return
  if (!press.moved && Math.hypot(e.screenX - press.x, e.screenY - press.y) > 4) {
    press.moved = true
    pet.classList.add('dragging')
    window.whale.dragStart()
    touchActivity()
    syncMotion()
  }
  if (press.moved) window.whale.dragMove()
})

function finishPress({ commit = false, click = false } = {}) {
  if (!press) return
  const wasMoved = press.moved
  press = null
  pet.classList.remove('pressed', 'dragging')
  if (wasMoved) {
    window.whale.dragEnd(commit)
    touchActivity()
    syncMotion()
  }
  pop(true)
  if (commit || click) bounce()
  if (click && !wasMoved) {
    handlePetClickReaction()
    if (bubble.classList.contains('hidden') || !pinned) showBubble({ pin: true })
    else hideBubble()
  }
}

pet.addEventListener('pointerup', () => finishPress({ commit: true, click: true }))
pet.addEventListener('pointercancel', () => finishPress({ commit: false, click: false }))
pet.addEventListener('dblclick', () => {
  if (!animatedSkin) return
  touchActivity()
  pokeTimestamps = []
  hideBubble()
  triggerOneShot('pout_turn', { urgent: true })
})
pet.addEventListener('mousemove', e => handlePetRubMove(e.clientX))
pet.addEventListener('mouseleave', () => {
  rubState.lastX = null
  rubState.lastDir = 0
  rubState.dist = 0
  rubState.reversals = 0
  rubState.since = 0
})

// Clicks on transparent parts of the window go through to the app underneath.
let overPet = false
document.addEventListener('mousemove', e => {
  const node = document.elementFromPoint(e.clientX, e.clientY)
  const over = Boolean(
    node &&
      (pet.contains(node) ||
        (!bubble.classList.contains('hidden') && bubble.contains(node)) ||
        (noteKind && note.contains(node))),
  )
  holdNote(Boolean(node && noteKind && note.contains(node)))
  if (over !== overPet || press) {
    overPet = over || Boolean(press)
    window.whale.mouseOverPet(overPet)
  }
})
document.addEventListener('mouseleave', () => {
  holdNote(false)
  if (press) return
  overPet = false
  window.whale.mouseOverPet(false)
})

bubble.addEventListener('click', hideBubble)

// Right-clicking the character opens the same menu as the tray icon.
pet.addEventListener('contextmenu', e => {
  e.preventDefault()
  window.whale.openMenu()
})

// Scrolling over the character makes it bigger or smaller.
pet.addEventListener('wheel', e => {
  e.preventDefault()
  window.whale.resizeStep(e.deltaY < 0 ? 1 : -1)
}, { passive: false })

// ---------- wiring ----------

window.whale.onConfig(config => {
  avatar.src = config.skinUrl
  soundOn = config.sound
  applyAnimatedConfig(config)
})

window.whale.onUsage(next => {
  usage = next
  render()
  checkAlerts()
  trackQuotaTransitions(next)
  syncMotion()
})

window.whale.onMotion(next => {
  motionState = next || { host: 'claude', activity: null, runningTaskCount: 0 }
  const act = motionState.activity
  const now = Date.now()
  if (motionState.runningTaskCount > 0 || (act && Number.isFinite(act.until) && act.until > now)) {
    touchActivity(now)
  }
  if (act && act.eventId && act.eventId !== lastHookEventId) {
    lastHookEventId = act.eventId
    const freshEvent = !Number.isFinite(act.until) || act.until > now
    if (freshEvent) {
      touchActivity(now)
      if (act.event === 'SessionStart') triggerOneShot('wave', { urgent: false })
      else if (act.event === 'Stop' && act.state === 'done') triggerOneShot('done', { urgent: false })
      else if (act.event === 'Stop' && act.state === 'proud') triggerOneShot('proud', { urgent: false })
    }
  }
  syncMotion(now)
})

window.whale.onVisible(visible => {
  const nextVisible = Boolean(visible)
  const now = Date.now()
  const returningFromHidden = nextVisible && !windowVisible
  if (!nextVisible && windowVisible) {
    hiddenAt = now
    pausedAt = now
  }
  windowVisible = nextVisible
  if (returningFromHidden && animatedSkin) {
    if (pausedAt > 0) {
      const pausedMs = Math.max(0, now - pausedAt)
      pausedAt = 0
      if (oneShot && Number.isFinite(oneShot.until)) oneShot.until += pausedMs
      if (ambientClip && Number.isFinite(ambientClip.until)) ambientClip.until += pausedMs
      if (nextAmbientAt > 0) nextAmbientAt += pausedMs
      if (activeClip && Number.isFinite(activeClip.startedAt)) activeClip.startedAt += pausedMs
    }
    const wasSleeping = playingActionId === 'sleeping' || now - lastInteractAt >= SLEEP_AFTER_MS
    const awayLongEnough = hiddenAt > 0 && now - hiddenAt >= RETURN_WAVE_AFTER_MS
    if (wasSleeping || awayLongEnough) {
      touchActivity(now)
      triggerOneShot('wave', { urgent: true })
      return
    }
    lastInteractAt = now
  }
  syncMotion(now)
})

window.whale.onShowBubble(() => showBubble({ pin: true }))
window.whale.onWaits(onWaits)
window.whale.onTurn(onTurn)

setInterval(render, 30000)
setInterval(() => syncMotion(), 1000)
