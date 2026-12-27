import { afterEach, describe, expect, it, vi } from 'vitest'
import { api, ApiError, type DrawingDto } from './api'
import { DrawingHistory } from './chart/drawings'
import { createDefaultStyle, type Candle, type Drawing } from './chart/types'
import {
  formatCents,
  formatChange,
  formatDuration,
  formatMoney,
  formatPrice,
  formatSignedCents,
} from './format'
import {
  computeTicketEstimates,
  DEFAULT_COSTS,
  formatElapsed,
  formatTaxRatePct,
  formatUtcDate,
  formatUtcMoment,
  replayCutNotice,
  loadCostDefaults,
  mergeCandles,
  normalizeDrawing,
  parseOptionalPrice,
  saveCostDefaults,
} from './sessionHelpers'

describe('mergeCandles', () => {
  it('merges incremental updates, overwrites matching timestamps, and keeps sorted order', () => {
    const existing: Candle[] = [
      [10, 100, 102, 99, 101, 50],
      [15, 101, 103, 100, 102, 60],
    ]
    const incoming: Candle[] = [
      [15, 101, 105, 100, 104, 120],
      [20, 104, 106, 103, 105, 80],
    ]
    const merged = mergeCandles(existing, incoming)
    expect(merged).toEqual([
      [10, 100, 102, 99, 101, 50],
      [15, 101, 105, 100, 104, 120],
      [20, 104, 106, 103, 105, 80],
    ])
  })

  it('prepends older chunks cleanly and deduplicates boundary overlap', () => {
    const existing: Candle[] = [
      [30, 100, 101, 99, 100, 10],
      [35, 100, 102, 100, 101, 20],
    ]
    const older: Candle[] = [
      [25, 98, 100, 97, 99, 15],
      [20, 97, 99, 96, 98, 12],
      [30, 100, 101, 99, 100, 10],
    ]
    const merged = mergeCandles(existing, older)
    expect(merged.map((c) => c[0])).toEqual([20, 25, 30, 35])
  })

  it('handles empty arrays safely', () => {
    expect(mergeCandles([], [])).toEqual([])
    const single: Candle[] = [[5, 10, 11, 9, 10.5, 4]]
    expect(mergeCandles([], single)).toEqual(single)
    expect(mergeCandles(single, [])).toEqual(single)
  })
})

