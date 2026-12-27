import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import fs from 'node:fs'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'

// The page keeps its settings per origin, so the port must not change between launches. Windows
// reserves blocks from 49152 up, and Linux hands out ports from 32768 up.
export const APP_PORT = 27483
const MAX_LOG_CHARS = 2000
const START_TIMEOUT_MS = 25_000
const INSTALL_TIMEOUT_MS = 600_000
const MAX_START_ATTEMPTS = 3
const PROBE_TIMEOUT_MS = 2_000
const PROBE_INTERVAL_MS = 120
const EXIT_WAIT_TIMEOUT_MS = 3_000
const LAUNCH_HEADER = 'X-Chronos-Launch'
const PORT_TAKEN_ERROR = 'error while attempting to bind on address'

// If Electron is killed, Windows ends the backend with it (job objects). Linux does not, so there
// the backend also exits when its stdin pipe closes.
const SERVE = `
import os, threading, uvicorn
def exit_with_electron():
    os.read(0, 1)
    os._exit(0)
if os.name == "posix":
    threading.Thread(target=exit_with_electron, daemon=True).start()
uvicorn.main()
`

/** Checks that `port` is free on localhost and returns it; 0 picks any free port. */
export function findFreePort(port = 0) {
  return new Promise((resolve, reject) => {
    const server = net.createServer()
    server.unref()
    server.once('error', reject)
    server.listen(port, '127.0.0.1', () => {
      const free = server.address().port
      server.close((closeErr) => (closeErr ? reject(closeErr) : resolve(free)))
    })
  })
}

export function resolvePaths({
  desktopDir,
  resourcesPath,
  isPackaged = false,
  userDataPath,
  env = process.env,
  platform = process.platform,
}) {
  const override = env?.CHRONOS_DATA?.trim()
  const customDataDir = override && path.resolve(override)
  const iconFile = platform === 'win32' ? 'icon.ico' : 'icon.png'
  const iconPath = path.join(desktopDir, 'assets', iconFile)

  if (isPackaged) {
    return {
      backendDir: path.join(resourcesPath, 'backend'),
      webDir: path.join(resourcesPath, 'frontend', 'dist'),
      dataDir: customDataDir || path.join(userDataPath, 'data'),
      venvDir: path.join(userDataPath, 'venv'),
      pythonDir: path.join(userDataPath, 'python'),
      // Only the Windows build ships uv. Elsewhere this file is missing and uv comes from PATH.
      uvPath: path.join(resourcesPath, 'bin', platform === 'win32' ? 'uv.exe' : 'uv'),
      iconPath,
    }
  }

  return {
    backendDir: path.resolve(desktopDir, '../backend'),
    webDir: path.resolve(desktopDir, '../frontend/dist'),
    dataDir: customDataDir || path.resolve(desktopDir, '../data'),
    venvDir: path.resolve(desktopDir, '../backend/.venv'),
    pythonDir: null,
    uvPath: null,
    iconPath,
  }
}

// Resolve junctions and symlinks in existing parents even before the first install.
function physicalPath(dir) {
  try {
    return fs.realpathSync.native(dir)
  } catch (err) {
    const parent = path.dirname(dir)
    if (err.code !== 'ENOENT' || parent === dir) throw err
    return path.join(physicalPath(parent), path.basename(dir))
  }
}

function containsPath(parent, dir) {
  const relative = path.relative(parent, dir)
  return !path.isAbsolute(relative) && relative !== '..' && !relative.startsWith(`..${path.sep}`)
}

function readText(filePath) {
  try {
    return fs.readFileSync(filePath, 'utf8')
  } catch {
    return ''
  }
}

export function backendEnv({ paths, isPackaged, env = process.env, homeDir = os.homedir() }) {
  return {
    ...env,
    // uv installs itself here, and desktop launchers often leave it off PATH.
    PATH: [env.PATH, path.join(homeDir, '.local', 'bin')].filter(Boolean).join(path.delimiter),
    CHRONOS_WEB: paths.webDir,
    CHRONOS_DATA: paths.dataDir,
    PYTHONUNBUFFERED: '1',
    UV_PROJECT_ENVIRONMENT: paths.venvDir,
    // The installed app folder can be read-only, so only the packages get bytecode, from uv.
    // If the computer has no suitable Python, uv downloads one into Chronos's own folder.
    ...(isPackaged
      ? { PYTHONDONTWRITEBYTECODE: '1', UV_PYTHON_INSTALL_DIR: paths.pythonDir }
      : {}),
  }
}

