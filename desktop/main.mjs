import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { app, BrowserWindow, dialog, Menu, screen, session, shell } from 'electron'
import { createBackend, resolvePaths } from './backend.mjs'
import { checkForStartupUpdate } from './updates.mjs'
import {
  loadWindowState,
  MIN_WINDOW_HEIGHT,
  MIN_WINDOW_WIDTH,
  saveWindowState,
} from './windowState.mjs'

const APP_ID = 'com.chronos.desktop'
const BACKGROUND_COLOR = '#061f27'
const SPLASH_WIDTH = 360
const SPLASH_HEIGHT = 260
const STATE_SAVE_DEBOUNCE_MS = 250
// The app keeps its origin across upgrades, so revalidate the HTML before loading its bundles.
const APP_NAVIGATION_OPTIONS = { extraHeaders: 'Cache-Control: no-cache\r\n' }

const DESKTOP_DIR = path.dirname(fileURLToPath(import.meta.url))

let mainWindow = null
let splashWindow = null
let backend = null
let baseUrl = ''
let isQuitting = false

if (process.platform === 'win32') {
  app.setAppUserModelId(APP_ID)
}

function focusMainWindow() {
  if (!mainWindow || mainWindow.isDestroyed()) return
  if (mainWindow.isMinimized()) mainWindow.restore()
  mainWindow.show()
  mainWindow.focus()
}

function closeSplashWindow() {
  if (!splashWindow || splashWindow.isDestroyed()) return
  splashWindow.close()
  splashWindow = null
}

