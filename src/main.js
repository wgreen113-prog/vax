const { app, BrowserWindow, ipcMain, dialog, shell } = require('electron')
const path = require('path')
const fs = require('fs')
const os = require('os')
const http = require('http')
const https = require('https')
const crypto = require('crypto')
const express = require('express')
const { intakeStructured } = require('./pipeline/intake')
const { analyzeGeneration } = require('./pipeline/vision-critique')

const HOME = os.homedir()
const VAX_DIR = path.join(__dirname, '..', 'data')
const LIBRARY_DIR = path.join(VAX_DIR, 'library')
const OUTPUT_DIR = path.join(VAX_DIR, 'output')
const CONFIG_PATH = path.join(VAX_DIR, 'config.json')
const COMFY_HOST = 'http://127.0.0.1:8000'

// Ensure data dirs exist
;[VAX_DIR, LIBRARY_DIR, OUTPUT_DIR].forEach(d => {
  if (!fs.existsSync(d)) fs.mkdirSync(d, { recursive: true })
})

// Default config
const DEFAULT_CONFIG = {
  comfyHost: COMFY_HOST,
  ollamaHost: 'http://127.0.0.1:11434',
  ollamaModel: 'dolphin3',
  defaultSteps: 30,
  defaultCfg: 7,
  defaultSampler: 'euler',
  defaultScheduler: 'normal',
  defaultWidth: 1024,
  defaultHeight: 1024
}

function loadConfig() {
  try {
    if (fs.existsSync(CONFIG_PATH)) return { ...DEFAULT_CONFIG, ...JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8')) }
  } catch(e) {}
  return { ...DEFAULT_CONFIG }
}

function saveConfig(cfg) {
  fs.writeFileSync(CONFIG_PATH, JSON.stringify(cfg, null, 2))
}

// ── Vex Bridge — listens for prompts from Vex ────────────
const VAX_BRIDGE_PORT = 47288

const BRIDGE_MAX_BODY = 64 * 1024   // 64 KB cap — guards against memory-DoS

// Read a capped JSON body, then hand the parsed object to `onJson`. Replies 413
// on oversize and 400 on malformed JSON itself, so handlers only deal with valid
// objects. Shared by both bridge endpoints.
function readJsonBody(req, res, onJson) {
  let body = ''
  let aborted = false
  req.on('data', d => {
    if (aborted) return
    body += d
    if (body.length > BRIDGE_MAX_BODY) {   // reject oversized payloads
      aborted = true
      res.writeHead(413); res.end()
      req.destroy()
    }
  })
  req.on('end', () => {
    if (aborted) return
    try { onJson(JSON.parse(body)) }
    catch (e) { res.writeHead(400); res.end(JSON.stringify({ error: e.message })) }
  })
}

function startBridge() {
  const server = http.createServer((req, res) => {
    // CSRF guard: the legit caller is Vex's main process (Node), which sends no
    // Origin header. Any browser tab POSTing here WILL send one — reject those.
    if (req.headers.origin) { res.writeHead(403); res.end(); return }

    // DNS-rebinding guard: only accept our own loopback Host.
    const host = (req.headers.host || '').split(':')[0]
    if (host && host !== '127.0.0.1' && host !== 'localhost') { res.writeHead(403); res.end(); return }

    // Free-text path (legacy / quick): Vex sends a ready-made prompt string.
    if (req.method === 'POST' && req.url === '/prompt') {
      readJsonBody(req, res, (data) => {
        const prompt   = typeof data.prompt === 'string' ? data.prompt.slice(0, 8000) : ''
        const negative = typeof data.negative === 'string' ? data.negative.slice(0, 8000) : ''
        if (!prompt) { res.writeHead(400); res.end(JSON.stringify({ error: 'prompt required' })); return }
        if (win) win.webContents.send('vex-prompt', { prompt, negative })
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ ok: true }))
      })

    // Structured path: Vex sends the schema object; Vax validates + translates it
    // into a concise SDXL prompt. Invalid contracts are rejected, not generated.
    } else if (req.method === 'POST' && req.url === '/structured') {
      readJsonBody(req, res, (data) => {
        const { status, payload } = intakeStructured(data)
        if (status === 200 && win) {
          win.webContents.send('vex-prompt', {
            prompt: payload.prompt,
            negative: payload.negative,
            tokenEstimate: payload.tokenEstimate,
            warnings: payload.warnings,
            structured: true,
          })
        }
        res.writeHead(status, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify(payload))
      })

    // Preview path: validate + translate ONLY — no push to the UI, no generation.
    // Lets Vex's review-loop show the real prompt before the user commits.
    } else if (req.method === 'POST' && req.url === '/preview') {
      readJsonBody(req, res, (data) => {
        const { status, payload } = intakeStructured(data)
        res.writeHead(status, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify(payload))
      })

    } else {
      res.writeHead(404); res.end()
    }
  })
  server.listen(VAX_BRIDGE_PORT, '127.0.0.1', () => {
    console.log(`Vax bridge listening on 127.0.0.1:${VAX_BRIDGE_PORT}`)
  })
  server.on('error', (e) => console.warn('Vax bridge error:', e.message))
}

// ── Mobile API — HTTP bridge for the VexVax-Mobile app ──────────────────
// Separate from the Vex↔Vax bridge above (VAX_BRIDGE_PORT, 127.0.0.1-only,
// its own CSRF/DNS-rebinding guards since the legit caller is Vex's own
// process). This one is meant to be reached from a phone over Tailscale, so
// it binds 0.0.0.0 and requires a bearer token — Tailscale gates WHO can
// reach the port at all, the token is defense in depth on top of that.
const MOBILE_API_PORT = 47301

function ensureMobileToken() {
  const cfg_ = loadConfig()
  if (!cfg_.mobileToken) {
    cfg_.mobileToken = crypto.randomBytes(24).toString('hex')
    saveConfig(cfg_)
  }
  return cfg_.mobileToken
}