describe('computeTicketEstimates', () => {
  it('computes long market order notional, fees, liquidation, TP after-tax, SL net, and R:R', () => {
    const est = computeTicketEstimates({
      side: 'long',
      orderType: 'market',
      markPrice: 100,
      limitPrice: null,
      margin: 1000,
      leverage: 10,
      tpPrice: 110,
      slPrice: 95,
      costs: DEFAULT_COSTS,
      freeCash: 10000,
    })

    expect(est.validation).toBeNull()
    expect(est.entryPrice).toBeCloseTo(100.05, 6)
    expect(est.notional).toBe(10000)
    expect(est.estEntryFee).toBeCloseTo(5, 6)
    expect(est.liqPrice).toBeCloseTo(100.05 * (1 - 0.1 + 0.005), 6)
    expect(est.tpGross).toBeGreaterThan(990)
    expect(est.tpNetPreTax).toBeLessThan(est.tpGross!)
    expect(est.tpNetAfterTax).toBeCloseTo(est.tpNetPreTax! * 0.75, 6)
    expect(est.tpRoePct).toBeCloseTo((est.tpNetPreTax! / 1000) * 100, 4)
    expect(est.slNet).toBeLessThan(-500)
    expect(est.slNet).toBeGreaterThan(-1000)
    expect(est.rrRatio).toBeCloseTo((110 - 100.05) / (100.05 - 95), 4)
  })

  it('computes short limit order estimates using maker fee and zero entry slippage', () => {
    const est = computeTicketEstimates({
      side: 'short',
      orderType: 'limit',
      markPrice: 100,
      limitPrice: 105,
      margin: 500,
      leverage: 5,
      tpPrice: 95,
      slPrice: 110,
      costs: DEFAULT_COSTS,
      freeCash: 5000,
    })

    expect(est.validation).toBeNull()
    expect(est.entryPrice).toBe(105)
    expect(est.notional).toBe(2500)
    expect(est.estEntryFee).toBeCloseTo(2500 * 0.0002, 6)
    expect(est.liqPrice).toBeCloseTo(105 * (1 + 0.2 - 0.005), 6)
    expect(est.tpNetPreTax).toBeGreaterThan(0)
    expect(est.slNet).toBeLessThan(0)
    expect(est.rrRatio).toBeCloseTo(10 / 5, 6)
  })

  it('caps stop loss returned cash at zero while including entry fee (matching simulator.py) and applies zero tax on net-loss TP', () => {
    const est = computeTicketEstimates({
      side: 'long',
      orderType: 'limit',
      markPrice: 100,
      limitPrice: 100,
      margin: 200,
      leverage: 20,
      tpPrice: 100.01,
      slPrice: 80,
      costs: DEFAULT_COSTS,
      freeCash: 5000,
    })
    // returnedCash = 0, so slNet = 0 - margin - estEntryFee = -200 - (4000 * 0.0002) = -200.8
    expect(est.slNet).toBeCloseTo(-200.8, 6)
    expect(est.slRoePct).toBeCloseTo((-200.8 / 200) * 100, 4)
    expect(est.tpNetPreTax).toBeLessThan(0)
    expect(est.tpNetAfterTax).toBe(est.tpNetPreTax)
  })

  it('validates market order TP/SL against both mark price and slippage-adjusted entry fill', () => {
    // Long market at mark=100, slippage=0.0005 -> fill=100.05.
    // TP=100.03 is above mark (100) but below fill (100.05) -> MUST be rejected!
    const longTpInSlippageBand = computeTicketEstimates({
      side: 'long',
      orderType: 'market',
      markPrice: 100,
      limitPrice: null,
      margin: 500,
      leverage: 5,
      tpPrice: 100.03,
      slPrice: null,
      costs: DEFAULT_COSTS,
    })
    expect(longTpInSlippageBand.validation).toMatch(/take profit must be above/i)
    expect(longTpInSlippageBand.tpNetPreTax).toBeNull()

    // Long market SL=100.02 is below fill (100.05) but above mark (100) -> MUST be rejected!
    const longSlInSlippageBand = computeTicketEstimates({
      side: 'long',
      orderType: 'market',
      markPrice: 100,
      limitPrice: null,
      margin: 500,
      leverage: 5,
      tpPrice: null,
      slPrice: 100.02,
      costs: DEFAULT_COSTS,
    })
    expect(longSlInSlippageBand.validation).toMatch(/stop loss must be below/i)
    expect(longSlInSlippageBand.slNet).toBeNull()

    // Short market at mark=100, slippage=0.0005 -> fill=99.95.
    // TP=99.97 is below mark (100) but above fill (99.95) -> MUST be rejected!
    const shortTpInSlippageBand = computeTicketEstimates({
      side: 'short',
      orderType: 'market',
      markPrice: 100,
      limitPrice: null,
      margin: 500,
      leverage: 5,
      tpPrice: 99.97,
      slPrice: null,
      costs: DEFAULT_COSTS,
    })
    expect(shortTpInSlippageBand.validation).toMatch(/take profit must be below/i)
    expect(shortTpInSlippageBand.tpNetPreTax).toBeNull()

    // Short market SL=99.98 is above fill (99.95) but below mark (100) -> MUST be rejected!
    const shortSlInSlippageBand = computeTicketEstimates({
      side: 'short',
      orderType: 'market',
      markPrice: 100,
      limitPrice: null,
      margin: 500,
      leverage: 5,
      tpPrice: null,
      slPrice: 99.98,
      costs: DEFAULT_COSTS,
    })
    expect(shortSlInSlippageBand.validation).toMatch(/stop loss must be above/i)
    expect(shortSlInSlippageBand.slNet).toBeNull()
  })

  it('validates invalid TP/SL directions, missing limit price, minimum margin, and insufficient cash', () => {
    const badTp = computeTicketEstimates({
      side: 'long',
      orderType: 'market',
      markPrice: 100,
      limitPrice: null,
      margin: 100,
      leverage: 2,
      tpPrice: 99,
      slPrice: null,
      costs: DEFAULT_COSTS,
    })
    expect(badTp.validation).toMatch(/take profit must be above/i)

    const badSl = computeTicketEstimates({
      side: 'short',
      orderType: 'market',
      markPrice: 100,
      limitPrice: null,
      margin: 100,
      leverage: 2,
      tpPrice: null,
      slPrice: 95,
      costs: DEFAULT_COSTS,
    })
    expect(badSl.validation).toMatch(/stop loss must be above/i)

    const missingLimit = computeTicketEstimates({
      side: 'long',
      orderType: 'limit',
      markPrice: 100,
      limitPrice: null,
      margin: 100,
      leverage: 2,
      tpPrice: null,
      slPrice: null,
      costs: DEFAULT_COSTS,
    })
    expect(missingLimit.validation).toMatch(/limit price/i)

    const tinyMargin = computeTicketEstimates({
      side: 'long',
      orderType: 'market',
      markPrice: 100,
      limitPrice: null,
      margin: 2,
      leverage: 2,
      tpPrice: null,
      slPrice: null,
      costs: DEFAULT_COSTS,
    })
    expect(tinyMargin.validation).toMatch(/at least \$5/i)

    const lowCash = computeTicketEstimates({
      side: 'long',
      orderType: 'market',
      markPrice: 100,
      limitPrice: null,
      margin: 1000,
      leverage: 10,
      tpPrice: null,
      slPrice: null,
      costs: DEFAULT_COSTS,
      freeCash: 1002,
    })
    expect(lowCash.validation).toMatch(/insufficient free cash/i)
  })

  it('parses optional price inputs without silently stripping zero, negative, or invalid text', () => {
    expect(parseOptionalPrice('')).toBeNull()
    expect(parseOptionalPrice('   ')).toBeNull()
    expect(parseOptionalPrice('0')).toBe(0)
    expect(parseOptionalPrice('-5')).toBe(-5)
    expect(Number.isNaN(parseOptionalPrice('abc'))).toBe(true)
    expect(parseOptionalPrice('105.5')).toBe(105.5)

    for (const bad of ['0', '-5', 'abc']) {
      const badTp = computeTicketEstimates({
        side: 'long',
        orderType: 'market',
        markPrice: 100,
        limitPrice: null,
        margin: 100,
        leverage: 2,
        tpPrice: parseOptionalPrice(bad),
        slPrice: null,
        costs: DEFAULT_COSTS,
      })
      expect(badTp.validation).toBe('Take profit must be positive.')
      expect(badTp.tpNetPreTax).toBeNull()

      const badSl = computeTicketEstimates({
        side: 'long',
        orderType: 'market',
        markPrice: 100,
        limitPrice: null,
        margin: 100,
        leverage: 2,
        tpPrice: null,
        slPrice: parseOptionalPrice(bad),
        costs: DEFAULT_COSTS,
      })
      expect(badSl.validation).toBe('Stop loss must be positive.')
      expect(badSl.slNet).toBeNull()

      const badLimit = computeTicketEstimates({
        side: 'long',
        orderType: 'limit',
        markPrice: 100,
        limitPrice: parseOptionalPrice(bad),
        margin: 100,
        leverage: 2,
        tpPrice: null,
        slPrice: null,
        costs: DEFAULT_COSTS,
      })
      expect(badLimit.validation).toMatch(/limit price/i)
      expect(badLimit.entryPrice).toBeNull()
    }
  })
})

