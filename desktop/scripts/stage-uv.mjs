// Copies this computer's uv.exe to .stage/win, from where electron-builder bundles it.
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const DESKTOP_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const target = path.join(DESKTOP_DIR, '.stage', 'win', 'uv.exe')

const folders = (process.env.PATH ?? '').split(path.delimiter).filter(Boolean)
const source = [...folders, path.join(os.homedir(), '.local', 'bin')]
  .map((folder) => path.join(folder, 'uv.exe'))
  .find((file) => fs.existsSync(file))

if (!source) {
  console.error(
    'uv.exe was not found on PATH or in ~/.local/bin, and the Windows app bundles it.\n' +
      'Install uv from https://docs.astral.sh/uv/ and build again.',
  )
  process.exit(1)
}

fs.mkdirSync(path.dirname(target), { recursive: true })
fs.copyFileSync(source, target)

// Some package managers put a small launcher on PATH that does not work once copied.
try {
  const version = execFileSync(target, ['--version'], { encoding: 'utf8' }).trim()
  console.log(`Staged ${version} from ${source}`)
} catch (error) {
  fs.rmSync(target, { force: true })
  console.error(`The copy of ${source} does not run, so it cannot be bundled.\n${error.message}`)
  process.exit(1)
}
