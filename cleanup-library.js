// Vax Library Cleanup — removes duplicates (by hash) and tiny files
// Run: node cleanup-library.js

const fs = require('fs')
const path = require('path')
const crypto = require('crypto')

const LIBRARY_DIR = path.join(process.env.USERPROFILE || process.env.HOME, 'Vax', 'data', 'library')
const MIN_SIZE_BYTES = 50 * 1024  // 50KB minimum

const imageExts = new Set(['.jpg', '.jpeg', '.png', '.webp'])

function hashFile(filePath) {
  const buf = fs.readFileSync(filePath)
  return crypto.createHash('md5').update(buf).digest('hex')
}

function run() {
  const files = fs.readdirSync(LIBRARY_DIR)
  const imageFiles = files.filter(f => imageExts.has(path.extname(f).toLowerCase()))

  const seen = new Map()   // hash -> first filename
  let removed = 0
  let kept = 0

  for (const file of imageFiles) {
    const filePath = path.join(LIBRARY_DIR, file)
    const stat = fs.statSync(filePath)
    const id = path.basename(file, path.extname(file))
    const metaPath = path.join(LIBRARY_DIR, `${id}.json`)

    // Kill tiny files
    if (stat.size < MIN_SIZE_BYTES) {
      console.log(`[TINY]  ${file} (${Math.round(stat.size / 1024)}KB)`)
      fs.unlinkSync(filePath)
      if (fs.existsSync(metaPath)) fs.unlinkSync(metaPath)
      removed++
      continue
    }

    // Kill duplicates
    const hash = hashFile(filePath)
    if (seen.has(hash)) {
      console.log(`[DUPE]  ${file} — same as ${seen.get(hash)}`)
      fs.unlinkSync(filePath)
      if (fs.existsSync(metaPath)) fs.unlinkSync(metaPath)
      removed++
    } else {
      seen.set(hash, file)
      kept++
    }
  }

  console.log(`\nDone — removed ${removed}, kept ${kept}`)
}

run()