describe('cost defaults storage', () => {
  const originalStorage = globalThis.localStorage

  afterEach(() => {
    Object.defineProperty(globalThis, 'localStorage', {
      value: originalStorage,
      configurable: true,
      writable: true,
    })
  })

  function installMemoryStorage() {
    const store = new Map<string, string>()
    const memoryStorage = {
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => {
        store.set(k, v)
      },
      removeItem: (k: string) => {
        store.delete(k)
      },
      clear: () => store.clear(),
      key: (i: number) => [...store.keys()][i] ?? null,
      get length() {
        return store.size
      },
    }
    Object.defineProperty(globalThis, 'localStorage', {
      value: memoryStorage,
      configurable: true,
      writable: true,
    })
    return store
  }

  it('persists and clamps cost defaults cleanly', () => {
    installMemoryStorage()
    expect(loadCostDefaults()).toEqual(DEFAULT_COSTS)

    saveCostDefaults({ makerFee: 0.0001, takerFee: 0.0004, slippage: 0.0003, taxRate: 0.3 })
    expect(loadCostDefaults()).toEqual({
      makerFee: 0.0001,
      takerFee: 0.0004,
      slippage: 0.0003,
      taxRate: 0.3,
    })

    saveCostDefaults({ makerFee: -1, takerFee: 0.9, slippage: 0.0005, taxRate: 0.95 })
    expect(loadCostDefaults()).toEqual({
      makerFee: 0,
      takerFee: 0.1,
      slippage: 0.0005,
      taxRate: 0.5,
    })
  })

  it('recovers from corrupted JSON', () => {
    const store = installMemoryStorage()
    store.set('chronos.costDefaults.v2', '{broken json')
    expect(loadCostDefaults()).toEqual(DEFAULT_COSTS)
  })
})

