// Booking request flow + email notifications. The Resend HTTP call is stubbed
// (axios.post), so no real email is ever sent.
const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const express = require('express');
const mongoose = require('mongoose');
const axios = require('axios');
const jwt = require('jsonwebtoken');
const { MongoMemoryServer } = require('mongodb-memory-server');

const Property = require('../models/Property');
const BookingRequest = require('../models/BookingRequest');
const { createPropertyWithUniqueSlug } = require('../utils/slug');
const bookingsRouter = require('../routes/bookings');

let mongod;
let server;
let baseUrl;
const originalPost = axios.post;
const originalEnv = { ...process.env };
let calls;
let property;

test.before(async () => {
  mongod = await MongoMemoryServer.create();
  await mongoose.connect(mongod.getUri());

  const app = express();
  app.use(express.json());
  app.use('/api/bookings', bookingsRouter);
  server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, resolve));
  baseUrl = `http://127.0.0.1:${server.address().port}`;
});

test.after(async () => {
  axios.post = originalPost;
  await new Promise((resolve) => server.close(resolve));
  await mongoose.disconnect();
  await mongod.stop();
});

test.beforeEach(async () => {
  await Promise.all([Property.deleteMany({}), BookingRequest.deleteMany({})]);
  process.env.RESEND_API_KEY = 'test-key';
  process.env.NOTIFY_EMAIL_TO = 'admin@example.com';
  process.env.MAIL_FROM = 'Hospedaje <reservas@example.com>';
  calls = [];
  axios.post = async (url, body, config) => {
    calls.push({ url, body, config });
    return { data: { id: `email-${calls.length}` } };
  };
  property = await createPropertyWithUniqueSlug(Property, {
    title_es: 'Apartamento Centro',
    title_en: 'Downtown Apartment',
    location: 'Valencia',
    description_es: 'd',
    description_en: 'd',
    pricePerNight: 100,
    beds: 1,
    baths: 1,
    maxCapacity: 4
  });
});

test.afterEach(() => {
  process.env = { ...originalEnv };
});

const submitBooking = (overrides = {}) => fetch(`${baseUrl}/api/bookings`, {
  method: 'POST',
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify({
    propertyId: property._id.toString(),
    guestName: 'Ana Pérez',
    email: 'ana@example.com',
    whatsapp: '+58 412 000 0000',
    startDate: '2030-05-10',
    endDate: '2030-05-13',
    guests: 2,
    totalPrice: 1,
    language: 'es',
    ...overrides
  })
});

