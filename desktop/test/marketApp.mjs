import { spawn } from 'node:child_process'
import { once } from 'node:events'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import electronBinary from 'electron'

const DESKTOP_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const WAIT_MS = 30_000

export function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

export function createProfile(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'chronos-app-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }))
  fs.mkdirSync(path.join(dir, 'data'))
  return dir
}

export function spawnApp(profile, extraEnv = {}) {
  const env = { ...process.env, CHRONOS_DATA: path.join(profile, 'data'), ...extraEnv }
  delete env.ELECTRON_RUN_AS_NODE
  const packagedApp = process.env.CHRONOS_TEST_EXE
  return spawn(
    packagedApp || String(electronBinary),
    ['--inspect=0', ...(packagedApp ? [] : [DESKTOP_DIR]), `--user-data-dir=${path.join(profile, 'user')}`],
    // Outside node_modules, require('electron') can only mean Electron's own module.
    { cwd: profile, env, stdio: ['ignore', 'ignore', 'pipe'] },
  )
}

export async function launch(t, profile, extraEnv) {
  const electron = spawnApp(profile, extraEnv)
  // On timeout the inspector may still be attached when profile cleanup starts.
  const stop = () => electron.kill('SIGKILL')
  t.signal.addEventListener('abort', stop, { once: true })
  t.after(stop)
  const exited = once(electron, 'exit').then(([code]) => code)

  let output = ''
  const inspectorUrl = await new Promise((resolve, reject) => {
    electron.stderr.on('data', (chunk) => {
      output += chunk
      const match = /ws:\/\/\S+/.exec(output)
      if (match) resolve(match[0])
    })
    void exited.then(() => reject(new Error(`Electron exited early.\n${output}`)))
  })
  const socket = new WebSocket(inspectorUrl)
  await once(socket, 'open')

  let lastId = 0
  /** Runs `body` as an async function in the main process. */
  function evaluate(body) {
    const id = (lastId += 1)
    return new Promise((resolve, reject) => {
      void exited.then((code) => reject(new Error(`Electron exited with code ${code}\n${output}`)))
      const onMessage = ({ data }) => {
        const reply = JSON.parse(data)
        if (reply.id !== id) return
        socket.removeEventListener('message', onMessage)
        const problem = reply.error ?? reply.result.exceptionDetails
        if (problem) reject(new Error(JSON.stringify(problem)))
        else resolve(reply.result.result.value)
      }
      socket.addEventListener('message', onMessage)
      socket.send(
        JSON.stringify({
          id,
          method: 'Runtime.evaluate',
          params: {
            awaitPromise: true,
            returnByValue: true,
            expression: `(async () => {
              const { createRequire } = process.getBuiltinModule('module')
              const { app, BrowserWindow, dialog, shell } = createRequire(process.cwd() + '/')('electron')
              ${body}
            })()`,
          },
        }),
      )
    })
  }

  async function waitFor(body) {
    const deadline = Date.now() + WAIT_MS
    let last
    while (Date.now() < deadline) {
      last = await evaluate(body).then(
        (value) => ({ value }),
        (error) => ({ error }),
      )
      if (last.value) return last.value
      await sleep(100)
    }
    throw new Error(`Timed out waiting for: ${body}`, { cause: last.error })
  }

  await waitFor('return app.isReady()')
  // The real box is modal: it would freeze the main process until the test times out.
  await evaluate('dialog.showErrorBox = (title, message) => console.error(title, message)')
  return {
    evaluate,
    waitFor,
    exited,
    page: (script) =>
      evaluate(`return BrowserWindow.getAllWindows()[0].webContents.executeJavaScript(
        ${JSON.stringify(script)})`),
    /** Resolves once the interface has rendered and its splash is gone. */
    ready: () =>
      waitFor(`const [win, other] = BrowserWindow.getAllWindows()
        return !other && win?.webContents.executeJavaScript(
          "document.title === 'Chronos' && document.querySelector('#root')?.childElementCount > 0")`),
    backendPid: () =>
      waitFor(`return process._getActiveHandles().find((handle) => handle.spawnargs)?.pid`),
    async quit() {
      await evaluate('setTimeout(() => app.quit(), 50)')
      socket.close()
      return exited
    },
    disconnect: () => socket.close(),
  }
}
