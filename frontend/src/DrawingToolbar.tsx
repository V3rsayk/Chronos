import { useEffect, useRef, useState } from 'react'
import type { DrawingTool } from './chart/types'

export interface DrawingToolbarProps {
  activeTool: DrawingTool
  onSelectTool: (tool: DrawingTool) => void
  magnetEnabled: boolean
  onToggleMagnet: () => void
  canUndo: boolean
  canRedo: boolean
  onUndo: () => void
  onRedo: () => void
  hideDrawings: boolean
  onToggleHideDrawings: () => void
  drawingCount: number
  onClearDrawings: () => void
}

const LINE_TOOLS: readonly { tool: DrawingTool; label: string; shortcut?: string }[] = [
  { tool: 'trend', label: 'Trendline', shortcut: 'T' },
  { tool: 'ray', label: 'Ray' },
  { tool: 'extended', label: 'Extended line' },
  { tool: 'horizontal', label: 'Horizontal line', shortcut: 'H' },
  { tool: 'vertical', label: 'Vertical line' },
]

function isLineGroupTool(tool: DrawingTool): boolean {
  return tool === 'trend' || tool === 'ray' || tool === 'extended' || tool === 'vertical'
}

function ToolIcon({ kind }: { kind: string }) {
  switch (kind) {
    case 'cursor':
      return (
        <svg viewBox="0 0 20 20" aria-hidden="true">
          <path d="M4.5 3L15 10.5L10.3 11.4L12.6 16.2L10.4 17.2L8.1 12.4L4.5 15.2Z" fill="currentColor" />
        </svg>
      )
    case 'trend':
      return (
        <svg viewBox="0 0 20 20" aria-hidden="true">
          <line x1="4" y1="15.5" x2="16" y2="4.5" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" />
          <circle cx="4" cy="15.5" r="2" fill="currentColor" />
          <circle cx="16" cy="4.5" r="2" fill="currentColor" />
        </svg>
      )
    case 'ray':
      return (
        <svg viewBox="0 0 20 20" aria-hidden="true">
          <line x1="4" y1="15.5" x2="17" y2="3.5" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" />
          <circle cx="4" cy="15.5" r="2" fill="currentColor" />
          <circle cx="11" cy="9" r="1.8" fill="currentColor" />
        </svg>
      )
    case 'extended':
      return (
        <svg viewBox="0 0 20 20" aria-hidden="true">
          <line x1="2.5" y1="16.5" x2="17.5" y2="3.5" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" />
          <circle cx="7" cy="12.6" r="1.8" fill="currentColor" />
          <circle cx="13" cy="7.4" r="1.8" fill="currentColor" />
        </svg>
      )
    case 'horizontal':
      return (
        <svg viewBox="0 0 20 20" aria-hidden="true">
          <line x1="2.5" y1="10" x2="17.5" y2="10" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" />
          <circle cx="10" cy="10" r="2.1" fill="currentColor" />
        </svg>
      )
    case 'vertical':
      return (
        <svg viewBox="0 0 20 20" aria-hidden="true">
          <line x1="10" y1="2.5" x2="10" y2="17.5" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" />
          <circle cx="10" cy="10" r="2.1" fill="currentColor" />
        </svg>
      )
    case 'rectangle':
      return (
        <svg viewBox="0 0 20 20" aria-hidden="true">
          <rect x="3.5" y="5" width="13" height="10" rx="1.5" fill="currentColor" fillOpacity="0.16" stroke="currentColor" strokeWidth="1.5" />
          <circle cx="3.5" cy="5" r="1.6" fill="currentColor" />
          <circle cx="16.5" cy="15" r="1.6" fill="currentColor" />
        </svg>
      )
    case 'fibonacci':
      return (
        <svg viewBox="0 0 20 20" aria-hidden="true">
          <line x1="3" y1="4.5" x2="17" y2="4.5" stroke="currentColor" strokeWidth="1.4" />
          <line x1="3" y1="8.2" x2="17" y2="8.2" stroke="currentColor" strokeWidth="1.2" strokeOpacity="0.7" />
          <line x1="3" y1="11.8" x2="17" y2="11.8" stroke="currentColor" strokeWidth="1.2" strokeOpacity="0.7" />
          <line x1="3" y1="15.5" x2="17" y2="15.5" stroke="currentColor" strokeWidth="1.4" />
          <line x1="4" y1="15.5" x2="16" y2="4.5" stroke="currentColor" strokeWidth="1.2" strokeDasharray="2 2" />
        </svg>
      )
    case 'gann_box':
      return (
        <svg viewBox="0 0 20 20" aria-hidden="true">
          <rect x="3.5" y="3.5" width="13" height="13" fill="none" stroke="currentColor" strokeWidth="1.4" />
          <line x1="3.5" y1="10" x2="16.5" y2="10" stroke="currentColor" strokeWidth="1" strokeOpacity="0.7" />
          <line x1="10" y1="3.5" x2="10" y2="16.5" stroke="currentColor" strokeWidth="1" strokeOpacity="0.7" />
          <line x1="3.5" y1="16.5" x2="16.5" y2="3.5" stroke="currentColor" strokeWidth="1.2" />
        </svg>
      )
    case 'path':
      return (
        <svg viewBox="0 0 20 20" aria-hidden="true">
          <polyline
            points="3,14.5 7.5,8.5 11.5,12.5 16.5,5.5"
            fill="none"
            stroke="currentColor"
            strokeWidth="1.6"
            strokeLinecap="round"
            strokeLinejoin="round"
          />
          <polyline points="13.2,5.4 16.8,5.2 16.5,8.8" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" />
        </svg>
      )
    case 'long_position':
      return (
        <svg viewBox="0 0 20 20" aria-hidden="true">
          <rect x="3.5" y="3.5" width="13" height="7" fill="#36c79a" fillOpacity="0.34" stroke="#36c79a" strokeWidth="1.2" />
          <rect x="3.5" y="10.5" width="13" height="6" fill="#e2805a" fillOpacity="0.28" stroke="#e2805a" strokeWidth="1.2" />
          <line x1="3" y1="10.5" x2="17" y2="10.5" stroke="currentColor" strokeWidth="1.5" />
        </svg>
      )
    case 'short_position':
      return (
        <svg viewBox="0 0 20 20" aria-hidden="true">
          <rect x="3.5" y="3.5" width="13" height="6" fill="#e2805a" fillOpacity="0.3" stroke="#e2805a" strokeWidth="1.2" />
          <rect x="3.5" y="9.5" width="13" height="7" fill="#36c79a" fillOpacity="0.34" stroke="#36c79a" strokeWidth="1.2" />
          <line x1="3" y1="9.5" x2="17" y2="9.5" stroke="currentColor" strokeWidth="1.5" />
        </svg>
      )
    case 'magnet':
      return (
        <svg viewBox="0 0 20 20" aria-hidden="true">
          <path
            d="M5.5 4.5V10.5A4.5 4.5 0 0 0 14.5 10.5V4.5"
            fill="none"
            stroke="currentColor"
            strokeWidth="2.2"
            strokeLinecap="butt"
          />
          <line x1="4.4" y1="5.5" x2="6.6" y2="5.5" stroke="#f0be52" strokeWidth="2.2" />
          <line x1="13.4" y1="5.5" x2="15.6" y2="5.5" stroke="#f0be52" strokeWidth="2.2" />
        </svg>
      )
    case 'undo':
      return (
        <svg viewBox="0 0 20 20" aria-hidden="true">
          <path d="M6.5 6.5L3.5 9.5L6.5 12.5" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" />
          <path d="M4.5 9.5H12.5A4 4 0 0 1 12.5 16.5H10" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" />
        </svg>
      )
    case 'redo':
      return (
        <svg viewBox="0 0 20 20" aria-hidden="true">
          <path d="M13.5 6.5L16.5 9.5L13.5 12.5" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" />
          <path d="M15.5 9.5H7.5A4 4 0 0 0 7.5 16.5H10" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" />
        </svg>
      )
    case 'eye':
      return (
        <svg viewBox="0 0 20 20" aria-hidden="true">
          <path d="M2.5 10C4.3 6.6 7 5 10 5C13 5 15.7 6.6 17.5 10C15.7 13.4 13 15 10 15C7 15 4.3 13.4 2.5 10Z" fill="none" stroke="currentColor" strokeWidth="1.5" />
          <circle cx="10" cy="10" r="2.2" fill="currentColor" />
        </svg>
      )
    case 'eye-off':
      return (
        <svg viewBox="0 0 20 20" aria-hidden="true">
          <path d="M3 10C4.8 6.8 7.3 5.2 10 5.2C12.7 5.2 15.2 6.8 17 10C15.2 13.2 12.7 14.8 10 14.8C7.3 14.8 4.8 13.2 3 10Z" fill="none" stroke="currentColor" strokeWidth="1.4" strokeOpacity="0.6" />
          <line x1="3.5" y1="3.5" x2="16.5" y2="16.5" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" />
        </svg>
      )
    case 'trash':
      return (
        <svg viewBox="0 0 20 20" aria-hidden="true">
          <path d="M4.5 6H15.5M7.5 6V4.2H12.5V6M6 6L6.8 16H13.2L14 6" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" />
        </svg>
      )
    default:
      return null
  }
}

