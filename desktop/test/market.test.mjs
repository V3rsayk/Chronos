// Opt in with CHRONOS_TEST_MARKETS=<directory> node --test desktop/test/market.test.mjs
// Requires the existing frontend/dist and desktop runtime. Only copy market history.
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import test from 'node:test'
import { createProfile, launch, sleep } from './marketApp.mjs'

const fixtures = process.env.CHRONOS_TEST_MARKETS
const symbols = ['BTCUSDT', 'ETHUSDT', 'XAUUSD', 'SPXUSD', 'NSXUSD']

function driver(app) {
  const { page, evaluate } = app
  async function wait(expression) {
    const deadline = Date.now() + 12000
    do {
      const result = await page(expression)
      if (result) return result
      await sleep(80)
    } while (Date.now() < deadline)
    assert.fail(`Timeout: ${expression}\n${await page('document.body.innerText.slice(0,1200)')}`)
  }
  const element = (selector) => `document.querySelector(${JSON.stringify(selector)})`
  const visible = (selector) => wait(`${element(selector)}?.getClientRects().length > 0`)
  const send = (...events) => evaluate(`
    const [win] = BrowserWindow.getAllWindows()
    win.focus()
    for (const event of ${JSON.stringify(events)}) win.webContents.sendInputEvent(event)
  `)
  const key = (keyCode, modifiers = []) => send(
    { type: 'keyDown', keyCode, modifiers }, { type: 'keyUp', keyCode, modifiers },
  )
  async function mouse(start, end = start, mods = []) {
    const event = (type, [x, y], modifiers = mods) => ({
      type, x: Math.round(x), y: Math.round(y), modifiers, button: 'left', clickCount: 1,
    })
    await send(event('mouseMove', start), event('mouseDown', start))
    if (end !== start) await send(event('mouseMove', end, [...mods, 'leftButtonDown']))
    await send(event('mouseUp', end))
  }
  async function click(selector) {
    await visible(selector)
    const point = await wait(`(() => {
      const el = ${element(selector)}
      if (el.disabled) return
      el.scrollIntoView({ block: 'nearest' })
      const {x,y,width,height} = el.getBoundingClientRect()
      const p = [x + width/2, y + height/2]
      return el.contains(document.elementFromPoint(...p)) && p
    })()`)
    await mouse(point)
  }
  async function chart() {
    await visible('.trading-chart canvas')
    await page('new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve(true))))')
    const { x, y, width, height } = await page('document.querySelector("canvas").getBoundingClientRect().toJSON()')
    return (u, v) => [x + width * u, y + height * v]
  }
  return { wait, visible, send, key, mouse, click, chart }
}

