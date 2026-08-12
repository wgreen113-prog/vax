'use strict';

/**
 * Vision critique: ask a vision model whether a generated image actually
 * matches the prompt it was generated from.
 *
 * Stage 4 of the Vex/Vax upgrade brief — proves a vision model can produce a
 * USEFUL critique of a real Vax output. Deliberately NOT wired into an
 * automated regenerate loop yet (that's Stage 5); this is the standalone
 * analysis step on its own.
 *
 * Kept pure and dependency-free (no http, no Electron, no fs) — postJson is
 * injected so this can be unit-tested without a running Ollama, same pattern
 * as Vex's fill.js.
 *
 * Uses Ollama's `format` JSON-schema constraint (like Vex's spec.js) PLUS
 * restates the checklist in the prompt text itself — Ollama's own structured-
 * outputs guidance says vision models ground on schemas better when the shape
 * is described in-prompt, not just passed via `format`. Temperature 0: this
 * is a checklist judgment call, not creative writing, so we want the model's
 * most confident read, not variety across runs.
 *
 * Default model gemma4:e4b has a documented upstream flakiness (ollama/ollama
 * #16597, #16809, #16874) where it occasionally claims no image was provided
 * even when one was sent correctly. Not reproduced against the long-form
 * critique prompt here in testing, but real enough elsewhere to guard against
 * cheaply: one retry on an empty response before giving up.
 */

const CRITIQUE_FORMAT = {
  type: 'object',
  properties: {
    confirmed_elements: { type: 'array', items: { type: 'string' } },
    missing_or_wrong_elements: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          element: { type: 'string' },
          issue: { type: 'string' },
        },
        required: ['element', 'issue'],
      },
    },
    unexpected_elements: { type: 'array', items: { type: 'string' } },
    summary: { type: 'string' },
  },
  required: ['confirmed_elements', 'missing_or_wrong_elements', 'unexpected_elements', 'summary'],
};

function buildCritiquePrompt(originalPrompt) {
  return `You are checking whether a generated image actually matches the prompt it was generated from. Be strict — only confirm an element if it is CLEARLY visible.

ORIGINAL PROMPT:
"""
${originalPrompt}
"""

Look at the image and respond with ONLY a JSON object shaped exactly like this:
{
  "confirmed_elements": ["specific visual elements from the prompt that ARE clearly present"],
  "missing_or_wrong_elements": [{"element": "the prompt element", "issue": "what's wrong — missing, wrong color, wrong position, contradicted, etc."}],
  "unexpected_elements": ["visible things NOT mentioned in the prompt, e.g. extra props, wrong number of figures"],
  "summary": "one or two sentence overall verdict"
}

Check every distinct visual element named in the prompt (colors, specific body parts/hands, props the subject is/isn't holding, clothing items explicitly included or excluded, materials, environment). Do not skip elements that are stated as ABSENT in the prompt (e.g. "no cape") — if that thing appears anyway, that's a missing_or_wrong_elements entry.`;
}

async function analyzeGeneration({ postJson, ollamaHost, model, imageBase64, originalPrompt }) {
  if (!imageBase64) throw new Error('analyzeGeneration: imageBase64 is required');
  if (!originalPrompt || !originalPrompt.trim()) throw new Error('analyzeGeneration: originalPrompt is required');

  const body = {
    model: model || 'gemma4:e4b',
    messages: [{
      role: 'user',
      content: buildCritiquePrompt(originalPrompt),
      images: [imageBase64.replace(/^data:[^;]+;base64,/, '')],
    }],
    stream: false,
    format: CRITIQUE_FORMAT,
    options: { temperature: 0 },
  };

  // One retry on an empty response — the documented gemma4:e4b flakiness
  // (see file header) manifests as an empty/refusal response, not an HTTP
  // error, so a second attempt is the cheap, honest mitigation.
  let raw = await postJson(ollamaHost, '/api/chat', body);
  let content = raw && raw.message && raw.message.content;
  if (!content) {
    raw = await postJson(ollamaHost, '/api/chat', body);
    content = raw && raw.message && raw.message.content;
  }
  if (!content) throw new Error('analyzeGeneration: empty response from vision model (after retry)');

  let critique;
  try {
    critique = JSON.parse(content);
  } catch (e) {
    throw new Error(`analyzeGeneration: model did not return valid JSON — ${e.message}`);
  }

  return critique;
}

module.exports = { CRITIQUE_FORMAT, buildCritiquePrompt, analyzeGeneration };
