# Vax

A desktop frontend for [ComfyUI](https://github.com/comfyanonymous/ComfyUI) image generation, built with Electron. Clean UI over ComfyUI's API — generate with SDXL checkpoints, guide results with reference images via IP-Adapter, apply LoRAs, and build a personal reference library, all without touching a node graph.

Pairs with [Vex](https://github.com/wgreen113-prog/vex), which can push image prompts straight into Vax.

---

## Features

- **Text-to-image** — Generate via your local ComfyUI install with full control over checkpoint, steps, CFG, sampler, scheduler, and dimensions
- **IP-Adapter** — Drop in a reference image to steer style/composition, with adjustable strength
- **LoRA support** — Lists LoRAs available in your ComfyUI install and applies them with adjustable weight
- **Reference library** — Import and tag images to build a personal style library you can pull from when prompting
- **Image description** — Uses a local vision model (Moondream via Ollama) to describe any image as a detailed artist reference
- **Vex bridge** — Receives prompts from [Vex](https://github.com/wgreen113-prog/vex) over localhost; can also describe generated images back to Vex
- **Ollama prompt help** — Local LLM assists with building and refining prompts
- **Generated image history** — Output saved automatically to your local data folder

---

## Requirements

| Tool | Purpose |
|---|---|
| [Node.js](https://nodejs.org) | Run and build the app |
| [ComfyUI](https://github.com/comfyanonymous/ComfyUI) | Image generation backend (default `http://127.0.0.1:8000`) |
| An SDXL checkpoint | e.g. `sd_xl_base_1.0.safetensors` in ComfyUI's `models/checkpoints` |
| [Ollama](https://ollama.ai) | Optional — prompt help + image description |

### For IP-Adapter (reference images)

The reference-image feature builds a workflow using IP-Adapter nodes, so your ComfyUI needs:

- [ComfyUI_IPAdapter_plus](https://github.com/cubiq/ComfyUI_IPAdapter_plus) custom nodes
- An IP-Adapter model + matching CLIP Vision model installed in ComfyUI

Without these, plain text-to-image still works fine — only the reference-image path needs them.

---

## Setup

### 1. Clone and install

```bash
git clone https://github.com/wgreen113-prog/vax.git
cd vax
npm install
```

### 2. Start ComfyUI

Vax expects ComfyUI on `http://127.0.0.1:8000` by default. Launch ComfyUI with its API available (adjust the host in config if yours runs on a different port — ComfyUI's default is often `8188`).

### 3. (Optional) Pull Ollama models

For prompt help and image description:

```bash
ollama pull dolphin3     # prompt assistance
ollama pull moondream    # image description
```

### 4. (Optional) Configure

Vax creates `~/Vax/data/config.json` on first launch with sensible defaults. To customise before first run, copy the example:

```bash
cp config.example.json ~/Vax/data/config.json
```

```json
{
  "comfyHost": "http://127.0.0.1:8000",
  "ollamaHost": "http://127.0.0.1:11434",
  "ollamaModel": "dolphin3",
  "defaultSteps": 30,
  "defaultCfg": 7,
  "defaultSampler": "euler",
  "defaultScheduler": "normal",
  "defaultWidth": 1024,
  "defaultHeight": 1024
}
```

### 5. Run

```bash
npm start
```

Or use `start-vax.bat` on Windows (double-click — it launches from wherever you put the folder).

---

## Vex bridge

Vax listens on `127.0.0.1:47288` for prompts pushed from [Vex](https://github.com/wgreen113-prog/vex). The listener is loopback-only and guarded against CSRF (rejects any request carrying an `Origin` header) and DNS-rebinding (only its own `Host`). Two endpoints:

### `POST /prompt` — free-text

Quick path. Vex sends a ready-made prompt string:

```json
{ "prompt": "cyberpunk raven on a neon rooftop, rain", "negative": "blurry, low quality" }
```

### `POST /structured` — structured pipeline

The repeatable path. Vex sends the **structured prompt object** (the Vex→Vax contract in `src/pipeline/schema.js`) and Vax does the work: it **validates** the object, then **translates** it into a concise, priority-ordered SDXL prompt — front-loading locked continuity traits so recurring characters (e.g. Project Reaper) stay consistent.

- Only `identity.name` is required; every other section is optional.
- Invalid objects are **rejected (HTTP 400)**, never silently generated — Vex should re-resolve and resend.

Success response (also pushed into the prompt boxes in the UI):

```json
{
  "ok": true,
  "prompt": "Dark violet eyes, Reaver is always a curved black blade…",
  "negative": "cartoonish, low detail, flat lighting",
  "tokenEstimate": 261,
  "warnings": ["Positive prompt is ~261 tokens — long for SDXL; consider trimming lower-priority sections."]
}
```

Rejection response:

```json
{ "error": "invalid structured prompt", "errors": ["identity.name is required (what is the subject?)"], "warnings": [] }
```

The pipeline (`src/pipeline/`) is dependency-free and covered by `node test/test-pipeline.js`.

---

## Data folder layout

Everything Vax stores at runtime lives in `~/Vax/data/` (never committed to git):

```
~/Vax/data/
  config.json     ← your settings
  library/        ← imported reference images + tag metadata (JSON sidecars)
  output/         ← generated images
  history/        ← generation history
```

---

## Utilities

`cleanup-library.js` de-duplicates the reference library (by MD5 hash) and removes tiny/corrupt files:

```bash
node cleanup-library.js
```

---

## Building

```bash
npm run build
```

Produces a Windows installer in `dist/`.

---

## Related

- [Vex](https://github.com/wgreen113-prog/vex) — local AI companion that can push image prompts into Vax
- [Virgil](https://github.com/wgreen113-prog/virgil) — AI video remaster tool

---

## License

ISC