function createSplashWindow(iconPath, isInstalling) {
  const win = new BrowserWindow({
    width: SPLASH_WIDTH,
    height: SPLASH_HEIGHT,
    backgroundColor: BACKGROUND_COLOR,
    resizable: false,
    frame: false,
    center: true,
    show: false,
    skipTaskbar: false,
    icon: iconPath,
    webPreferences: {
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  })
  win.once('ready-to-show', () => {
    if (!win.isDestroyed()) win.show()
  })
  void win.loadFile(path.join(DESKTOP_DIR, 'splash.html'), {
    hash: isInstalling ? 'installing' : '',
  })
  return win
}

function isExternalHttpUrl(url) {
  try {
    const parsed = new URL(url)
    return parsed.protocol === 'http:' || parsed.protocol === 'https:'
  } catch {
    return false
  }
}

function attachSecurityGuards(webContents) {
  webContents.setWindowOpenHandler(({ url }) => {
    if (isExternalHttpUrl(url)) {
      void shell.openExternal(url)
    }
    return { action: 'deny' }
  })

  webContents.on('will-navigate', (event, url) => {
    try {
      if (new URL(url).origin === baseUrl) return
    } catch {
      // Invalid URLs are blocked below.
    }
    event.preventDefault()
    if (isExternalHttpUrl(url)) {
      void shell.openExternal(url)
    }
  })
}

function attachKeyboardShortcuts(win) {
  win.webContents.on('before-input-event', (event, input) => {
    if (input.type !== 'keyDown') return

    if (input.key === 'F11') {
      event.preventDefault()
      win.setFullScreen(!win.isFullScreen())
      return
    }

    const isDevToolsChord =
      (input.control || input.meta) && input.shift && input.key.toLowerCase() === 'i'
    if (isDevToolsChord) {
      event.preventDefault()
      win.webContents.toggleDevTools()
    }
  })
}

function trackWindowState(win, stateFile, initialState) {
  let normalBounds = {
    width: initialState.width,
    height: initialState.height,
    ...(initialState.x !== undefined ? { x: initialState.x, y: initialState.y } : {}),
  }
  let saveTimer = null

  const captureNormalBounds = () => {
    if (win.isDestroyed() || win.isMaximized() || win.isMinimized() || win.isFullScreen()) {
      return
    }
    normalBounds = win.getBounds()
  }

  const persist = () => {
    if (win.isDestroyed()) return
    captureNormalBounds()
    try {
      saveWindowState(stateFile, {
        ...normalBounds,
        isMaximized: win.isMaximized(),
      })
    } catch {
      // Ignore non-fatal persistence errors.
    }
  }

  const schedulePersist = () => {
    clearTimeout(saveTimer)
    saveTimer = setTimeout(persist, STATE_SAVE_DEBOUNCE_MS)
  }

  win.on('resize', schedulePersist)
  win.on('move', schedulePersist)
  win.on('maximize', persist)
  win.on('unmaximize', persist)
  win.on('close', () => {
    clearTimeout(saveTimer)
    persist()
  })
}

function createMainWindow(iconPath, savedState) {
  const win = new BrowserWindow({
    width: savedState.width,
    height: savedState.height,
    ...(savedState.x !== undefined ? { x: savedState.x, y: savedState.y } : {}),
    minWidth: MIN_WINDOW_WIDTH,
    minHeight: MIN_WINDOW_HEIGHT,
    backgroundColor: BACKGROUND_COLOR,
    icon: iconPath,
    autoHideMenuBar: true,
    show: false,
    title: 'Chronos',
    webPreferences: {
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  })

  attachSecurityGuards(win.webContents)
  attachKeyboardShortcuts(win)
  return win
}

async function startApplication() {
  Menu.setApplicationMenu(null)
  session.defaultSession.setPermissionRequestHandler((_webContents, _permission, allow) => allow(false))
  session.defaultSession.setPermissionCheckHandler(() => false)

  const paths = resolvePaths({
    desktopDir: DESKTOP_DIR,
    resourcesPath: process.resourcesPath,
    isPackaged: app.isPackaged,
    userDataPath: app.getPath('userData'),
    env: process.env,
    platform: process.platform,
  })

  const indexHtmlPath = path.join(paths.webDir, 'index.html')
  if (!fs.existsSync(indexHtmlPath)) {
    throw new Error(
      `Frontend build not found at ${indexHtmlPath}. Run "npm run build" in frontend/ first.`,
    )
  }

  backend = createBackend({ paths, isPackaged: app.isPackaged })
  splashWindow = createSplashWindow(paths.iconPath, backend.needsInstall())
  baseUrl = await backend.start()
  if (isQuitting) return

  const stateFile = path.join(app.getPath('userData'), 'window-state.json')
  const savedState = loadWindowState(stateFile, screen.getAllDisplays())
  mainWindow = createMainWindow(paths.iconPath, savedState)
  trackWindowState(mainWindow, stateFile, savedState)

  let hasShownMain = false
  const revealMainWindow = () => {
    if (hasShownMain || !mainWindow || mainWindow.isDestroyed()) return
    hasShownMain = true
    if (savedState.isMaximized) mainWindow.maximize()
    mainWindow.show()
    closeSplashWindow()
  }

  mainWindow.once('ready-to-show', revealMainWindow)
  mainWindow.webContents.once('did-finish-load', revealMainWindow)
  mainWindow.on('closed', () => {
    mainWindow = null
  })

  await mainWindow.loadURL(`${baseUrl}/`, APP_NAVIGATION_OPTIONS)
  watchBackend()
  void checkForDesktopUpdate()
}

async function checkForDesktopUpdate() {
  if (!app.isPackaged || isQuitting) return
  // An offline launch or an older release without a manifest must still open normally.
  try {
    const windowsInstaller = process.platform === 'win32' && !process.env.PORTABLE_EXECUTABLE_FILE
    const appImage = process.platform === 'linux' && Boolean(process.env.APPIMAGE)
    const packageTypeFile = path.join(process.resourcesPath, 'package-type')
    const deb = process.platform === 'linux' && !appImage &&
      fs.existsSync(packageTypeFile) && fs.readFileSync(packageTypeFile, 'utf8').trim() === 'deb'
    if (!windowsInstaller && !appImage && !deb) return

    const { default: updaterModule } = await import('electron-updater')
    const updater = appImage ? new updaterModule.AppImageUpdater() : updaterModule.autoUpdater
    updater.on('error', (error) => console.warn('Chronos update error:', error.message))
    await checkForStartupUpdate({
      updater,
      ask: (options) => dialog.showMessageBox(mainWindow, options),
      openRelease: (url) => shell.openExternal(url),
      canPrompt: () => !isQuitting && mainWindow !== null && !mainWindow.isDestroyed(),
      manualInstall: deb,
    })
  } catch (error) {
    console.warn('Chronos could not check for or download an update:', error.message)
  }
}

function watchBackend() {
  if (!backend.isRunning()) return void offerRestart()
  backend.getChild().once('exit', () => void offerRestart())
}

async function offerRestart() {
  if (isQuitting) return
  const { response } = await dialog.showMessageBox(mainWindow, {
    type: 'error',
    title: 'Chronos',
    message: 'The Chronos backend stopped unexpectedly.',
    detail: backend.getLogs() || 'It left no error message.',
    buttons: ['Restart', 'Quit'],
    defaultId: 0,
    cancelId: 1,
    noLink: true,
  })
  if (isQuitting) return
  if (response !== 0) return app.quit()

  try {
    const page = new URL(mainWindow.webContents.getURL())
    baseUrl = await backend.start()
    if (isQuitting) return
    if (page.origin === baseUrl) mainWindow.webContents.reloadIgnoringCache()
    else await mainWindow.loadURL(`${baseUrl}/${page.hash}`, APP_NAVIGATION_OPTIONS)
    watchBackend()
  } catch (error) {
    await handleStartupError(error)
  }
}

async function handleStartupError(error) {
  await backend?.stop()
  if (isQuitting) return
  dialog.showErrorBox('Chronos failed to start', error.message)
  app.exit(1)
}

function installLifecycleHooks() {
  app.on('before-quit', () => {
    isQuitting = true
  })
  app.on('will-quit', (event) => {
    if (!backend?.isRunning()) return
    event.preventDefault()
    void backend.stop().finally(() => app.exit())
  })
  app.on('window-all-closed', () => app.quit())

  process.on('SIGINT', () => app.quit())
  process.on('SIGTERM', () => app.quit())
}

if (!app.requestSingleInstanceLock()) {
  app.quit()
} else {
  app.on('second-instance', focusMainWindow)
  installLifecycleHooks()
  void app.whenReady().then(startApplication).catch(handleStartupError)
}