function startMobileApi() {
  const mobileApp = express()
  // Multiple IP-Adapter reference images as base64 data URLs in one request
  // add up fast — 6 references at ~2-3MB each already blows past a 15mb cap.
  mobileApp.use(express.json({ limit: '80mb' }))

  mobileApp.use((req, res, next) => {
    if (req.path === '/api/ping') return next() // unauthenticated health check
    const token = ensureMobileToken()
    if (req.headers.authorization !== `Bearer ${token}`) {
      return res.status(401).json({ error: 'unauthorized' })
    }
    next()
  })

  mobileApp.get('/api/ping', (req, res) => res.json({ ok: true, app: 'vax' }))

  mobileApp.get('/api/checkpoints', async (req, res) => res.json(await listCheckpoints()))
  mobileApp.get('/api/loras', async (req, res) => res.json(await listLoras()))
  mobileApp.get('/api/controlnets', async (req, res) => res.json(await listControlnets()))
  mobileApp.get('/api/library', (req, res) => res.json(listLibrary()))

  mobileApp.post('/api/generate', async (req, res) => {
    try {
      const result = await generateImage(req.body || {})
      res.json(result)
    } catch(e) {
      res.status(500).json({ success: false, error: e.message })
    }
  })

  mobileApp.listen(MOBILE_API_PORT, '0.0.0.0', () => {
    console.log(`Vax mobile API listening on 0.0.0.0:${MOBILE_API_PORT}`)
  })
}

// ── Window ──────────────────────────────────────────────
let win

function createWindow() {
  win = new BrowserWindow({
    width: 1280,
    height: 800,
    minWidth: 900,
    minHeight: 600,
    frame: false,
    backgroundColor: '#0a0a0a',
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true
    }
  })
  win.loadFile(path.join(__dirname, 'index.html'))

  // Security: links/window.open go to the real browser; the window can't be
  // navigated away from its own index.html.
  win.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:\/\//i.test(url)) shell.openExternal(url)
    return { action: 'deny' }
  })
  win.webContents.on('will-navigate', (e, url) => {
    if (!url.startsWith('file://')) {
      e.preventDefault()
      if (/^https?:\/\//i.test(url)) shell.openExternal(url)
    }
  })
}

app.whenReady().then(() => { createWindow(); startBridge(); startMobileApi() })
app.on('window-all-closed', () => { if (process.platform !== 'darwin') app.quit() })

// ── Window controls ──────────────────────────────────────
ipcMain.handle('window-minimize', () => win.minimize())
ipcMain.handle('window-maximize', () => { win.isMaximized() ? win.unmaximize() : win.maximize() })
ipcMain.handle('window-close',    () => win.close())

// ── Config ───────────────────────────────────────────────
ipcMain.handle('get-config', () => loadConfig())
ipcMain.handle('save-config', (_, cfg) => { saveConfig(cfg); return true })

// ── ComfyUI health check ──────────────────────────────────
ipcMain.handle('check-comfy', () => {
  return new Promise((resolve) => {
    const req = http.get(`${loadConfig().comfyHost}/system_stats`, (res) => {
      resolve({ online: res.statusCode === 200 })
    })
    req.on('error', () => resolve({ online: false }))
    req.setTimeout(3000, () => { req.destroy(); resolve({ online: false }) })
  })
})

// ── Reference library ────────────────────────────────────
// Import an image into the library — copies to library dir, saves metadata
ipcMain.handle('import-image', async (_, { srcPath, tags, name }) => {
  try {
    const ext = path.extname(srcPath).toLowerCase()
    const id = `ref-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`
    const destName = `${id}${ext}`
    const destPath = path.join(LIBRARY_DIR, destName)
    fs.copyFileSync(srcPath, destPath)
    const meta = { id, file: destName, name: name || path.basename(srcPath, ext), tags: tags || [], addedAt: new Date().toISOString() }
    fs.writeFileSync(path.join(LIBRARY_DIR, `${id}.json`), JSON.stringify(meta, null, 2))
    const buf = fs.readFileSync(destPath)
    const mime = ext === '.png' ? 'image/png' : ext === '.webp' ? 'image/webp' : 'image/jpeg'
    return { success: true, ref: { ...meta, dataUrl: `data:${mime};base64,${buf.toString('base64')}` } }
  } catch(e) {
    return { success: false, error: e.message }
  }
})

// Save a generated image directly into the library from a dataUrl
ipcMain.handle('save-generated-to-library', async (_, { dataUrl, prompt }) => {
  try {
    const id = `gen-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`
    const destName = `${id}.png`
    const destPath = path.join(LIBRARY_DIR, destName)
    const base64 = dataUrl.replace(/^data:image\/[^;]+;base64,/, '')
    fs.writeFileSync(destPath, Buffer.from(base64, 'base64'))
    const name = prompt ? prompt.slice(0, 48).replace(/[^a-z0-9 ]/gi, ' ').trim() : 'generated'
    const meta = {
      id,
      file: destName,
      name,
      tags: ['generated'],
      prompt: prompt || '',
      addedAt: new Date().toISOString()
    }
    fs.writeFileSync(path.join(LIBRARY_DIR, `${id}.json`), JSON.stringify(meta, null, 2))
    return { success: true, id }
  } catch(e) {
    return { success: false, error: e.message }
  }
})

// List all library items
function listLibrary() {
  try {
    const files = fs.readdirSync(LIBRARY_DIR).filter(f => f.endsWith('.json'))
    const refs = []
    for (const f of files) {
      try {
        const meta = JSON.parse(fs.readFileSync(path.join(LIBRARY_DIR, f), 'utf8'))
        const imgPath = path.join(LIBRARY_DIR, meta.file)
        if (!fs.existsSync(imgPath)) continue
        const buf = fs.readFileSync(imgPath)
        const ext = path.extname(meta.file).toLowerCase()
        const mime = ext === '.png' ? 'image/png' : ext === '.webp' ? 'image/webp' : 'image/jpeg'
        refs.push({ ...meta, dataUrl: `data:${mime};base64,${buf.toString('base64')}` })
      } catch(e) {}
    }
    return refs.sort((a, b) => b.addedAt.localeCompare(a.addedAt))
  } catch(e) { return [] }
}
ipcMain.handle('list-library', () => listLibrary())

// Update tags on a library item
ipcMain.handle('update-ref-tags', (_, { id, tags }) => {
  try {
    const metaPath = path.join(LIBRARY_DIR, `${id}.json`)
    const meta = JSON.parse(fs.readFileSync(metaPath, 'utf8'))
    meta.tags = tags
    fs.writeFileSync(metaPath, JSON.stringify(meta, null, 2))
    return { success: true }
  } catch(e) { return { success: false, error: e.message } }
})

