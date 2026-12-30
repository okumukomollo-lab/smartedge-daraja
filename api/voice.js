// api/voice.js  -  gives a signed-in learner/teacher a LiveKit voice-room pass.
//
// ENV VARS (Vercel -> smartedge-daraja -> Settings -> Environment Variables). NEVER paste them in chat:
//   LIVEKIT_URL         e.g. wss://smartedge-xxxx.livekit.cloud   (not secret, but keep it here)
//   LIVEKIT_API_KEY     starts with "API"
//   LIVEKIT_API_SECRET  long secret
//   SUPABASE_JWT_SECRET (already set; used to check the login ticket)
//
// POST /api/voice  Authorization: Bearer <login ticket>
//   {action:'join',  grade}                     -> {token, url, room, identity, canSpeak}
//   {action:'speak', grade, identity, allow}    -> teacher only: let a learner speak / mute again
//   {action:'end',   grade}                     -> teacher only: close the room, everyone leaves
const crypto = require('crypto');
const { sign, verify } = require('./_jwt');
const { limited, clientIp } = require('./_ticket');

function cors(res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');
}
function roomName(grade) {
  const slug = String(grade || '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
  return slug ? 'se-' + slug : '';
}
function lkToken(key, secret, identity, name, grant, ttlSec) {
  const now = Math.floor(Date.now() / 1000);
  return sign({ iss: key, sub: identity, name, nbf: now - 5, iat: now, exp: now + (ttlSec || 3600), video: grant }, secret);
}
async function lkAdmin(url, key, secret, method, body) {
  const http = url.replace(/^wss:/, 'https:').replace(/^ws:/, 'http:').replace(/\/$/, '');
  const room = body.room;
  const jwt = lkToken(key, secret, 'server', 'server', { roomAdmin: true, room }, 60);
  const r = await fetch(http + '/twirp/livekit.RoomService/' + method, {
    method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + jwt }, body: JSON.stringify(body)
  });
  return { ok: r.ok, status: r.status };
}

module.exports = async (req, res) => {
  cors(res);
  if (req.method === 'OPTIONS') return res.status(204).end();
  if (req.method !== 'POST') return res.status(405).json({ success: false, error: 'Use POST' });

  const jwtSecret = process.env.SUPABASE_JWT_SECRET;
  const url = process.env.LIVEKIT_URL, key = process.env.LIVEKIT_API_KEY, secret = process.env.LIVEKIT_API_SECRET;
  if (!jwtSecret) return res.status(500).json({ success: false, error: 'Server not set up (login secret)' });
  if (!url || !key || !secret) return res.status(503).json({ success: false, error: 'Voice is not set up yet' });

  const auth = String(req.headers.authorization || '');
  const claims = verify(auth.replace(/^Bearer\s+/i, ''), jwtSecret);
  const meta = claims && claims.app_metadata;
  if (!claims || !meta || (meta.app_role !== 'learner' && meta.app_role !== 'teacher')) {
    return res.status(401).json({ success: false, error: 'Please sign in again' });
  }
  if (limited('voice:' + claims.sub + ':' + clientIp(req), 60, 10 * 60 * 1000)) {
    return res.status(429).json({ success: false, error: 'Too many tries. Wait a few minutes.' });
  }

  let body = req.body;
  if (typeof body === 'string') { try { body = JSON.parse(body); } catch (e) { body = {}; } }
  body = body || {};
  const isTeacher = meta.app_role === 'teacher';
  const grade = String(body.grade || '').slice(0, 40);
  const room = roomName(grade);
  if (!room) return res.status(400).json({ success: false, error: 'Grade is required' });
  // a learner may only enter the room of their own grade
  if (!isTeacher && grade !== meta.grade) return res.status(403).json({ success: false, error: 'This is not your class' });

  try {
    if (body.action === 'join') {
      const identity = isTeacher ? 'T:' + (meta.user || claims.sub) : 'L:' + (meta.adm || claims.sub);
      const name = String(body.name || (isTeacher ? 'Teacher' : 'Learner')).slice(0, 40);
      const token = lkToken(key, secret, identity, name, {
        room, roomJoin: true, canSubscribe: true, canPublishData: true,
        canPublish: isTeacher,            // learners listen only until the teacher lets them speak
        roomAdmin: false
      }, 3 * 3600);
      return res.status(200).json({ success: true, token, url, room, identity, canSpeak: isTeacher });
    }
    if (!isTeacher) return res.status(403).json({ success: false, error: 'Teachers only' });
    if (body.action === 'speak') {
      const identity = String(body.identity || '');
      if (!/^L:[\w\/\-]{1,40}$/.test(identity)) return res.status(400).json({ success: false, error: 'Bad learner' });
      const r = await lkAdmin(url, key, secret, 'UpdateParticipant', {
        room, identity, permission: { can_subscribe: true, can_publish: !!body.allow, can_publish_data: true }
      });
      return res.status(r.ok ? 200 : 502).json({ success: r.ok });
    }
    if (body.action === 'end') {
      const r = await lkAdmin(url, key, secret, 'DeleteRoom', { room });
      return res.status(200).json({ success: true, closed: r.ok });
    }
    return res.status(400).json({ success: false, error: 'Unknown action' });
  } catch (e) {
    console.error('voice error', e.message);
    return res.status(500).json({ success: false, error: 'Voice server error' });
  }
};
