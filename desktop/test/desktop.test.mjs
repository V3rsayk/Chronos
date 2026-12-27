import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import fs from 'node:fs'
import http from 'node:http'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import {
  backendEnv,
  createBackend,
  findFreePort,
  resolvePaths,
  stopBackend,
  waitForHealth,
} from '../backend.mjs'
import {
  DEFAULT_WINDOW_STATE,
  loadWindowState,
  MIN_WINDOW_HEIGHT,
  MIN_WINDOW_WIDTH,
  sanitizeWindowBounds,
  saveWindowState,
} from '../windowState.mjs'

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
const DESKTOP_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const REPO_ROOT = path.resolve(DESKTOP_DIR, '..')
const ASSETS_DIR = path.join(DESKTOP_DIR, 'assets')

function readPngDimensions(buffer) {
  assert.ok(buffer.length >= 24, 'PNG buffer too short')
  assert.deepEqual(buffer.subarray(0, 8), PNG_SIGNATURE, 'Invalid PNG signature')
  assert.equal(buffer.subarray(12, 16).toString('ascii'), 'IHDR', 'Missing IHDR chunk')
  return {
    width: buffer.readUInt32BE(16),
    height: buffer.readUInt32BE(20),
  }
}

test('Icon #4 assets exist with valid SVG, PNG dimensions, and multi-size ICO entries', () => {
  const iconSvg = fs.readFileSync(path.join(ASSETS_DIR, 'icon.svg'), 'utf8').trim()
  const faviconSvg = fs
    .readFileSync(path.join(REPO_ROOT, 'frontend', 'public', 'favicon.svg'), 'utf8')
    .trim()
  assert.equal(iconSvg, faviconSvg)
  assert.match(iconSvg, /viewBox="0 0 128 128"/)
  assert.match(iconSvg, /#f0be52/)

  const png512 = fs.readFileSync(path.join(ASSETS_DIR, 'icon.png'))
  assert.deepEqual(readPngDimensions(png512), { width: 512, height: 512 })

  const ico = fs.readFileSync(path.join(ASSETS_DIR, 'icon.ico'))
  assert.equal(ico.readUInt16LE(0), 0, 'ICO reserved field must be 0')
  assert.equal(ico.readUInt16LE(2), 1, 'ICO type field must be 1')
  assert.equal(ico.readUInt16LE(4), 7, 'ICO must embed 7 sizes')

  const expectedSizes = [16, 24, 32, 48, 64, 128, 256]
  expectedSizes.forEach((expectedSize, index) => {
    const entryOffset = 6 + index * 16
    const widthByte = ico.readUInt8(entryOffset)
    const heightByte = ico.readUInt8(entryOffset + 1)
    const decodedSize = widthByte === 0 ? 256 : widthByte
    assert.equal(decodedSize, expectedSize)
    assert.equal(heightByte === 0 ? 256 : heightByte, expectedSize)

    const bytesInRes = ico.readUInt32LE(entryOffset + 8)
    const imageOffset = ico.readUInt32LE(entryOffset + 12)
    const embeddedPng = ico.subarray(imageOffset, imageOffset + bytesInRes)
    assert.deepEqual(readPngDimensions(embeddedPng), {
      width: expectedSize,
      height: expectedSize,
    })
  })
})

test('findFreePort returns a usable localhost TCP port', async () => {
  const port = await findFreePort()
  assert.ok(Number.isInteger(port) && port > 0 && port <= 65535)

  await new Promise((resolve, reject) => {
    const probe = net.createServer()
    probe.once('error', reject)
    probe.listen(port, '127.0.0.1', () => {
      probe.close((err) => (err ? reject(err) : resolve()))
    })
  })
})

test('resolvePaths handles dev mode, packaged mode, platform icons, and CHRONOS_DATA override', () => {
  const devWin = resolvePaths({
    desktopDir: DESKTOP_DIR,
    resourcesPath: '/ignored',
    isPackaged: false,
    userDataPath: '/ignored-user',
    env: {},
    platform: 'win32',
  })
  assert.equal(devWin.backendDir, path.resolve(DESKTOP_DIR, '../backend'))
  assert.equal(devWin.webDir, path.resolve(DESKTOP_DIR, '../frontend/dist'))
  assert.equal(devWin.dataDir, path.resolve(DESKTOP_DIR, '../data'))
  assert.equal(devWin.iconPath, path.join(DESKTOP_DIR, 'assets', 'icon.ico'))
  assert.equal(devWin.uvPath, null)

  const devLinuxOverride = resolvePaths({
    desktopDir: DESKTOP_DIR,
    resourcesPath: '/ignored',
    isPackaged: false,
    userDataPath: '/ignored-user',
    env: { CHRONOS_DATA: '/custom/chronos-data' },
    platform: 'linux',
  })
  assert.equal(devLinuxOverride.dataDir, path.resolve('/custom/chronos-data'))
  assert.equal(devLinuxOverride.iconPath, path.join(DESKTOP_DIR, 'assets', 'icon.png'))

  const packaged = resolvePaths({
    desktopDir: '/opt/Chronos/resources/app.asar',
    resourcesPath: '/opt/Chronos/resources',
    isPackaged: true,
    userDataPath: '/home/user/.config/Chronos',
    env: { CHRONOS_DATA: '   ' },
    platform: 'linux',
  })
  assert.equal(packaged.backendDir, path.join('/opt/Chronos/resources', 'backend'))
  assert.equal(packaged.webDir, path.join('/opt/Chronos/resources', 'frontend', 'dist'))
  assert.equal(packaged.dataDir, path.join('/home/user/.config/Chronos', 'data'))
  assert.equal(packaged.pythonDir, path.join('/home/user/.config/Chronos', 'python'))
  assert.equal(packaged.uvPath, path.join('/opt/Chronos/resources', 'bin', 'uv'))

  const packagedOverride = resolvePaths({
    desktopDir: '/opt/Chronos/resources/app.asar',
    resourcesPath: '/opt/Chronos/resources',
    isPackaged: true,
    userDataPath: '/home/user/.config/Chronos',
    env: { CHRONOS_DATA: '/mnt/fast-ssd/chronos' },
    platform: 'linux',
  })
  assert.equal(packagedOverride.dataDir, path.resolve('/mnt/fast-ssd/chronos'))

  const packagedWin = resolvePaths({
    desktopDir: 'app',
    resourcesPath: 'resources',
    isPackaged: true,
    userDataPath: 'user',
    env: {},
    platform: 'win32',
  })
  assert.equal(packagedWin.uvPath, path.join('resources', 'bin', 'uv.exe'))
})

test('relative CHRONOS_DATA uses the launcher directory even in the backend process', () => {
  for (const isPackaged of [false, true]) {
    const env = { CHRONOS_DATA: '  ./custom-folder  ' }
    const paths = resolvePaths({
      desktopDir: DESKTOP_DIR,
      resourcesPath: DESKTOP_DIR,
      userDataPath: DESKTOP_DIR,
      isPackaged,
      env,
    })
    assert.equal(paths.dataDir, path.resolve('custom-folder'))
    assert.equal(backendEnv({ paths, isPackaged, env }).CHRONOS_DATA, paths.dataDir)
  }
})

test('backendEnv keeps packages out of the installed app and finds uv in ~/.local/bin', () => {
  const paths = {
    webDir: 'web',
    dataDir: 'data',
    venvDir: path.join('user', 'venv'),
    pythonDir: path.join('user', 'python'),
  }
  const packaged = backendEnv({ paths, isPackaged: true, env: { PATH: 'sys' }, homeDir: 'home' })
  assert.equal(packaged.PATH, ['sys', path.join('home', '.local', 'bin')].join(path.delimiter))
  assert.equal(packaged.UV_PROJECT_ENVIRONMENT, paths.venvDir)
  assert.equal(packaged.PYTHONDONTWRITEBYTECODE, '1')
  assert.equal(packaged.UV_PYTHON_INSTALL_DIR, paths.pythonDir)
  const dev = (env) => backendEnv({ paths, isPackaged: false, env })
  assert.equal('PYTHONDONTWRITEBYTECODE' in dev({}), false)
  assert.equal('UV_PYTHON_INSTALL_DIR' in dev({}), false)
  assert.equal(dev({ PYTHONDONTWRITEBYTECODE: '1' }).PYTHONDONTWRITEBYTECODE, '1')
})

/** A backend that runs the real start code against a tiny app. Needs backend/.venv. */
function createStubBackend(t, { files = {}, ...options } = {}) {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'chronos-backend-'))
  const backendDir = path.join(tempDir, 'backend')
  fs.mkdirSync(path.join(backendDir, 'chronos'), { recursive: true })
  fs.writeFileSync(
    path.join(backendDir, 'chronos', 'app.py'),
    'from fastapi import FastAPI\napp = FastAPI()\n' +
      '@app.get("/api/health")\ndef health(): return {"status": "ok"}\n',
  )
  for (const [name, text] of Object.entries(files)) fs.writeFileSync(path.join(backendDir, name), text)
  const paths = {
    backendDir,
    webDir: tempDir,
    dataDir: path.join(tempDir, 'data'),
    venvDir: path.join(REPO_ROOT, 'backend', '.venv'),
    ...options.paths,
  }
  // Only the Electron fee-defaults test needs the real application port.
  const backend = createBackend({ isPackaged: false, preferredPort: 0, ...options, paths })
  t.after(async () => {
    await backend.stop()
    fs.rmSync(tempDir, { recursive: true, force: true })
  })
  return { backend, paths }
}