// Merges auto-generated tags + description into an existing library entry.
// Separate from update-ref-tags (which REPLACES tags — the manual tag-edit
// modal's contract) since this is additive: used by the auto-tag-on-import/
// save background flow, which should never clobber tags the user typed in.
ipcMain.handle('save-ref-analysis', (_, { id, tags, description }) => {
  try {
    const metaPath = path.join(LIBRARY_DIR, `${id}.json`)
    const meta = JSON.parse(fs.readFileSync(metaPath, 'utf8'))
    meta.tags = Array.from(new Set([...(meta.tags || []), ...(tags || [])]))
    if (description) meta.description = description
    fs.writeFileSync(metaPath, JSON.stringify(meta, null, 2))
    return { success: true }
  } catch(e) { return { success: false, error: e.message } }
})

// Delete a library item
ipcMain.handle('delete-ref', (_, id) => {
  try {
    const metaPath = path.join(LIBRARY_DIR, `${id}.json`)
    const meta = JSON.parse(fs.readFileSync(metaPath, 'utf8'))
    try { fs.unlinkSync(path.join(LIBRARY_DIR, meta.file)) } catch(e) {}
    fs.unlinkSync(metaPath)
    return { success: true }
  } catch(e) { return { success: false, error: e.message } }
})

// Open file picker for importing images
ipcMain.handle('pick-images', async () => {
  const result = await dialog.showOpenDialog(win, {
    title: 'Import Reference Images',
    filters: [{ name: 'Images', extensions: ['jpg', 'jpeg', 'png', 'webp'] }],
    properties: ['openFile', 'multiSelections']
  })
  return result.canceled ? [] : result.filePaths
})

// Open output folder
ipcMain.handle('open-output-folder', () => shell.openPath(OUTPUT_DIR))

// ── Generation history ───────────────────────────────────
const HISTORY_DIR = path.join(VAX_DIR, 'history')
const HISTORY_INDEX = path.join(HISTORY_DIR, 'index.json')
const HISTORY_MAX = 100

if (!fs.existsSync(HISTORY_DIR)) fs.mkdirSync(HISTORY_DIR, { recursive: true })

function readHistoryIndex() {
  try {
    if (fs.existsSync(HISTORY_INDEX)) return JSON.parse(fs.readFileSync(HISTORY_INDEX, 'utf8'))
  } catch(e) {}
  return []
}

function writeHistoryIndex(list) {
  try { fs.writeFileSync(HISTORY_INDEX, JSON.stringify(list, null, 2)) } catch(e) {}
}

ipcMain.handle('history-list', () => {
  const idx = readHistoryIndex()
  const out = []
  for (const e of idx) {
    try {
      const imgPath = path.join(HISTORY_DIR, e.file)
      if (!fs.existsSync(imgPath)) continue
      const buf = fs.readFileSync(imgPath)
      out.push({ ...e, dataUrl: 'data:image/png;base64,' + buf.toString('base64') })
    } catch(err) {}
  }
  return out
})

ipcMain.handle('history-add', (_, { dataUrl, prompt, negative, checkpoint }) => {
  try {
    const id = 'h-' + Date.now() + '-' + Math.random().toString(36).slice(2,7)
    const file = id + '.png'
    const base64 = (dataUrl || '').replace(/^data:[^;]+;base64,/, '')
    if (!base64) return { success: false, error: 'no image data' }
    fs.writeFileSync(path.join(HISTORY_DIR, file), Buffer.from(base64, 'base64'))
    const entry = {
      id, file,
      prompt: prompt || '',
      negative: negative || '',
      checkpoint: checkpoint || '',
      timestamp: new Date().toISOString()
    }
    const idx = readHistoryIndex()
    idx.unshift(entry)
    while (idx.length > HISTORY_MAX) {
      const old = idx.pop()
      try { fs.unlinkSync(path.join(HISTORY_DIR, old.file)) } catch(e) {}
    }
    writeHistoryIndex(idx)
    return { success: true, id }
  } catch(e) {
    return { success: false, error: e.message }
  }
})

ipcMain.handle('history-clear', () => {
  try {
    const idx = readHistoryIndex()
    for (const e of idx) {
      try { fs.unlinkSync(path.join(HISTORY_DIR, e.file)) } catch(err) {}
    }
    writeHistoryIndex([])
    return { success: true }
  } catch(e) { return { success: false, error: e.message } }
})

ipcMain.handle('history-delete', (_, id) => {
  try {
    const idx = readHistoryIndex()
    const entry = idx.find(e => e.id === id)
    if (entry) {
      try { fs.unlinkSync(path.join(HISTORY_DIR, entry.file)) } catch(e) {}
    }
    writeHistoryIndex(idx.filter(e => e.id !== id))
    return { success: true }
  } catch(e) { return { success: false, error: e.message } }
})

// ── Describe image (Moondream) ────────────────────────────
ipcMain.handle('describe-image', async (_, { dataUrl }) => {
  const cfg_ = loadConfig()
  const host = cfg_.ollamaHost || 'http://127.0.0.1:11434'

  const body = JSON.stringify({
    // moondream is fast but small and prone to hallucinating details (e.g.
    // calling spiky hair "a helmet with an emblem"). llama3.2-vision would
    // be stronger but this Ollama install can't actually run it (mllama
    // architecture unsupported by the installed runtime) — llava is the
    // best working option here, and testing confirms it stays grounded
    // instead of inventing objects that aren't there.
    model: 'llava:7b',
    messages: [{
      role: 'user',
      content: 'Describe this character for use in an image-generation prompt. Go feature by feature: hair (color, style, length), face (eyes, expression), outfit/armor (colors, shape, any emblems — only if clearly visible), pose, and background/lighting. Be concrete and literal about what is actually visible — do not guess at or invent details you are not confident about. Keep it as a single flowing description, no headers or bullet points.',
      images: [dataUrl.replace(/^data:[^;]+;base64,/, '')]
    }],
    stream: false
  })

  try {
    const urlObj = new URL(`${host}/api/chat`)
    const response = await new Promise((resolve, reject) => {
      const opts = {
        method: 'POST',
        hostname: urlObj.hostname,
        port: parseInt(urlObj.port) || 11434,
        path: urlObj.pathname,
        headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) }
      }
      const req = http.request(opts, (res) => {
        let raw = ''
        res.on('data', d => raw += d)
        res.on('end', () => { try { resolve(JSON.parse(raw)) } catch(e) { reject(e) } })
      })
      req.on('error', reject)
      req.write(body)
      req.end()
    })
    const description = response?.message?.content || ''
    return { success: true, description }
  } catch(e) {
    return { success: false, error: e.message }
  }
})

// ── Send description to Vex ──────────────────────────────
const VEX_DESCRIBE_PORT = 47289

