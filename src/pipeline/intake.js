'use strict';

/**
 * Bridge intake for a STRUCTURED prompt object from Vex.
 *
 * This is the glue between the proven core (validate + translate) and the live
 * Vex→Vax bridge. It is kept PURE and dependency-free — no http, no Electron —
 * so the wiring logic can be unit-tested without launching the app:
 *
 *   - reject anything that fails validation (human-in-the-loop: Vax never
 *     silently generates from a malformed contract — Vex must re-resolve first)
 *   - otherwise translate to a concise, prioritised SDXL prompt string
 *
 * Returns { status, payload }:
 *   400 → { error, errors[], warnings[] }                 (invalid — do not generate)
 *   200 → { ok, prompt, negative, tokenEstimate, warnings[] }
 *
 * The bridge forwards the 200 payload's prompt/negative to the renderer and
 * echoes the whole payload back to Vex (so Vex sees the token estimate + any
 * warnings it should act on).
 */

const { validate } = require('./validate');
const { schemaToPrompt } = require('./translate');

function intakeStructured(data) {
  const v = validate(data);
  if (!v.valid) {
    return {
      status: 400,
      payload: { error: 'invalid structured prompt', errors: v.errors, warnings: v.warnings },
    };
  }

  // Translation shouldn't throw on a validated object, but guard it so a surprise
  // never becomes a cryptic 400 — surface it as a clean 500 instead.
  let result;
  try {
    result = schemaToPrompt(data);
  } catch (e) {
    return {
      status: 500,
      payload: { error: 'translation failed', detail: e && e.message, warnings: v.warnings },
    };
  }
  const { positive, negative, tokenEstimate, warnings } = result;

  // Defensive: a validated object always yields at least its subject, but never
  // forward an empty prompt to generation.
  if (!positive || !positive.trim()) {
    return {
      status: 400,
      payload: { error: 'structured object produced an empty prompt', errors: ['nothing to render'], warnings: v.warnings },
    };
  }

  return {
    status: 200,
    payload: {
      ok: true,
      prompt: positive,
      negative,
      tokenEstimate,
      // schema warnings (unknown sections/fields) + translate warnings (token bloat)
      warnings: [...v.warnings, ...warnings],
    },
  };
}

module.exports = { intakeStructured };
