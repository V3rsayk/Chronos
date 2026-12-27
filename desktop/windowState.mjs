import fs from 'node:fs'
import path from 'node:path'

export const DEFAULT_WINDOW_STATE = Object.freeze({
  width: 1440,
  height: 900,
  isMaximized: false,
})

export const MIN_WINDOW_WIDTH = 1024
export const MIN_WINDOW_HEIGHT = 680

const MIN_VISIBLE_X = 80
const MIN_VISIBLE_Y = 40
const TOP_FRAME_TOLERANCE = 16

function intersectsDisplay(bounds, display) {
  const area = display?.workArea ?? display?.bounds
  if (!area) return false

  const overlapX =
    Math.min(bounds.x + bounds.width, area.x + area.width) - Math.max(bounds.x, area.x)
  const overlapY =
    Math.min(bounds.y + bounds.height, area.y + area.height) - Math.max(bounds.y, area.y)

  const requiredX = Math.min(MIN_VISIBLE_X, area.width)
  const requiredY = Math.min(MIN_VISIBLE_Y, area.height)
  const topVisible =
    bounds.y >= area.y - TOP_FRAME_TOLERANCE && bounds.y <= area.y + area.height - requiredY

  return overlapX >= requiredX && overlapY >= requiredY && topVisible
}

export function sanitizeWindowBounds(saved, displays = []) {
  if (!saved || typeof saved !== 'object') {
    return { ...DEFAULT_WINDOW_STATE }
  }

  const rawWidth = Number.isFinite(saved.width) ? saved.width : DEFAULT_WINDOW_STATE.width
  const rawHeight = Number.isFinite(saved.height) ? saved.height : DEFAULT_WINDOW_STATE.height
  const width = Math.max(MIN_WINDOW_WIDTH, Math.round(rawWidth))
  const height = Math.max(MIN_WINDOW_HEIGHT, Math.round(rawHeight))
  const isMaximized = Boolean(saved.isMaximized)

  if (Number.isFinite(saved.x) && Number.isFinite(saved.y) && Array.isArray(displays)) {
    const candidate = { x: Math.round(saved.x), y: Math.round(saved.y), width, height }
    if (displays.some((display) => intersectsDisplay(candidate, display))) {
      return { ...candidate, isMaximized }
    }
  }

  return { width, height, isMaximized }
}

export function loadWindowState(filePath, displays = []) {
  if (!filePath) return { ...DEFAULT_WINDOW_STATE }
  try {
    const raw = fs.readFileSync(filePath, 'utf8')
    const parsed = JSON.parse(raw)
    return sanitizeWindowBounds(parsed, displays)
  } catch {
    return { ...DEFAULT_WINDOW_STATE }
  }
}

export function saveWindowState(filePath, state) {
  if (!filePath || !state || typeof state !== 'object') return

  const payload = {
    width: Math.max(
      MIN_WINDOW_WIDTH,
      Math.round(Number.isFinite(state.width) ? state.width : DEFAULT_WINDOW_STATE.width),
    ),
    height: Math.max(
      MIN_WINDOW_HEIGHT,
      Math.round(Number.isFinite(state.height) ? state.height : DEFAULT_WINDOW_STATE.height),
    ),
    isMaximized: Boolean(state.isMaximized),
  }

  if (Number.isFinite(state.x) && Number.isFinite(state.y)) {
    payload.x = Math.round(state.x)
    payload.y = Math.round(state.y)
  }

  fs.mkdirSync(path.dirname(filePath), { recursive: true })
  const tempPath = `${filePath}.tmp`
  fs.writeFileSync(tempPath, `${JSON.stringify(payload, null, 2)}\n`, 'utf8')
  fs.renameSync(tempPath, filePath)
}
