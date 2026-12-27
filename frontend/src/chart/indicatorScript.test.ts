import { describe, expect, it } from 'vitest'
import { runIndicatorScript } from './indicatorScript'
import type { Candle } from './types'

describe('indicator scripts', () => {
  const candles: Candle[] = [1, 2, 3, 5].map((close, i) => [i * 5, close, close, close, close, 0])

  it('plots named series, SMA, and EMA without using later candles', () => {
    const script = 'fast = ema(close, 2)\nplot(fast)\nplot(sma(close, 2))'
    const [ema, sma] = runIndicatorScript(script, candles)
    expect(sma).toEqual([null, 1.5, 2.5, 4])
    expect(ema).toEqual([null, 1.5, 2.5, expect.closeTo(25 / 6)])
    expect(runIndicatorScript(script, candles.slice(0, 3))).toEqual([ema.slice(0, 3), sma.slice(0, 3)])
  })

  it('rejects unknown statements and invalid periods', () => {
    expect(() => runIndicatorScript('import os', candles)).toThrow()
    expect(() => runIndicatorScript('plot(sma(close, 0))', candles)).toThrow()
  })
})