/** One local backend. `start` may be called again after the process dies, but not after `stop`. */
export function createBackend({
  paths,
  isPackaged,
  preferredPort = APP_PORT,
  env = backendEnv({ paths, isPackaged }),
}) {
  const python =
    process.platform === 'win32'
      ? path.join(paths.venvDir, 'Scripts', 'python.exe')
      : path.join(paths.venvDir, 'bin', 'python')
  const lock = readText(path.join(paths.backendDir, 'uv.lock'))
  const installedLock = path.join(paths.venvDir, 'uv.lock')
  let child = null
  let logs = ''
  let stopped = false

  const needsInstall = () =>
    isPackaged ? readText(installedLock) !== lock : !fs.existsSync(python)

  function run(command, args) {
    if (stopped) throw new Error('Chronos is closing.')
    logs = ''
    child = spawn(command, args, {
      cwd: paths.backendDir,
      env,
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
      detached: process.platform !== 'win32',
    })
    const append = (chunk) => {
      logs = (logs + chunk).slice(-MAX_LOG_CHARS)
    }
    child.stdout.on('data', append)
    child.stderr.on('data', append)
    child.on('error', (err) => append(err.message))
    return child
  }

  async function installPackages(timeoutMs) {
    const args = ['sync', '--frozen', '--no-dev', '--no-install-project']
    if (needsInstall()) {
      // uv does not repair a package whose install was cut short, so an unfinished one starts over.
      await fs.promises.rm(paths.venvDir, { recursive: true, force: true })
      args.push('--compile-bytecode')
    }
    const uv = run(fs.existsSync(paths.uvPath ?? '') ? paths.uvPath : 'uv', args)
    const [code] = await once(uv, 'close', { signal: AbortSignal.timeout(timeoutMs) }).catch(
      (err) => {
        if (err.code !== 'ENOENT') return [err.message]
        throw new Error(
          'Chronos needs uv to run its Python backend, and uv is not installed.\n\n' +
            'Install uv from https://docs.astral.sh/uv/ and start Chronos again.',
        )
      },
    )
    if (code !== 0) {
      throw new Error(
        formatBackendFailure(
          `uv could not install the Python packages (${code}). The first start needs internet.`,
          logs,
        ),
      )
    }
    fs.writeFileSync(installedLock, lock)
  }

  async function serve(port, timeoutMs) {
    const launchId = randomUUID()
    const server = run(python, [
      '-c',
      SERVE,
      'chronos.app:app',
      '--host',
      '127.0.0.1',
      '--port',
      String(port),
      '--log-level',
      'warning',
      '--header',
      `${LAUNCH_HEADER}:${launchId}`,
    ])
    const baseUrl = `http://127.0.0.1:${port}`
    await waitForHealth(baseUrl, { timeoutMs, child: server, getLogs: () => logs, launchId })
    return baseUrl
  }

  async function start() {
    try {
      // Recovery replaces the entire venv. Protect both the configured path and its target.
      const { venvDir, dataDir } = paths
      if (containsPath(venvDir, dataDir) || containsPath(physicalPath(venvDir), physicalPath(dataDir))) {
        throw new Error(`Set CHRONOS_DATA to a folder outside the Python venv (${venvDir}).`)
      }
      fs.mkdirSync(paths.dataDir, { recursive: true })
    } catch (err) {
      throw new Error(
        `Chronos could not create its data folder:\n${paths.dataDir}\n\n` +
          'Check that its drive is connected and that you may write there. If the environment ' +
          `variable CHRONOS_DATA is set, it chooses this folder.\n\n${err.message}`,
      )
    }
    const usesUv = isPackaged || needsInstall()
    const deadline = Date.now() + (usesUv ? INSTALL_TIMEOUT_MS : START_TIMEOUT_MS)
    if (usesUv) await installPackages(deadline - Date.now())

    for (let attempt = 1; ; attempt += 1) {
      const wanted = attempt === 1 ? preferredPort : 0
      const port = await findFreePort(wanted).catch(() => findFreePort())
      try {
        return await serve(port, deadline - Date.now())
      } catch (error) {
        await stopBackend(child)
        // Checking the port again would miss a program that has already released it.
        const portTaken = logs.includes(PORT_TAKEN_ERROR)
        if (stopped || !portTaken || attempt === MAX_START_ATTEMPTS) throw error
      }
    }
  }

  return {
    start,
    needsInstall,
    getLogs: () => logs.trim(),
    getChild: () => child,
    isRunning: () => isProcessRunning(child),
    stop() {
      stopped = true
      return stopBackend(child)
    },
  }
}

function formatBackendFailure(message, logs) {
  return logs.trim() ? `${message}\n\nBackend output:\n${logs.trim()}` : message
}

async function probeHealth(healthUrl, launchId) {
  try {
    const response = await fetch(healthUrl, { signal: AbortSignal.timeout(PROBE_TIMEOUT_MS) })
    // Another program, even another Chronos, may have taken the port.
    return response.ok && response.headers.get(LAUNCH_HEADER) === launchId
  } catch {
    return false
  }
}

/** Waits until this launch's own server answers, or explains why it never will. */
export async function waitForHealth(baseUrl, { timeoutMs, child, getLogs, launchId }) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const wasRunning = isProcessRunning(child)
    if (await probeHealth(`${baseUrl}/api/health`, launchId)) return
    if (!wasRunning) {
      throw new Error(
        formatBackendFailure(`The backend stopped early (code ${child.exitCode}).`, getLogs()),
      )
    }
    await sleep(PROBE_INTERVAL_MS)
  }
  throw new Error(
    formatBackendFailure(
      `The backend did not answer within ${Math.round(timeoutMs / 1000)} seconds.`,
      getLogs(),
    ),
  )
}

function isProcessRunning(child) {
  return Boolean(child?.pid) && child.exitCode === null && child.signalCode === null
}

/** Ends the backend at once, which is safe: SQLite and the price files survive a cut-off write. */
export async function stopBackend(child) {
  if (!isProcessRunning(child)) return
  // On Windows the venv's python.exe only launches the real one, which can hold the port a moment
  // longer. `close` waits for both, because they share the output pipes.
  const closed = once(child, 'close')
  child.kill('SIGKILL')
  await Promise.race([closed, sleep(EXIT_WAIT_TIMEOUT_MS, null, { ref: false })])
}