describe('formatting, drawing hydration, and history id remapping', () => {
  it('explains shared Replay bounds without treating five-minute alignment as a range change', () => {
    const time = Date.UTC(2024, 2, 14, 14, 35) / 60000
    expect(replayCutNotice(time + 4, time)).toBe('Replay cut placed at 14 Mar 2024 · 14:35 UTC')
    expect(replayCutNotice(time + 5, time)).toContain('latest start available across all loaded markets')
    expect(replayCutNotice(time - 5, time)).toContain('earliest start available across all loaded markets')
  })

  it('formats elapsed practice time, UTC moments, prices, and durations accurately', () => {
    expect(formatElapsed(0)).toBe('Day 1 · 00:00')
    expect(formatElapsed(155)).toBe('Day 1 · 02:35')
    expect(formatElapsed(1440)).toBe('Day 2 · 00:00')
    expect(formatElapsed(-1440)).toBe('1 day before · 00:00')
    expect(formatElapsed(-2880)).toBe('2 days before · 00:00')

    const mar14_2024_1435 = Date.UTC(2024, 2, 14, 14, 35) / 60_000
    expect(formatUtcMoment(mar14_2024_1435)).toBe('14 Mar 2024 · 14:35 UTC')
    expect(formatUtcDate(mar14_2024_1435)).toBe('14 Mar 2024')
    expect(formatUtcDate('2024-03-14T14:35:00+00:00')).toBe('14 Mar 2024')

    expect(formatMoney(12345.6)).toBe('$12,346')
    expect(formatCents(12.345)).toBe('$12.35')
    expect(formatSignedCents(-4.5)).toBe('-$4.50')
    expect(formatSignedCents(0.0001)).toBe('$0.00')
    expect(formatChange(0.1234)).toBe('+12.3%')
    expect(formatPrice(65432.1, 2)).toBe('65,432.10')
    expect(formatPrice(null, 2)).toBe('—')
    expect(formatDuration(45)).toBe('45m')
    expect(formatDuration(150)).toBe('2h 30m')
    expect(formatDuration(1500)).toBe('1d 1h')
    expect(formatTaxRatePct(0.25)).toBe('25%')
    expect(formatTaxRatePct(0.255)).toBe('25.5%')
    expect(formatTaxRatePct(0)).toBe('0%')
  })

  it('hydrates partial drawing styles with tool defaults', () => {
    const dto: DrawingDto = {
      id: 'd1',
      symbol: 'BTCUSDT',
      tool: 'fibonacci',
      points: [
        { time: 0, price: 100 },
        { time: 60, price: 110 },
      ],
      style: { strokeColor: '#ff0000' },
      createdAt: '2024-01-01T00:00:00',
      updatedAt: '2024-01-01T00:00:00',
    }
    const hydrated = normalizeDrawing(dto)
    expect(hydrated.style.strokeColor).toBe('#ff0000')
    expect(hydrated.style.levels?.length).toBeGreaterThan(5)
    expect(hydrated.style.showLabels).toBe(true)
  })

  it('remaps recreated server IDs across all DrawingHistory snapshots', () => {
    const d1: Drawing = {
      id: 'old-id',
      symbol: 'BTCUSDT',
      tool: 'horizontal',
      points: [{ time: 0, price: 100 }],
      style: createDefaultStyle('horizontal'),
    }
    const hist = new DrawingHistory([])
    hist.push([d1])
    hist.push([])

    const restored = hist.undo()
    expect(restored?.[0].id).toBe('old-id')
    hist.remapIds(new Map([['old-id', 'new-server-id']]))
    expect(hist.current?.[0].id).toBe('new-server-id')
    expect(hist.redo()).toEqual([])
    expect(hist.undo()?.[0].id).toBe('new-server-id')
  })

  it('preserves server IDs across optimistic local create -> remap -> edit -> undo -> redo', () => {
    const localDraft: Drawing = {
      id: 'local-1',
      symbol: 'BTCUSDT',
      tool: 'trend',
      points: [
        { time: 0, price: 100 },
        { time: 30, price: 110 },
      ],
      style: createDefaultStyle('trend'),
    }
    const hist = new DrawingHistory([])
    hist.push([localDraft])

    // Server resolves create with 'srv-1'
    hist.remapIds(new Map([['local-1', 'srv-1']]))
    expect(hist.current?.[0].id).toBe('srv-1')

    // Subsequent edit on 'srv-1'
    const edited: Drawing = {
      ...hist.current![0],
      style: { ...hist.current![0].style, strokeColor: '#36c79a' },
    }
    hist.push([edited])

    // Undo returns original 'srv-1' (not orphaned 'local-1')
    const afterUndo1 = hist.undo()
    expect(afterUndo1?.[0].id).toBe('srv-1')
    expect(afterUndo1?.[0].style.strokeColor).toBe('#f0be52')

    // Undo again returns empty
    expect(hist.undo()).toEqual([])

    // Redo x2 cleanly restores 'srv-1' and edited 'srv-1'
    expect(hist.redo()?.[0].id).toBe('srv-1')
    const afterRedo2 = hist.redo()
    expect(afterRedo2?.[0].id).toBe('srv-1')
    expect(afterRedo2?.[0].style.strokeColor).toBe('#36c79a')
  })

  it('prepends baseline drawings across history snapshots without corrupting undo/redo', () => {
    const existing: Drawing = {
      id: 'srv-0',
      symbol: 'ETHUSDT',
      tool: 'horizontal',
      points: [{ time: 0, price: 2000 }],
      style: createDefaultStyle('horizontal'),
    }
    const created: Drawing = {
      id: 'local-1',
      symbol: 'ETHUSDT',
      tool: 'horizontal',
      points: [{ time: 15, price: 2100 }],
      style: createDefaultStyle('horizontal'),
    }

    // Empty history seeded by prependBaseline
    const emptyHist = new DrawingHistory()
    emptyHist.prependBaseline([existing])
    expect(emptyHist.current?.map((d) => d.id)).toEqual(['srv-0'])
    expect(emptyHist.canUndo).toBe(false)

    // Optimistic create + edit + undo (non-tip index) before OpLoad resolves
    const edited: Drawing = {
      ...created,
      points: [{ time: 15, price: 2150 }],
      style: { ...created.style, strokeColor: '#36c79a' },
    }
    const hist = new DrawingHistory()
    hist.push([])
    hist.push([created])
    hist.push([existing, edited])
    // Move index to middle snapshot ([created]) so both canUndo and canRedo are true
    expect(hist.undo()?.map((d) => d.id)).toEqual(['local-1'])
    expect(hist.canUndo).toBe(true)
    expect(hist.canRedo).toBe(true)

    const baselineInput: Drawing = {
      ...existing,
      points: [{ time: 0, price: 2000 }],
      style: { ...existing.style },
    }
    hist.prependBaseline([baselineInput])

    // Mutate caller input to verify deep-clone isolation
    baselineInput.points[0].price = 9999
    baselineInput.style.strokeColor = '#000000'

    // Non-tip index preserved; canUndo & canRedo remain intact
    expect(hist.canUndo).toBe(true)
    expect(hist.canRedo).toBe(true)
    expect(hist.current?.map((d) => d.id)).toEqual(['srv-0', 'local-1'])
    expect(hist.current?.[0].points[0].price).toBe(2000)
    expect(hist.current?.[0].style.strokeColor).toBe(existing.style.strokeColor)

    // Undo reaches baseline [srv-0]
    expect(hist.undo()?.map((d) => d.id)).toEqual(['srv-0'])
    expect(hist.canUndo).toBe(false)

    // Redo x2 reaches tip without duplicating 'srv-0'
    expect(hist.redo()?.map((d) => d.id)).toEqual(['srv-0', 'local-1'])
    const tip = hist.redo()
    expect(tip?.map((d) => d.id)).toEqual(['srv-0', 'local-1'])
    expect(tip?.[1].points[0].price).toBe(2150)
  })
})