async function listen(t, port, headers = {}) {
  const server = http.createServer((_request, response) => {
    response.writeHead(200, headers).end('{"status":"ok"}')
  })
  t.after(() => server.close())
  server.listen(port, '127.0.0.1')
  await once(server, 'listening')
  return server
}

test('the backend uses its own port, another one while that is busy, then its own again', async (t) => {
  const preferredPort = await findFreePort()
  const own = `http://127.0.0.1:${preferredPort}`
  const { backend } = createStubBackend(t, { preferredPort })
  assert.equal(await backend.start(), own)

  await stopBackend(backend.getChild())
  const other = await listen(t, preferredPort)
  assert.notEqual(await backend.start(), own)

  await stopBackend(backend.getChild())
  other.close()
  other.closeAllConnections()
  assert.equal(await backend.start(), own)
})

test('the backend moves on when another server takes the port between check and start', async (t) => {
  const preferredPort = await findFreePort()
  const { backend } = createStubBackend(t, { preferredPort })
  const starting = backend.start()
  while (!backend.getChild()) await new Promise((resolve) => setImmediate(resolve))
  await listen(t, preferredPort)

  assert.notEqual(new URL(await starting).port, String(preferredPort))
  assert.ok(backend.isRunning())
})

test('the backend moves on when the port was taken only for a moment', async (t) => {
  const preferredPort = await findFreePort()
  const { backend } = createStubBackend(t, { preferredPort })
  const starting = backend.start()
  while (!backend.getChild()) await new Promise((resolve) => setImmediate(resolve))
  const other = await listen(t, preferredPort)
  backend.getChild().once('exit', () => {
    other.close()
    other.closeAllConnections()
  })

  await starting
  assert.ok(backend.isRunning())
})