ipcMain.handle('send-to-vex', async (_, payload) => {
  // Renderer can send either { dataUrl } or { description }.
  // If we get a dataUrl, run Moondream first to describe it before forwarding to Vex.
  let description = payload?.description
  const dataUrl = payload?.dataUrl
  const prompt = payload?.prompt || ''

  if (!description && dataUrl) {
    try {
      const cfg_ = loadConfig()
      const host = cfg_.ollamaHost || 'http://127.0.0.1:11434'
      const body = JSON.stringify({
        model: 'moondream',
        messages: [{
          role: 'user',
          content: 'Describe this image in rich visual detail — colors, style, armor design, lighting, mood, composition.',
          images: [dataUrl.replace(/^data:[^;]+;base64,/, '')]
        }],
        stream: false
      })
      const urlObj = new URL(`${host}/api/chat`)
      description = await new Promise((resolve, reject) => {
        const opts = {
          method: 'POST',
          hostname: urlObj.hostname,
          port: parseInt(urlObj.port) || 11434,
          path: urlObj.pathname,
          headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) }
        }
        const req = http.request(opts, (res) => {
          let raw = ''
          res.on('data', d => raw += d)
          res.on('end', () => { try { resolve(JSON.parse(raw)?.message?.content || '') } catch(e) { reject(e) } })
        })
        req.on('error', reject)
        req.setTimeout(20000, () => { req.destroy(); reject(new Error('moondream timeout')) })
        req.write(body); req.end()
      })
    } catch(e) {
      return { ok: false, error: 'describe failed: ' + e.message }
    }
  }

  if (!description) return { ok: false, error: 'no description to send' }

  return new Promise((resolve) => {
    const body = JSON.stringify({ description, dataUrl, prompt })
    const req = http.request({
      method: 'POST',
      hostname: '127.0.0.1',
      port: VEX_DESCRIBE_PORT,
      path: '/describe',
      headers: {
        'Content-Type': 'application/json',
        'Content-Length': Buffer.byteLength(body)
      }
    }, (res) => {
      let raw = ''
      res.on('data', d => raw += d)
      res.on('end', () => {
        try { resolve(JSON.parse(raw)) }
        catch(e) { resolve({ ok: false }) }
      })
    })
    req.on('error', () => resolve({ ok: false, error: 'Vex not running' }))
    req.setTimeout(3000, () => { req.destroy(); resolve({ ok: false, error: 'Vex timed out' }) })
    req.write(body)
    req.end()
  })
})

// ── Vision critique (Stage 4) + refine-with-Vex (Stage 5, critique+suggest
// only — no auto-generation, see design decision 2026-07-16) ─────────────
function postJsonToOllama(host, urlPath, body, timeoutMs = 90000) {
  return new Promise((resolve, reject) => {
    const url = new URL(urlPath, host)
    const data = JSON.stringify(body)
    const req = http.request(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(data) }
    }, (res) => {
      let raw = ''
      res.on('data', d => raw += d)
      res.on('end', () => { try { resolve(JSON.parse(raw)) } catch(e) { reject(e) } })
    })
    req.on('error', reject)
    req.setTimeout(timeoutMs, () => { req.destroy(); reject(new Error('Ollama timed out — is it running?')) })
    req.write(data)
    req.end()
  })
}

ipcMain.handle('critique-generation', async (_, { dataUrl, originalPrompt }) => {
  if (!dataUrl || !originalPrompt) return { success: false, error: 'image and prompt required' }
  try {
    const cfg_ = loadConfig()
    const critique = await analyzeGeneration({
      postJson: postJsonToOllama,
      ollamaHost: cfg_.ollamaHost || 'http://127.0.0.1:11434',
      model: cfg_.visionCritiqueModel || 'gemma4:e4b',
      imageBase64: dataUrl,
      originalPrompt
    })
    return { success: true, critique }
  } catch(e) {
    return { success: false, error: e.message }
  }
})

const VEX_REFINE_PORT = 47289

ipcMain.handle('refine-with-vex', async (_, { originalPrompt, critique }) => {
  if (!originalPrompt || !critique) return { ok: false, error: 'prompt and critique required' }
  return new Promise((resolve) => {
    const body = JSON.stringify({ originalPrompt, critique })
    const req = http.request({
      method: 'POST',
      hostname: '127.0.0.1',
      port: VEX_REFINE_PORT,
      path: '/refine-prompt',
      headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) }
    }, (res) => {
      let raw = ''
      res.on('data', d => raw += d)
      res.on('end', () => {
        try { resolve(JSON.parse(raw)) }
        catch(e) { resolve({ ok: false, error: 'bad response from Vex' }) }
      })
    })
    req.on('error', () => resolve({ ok: false, error: 'Vex not running' }))
    req.setTimeout(90000, () => { req.destroy(); resolve({ ok: false, error: 'Vex timed out' }) })
    req.write(body)
    req.end()
  })
})

// ── Load knowledge bases ──────────────────────────────────
function loadKnowledgeBases() {
  const files = ['guyver.md', 'alita.md', 'raven-armor.md']
  const loaded = []
  for (const f of files) {
    const p = path.join(VAX_DIR, f)
    if (fs.existsSync(p)) {
      try { loaded.push(fs.readFileSync(p, 'utf8')) } catch(e) {}
    }
  }
  return loaded.join('\n\n---\n\n')
}

