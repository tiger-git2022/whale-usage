// Finds the Claude or Antigravity desktop app's main window and reads its position and state.
// Uses plain Win32 calls through koffi, so no native module has to be compiled.

const koffi = require('koffi')

const user32 = koffi.load('user32.dll')
const kernel32 = koffi.load('kernel32.dll')
const dwmapi = koffi.load('dwmapi.dll')

const RECT = koffi.struct('RECT', { left: 'int32', top: 'int32', right: 'int32', bottom: 'int32' })

const FindWindowExW = user32.func('intptr __stdcall FindWindowExW(intptr parent, intptr after, str16 cls, str16 title)')
const GetWindowThreadProcessId = user32.func('uint32 __stdcall GetWindowThreadProcessId(intptr hwnd, _Out_ uint32 *pid)')
const IsWindow = user32.func('bool __stdcall IsWindow(intptr hwnd)')
const IsWindowVisible = user32.func('bool __stdcall IsWindowVisible(intptr hwnd)')
const IsIconic = user32.func('bool __stdcall IsIconic(intptr hwnd)')
const GetWindow = user32.func('intptr __stdcall GetWindow(intptr hwnd, uint32 cmd)')
const GetWindowRect = user32.func('bool __stdcall GetWindowRect(intptr hwnd, _Out_ RECT *rect)')
const GetForegroundWindow = user32.func('intptr __stdcall GetForegroundWindow()')
const GetWindowTextLengthW = user32.func('int __stdcall GetWindowTextLengthW(intptr hwnd)')
const GetClassNameW = user32.func('int __stdcall GetClassNameW(intptr hwnd, void *buf, int max)')
const GetWindowLongW = user32.func('int32 __stdcall GetWindowLongW(intptr hwnd, int32 index)')
const SetWindowLongW = user32.func('int32 __stdcall SetWindowLongW(intptr hwnd, int32 index, int32 value)')
const SetWindowPos = user32.func('bool __stdcall SetWindowPos(intptr hwnd, intptr after, int32 x, int32 y, int32 cx, int32 cy, uint32 flags)')

const OpenProcess = kernel32.func('intptr __stdcall OpenProcess(uint32 access, bool inherit, uint32 pid)')
const QueryFullProcessImageNameW = kernel32.func('bool __stdcall QueryFullProcessImageNameW(intptr proc, uint32 flags, void *buf, _Inout_ uint32 *size)')
const CloseHandle = kernel32.func('bool __stdcall CloseHandle(intptr h)')

const DwmGetWindowAttributeRect = dwmapi.func('int32 __stdcall DwmGetWindowAttribute(intptr hwnd, uint32 attr, _Out_ RECT *value, uint32 size)')
const DwmGetWindowAttributeInt = dwmapi.func('int32 __stdcall DwmGetWindowAttribute(intptr hwnd, uint32 attr, _Out_ int32 *value, uint32 size)')
const DwmSetWindowAttributeInt = dwmapi.func('int32 __stdcall DwmSetWindowAttribute(intptr hwnd, uint32 attr, int32 *value, uint32 size)')

const GW_OWNER = 4
const GWL_EXSTYLE = -20
const WS_EX_TOPMOST = 0x00000008
const WS_EX_TOOLWINDOW = 0x00000080
const WS_EX_APPWINDOW = 0x00040000
const HWND_TOPMOST = -1
const SWP_NOSIZE = 0x0001
const SWP_NOMOVE = 0x0002
const SWP_NOZORDER = 0x0004
const SWP_NOACTIVATE = 0x0010
const SWP_FRAMECHANGED = 0x0020
const PROCESS_QUERY_LIMITED_INFORMATION = 0x1000
const DWMWA_TRANSITIONS_FORCEDISABLED = 3
const DWMWA_EXTENDED_FRAME_BOUNDS = 9
const DWMWA_CLOAKED = 14
const DWMWA_WINDOW_CORNER_PREFERENCE = 33
const DWMWCP_ROUND = 2

