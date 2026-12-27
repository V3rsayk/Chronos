// Drives the real app over the Node inspector, so main.mjs needs no test code.
import assert from 'node:assert/strict'
import { once } from 'node:events'
import fs from 'node:fs'
import net from 'node:net'
import path from 'node:path'
import test from 'node:test'
import { APP_PORT, findFreePort } from '../backend.mjs'
import { createProfile, launch, sleep, spawnApp } from './marketApp.mjs'

/** Makes every Python process of this profile wait before it starts. */
function slowPython(profile, seconds) {
  fs.writeFileSync(path.join(profile, 'sitecustomize.py'), `import time; time.sleep(${seconds})`)
  return { PYTHONPATH: profile }
}

/** Answers Chronos's dialogs and records them in dialogs.jsonl. */
function answerDialogs(app, profile, response = 0) {
  const log = JSON.stringify(path.join(profile, 'dialogs.jsonl'))
  return app.evaluate(`
    const record = (entry) => process.getBuiltinModule('fs').appendFileSync(${log},
      JSON.stringify({ ...entry, windows: BrowserWindow.getAllWindows().length }) + '\\n')
    dialog.showErrorBox = (title, message) => record({ title, message })
    dialog.showMessageBox = async (_window, options) => {
      record(options)
      return { response: ${response} }
    }`)
}

function readDialogs(profile) {
  const file = path.join(profile, 'dialogs.jsonl')
  if (!fs.existsSync(file)) return []
  return fs.readFileSync(file, 'utf8').trim().split('\n').map((line) => JSON.parse(line))
}

function assertProcessGone(pid) {
  assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' }, `Process ${pid} is still running`)
}

test('starts, renders without errors and quits without orphans', async (t) => {
  const app = await launch(t, createProfile(t))
  await app.evaluate(`app.on('web-contents-created', (_event, contents) =>
    contents.on('console-message', ({ level, message }) => {
      if (level === 'error') (globalThis.pageErrors ??= []).push(message)
    }))`)
  await app.ready()
  assert.deepEqual(await app.evaluate('return globalThis.pageErrors ?? []'), [])

  const pid = await app.backendPid()
  const port = Number(await app.page('location.port'))
  assert.equal(await app.quit(), 0)
  assertProcessGone(pid)
  assert.equal(await findFreePort(port), port)
})

test('keeps the fee defaults, also after a launch while its port was taken', async (t) => {
  const profile = createProfile(t)
  // Occupy the port without keeping probes alive and delaying server.close().
  const blocker = net.createServer((socket) => socket.destroy())
  t.after(() => blocker.close())

  /** Opens and quits the app, and returns the port and tax rate it showed. */
  async function visit(script = '') {
    const app = await launch(t, profile)
    await app.ready()
    const shown = await app.page(`[Number(location.port),
      /Tax ([\\d.]+%)/.exec(document.body.innerText)[1]]`)
    if (script) await app.page(script)
    assert.equal(await app.quit(), 0)
    return shown
  }

  const saveDefaults = `localStorage.setItem('chronos.costDefaults.v2', '{"taxRate":0.1}')`
  assert.deepEqual(await visit(saveDefaults), [APP_PORT, '25%'], 'Close Chronos before this test')
  assert.deepEqual(await visit(), [APP_PORT, '10%'])

  blocker.listen(APP_PORT, '127.0.0.1')
  await once(blocker, 'listening')
  assert.notEqual((await visit())[0], APP_PORT)
  blocker.close()
  await once(blocker, 'close')

  assert.deepEqual(await visit(), [APP_PORT, '10%'])
})

test('keeps other sites and web permissions out of the app', async (t) => {
  const app = await launch(t, createProfile(t))
  await app.ready()
  await app.evaluate(`globalThis.opened = []
    shell.openExternal = async (url) => { opened.push(url) }`)
  const seen = () =>
    app.evaluate(`return {
      opened,
      windows: BrowserWindow.getAllWindows().map((win) => win.webContents.getURL()),
    }`)
  const home = await app.page('location.href')

  await app.page(`window.open('https://outside.invalid/popup'); window.open('file:///popup')`)
  await sleep(500)
  assert.deepEqual(await seen(), { opened: ['https://outside.invalid/popup'], windows: [home] })

  await app.page(`location.href = 'https://outside.invalid/page'`)
  await sleep(500)
  assert.deepEqual(await seen(), {
    opened: ['https://outside.invalid/popup', 'https://outside.invalid/page'],
    windows: [home],
  })

  assert.equal(await app.page('Notification.requestPermission()'), 'denied')
  assert.equal(
    await app.page(`new Promise((resolve) => navigator.geolocation.getCurrentPosition(
      () => resolve(false), (error) => resolve(error.code === error.PERMISSION_DENIED), { timeout: 2000 }))`),
    true,
  )
  assert.equal(await app.quit(), 0)
})

test('a second launch shows the open window instead of starting again', async (t) => {
  const profile = createProfile(t)
  const app = await launch(t, profile)
  await app.ready()
  await app.evaluate(`BrowserWindow.getAllWindows()[0].focus = () => { globalThis.wasFocused = true }`)

  const second = spawnApp(profile)
  t.after(() => second.kill('SIGKILL'))
  const code = await Promise.race([once(second, 'exit').then(([value]) => value), sleep(15_000)])
  assert.equal(code, 0, 'The second launch kept running')
  await app.waitFor('return globalThis.wasFocused')
  assert.equal(await app.quit(), 0)
})

test('offers Restart and Quit when the backend dies', async (t) => {
  const profile = createProfile(t)
  const app = await launch(t, profile)
  await app.ready()
  await answerDialogs(app, profile, 0)
  await app.page('window.beforeRestart = true')
  const pid = await app.backendPid()
  process.kill(pid)

  await app.waitFor(`return BrowserWindow.getAllWindows()[0].webContents.executeJavaScript(
    "!window.beforeRestart && document.querySelector('#root')?.childElementCount > 0")`)
  assert.equal(await app.page(`fetch('/api/health').then((response) => response.status)`), 200)
  const restartedPid = await app.backendPid()
  assert.notEqual(restartedPid, pid)
  assert.deepEqual(readDialogs(profile)[0].buttons, ['Restart', 'Quit'])

  await answerDialogs(app, profile, 1)
  process.kill(restartedPid)
  app.disconnect()
  assert.equal(await app.exited, 0)
  assert.equal(readDialogs(profile).length, 2)
})

test('quits silently during startup', async (t) => {
  const profile = createProfile(t)
  const app = await launch(t, profile, slowPython(profile, 20))
  await answerDialogs(app, profile)
  const pid = await app.backendPid()
  assert.equal(await app.quit(), 0)
  assertProcessGone(pid)
  assert.deepEqual(readDialogs(profile), [])
})

test('explains a failed start before the splash closes and exits with an error', async (t) => {
  const profile = createProfile(t)
  fs.writeFileSync(path.join(profile, 'data', 'chronos.db'), 'not a database '.repeat(100))
  const app = await launch(t, profile, slowPython(profile, 2))
  await answerDialogs(app, profile)
  app.disconnect()
  assert.equal(await app.exited, 1)
  const [shown, ...others] = readDialogs(profile)
  assert.equal(shown.title, 'Chronos failed to start')
  assert.match(shown.message, /file is not a database/)
  assert.equal(shown.windows, 1)
  assert.deepEqual(others, [])
})
