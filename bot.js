'use strict';

/*
 * AhyMart WhatsApp Verification Bot
 * ---------------------------------
 * Customer website theke verification code niye ei WhatsApp number e
 * pathale, bot code ta khuje ber kore AhyMart API te POST kore dey:
 *
 *   POST https://ahymart.com/api/auth?action=wa-verify
 *   Header: x-verify-secret: <VERIFY_BOT_SECRET>
 *   Body:   { "code": "...", "from": "8801..." }
 *
 * Eta existing AhyMart WhatsApp (sales) bot theke sompurno alada.
 * Auth state Supabase `wa_auth` table e `verify:` prefix diye save hoy,
 * tai sales bot er auth er sathe mishe na.
 */

const fs = require('fs');
const crypto = require('crypto');
const path = require('path');
const express = require('express');
const pino = require('pino');
const {
  default: makeWASocket,
  useMultiFileAuthState,
  DisconnectReason,
  fetchLatestBaileysVersion,
} = require('@whiskeysockets/baileys');

// ---------------------------------------------------------------------------
// Config (sob env theke)
// ---------------------------------------------------------------------------
const PORT = process.env.PORT || 3000;
const VERIFY_API_URL =
  process.env.VERIFY_API_URL || 'https://ahymart.com/api/auth?action=wa-verify';
const VERIFY_BOT_SECRET = process.env.VERIFY_BOT_SECRET || '';
// Pairing er jonno bot er nijer WhatsApp number, country code shoho, digits only.
// Placeholder rekhe dile pairing code asbe na — env e asol number bosate hobe.
const VERIFY_WA_NUMBER = (process.env.VERIFY_WA_NUMBER || '8801XXXXXXXXX').replace(/\D/g, '');
const SUPABASE_URL = (process.env.SUPABASE_URL || '').replace(/\/+$/, '');
const SUPABASE_SERVICE_KEY = process.env.SUPABASE_SERVICE_KEY || '';
const USE_SUPABASE = Boolean(SUPABASE_URL && SUPABASE_SERVICE_KEY);
const CF_ACCOUNT_ID = process.env.CF_ACCOUNT_ID || '';
const CF_D1_ID = process.env.CF_D1_ID || '';
const CF_API_TOKEN = process.env.CF_API_TOKEN || '';
const USE_D1 = Boolean(CF_ACCOUNT_ID && CF_D1_ID && CF_API_TOKEN);
const USE_REMOTE = USE_D1 || USE_SUPABASE;

const AUTH_DIR = path.join(__dirname, 'auth');
const AUTH_PREFIX = 'verify:';

let status = 'starting'; // starting | waiting_pairing | open | close | logged_out
let pairCode = '';
let registered = false;
let sock = null;
let starting = false;
let lastPairRequestAt = 0;

// ---------------------------------------------------------------------------
// wa_auth sync (prefix: verify:) — Cloudflare D1 primary, Supabase fallback
// Table schema: wa_auth(name text primary key, data text, updated_at)
// Sudhu bodlano file upload hoy (hash compare), tai limit kom khay.
// ---------------------------------------------------------------------------
const authHashes = new Map();
const hashData = (d) => crypto.createHash('sha256').update(d).digest('hex');

async function d1Query(sql, params) {
  const r = await fetch(
    'https://api.cloudflare.com/client/v4/accounts/' + CF_ACCOUNT_ID +
      '/d1/database/' + CF_D1_ID + '/query',
    {
      method: 'POST',
      headers: { Authorization: 'Bearer ' + CF_API_TOKEN, 'content-type': 'application/json' },
      body: JSON.stringify({ sql, params: params || [] }),
    }
  );
  const j = await r.json().catch(() => null);
  if (!r.ok || !j || !j.success) {
    throw new Error('D1 HTTP ' + r.status + ' ' + JSON.stringify((j && j.errors) || '').slice(0, 200));
  }
  return (j.result && j.result[0] && j.result[0].results) || [];
}

function sbHeaders(extra) {
  return Object.assign(
    {
      apikey: SUPABASE_SERVICE_KEY,
      Authorization: 'Bearer ' + SUPABASE_SERVICE_KEY,
    },
    extra || {}
  );
}