test('a data folder that cannot be created is named', async (t) => {
  const file = fileURLToPath(import.meta.url)
  const { backend } = createStubBackend(t, { paths: { dataDir: path.join(file, 'data') } })
  await assert.rejects(backend.start(), (err) => {
    assert.ok(err.message.includes(path.join(file, 'data')))
    assert.match(err.message, /CHRONOS_DATA/)
    return true
  })
})

test('install recovery refuses data in the venv before creating or deleting folders', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'chronos-recovery-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const profile = path.join(root, 'profile')
  fs.mkdirSync(profile)
  const venvDir = path.join(profile, 'venv')
  const alias = path.join(root, 'alias')
  fs.symlinkSync(profile, alias, 'junction')

  async function refuse(dataDir, packages = venvDir) {
    const { backend } = createStubBackend(t, {
      isPackaged: true,
      files: { 'uv.lock': 'new lock' },
      paths: { dataDir, venvDir: packages },
      env: { PATH: '' },
    })
    await assert.rejects(backend.start(), /CHRONOS_DATA.*outside.*venv/)
    assert.equal(backend.getChild(), null)
  }

  await refuse(path.join(alias, 'venv', 'missing'))
  assert.equal(fs.existsSync(venvDir), false)
  const nested = path.join(venvDir, 'sessions')
  fs.mkdirSync(nested, { recursive: true })
  const database = path.join(nested, 'chronos.db')
  fs.writeFileSync(database, 'preserve me')
  await refuse(venvDir)
  await refuse(nested)
  await refuse(path.join(alias, 'venv', 'sessions'))
  await refuse(nested, path.join(alias, 'venv'))
  assert.equal(fs.readFileSync(database, 'utf8'), 'preserve me')
})

