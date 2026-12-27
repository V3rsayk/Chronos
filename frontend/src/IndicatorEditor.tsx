import { useRef, useState } from 'react'
import { runIndicatorScript, saveIndicatorScript } from './chart/indicatorScript'

export function IndicatorEditor({ script, onApply }: {
  script: string
  onApply: (script: string) => void
}) {
  const dialog = useRef<HTMLDialogElement>(null)
  const [draft, setDraft] = useState('')
  const [error, setError] = useState('')

  function apply() {
    try {
      runIndicatorScript(draft, [])
      saveIndicatorScript(draft)
      onApply(draft)
      dialog.current?.close()
    } catch (problem) {
      setError((problem as Error).message)
    }
  }

  return (
    <>
      <button type="button" className="top-btn" aria-haspopup="dialog" onClick={() => {
        setDraft(script)
        setError('')
        dialog.current?.showModal()
      }}>
        Indicators
      </button>
      <dialog ref={dialog} className="confirm indicator-editor" aria-labelledby="indicator-editor-title">
        <h2 id="indicator-editor-title">Indicator script</h2>
        <label htmlFor="indicator-source">Use open, high, low, close, sma and ema. Add a plot for each line.</label>
        <textarea
          id="indicator-source"
          rows={8}
          maxLength={2000}
          spellCheck={false}
          placeholder={'fast = ema(close, 9)\nplot(fast)\nplot(sma(close, 20))'}
          value={draft}
          onChange={(event) => {
            setDraft(event.target.value)
            setError('')
          }}
        />
        {error && <p role="alert">{error}</p>}
        <div>
          <button type="button" className="button primary" onClick={apply}>Apply</button>
          <button type="button" className="button" onClick={() => dialog.current?.close()}>Cancel</button>
        </div>
      </dialog>
    </>
  )
}