async function sbSyncDown() {
  if (!USE_REMOTE) return;
  try {
    const rows = [];
    let offset = 0;
    while (true) {
      let page;
      if (USE_D1) {
        page = await d1Query(
          'SELECT name,data FROM wa_auth WHERE name LIKE ? ORDER BY name LIMIT 1000 OFFSET ?',
          [AUTH_PREFIX + '%', offset]
        );
      } else {
        const url =
          SUPABASE_URL +
          '/rest/v1/wa_auth?select=name,data&order=name&limit=1000&offset=' +
          offset +
          '&name=like.' +
          encodeURIComponent(AUTH_PREFIX + '%');
        const r = await fetch(url, { headers: sbHeaders() });
        if (!r.ok) throw new Error('Supabase download HTTP ' + r.status);
        page = await r.json();
      }
      if (!Array.isArray(page) || page.length === 0) break;
      rows.push.apply(rows, page);
      if (page.length < 1000) break;
      offset += 1000;
    }
    if (rows.length) {
      fs.mkdirSync(AUTH_DIR, { recursive: true });
      let written = 0;
      for (const row of rows) {
        const fileName = String(row.name || '').slice(AUTH_PREFIX.length);
        if (!fileName || fileName.includes('/') || fileName.includes('\\') || fileName.includes('..')) continue;
        const data = String(row.data || '');
        fs.writeFileSync(path.join(AUTH_DIR, fileName), data);
        authHashes.set(fileName, hashData(data));
        written++;
      }
      console.log('[auth]', USE_D1 ? 'D1' : 'Supabase', 'theke', written, 'ta file download holo (prefix ' + AUTH_PREFIX + ')');
    } else {
      console.log('[auth] ager auth nai, notun pairing lagbe');
    }
  } catch (e) {
    console.log('[auth] download error:', e.message);
  }
}

let syncUpInFlight = false;
let syncUpPending = false;
let syncUpTimer = null;

async function sbSyncUp() {
  if (!USE_REMOTE || !fs.existsSync(AUTH_DIR)) return;
  if (syncUpInFlight) {
    syncUpPending = true;
    return;
  }
  syncUpInFlight = true;
  try {
    const changed = [];
    for (const f of fs.readdirSync(AUTH_DIR)) {
      const full = path.join(AUTH_DIR, f);
      if (!fs.statSync(full).isFile()) continue;
      const data = fs.readFileSync(full, 'utf8');
      const h = hashData(data);
      if (authHashes.get(f) !== h) changed.push({ name: AUTH_PREFIX + f, file: f, data, h });
    }
    if (!changed.length) return;
    if (USE_D1) {
      for (let i = 0; i < changed.length; i += 25) {
        const chunk = changed.slice(i, i + 25);
        await d1Query(
          'INSERT INTO wa_auth(name,data,updated_at) VALUES ' +
            chunk.map(() => "(?,?,datetime('now'))").join(',') +
            ' ON CONFLICT(name) DO UPDATE SET data=excluded.data,updated_at=excluded.updated_at',
          chunk.flatMap((c) => [c.name, c.data])
        );
      }
    } else {
      const r = await fetch(SUPABASE_URL + '/rest/v1/wa_auth', {
        method: 'POST',
        headers: sbHeaders({
          'content-type': 'application/json',
          Prefer: 'resolution=merge-duplicates,return=minimal',
        }),
        body: JSON.stringify(changed.map((c) => ({ name: c.name, data: c.data }))),
      });
      if (!r.ok) throw new Error('Supabase upload HTTP ' + r.status + ' ' + (await r.text()).slice(0, 200));
    }
    for (const c of changed) authHashes.set(c.file, c.h);
    console.log('[auth]', USE_D1 ? 'D1' : 'Supabase', 'e', changed.length, 'ta bodlano file save holo');
  } catch (e) {
    console.log('[auth] upload error:', e.message);
  } finally {
    syncUpInFlight = false;
    if (syncUpPending) {
      syncUpPending = false;
      scheduleSyncUp(1000);
    }
  }
}

function scheduleSyncUp(delayMs) {
  if (!USE_REMOTE) return;
  if (syncUpTimer) clearTimeout(syncUpTimer);
  syncUpTimer = setTimeout(() => {
    syncUpTimer = null;
    sbSyncUp();
  }, delayMs || 2000);
}

// ---------------------------------------------------------------------------
// Verification code ber kora + API te pathano
// ---------------------------------------------------------------------------
// 15-20 character alphanumeric code, jemon: AhyMart code: X7K9P2QW8ER5TY6U
const CODE_RE = /\b[A-Za-z0-9]{15,20}\b/;

function extractCode(text) {
  const m = String(text || '').match(CODE_RE);
  return m ? m[0] : null;
}

function maskCode(code) {
  return code.slice(0, 3) + '***(' + code.length + ')';
}