test('an unfinished install starts over and a finished one is kept', async (t) => {
  const venvDir = fs.mkdtempSync(path.join(os.tmpdir(), 'chronos-venv-'))
  t.after(() => fs.rmSync(venvDir, { recursive: true, force: true }))
  const { backend } = createStubBackend(t, {
    isPackaged: true,
    paths: { venvDir },
    env: { ...process.env, UV_PROJECT_ENVIRONMENT: venvDir, UV_CONCURRENT_INSTALLS: '1' },
    // Without dependencies uv needs no internet, and the start then ends at the missing uvicorn.
    files: {
      'pyproject.toml':
        '[project]\nname = "chronos"\nversion = "0"\nrequires-python = ">=3.12"\n',
      'uv.lock':
        'version = 1\nrequires-python = ">=3.12"\n\n' +
        '[[package]]\nname = "chronos"\nversion = "0"\nsource = { virtual = "." }\n',
    },
  })
  const install = () => assert.rejects(backend.start(), /No module named 'uvicorn'/)
  const leftover = path.join(venvDir, 'leftover')

  assert.equal(backend.needsInstall(), true)
  await install()
  assert.equal(backend.needsInstall(), false)

  fs.writeFileSync(leftover, '')
  await install()
  assert.ok(fs.existsSync(leftover))

  // The lock file is copied last, so without it the install was cut short.
  fs.rmSync(path.join(venvDir, 'uv.lock'))
  assert.equal(backend.needsInstall(), true)
  await install()
  assert.equal(fs.existsSync(leftover), false)
})

test('stopping during startup rejects the start and leaves nothing running', async (t) => {
  const { backend } = createStubBackend(t)
  const starting = backend.start()
  while (!backend.getChild()) await new Promise((resolve) => setImmediate(resolve))
  await Promise.all([backend.stop(), assert.rejects(starting)])
  assert.equal(backend.isRunning(), false)
  await assert.rejects(backend.start(), /closing/)
})

test('a missing uv is explained with the install link', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'chronos-missing-uv-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const { backend } = createStubBackend(t, {
    paths: { venvDir: path.join(root, 'venv') },
    env: { PATH: '' },
  })
  await assert.rejects(backend.start(), /https:\/\/docs\.astral\.sh\/uv\//)
})

test('a bundled uv is used without any uv on PATH, and PATH is the fallback', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'chronos-bundled-uv-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const start = (uvPath) =>
    createStubBackend(t, {
      isPackaged: true,
      paths: { venvDir: path.join(root, 'venv'), uvPath },
      env: { PATH: '' },
      // Node stands in for uv: `node sync --frozen ...` runs this file.
      files: { sync: 'console.log("bundled", ...process.argv.slice(2)); process.exit(3)' },
    }).backend.start()

  await assert.rejects(start(process.execPath), /\(3\)[^]*bundled --frozen --no-dev/)
  await assert.rejects(start(path.join(root, 'missing', 'uv')), /https:\/\/docs\.astral\.sh\/uv\//)
})

test(
  'the backend exits when Electron is gone',
  { skip: process.platform === 'win32' && 'Windows ends it through a job object' },
  async (t) => {
    const { backend } = createStubBackend(t)
    await backend.start()
    const exited = once(backend.getChild(), 'exit')
    backend.getChild().stdin.destroy()
    await exited
  },
)

