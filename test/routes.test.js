// HTTP-level integration tests: exercises the ACTUAL Express routes (not
// just the underlying helpers) over real HTTP, against a throwaway
// in-memory MongoDB. Covers the public detail resolver, the share proxy's
// redirect behavior, and admin create/update conflict handling.
const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const express = require('express');
const mongoose = require('mongoose');
const jwt = require('jsonwebtoken');
const { MongoMemoryServer } = require('mongodb-memory-server');

const Property = require('../models/Property');
const { createPropertyWithUniqueSlug, assignSlugAtomically } = require('../utils/slug');

process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-secret-for-route-tests-only';

const propertiesRouter = require('../routes/properties');
const shareRouter = require('../routes/share');

let mongod;
let server;
let baseUrl;
const adminToken = jwt.sign({ id: 'test-admin' }, process.env.JWT_SECRET);

test.before(async () => {
  mongod = await MongoMemoryServer.create();
  await mongoose.connect(mongod.getUri());

  const app = express();
  app.use(express.json());
  app.use('/api/properties', propertiesRouter);
  app.use('/share', shareRouter);

  server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, resolve));
  baseUrl = `http://127.0.0.1:${server.address().port}`;
});

test.after(async () => {
  await new Promise((resolve) => server.close(resolve));
  await mongoose.disconnect();
  await mongod.stop();
});

test.beforeEach(async () => {
  await Property.deleteMany({});
});

const baseProperty = (overrides = {}) => ({
  title_es: 'Propiedad HTTP',
  title_en: 'HTTP Property',
  location: 'Valencia',
  description_es: 'Descripción',
  description_en: 'Description',
  pricePerNight: 100,
  beds: 2,
  baths: 1,
  ...overrides
});

// ---------------------------------------------------------------------------
// GET /api/properties/:id — public resolver
// ---------------------------------------------------------------------------

test('GET /api/properties/:id resolves by current slug', async () => {
  const property = await createPropertyWithUniqueSlug(Property, baseProperty({ slug: 'mi-propiedad' }));

  const res = await fetch(`${baseUrl}/api/properties/mi-propiedad`);
  const body = await res.json();

  assert.equal(res.status, 200);
  assert.equal(body._id, property._id.toString());
  assert.equal(body.slug, 'mi-propiedad');
});

test('GET /api/properties/:id resolves by a historical (renamed) slug', async () => {
  const property = await createPropertyWithUniqueSlug(Property, baseProperty({ slug: 'nombre-viejo' }));
  await assignSlugAtomically(Property, property._id, 'nombre-nuevo');

  const res = await fetch(`${baseUrl}/api/properties/nombre-viejo`);
  const body = await res.json();

  assert.equal(res.status, 200);
  assert.equal(body._id, property._id.toString());
  assert.equal(body.slug, 'nombre-nuevo'); // JSON always reflects the current slug
});

test('GET /api/properties/:id resolves by a legacy ObjectId', async () => {
  const property = await createPropertyWithUniqueSlug(Property, baseProperty({ slug: 'legacy-url' }));

  const res = await fetch(`${baseUrl}/api/properties/${property._id.toString()}`);
  const body = await res.json();

  assert.equal(res.status, 200);
  assert.equal(body.slug, 'legacy-url');
});

test('GET /api/properties/:id returns 404 for an invalid/nonexistent slug', async () => {
  const res = await fetch(`${baseUrl}/api/properties/este-slug-no-existe`);
  assert.equal(res.status, 404);
});

// ---------------------------------------------------------------------------
// GET /share/property/:id — share proxy + redirect behavior
// ---------------------------------------------------------------------------

test('GET /share/property/:id renders directly for the current slug (200, no redirect)', async () => {
  await createPropertyWithUniqueSlug(Property, baseProperty({ slug: 'villa-actual' }));

  const res = await fetch(`${baseUrl}/share/property/villa-actual`, { redirect: 'manual' });
  assert.equal(res.status, 200);
});

test('GET /share/property/:id issues a 301 redirect for a legacy ObjectId', async () => {
  const property = await createPropertyWithUniqueSlug(Property, baseProperty({ slug: 'destino-canonico' }));

  const res = await fetch(`${baseUrl}/share/property/${property._id.toString()}`, { redirect: 'manual' });

  assert.equal(res.status, 301);
  assert.ok(res.headers.get('location').endsWith('/share/property/destino-canonico'));
});

