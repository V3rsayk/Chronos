import assert from 'node:assert/strict'
import test from 'node:test'
import { checkForStartupUpdate, RELEASES_URL } from '../updates.mjs'

function fixture(responses, { available = true, manualInstall = false } = {}) {
  const calls = []
  const updater = {
    async checkForUpdates() {
      calls.push('check')
      return { isUpdateAvailable: available, updateInfo: { version: '2.1.0' } }
    },
    async downloadUpdate() { calls.push('download') },
    quitAndInstall(silent, relaunch) { calls.push(['install', silent, relaunch]) },
  }
  const run = () => checkForStartupUpdate({
    updater,
    manualInstall,
    canPrompt: () => true,
    ask: async ({ buttons }) => {
      calls.push(buttons[0])
      return { response: responses.shift() }
    },
    openRelease: async (url) => calls.push(url),
  })
  return { calls, run, updater }
}

test('up-to-date startup stays quiet', async () => {
  const { calls, run } = fixture([], { available: false })
  await run()
  assert.deepEqual(calls, ['check'])
})

test('downloads and restarts only after both confirmations', async () => {
  const { calls, run, updater } = fixture([0, 0])
  await run()
  assert.equal(updater.autoDownload, false)
  assert.equal(updater.autoInstallOnAppQuit, false)
  assert.equal(updater.allowPrerelease, false)
  assert.equal(updater.allowDowngrade, false)
  assert.deepEqual(calls, ['check', 'Download update', 'download', 'Restart and update', ['install', false, true]])
})

test('Later skips download or installation', async () => {
  for (const [responses, expected] of [
    [[1], ['check', 'Download update']],
    [[0, 1], ['check', 'Download update', 'download', 'Restart and update']],
  ]) {
    const { calls, run } = fixture(responses)
    await run()
    assert.deepEqual(calls, expected)
  }
})

test('Debian opens official downloads and does not invoke a privileged installer', async () => {
  const { calls, run } = fixture([0], { manualInstall: true })
  await run()
  assert.deepEqual(calls, ['check', 'Open downloads', RELEASES_URL])
})