const runningChild = { pid: 1, exitCode: null, signalCode: null }

test('waitForHealth accepts only the server of this launch', async (t) => {
  const { port } = (await listen(t, 0, { 'X-Chronos-Launch': 'mine' })).address()
  const wait = (launchId) =>
    waitForHealth(`http://127.0.0.1:${port}`, {
      timeoutMs: 500,
      child: runningChild,
      getLogs: () => 'INFO: Waiting for lock',
      launchId,
    })
  await wait('mine')
  await assert.rejects(wait('theirs'), /did not answer within[^]*INFO: Waiting for lock/)
})

test('waitForHealth fails at once, with the log, when the backend stops early', async () => {
  const port = await findFreePort()
  const startedAt = Date.now()
  await assert.rejects(
    waitForHealth(`http://127.0.0.1:${port}`, {
      timeoutMs: 20_000,
      child: { ...runningChild, exitCode: 1 },
      getLogs: () => 'ModuleNotFoundError: No module named uvicorn',
    }),
    /stopped early \(code 1\)[^]*No module named uvicorn/,
  )
  assert.ok(Date.now() - startedAt < 5_000)
})

test('sanitizeWindowBounds clamps dimensions, preserves visible bounds, and resets off-screen windows', () => {
  const primaryOnly = [{ workArea: { x: 0, y: 0, width: 1920, height: 1040 } }]
  const dualDisplays = [
    { workArea: { x: 0, y: 0, width: 1920, height: 1040 } },
    { workArea: { x: 1920, y: 0, width: 2560, height: 1400 } },
  ]

  assert.deepEqual(sanitizeWindowBounds(null, primaryOnly), DEFAULT_WINDOW_STATE)

  const clamped = sanitizeWindowBounds(
    { x: 100, y: 80, width: 640, height: 480, isMaximized: true },
    primaryOnly,
  )
  assert.deepEqual(clamped, {
    x: 100,
    y: 80,
    width: MIN_WINDOW_WIDTH,
    height: MIN_WINDOW_HEIGHT,
    isMaximized: true,
  })

  const onSecondMonitor = sanitizeWindowBounds(
    { x: 2100, y: 120, width: 1600, height: 950, isMaximized: false },
    dualDisplays,
  )
  assert.deepEqual(onSecondMonitor, {
    x: 2100,
    y: 120,
    width: 1600,
    height: 950,
    isMaximized: false,
  })

  const unpluggedMonitor = sanitizeWindowBounds(
    { x: 2100, y: 120, width: 1600, height: 950, isMaximized: false },
    primaryOnly,
  )
  assert.deepEqual(unpluggedMonitor, {
    width: 1600,
    height: 950,
    isMaximized: false,
  })
  assert.equal('x' in unpluggedMonitor, false)
  assert.equal('y' in unpluggedMonitor, false)
})

test('loadWindowState and saveWindowState round-trip cleanly and tolerate missing/corrupt files', () => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'chronos-winstate-'))
  const statePath = path.join(tempDir, 'nested', 'window-state.json')
  const displays = [{ workArea: { x: 0, y: 0, width: 1920, height: 1040 } }]

  try {
    assert.deepEqual(loadWindowState(statePath, displays), DEFAULT_WINDOW_STATE)

    saveWindowState(statePath, { x: 140, y: 60, width: 1500, height: 920, isMaximized: true })
    assert.deepEqual(loadWindowState(statePath, displays), {
      x: 140,
      y: 60,
      width: 1500,
      height: 920,
      isMaximized: true,
    })

    fs.writeFileSync(statePath, '{not valid json', 'utf8')
    assert.deepEqual(loadWindowState(statePath, displays), DEFAULT_WINDOW_STATE)
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true })
  }
})

test('stopBackend ends a running process and accepts one that is gone', async () => {
  await stopBackend(null)
  const sleeper = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], {
    stdio: 'ignore',
    windowsHide: true,
  })
  await Promise.all([stopBackend(sleeper), stopBackend(sleeper)])
  await stopBackend(sleeper)
  assert.throws(() => process.kill(sleeper.pid, 0), { code: 'ESRCH' })
})
