const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const express = require('express');
const cors = require('cors');

const { buildCorsOptions, getAllowedOrigins, DEFAULT_ORIGINS } = require('../utils/cors');

const startServer = async (allowedOrigins) => {
  const app = express();
  app.use(cors(buildCorsOptions(allowedOrigins)));
  app.get('/ping', (req, res) => res.json({ ok: true }));

  const server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, resolve));
  return { server, baseUrl: `http://127.0.0.1:${server.address().port}` };
};

test('allows the official domains and rejects unknown origins', async () => {
  const { server, baseUrl } = await startServer(getAllowedOrigins({}));

  try {
    for (const origin of ['https://www.hospedajepordias.com', 'https://hospedajepordias.com']) {
      const res = await fetch(`${baseUrl}/ping`, { headers: { Origin: origin } });
      assert.equal(res.headers.get('access-control-allow-origin'), origin);
    }

    const rejected = await fetch(`${baseUrl}/ping`, { headers: { Origin: 'https://evil.example' } });
    assert.equal(rejected.headers.get('access-control-allow-origin'), null);

    const lookalike = await fetch(`${baseUrl}/ping`, { headers: { Origin: 'https://www.hospedajepordias.com.evil.example' } });
    assert.equal(lookalike.headers.get('access-control-allow-origin'), null);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test('CORS_ORIGINS replaces the default list and ignores trailing slashes', () => {
  const origins = getAllowedOrigins({ CORS_ORIGINS: ' https://a.example/ , https://b.example ' });
  assert.deepEqual(origins, ['https://a.example', 'https://b.example']);
  assert.deepEqual(getAllowedOrigins({}), DEFAULT_ORIGINS);
});