test('GET /share/property/:id issues a 301 redirect for a historical (renamed) slug', async () => {
  const property = await createPropertyWithUniqueSlug(Property, baseProperty({ slug: 'slug-antiguo' }));
  await assignSlugAtomically(Property, property._id, 'slug-nuevo');

  const res = await fetch(`${baseUrl}/share/property/slug-antiguo`, { redirect: 'manual' });

  assert.equal(res.status, 301);
  assert.ok(res.headers.get('location').endsWith('/share/property/slug-nuevo'));
});

test('GET /share/property/:id returns 404 for a nonexistent identifier', async () => {
  const res = await fetch(`${baseUrl}/share/property/no-existe`, { redirect: 'manual' });
  assert.equal(res.status, 404);
});

// ---------------------------------------------------------------------------
// POST /api/properties — admin create, duplicate slug handling over HTTP
// ---------------------------------------------------------------------------

test('POST /api/properties with an explicit duplicate slug returns 409', async () => {
  await createPropertyWithUniqueSlug(Property, baseProperty({ slug: 'tomado' }));

  const res = await fetch(`${baseUrl}/api/properties`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-auth-token': adminToken },
    body: JSON.stringify(baseProperty({ title_es: 'Otra', slug: 'tomado' }))
  });

  assert.equal(res.status, 409);
  assert.equal(await Property.countDocuments(), 1);
});

test('POST /api/properties without auth token is rejected (unrelated behavior unchanged)', async () => {
  const res = await fetch(`${baseUrl}/api/properties`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(baseProperty())
  });

  assert.equal(res.status, 401);
});

// ---------------------------------------------------------------------------
// PUT /api/properties/:id — admin update, slug change + conflict handling
// ---------------------------------------------------------------------------

test('PUT /api/properties/:id renaming the slug archives the old one into slugHistory', async () => {
  const property = await createPropertyWithUniqueSlug(Property, baseProperty({ slug: 'antes' }));

  const res = await fetch(`${baseUrl}/api/properties/${property._id.toString()}`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json', 'x-auth-token': adminToken },
    body: JSON.stringify({ slug: 'despues' })
  });
  const body = await res.json();

  assert.equal(res.status, 200);
  assert.equal(body.slug, 'despues');
  assert.deepEqual(body.slugHistory, ['antes', 'despues']);

  // The old slug must still resolve (backward compatibility for the rename).
  const oldRes = await fetch(`${baseUrl}/api/properties/antes`);
  assert.equal(oldRes.status, 200);
});

test('PUT /api/properties/:id to a slug already used by another property returns 409 and does not modify the document', async () => {
  await createPropertyWithUniqueSlug(Property, baseProperty({ slug: 'ocupado' }));
  const target = await createPropertyWithUniqueSlug(Property, baseProperty({ title_es: 'Objetivo', slug: 'libre' }));

  const res = await fetch(`${baseUrl}/api/properties/${target._id.toString()}`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json', 'x-auth-token': adminToken },
    body: JSON.stringify({ slug: 'ocupado' })
  });

  assert.equal(res.status, 409);

  const unchanged = await Property.findById(target._id);
  assert.equal(unchanged.slug, 'libre'); // untouched
});

test('PUT /api/properties/:id cannot overwrite slugHistory via a raw client payload', async () => {
  const property = await createPropertyWithUniqueSlug(Property, baseProperty({ slug: 'protegido' }));

  const res = await fetch(`${baseUrl}/api/properties/${property._id.toString()}`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json', 'x-auth-token': adminToken },
    body: JSON.stringify({ pricePerNight: 150, slugHistory: ['algo-arbitrario'] })
  });
  const body = await res.json();

  assert.equal(res.status, 200);
  assert.equal(body.pricePerNight, 150); // unrelated field still updates normally
  assert.deepEqual(body.slugHistory, ['protegido']); // NOT overwritten by the client-sent array
});

// ---------------------------------------------------------------------------
// Property manager contact — private to admins
// ---------------------------------------------------------------------------

test('manager contact is saved by PUT but never exposed by the public property endpoints', async () => {
  const property = await createPropertyWithUniqueSlug(Property, baseProperty({ slug: 'con-encargado' }));
  const id = property._id.toString();

  const putRes = await fetch(`${baseUrl}/api/properties/${id}`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json', 'x-auth-token': adminToken },
    body: JSON.stringify({ managerName: ' Ana ', managerWhatsapp: '+58 412 000 0000' })
  });
  assert.equal(putRes.status, 200);

  const listBody = await (await fetch(`${baseUrl}/api/properties`)).json();
  const detailBody = await (await fetch(`${baseUrl}/api/properties/con-encargado`)).json();
  for (const body of [listBody[0], detailBody]) {
    assert.equal('managerName' in body, false);
    assert.equal('managerWhatsapp' in body, false);
  }

  const noAuth = await fetch(`${baseUrl}/api/properties/${id}/manager`);
  assert.equal(noAuth.status, 401);

  const adminRes = await fetch(`${baseUrl}/api/properties/${id}/manager`, { headers: { 'x-auth-token': adminToken } });
  assert.deepEqual(await adminRes.json(), { managerName: 'Ana', managerWhatsapp: '+58 412 000 0000' });
});