async function postVerify(code, from) {
  if (!VERIFY_BOT_SECRET) {
    console.log('[verify] VERIFY_BOT_SECRET env set nai — API te pathano gelo na');
    return { ok: false, reason: 'no_secret' };
  }
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 15000);
  try {
    const r = await fetch(VERIFY_API_URL, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-verify-secret': VERIFY_BOT_SECRET,
      },
      body: JSON.stringify({ code: code, from: from }),
      signal: controller.signal,
    });
    let data = null;
    try {
      data = await r.json();
    } catch (e) {
      /* JSON na holeo status diye bujhbo */
    }
    const apiOk =
      r.ok && !(data && (data.ok === false || data.success === false || data.verified === false));
    console.log(
      '[verify] code', maskCode(code), 'from', from, '-> HTTP', r.status, apiOk ? 'OK' : 'FAIL'
    );
    return { ok: apiOk, status: r.status, data: data };
  } catch (e) {
    console.log('[verify] API call error:', e.message);
    return { ok: false, reason: e.message };
  } finally {
    clearTimeout(timer);
  }
}

function messageText(m) {
  let msg = m.message || {};
  // Ephemeral / view-once wrapper khule asol message ber kori
  if (msg.ephemeralMessage && msg.ephemeralMessage.message) msg = msg.ephemeralMessage.message;
  if (msg.viewOnceMessage && msg.viewOnceMessage.message) msg = msg.viewOnceMessage.message;
  if (msg.viewOnceMessageV2 && msg.viewOnceMessageV2.message) msg = msg.viewOnceMessageV2.message;
  return (
    msg.conversation ||
    (msg.extendedTextMessage && msg.extendedTextMessage.text) ||
    (msg.imageMessage && msg.imageMessage.caption) ||
    (msg.videoMessage && msg.videoMessage.caption) ||
    (msg.documentMessage && msg.documentMessage.caption) ||
    ''
  ).trim();
}

// Ek message duibar process na howar jonno (reconnect e replay hole)
const seenIds = new Set();
function alreadySeen(id) {
  if (!id) return false;
  if (seenIds.has(id)) return true;
  seenIds.add(id);
  if (seenIds.size > 1000) {
    // Purono gula fele diye memory halka rakhi
    const it = seenIds.values();
    for (let i = 0; i < 500; i++) seenIds.delete(it.next().value);
  }
  return false;
}

async function handleMessage(m) {
  if (!m.message || !m.key) return;
  if (m.key.fromMe) return; // nijer pathano message ignore
  const jid = m.key.remoteJid || '';
  if (!jid || jid.endsWith('@g.us') || jid === 'status@broadcast' || jid.endsWith('@newsletter')) return;
  if (alreadySeen(m.key.id)) return;

  const text = messageText(m);
  if (!text) return;

  const code = extractCode(text);
  if (!code) return; // code nai mane verification message na, chup thaki

  // LID jid hole asol number remoteJidAlt te thake
  const from = ((m.key.remoteJidAlt || m.key.participantAlt || jid).split('@')[0] || '').replace(/\D/g, '');
  console.log('[verify] code pelam', maskCode(code), 'from', from);

  const result = await postVerify(code, from);

  try {
    if (result.ok) {
      await sock.sendMessage(jid, {
        text: '✅ ধন্যবাদ! আপনার AhyMart অ্যাকাউন্ট verify হয়ে গেছে। এখন ওয়েবসাইটে ফিরে যান: https://ahymart.com',
      });
    } else if (result.status && result.status < 500) {
      await sock.sendMessage(jid, {
        text: '❌ দুঃখিত, এই code টা কাজ করলো না। Code টার মেয়াদ শেষ হয়ে যেতে পারে — ওয়েবসাইট থেকে নতুন code নিয়ে আবার পাঠান: https://ahymart.com',
      });
    }
    // Server error / secret na thakle customer ke bhul message di na, sudhu log thake
  } catch (e) {
    console.log('[verify] reply pathate parlam na:', e.message);
  }
}

// ---------------------------------------------------------------------------
// Health endpoint
// ---------------------------------------------------------------------------
const app = express();

function healthPayload() {
  const payload = {
    ok: true,
    service: 'ahymart-verify-bot',
    status: status,
    registered: registered,
    authStorage: USE_D1 ? 'cloudflare-d1:wa_auth (verify: prefix)' : USE_SUPABASE ? 'supabase:wa_auth (verify: prefix)' : 'local ./auth folder',
    secretConfigured: Boolean(VERIFY_BOT_SECRET),
    numberConfigured: isValidNumber(VERIFY_WA_NUMBER),
  };
  // Pairing code sudhu tokhon e dekhai jokhon pairing baki ache.
  // Code ta sudhu oi number er WhatsApp app ei bosano jay, tai public
  // health page e dekhaleo onno keu bot dokhol korte pare na.
  if (!registered && pairCode) payload.pairingCode = pairCode;
  return payload;
}

app.get('/', (req, res) => res.json(healthPayload()));
app.get('/health', (req, res) => res.json(healthPayload()));

app.listen(PORT, () => console.log('[http] health endpoint port', PORT, 'e cholche'));

// ---------------------------------------------------------------------------
// WhatsApp connection
// ---------------------------------------------------------------------------
function isValidNumber(num) {
  return /^\d{10,15}$/.test(num || '');
}

