// api/login.js
// POST endpoint: server-side login for TEACHERS, LEARNERS and PARENTS.
// (Admins keep using Supabase Auth + the secret key, unchanged.)
//
// Why this exists: before, the whole teachers/learners tables (with passwords and
// PINs) were downloaded into every visitor's browser so the page could compare
// them itself. Now the browser sends what the person typed, the SERVER checks it
// with the service key, and only a signed ticket plus a safe profile comes back
// (never the password, PIN or anyone else's data).
//
// REQUEST (JSON):
//   { role: "teacher", identifier: "<username>",  secret: "<password>" }
//   { role: "learner", identifier: "<adm no>",    secret: "<PIN>" }
//   { role: "parent",  identifier: "<adm no>",    secret: "<phone on file>" }
// RESPONSE: { success:true, token, expiresIn, profile } or { success:false, error }
//
// ENV VARS REQUIRED: SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY (already set),
//                    SUPABASE_JWT_SECRET (new, see _jwt.js)

const crypto = require('crypto');
const { createClient } = require('@supabase/supabase-js');
const { sign, uuidFor } = require('./_jwt');

const TICKET_HOURS = 12;

function safeEqual(a, b) {
  const x = Buffer.from(String(a == null ? '' : a)), y = Buffer.from(String(b == null ? '' : b));
  if (x.length !== y.length) return false;
  return crypto.timingSafeEqual(x, y);
}
const digits = (s) => String(s || '').replace(/[^0-9]/g, '');
// 0712 345 678 / +254712345678 / 254712345678 all compare as the same number
function phoneKey(s) {
  let d = digits(s);
  if (d.startsWith('254')) d = d.slice(3);
  if (d.startsWith('0')) d = d.slice(1);
  return d;
}

// Attempts per minute: per IP (100, so a whole class on one school wifi can log in together) and per account name (6) (stops guessing PINs one by one).
const tries = new Map();
function limited(key, max) {
  const now = Date.now(), e = tries.get(key) || { n: 0, t: now };
  if (now - e.t > 60000) { e.n = 0; e.t = now; }
  e.n += 1; tries.set(key, e);
  return e.n > max;
}

module.exports = async (req, res) => {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
  if (req.method === 'OPTIONS') return res.status(200).end();
  if (req.method !== 'POST') return res.status(405).json({ success: false, error: 'Use POST' });

  try {
    const jwtSecret = process.env.SUPABASE_JWT_SECRET;
    if (!jwtSecret || !process.env.SUPABASE_URL || !process.env.SUPABASE_SERVICE_ROLE_KEY) {
      console.error('login: missing environment variables');
      return res.status(500).json({ success: false, error: 'Server misconfigured' });
    }
    const { role, identifier, secret } = req.body || {};
    if (!['teacher', 'learner', 'parent'].includes(role) || typeof identifier !== 'string' || typeof secret !== 'string' || !identifier.trim() || !secret.trim()) {
      return res.status(400).json({ success: false, error: 'Missing details' });
    }
    const id = identifier.trim(), sec = secret.trim();
    const ip = (req.headers['x-forwarded-for'] || '').split(',')[0].trim() || (req.socket && req.socket.remoteAddress) || 'unknown';
    if (limited('ip:' + ip, 100) || limited('acct:' + role + ':' + id.toLowerCase(), 6)) {
      return res.status(429).json({ success: false, error: 'Too many attempts. Please wait a minute and try again.' });
    }

    const db = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_SERVICE_ROLE_KEY, { auth: { persistSession: false } });
    let row = null, ok = false;

    if (role === 'teacher') {
      const { data, error } = await db.from('se_users').select('id,data').eq('data->>user', id).limit(5);
      if (error) throw error;
      row = (data || []).map((r) => r.data).find((d) => d && d.role === 'teacher' && safeEqual(d.pass, sec)) || null;
      ok = !!row;
    } else {
      const { data, error } = await db.from('se_learners').select('id,data').eq('data->>adm', id).limit(5);
      if (error) throw error;
      const list = (data || []).map((r) => r.data).filter(Boolean);
      if (role === 'learner') row = list.find((d) => safeEqual(d.pin, sec)) || null;
      else row = list.find((d) => (d.parent_phone && phoneKey(d.parent_phone) && safeEqual(phoneKey(d.parent_phone), phoneKey(sec))) || (d.phone && phoneKey(d.phone) && safeEqual(phoneKey(d.phone), phoneKey(sec)))) || null;
      ok = !!row;
    }

    if (!ok) return res.status(401).json({ success: false, error: 'Wrong details' });

    const subjectKey = role === 'teacher' ? 'teacher:' + row.user : 'learner:' + row.adm;
    const now = Math.floor(Date.now() / 1000);
    const token = sign({
      aud: 'authenticated', role: 'authenticated', iss: 'smartedge-login',
      sub: uuidFor(subjectKey), iat: now, exp: now + TICKET_HOURS * 3600,
      app_metadata: { app_role: role, user: row.user || null, adm: row.adm || null, grade: row.grade || null }
    }, jwtSecret);

    // The profile the page needs, WITHOUT the password/PIN.
    const profile = Object.assign({}, row);
    delete profile.pass; delete profile.pin;
    return res.status(200).json({ success: true, token, expiresIn: TICKET_HOURS * 3600, role, profile });
  } catch (err) {
    console.error('login error', err);
    return res.status(500).json({ success: false, error: 'Unexpected server error' });
  }
};