// ---------------------------------------------------------------------------
// Price on request
// ---------------------------------------------------------------------------

const createViaApi = (overrides) => fetch(`${baseUrl}/api/properties`, {
  method: 'POST',
  headers: { 'Content-Type': 'application/json', 'x-auth-token': adminToken },
  body: JSON.stringify(baseProperty(overrides))
});

test('POST /api/properties accepts a price-on-request property without a price', async () => {
  const res = await createViaApi({ priceOnRequest: true, pricePerNight: '', slug: 'bajo-consulta' });
  const body = await res.json();

  assert.equal(res.status, 200);
  assert.equal(body.priceOnRequest, true);
  assert.equal(body.pricePerNight, null);
});

test('POST /api/properties still requires a price when not price-on-request', async () => {
  const res = await createViaApi({ pricePerNight: undefined, slug: 'sin-precio' });
  assert.equal(res.status, 400);
});

test('PUT /api/properties/:id clears the stored price when switched to price-on-request, and requires one to switch back', async () => {
  const property = await createPropertyWithUniqueSlug(Property, baseProperty({ slug: 'alterna-precio' }));
  const url = `${baseUrl}/api/properties/${property._id.toString()}`;
  const put = (payload) => fetch(url, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json', 'x-auth-token': adminToken },
    body: JSON.stringify(payload)
  });

  const hidden = await (await put({ priceOnRequest: true, pricePerNight: 100 })).json();
  assert.equal(hidden.priceOnRequest, true);
  assert.equal(hidden.pricePerNight, null);

  assert.equal((await put({ priceOnRequest: false })).status, 400);

  const shown = await (await put({ priceOnRequest: false, pricePerNight: 80 })).json();
  assert.equal(shown.priceOnRequest, false);
  assert.equal(shown.pricePerNight, 80);
});


// ---------------------------------------------------------------------------
// Per-property cleaning fee
// ---------------------------------------------------------------------------

test('POST /api/properties stores a per-property cleaning fee and defaults to 25 when omitted', async () => {
  const custom = await (await createViaApi({ cleaningFee: 40, slug: 'limpieza-40' })).json();
  assert.equal(custom.cleaningFee, 40);

  const free = await (await createViaApi({ cleaningFee: 0, slug: 'limpieza-gratis' })).json();
  assert.equal(free.cleaningFee, 0);

  const defaulted = await (await createViaApi({ slug: 'limpieza-defecto' })).json();
  assert.equal(defaulted.cleaningFee, 25);
});

test('POST /api/properties rejects a negative or non-numeric cleaning fee', async () => {
  assert.equal((await createViaApi({ cleaningFee: -5, slug: 'limpieza-negativa' })).status, 400);
  assert.equal((await createViaApi({ cleaningFee: 'abc', slug: 'limpieza-texto' })).status, 400);
});

test('PUT /api/properties/:id updates only that property\'s cleaning fee', async () => {
  const a = await createPropertyWithUniqueSlug(Property, baseProperty({ slug: 'limpieza-a' }));
  const b = await createPropertyWithUniqueSlug(Property, baseProperty({ slug: 'limpieza-b' }));
  const put = (payload) => fetch(`${baseUrl}/api/properties/${a._id.toString()}`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json', 'x-auth-token': adminToken },
    body: JSON.stringify(payload)
  });

  const updated = await (await put({ cleaningFee: '35.5' })).json();
  assert.equal(updated.cleaningFee, 35.5);
  assert.equal((await Property.findById(b._id)).cleaningFee, 25);

  assert.equal((await put({ cleaningFee: -1 })).status, 400);
  assert.equal((await Property.findById(a._id)).cleaningFee, 35.5);

  const reset = await (await put({ cleaningFee: '' })).json();
  assert.equal(reset.cleaningFee, 25);
});

test('properties saved before cleaningFee existed are served with the default fee', async () => {
  const { insertedId } = await Property.collection.insertOne({
    ...baseProperty({ slug: 'propiedad-antigua' }),
    slugHistory: ['propiedad-antigua'],
    maxCapacity: 4
  });

  const body = await (await fetch(`${baseUrl}/api/properties/${insertedId.toString()}`)).json();
  assert.equal(body.cleaningFee, 25);
});
