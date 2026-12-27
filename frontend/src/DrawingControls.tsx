import { useState } from 'react'
import {
  DEFAULT_FIB_LEVELS,
  DEFAULT_GANN_PRICE_LEVELS,
  DEFAULT_GANN_TIME_LEVELS,
  type Drawing,
  type DrawingStyle,
  type LineStyle,
  type RatioLevel,
} from './chart/types'
import type { Side } from './api'

export interface PositionOrderPrefill {
  side: Side
  entryPrice: number
  tpPrice: number | null
  slPrice: number | null
}

export interface DrawingControlsProps {
  drawing: Drawing
  onStyleChange: (id: string, style: DrawingStyle, immediate?: boolean) => void
  onDuplicate: (drawing: Drawing) => void
  onDelete: (id: string) => void
  onPlaceOrderFromDrawing?: (prefill: PositionOrderPrefill) => void
}

const SWATCHES = ['#f0be52', '#36c79a', '#e2805a', '#3d93cc', '#e9f3dc', '#9c7cd6', '#a9c3c5'] as const
const WIDTHS = [1, 2, 3, 4] as const
const LINE_STYLES: readonly { value: LineStyle; label: string }[] = [
  { value: 'solid', label: 'Solid' },
  { value: 'dashed', label: 'Dashed' },
  { value: 'dotted', label: 'Dotted' },
]

function hasFill(tool: Drawing['tool']): boolean {
  return (
    tool === 'rectangle' ||
    tool === 'fibonacci' ||
    tool === 'gann_box' ||
    tool === 'long_position' ||
    tool === 'short_position'
  )
}

function isPositionTool(tool: Drawing['tool']): tool is 'long_position' | 'short_position' {
  return tool === 'long_position' || tool === 'short_position'
}

function supportsExtend(tool: Drawing['tool']): boolean {
  return (
    tool === 'trend' ||
    tool === 'ray' ||
    tool === 'extended' ||
    tool === 'rectangle' ||
    tool === 'fibonacci'
  )
}

