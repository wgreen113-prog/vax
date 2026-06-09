const { app, BrowserWindow, ipcMain, dialog, shell } = require('electron')
const path = require('path')
const fs = require('fs')
const os = require('os')
const http = require('http')
const https = require('https')

const HOME = os.homedir()
const VAX_DIR = path.join(HOME, 'Vax', 'data')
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

function startBridge() {
  const server = http.createServer((req, res) => {
    res.setHeader('Access-Control-Allow-Origin', '*')
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type')
    if (req.method === 'OPTIONS') { res.writeHead(200); res.end(); return }
    if (req.method === 'POST' && req.url === '/prompt') {
      let body = ''
      req.on('data', d => body += d)
      req.on('end', () => {
        try {
          const { prompt, negative } = JSON.parse(body)
          if (win) win.webContents.send('vex-prompt', { prompt, negative })
          res.writeHead(200, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify({ ok: true }))
        } catch(e) {
          res.writeHead(400); res.end(JSON.stringify({ error: e.message }))
        }
      })
    } else {
      res.writeHead(404); res.end()
    }
  })
  server.listen(VAX_BRIDGE_PORT, '127.0.0.1', () => {
    console.log(`Vax bridge listening on port ${VAX_BRIDGE_PORT}`)
  })
  server.on('error', (e) => console.warn('Vax bridge error:', e.message))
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
      nodeIntegration: false
    }
  })
  win.loadFile(path.join(__dirname, 'index.html'))
}

app.whenReady().then(() => { createWindow(); startBridge() })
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
ipcMain.handle('list-library', () => {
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
})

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
    model: 'moondream',
    messages: [{
      role: 'user',
      content: 'Describe this image in rich visual detail — colors, style, armor design, lighting, mood, composition. Write it as a detailed artist description that could be used as a reference.',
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
    const body = JSON.stringify({ description, dataUrl })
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

  const body = JSON.stringify({
    model,
    messages: [
      { role: 'system', content: systemPrompt },
      { role: 'user', content: userMsg }
    ],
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
ipcMain.handle('generate-image', async (event, { prompt, negPrompt, steps, cfg, sampler, scheduler, width, height, checkpoint, refImages, refStrength, loraName, loraStrength }) => {
  const cfg_ = loadConfig()
  const host = cfg_.comfyHost

  // Upload first ref image to ComfyUI if provided
  let refImageFilename = null
  if (refImages && refImages.length > 0) {
    try {
      const uploaded = await uploadImageToComfy(host, refImages[0])
      refImageFilename = uploaded.name
    } catch(e) {
      console.error('IP-Adapter upload failed:', e.message)
    }
  }

  // Build workflow — with IP-Adapter if ref image uploaded
  const workflow = buildWorkflow({ prompt, negPrompt, steps, cfg, sampler, scheduler, width, height, checkpoint, refImageFilename, refStrength: refStrength || 0.6, loraName, loraStrength })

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
    return { success: true, dataUrl, outPath, filename: outName }
  } catch(e) {
    return { success: false, error: e.message }
  }
})

// List available checkpoints from ComfyUI
ipcMain.handle('list-checkpoints', async () => {
  try {
    const cfg_ = loadConfig()
    const data = await getJson(`${cfg_.comfyHost}/object_info/CheckpointLoaderSimple`)
    const ckpts = data?.CheckpointLoaderSimple?.input?.required?.ckpt_name?.[0] || []
    return ckpts
  } catch(e) { return [] }
})

// List available LoRAs from ComfyUI
ipcMain.handle('list-loras', async () => {
  try {
    const cfg_ = loadConfig()
    const data = await getJson(`${cfg_.comfyHost}/object_info/LoraLoader`)
    const loras = data?.LoraLoader?.input?.required?.lora_name?.[0] || []
    return loras
  } catch(e) { return [] }
})

// ── Helpers ──────────────────────────────────────────────
function buildWorkflow({ prompt, negPrompt, steps, cfg, sampler, scheduler, width, height, checkpoint, refImageFilename, refStrength, loraName, loraStrength }) {
  // Auto-detect Lightning / Turbo / Hyper checkpoints — they need very different sampler params
  const ckptLower = (checkpoint || '').toLowerCase()
  const isLightning = ckptLower.includes('lightning') || ckptLower.includes('hyper') || ckptLower.includes('turbo')
  if (isLightning) {
    if (!steps || steps > 12) steps = 6
    if (cfg == null || cfg > 3) cfg = 2
    if (!sampler || sampler === 'euler') sampler = 'dpmpp_sde'
    if (!scheduler || scheduler === 'normal') scheduler = 'karras'
  }

  // Node "12" = LoraLoader (if used), sits between checkpoint and everything else
  const baseModelRef = loraName ? ["12", 0] : ["1", 0]
  const baseClipRef  = loraName ? ["12", 1] : ["1", 1]
  const modelRef     = refImageFilename ? ["10", 0] : baseModelRef
  // KSampler always uses modelRef which points to IPAdapterAdvanced output if ref image present

  const workflow = {
    "1": { class_type: "CheckpointLoaderSimple", inputs: { ckpt_name: checkpoint || "sd_xl_base_1.0.safetensors" } },
    "2": { class_type: "CLIPTextEncode", inputs: { text: prompt || "", clip: baseClipRef } },
    "3": { class_type: "CLIPTextEncode", inputs: { text: negPrompt || "blurry, low quality, watermark", clip: baseClipRef } },
    "4": { class_type: "EmptyLatentImage", inputs: { width: width || 1024, height: height || 1024, batch_size: 1 } },
    "5": { class_type: "KSampler", inputs: { model: modelRef, positive: ["2", 0], negative: ["3", 0], latent_image: ["4", 0], seed: Math.floor(Math.random() * 9999999999), steps: steps || 30, cfg: cfg || 7, sampler_name: sampler || "euler", scheduler: scheduler || "normal", denoise: 1.0 } },
    "6": { class_type: "VAEDecode", inputs: { samples: ["5", 0], vae: ["1", 2] } },
    "7": { class_type: "SaveImage", inputs: { images: ["6", 0], filename_prefix: "vax" } }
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

  // Add IP-Adapter nodes if a reference image was uploaded
  // Uses explicit loaders with exact filenames
  if (refImageFilename) {
    workflow["8"]  = { class_type: "IPAdapterModelLoader", inputs: {
      ipadapter_file: "ip-adapter_sdxl.safetensors"
    }}
    workflow["9"]  = { class_type: "CLIPVisionLoader", inputs: {
      clip_name: "clip-vit-h-sdxl.safetensors"
    }}
    workflow["11"] = { class_type: "LoadImage", inputs: { image: refImageFilename, upload: "image" } }
    workflow["10"] = { class_type: "IPAdapterAdvanced", inputs: {
      model:        baseModelRef,
      ipadapter:    ["8", 0],
      clip_vision:  ["9", 0],
      image:        ["11", 0],
      weight:       refStrength || 0.8,
      weight_type:  "linear",
      start_at:     0.0,
      end_at:       1.0,
      combine_embeds: "concat",
      embeds_scaling: "V only"
    }}
  }

  return workflow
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