export function DrawingToolbar({
  activeTool,
  onSelectTool,
  magnetEnabled,
  onToggleMagnet,
  canUndo,
  canRedo,
  onUndo,
  onRedo,
  hideDrawings,
  onToggleHideDrawings,
  drawingCount,
  onClearDrawings,
}: DrawingToolbarProps) {
  const [lineFlyoutOpen, setLineFlyoutOpen] = useState(false)
  const [lastLineTool, setLastLineTool] = useState<DrawingTool>('trend')
  const [ctrlHeld, setCtrlHeld] = useState(false)
  const flyoutRef = useRef<HTMLDivElement>(null)

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Control') setCtrlHeld(true)
    }
    const onKeyUp = (event: KeyboardEvent) => {
      if (event.key === 'Control') setCtrlHeld(false)
    }
    const onBlur = () => setCtrlHeld(false)
    window.addEventListener('keydown', onKeyDown)
    window.addEventListener('keyup', onKeyUp)
    window.addEventListener('blur', onBlur)
    return () => {
      window.removeEventListener('keydown', onKeyDown)
      window.removeEventListener('keyup', onKeyUp)
      window.removeEventListener('blur', onBlur)
    }
  }, [])

  useEffect(() => {
    if (!lineFlyoutOpen) return
    const onPointerDown = (event: PointerEvent) => {
      if (flyoutRef.current && !flyoutRef.current.contains(event.target as Node)) {
        setLineFlyoutOpen(false)
      }
    }
    window.addEventListener('pointerdown', onPointerDown)
    return () => window.removeEventListener('pointerdown', onPointerDown)
  }, [lineFlyoutOpen])

  const displayedLineTool = isLineGroupTool(activeTool) ? activeTool : lastLineTool
  const magnetActive = magnetEnabled || ctrlHeld

  return (
    <aside className="draw-rail" aria-label="Drawing tools">
      <button
        type="button"
        className="rail-btn"
        data-active={activeTool === 'cursor'}
        title="Cursor (V)"
        aria-label="Cursor (V)"
        onClick={() => {
          setLineFlyoutOpen(false)
          onSelectTool('cursor')
        }}
      >
        <ToolIcon kind="cursor" />
      </button>

      <div className="rail-flyout-anchor" ref={flyoutRef}>
        <button
          type="button"
          className="rail-btn rail-btn-group"
          data-active={isLineGroupTool(activeTool)}
          title="Lines: Trendline (T), Ray, Extended, Vertical"
          aria-label="Lines menu"
          aria-expanded={lineFlyoutOpen}
          onClick={() => {
            if (isLineGroupTool(activeTool)) {
              setLineFlyoutOpen((open) => !open)
            } else {
              onSelectTool(displayedLineTool)
              setLineFlyoutOpen(false)
            }
          }}
          onContextMenu={(event) => {
            event.preventDefault()
            setLineFlyoutOpen((open) => !open)
          }}
        >
          <ToolIcon kind={displayedLineTool} />
          <span
            className="rail-caret"
            onClick={(event) => {
              event.stopPropagation()
              setLineFlyoutOpen((open) => !open)
            }}
          />
        </button>

        {lineFlyoutOpen && (
          <div className="rail-flyout" role="menu" aria-label="Line tools">
            {LINE_TOOLS.map(({ tool, label, shortcut }) => (
              <button
                key={tool}
                type="button"
                role="menuitem"
                className="rail-flyout-item"
                data-active={activeTool === tool}
                onClick={() => {
                  if (tool !== 'horizontal') setLastLineTool(tool)
                  onSelectTool(tool)
                  setLineFlyoutOpen(false)
                }}
              >
                <ToolIcon kind={tool} />
                <span>{label}</span>
                {shortcut && <kbd>{shortcut}</kbd>}
              </button>
            ))}
          </div>
        )}
      </div>

      <button
        type="button"
        className="rail-btn"
        data-active={activeTool === 'horizontal'}
        title="Horizontal line (H)"
        aria-label="Horizontal line (H)"
        onClick={() => {
          setLineFlyoutOpen(false)
          onSelectTool('horizontal')
        }}
      >
        <ToolIcon kind="horizontal" />
      </button>

      <button
        type="button"
        className="rail-btn"
        data-active={activeTool === 'rectangle'}
        title="Rectangle (R)"
        aria-label="Rectangle (R)"
        onClick={() => {
          setLineFlyoutOpen(false)
          onSelectTool('rectangle')
        }}
      >
        <ToolIcon kind="rectangle" />
      </button>

      <button
        type="button"
        className="rail-btn"
        data-active={activeTool === 'fibonacci'}
        title="Fibonacci retracement (F)"
        aria-label="Fibonacci retracement (F)"
        onClick={() => {
          setLineFlyoutOpen(false)
          onSelectTool('fibonacci')
        }}
      >
        <ToolIcon kind="fibonacci" />
      </button>

      <button
        type="button"
        className="rail-btn"
        data-active={activeTool === 'gann_box'}
        title="Gann box (G)"
        aria-label="Gann box (G)"
        onClick={() => {
          setLineFlyoutOpen(false)
          onSelectTool('gann_box')
        }}
      >
        <ToolIcon kind="gann_box" />
      </button>

      <button
        type="button"
        className="rail-btn"
        data-active={activeTool === 'path'}
        title="Path polyline (P) — double-click or Enter to finish"
        aria-label="Path (P)"
        onClick={() => {
          setLineFlyoutOpen(false)
          onSelectTool('path')
        }}
      >
        <ToolIcon kind="path" />
      </button>

      <button
        type="button"
        className="rail-btn"
        data-active={activeTool === 'long_position'}
        title="Long position tool (L)"
        aria-label="Long position (L)"
        onClick={() => {
          setLineFlyoutOpen(false)
          onSelectTool('long_position')
        }}
      >
        <ToolIcon kind="long_position" />
      </button>

      <button
        type="button"
        className="rail-btn"
        data-active={activeTool === 'short_position'}
        title="Short position tool (S)"
        aria-label="Short position (S)"
        onClick={() => {
          setLineFlyoutOpen(false)
          onSelectTool('short_position')
        }}
      >
        <ToolIcon kind="short_position" />
      </button>

      <span className="rail-divider" aria-hidden="true" />

      <button
        type="button"
        className="rail-btn rail-btn-magnet"
        data-active={magnetActive}
        aria-pressed={magnetEnabled}
        title={
          ctrlHeld && !magnetEnabled
            ? 'Wick magnet active (Ctrl held)'
            : 'Wick magnet snap (or hold Ctrl)'
        }
        aria-label="Wick magnet (Ctrl)"
        onClick={onToggleMagnet}
      >
        <ToolIcon kind="magnet" />
      </button>

      <button
        type="button"
        className="rail-btn"
        disabled={!canUndo}
        title="Undo drawing (Ctrl+Z)"
        aria-label="Undo drawing"
        onClick={onUndo}
      >
        <ToolIcon kind="undo" />
      </button>

      <button
        type="button"
        className="rail-btn"
        disabled={!canRedo}
        title="Redo drawing (Ctrl+Y)"
        aria-label="Redo drawing"
        onClick={onRedo}
      >
        <ToolIcon kind="redo" />
      </button>

      <button
        type="button"
        className="rail-btn"
        data-active={hideDrawings}
        aria-pressed={hideDrawings}
        title={hideDrawings ? 'Show all drawings' : 'Hide all drawings'}
        aria-label={hideDrawings ? 'Show all drawings' : 'Hide all drawings'}
        onClick={onToggleHideDrawings}
      >
        <ToolIcon kind={hideDrawings ? 'eye-off' : 'eye'} />
      </button>

      <button
        type="button"
        className="rail-btn rail-btn-danger"
        disabled={drawingCount === 0}
        title={`Clear all drawings on this market (${drawingCount})`}
        aria-label="Clear market drawings"
        onClick={onClearDrawings}
      >
        <ToolIcon kind="trash" />
      </button>
    </aside>
  )
}