const exeNameCache = new Map()

function processIdOf(hwnd) {
  const pid = [0]
  GetWindowThreadProcessId(hwnd, pid)
  return pid[0]
}

function exePathOf(pid) {
  if (exeNameCache.has(pid)) return exeNameCache.get(pid)
  let exePath = ''
  const proc = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, pid)
  if (proc) {
    const buf = Buffer.alloc(1024 * 2)
    const size = [1024]
    if (QueryFullProcessImageNameW(proc, 0, buf, size)) exePath = buf.toString('utf16le', 0, size[0] * 2)
    CloseHandle(proc)
  }
  exeNameCache.set(pid, exePath)
  return exePath
}

// Identifies supported Electron desktop apps from their executable path.
// Claude Code CLI is also named claude.exe under .local\bin, so exclude that path.
function hostOfExePath(exePath) {
  const lower = String(exePath || '').toLowerCase()
  if (lower.endsWith('\\claude.exe') && !lower.includes('\\.local\\bin\\')) return 'claude'
  if (lower.endsWith('\\antigravity.exe')) return 'antigravity'
  return null
}

function hostMatchesMode(host, mode) {
  if (!host) return false
  if (!mode || mode === 'auto') return true
  return host === mode
}

function hostOfPid(pid) {
  return hostOfExePath(exePathOf(pid))
}

function isCloaked(hwnd) {
  const value = [0]
  return DwmGetWindowAttributeInt(hwnd, DWMWA_CLOAKED, value, 4) === 0 && value[0] !== 0
}

function frameRect(hwnd) {
  const rect = {}
  if (DwmGetWindowAttributeRect(hwnd, DWMWA_EXTENDED_FRAME_BOUNDS, rect, 16) === 0) return rect
  GetWindowRect(hwnd, rect)
  return rect
}

// The whole window, invisible resize borders included: what UI Automation reports for it
function outerRect(hwnd) {
  const rect = {}
  return GetWindowRect(hwnd, rect) ? rect : null
}

function className(hwnd) {
  const buf = Buffer.alloc(256 * 2)
  const n = GetClassNameW(hwnd, buf, 256)
  return buf.toString('utf16le', 0, n * 2)
}

// A visible, unowned, titled desktop window of a supported host: a chat window, not a popup or menu.
function asTargetWindow(hwnd, mode = 'auto') {
  if (!hwnd || !IsWindowVisible(hwnd) || GetWindow(hwnd, GW_OWNER) || GetWindowTextLengthW(hwnd) === 0) return null
  if (className(hwnd) !== 'Chrome_WidgetWin_1') return null
  const pid = processIdOf(hwnd)
  const host = hostOfPid(pid)
  return hostMatchesMode(host, mode) ? { hwnd, pid, host } : null
}

// The largest matching desktop window, for when none is in front.
function findTargetWindow(mode = 'auto') {
  let best = null
  let bestArea = 0
  let hwnd = 0
  for (let i = 0; i < 500; i++) {
    hwnd = FindWindowExW(0, hwnd, 'Chrome_WidgetWin_1', null)
    if (!hwnd) break
    const candidate = asTargetWindow(hwnd, mode)
    if (!candidate) continue
    const r = frameRect(hwnd)
    const area = (r.right - r.left) * (r.bottom - r.top)
    if (area > bestArea) {
      best = candidate
      bestArea = area
    }
  }
  return best
}

// What the widget needs each tick: which host window to sit on, where it is, and whether
// it is on screen and in front. With several windows (Claude / Antigravity), the one in front wins.
function targetState(cached, ownPid, mode = 'auto') {
  const foreground = GetForegroundWindow()
  const foregroundPid = foreground ? processIdOf(foreground) : 0
  const inFront = asTargetWindow(foreground, mode)
  const stillThere =
    cached && hostMatchesMode(cached.host, mode) && IsWindow(cached.hwnd) && IsWindowVisible(cached.hwnd) ? cached : null
  const win = inFront ?? stillThere ?? findTargetWindow(mode)
  if (!win) return { window: null }
  const minimized = IsIconic(win.hwnd) || isCloaked(win.hwnd)
  const hostInFront = foregroundPid === win.pid
  return {
    window: win,
    rect: frameRect(win.hwnd),
    outerRect: outerRect(win.hwnd),
    minimized,
    hostInFront,
    claudeInFront: hostInFront,
    selfInFront: foregroundPid === ownPid,
  }
}