export function DrawingControls({
  drawing,
  onStyleChange,
  onDuplicate,
  onDelete,
  onPlaceOrderFromDrawing,
}: DrawingControlsProps) {
  const [settingsOpen, setSettingsOpen] = useState(false)
  const [gannTab, setGannTab] = useState<'price' | 'time'>('price')
  const { style, tool } = drawing

  const patchStyle = (patch: Partial<DrawingStyle>, immediate = false) => {
    onStyleChange(drawing.id, { ...style, ...patch }, immediate)
  }

  const handlePlaceOrder = () => {
    if (!isPositionTool(tool) || !onPlaceOrderFromDrawing || drawing.points.length < 3) return
    const side: Side = tool === 'long_position' ? 'long' : 'short'
    const entryPrice = drawing.points[0].price
    const tpPrice = drawing.points[1].price
    const slPrice = drawing.points[2].price
    onPlaceOrderFromDrawing({
      side,
      entryPrice,
      tpPrice: tpPrice > 0 ? tpPrice : null,
      slPrice: slPrice > 0 ? slPrice : null,
    })
  }

  return (
    <div className="draw-controls-wrap" onPointerDown={(e) => e.stopPropagation()}>
      <div className="draw-style-bar" role="toolbar" aria-label="Selected drawing style">
        <label className="style-color-btn" title="Stroke color">
          <span className="color-dot" style={{ background: style.strokeColor }} />
          <input
            type="color"
            value={style.strokeColor}
            aria-label="Stroke color"
            onChange={(e) => patchStyle({ strokeColor: e.target.value })}
          />
        </label>

        {hasFill(tool) && !isPositionTool(tool) && (
          <label className="style-color-btn" title="Fill color">
            <span
              className="color-dot color-dot-fill"
              style={{ background: style.fillColor, opacity: Math.max(0.35, style.fillOpacity) }}
            />
            <input
              type="color"
              value={style.fillColor}
              aria-label="Fill color"
              onChange={(e) => patchStyle({ fillColor: e.target.value })}
            />
          </label>
        )}

        <div className="style-swatches" aria-label="Color presets">
          {SWATCHES.map((hex) => (
            <button
              key={hex}
              type="button"
              className="swatch-dot"
              data-active={style.strokeColor.toLowerCase() === hex}
              style={{ background: hex }}
              aria-label={`Set color ${hex}`}
              onClick={() => patchStyle({ strokeColor: hex }, true)}
            />
          ))}
        </div>

        <span className="style-sep" aria-hidden="true" />

        <div className="style-group" aria-label="Stroke width">
          {WIDTHS.map((w) => (
            <button
              key={w}
              type="button"
              className="style-chip"
              data-active={Math.round(style.strokeWidth) === w}
              title={`Width ${w}px`}
              onClick={() => patchStyle({ strokeWidth: w }, true)}
            >
              {w}px
            </button>
          ))}
        </div>

        <select
          className="style-select"
          aria-label="Line style"
          value={style.lineStyle}
          onChange={(e) => patchStyle({ lineStyle: e.target.value as LineStyle }, true)}
        >
          {LINE_STYLES.map((opt) => (
            <option key={opt.value} value={opt.value}>
              {opt.label}
            </option>
          ))}
        </select>

        {hasFill(tool) && !isPositionTool(tool) && (
          <label className="style-opacity" title="Fill opacity">
            <span>Fill</span>
            <input
              type="range"
              min={0}
              max={60}
              step={2}
              value={Math.round(style.fillOpacity * 100)}
              onChange={(e) => patchStyle({ fillOpacity: Number(e.target.value) / 100 })}
            />
          </label>
        )}

        <span className="style-sep" aria-hidden="true" />

        {isPositionTool(tool) && onPlaceOrderFromDrawing && (
          <button
            type="button"
            className="style-action style-action-order"
            onClick={handlePlaceOrder}
            title="Load entry, TP, and SL into Trade Desk"
          >
            Place Order
          </button>
        )}

        <button
          type="button"
          className="style-action"
          data-active={settingsOpen}
          aria-expanded={settingsOpen}
          title="Drawing settings"
          onClick={() => setSettingsOpen((open) => !open)}
        >
          ⚙
        </button>

        <button
          type="button"
          className="style-action"
          data-active={Boolean(style.locked)}
          title={style.locked ? 'Unlock drawing' : 'Lock drawing'}
          onClick={() => patchStyle({ locked: !style.locked }, true)}
        >
          {style.locked ? 'Locked' : 'Lock'}
        </button>

        <button
          type="button"
          className="style-action"
          title="Hide drawing"
          onClick={() => patchStyle({ hidden: !style.hidden }, true)}
        >
          {style.hidden ? 'Show' : 'Hide'}
        </button>

        <button
          type="button"
          className="style-action"
          title="Duplicate drawing"
          onClick={() => onDuplicate(drawing)}
        >
          Copy
        </button>

        <button
          type="button"
          className="style-action style-action-danger"
          disabled={Boolean(style.locked)}
          title={style.locked ? 'Unlock before deleting' : 'Delete drawing (Del)'}
          onClick={() => onDelete(drawing.id)}
        >
          Del
        </button>
      </div>

      {settingsOpen && (
        <div className="draw-settings-pop" role="dialog" aria-label="Drawing settings">
          <div className="pop-head">
            <h3>{formatToolName(tool)} settings</h3>
            <button type="button" className="pop-close" onClick={() => setSettingsOpen(false)}>
              ×
            </button>
          </div>

          <label className="pop-field">
            <span>Label</span>
            <input
              type="text"
              value={style.label}
              maxLength={80}
              placeholder="Optional annotation"
              onChange={(e) => patchStyle({ label: e.target.value })}
            />
          </label>

          <div className="pop-checks">
            {supportsExtend(tool) && (
              <>
                <label>
                  <input
                    type="checkbox"
                    checked={style.extendLeft}
                    onChange={(e) => patchStyle({ extendLeft: e.target.checked }, true)}
                  />
                  <span>Extend left</span>
                </label>
                <label>
                  <input
                    type="checkbox"
                    checked={style.extendRight}
                    onChange={(e) => patchStyle({ extendRight: e.target.checked }, true)}
                  />
                  <span>Extend right</span>
                </label>
              </>
            )}

            {tool === 'rectangle' && (
              <label>
                <input
                  type="checkbox"
                  checked={style.showMidline}
                  onChange={(e) => patchStyle({ showMidline: e.target.checked }, true)}
                />
                <span>Show midline</span>
              </label>
            )}

            {tool === 'path' && (
              <label>
                <input
                  type="checkbox"
                  checked={style.endArrow}
                  onChange={(e) => patchStyle({ endArrow: e.target.checked }, true)}
                />
                <span>End arrowhead</span>
              </label>
            )}

            <label>
              <input
                type="checkbox"
                checked={style.showLabels}
                onChange={(e) => patchStyle({ showLabels: e.target.checked }, true)}
              />
              <span>Show labels</span>
            </label>

            <label>
              <input
                type="checkbox"
                checked={style.showPrices}
                onChange={(e) => patchStyle({ showPrices: e.target.checked }, true)}
              />
              <span>Show prices</span>
            </label>

            {(tool === 'fibonacci' || tool === 'gann_box') && (
              <label>
                <input
                  type="checkbox"
                  checked={style.reverse}
                  onChange={(e) => patchStyle({ reverse: e.target.checked }, true)}
                />
                <span>Reverse levels</span>
              </label>
            )}

            {tool === 'gann_box' && (
              <label>
                <input
                  type="checkbox"
                  checked={style.showDiagonals}
                  onChange={(e) => patchStyle({ showDiagonals: e.target.checked }, true)}
                />
                <span>Show diagonals</span>
              </label>
            )}
          </div>

          {isPositionTool(tool) && (
            <div className="pop-zones">
              <div className="pop-zone-row">
                <span>Profit zone</span>
                <input
                  type="color"
                  value={style.profitColor}
                  aria-label="Profit zone color"
                  onChange={(e) => patchStyle({ profitColor: e.target.value })}
                />
                <input
                  type="range"
                  min={5}
                  max={60}
                  step={1}
                  value={Math.round(style.profitOpacity * 100)}
                  aria-label="Profit zone opacity"
                  onChange={(e) => patchStyle({ profitOpacity: Number(e.target.value) / 100 })}
                />
                <span className="mono">{Math.round(style.profitOpacity * 100)}%</span>
              </div>
              <div className="pop-zone-row">
                <span>Stop zone</span>
                <input
                  type="color"
                  value={style.stopColor}
                  aria-label="Stop zone color"
                  onChange={(e) => patchStyle({ stopColor: e.target.value })}
                />
                <input
                  type="range"
                  min={5}
                  max={60}
                  step={1}
                  value={Math.round(style.stopOpacity * 100)}
                  aria-label="Stop zone opacity"
                  onChange={(e) => patchStyle({ stopOpacity: Number(e.target.value) / 100 })}
                />
                <span className="mono">{Math.round(style.stopOpacity * 100)}%</span>
              </div>
            </div>
          )}

          {tool === 'fibonacci' && (
            <LevelsEditor
              title="Fibonacci levels"
              levels={style.levels ?? [...DEFAULT_FIB_LEVELS]}
              onChange={(levels, immediate) => patchStyle({ levels }, immediate)}
              onReset={() =>
                patchStyle({ levels: DEFAULT_FIB_LEVELS.map((l) => ({ ...l })) }, true)
              }
            />
          )}

          {tool === 'gann_box' && (
            <div className="pop-gann">
              <div className="pop-gann-tabs">
                <button
                  type="button"
                  data-active={gannTab === 'price'}
                  onClick={() => setGannTab('price')}
                >
                  Price levels
                </button>
                <button
                  type="button"
                  data-active={gannTab === 'time'}
                  onClick={() => setGannTab('time')}
                >
                  Time levels
                </button>
              </div>
              {gannTab === 'price' ? (
                <LevelsEditor
                  title="Price levels"
                  levels={style.priceLevels ?? [...DEFAULT_GANN_PRICE_LEVELS]}
                  onChange={(priceLevels, immediate) => patchStyle({ priceLevels }, immediate)}
                  onReset={() =>
                    patchStyle(
                      { priceLevels: DEFAULT_GANN_PRICE_LEVELS.map((l) => ({ ...l })) },
                      true,
                    )
                  }
                />
              ) : (
                <LevelsEditor
                  title="Time levels"
                  levels={style.timeLevels ?? [...DEFAULT_GANN_TIME_LEVELS]}
                  onChange={(timeLevels, immediate) => patchStyle({ timeLevels }, immediate)}
                  onReset={() =>
                    patchStyle(
                      { timeLevels: DEFAULT_GANN_TIME_LEVELS.map((l) => ({ ...l })) },
                      true,
                    )
                  }
                />
              )}
            </div>
          )}
        </div>
      )}
    </div>
  )
}

