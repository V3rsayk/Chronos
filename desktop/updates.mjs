export const RELEASES_URL = 'https://github.com/V3rsayk/Chronos/releases/latest'

export async function checkForStartupUpdate({ updater, ask, openRelease, canPrompt, manualInstall }) {
  updater.autoDownload = false
  updater.autoInstallOnAppQuit = false
  updater.allowPrerelease = false
  updater.allowDowngrade = false

  const result = await updater.checkForUpdates()
  if (!result?.isUpdateAvailable || !canPrompt()) return

  const version = result.updateInfo.version
  const { response } = await ask({
    type: 'info',
    title: 'Chronos update',
    message: `Chronos ${version} is available.`,
    ...(manualInstall ? { detail: 'Download the new Debian package from GitHub to update.' } : {}),
    buttons: [manualInstall ? 'Open downloads' : 'Download update', 'Later'],
    defaultId: 1,
    cancelId: 1,
    noLink: true,
  })
  if (response !== 0 || !canPrompt()) return
  if (manualInstall) {
    await openRelease(RELEASES_URL)
    return
  }

  try {
    await updater.downloadUpdate()
  } catch {
    if (canPrompt()) {
      await ask({
        type: 'warning',
        title: 'Chronos update',
        message: 'Chronos could not download the update.',
        detail: 'Try again the next time you open Chronos.',
      })
    }
    return
  }
  if (!canPrompt()) return
  const install = await ask({
    type: 'info',
    title: 'Chronos update',
    message: `Chronos ${version} is ready to install.`,
    buttons: ['Restart and update', 'Later'],
    defaultId: 1,
    cancelId: 1,
    noLink: true,
  })
  if (install.response === 0 && canPrompt()) updater.quitAndInstall(false, true)
}
