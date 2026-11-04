// Integration tests for the slug migration (model + utils/slug.js resolution
// logic). Runs against a REAL, throwaway in-memory MongoDB instance (via
// mongodb-memory-server) so the unique multikey index on `slugHistory` is
// genuinely exercised — not just mocked — for the duplicate-slug tests.
//
// Run with: npm test   (or: node --test test/)
const test = require('node:test');
const assert = require('node:assert/strict');
const mongoose = require('mongoose');
const { MongoMemoryServer } = require('mongodb-memory-server');

const Property = require('../models/Property');
const {
  findPropertyBySlugOrId,
  createPropertyWithUniqueSlug,
  resolveSlugUpdate,
  assignSlugAtomically,
  slugify,
  SlugConflictError,
  InvalidSlugFormatError
} = require('../utils/slug');

let mongod;

test.before(async () => {
  mongod = await MongoMemoryServer.create();
  await mongoose.connect(mongod.getUri());
});

test.after(async () => {
  await mongoose.disconnect();
  await mongod.stop();
});

test.beforeEach(async () => {
  await Property.deleteMany({});
});

const baseProperty = (overrides = {}) => ({
  title_es: 'Propiedad de Prueba',
  title_en: 'Test Property',
  location: 'Valencia',
  description_es: 'Descripción de prueba',
  description_en: 'Test description',
  sqm: 50,
  pricePerNight: 100,
  beds: 2,
  baths: 1,
  ...overrides
});

// ---------------------------------------------------------------------------
// slugify
// ---------------------------------------------------------------------------

test('slugify transliterates accents and produces URL-safe output', () => {
  assert.equal(slugify('Cómodo Hospedaje en Naguanagua'), 'comodo-hospedaje-en-naguanagua');
  assert.equal(slugify('Apartamento  Núñez - Zona Centro!!'), 'apartamento-nunez-zona-centro');
});

// ---------------------------------------------------------------------------
// Property creation (auto-generated vs explicit slugs)
// ---------------------------------------------------------------------------

test('creates a property with an auto-generated slug derived from title_es', async () => {
  const property = await createPropertyWithUniqueSlug(Property, baseProperty());
  assert.equal(property.slug, 'propiedad-de-prueba');
  assert.deepEqual(property.slugHistory, ['propiedad-de-prueba']);
});

test('duplicate titles get disambiguated slugs automatically on create', async () => {
  const p1 = await createPropertyWithUniqueSlug(Property, baseProperty());
  const p2 = await createPropertyWithUniqueSlug(Property, baseProperty());
  const p3 = await createPropertyWithUniqueSlug(Property, baseProperty());

  assert.equal(p1.slug, 'propiedad-de-prueba');
  assert.equal(p2.slug, 'propiedad-de-prueba-2');
  assert.equal(p3.slug, 'propiedad-de-prueba-3');
});

test('explicit duplicate slug on create throws SlugConflictError (no silent mutation)', async () => {
  await createPropertyWithUniqueSlug(Property, baseProperty({ slug: 'mi-slug' }));

  await assert.rejects(
    () => createPropertyWithUniqueSlug(Property, baseProperty({ title_es: 'Otra Propiedad', slug: 'mi-slug' })),
    SlugConflictError
  );

  // The second property must not have been created at all.
  assert.equal(await Property.countDocuments(), 1);
});

test('explicit slug that normalizes to empty throws InvalidSlugFormatError', async () => {
  await assert.rejects(
    () => createPropertyWithUniqueSlug(Property, baseProperty({ slug: '!!!' })),
    InvalidSlugFormatError
  );
});

// ---------------------------------------------------------------------------
// Slug updates (PUT flow): resolveSlugUpdate
// ---------------------------------------------------------------------------

test('resolveSlugUpdate returns null when no slug change was requested', async () => {
  const property = await createPropertyWithUniqueSlug(Property, baseProperty());

  const noChange = await resolveSlugUpdate(Property, {
    propertyId: property._id,
    currentSlug: property.slug,
    requestedSlug: property.slug
  });
  assert.equal(noChange, null);

  const notProvided = await resolveSlugUpdate(Property, {
    propertyId: property._id,
    currentSlug: property.slug,
    requestedSlug: undefined
  });
  assert.equal(notProvided, null);
});

test('resolveSlugUpdate returns the new slug when changed and available', async () => {
  const property = await createPropertyWithUniqueSlug(Property, baseProperty());

  const newSlug = await resolveSlugUpdate(Property, {
    propertyId: property._id,
    currentSlug: property.slug,
    requestedSlug: 'Nuevo Slug'
  });

  assert.equal(newSlug, 'nuevo-slug');
});

test('resolveSlugUpdate rejects a slug already used by a DIFFERENT property', async () => {
  await createPropertyWithUniqueSlug(Property, baseProperty({ slug: 'slug-uno' }));
  const p2 = await createPropertyWithUniqueSlug(Property, baseProperty({ title_es: 'Otra', slug: 'slug-dos' }));

  await assert.rejects(
    () => resolveSlugUpdate(Property, { propertyId: p2._id, currentSlug: p2.slug, requestedSlug: 'slug-uno' }),
    SlugConflictError
  );
});