function LevelsEditor({
  title,
  levels,
  onChange,
  onReset,
}: {
  title: string
  levels: RatioLevel[]
  onChange: (next: RatioLevel[], immediate?: boolean) => void
  onReset: () => void
}) {
  const updateAt = (index: number, patch: Partial<RatioLevel>, immediate = false) => {
    const next = levels.map((lvl, i) => (i === index ? { ...lvl, ...patch } : lvl))
    onChange(next, immediate)
  }

  const removeAt = (index: number) => {
    onChange(
      levels.filter((_, i) => i !== index),
      true,
    )
  }

  const addLevel = () => {
    const lastVal = levels.length > 0 ? levels[levels.length - 1].value : 0
    const nextVal = Number((lastVal + 0.25).toFixed(3))
    onChange([...levels, { value: nextVal, color: '#a9c3c5', enabled: true }], true)
  }

  return (
    <div className="levels-editor">
      <div className="levels-head">
        <span>{title}</span>
        <div>
          <button type="button" className="mini-btn" onClick={addLevel}>
            + Add
          </button>
          <button type="button" className="mini-btn" onClick={onReset}>
            Reset defaults
          </button>
        </div>
      </div>
      <div className="levels-rows">
        {levels.map((lvl, idx) => (
          <div key={idx} className="level-row">
            <input
              type="checkbox"
              checked={lvl.enabled}
              aria-label={`Enable level ${lvl.value}`}
              onChange={(e) => updateAt(idx, { enabled: e.target.checked }, true)}
            />
            <input
              type="number"
              step="0.001"
              value={lvl.value}
              aria-label={`Ratio value ${idx + 1}`}
              onChange={(e) => {
                const parsed = Number(e.target.value)
                if (Number.isFinite(parsed)) updateAt(idx, { value: parsed })
              }}
            />
            <input
              type="color"
              value={lvl.color}
              aria-label={`Level ${lvl.value} color`}
              onChange={(e) => updateAt(idx, { color: e.target.value })}
            />
            <button
              type="button"
              className="level-del"
              aria-label={`Remove level ${lvl.value}`}
              onClick={() => removeAt(idx)}
            >
              ×
            </button>
          </div>
        ))}
      </div>
    </div>
  )
}

function formatToolName(tool: Drawing['tool']): string {
  switch (tool) {
    case 'trend':
      return 'Trendline'
    case 'ray':
      return 'Ray'
    case 'extended':
      return 'Extended line'
    case 'horizontal':
      return 'Horizontal line'
    case 'vertical':
      return 'Vertical line'
    case 'rectangle':
      return 'Rectangle'
    case 'fibonacci':
      return 'Fibonacci'
    case 'gann_box':
      return 'Gann box'
    case 'path':
      return 'Path'
    case 'long_position':
      return 'Long position'
    case 'short_position':
      return 'Short position'
  }
}