let authDownloaded = false;

async function start() {
  if (starting) return;
  starting = true;
  try {
    if (USE_REMOTE && !authDownloaded) {
      await sbSyncDown(); // sudhu prothom bar; reconnect e local file e notun
      authDownloaded = true;
    }

    const auth = await useMultiFileAuthState(AUTH_DIR);
    const state = auth.state;
    const saveCreds = auth.saveCreds;
    registered = Boolean(state.creds && state.creds.registered);

    let version;
    try {
      version = (await fetchLatestBaileysVersion()).version;
    } catch (e) {
      console.log('[wa] latest version ana gelo na, default use hobe:', e.message);
    }

    sock = makeWASocket({
      auth: state,
      version: version,
      logger: pino({ level: 'warn' }),
      browser: ['Ubuntu', 'Chrome', '20.0.04'],
      markOnlineOnConnect: false,
      syncFullHistory: false,
    });

    sock.ev.on('creds.update', async () => {
      try {
        await saveCreds();
      } catch (e) {
        console.log('[auth] creds save error:', e.message);
      }
      registered = Boolean(state.creds && state.creds.registered);
      scheduleSyncUp(2000);
    });

    sock.ev.on('connection.update', (u) => {
      if (u.connection === 'open') {
        status = 'open';
        pairCode = '';
        registered = true;
        console.log('[wa] CONNECTED — verification code er jonno ready');
        scheduleSyncUp(1000);
      }
      if (u.connection === 'close') {
        const code =
          u.lastDisconnect && u.lastDisconnect.error && u.lastDisconnect.error.output
            ? u.lastDisconnect.error.output.statusCode
            : null;
        console.log('[wa] connection close, statusCode:', code);
        if (code === DisconnectReason.loggedOut) {
          status = 'logged_out';
          pairCode = '';
          console.log(
            '[wa] LOGGED OUT. Abar pairing korte hole Supabase wa_auth theke verify: diye suru row gula (ba local auth folder) delete kore bot restart din.'
          );
          return; // auto-reconnect korle bar bar pairing code chaibe, tai thami
        }
        status = 'close';
        setTimeout(() => {
          starting = false;
          start().catch((e) => console.log('[wa] restart error:', e.message));
        }, 3000);
      }
    });

    sock.ev.on('messages.upsert', async (event) => {
      // Sudhu notun asha message; history sync / purono code replay kori na
      if (event.type !== 'notify') return;
      for (const m of event.messages || []) {
        try {
          await handleMessage(m);
        } catch (e) {
          console.log('[verify] message handle error:', e.message);
        }
      }
    });

    // Pairing code flow (QR na, phone number diye link)
    if (!registered) {
      status = 'waiting_pairing';
      if (!isValidNumber(VERIFY_WA_NUMBER)) {
        console.log(
          '[wa] VERIFY_WA_NUMBER env e bot er asol WhatsApp number bosan (country code shoho, jemon 8801...). Number chara pairing code asbe na.'
        );
      } else {
        setTimeout(async () => {
          // Reconnect loop e bar bar pairing code chaile WhatsApp rate limit
          // dey, tai 2 minute er modhye ekbar er beshi chai na
          if (Date.now() - lastPairRequestAt < 120000) {
            console.log('[wa] pairing code ektu agei chawa hoyeche, rate limit er bhoye ekhon abar chai na');
            return;
          }
          lastPairRequestAt = Date.now();
          try {
            pairCode = await sock.requestPairingCode(VERIFY_WA_NUMBER);
            console.log('[wa] PAIRING CODE:', pairCode);
            console.log(
              '[wa] WhatsApp > Settings > Linked Devices > Link a Device > Link with phone number instead > ei code bosan'
            );
          } catch (e) {
            console.log('[wa] pairing code error:', e.message, '(bar bar try korben na, WhatsApp rate limit dite pare)');
          }
        }, 3000);
      }
    }
  } finally {
    starting = false;
  }
}

// Majhe majhe auth remote e save kore rakhi (sudhu bodlano file) (creds.update charao key bodlay)
setInterval(() => scheduleSyncUp(0), 60000);

if (!VERIFY_BOT_SECRET) {
  console.log('[config] WARNING: VERIFY_BOT_SECRET env set nai, verification API call hobe na');
}
console.log(
  '[config] auth storage:',
  USE_D1 ? 'Cloudflare D1 wa_auth (verify: prefix)' : USE_SUPABASE ? 'Supabase wa_auth (verify: prefix)' : 'local ./auth folder (CF/Supabase env nai)'
);

start().catch((e) => {
  console.log('[wa] start error:', e.message);
  setTimeout(() => start().catch(() => {}), 5000);
});