test('resolveSlugUpdate allows a property to reclaim its OWN historical slug', async () => {
  const property = await createPropertyWithUniqueSlug(Property, baseProperty({ slug: 'old-slug' }));
  await assignSlugAtomically(Property, property._id, 'new-slug');
  const updated = await Property.findById(property._id);
  assert.deepEqual(updated.slugHistory, ['old-slug', 'new-slug']);

  // Reclaiming its own prior slug must NOT be treated as a conflict with
  // "someone else" — this is the partially-populated-history edge case.
  const result = await resolveSlugUpdate(Property, {
    propertyId: updated._id,
    currentSlug: updated.slug,
    requestedSlug: 'old-slug'
  });
  assert.equal(result, 'old-slug');
});

// ---------------------------------------------------------------------------
// Resolution: findPropertyBySlugOrId — current slug, historical slug, legacy
// ObjectId, invalid/nonexistent identifiers
// ---------------------------------------------------------------------------

test('findPropertyBySlugOrId resolves by the CURRENT slug', async () => {
  const property = await createPropertyWithUniqueSlug(Property, baseProperty({ slug: 'villa-actual' }));

  const { property: found, isCurrentSlug } = await findPropertyBySlugOrId(Property, 'villa-actual');

  assert.equal(found._id.toString(), property._id.toString());
  assert.equal(isCurrentSlug, true);
});

test('findPropertyBySlugOrId resolves by a HISTORICAL slug and flags isCurrentSlug=false', async () => {
  const property = await createPropertyWithUniqueSlug(Property, baseProperty({ slug: 'nombre-viejo' }));
  await assignSlugAtomically(Property, property._id, 'nombre-nuevo');

  const { property: found, isCurrentSlug } = await findPropertyBySlugOrId(Property, 'nombre-viejo');

  assert.equal(found._id.toString(), property._id.toString());
  assert.equal(found.slug, 'nombre-nuevo'); // always reflects the CURRENT state
  assert.equal(isCurrentSlug, false); // signals the caller should redirect/self-heal
});

test('findPropertyBySlugOrId resolves by a legacy ObjectId and flags isCurrentSlug=false', async () => {
  const property = await createPropertyWithUniqueSlug(Property, baseProperty({ slug: 'legacy-prop' }));

  const { property: found, isCurrentSlug } = await findPropertyBySlugOrId(Property, property._id.toString());

  assert.equal(found._id.toString(), property._id.toString());
  assert.equal(isCurrentSlug, false);
});

test('findPropertyBySlugOrId returns null for a nonexistent slug', async () => {
  const { property: found } = await findPropertyBySlugOrId(Property, 'este-slug-no-existe');
  assert.equal(found, null);
});

test('findPropertyBySlugOrId returns null for a well-formed but nonexistent ObjectId', async () => {
  const fakeId = new mongoose.Types.ObjectId().toString();
  const { property: found } = await findPropertyBySlugOrId(Property, fakeId);
  assert.equal(found, null);
});

test('findPropertyBySlugOrId returns null for a malformed, non-slug, non-ObjectId identifier', async () => {
  const { property: found } = await findPropertyBySlugOrId(Property, 'not an object id!!');
  assert.equal(found, null);
});

// ---------------------------------------------------------------------------
// Schema-level enforcement (Phase C: slug required) against the real DB
// ---------------------------------------------------------------------------

test('Property schema rejects saving without a slug (required, Phase C)', async () => {
  const prop = new Property(baseProperty());
  await assert.rejects(() => prop.save(), /slug/i);
});

test('Property schema rejects a slug with an invalid format', async () => {
  const prop = new Property(baseProperty({ slug: 'Invalid Slug!!' }));
  await assert.rejects(() => prop.save());
});

// ---------------------------------------------------------------------------
// Real database-level duplicate enforcement (bypasses app logic entirely to
// prove the unique multikey index itself, not just the application checks)
// ---------------------------------------------------------------------------

test('the real MongoDB unique index on slugHistory rejects a genuine duplicate', async () => {
  const doc = (slug) => ({
    ...baseProperty(),
    slug,
    slugHistory: [slug],
    maxCapacity: 5,
    isActive: true,
    displayOrder: null,
    createdAt: new Date(),
    updatedAt: new Date()
  });

  await Property.collection.insertOne(doc('colision'));

  await assert.rejects(
    () => Property.collection.insertOne(doc('colision')),
    (err) => err.code === 11000
  );
});

test('the real MongoDB unique index rejects a NEW slug that collides with another property\'s OLD (historical) slug', async () => {
  const property = await createPropertyWithUniqueSlug(Property, baseProperty({ slug: 'renombrada' }));
  await assignSlugAtomically(Property, property._id, 'nombre-actual'); // 'renombrada' now lives only in history

  const other = await createPropertyWithUniqueSlug(Property, baseProperty({ title_es: 'Otra', slug: 'otra-propiedad' }));

  await assert.rejects(
    () => assignSlugAtomically(Property, other._id, 'renombrada'),
    (err) => err.code === 11000
  );
});