const findClaudeWindow = () => findTargetWindow('claude')
const claudeState = (cached, ownPid) => targetState(cached, ownPid, 'claude')

function hwndFromHandle(handleBuffer) {
  if (!handleBuffer || handleBuffer.length < 4) return 0
  return handleBuffer.length >= 8 ? Number(handleBuffer.readBigUInt64LE(0)) : handleBuffer.readUInt32LE(0)
}

function toolWindowExStyle(exStyle) {
  return (exStyle | WS_EX_TOOLWINDOW) & ~WS_EX_APPWINDOW
}

function isTopMostExStyle(exStyle) {
  return Boolean(exStyle & WS_EX_TOPMOST)
}

function isTopMost(handleBuffer) {
  const hwnd = hwndFromHandle(handleBuffer)
  if (!hwnd) return false
  return isTopMostExStyle(GetWindowLongW(hwnd, GWL_EXSTYLE))
}

// Re-asserts Win32 WS_EX_TOPMOST without activating or moving the window.
// On Windows, Electron's hide()/showInactive() cycle or ex-style updates can drop WS_EX_TOPMOST
// while Chromium's internal z-order cache still believes alwaysOnTop is active, leaving the pet
// hidden behind the host app window.
function ensureTopMost(handleBuffer, { force = false } = {}) {
  const hwnd = hwndFromHandle(handleBuffer)
  if (!hwnd) return false
  const alreadyTopMost = isTopMostExStyle(GetWindowLongW(hwnd, GWL_EXSTYLE))
  if (!force && alreadyTopMost) return false
  SetWindowPos(hwnd, HWND_TOPMOST, 0, 0, 0, 0, SWP_NOMOVE | SWP_NOSIZE | SWP_NOACTIVATE)
  return !alreadyTopMost
}

// Marks an overlay/menu window as a Win32 tool window and disables DWM transitions.
// Keeps it out of Alt+Tab and prevents Windows or third-party animation hooks (e.g. Windhawk's
// Windows Animations) from playing open/close/hide animations on it.
function makeToolWindow(handleBuffer) {
  const hwnd = hwndFromHandle(handleBuffer)
  if (!hwnd) return
  const current = GetWindowLongW(hwnd, GWL_EXSTYLE)
  const next = toolWindowExStyle(current)
  if (next !== current) {
    SetWindowLongW(hwnd, GWL_EXSTYLE, next)
    SetWindowPos(hwnd, 0, 0, 0, 0, 0, SWP_NOMOVE | SWP_NOSIZE | SWP_NOZORDER | SWP_NOACTIVATE | SWP_FRAMECHANGED)
  }
  DwmSetWindowAttributeInt(hwnd, DWMWA_TRANSITIONS_FORCEDISABLED, [1], 4)
}

// Windows 11 rounds the corners of a frameless window only when asked; Windows 10 ignores this.
function roundCorners(handleBuffer) {
  const hwnd = hwndFromHandle(handleBuffer)
  if (!hwnd) return
  DwmSetWindowAttributeInt(hwnd, DWMWA_WINDOW_CORNER_PREFERENCE, [DWMWCP_ROUND], 4)
}

module.exports = {
  targetState,
  findTargetWindow,
  claudeState,
  findClaudeWindow,
  hostOfExePath,
  roundCorners,
  makeToolWindow,
  toolWindowExStyle,
  isTopMostExStyle,
  isTopMost,
  ensureTopMost,
  WS_EX_TOPMOST,
  WS_EX_TOOLWINDOW,
  WS_EX_APPWINDOW,
}