// ── Prompt from description (Ollama) ─────────────────────
ipcMain.handle('prompt-from-description', async (_, { description, selectedTags }) => {
  const cfg_ = loadConfig()
  const host = cfg_.ollamaHost || 'http://127.0.0.1:11434'
  const model = cfg_.ollamaModel || 'dolphin3'

  const knowledge = loadKnowledgeBases()

  // Pull Danbooru tags for relevant concepts
  const keywords = extractKeywords(description)
  let danbooruContext = ''
  try {
    const danbooruTags = await queryDanbooruTags(keywords)
    if (danbooruTags.length > 0) {
      danbooruContext = `\n\nDanbooru verified tags for this concept (use the most relevant ones):\n${danbooruTags.join(', ')}`
    }
  } catch(e) {}

  const systemPrompt = `You are Vex, an AI assistant helping generate Stable Diffusion image prompts.
Your job is to convert a plain English description into an optimized SD prompt and negative prompt.
Rules:
- Prompt: comma-separated descriptive tags, art style, lighting, quality boosters. Be specific and visual.
- Negative: things to avoid, common SD artifacts.
- Keep prompts focused and punchy. No sentences, just tags.
- Respond ONLY with valid JSON in this exact format: {"prompt": "...", "negative": "..."}

You have knowledge of the following reference material the user cares about:
${knowledge}${danbooruContext}`

  const userMsg = selectedTags && selectedTags.length > 0
    ? `Description: ${description}\nStyle references from library: ${selectedTags.join(', ')}`
    : `Description: ${description}`

  // No num_ctx here used to mean Ollama's small built-in default — the
  // loaded knowledge bases alone (guyver.md + alita.md + raven-armor.md)
  // run ~4.5K tokens, before the system wrapper/Danbooru tags/description
  // are even added, so this was very likely already past that default and
  // silently dropping the reference material Ask Vex exists to use.
  const body = JSON.stringify({
    model,
    messages: [
      { role: 'system', content: systemPrompt },
      { role: 'user', content: userMsg }
    ],
    stream: false,
    options: { num_ctx: 8192 }
  })

  try {
    const urlObj = new URL(`${host}/api/chat`)
    const response = await new Promise((resolve, reject) => {
      const opts = {
        method: 'POST',
        hostname: urlObj.hostname,
        port: parseInt(urlObj.port) || 11434,
        path: urlObj.pathname,
        headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) }
      }
      const req = http.request(opts, (res) => {
        let raw = ''
        res.on('data', d => raw += d)
        res.on('end', () => { try { resolve(JSON.parse(raw)) } catch(e) { reject(e) } })
      })
      req.on('error', reject)
      req.write(body)
      req.end()
    })

    const content = response?.message?.content || ''
    // Extract JSON from response (model might wrap it in markdown)
    const jsonMatch = content.match(/\{[\s\S]*\}/)
    if (!jsonMatch) return { success: false, error: 'No JSON in response' }
    const parsed = JSON.parse(jsonMatch[0])
    return { success: true, prompt: parsed.prompt, negative: parsed.negative }
  } catch(e) {
    return { success: false, error: e.message }
  }
})

// ── ComfyUI generation ───────────────────────────────────
// Queue a prompt to ComfyUI and poll for result
async function generateImage({ prompt, negPrompt, steps, cfg, sampler, scheduler, width, height, checkpoint, refImages, refStrength, loraName, loraStrength, seed, hiresFix, controlImage, controlNetName, controlStrength, img2imgSource, denoise }) {
  const cfg_ = loadConfig()
  const host = cfg_.comfyHost

  // img2img: start diffusion FROM this exact image's pixels instead of pure
  // noise, only partially redrawing it based on `denoise`. This is what
  // actually reproduces a reference closely — IPAdapter (below) only ever
  // extracts a fuzzy semantic summary of the reference, never its actual
  // pixels, so it was never going to output something that looks like the
  // source image no matter how it's tuned.
  let img2imgFilename = null
  if (img2imgSource) {
    try {
      const uploaded = await uploadImageToComfy(host, img2imgSource)
      img2imgFilename = uploaded.name
    } catch(e) {
      console.error('img2img upload failed:', e.message)
    }
  }

  // Upload ALL ref images to ComfyUI if provided — previously only
  // refImages[0] was ever used, so picking multiple library references did
  // nothing beyond the first. buildWorkflow batches whatever comes back here
  // and averages their IPAdapter embeddings for a stronger identity signal.
  let refImageFilenames = []
  if (refImages && refImages.length > 0) {
    for (const img of refImages) {
      try {
        const uploaded = await uploadImageToComfy(host, img)
        refImageFilenames.push(uploaded.name)
      } catch(e) {
        console.error('IP-Adapter upload failed:', e.message)
      }
    }
  }

  // Upload the composition/pose reference image if one was picked
  let controlImageFilename = null
  if (controlImage && controlNetName) {
    try {
      const uploaded = await uploadImageToComfy(host, controlImage)
      controlImageFilename = uploaded.name
    } catch(e) {
      console.error('ControlNet upload failed:', e.message)
    }
  }

  // Build workflow — with IP-Adapter if ref image uploaded, ControlNet if composition image uploaded
  const { workflow, usedSeed } = buildWorkflow({ prompt, negPrompt, steps, cfg, sampler, scheduler, width, height, checkpoint, refImageFilenames, refStrength: refStrength || 0.6, loraName, loraStrength, seed, hiresFix, controlImageFilename, controlNetName, controlStrength: controlStrength || 0.8, img2imgFilename, denoise })

  try {
    // Queue prompt
    const queueRes = await postJson(`${host}/prompt`, { prompt: workflow })
    const promptId = queueRes.prompt_id
    if (!promptId) return { success: false, error: 'no prompt_id: ' + JSON.stringify(queueRes) }

    // Poll history until done
    const result = await pollForResult(host, promptId)
    if (!result.success) return result

    // Download the output image
    const imgUrl = `${host}/view?filename=${encodeURIComponent(result.filename)}&subfolder=${encodeURIComponent(result.subfolder)}&type=output`
    const imgData = await fetchBuffer(imgUrl)
    const outName = `vax-${Date.now()}.png`
    const outPath = path.join(OUTPUT_DIR, outName)
    fs.writeFileSync(outPath, imgData)
    const dataUrl = 'data:image/png;base64,' + imgData.toString('base64')
    return { success: true, dataUrl, outPath, filename: outName, seed: usedSeed }
  } catch(e) {
    return { success: false, error: e.message }
  }
}
ipcMain.handle('generate-image', (event, payload) => generateImage(payload))

// List available checkpoints from ComfyUI
async function listCheckpoints() {
  try {
    const cfg_ = loadConfig()
    const data = await getJson(`${cfg_.comfyHost}/object_info/CheckpointLoaderSimple`)
    const ckpts = data?.CheckpointLoaderSimple?.input?.required?.ckpt_name?.[0] || []
    // Flux models are UNET-only files (no bundled VAE/CLIP like an SDXL
    // checkpoint), so they live in diffusion_models/ and aren't listed by
    // CheckpointLoaderSimple at all. Prefixed so buildWorkflow can tell
    // "this needs the Flux graph" apart from a normal SDXL checkpoint pick.
    let fluxModels = []
    try {
      const unetData = await getJson(`${cfg_.comfyHost}/object_info/UNETLoader`)
      fluxModels = (unetData?.UNETLoader?.input?.required?.unet_name?.[0] || [])
        .map(name => `FLUX::${name}`)
    } catch(e) {}
    return [...ckpts, ...fluxModels]
  } catch(e) { return [] }
}
ipcMain.handle('list-checkpoints', () => listCheckpoints())

