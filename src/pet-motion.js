'use strict'

// Pure animation state resolver and skin asset loader for animated WebM skins (e.g. DeepSeek-chan).
// Kept free of Electron imports so it can be unit-tested directly under Node.

const fs = require('fs')
const path = require('path')
const { pathToFileURL } = require('url')
const core = require('./renderer/motion-core')

// Chromium's <video> media pipeline cannot reliably stream file:// WebMs from inside app.asar.
// When packaged with electron-builder asarUnpack, rewrite app.asar -> app.asar.unpacked if present.
function resolveUnpackedAssetPath(filePath, existsFn = fs.existsSync) {
  if (typeof filePath !== 'string') return filePath
  const sepPattern = /([\\/])app\.asar([\\/])/i
  if (!sepPattern.test(filePath)) return filePath
  const unpacked = filePath.replace(sepPattern, '$1app.asar.unpacked$2')
  return existsFn(unpacked) ? unpacked : filePath
}

// Loads all available <id>.webm video URLs under <skinDir>/videos/.
function loadAnimatedSkinManifest(skinDir, existsFn = fs.existsSync) {
  const videosDir = path.join(skinDir, 'videos')
  const videos = {}
  for (const id of core.ANIMATION_IDS) {
    const rawPath = path.join(videosDir, `${id}.webm`)
    const resolved = resolveUnpackedAssetPath(rawPath, existsFn)
    if (existsFn(resolved)) {
      videos[id] = pathToFileURL(resolved).href
    }
  }
  const fallbackRaw = path.join(skinDir, 'character.png')
  return {
    fallbackUrl: existsFn(fallbackRaw) ? pathToFileURL(fallbackRaw).href : null,
    videos,
  }
}

module.exports = {
  ...core,
  resolveUnpackedAssetPath,
  loadAnimatedSkinManifest,
}
