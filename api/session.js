// api/session.js
// One endpoint, two jobs (kept in one file because the free Vercel plan allows only 12 functions):
//   POST { action:"enroll", name, grade, pin, phone, email? }  -> a new learner signs up
//   POST { action:"link",   token }                            -> a learner opens their personal link
// Both return a login TICKET (same as /api/login) and a profile WITHOUT the PIN.
//
// Why: before, the browser read EVERY learner to invent an admission number or to match a
// link, and wrote new learners straight into the database. That needed the learners table
// to be readable and writable by anyone with the public key. Now the SERVER does it with
// the service key, so that table can be closed to the public.
//
// The link format is unchanged, so links already sent on WhatsApp keep working. (Heads up:
// that format is base64 of "adm|pin|secret", so a link contains the PIN in disguise. A signed
// link format will replace it in a later step.)
//
// ENV VARS: SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY, SUPABASE_JWT_SECRET (all already set)
// Optional: LINK_SECRET (defaults to the value already used inside the page's links)

const { createClient } = require('@supabase/supabase-js');
const { safeEqual, limited, clientIp, cors, learnerTicket } = require('./_ticket');

const clean = (s, max) => String(s == null ? '' : s).replace(/[\u0000-\u001f<>]/g, '').trim().slice(0, max);
const LINK_SECRET = process.env.LINK_SECRET || 'SE_SECRET_2024_SMARTEDGE';

function decodeLink(t) {
  try {
    const raw = Buffer.from(String(t).replace(/-/g, '+').replace(/_/g, '/'), 'base64').toString('utf8');
    const i = raw.lastIndexOf('|');
    if (i < 0) return null;
    const secret = raw.slice(i + 1), rest = raw.slice(0, i);
    const j = rest.lastIndexOf('|');
    if (j < 0) return null;
    return { adm: rest.slice(0, j), pin: rest.slice(j + 1), secret };
  } catch (e) { return null; }
}

async function doEnroll(b, req, res, db, jwtSecret) {
  const name = clean(b.name, 80), grade = clean(b.grade, 24), pin = clean(b.pin, 12);
  const phone = clean(b.phone, 20), email = clean(b.email, 120);
  if (!name || name.length < 2) return res.status(400).json({ success: false, error: 'Please enter your name' });
  if (!grade) return res.status(400).json({ success: false, error: 'Please select your grade' });
  if (pin.length < 4) return res.status(400).json({ success: false, error: 'PIN should be at least 4 digits' });
  if (!/^[0-9+\s()-]{7,20}$/.test(phone)) return res.status(400).json({ success: false, error: 'Enter a valid parent/guardian phone number' });
  if (email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return res.status(400).json({ success: false, error: 'Enter a valid email or leave it empty' });
  // A school lab may share one internet connection, so the limit is generous.
  if (limited('enroll:' + clientIp(req), 60, 3600000)) {
    return res.status(429).json({ success: false, error: 'Too many sign-ups from this connection. Please try again later.' });
  }
  const year = new Date().getFullYear();
  let adm = null;
  for (let i = 0; i < 30 && !adm; i++) {
    const n = 'JSS/' + year + '/' + String(Math.floor(Math.random() * 9000 + 1000));
    const { data, error } = await db.from('se_learners').select('id').eq('data->>adm', n).limit(1);
    if (error) throw error;
    if (!data || data.length === 0) adm = n;
  }
  if (!adm) return res.status(503).json({ success: false, error: 'Could not create an admission number. Please try again.' });
  const learner = { id: 'l' + Date.now() + Math.floor(Math.random() * 1000), name, adm, pin, grade, phone: '', parent_phone: phone, parent_email: email };
  const { error: insErr } = await db.from('se_learners').insert({ id: learner.id, data: learner, updated_at: new Date().toISOString() });
  if (insErr) throw insErr;
  const t = learnerTicket(learner, jwtSecret);
  return res.status(200).json({ success: true, adm, token: t.token, expiresIn: t.expiresIn, profile: t.profile });
}

async function doLink(b, req, res, db, jwtSecret) {
  const token = b.token;
  if (typeof token !== 'string' || token.length < 8 || token.length > 300) {
    return res.status(400).json({ success: false, error: 'Missing link' });
  }
  if (limited('link:' + clientIp(req), 60, 60000)) {
    return res.status(429).json({ success: false, error: 'Too many attempts. Please wait a minute and try again.' });
  }
  const d = decodeLink(token);
  if (!d || !safeEqual(d.secret, LINK_SECRET) || !d.adm) return res.status(401).json({ success: false, error: 'This link is invalid' });
  if (limited('linkadm:' + d.adm.toLowerCase(), 8, 60000)) {
    return res.status(429).json({ success: false, error: 'Too many attempts. Please wait a minute and try again.' });
  }
  const { data, error } = await db.from('se_learners').select('id,data').eq('data->>adm', d.adm).limit(5);
  if (error) throw error;
  const row = (data || []).map((r) => r.data).find((x) => x && safeEqual(x.pin, d.pin));
  if (!row) return res.status(401).json({ success: false, error: 'This link is invalid' });
  const t = learnerTicket(row, jwtSecret);
  return res.status(200).json({ success: true, token: t.token, expiresIn: t.expiresIn, role: 'learner', profile: t.profile });
}

module.exports = async (req, res) => {
  cors(res);
  if (req.method === 'OPTIONS') return res.status(200).end();
  if (req.method !== 'POST') return res.status(405).json({ success: false, error: 'Use POST' });
  try {
    const jwtSecret = process.env.SUPABASE_JWT_SECRET;
    if (!jwtSecret || !process.env.SUPABASE_URL || !process.env.SUPABASE_SERVICE_ROLE_KEY) {
      console.error('session: missing environment variables');
      return res.status(500).json({ success: false, error: 'Server misconfigured' });
    }
    const b = req.body || {};
    if (b.action !== 'enroll' && b.action !== 'link') return res.status(400).json({ success: false, error: 'Unknown action' });
    const db = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_SERVICE_ROLE_KEY, { auth: { persistSession: false } });
    return b.action === 'enroll' ? await doEnroll(b, req, res, db, jwtSecret) : await doLink(b, req, res, db, jwtSecret);
  } catch (err) {
    console.error('session error', err);
    return res.status(500).json({ success: false, error: 'Unexpected server error' });
  }
};