const until = async (condition) => {
  for (let i = 0; i < 100; i += 1) {
    if (await condition()) return;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error('Condition not met in time');
};

test('a saved request sends the admin email and a guest confirmation without any price', async () => {
  process.env.CONTACT_WHATSAPP = '+58 412 999 0000';
  const res = await submitBooking({ guestName: '<b>Ana</b>', language: 'en' });
  assert.equal(res.status, 201);

  await until(() => calls.length === 2);
  const admin = calls.find((c) => c.body.to[0] === 'admin@example.com');
  const guest = calls.find((c) => c.body.to[0] === 'ana@example.com');

  assert.equal(admin.url, 'https://api.resend.com/emails');
  assert.equal(admin.config.headers.Authorization, 'Bearer test-key');
  assert.equal(admin.body.reply_to, 'ana@example.com');
  assert.match(admin.body.html, /Apartamento Centro/);
  assert.match(admin.body.html, /&lt;b&gt;/); // guest input is escaped
  assert.doesNotMatch(admin.body.html, /<b>Ana/);

  // Nothing internal in a message that a plain Reply would quote back to the guest.
  assert.doesNotMatch(admin.body.html + admin.body.text, /\/admin|bandeja|navegador|bajo consulta/i);
  assert.match(admin.body.html, /Responder al huésped/);
  assert.match(admin.body.html, /href="mailto:ana%40example\.com\?subject=Re%3A/);

  // No-reply: separate sender, no Reply-To, flagged as automated, and no invitation to reply.
  assert.equal(admin.body.from, 'Hospedaje <reservas@example.com>');
  assert.equal(guest.body.from, 'Hospedaje Por Días <no-reply@hospedajepordias.com>');
  assert.equal('reply_to' in guest.body, false);
  assert.equal(guest.body.headers['Auto-Submitted'], 'auto-generated');
  assert.match(guest.body.html, /please do not reply/);
  assert.match(guest.body.html, /https:\/\/wa\.me\/584129990000/); // the way to reach us instead
  assert.match(guest.body.text, /https:\/\/wa\.me\/584129990000/);
  assert.match(guest.body.subject, /We received your request/); // English requested
  assert.match(guest.body.html, /Downtown Apartment/);
  assert.doesNotMatch(guest.body.html + guest.body.text, /\$\s?\d/); // no price in the guest copy
  assert.notEqual(admin.config.headers['Idempotency-Key'], guest.config.headers['Idempotency-Key']);

  await until(async () => {
    const saved = await BookingRequest.findOne();
    return saved.adminNotifiedAt && saved.guestConfirmedAt;
  });
});

test('a crafted guest email cannot inject extra mailto parameters into the admin email links', async () => {
  const res = await submitBooking({ email: 'x@example.com?bcc=evil@attacker.com' });
  assert.equal(res.status, 201);

  await until(() => calls.some((c) => c.body.to[0] === 'admin@example.com'));
  const { html, text } = calls.find((c) => c.body.to[0] === 'admin@example.com').body;
  assert.doesNotMatch(html, /mailto:[^"]*\?bcc=/);
  assert.doesNotMatch(text, /mailto:[^\s]*\?bcc=/);
});

test('a mail failure never fails the request, and the request stays saved with the error recorded', async () => {
  axios.post = async () => {
    const err = new Error('forbidden');
    err.response = { status: 403, data: { message: 'domain not verified' } };
    throw err;
  };

  const res = await submitBooking();
  assert.equal(res.status, 201);

  await until(async () => (await BookingRequest.findOne()).notifyError !== '');
  const saved = await BookingRequest.findOne();
  assert.match(saved.notifyError, /domain not verified/);
  assert.equal(saved.adminNotifiedAt, null);
  assert.equal(saved.guestConfirmedAt, null);
});

test('without RESEND_API_KEY the request is still saved and nothing is sent', async () => {
  delete process.env.RESEND_API_KEY;

  const res = await submitBooking();
  assert.equal(res.status, 201);

  await new Promise((resolve) => setTimeout(resolve, 100));
  assert.equal(calls.length, 0);
  assert.equal(await BookingRequest.countDocuments(), 1);
});

test('confirmations to one address are capped per day, while the admin is still notified', async () => {
  for (let i = 0; i < 4; i += 1) {
    // eslint-disable-next-line no-await-in-loop
    assert.equal((await submitBooking()).status, 201);
  }

  await until(() => calls.filter((c) => c.body.to[0] === 'admin@example.com').length === 4);
  await new Promise((resolve) => setTimeout(resolve, 100));
  assert.equal(calls.filter((c) => c.body.to[0] === 'ana@example.com').length, 3);
});

test('GET /api/bookings/pending-count requires auth and counts only pending requests', async () => {
  process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-secret-for-booking-tests-only';
  const adminToken = jwt.sign({ id: 'test-admin' }, process.env.JWT_SECRET);

  const unauth = await fetch(`${baseUrl}/api/bookings/pending-count`);
  assert.equal(unauth.status, 401);

  const base = {
    propertyId: property._id,
    guestName: 'Test Guest',
    email: 'guest@example.com',
    startDate: new Date('2026-07-01'),
    endDate: new Date('2026-07-04'),
    guests: 2
  };
  await BookingRequest.insertMany([
    { ...base, status: 'pending' },
    { ...base, status: 'pending' },
    { ...base, status: 'approved' },
    { ...base, status: 'denied' },
    { ...base, status: 'cancelled' }
  ]);

  const res = await fetch(`${baseUrl}/api/bookings/pending-count`, {
    headers: { 'x-auth-token': adminToken }
  });
  const body = await res.json();

  assert.equal(res.status, 200);
  assert.equal(body.count, 2);
});
