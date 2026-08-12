'use strict';

/**
 * Dependency-free validator for the Vex→Vax schema.
 *
 * Why not ajv? For one fixed schema in an Electron app, a tailored validator is
 * ~simpler, adds no dependency/bundle weight, gives domain-specific error
 * messages, and can't drift from the contract. It enforces:
 *   - the object is an object
 *   - identity.name is present and a non-empty string (the only hard requirement)
 *   - any field that IS present has the right type
 * Unknown extra fields are tolerated (lenient) but reported as warnings.
 *
 * Returns { valid, errors[], warnings[] }. Vax must reject anything with errors;
 * Vex should re-resolve errors before handoff.
 */

const { SECTIONS } = require('./schema');

function typeOk(value, type) {
  switch (type) {
    case 'string':   return typeof value === 'string';
    case 'string[]': return Array.isArray(value) && value.every(v => typeof v === 'string');
    case 'object':   return value && typeof value === 'object' && !Array.isArray(value);
    case 'weapon[]':
      return Array.isArray(value) && value.every(w =>
        w && typeof w === 'object' &&
        (w.name === undefined || typeof w.name === 'string') &&
        (w.description === undefined || typeof w.description === 'string') &&
        (w.function === undefined || typeof w.function === 'string'));
    case 'influence[]':
      return Array.isArray(value) && value.every(i =>
        i && typeof i === 'object' &&
        (i.source === undefined || typeof i.source === 'string') &&
        (i.contribution === undefined || typeof i.contribution === 'string'));
    default: return true;
  }
}

function validate(obj) {
  const errors = [];
  const warnings = [];

  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) {
    return { valid: false, errors: ['Prompt object must be a JSON object'], warnings };
  }

  for (const [section, value] of Object.entries(obj)) {
    const spec = SECTIONS[section];
    if (!spec) { warnings.push(`Unknown section "${section}" (ignored)`); continue; }
    if (value == null) continue;
    if (typeof value !== 'object' || Array.isArray(value)) {
      errors.push(`Section "${section}" must be an object`);
      continue;
    }
    // Type-check present leaf fields
    for (const [field, fval] of Object.entries(value)) {
      const t = spec.fields[field];
      if (!t) { warnings.push(`Unknown field "${section}.${field}" (ignored)`); continue; }
      if (fval == null) continue;
      if (!typeOk(fval, t)) errors.push(`"${section}.${field}" should be ${t}`);
    }
  }

  // The one hard requirement: a subject.
  const name = obj.identity && obj.identity.name;
  if (typeof name !== 'string' || !name.trim()) {
    errors.push('identity.name is required (what is the subject?)');
  }
  // Per-section required fields (currently only identity.name, but future-proofed)
  for (const [section, spec] of Object.entries(SECTIONS)) {
    if (!spec.required) continue;
    const sval = obj[section];
    if (!sval) continue; // absent optional section is fine unless it's identity (caught above)
    for (const req of spec.required) {
      if (section === 'identity' && req === 'name') continue; // already handled
      const v = sval[req];
      if (v == null || (typeof v === 'string' && !v.trim())) {
        errors.push(`"${section}.${req}" is required when "${section}" is present`);
      }
    }
  }

  return { valid: errors.length === 0, errors, warnings };
}

module.exports = { validate };
