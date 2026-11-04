// Shared slug generation utilities for Property documents.
//
// Used today by scripts/backfillPropertySlugs.js, and intended for reuse
// later by the property create/update routes — kept framework-agnostic
// (no Express dependency) so it can be imported from either context.

const mongoose = require('mongoose');

const MAX_GENERATION_ATTEMPTS = 20;

// Single source of truth for the slug URL-safe format, shared by the
// Property schema validator and every route/script that checks or builds one.
const SLUG_FORMAT = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

const isValidSlugFormat = (slug) => typeof slug === 'string' && SLUG_FORMAT.test(slug);

// Thrown when an explicitly admin-provided slug is already in use. Callers
// should surface this as an HTTP 409 and let the admin choose a different
// value — explicit choices are never silently overwritten/regenerated.
class SlugConflictError extends Error {
  constructor(slug) {
    super(`El slug "${slug}" ya está en uso.`);
    this.name = 'SlugConflictError';
    this.slug = slug;
  }
}

// Thrown when an explicitly provided slug doesn't match the allowed format
// after normalization. Callers should surface this as an HTTP 400.
class InvalidSlugFormatError extends Error {
  constructor(rawValue) {
    super('El slug solo puede contener letras minúsculas, números y guiones.');
    this.name = 'InvalidSlugFormatError';
    this.rawValue = rawValue;
  }
}

// Transliterates accented/Spanish characters (á, ñ, ü, etc.) and produces a
// lowercase, hyphenated, URL-safe string. Mirrors the Property.slug format
// validator (/^[a-z0-9]+(?:-[a-z0-9]+)*$/).
const slugify = (text) => {
  return String(text || '')
    .normalize('NFD') // decomposes accented letters, e.g. "ñ" -> "n" + combining tilde
    .replace(/[\u0300-\u036f]/g, '') // strip the combining diacritical marks left behind
    .toLowerCase()
    .replace(/[^a-z0-9\s-]/g, '') // drop any remaining punctuation/symbols
    .trim()
    .replace(/[\s_]+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-+|-+$/g, '');
};

// Deterministic, human-readable disambiguation for duplicate titles:
// "comodo-apartamento", "comodo-apartamento-2", "comodo-apartamento-3", ...
const buildCandidate = (baseSlug, attempt) => (attempt === 0 ? baseSlug : `${baseSlug}-${attempt + 1}`);

// Checks whether a slug is already claimed by ANY property — current or
// historical — since slugHistory always includes the current slug as its
// most recent entry. `reserved` lets callers (e.g. a dry-run processing many
// properties in one pass without writing to the DB) account for candidates
// already claimed earlier in the same run.
const isSlugTaken = async (PropertyModel, slug, { excludeId, reserved } = {}) => {
  if (reserved && reserved.has(slug)) return true;

  const query = { slugHistory: slug };
  if (excludeId) query._id = { $ne: excludeId };

  const existing = await PropertyModel.exists(query);
  return Boolean(existing);
};

// Finds a free slug for the given base text. This is a PRE-CHECK only — the
// database's unique index on slugHistory remains the final authority against
// race conditions. Callers that persist the result must still handle a
// duplicate-key error (see generateAndAssignUniqueSlug below).
const generateUniqueSlug = async (PropertyModel, baseText, { excludeId, reserved } = {}) => {
  const base = slugify(baseText) || `propiedad-${Date.now()}`;

  for (let attempt = 0; attempt < MAX_GENERATION_ATTEMPTS; attempt += 1) {
    const candidate = buildCandidate(base, attempt);
    // eslint-disable-next-line no-await-in-loop
    const taken = await isSlugTaken(PropertyModel, candidate, { excludeId, reserved });
    if (!taken) return candidate;
  }

  // Extremely unlikely fallback (20 collisions on the same base text): fall
  // back to an ObjectId-derived suffix to guarantee termination.
  return `${base}-${new mongoose.Types.ObjectId().toString().slice(-6)}`;
};

// Atomically sets `slug` and appends it to `slugHistory` in a SINGLE update
// call, so the current slug always matches the history's most recent entry
// and the two fields can never drift apart from a partial write.
// $addToSet (not $push) guarantees the value is never duplicated within this
// document's own history. The unique index on slugHistory is what rejects
// the write with a duplicate-key error (E11000) if another document already
// claimed this exact slug.
const assignSlugAtomically = (PropertyModel, propertyId, slug) => PropertyModel.updateOne(
  { _id: propertyId },
  { $set: { slug }, $addToSet: { slugHistory: slug } }
);

// Generates a unique slug and persists it, retrying with a fresh candidate
// if a concurrent write wins the race (duplicate-key error on the
// slugHistory index). The pre-check in generateUniqueSlug is just a fast
// path — this retry loop is what makes the operation safe under concurrency.
const generateAndAssignUniqueSlug = async (PropertyModel, { propertyId, baseText, excludeId }) => {
  let lastError;

  for (let attempt = 0; attempt < MAX_GENERATION_ATTEMPTS; attempt += 1) {
    // eslint-disable-next-line no-await-in-loop
    const candidate = await generateUniqueSlug(PropertyModel, baseText, { excludeId });

    try {
      // eslint-disable-next-line no-await-in-loop
      await assignSlugAtomically(PropertyModel, propertyId, candidate);
      return candidate;
    } catch (err) {
      if (err && err.code === 11000) {
        lastError = err; // another writer just claimed this candidate; retry with a fresh one
        continue;
      }
      throw err;
    }
  }

  throw lastError || new Error('No se pudo generar un slug único después de varios intentos');
};

