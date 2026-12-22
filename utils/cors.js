// Browser origins allowed to call this API. Override in production with the
// CORS_ORIGINS env var (comma-separated, exact origins: scheme + host, no path
// or trailing slash). When it is set, it REPLACES this list entirely.
const DEFAULT_ORIGINS = [
  'https://www.hospedajepordias.com',
  'https://hospedajepordias.com',
  'https://hpdvnz.netlify.app',
  'http://localhost:5173'
];

const parseOrigins = (value) => String(value || '')
  .split(',')
  .map((origin) => origin.trim().replace(/\/+$/, ''))
  .filter(Boolean);

const getAllowedOrigins = (env = process.env) => {
  const configured = parseOrigins(env.CORS_ORIGINS);
  return configured.length > 0 ? configured : DEFAULT_ORIGINS;
};

const buildCorsOptions = (allowedOrigins = getAllowedOrigins()) => ({
  // Exact-match allowlist. Requests without an Origin header (server-to-server,
  // curl, same-origin) are not browser cross-origin requests and pass through;
  // any other origin simply receives no CORS headers.
  origin: (origin, callback) => callback(null, !origin || allowedOrigins.includes(origin)),
  methods: ['GET', 'POST', 'PUT', 'DELETE', 'OPTIONS', 'PATCH'],
  allowedHeaders: ['Content-Type', 'Authorization', 'x-auth-token'],
  maxAge: 600
});

module.exports = { DEFAULT_ORIGINS, parseOrigins, getAllowedOrigins, buildCorsOptions };