test('five-market Practice and Replay workstation', {
  skip: !fixtures && 'set CHRONOS_TEST_MARKETS to the five Parquet files directory',
  timeout: 120000,
}, async (t) => {
  const profile = createProfile(t)
  const data = path.join(profile, 'data')
  for (const symbol of symbols) {
    const name = symbol + '_5m.parquet'
    fs.copyFileSync(path.join(fixtures, name), path.join(data, name), fs.constants.COPYFILE_EXCL)
  }
  const app = await launch(t, profile)
  try {
    await app.waitFor(`const [win, other] = BrowserWindow.getAllWindows()
      return !other && win?.webContents.getURL().startsWith('http:') && !win.webContents.isLoading()`)
    await app.ready()
    assert.ok(fs.existsSync(path.join(data, 'chronos.db')))
    const { page } = app
    const { wait, visible, send, key, mouse, click, chart } = driver(app)
    const markets = await page('fetch("/api/markets").then(r => r.json())')
    const bySymbol = new Map(markets.map(m => [m.symbol, m]))
    const clock = 'document.querySelector(".top-clock").textContent'
    async function step() {
      const before = await page(clock)
      await click('.step-btn')
      const after = await wait(`${clock} !== ${JSON.stringify(before)} && ${clock}`)
      console.log('Step', before, '->', after)
      if (before.startsWith('Day')) assert.match(after, /^Day 1 .*00:05$/)
      else {
        const utc = (s) => Date.parse(s.replace('·', ''))
        assert.equal(utc(after) - utc(before), 300000)
      }
    }
    await click('.launch-panel:first-child button.primary')
    await visible('[data-mode="practice"]')
    await click('.top-btn[aria-haspopup="dialog"]')
    await visible('.indicator-editor[open] textarea')
    await page(`(() => {
      const input = document.querySelector('#indicator-source')
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set.call(input, 'plot(sma(close, 20))')
      input.dispatchEvent(new Event('input', { bubbles: true }))
    })()`)
    await click('.indicator-editor button.primary')
    await wait('!document.querySelector(".indicator-editor[open]")')
    assert.equal(await page('localStorage.getItem("chronos.indicatorScript")'), 'plot(sma(close, 20))')
    await step()
    async function switchView(selector, symbol, tf) {
      await page('performance.clearResourceTimings()')
      await click(selector)
      await visible(selector + '[data-active="true"]')
      await wait(`performance.getEntriesByType("resource").some(r =>
        r.name.includes("/candles?symbol=${symbol}&tf=${tf}&") && r.responseStatus === 200)`)
      const label = await page('document.querySelector("canvas").ariaLabel')
      assert.equal(label, `${bySymbol.get(symbol).name} ${tf} chart at ${await page(clock)}`)
      console.log(label)
    }
    for (const i of [2, 3, 4, 5, 1]) {
      await switchView(`.mkt-btn:nth-child(${i})`, symbols[i - 1], '5m')
    }
    for (const i of [2, 3, 4, 1]) {
      await switchView(`.tf-btn:nth-child(${i})`, 'BTCUSDT', ['5m', '30m', '1h', '1d'][i - 1])
    }
    await click('.brand-link')
    await click('.launch-panel:nth-child(2) button.button')
    await visible('.cut-banner')
    await wait('performance.getEntriesByType("resource").some(r => r.name.includes("/preview?"))')
    const previewPlot = await chart()
    await mouse(previewPlot(0.20, 0.48), previewPlot(0.72, 0.48))
    await visible('.cut-banner')
    await visible('.chart-pill-now')
    await mouse((await chart())(0.56, 0.48))
    await visible('.step-btn:enabled')
    const notice = await wait('document.querySelector(".toast-stack .toast")?.textContent')
    const start = await page(clock)
    assert.ok(notice.includes(start), notice)
    // When the entire 600-bar Bitcoin preview follows the shared end, every cut must move.
    const sharedEnd = Math.min(...markets.map(m => m.lastTs))
    if (bySymbol.get('BTCUSDT').lastTs - sharedEnd >= 600 * 5) {
      assert.match(notice, /latest start available across all loaded markets/)
      assert.equal(Date.parse(start.replace('·', '')) / 60000, sharedEnd - 5)
    }
    console.log(notice)
    await step()

    const p = await chart()
    await mouse(p(0.96, 0.4), p(0.96, 0.62))
    await visible('.chart-pill-auto[aria-pressed="false"]')
    await click('.chart-pill-auto')
    await visible('.chart-pill-auto[aria-pressed="true"]')
    // Compare the time labels with the pointer off the chart in both frames.
    async function timeAxis() {
      await send({ type: 'mouseMove', x: 5, y: 5 })
      await chart()
      return page(`(() => {
        const canvas = document.querySelector("canvas")
        const h = Math.round(24 * canvas.height / canvas.clientHeight)
        const strip = document.createElement('canvas')
        strip.width = canvas.width
        strip.height = h
        strip.getContext('2d').drawImage(canvas, 0, h - canvas.height)
        return strip.toDataURL()
      })()`)
    }
    const before = await timeAxis()
    await mouse(p(0.4, 0.98), p(0.57, 0.98))
    assert.ok(await timeAxis() !== before, 'time scale changed')
    await mouse(p(0.33, 0.51), p(0.52, 0.51))
    await click('.chart-pill-now')
    await wait('!document.querySelector(".chart-pill-now")')
    console.log('Axes and pan passed')

    await key('T')
    await send({ type: 'keyDown', keyCode: 'Control', modifiers: ['control'] })
    const magnet = '[aria-label="Wick magnet (Ctrl)"]'
    await visible(magnet + '[data-active="true"]')
    await mouse(p(0.34, 0.35), p(0.57, 0.66), ['control'])
    await send({ type: 'keyUp', keyCode: 'Control' })
    await visible(magnet + '[data-active="false"]')
    const base = await page('"/api/sessions/" + location.hash.split("/")[2].split("?")[0]')
    const read = (suffix) => `fetch(${JSON.stringify(base + suffix)}).then(r => r.json())`
    const drawing = await wait(read('/drawings') + '.then(rows => rows[0])')
    console.log(drawing.tool, drawing.points)
    assert.equal(drawing.tool, 'trend')
    const tf = await page('document.querySelector(".tf-btn[data-active=true]").textContent')
    const { candles } = await page(read('/candles?symbol=BTCUSDT&tf=' + tf + '&limit=600'))
    assert.equal(drawing.points.length, 2)
    for (const { time, price } of drawing.points) {
      assert.ok(candles.some(c => c[0] === time && c.slice(1, 5).includes(price)), 'snap to OHLC')
    }
    await key('Z', ['control'])
    await wait(read('/drawings') + '.then(rows => rows.length === 0)')
    await key('Y', ['control'])
    await wait(read('/drawings') + '.then(rows => rows.length === 1)')
    await click('.pct-chips button')
    await click('.ticket-submit')
    await visible('.mkt-dot')
    assert.equal(await page(read('') + '.then(s => s.positions[0].status)'), 'open')
    await click('.row-action-close')
    await wait('!document.querySelector(".mkt-dot")')
    assert.equal(await page(read('') + '.then(s => s.positions[0].status)'), 'closed')
    console.log('Market position opened and closed')

    const previousStart = await page(read('') + '.then(s => s.startTs)')
    await page('performance.clearResourceTimings()')
    const currentPlot = await chart()
    const loadedOlder =
      'performance.getEntriesByType("resource").some(r => r.name.includes("/candles?") && r.name.includes("before="))'
    for (let i = 0; i < 28 && !(await page(loadedOlder)); i++) {
      await mouse(currentPlot(0.08, 0.52), currentPlot(0.89, 0.52))
      await chart()
    }
    await wait(loadedOlder)
    await mouse(currentPlot(0.08, 0.52), currentPlot(0.89, 0.52))
    const historicalAxis = await timeAxis()
    await click('.top-btn-cut')
    await visible('.cut-banner')
    assert.equal(await timeAxis(), historicalAxis, 'Place Cut preserves the displayed history')
    await mouse(currentPlot(0.40, 0.48), currentPlot(0.63, 0.48))
    await visible('.cut-banner')
    await mouse(currentPlot(0.60, 0.48))
    await visible('.step-btn:enabled')
    const newStart = await page(read('') + '.then(s => s.startTs)')
    assert.ok(newStart < previousStart - 600 * 5, 'Replay starts in the older loaded history')
    assert.equal(Date.parse((await page(clock)).replace('·', '')) / 60000, newStart)
    await step()

    const replayClock = await page(clock)
    await page('performance.clearResourceTimings()')
    await click('.top-btn-cut')
    await click('.cut-banner button:first-of-type')
    await wait('performance.getEntriesByType("resource").some(r => r.name.includes("/preview?"))')
    await click('.cut-banner button:last-of-type')
    await visible('.step-btn:enabled')
    assert.equal(await page(clock), replayClock)
  } finally {
    assert.equal(await app.quit(), 0)
  }
})
