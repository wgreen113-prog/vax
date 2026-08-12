'use strict';

/**
 * The Vex → Vax data contract.
 *
 * A structured prompt object. The whole point: Vex hands Vax this object (not a
 * free-text prompt), so generation is consistent and repeatable, and recurring
 * characters keep their locked traits.
 *
 * Design choice: almost everything is OPTIONAL. Only a subject identity is
 * required. This keeps quick requests ("a cyberpunk alley") fast while still
 * supporting fully-specified characters (Project Reaper). Validate "valid shape
 * if present", never "all 13 sections mandatory".
 *
 * SECTIONS is the field spec the validator uses. Each section lists its expected
 * leaf types; the validator only enforces types on fields that are present.
 */

// type tokens: 'string' | 'string[]' | 'object' | 'weapon[]' | 'influence[]'
const SECTIONS = {
  identity: {
    fields: { name: 'string', classification: 'string', backstory_hook: 'string' },
    required: ['name'],            // the only hard requirement in the whole schema
  },
  physical_appearance: {
    fields: { height: 'string', build: 'string', face: 'string', hair: 'string',
              eyes: 'string', distinguishing_features: 'string[]' },
  },
  silhouette: {
    fields: { overall_shape: 'string', movement_style: 'string', proportions: 'string' },
  },
  materials: {
    fields: { primary: 'string[]', secondary: 'string[]', texture_notes: 'string' },
  },
  color_language: {
    fields: { primary_colors: 'string[]', secondary_colors: 'string[]', energy_accent_colors: 'string[]' },
  },
  equipment: {
    fields: { weapons: 'weapon[]', tools: 'string[]', companions: 'string[]' },
  },
  armor_design: {
    fields: { technology_basis: 'string', purpose: 'string', design_influences: 'influence[]' },
  },
  environment: {
    fields: { location: 'string', weather: 'string', time_of_day: 'string', atmospheric_elements: 'string[]' },
  },
  lighting: {
    fields: { primary_source: 'string', mood: 'string', accent_lighting: 'string' },
  },
  emotional_tone: {
    fields: { narrative_moment: 'string', mood_keywords: 'string[]' },
  },
  quality_directives: {
    fields: { render_style: 'string', detail_level: 'string' },
  },
  negative_prompt: {
    fields: { exclude: 'string[]' },
  },
  continuity_tags: {
    fields: { project: 'string', character_id: 'string', established_traits_locked: 'string[]' },
  },
};

// Priority order Vax follows when turning the object into a prompt string.
const PRIORITY = [
  'identity', 'physical_appearance', 'silhouette', 'materials', 'color_language',
  'equipment', 'armor_design', 'environment', 'lighting', 'emotional_tone',
  'quality_directives', 'negative_prompt', 'continuity_tags',
];

// A blank template (handy for Vex to fill, and for docs/tests).
function emptySchema() {
  return {
    identity: { name: '', classification: '', backstory_hook: '' },
    physical_appearance: {}, silhouette: {}, materials: {}, color_language: {},
    equipment: { weapons: [], tools: [], companions: [] },
    armor_design: { design_influences: [] }, environment: {}, lighting: {},
    emotional_tone: {}, quality_directives: {},
    negative_prompt: { exclude: [] },
    continuity_tags: { established_traits_locked: [] },
  };
}

module.exports = { SECTIONS, PRIORITY, emptySchema };