// Resolves a public-facing property URL identifier that may be a current
// slug, a historical slug (from a prior rename), or a legacy MongoDB
// ObjectId. Returns `{ property, isCurrentSlug }`, or `{ property: null,
// isCurrentSlug: false }` if nothing matches.
//
// A single slugHistory query covers both current AND historical slugs at
// once (current is always the array's last entry). `isCurrentSlug` tells
// the caller whether the identifier used in the request IS the canonical
// one — false means the request came in via an old slug or a raw ObjectId,
// which callers use as the trigger for a redirect / self-heal to the
// canonical URL.
const findPropertyBySlugOrId = async (PropertyModel, idOrSlug, { select } = {}) => {
  if (!idOrSlug) return { property: null, isCurrentSlug: false };

  let query = PropertyModel.findOne({ slugHistory: idOrSlug });
  if (select) query = query.select(select);
  let property = await query;

  if (!property && mongoose.Types.ObjectId.isValid(idOrSlug)) {
    let byIdQuery = PropertyModel.findById(idOrSlug);
    if (select) byIdQuery = byIdQuery.select(select);
    property = await byIdQuery;
  }

  if (!property) return { property: null, isCurrentSlug: false };
  return { property, isCurrentSlug: property.slug === idOrSlug };
};

// Creates a brand-new Property document with a guaranteed-unique slug.
//
// - If `propertyData.slug` is set (an admin explicitly typed/edited it), a
//   conflict is NEVER silently resolved: it throws SlugConflictError so the
//   route can return a 409 and let the admin pick a different value.
// - If no slug is given, a candidate is derived from the title and conflicts
//   are resolved automatically by regenerating a disambiguated candidate and
//   retrying the insert — the concurrency-safe path for two simultaneous
//   creates with identical titles.
const createPropertyWithUniqueSlug = async (PropertyModel, propertyData) => {
  const { slug: explicitSlugRaw, ...rest } = propertyData;

  if (explicitSlugRaw) {
    const candidate = slugify(explicitSlugRaw);
    if (!isValidSlugFormat(candidate)) throw new InvalidSlugFormatError(explicitSlugRaw);

    const taken = await isSlugTaken(PropertyModel, candidate);
    if (taken) throw new SlugConflictError(candidate);

    const doc = new PropertyModel({ ...rest, slug: candidate, slugHistory: [candidate] });
    try {
      return await doc.save();
    } catch (err) {
      if (err && err.code === 11000) throw new SlugConflictError(candidate); // lost a race since the pre-check
      throw err;
    }
  }

  let lastError;
  for (let attempt = 0; attempt < MAX_GENERATION_ATTEMPTS; attempt += 1) {
    // eslint-disable-next-line no-await-in-loop
    const candidate = await generateUniqueSlug(PropertyModel, rest.title_es || rest.title_en);
    const doc = new PropertyModel({ ...rest, slug: candidate, slugHistory: [candidate] });
    try {
      // eslint-disable-next-line no-await-in-loop
      return await doc.save();
    } catch (err) {
      if (err && err.code === 11000) {
        lastError = err;
        continue;
      }
      throw err;
    }
  }

  throw lastError || new Error('No se pudo generar un slug único después de varios intentos');
};

// Pre-checks a requested slug change for an existing property (PUT/update
// flow). Returns `null` if the request didn't ask for a slug change (no
// `requestedSlug`, or it equals the current one) — the caller should leave
// `slug`/`slugHistory` untouched in that case. Otherwise returns the
// normalized new slug for the caller to apply, atomically, via
// `{ $set: { slug }, $addToSet: { slugHistory: slug } }` in the SAME update
// call as any other field changes.
//
// This is a pre-check only (same caveat as generateUniqueSlug): the caller
// must still catch a duplicate-key error on the actual write and translate
// it to SlugConflictError/409, since a concurrent change could win the race
// after this check passes.
const resolveSlugUpdate = async (PropertyModel, { propertyId, currentSlug, requestedSlug }) => {
  if (!requestedSlug) return null;

  const candidate = slugify(requestedSlug);
  if (candidate === currentSlug) return null; // no actual change requested

  if (!isValidSlugFormat(candidate)) throw new InvalidSlugFormatError(requestedSlug);

  const taken = await isSlugTaken(PropertyModel, candidate, { excludeId: propertyId });
  if (taken) throw new SlugConflictError(candidate);

  return candidate;
};

module.exports = {
  SLUG_FORMAT,
  isValidSlugFormat,
  SlugConflictError,
  InvalidSlugFormatError,
  slugify,
  buildCandidate,
  isSlugTaken,
  generateUniqueSlug,
  assignSlugAtomically,
  generateAndAssignUniqueSlug,
  findPropertyBySlugOrId,
  createPropertyWithUniqueSlug,
  resolveSlugUpdate
};