// List available LoRAs from ComfyUI
async function listLoras() {
  try {
    const cfg_ = loadConfig()
    const data = await getJson(`${cfg_.comfyHost}/object_info/LoraLoader`)
    const loras = data?.LoraLoader?.input?.required?.lora_name?.[0] || []
    return loras
  } catch(e) { return [] }
}
ipcMain.handle('list-loras', () => listLoras())

// List available ControlNet models from ComfyUI
async function listControlnets() {
  try {
    const cfg_ = loadConfig()
    const data = await getJson(`${cfg_.comfyHost}/object_info/ControlNetLoader`)
    const nets = data?.ControlNetLoader?.input?.required?.control_net_name?.[0] || []
    return nets
  } catch(e) { return [] }
}
ipcMain.handle('list-controlnets', () => listControlnets())

// ── Helpers ──────────────────────────────────────────────
// Flux uses a completely different graph from SDXL — a bare UNET (no
// bundled VAE/CLIP) plus a separate T5+CLIP-L text encoder pair and a
// distilled guidance value instead of real CFG. LoRA/IPAdapter/ControlNet
// from the SDXL path don't carry over (different model formats entirely),
// so this is deliberately a separate, minimal builder rather than bolting
// Flux support onto buildWorkflow's SDXL-specific node wiring.
function buildFluxWorkflow({ prompt, steps, width, height, seed, img2imgFilename, denoise, unetName }) {
  const usedSeed = (seed !== null && seed !== undefined && !Number.isNaN(seed))
    ? seed
    : Math.floor(Math.random() * 9999999999)

  const workflow = {
    "1": { class_type: "UNETLoader", inputs: { unet_name: unetName, weight_dtype: "default" } },
    "2": { class_type: "DualCLIPLoader", inputs: { clip_name1: "clip_l.safetensors", clip_name2: "t5xxl_fp8_e4m3fn.safetensors", type: "flux" } },
    "3": { class_type: "VAELoader", inputs: { vae_name: "ae.safetensors" } },
    "4": { class_type: "CLIPTextEncode", inputs: { text: prompt || "", clip: ["2", 0] } },
    "5": { class_type: "FluxGuidance", inputs: { conditioning: ["4", 0], guidance: 3.5 } },
    "8": { class_type: "VAEDecode", inputs: { samples: ["7", 0], vae: ["3", 0] } },
    "9": { class_type: "SaveImage", inputs: { images: ["8", 0], filename_prefix: "vax_flux" } }
  }

  let startingLatentRef
  if (img2imgFilename) {
    workflow["10"] = { class_type: "LoadImage", inputs: { image: img2imgFilename, upload: "image" } }
    workflow["11"] = { class_type: "VAEEncode", inputs: { pixels: ["10", 0], vae: ["3", 0] } }
    startingLatentRef = ["11", 0]
  } else {
    workflow["6"] = { class_type: "EmptySD3LatentImage", inputs: { width: width || 1024, height: height || 1024, batch_size: 1 } }
    startingLatentRef = ["6", 0]
  }

  // Flux is guidance-distilled — FluxGuidance carries the real steering, so
  // KSampler's cfg stays at 1.0 (a real cfg value here double-applies
  // guidance and typically burns/over-saturates the image). "negative" is
  // still a required KSampler input even though Flux doesn't use
  // classifier-free guidance in the SDXL sense; wiring it to the same
  // conditioning as positive is the standard no-op for this.
  workflow["7"] = { class_type: "KSampler", inputs: {
    model: ["1", 0], positive: ["5", 0], negative: ["4", 0], latent_image: startingLatentRef,
    seed: usedSeed, steps: steps || 20, cfg: 1.0, sampler_name: "euler", scheduler: "simple",
    denoise: img2imgFilename ? (denoise || 0.45) : 1.0
  } }

  return { workflow, usedSeed }
}

