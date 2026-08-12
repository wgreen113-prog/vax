'use strict';

/**
 * Schema → prompt string. This is where the pipeline lives or dies.
 *
 * The schema is rich (great for consistency + memory), but SDXL's text encoder
 * works in ~77-token chunks — so the prompt string must be CONCISE and PRIORITISED,
 * not a dump of all 13 sections. We front-load the subject and locked continuity
 * traits (so truncation hurts least and consistency anchors stay), then layer
 * appearance → form → materials → colour → kit → environment → light → tone, and
 * put render directives at the end.
 *
 * For design influences we emit each influence's CONTRIBUTION, not the source name
 * (per the brief: say what it contributes, e.g. "biological armor concept", rather
 * than "like Guyver" — clearer to the model and avoids leaning on a proper noun).
 */

const clean = s => String(s == null ? '' : s).trim().replace(/\s+/g, ' ');
const list  = a => (Array.isArray(a) ? a : []).map(clean).filter(Boolean);
const push  = (out, s) => { s = clean(s); if (s) out.push(s); };

// Placeholder values a planner model sometimes writes into optional fields
// instead of leaving them blank ("classification": "unknown"). They carry no
// visual meaning, so we drop them from the prompt rather than waste tokens.
const FILLER = new Set([
  'unknown', 'n/a', 'na', 'none', 'not specified', 'unspecified',
  'not applicable', 'tbd', 'undefined', 'null', 'not sure', 'no data'
]);
const isFiller = s => FILLER.has(String(s == null ? '' : s).trim().toLowerCase());

function schemaToPrompt(o = {}) {
  const pos = [];
  const warnings = [];

  const id   = o.identity || {};
  const pa   = o.physical_appearance || {};
  const sil  = o.silhouette || {};
  const mat  = o.materials || {};
  const col  = o.color_language || {};
  const eq   = o.equipment || {};
  const arm  = o.armor_design || {};
  const env  = o.environment || {};
  const lit  = o.lighting || {};
  const tone = o.emotional_tone || {};
  const qual = o.quality_directives || {};
  const cont = o.continuity_tags || {};

  // 0. Locked continuity traits — the consistency anchors, stated first.
  const locked = list(cont.established_traits_locked);
  if (locked.length) push(pos, locked.join(', '));

  // 1. Subject
  push(pos, [id.name, id.classification].map(clean).filter(Boolean).join(', '));

  // 2. Physical appearance
  push(pos, [pa.build, pa.face, pa.hair, pa.eyes].map(clean).filter(Boolean).join(', '));
  if (list(pa.distinguishing_features).length) push(pos, list(pa.distinguishing_features).join(', '));

  // 3. Silhouette / form
  push(pos, [sil.overall_shape, sil.proportions, sil.movement_style].map(clean).filter(Boolean).join(', '));

  // 4. Materials
  push(pos, [...list(mat.primary), ...list(mat.secondary)].join(', '));
  push(pos, mat.texture_notes);

  // 5. Colour language
  push(pos, list(col.primary_colors).join(', '));
  push(pos, list(col.secondary_colors).join(', '));
  const energy = list(col.energy_accent_colors);
  if (energy.length) push(pos, energy.join(', '));

  // 6. Equipment (drop placeholder gear so we never emit "wielding none")
  for (const w of (Array.isArray(eq.weapons) ? eq.weapons : [])) {
    const name = isFiller(w && w.name) ? '' : clean(w && w.name);
    const desc = isFiller(w && w.description) ? '' : clean(w && w.description);
    if (name || desc) push(pos, `wielding ${[name, desc].filter(Boolean).join(' — ')}`);
  }
  const companions = list(eq.companions).filter(c => !isFiller(c));
  if (companions.length) push(pos, `accompanied by ${companions.join(', ')}`);

  // 7. Armor design — emit contributions, not source names
  push(pos, arm.technology_basis);
  const contributions = (Array.isArray(arm.design_influences) ? arm.design_influences : [])
    .map(i => clean(i && i.contribution)).filter(Boolean);
  if (contributions.length) push(pos, contributions.join(', '));

  // 8. Environment
  push(pos, [env.location, env.weather, env.time_of_day].map(clean).filter(Boolean).join(', '));
  if (list(env.atmospheric_elements).length) push(pos, list(env.atmospheric_elements).join(', '));

  // 9. Lighting
  push(pos, [lit.mood, lit.primary_source, lit.accent_lighting].map(clean).filter(Boolean).join(', '));

  // 10. Emotional tone
  if (list(tone.mood_keywords).length) push(pos, list(tone.mood_keywords).join(', '));

  // 11. Quality directives — last
  push(pos, [qual.render_style, qual.detail_level].map(clean).filter(Boolean).join(', '));

  // Flatten to comma-phrases and drop exact duplicates (case-insensitive), keeping
  // first occurrence — so a locked trait stated up front isn't repeated by its source
  // section (e.g. "Dark violet eyes"). Trims real token bloat with zero quality loss.
  const seen = new Set();
  const phrases = [];
  for (const clause of pos) {
    for (const part of clause.split(',').map(s => s.trim()).filter(Boolean)) {
      const key = part.toLowerCase();
      if (seen.has(key)) continue;
      if (FILLER.has(key)) continue;   // drop placeholder noise ("unknown", "not specified")
      seen.add(key);
      phrases.push(part);
    }
  }
  const positive = phrases.join(', ');
  const negative = list(o.negative_prompt && o.negative_prompt.exclude).join(', ');

  // Rough CLIP-token estimate (~1.3 tokens/word). SDXL chunks past 77, but warn if heavy.
  const tokenEstimate = Math.round(positive.split(/\s+/).filter(Boolean).length * 1.3);
  if (tokenEstimate > 150) {
    warnings.push(`Positive prompt is ~${tokenEstimate} tokens — long for SDXL; consider trimming lower-priority sections.`);
  }

  return { positive, negative, tokenEstimate, warnings };
}

module.exports = { schemaToPrompt };
