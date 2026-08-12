'use strict';

/**
 * Vex/Vax structured-pipeline tests — FREE, no ComfyUI, no Electron, no LLM.
 * Validates the schema contract + the schema→prompt translator on the Reaper case.
 *
 * Run: node test/test-pipeline.js
 */

const fs = require('fs');
const path = require('path');
const { validate } = require('../src/pipeline/validate');
const { schemaToPrompt } = require('../src/pipeline/translate');
const { intakeStructured } = require('../src/pipeline/intake');

let passed = 0, failed = 0;
function check(label, cond) {
  if (cond) { passed++; console.log(`  ✓ ${label}`); }
  else      { failed++; console.log(`  ✗ ${label}`); }
}

console.log('\n🎨  Vax — Structured Pipeline Tests (FREE)');
console.log('='.repeat(62));

const reaper = JSON.parse(fs.readFileSync(path.join(__dirname, 'reaper.json'), 'utf8'));

// ── Validation ──────────────────────────────────────────────────────────────
console.log('\nSchema validation');

const r1 = validate(reaper);
check('Project Reaper validates clean', r1.valid && r1.errors.length === 0);

const r2 = validate({ identity: { name: 'a cyberpunk alley' } });
check('Minimal object (just a subject) is valid — optional fields not forced', r2.valid);

const r3 = validate({ physical_appearance: { eyes: 'blue' } });
check('Missing identity.name fails', !r3.valid && r3.errors.some(e => /identity\.name/.test(e)));

const r4 = validate({ identity: { name: 'x' }, color_language: { primary_colors: 'red' } });
check('Wrong type (string where string[] expected) is caught', !r4.valid && r4.errors.some(e => /primary_colors/.test(e)));

const r5 = validate('just a string');
check('Non-object input rejected', !r5.valid);

const r6 = validate({ identity: { name: 'x' }, weird_section: { foo: 1 } });
check('Unknown section tolerated (warning, still valid)', r6.valid && r6.warnings.length > 0);

// ── Translation ─────────────────────────────────────────────────────────────
console.log('\nSchema → prompt translation (Reaper)');

const { positive, negative, tokenEstimate, warnings } = schemaToPrompt(reaper);

check('Positive prompt is produced', positive.length > 0);
check('Locked trait present: Reaver curved black blade', /Reaver|curved black blade|light-absorbing/i.test(positive));
check('Locked trait present: dark violet eyes', /violet eyes/i.test(positive));
check('Locked trait present: midnight blue/purple', /midnight blue|midnight purple/i.test(positive));
check('Companion crow present', /crow/i.test(positive));
check('Influence CONTRIBUTION used, not source name (no "Guyver")', /biological armor concept/i.test(positive) && !/Guyver/i.test(positive));
check('Environment present (jungle, sunset)', /jungle/i.test(positive) && /sunset/i.test(positive));
check('Quality directive present (photorealistic)', /photorealistic/i.test(positive));
check('Negative prompt built from exclude[]', /cartoonish/i.test(negative) && /flat lighting/i.test(negative));
check('Token estimate is reported', typeof tokenEstimate === 'number' && tokenEstimate > 0);

// Filler-token stripping: a planner model sometimes fills optional fields with
// placeholder text instead of omitting them — that noise must not reach the prompt.
const fillerOut = schemaToPrompt({
  identity: { name: 'masked figure', classification: 'unknown' },
  physical_appearance: { build: 'not specified', face: 'angular jaw' },
  materials: { primary: ['n/a', 'matte black plating'] }
});
check('Filler "unknown" stripped', !/\bunknown\b/i.test(fillerOut.positive));
check('Filler "not specified" stripped', !/not specified/i.test(fillerOut.positive));
check('Filler "n/a" stripped', !/\bn\/a\b/i.test(fillerOut.positive));
check('Real content survives the filter', /angular jaw/i.test(fillerOut.positive) && /matte black plating/i.test(fillerOut.positive));

// Placeholder gear must not produce "wielding none" / "accompanied by none".
const gearOut = schemaToPrompt({
  identity: { name: 'x' },
  equipment: { weapons: [{ name: 'none' }, { name: 'Reaver', description: 'curved black blade' }], companions: ['none', 'a crow'] }
});
check('No "wielding none" from placeholder weapon', !/wielding none/i.test(gearOut.positive));
check('Real weapon still emitted', /wielding Reaver/i.test(gearOut.positive));
check('No "accompanied by none"', !/accompanied by none/i.test(gearOut.positive) && /accompanied by .*crow/i.test(gearOut.positive));

// ── Bridge intake (the wiring Vex hits over /structured) ─────────────────────
console.log('\nBridge intake (validate → translate → http payload)');

const okIntake = intakeStructured(reaper);
check('Valid object → 200', okIntake.status === 200);
check('200 payload carries the translated prompt', okIntake.payload.ok && okIntake.payload.prompt.length > 0);
check('200 payload carries negative + token estimate', /cartoonish/i.test(okIntake.payload.negative) && typeof okIntake.payload.tokenEstimate === 'number');
check('Token-bloat warning surfaced to Vex (Reaper is long)', Array.isArray(okIntake.payload.warnings) && okIntake.payload.warnings.some(w => /tokens/i.test(w)));

const minIntake = intakeStructured({ identity: { name: 'a cyberpunk alley' } });
check('Minimal valid object → 200', minIntake.status === 200 && minIntake.payload.prompt.length > 0);

const badName = intakeStructured({ physical_appearance: { eyes: 'blue' } });
check('Missing identity.name → 400 (not generated)', badName.status === 400 && badName.payload.errors.some(e => /identity\.name/.test(e)));

const badType = intakeStructured({ identity: { name: 'x' }, color_language: { primary_colors: 'red' } });
check('Wrong type → 400 with field error', badType.status === 400 && badType.payload.errors.some(e => /primary_colors/.test(e)));

const badShape = intakeStructured('just a string');
check('Non-object → 400', badShape.status === 400);

console.log('\n' + '─'.repeat(62));
console.log(`  Token estimate: ~${tokenEstimate}${warnings.length ? '  ⚠ ' + warnings.join(' ') : ''}`);
console.log('\n  POSITIVE:\n  ' + positive);
console.log('\n  NEGATIVE:\n  ' + negative);

console.log('\n' + '='.repeat(62));
console.log(`Pipeline: ${passed}/${passed + failed} passed${failed ? ` — ${failed} failed` : ' ✓'}`);
process.exit(failed ? 1 : 0);
