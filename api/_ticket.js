// api/_ticket.js
// Shared helpers for the endpoints that hand out a login ticket
// (enroll.js and link-login.js). login.js keeps its own copy on purpose,
// because it is already live and proven.
const crypto = require('crypto');
const { sign, uuidFor } = require('./_jwt');

const TICKET_HOURS = 12;

function safeEqual(a, b) {
  const x = Buffer.from(String(a == null ? '' : a)), y = Buffer.from(String(b == null ? '' : b));
  if (x.length !== y.length) return false;
  return crypto.timingSafeEqual(x, y);
}

// Attempts per window: simple in-memory counter (resets on a cold start).
const tries = new Map();
function limited(key, max, windowMs) {
  const now = Date.now(), e = tries.get(key) || { n: 0, t: now };
  if (now - e.t > windowMs) { e.n = 0; e.t = now; }
  e.n += 1; tries.set(key, e);
  return e.n > max;
}

function clientIp(req) {
  return (req.headers['x-forwarded-for'] || '').split(',')[0].trim() || (req.socket && req.socket.remoteAddress) || 'unknown';
}

function cors(res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
}

// A signed learner ticket + the profile WITHOUT the PIN.
function learnerTicket(row, jwtSecret) {
  const now = Math.floor(Date.now() / 1000);
  const token = sign({
    aud: 'authenticated', role: 'authenticated', iss: 'smartedge-login',
    sub: uuidFor('learner:' + row.adm), iat: now, exp: now + TICKET_HOURS * 3600,
    app_metadata: { app_role: 'learner', user: null, adm: row.adm || null, grade: row.grade || null }
  }, jwtSecret);
  const profile = Object.assign({}, row);
  delete profile.pass; delete profile.pin;
  return { token, expiresIn: TICKET_HOURS * 3600, profile };
}

module.exports = { safeEqual, limited, clientIp, cors, learnerTicket, TICKET_HOURS };
