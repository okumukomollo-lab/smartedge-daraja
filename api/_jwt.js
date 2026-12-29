// api/_jwt.js
// Tiny HS256 token helper (no extra packages). Used to sign the login "ticket"
// that /api/login hands back, and to check tickets on other endpoints.
//
// ENV VAR REQUIRED (Vercel -> Settings -> Environment Variables):
//   SUPABASE_JWT_SECRET  - Supabase dashboard -> Project Settings -> API (or JWT Keys)
//                          -> "JWT Secret" (legacy). NEVER paste this in chat or in code.
//
// The same secret is what Supabase itself uses to check tokens, so a ticket signed
// here is accepted by the database and can be used in row-level-security rules.

const crypto = require('crypto');

const b64u = (b) => Buffer.from(b).toString('base64').replace(/=/g, '').replace(/\+/g, '-').replace(/\//g, '_');
const b64uJson = (o) => b64u(JSON.stringify(o));

function sign(payload, secret) {
  const head = b64uJson({ alg: 'HS256', typ: 'JWT' });
  const body = b64uJson(payload);
  const sig = b64u(crypto.createHmac('sha256', secret).update(head + '.' + body).digest());
  return head + '.' + body + '.' + sig;
}

function verify(token, secret) {
  if (typeof token !== 'string') return null;
  const parts = token.split('.');
  if (parts.length !== 3) return null;
  const expected = b64u(crypto.createHmac('sha256', secret).update(parts[0] + '.' + parts[1]).digest());
  const a = Buffer.from(expected), b = Buffer.from(parts[2]);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;
  let payload;
  try { payload = JSON.parse(Buffer.from(parts[1].replace(/-/g, '+').replace(/_/g, '/'), 'base64').toString('utf8')); } catch (e) { return null; }
  if (!payload || (payload.exp && payload.exp < Math.floor(Date.now() / 1000))) return null;
  return payload;
}

// Stable UUID for a person (Supabase wants "sub" to look like a UUID): v5-style from a name.
function uuidFor(name) {
  const h = crypto.createHash('sha1').update('smartedge:' + name).digest();
  h[6] = (h[6] & 0x0f) | 0x50; h[8] = (h[8] & 0x3f) | 0x80;
  const x = h.slice(0, 16).toString('hex');
  return `${x.slice(0, 8)}-${x.slice(8, 12)}-${x.slice(12, 16)}-${x.slice(16, 20)}-${x.slice(20)}`;
}

// Pull the ticket out of an "Authorization: Bearer ..." header and check it.
function fromRequest(req, secret) {
  const h = req.headers && (req.headers.authorization || req.headers.Authorization);
  if (!h || !/^Bearer /i.test(h)) return null;
  return verify(h.replace(/^Bearer /i, '').trim(), secret);
}

module.exports = { sign, verify, uuidFor, fromRequest };
