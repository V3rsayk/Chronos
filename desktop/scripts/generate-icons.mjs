import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { Resvg } from '@resvg/resvg-js'

const ICO_SIZES = [16, 24, 32, 48, 64, 128, 256]
const ICON_DIR_HEADER_BYTES = 6
const ICON_DIR_ENTRY_BYTES = 16

export function renderSvgToPng(svgContent, size) {
  const resvg = new Resvg(svgContent, {
    fitTo: { mode: 'width', value: size },
  })
  return Buffer.from(resvg.render().asPng())
}

export function packPngsToIco(entries) {
  const header = Buffer.alloc(ICON_DIR_HEADER_BYTES)
  header.writeUInt16LE(0, 0)
  header.writeUInt16LE(1, 2)
  header.writeUInt16LE(entries.length, 4)

  let imageOffset = ICON_DIR_HEADER_BYTES + entries.length * ICON_DIR_ENTRY_BYTES
  const directory = Buffer.alloc(entries.length * ICON_DIR_ENTRY_BYTES)

  entries.forEach(({ size, png }, index) => {
    const entryOffset = index * ICON_DIR_ENTRY_BYTES
    const dimensionByte = size >= 256 ? 0 : size
    directory.writeUInt8(dimensionByte, entryOffset)
    directory.writeUInt8(dimensionByte, entryOffset + 1)
    directory.writeUInt8(0, entryOffset + 2)
    directory.writeUInt8(0, entryOffset + 3)
    directory.writeUInt16LE(1, entryOffset + 4)
    directory.writeUInt16LE(32, entryOffset + 6)
    directory.writeUInt32LE(png.length, entryOffset + 8)
    directory.writeUInt32LE(imageOffset, entryOffset + 12)
    imageOffset += png.length
  })

  return Buffer.concat([header, directory, ...entries.map((entry) => entry.png)])
}

export function generateIcons(assetsDir) {
  const svgPath = path.join(assetsDir, 'icon.svg')
  const svgContent = fs.readFileSync(svgPath, 'utf8')

  const png512 = renderSvgToPng(svgContent, 512)
  fs.writeFileSync(path.join(assetsDir, 'icon.png'), png512)

  const icoEntries = ICO_SIZES.map((size) => ({
    size,
    png: renderSvgToPng(svgContent, size),
  }))

  const icoBuffer = packPngsToIco(icoEntries)
  fs.writeFileSync(path.join(assetsDir, 'icon.ico'), icoBuffer)

  return {
    iconPngPath: path.join(assetsDir, 'icon.png'),
    iconIcoPath: path.join(assetsDir, 'icon.ico'),
    icoSizes: ICO_SIZES,
  }
}

const isDirectRun =
  process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href

if (isDirectRun) {
  const scriptDir = path.dirname(fileURLToPath(import.meta.url))
  const assetsDir = path.resolve(scriptDir, '../assets')
  const output = generateIcons(assetsDir)
  console.log(
    `Generated icons: ${path.basename(output.iconPngPath)} (512px), ` +
      `${path.basename(output.iconIcoPath)} (${output.icoSizes.join(', ')}px)`,
  )
}