function buildWorkflow({ prompt, negPrompt, steps, cfg, sampler, scheduler, width, height, checkpoint, refImageFilenames, refStrength, loraName, loraStrength, seed, hiresFix, controlImageFilename, controlNetName, controlStrength, img2imgFilename, denoise }) {
  if (checkpoint && checkpoint.startsWith('FLUX::')) {
    return buildFluxWorkflow({ prompt, steps, width, height, seed, img2imgFilename, denoise, unetName: checkpoint.slice('FLUX::'.length) })
  }

  refImageFilenames = refImageFilenames || []
  // Auto-detect Lightning / Turbo / Hyper checkpoints — they need a different
  // sampler/scheduler pairing to not garble. Sampler/scheduler aren't
  // user-facing sliders, so auto-tuning them is safe. Steps/CFG ARE
  // user-facing sliders (Detail/Focus in Advanced) — this used to silently
  // force those back down too, which meant there was no way to actually try
  // "Lightning checkpoint, more steps" from the UI. Respect whatever the
  // user set; the UI suggests good starting values on checkpoint select
  // instead (see checkpointSel's onchange in index.html).
  const ckptLower = (checkpoint || '').toLowerCase()
  const isLightning = ckptLower.includes('lightning') || ckptLower.includes('hyper') || ckptLower.includes('turbo')
  if (isLightning) {
    if (!sampler || sampler === 'euler') sampler = 'dpmpp_sde'
    if (!scheduler || scheduler === 'normal') scheduler = 'karras'
  }

  // A locked seed (from the UI) reproduces the same image; otherwise roll a
  // fresh one and hand it back to the caller so it can be shown/locked.
  const usedSeed = (seed !== null && seed !== undefined && !Number.isNaN(seed))
    ? seed
    : Math.floor(Math.random() * 9999999999)

  // Node "12" = LoraLoader (if used), sits between checkpoint and everything else
  const baseModelRef = loraName ? ["12", 0] : ["1", 0]
  const baseClipRef  = loraName ? ["12", 1] : ["1", 1]
  const modelRef     = refImageFilenames.length > 0 ? ["10", 0] : baseModelRef
  // KSampler always uses modelRef which points to IPAdapterAdvanced output if ref image present

  const finalSteps = steps || 30

  const workflow = {
    "1": { class_type: "CheckpointLoaderSimple", inputs: { ckpt_name: checkpoint || "sd_xl_base_1.0.safetensors" } },
    "2": { class_type: "CLIPTextEncode", inputs: { text: prompt || "", clip: baseClipRef } },
    "3": { class_type: "CLIPTextEncode", inputs: { text: negPrompt || "blurry, low quality, watermark", clip: baseClipRef } },
    "6": { class_type: "VAEDecode", inputs: { samples: ["5", 0], vae: ["1", 2] } },
    "7": { class_type: "SaveImage", inputs: { images: ["6", 0], filename_prefix: "vax" } }
  }

  // img2img: encode the actual reference image into latent space and start
  // the KSampler from THAT instead of empty noise, at less than full denoise
  // so the result stays visually close to the source instead of being
  // reconstructed from scratch off a text/IPAdapter summary of it.
  let startingLatentRef
  if (img2imgFilename) {
    workflow["15"] = { class_type: "LoadImage", inputs: { image: img2imgFilename, upload: "image" } }
    workflow["16"] = { class_type: "VAEEncode", inputs: { pixels: ["15", 0], vae: ["1", 2] } }
    startingLatentRef = ["16", 0]
  } else {
    workflow["4"] = { class_type: "EmptyLatentImage", inputs: { width: width || 1024, height: height || 1024, batch_size: 1 } }
    startingLatentRef = ["4", 0]
  }

  workflow["5"] = { class_type: "KSampler", inputs: {
    model: modelRef, positive: ["2", 0], negative: ["3", 0], latent_image: startingLatentRef,
    seed: usedSeed, steps: finalSteps, cfg: cfg || 7, sampler_name: sampler || "euler",
    scheduler: scheduler || "normal",
    // img2img denoise: lower = closer to the source image, higher = more
    // freedom to diverge. 1.0 (full noise / from-scratch) when there's no
    // starting image to preserve.
    denoise: img2imgFilename ? (denoise || 0.45) : 1.0
  } }

  // Hi-res fix: upscale the first-pass latent 1.5x, then run it back through
  // a second, low-denoise KSampler pass — the standard SD two-pass trick for
  // sharper detail than a single pass at the target resolution gets you.
  // Same seed as pass 1 (keeps it reproducible alongside seed-lock), fewer
  // steps (it's refining, not composing from scratch).
  if (hiresFix) {
    workflow["13"] = { class_type: "LatentUpscale", inputs: {
      samples: ["5", 0],
      upscale_method: "nearest-exact",
      width: Math.round((width || 1024) * 1.5 / 8) * 8,
      height: Math.round((height || 1024) * 1.5 / 8) * 8,
      crop: "disabled"
    }}
    workflow["14"] = { class_type: "KSampler", inputs: {
      model: modelRef, positive: ["2", 0], negative: ["3", 0], latent_image: ["13", 0],
      seed: usedSeed, steps: Math.max(8, Math.round(finalSteps / 2)),
      cfg: cfg || 7, sampler_name: sampler || "euler", scheduler: scheduler || "normal",
      denoise: 0.5
    }}
    workflow["6"].inputs.samples = ["14", 0]
  }

  // LoRA node — injects between checkpoint and the rest
  if (loraName) {
    workflow["12"] = { class_type: "LoraLoader", inputs: {
      model:          ["1", 0],
      clip:           ["1", 1],
      lora_name:      loraName,
      strength_model: loraStrength || 0.8,
      strength_clip:  loraStrength || 0.8
    }}
  }

  // Add IP-Adapter nodes if reference image(s) were uploaded.
  // Multiple references get resized to a common size (ImageBatch requires
  // matching dimensions) and batched together, then IPAdapterAdvanced's own
  // combine_embeds averages their embeddings into one stronger identity
  // signal — previously only the first reference was ever used at all, so
  // adding several to the library did nothing beyond picking one.
  if (refImageFilenames.length > 0) {
    workflow["8"]  = { class_type: "IPAdapterModelLoader", inputs: {
      ipadapter_file: "ip-adapter_sdxl.safetensors"
    }}
    workflow["9"]  = { class_type: "CLIPVisionLoader", inputs: {
      clip_name: "clip-vit-h-sdxl.safetensors"
    }}

    let batchedImageRef
    if (refImageFilenames.length === 1) {
      workflow["11-0"] = { class_type: "LoadImage", inputs: { image: refImageFilenames[0], upload: "image" } }
      batchedImageRef = ["11-0", 0]
    } else {
      refImageFilenames.forEach((filename, i) => {
        workflow[`11-${i}`] = { class_type: "LoadImage", inputs: { image: filename, upload: "image" } }
        // IPAdapter's CLIP vision encoder works at 224x224 anyway, so
        // resizing to a shared size for batching loses nothing meaningful.
        workflow[`11r-${i}`] = { class_type: "ImageScale", inputs: {
          image: [`11-${i}`, 0], upscale_method: "lanczos", width: 1024, height: 1024, crop: "center"
        }}
      })
      workflow["11-batch"] = { class_type: "ImageBatchMulti", inputs: {
        inputcount: refImageFilenames.length,
        ...Object.fromEntries(refImageFilenames.map((_, i) => [`image_${i + 1}`, [`11r-${i}`, 0]]))
      }}
      batchedImageRef = ["11-batch", 0]
    }

    workflow["10"] = { class_type: "IPAdapterAdvanced", inputs: {
      model:        baseModelRef,
      ipadapter:    ["8", 0],
      clip_vision:  ["9", 0],
      image:        batchedImageRef,
      weight:       refStrength || 0.6,
      // "strong style transfer" makes the WHOLE image (composition, colors,
      // scene) match the reference, burying the text prompt — fine for "make
      // this look like that photo," wrong for "carry this character's design
      // into a new scene I'm describing." "linear" (this node's standard
      // balanced mode — "prompt is more important" isn't a real option here)
      // at a moderate weight lets the reference nudge identity/style while
      // the prompt still drives the actual scene content.
      weight_type:  "linear",
      start_at:     0.0,
      end_at:       1.0,
      // "norm average" collapses the whole batch into one averaged identity
      // signal instead of concatenating each image as a separate set of
      // tokens — what you actually want when the images are all the same
      // character and you're after one consistent, stronger signal.
      combine_embeds: refImageFilenames.length > 1 ? "norm average" : "concat",
      embeds_scaling: "V only"
    }}
  }

  // ControlNet — composition/pose reference. The picked image is run through
  // ComfyUI's built-in Canny edge-detect (no extra preprocessor nodes needed)
  // and used to constrain layout/pose, separate from IP-Adapter's "what does
  // it look like" style signal above. Patches the KSampler(s) built earlier
  // rather than being wired in up front, same pattern hiresFix uses.
  if (controlImageFilename && controlNetName) {
    workflow["15"] = { class_type: "LoadImage", inputs: { image: controlImageFilename, upload: "image" } }
    workflow["16"] = { class_type: "Canny", inputs: { image: ["15", 0], low_threshold: 0.4, high_threshold: 0.8 } }
    workflow["17"] = { class_type: "ControlNetLoader", inputs: { control_net_name: controlNetName } }
    workflow["18"] = { class_type: "ControlNetApplyAdvanced", inputs: {
      positive:      ["2", 0],
      negative:      ["3", 0],
      control_net:   ["17", 0],
      image:         ["16", 0],
      strength:      controlStrength || 0.8,
      start_percent: 0.0,
      end_percent:   1.0
    }}
    workflow["5"].inputs.positive = ["18", 0]
    workflow["5"].inputs.negative = ["18", 1]
    if (workflow["14"]) {
      workflow["14"].inputs.positive = ["18", 0]
      workflow["14"].inputs.negative = ["18", 1]
    }
  }

  return { workflow, usedSeed }
}

