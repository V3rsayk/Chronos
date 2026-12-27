import type { Candle } from './types'

export type IndicatorSeries = readonly (number | null)[]

const STORAGE_KEY = 'chronos.indicatorScript'
const SOURCES = new Map([['open', 1], ['high', 2], ['low', 3], ['close', 4]] as const)
type Source = 'open' | 'high' | 'low' | 'close'

export function readIndicatorScript(): string {
  try {
    return localStorage.getItem(STORAGE_KEY) ?? ''
  } catch {
    return ''
  }
}

export function saveIndicatorScript(script: string): void {
  localStorage.setItem(STORAGE_KEY, script)
}

function average(values: IndicatorSeries, period: number, exponential: boolean): IndicatorSeries {
  const weight = 2 / (period + 1)
  let total = 0
  let count = 0
  let smoothed = 0
  return values.map((value, index) => {
    if (value === null) return null
    count++
    if (count <= period) {
      total += value
      if (count < period) return null
      smoothed = total / period
    } else if (exponential) {
      smoothed += weight * (value - smoothed)
    } else {
      total += value - (values[index - period] ?? 0)
      smoothed = total / period
    }
    return smoothed
  })
}

// A small indicator language. The editor never executes Python or JavaScript.
export function runIndicatorScript(script: string, candles: readonly Candle[]): IndicatorSeries[] {
  const variables = new Map<string, IndicatorSeries>()
  const plots: IndicatorSeries[] = []
  const lines = script.split('\n').map((line) => line.split('#')[0].trim()).filter(Boolean)
  if (lines.length > 12) throw new Error('Use up to 12 statements.')

  function getSeries(name: string): IndicatorSeries {
    const assigned = variables.get(name)
    if (assigned) return assigned
    const column = SOURCES.get(name as Source)
    if (column === undefined) throw new Error(`Unknown series "${name}".`)
    const values = candles.map((bar) => bar[column])
    variables.set(name, values)
    return values
  }

  function evaluate(expression: string): IndicatorSeries {
    const input = expression.trim()
    if (/^[a-zA-Z_]\w*$/.test(input)) return getSeries(input)
    const match = /^(sma|ema)\(\s*([a-zA-Z_]\w*)\s*,\s*(\d+)\s*\)$/.exec(input)
    if (!match) throw new Error('Use a series name or a call like sma(close, 20).')
    const period = Number(match[3])
    if (period < 1 || period > 2000) throw new Error('Choose a period from 1 to 2000.')
    return average(getSeries(match[2]), period, match[1] === 'ema')
  }

  for (const line of lines) {
    const assignment = /^([a-zA-Z_]\w*)\s*=\s*(.+)$/.exec(line)
    const plot = /^plot\((.+)\)$/.exec(line)
    if (assignment) variables.set(assignment[1], evaluate(assignment[2]))
    else if (plot) plots.push(evaluate(plot[1]))
    else throw new Error('Use name = expression or plot(expression).')
  }
  if (lines.length && !plots.length) throw new Error('Add plot(...) to show a line on the chart.')
  return plots
}