describe('api client error handling & query serialization', () => {
  const originalFetch = globalThis.fetch

  afterEach(() => {
    globalThis.fetch = originalFetch
  })

  it('sends correct query params and parses JSON responses', async () => {
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({
        symbol: 'BTCUSDT',
        tf: '5m',
        candles: [],
        hasMoreBefore: false,
        isOpen: true,
        mark: 100,
      }),
    })
    globalThis.fetch = fetchMock as unknown as typeof fetch

    const res = await api.candles('sess-1', 'BTCUSDT', '5m', 1200, 300)
    expect(res.mark).toBe(100)
    expect(fetchMock).toHaveBeenCalledWith(
      '/api/sessions/sess-1/candles?symbol=BTCUSDT&tf=5m&before=1200&limit=300',
      expect.objectContaining({ method: 'GET' }),
    )
  })

  it('raises ApiError with HTTP status and server detail message', async () => {
    globalThis.fetch = vi.fn().mockResolvedValue({
      ok: false,
      status: 409,
      json: async () => ({ detail: 'Close existing long before shorting.' }),
    }) as unknown as typeof fetch

    await expect(api.closePosition('sess-1', 'pos-1')).rejects.toMatchObject({
      name: 'ApiError',
      status: 409,
      message: 'Close existing long before shorting.',
    })
  })

  it('extracts Pydantic validation array detail cleanly and handles network errors', async () => {
    globalThis.fetch = vi.fn().mockResolvedValue({
      ok: false,
      status: 422,
      json: async () => ({ detail: [{ msg: 'Value error, limitPrice is required.' }] }),
    }) as unknown as typeof fetch

    await expect(api.cut('sess-1', 1000)).rejects.toBeInstanceOf(ApiError)
    await expect(api.cut('sess-1', 1000)).rejects.toMatchObject({
      status: 422,
      message: 'Value error, limitPrice is required.',
    })

    globalThis.fetch = vi.fn().mockRejectedValue(new TypeError('Failed to fetch')) as unknown as typeof fetch
    await expect(api.dataStatus()).rejects.toMatchObject({
      status: 0,
    })
  })
})