function postJson(url, body) {
  return new Promise((resolve, reject) => {
    const data = JSON.stringify(body)
    const opts = { method: 'POST', headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(data) } }
    const req = http.request(url, opts, (res) => {
      let raw = ''
      res.on('data', d => raw += d)
      res.on('end', () => { try { resolve(JSON.parse(raw)) } catch(e) { reject(e) } })
    })
    req.on('error', reject)
    req.write(data)
    req.end()
  })
}

function getJsonHttps(url) {
  return new Promise((resolve, reject) => {
    const req = https.get(url, { headers: { 'User-Agent': 'Vax/1.0' } }, (res) => {
      let raw = ''
      res.on('data', d => raw += d)
      res.on('end', () => { try { resolve(JSON.parse(raw)) } catch(e) { reject(e) } })
    })
    req.on('error', reject)
    req.setTimeout(8000, () => { req.destroy(); reject(new Error('timeout')) })
  })
}

async function queryDanbooruTags(keywords) {
  const results = []
  for (const kw of keywords) {
    if (kw.length < 3) continue
    try {
      const encoded = encodeURIComponent(kw.toLowerCase().replace(/\s+/g, '_'))
      const url = `https://danbooru.donmai.us/tags.json?search[name_matches]=*${encoded}*&search[order]=count&limit=6`
      const tags = await getJsonHttps(url)
      for (const t of tags) {
        if (t.post_count > 100 && t.name) results.push({ name: t.name, count: t.post_count })
      }
    } catch(e) {} // silently skip failed lookups
  }
  // Sort by post count, deduplicate, return top 25
  const seen = new Set()
  return results
    .sort((a, b) => b.count - a.count)
    .filter(t => { if (seen.has(t.name)) return false; seen.add(t.name); return true })
    .slice(0, 25)
    .map(t => t.name.replace(/_/g, ' '))
}

function extractKeywords(description) {
  const stopWords = new Set(['the','a','an','and','or','but','in','on','at','to','for','of','with','by','from','is','was','are','be','this','that','it','as','up','out','about','like','all','just','into','than','then','so','no','not','what','some','its'])
  return description
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, ' ')
    .split(/\s+/)
    .filter(w => w.length > 3 && !stopWords.has(w))
    .slice(0, 8)
}

function getJson(url) {
  return new Promise((resolve, reject) => {
    http.get(url, (res) => {
      let raw = ''
      res.on('data', d => raw += d)
      res.on('end', () => { try { resolve(JSON.parse(raw)) } catch(e) { reject(e) } })
    }).on('error', reject)
  })
}

function fetchBuffer(url) {
  return new Promise((resolve, reject) => {
    http.get(url, (res) => {
      const chunks = []
      res.on('data', d => chunks.push(d))
      res.on('end', () => resolve(Buffer.concat(chunks)))
    }).on('error', reject)
  })
}

function uploadImageToComfy(host, dataUrl) {
  return new Promise((resolve, reject) => {
    const matches = dataUrl.match(/^data:([^;]+);base64,(.+)$/)
    if (!matches) return reject(new Error('invalid data URL'))
    const mimeType = matches[1]
    const imgBuffer = Buffer.from(matches[2], 'base64')
    const ext = mimeType.includes('png') ? 'png' : mimeType.includes('webp') ? 'webp' : 'jpg'
    const filename = `vax-ref-${Date.now()}.${ext}`

    const boundary = `VaxBoundary${Date.now()}`
    const header = Buffer.from(
      `--${boundary}\r\n` +
      `Content-Disposition: form-data; name="image"; filename="${filename}"\r\n` +
      `Content-Type: ${mimeType}\r\n\r\n`
    )
    const footer = Buffer.from(`\r\n--${boundary}--\r\n`)
    const body = Buffer.concat([header, imgBuffer, footer])

    const urlObj = new URL(`${host}/upload/image`)
    const opts = {
      method: 'POST',
      hostname: urlObj.hostname,
      port: parseInt(urlObj.port) || 8000,
      path: urlObj.pathname,
      headers: {
        'Content-Type': `multipart/form-data; boundary=${boundary}`,
        'Content-Length': body.length
      }
    }

    const req = http.request(opts, (res) => {
      let raw = ''
      res.on('data', d => raw += d)
      res.on('end', () => {
        try { resolve(JSON.parse(raw)) }
        catch(e) { reject(new Error(`Upload parse failed: ${raw}`)) }
      })
    })
    req.on('error', reject)
    req.write(body)
    req.end()
  })
}

async function pollForResult(host, promptId, maxWait = 300000) {
  const start = Date.now()
  while (Date.now() - start < maxWait) {
    await new Promise(r => setTimeout(r, 1500))
    try {
      const history = await getJson(`${host}/history/${promptId}`)
      const entry = history[promptId]
      if (!entry) continue
      if (entry.status?.status_str === 'error') {
        const msgs = entry.status?.messages || []
        const errMsg = msgs.map(m => JSON.stringify(m)).join(' | ')
        return { success: false, error: 'ComfyUI error: ' + (errMsg || JSON.stringify(entry.status)) }
      }
      const outputs = entry.outputs
      if (outputs) {
        for (const nodeId of Object.keys(outputs)) {
          const imgs = outputs[nodeId]?.images
          if (imgs && imgs.length > 0) {
            return { success: true, filename: imgs[0].filename, subfolder: imgs[0].subfolder || '' }
          }
        }
      }
    } catch(e) {}
  }
  return { success: false, error: 'generation timed out' }
}
