const express = require('express');
const cookieParser = require('cookie-parser');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const multer = require('multer');
const { ImapFlow } = require('imapflow');
const { simpleParser } = require('mailparser');
const nodemailer = require('nodemailer');

const app = express();
const PORT = process.env.PORT || 3010;
const HOST = process.env.HOST || '127.0.0.1';

// Optional production security settings via environment variables
const ALLOWED_EMAILS = (process.env.ALLOWED_EMAILS || '')
  .split(',')
  .map((s) => s.trim().toLowerCase())
  .filter(Boolean);
const ALLOWED_DOMAIN = (process.env.ALLOWED_DOMAIN || '').trim().toLowerCase();
const LOCK_ZONE_HOSTS = process.env.LOCK_ZONE_HOSTS === 'true';
const DISABLE_DEMO = process.env.DISABLE_DEMO === 'true';

app.set('trust proxy', 1);

// Strict HTTP security headers
app.use((req, res, next) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader(
    'Content-Security-Policy',
    "default-src 'self'; connect-src 'self'; frame-src 'self'; img-src 'self' data: https:; style-src 'self' 'unsafe-inline'; script-src 'self'; frame-ancestors 'none';"
  );
  next();
});

app.use(express.json({ limit: '15mb' }));
app.use(cookieParser());
app.use(express.static(path.join(__dirname, 'public')));

// CSRF protection: require custom header on all state-changing API requests
app.use('/api', (req, res, next) => {
  if (req.method !== 'GET' && req.method !== 'HEAD' && req.method !== 'OPTIONS') {
    if (req.headers['x-zone-mail'] !== '1') {
      return res.status(403).json({ error: 'Keelatud päring (CSRF kaitse).' });
    }
  }
  next();
});

// Simple in-memory login rate limiter (max 8 failed attempts per 15 min per IP)
const loginAttempts = new Map();
const RATE_WINDOW_MS = 15 * 60 * 1000;
const MAX_LOGIN_ATTEMPTS = 8;

function isRateLimited(ip) {
  const now = Date.now();
  const entry = loginAttempts.get(ip);
  if (!entry) return false;
  if (now - entry.firstAt > RATE_WINDOW_MS) {
    loginAttempts.delete(ip);
    return false;
  }
  return entry.count >= MAX_LOGIN_ATTEMPTS;
}

function recordFailedLogin(ip) {
  const now = Date.now();
  const entry = loginAttempts.get(ip);
  if (!entry || now - entry.firstAt > RATE_WINDOW_MS) {
    loginAttempts.set(ip, { count: 1, firstAt: now });
  } else {
    entry.count += 1;
  }
}

function clearFailedLogins(ip) {
  loginAttempts.delete(ip);
}

function getCookieOptions(req, maxAgeMs = SESSION_TTL_SHORT_MS) {
  const isHttps = req.secure || req.headers['x-forwarded-proto'] === 'https';
  return {
    httpOnly: true,
    sameSite: 'lax',
    secure: isHttps,
    maxAge: maxAgeMs
  };
}

const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 20 * 1024 * 1024, files: 10 }
});

// Session store (RAM + AES-256-GCM encrypted persistence for "remember me" sessions)
const sessions = new Map();
const SESSION_TTL_SHORT_MS = 1000 * 60 * 60 * 6; // 6 hours
const SESSION_TTL_LONG_MS = 1000 * 60 * 60 * 24 * 30; // 30 days
const SESSION_FILE = process.env.SESSION_FILE || path.join(__dirname, '.sessions.enc');
const SESSION_KEY_FILE = path.join(__dirname, '.session.key');

function getEncryptionKey() {
  if (process.env.SESSION_SECRET) {
    return crypto.createHash('sha256').update(process.env.SESSION_SECRET).digest();
  }
  try {
    if (fs.existsSync(SESSION_KEY_FILE)) {
      const hex = fs.readFileSync(SESSION_KEY_FILE, 'utf8').trim();
      if (hex.length === 64) return Buffer.from(hex, 'hex');
    }
  } catch (_) {}
  const key = crypto.randomBytes(32);
  try {
    fs.writeFileSync(SESSION_KEY_FILE, key.toString('hex'), { mode: 0o600 });
  } catch (_) {}
  return key;
}

const ENC_KEY = getEncryptionKey();

function savePersistentSessions() {
  try {
    const payload = {};
    const now = Date.now();
    for (const [token, s] of sessions.entries()) {
      if (s.rememberMe && !s.demo && s.expiresAt > now) {
        payload[token] = {
          config: s.config,
          expiresAt: s.expiresAt,
          lastActive: s.lastActive
        };
      }
    }
    const iv = crypto.randomBytes(12);
    const cipher = crypto.createCipheriv('aes-256-gcm', ENC_KEY, iv);
    const encrypted = Buffer.concat([cipher.update(JSON.stringify(payload), 'utf8'), cipher.final()]);
    const tag = cipher.getAuthTag();
    const out = Buffer.concat([iv, tag, encrypted]).toString('base64');
    fs.writeFileSync(SESSION_FILE, out, { mode: 0o600 });
  } catch (_) {}
}

function loadPersistentSessions() {
  try {
    if (!fs.existsSync(SESSION_FILE)) return;
    const raw = Buffer.from(fs.readFileSync(SESSION_FILE, 'utf8').trim(), 'base64');
    if (raw.length < 28) return;
    const iv = raw.subarray(0, 12);
    const tag = raw.subarray(12, 28);
    const ciphertext = raw.subarray(28);
    const decipher = crypto.createDecipheriv('aes-256-gcm', ENC_KEY, iv);
    decipher.setAuthTag(tag);
    const json = Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString('utf8');
    const parsed = JSON.parse(json);
    const now = Date.now();
    for (const [token, item] of Object.entries(parsed)) {
      if (item && item.expiresAt > now && item.config) {
        sessions.set(token, {
          demo: false,
          rememberMe: true,
          config: item.config,
          imapClient: null,
          queue: Promise.resolve(),
          expiresAt: item.expiresAt,
          lastActive: item.lastActive || now
        });
      }
    }
  } catch (_) {
    // Ignore corrupted or old-key session file
  }
}

loadPersistentSessions();

// Cleanup expired sessions periodically
setInterval(() => {
  const now = Date.now();
  let changed = false;
  for (const [token, session] of sessions.entries()) {
    if (now > (session.expiresAt || session.lastActive + SESSION_TTL_SHORT_MS)) {
      closeSessionClient(session);
      sessions.delete(token);
      if (session.rememberMe) changed = true;
    }
  }
  if (changed) savePersistentSessions();
}, 1000 * 60 * 10);

async function closeSessionClient(session) {
  if (session && session.imapClient) {
    try {
      await session.imapClient.logout();
    } catch (_) {
      try {
        session.imapClient.close();
      } catch (_) {}
    }
    session.imapClient = null;
  }
}

function createImapClient(config) {
  return new ImapFlow({
    host: config.imapHost,
    port: Number(config.imapPort) || 993,
    secure: config.imapSecure !== false,
    auth: {
      user: config.email,
      pass: config.password
    },
    logger: false,
    connectionTimeout: 15000,
    greetingTimeout: 15000,
    socketTimeout: 1000 * 60 * 15
  });
}

// Serialize IMAP calls per session to keep a single fast connection without lock collisions
function runImapTask(session, taskFn) {
  session.lastActive = Date.now();
  const next = (session.queue || Promise.resolve()).then(async () => {
    if (!session.imapClient || !session.imapClient.usable) {
      await closeSessionClient(session);
      const client = createImapClient(session.config);
      client.on('error', () => {
        // Prevent unhandled error event crashes; next task will reconnect cleanly
      });
      await client.connect();
      session.imapClient = client;
    }
    try {
      return await taskFn(session.imapClient);
    } catch (err) {
      // If connection dropped mid-request, reset client so next call reconnects
      if (err && (err.code === 'ECONNRESET' || err.code === 'ETIMEDOUT' || err.message?.includes('Connection not available'))) {
        await closeSessionClient(session);
      }
      throw err;
    }
  });
  session.queue = next.catch(() => {});
  return next;
}

function hasAttachmentsInStructure(node) {
  if (!node) return false;
  if (node.disposition && node.disposition.toLowerCase() === 'attachment') {
    return true;
  }
  if (node.dispositionParameters && node.dispositionParameters.filename) {
    return true;
  }
  if (node.parameters && node.parameters.name && node.type && !node.type.startsWith('text/')) {
    return true;
  }
  if (Array.isArray(node.childNodes)) {
    return node.childNodes.some(hasAttachmentsInStructure);
  }
  return false;
}

function formatAddressList(list) {
  if (!Array.isArray(list)) return [];
  return list.map((a) => ({
    name: a.name || '',
    address: a.address || ''
  }));
}

function getDemoMessages() {
  const now = Date.now();
  const h = 3600 * 1000;
  const d = 24 * h;
  return [
    {
      uid: 1001,
      folder: 'INBOX',
      subject: 'Kindlustusarve 135451429 [EMK_2026_319949386]',
      from: [{ name: 'LHV Kindlustus', address: 'arved@lhv.ee' }],
      to: [{ name: 'Sina', address: 'demo@zone.ee' }],
      date: new Date(now - 1 * h).toISOString(),
      seen: false,
      flagged: true,
      hasAttachments: true,
      snippet: 'Hea klient! Saadame Teile kindlustuse arve nr 135451429, mis on lisatud kirjale. Maksmisele kuuluv summa on 42.50 EUR.',
      html: `<div style="font-family:Inter,Arial,sans-serif;line-height:1.6;color:#1e293b;padding:8px;">
        <h2 style="margin-top:0;color:#0f172a;">LHV Kindlustus — Arve nr 135451429</h2>
        <p>Hea klient,</p>
        <p>Saadame Teile käesoleva perioodi kindlustusarve. Maksetähtaeg on <strong>14 päeva</strong>.</p>
        <table style="border-collapse:collapse;width:100%;max-width:460px;margin:16px 0;background:#f8fafc;border-radius:8px;overflow:hidden;">
          <tr><td style="padding:10px 14px;border-bottom:1px solid #e2e8f0;">Arve number</td><td style="padding:10px 14px;border-bottom:1px solid #e2e8f0;font-weight:600;">135451429</td></tr>
          <tr><td style="padding:10px 14px;border-bottom:1px solid #e2e8f0;">Viitenumber</td><td style="padding:10px 14px;border-bottom:1px solid #e2e8f0;font-weight:600;">319949386</td></tr>
          <tr><td style="padding:10px 14px;">Maksmisele kuuluv summa</td><td style="padding:10px 14px;font-weight:700;color:#2563eb;">42.50 €</td></tr>
        </table>
        <p>Lugupidamisega,<br>LHV Kindlustus</p>
      </div>`,
      text: 'Hea klient! Saadame Teile kindlustuse arve nr 135451429. Summa: 42.50 EUR.',
      attachments: [
        { index: 0, filename: 'LHV_Arve_135451429.pdf', contentType: 'application/pdf', size: 128450 }
      ]
    },
    {
      uid: 1002,
      folder: 'INBOX',
      subject: 'Re: [Metsavend/nbt-aacp] Compatibility: X5 xDrive35i (F15) wired Android Auto',
      from: [{ name: 'Troodon7 (GitHub)', address: 'notifications@github.com' }],
      to: [{ name: 'Sina', address: 'demo@zone.ee' }],
      date: new Date(now - 3 * h).toISOString(),
      seen: false,
      flagged: false,
      hasAttachments: false,
      snippet: 'Thanks for the kind reply, and for picking up the suggestions so quickly! I have updated to the latest build and everything works smoothly.',
      html: `<div style="font-family:Inter,Arial,sans-serif;line-height:1.6;color:#1e293b;padding:8px;">
        <p><strong>@Troodon7</strong> commented on issue <code>#182</code>:</p>
        <blockquote style="border-left:3px solid #4f8cff;margin:12px 0;padding:8px 14px;background:#f1f5f9;border-radius:0 8px 8px 0;">
          Thanks for the kind reply, and for picking up the suggestions so quickly! I've since updated to the latest release and wired Android Auto initializes cleanly now.
        </blockquote>
        <p style="font-size:13px;color:#64748b;">Reply to this email directly or view it on GitHub.</p>
      </div>`,
      text: 'Thanks for the kind reply! I have updated to the latest build.',
      attachments: []
    },
    {
      uid: 1003,
      folder: 'INBOX',
      subject: 'Zone.ee: Sinu domeeni ja e-posti teenuse kuuaruanne',
      from: [{ name: 'Zone Media OÜ', address: 'info@zone.ee' }],
      to: [{ name: 'Sina', address: 'demo@zone.ee' }],
      date: new Date(now - 7 * h).toISOString(),
      seen: true,
      flagged: false,
      hasAttachments: false,
      snippet: 'Sinu e-posti teenus töötab tõrgeteta. IMAP/SMTP ühendus on aktiivne ja SSL sertifikaat on uuendatud.',
      html: `<div style="font-family:Inter,Arial,sans-serif;line-height:1.6;color:#1e293b;padding:8px;">
        <h3 style="color:#0052cc;margin-top:0;">Zone.ee teenuse teavitus</h3>
        <p>Tere!</p>
        <p>Sinu e-posti ja veebimajutuse teenused töötavad tõrgeteta. SSL-sertifikaat on automaatselt uuendatud.</p>
        <ul>
          <li>IMAP server: <code>imap.zone.ee:993</code> (SSL/TLS)</li>
          <li>SMTP server: <code>smtp.zone.ee:465</code> (SSL/TLS)</li>
        </ul>
      </div>`,
      text: 'Sinu Zone.ee teenused töötavad tõrgeteta.',
      attachments: []
    },
    {
      uid: 1004,
      folder: 'INBOX',
      subject: 'Parim nädalavahetuse pakkumine! Kuni -40% soodustust',
      from: [{ name: 'MinuValik.ee', address: 'newsletter@minuvalik.ee' }],
      to: [{ name: 'Sina', address: 'demo@zone.ee' }],
      date: new Date(now - 1 * d).toISOString(),
      seen: true,
      flagged: false,
      hasAttachments: false,
      snippet: 'Tere! Vaata tänaseid päevapakkumisi ja erisoodustusi Tallinnas ja Tartus. Pakkumine kehtib pühapäevani.',
      html: `<div style="font-family:Inter,Arial,sans-serif;line-height:1.6;color:#1e293b;padding:8px;">
        <h2 style="color:#7c3aed;margin-top:0;">Nädalavahetuse eripakkumised</h2>
        <p>Vaata värskeid pakkumisi — piletid, restoranid ja elamused kuni <strong>-40%</strong> soodsamalt.</p>
        <p style="font-size:12px;color:#94a3b8;">Uudiskirjast saad igal ajal loobuda (Unsubscribe).</p>
      </div>`,
      text: 'Vaata tänaseid päevapakkumisi kuni -40%.',
      attachments: []
    },
    {
      uid: 1005,
      folder: 'INBOX',
      subject: 'Re: [valinet/nbt-aacp] Making it lighter, faster and more stable (Issue #408)',
      from: [{ name: 'boris31 (GitHub)', address: 'notifications@github.com' }],
      to: [{ name: 'Sina', address: 'demo@zone.ee' }],
      date: new Date(now - 2 * d).toISOString(),
      seen: true,
      flagged: true,
      hasAttachments: false,
      snippet: 'Left a comment on #408: CPU usage dropped by 35% after switching to the new event loop.',
      html: `<div style="font-family:Inter,Arial,sans-serif;line-height:1.6;color:#1e293b;padding:8px;">
        <p><strong>@boris31</strong> commented on <strong>valinet/nbt-aacp#408</strong>:</p>
        <p>CPU usage dropped by 35% after switching to the new event loop and disabling redundant frame copies.</p>
      </div>`,
      text: 'CPU usage dropped by 35% after switching to the new event loop.',
      attachments: []
    },
    {
      uid: 1006,
      folder: 'INBOX',
      subject: 'E-arve nr 2026-8841 — Elektrilevi / Enefit',
      from: [{ name: 'Enefit Arveldus', address: 'arved@enefit.ee' }],
      to: [{ name: 'Sina', address: 'demo@zone.ee' }],
      date: new Date(now - 3 * d).toISOString(),
      seen: false,
      flagged: false,
      hasAttachments: true,
      snippet: 'Sinu detsembrikuu elektriarve on valmis. Summa: 68.90 EUR. Maksetähtaeg 15.01.2027.',
      html: `<div style="font-family:Inter,Arial,sans-serif;line-height:1.6;color:#1e293b;padding:8px;">
        <h3 style="margin-top:0;">Elektriarve nr 2026-8841</h3>
        <p>Tere! Sinu uus elektriarve summas <strong>68.90 €</strong> on lisatud manusena PDF-formaadis.</p>
      </div>`,
      text: 'Sinu uus elektriarve summas 68.90 EUR on lisatud manusena.',
      attachments: [
        { index: 0, filename: 'Enefit_Arve_2026_8841.pdf', contentType: 'application/pdf', size: 94200 }
      ]
    },
    {
      uid: 1007,
      folder: 'Sent',
      subject: 'Re: Uue meilirakenduse testimine',
      from: [{ name: 'Sina', address: 'demo@zone.ee' }],
      to: [{ name: 'Kolleeg', address: 'kolleeg@example.ee' }],
      date: new Date(now - 4 * d).toISOString(),
      seen: true,
      flagged: false,
      hasAttachments: false,
      snippet: 'Tere! Testin uut Zone Mail veebirakendust — näeb tõesti puhas ja kiire välja.',
      html: `<p style="font-family:Inter,Arial,sans-serif;color:#1e293b;">Tere! Testin uut Zone Mail veebirakendust — näeb tõesti puhas ja kiire välja.</p>`,
      text: 'Tere! Testin uut Zone Mail veebirakendust.',
      attachments: []
    },
    {
      uid: 1008,
      folder: 'Maksed',
      subject: 'Maksekinnitus: Tellimus #90412',
      from: [{ name: 'Maksekeskus', address: 'no-reply@maksekeskus.ee' }],
      to: [{ name: 'Sina', address: 'demo@zone.ee' }],
      date: new Date(now - 5 * d).toISOString(),
      seen: true,
      flagged: false,
      hasAttachments: false,
      snippet: 'Sinu makse summas 24.99 EUR on edukalt kinnitatud.',
      html: `<p style="font-family:Inter,Arial,sans-serif;color:#1e293b;">Sinu makse summas <strong>24.99 €</strong> on edukalt kinnitatud.</p>`,
      text: 'Sinu makse summas 24.99 EUR on edukalt kinnitatud.',
      attachments: []
    }
  ];
}

function getSession(req) {
  const token = req.cookies?.zm_session;
  if (!token) return null;
  const session = sessions.get(token);
  if (!session) return null;
  if (session.expiresAt && Date.now() > session.expiresAt) {
    closeSessionClient(session);
    sessions.delete(token);
    if (session.rememberMe) savePersistentSessions();
    return null;
  }
  session.lastActive = Date.now();
  return session;
}

function requireAuth(req, res, next) {
  const session = getSession(req);
  if (!session) {
    return res.status(401).json({ error: 'Palun logi sisse.' });
  }
  req.session = session;
  next();
}

// --- AUTH ROUTES ---

app.get('/api/me', (req, res) => {
  const session = getSession(req);
  if (!session) {
    return res.json({ authenticated: false });
  }
  return res.json({
    authenticated: true,
    email: session.config.email,
    demo: Boolean(session.demo),
    imapHost: session.config.imapHost,
    smtpHost: session.config.smtpHost
  });
});

app.post('/api/demo', (req, res) => {
  if (DISABLE_DEMO) {
    return res.status(403).json({ error: 'Demo-režiim on selles serveris välja lülitatud.' });
  }
  const token = crypto.randomBytes(32).toString('hex');
  sessions.set(token, {
    demo: true,
    demoMessages: getDemoMessages(),
    config: {
      email: 'demo@zone.ee',
      imapHost: 'imap.zone.eu',
      smtpHost: 'smtp.zone.eu'
    },
    lastActive: Date.now()
  });
  res.cookie('zm_session', token, getCookieOptions(req));
  res.json({ ok: true, email: 'demo@zone.ee', demo: true });
});

app.post('/api/login', async (req, res) => {
  const clientIp = req.ip || req.socket?.remoteAddress || 'unknown';
  if (isRateLimited(clientIp)) {
    return res.status(429).json({ error: 'Liiga palju ebaõnnestunud sisselogimiskatseid. Proovi 15 minuti pärast uuesti.' });
  }

  const {
    email,
    password,
    rememberMe = false,
    imapHost = 'imap.zone.eu',
    imapPort = 993,
    smtpHost = 'smtp.zone.eu',
    smtpPort = 465
  } = req.body || {};

  if (!email || !password) {
    return res.status(400).json({ error: 'Sisesta e-posti aadress ja parool.' });
  }

  const cleanEmail = String(email).trim();
  const lowerEmail = cleanEmail.toLowerCase();

  if (ALLOWED_EMAILS.length > 0 && !ALLOWED_EMAILS.includes(lowerEmail)) {
    recordFailedLogin(clientIp);
    return res.status(403).json({ error: 'Sellel e-posti aadressil puudub ligipääs.' });
  }

  if (ALLOWED_DOMAIN && !lowerEmail.endsWith('@' + ALLOWED_DOMAIN)) {
    recordFailedLogin(clientIp);
    return res.status(403).json({ error: `Lubatud on ainult @${ALLOWED_DOMAIN} aadressid.` });
  }

  const config = {
    email: cleanEmail,
    password: String(password),
    imapHost: LOCK_ZONE_HOSTS ? 'imap.zone.eu' : (String(imapHost).trim() || 'imap.zone.eu'),
    imapPort: LOCK_ZONE_HOSTS ? 993 : (Number(imapPort) || 993),
    imapSecure: LOCK_ZONE_HOSTS ? true : (Number(imapPort) !== 143),
    smtpHost: LOCK_ZONE_HOSTS ? 'smtp.zone.eu' : (String(smtpHost).trim() || 'smtp.zone.eu'),
    smtpPort: LOCK_ZONE_HOSTS ? 465 : (Number(smtpPort) || 465)
  };

  const client = createImapClient(config);
  client.on('error', () => {});

  try {
    await client.connect();
    clearFailedLogins(clientIp);
    const token = crypto.randomBytes(32).toString('hex');
    const ttlMs = rememberMe ? SESSION_TTL_LONG_MS : SESSION_TTL_SHORT_MS;
    sessions.set(token, {
      demo: false,
      rememberMe: Boolean(rememberMe),
      config,
      imapClient: client,
      queue: Promise.resolve(),
      expiresAt: Date.now() + ttlMs,
      lastActive: Date.now()
    });
    if (rememberMe) savePersistentSessions();

    res.cookie('zm_session', token, getCookieOptions(req, ttlMs));

    return res.json({ ok: true, email: config.email, demo: false });
  } catch (err) {
    recordFailedLogin(clientIp);
    try { client.close(); } catch (_) {}
    let msg = 'Sisselogimine ebaõnnestus. Kontrolli e-posti aadressi ja parooli.';
    if (err.authenticationFailed) {
      msg = 'Vale e-posti aadress või parool (Zone IMAP autentimine ebaõnnestus).';
    } else if (err.code === 'ENOTFOUND' || err.code === 'ECONNREFUSED' || err.code === 'ETIMEDOUT') {
      msg = `Ei saanud ühendust serveriga ${config.imapHost}:${config.imapPort}. Kontrolli võrguühendust.`;
    }
    return res.status(401).json({ error: msg, detail: err.message });
  }
});

app.post('/api/logout', async (req, res) => {
  const token = req.cookies?.zm_session;
  if (token && sessions.has(token)) {
    const session = sessions.get(token);
    const wasPersistent = Boolean(session.rememberMe);
    await closeSessionClient(session);
    sessions.delete(token);
    if (wasPersistent) savePersistentSessions();
  }
  res.clearCookie('zm_session');
  res.json({ ok: true });
});

// --- FOLDERS ---

app.get('/api/folders', requireAuth, async (req, res) => {
  if (req.session.demo) {
    const msgs = req.session.demoMessages;
    const folderDefs = [
      { path: 'INBOX', name: 'Sisendkast', specialUse: '\\Inbox' },
      { path: 'Sent', name: 'Saadetud', specialUse: '\\Sent' },
      { path: 'Drafts', name: 'Mustandid', specialUse: '\\Drafts' },
      { path: 'Junk', name: 'Rämpspost', specialUse: '\\Junk' },
      { path: 'Trash', name: 'Prügikast', specialUse: '\\Trash' },
      { path: 'Maksed', name: 'Maksed', specialUse: null }
    ];
    const folders = folderDefs.map((f) => {
      const inFolder = msgs.filter((m) => m.folder === f.path);
      return {
        ...f,
        total: inFolder.length,
        unseen: inFolder.filter((m) => !m.seen).length
      };
    });
    return res.json({ folders });
  }

  try {
    const forceRefresh = req.query.refresh === '1';
    if (!forceRefresh && req.session.foldersCache && Date.now() - req.session.foldersCacheAt < 20000) {
      return res.json({ folders: req.session.foldersCache });
    }
    const folders = await runImapTask(req.session, async (client) => {
      const list = await client.list({ statusQuery: { messages: true, unseen: true } });
      return list
        .filter((box) => !box.flags?.has('\\Noselect'))
        .map((box) => ({
          path: box.path,
          name: box.name,
          specialUse: box.specialUse || null,
          total: box.status?.messages ?? 0,
          unseen: box.status?.unseen ?? 0
        }));
    });
    req.session.foldersCache = folders;
    req.session.foldersCacheAt = Date.now();
    res.json({ folders });
  } catch (err) {
    res.status(500).json({ error: 'Kaustade laadimine ebaõnnestus.', detail: err.message });
  }
});

// --- MESSAGES LIST (FAST PAGINATION + SEARCH + FILTERS) ---

app.get('/api/messages', requireAuth, async (req, res) => {
  const folder = String(req.query.folder || 'INBOX');
  const page = Math.max(1, parseInt(req.query.page, 10) || 1);
  const limit = Math.min(200, Math.max(10, parseInt(req.query.limit, 10) || 50));
  const q = String(req.query.q || '').trim();
  const inBody = req.query.inBody === 'true';
  const keywordsRaw = String(req.query.keywords || '').trim();
  const keywords = keywordsRaw
    ? keywordsRaw.split(',').map((s) => s.trim()).filter(Boolean).slice(0, 20)
    : [];
  const filter = String(req.query.filter || 'all'); // all | unread | starred | attachments

  if (req.session.demo) {
    let list = req.session.demoMessages.filter((m) => m.folder === folder);
    if (filter === 'unread') list = list.filter((m) => !m.seen);
    if (filter === 'starred') list = list.filter((m) => m.flagged);
    if (filter === 'attachments') list = list.filter((m) => m.hasAttachments);
    if (keywords.length > 0) {
      list = list.filter((m) => {
        const hay = `${m.subject} ${m.from.map((f) => `${f.name} ${f.address}`).join(' ')}`.toLowerCase();
        return keywords.some((kw) => hay.includes(kw.toLowerCase()));
      });
    }
    if (q) {
      const words = q.toLowerCase().split(/\s+/).filter(Boolean);
      list = list.filter((m) => {
        const hay = [
          m.subject,
          ...m.from.map((f) => `${f.name} ${f.address}`),
          ...(inBody ? [m.text || '', m.snippet || ''] : [])
        ].join(' ').toLowerCase();
        return words.every((w) => hay.includes(w));
      });
    }
    list.sort((a, b) => new Date(b.date) - new Date(a.date));
    const total = list.length;
    const start = (page - 1) * limit;
    const messages = list.slice(start, start + limit).map((m) => ({
      uid: m.uid,
      subject: m.subject,
      from: m.from,
      to: m.to,
      date: m.date,
      seen: m.seen,
      flagged: m.flagged,
      hasAttachments: m.hasAttachments,
      snippet: m.snippet
    }));
    return res.json({ folder, page, limit, total, messages });
  }

  try {
    const result = await runImapTask(req.session, async (client) => {
      const lock = await client.getMailboxLock(folder);
      try {
        const exists = client.mailbox?.exists || 0;
        if (exists === 0) {
          return { folder, page, limit, total: 0, messages: [] };
        }

        const useSearch = Boolean(q || keywords.length > 0 || filter === 'unread' || filter === 'starred');
        let fetchTarget;
        let fetchOptions = {};
        let total = exists;

        if (useSearch) {
          let uids = [];

          // Reuse cached search UIDs for fast page 2/3 navigation within 45s
          const searchKey = JSON.stringify({ folder, filter, q, inBody, keywords, exists });
          if (
            page > 1 &&
            req.session.searchCache &&
            req.session.searchCache.key === searchKey &&
            Date.now() - req.session.searchCache.at < 45000
          ) {
            const cachedUids = req.session.searchCache.uids;
            total = cachedUids.length;
            const startIdx = (page - 1) * limit;
            const pageUids = cachedUids.slice(startIdx, startIdx + limit);
            if (pageUids.length === 0) {
              return { folder, page, limit, total, messages: [] };
            }
            fetchTarget = pageUids;
            fetchOptions = { uid: true };
          }

          // Fast path for Unread filter without text/keyword query on large mailboxes
          if (!fetchTarget && filter === 'unread' && !q && keywords.length === 0 && exists > 2000) {
            const windowSize = Math.max(1500, page * limit * 8);
            const winStart = Math.max(1, exists - windowSize + 1);
            const recentRes = await client.search({ seq: `${winStart}:${exists}`, seen: false }, { uid: true });
            const recentUids = Array.isArray(recentRes) ? recentRes : [];

            if (recentUids.length >= page * limit || winStart === 1) {
              recentUids.sort((a, b) => b - a);
              let unseenTotal = recentUids.length;
              try {
                const st = await client.status(folder, { unseen: true });
                if (typeof st?.unseen === 'number') unseenTotal = st.unseen;
              } catch (_) {}
              total = unseenTotal;
              const startIdx = (page - 1) * limit;
              const pageUids = recentUids.slice(startIdx, startIdx + limit);
              if (pageUids.length === 0) {
                return { folder, page, limit, total, messages: [] };
              }
              fetchTarget = pageUids;
              fetchOptions = { uid: true };
            }
          }

          if (!fetchTarget) {
            const baseFlags = {};
            if (filter === 'unread') baseFlags.seen = false;
            if (filter === 'starred') baseFlags.flagged = true;

            if (q) {
              // Split query into words so e.g. "omniva pakk" matches FROM=Omniva + SUBJECT=pakk across entire history
              const words = q.split(/\s+/).filter(Boolean).slice(0, 6);
              let candidateUids = null;

              for (let i = 0; i < words.length; i++) {
                const w = words[i];
                const stepCriteria = i === 0 ? { ...baseFlags } : {};
                if (candidateUids !== null) {
                  stepCriteria.uid = candidateUids.join(',');
                }
                if (inBody) {
                  stepCriteria.text = w;
                } else {
                  stepCriteria.or = [
                    { subject: w },
                    { from: w },
                    { to: w }
                  ];
                }

                let resUids;
                try {
                  resUids = await client.search(stepCriteria, { uid: true });
                } catch (_) {
                  const fb = i === 0 ? { ...baseFlags } : {};
                  if (candidateUids !== null) fb.uid = candidateUids.join(',');
                  fb.subject = w;
                  resUids = await client.search(fb, { uid: true });
                }

                candidateUids = Array.isArray(resUids) ? resUids : [];
                if (candidateUids.length === 0) break;
              }
              uids = candidateUids || [];
            } else if (keywords.length > 0) {
              // Full-history smart category search across all 39,000+ emails using fast header index
              const criteria = {
                ...baseFlags,
                or: keywords.flatMap((kw) => [{ subject: kw }, { from: kw }])
              };
              const resUids = await client.search(criteria, { uid: true });
              uids = Array.isArray(resUids) ? resUids : [];
            } else {
              const resUids = await client.search(baseFlags, { uid: true });
              uids = Array.isArray(resUids) ? resUids : [];
            }

            uids.sort((a, b) => b - a);
            req.session.searchCache = { key: searchKey, uids, at: Date.now() };
            total = uids.length;
            const startIdx = (page - 1) * limit;
            const pageUids = uids.slice(startIdx, startIdx + limit);
            if (pageUids.length === 0) {
              return { folder, page, limit, total, messages: [] };
            }
            fetchTarget = pageUids;
            fetchOptions = { uid: true };
          }
        } else {
          // Fast sequence-number range fetch — instant even on 31,000+ emails!
          const endSeq = exists - (page - 1) * limit;
          if (endSeq < 1) {
            return { folder, page, limit, total: exists, messages: [] };
          }
          const startSeq = Math.max(1, endSeq - limit + 1);
          fetchTarget = `${startSeq}:${endSeq}`;
        }

        const messages = [];
        for await (const msg of client.fetch(
          fetchTarget,
          {
            uid: true,
            envelope: true,
            flags: true,
            internalDate: true,
            bodyStructure: true
          },
          fetchOptions
        )) {
          const hasAttachments = hasAttachmentsInStructure(msg.bodyStructure);
          if (filter === 'attachments' && !hasAttachments) {
            continue;
          }
          messages.push({
            uid: msg.uid,
            subject: msg.envelope?.subject || '(Teema puudub)',
            from: formatAddressList(msg.envelope?.from),
            to: formatAddressList(msg.envelope?.to),
            date: (msg.envelope?.date || msg.internalDate || new Date()).toISOString(),
            seen: msg.flags?.has('\\Seen') || false,
            flagged: msg.flags?.has('\\Flagged') || false,
            hasAttachments
          });
        }

        messages.sort((a, b) => new Date(b.date) - new Date(a.date));
        return { folder, page, limit, total, messages };
      } finally {
        lock.release();
      }
    });

    res.json(result);
  } catch (err) {
    res.status(500).json({ error: 'Kirjade laadimine ebaõnnestus.', detail: err.message });
  }
});

// --- SINGLE MESSAGE VIEW ---

app.get('/api/messages/:uid', requireAuth, async (req, res) => {
  const uid = parseInt(req.params.uid, 10);
  const folder = String(req.query.folder || 'INBOX');
  const markRead = req.query.markRead !== 'false';

  if (req.session.demo) {
    const msg = req.session.demoMessages.find((m) => m.uid === uid && m.folder === folder);
    if (!msg) return res.status(404).json({ error: 'Kirja ei leitud.' });
    if (markRead) msg.seen = true;
    return res.json(msg);
  }

  try {
    const parsedMsg = await runImapTask(req.session, async (client) => {
      const lock = await client.getMailboxLock(folder);
      try {
        const msg = await client.fetchOne(
          uid,
          { uid: true, source: true, flags: true, envelope: true },
          { uid: true }
        );
        if (!msg || !msg.source) {
          return null;
        }

        const parsed = await simpleParser(msg.source);

        // Replace inline cid: images with base64 data URIs
        let html = parsed.html || '';
        const downloadableAttachments = [];
        const cidMap = new Map();

        (parsed.attachments || []).forEach((att, idx) => {
          if (att.cid) {
            const cleanCid = att.cid.replace(/^<|>$/g, '');
            const b64 = att.content.toString('base64');
            cidMap.set(cleanCid, `data:${att.contentType || 'application/octet-stream'};base64,${b64}`);
          }
          if (att.contentDisposition === 'attachment' || !att.cid) {
            downloadableAttachments.push({
              index: idx,
              filename: att.filename || `manus-${idx + 1}`,
              contentType: att.contentType || 'application/octet-stream',
              size: att.size || att.content?.length || 0
            });
          }
        });

        if (html && cidMap.size > 0) {
          for (const [cid, dataUri] of cidMap.entries()) {
            const escaped = cid.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
            html = html.replace(new RegExp(`cid:${escaped}`, 'gi'), dataUri);
          }
        }

        // Defense-in-depth: strip script tags and javascript: URIs even inside sandboxed iframe
        if (html) {
          html = html
            .replace(/<script\b[^<]*(?:(?!<\/script>)<[^<]*)*<\/script>/gi, '')
            .replace(/\b(href|src)\s*=\s*(["'])\s*javascript:[^"']*\2/gi, '$1=$2#$2');
        }

        let seen = msg.flags?.has('\\Seen') || false;
        if (markRead && !seen) {
          try {
            await client.messageFlagsAdd(uid, ['\\Seen'], { uid: true });
            seen = true;
            req.session.foldersCache = null;
          } catch (_) {}
        }

        return {
          uid,
          folder,
          subject: parsed.subject || msg.envelope?.subject || '(Teema puudub)',
          from: formatAddressList(parsed.from?.value || msg.envelope?.from),
          to: formatAddressList(parsed.to?.value || msg.envelope?.to),
          cc: formatAddressList(parsed.cc?.value || []),
          date: (parsed.date || msg.envelope?.date || new Date()).toISOString(),
          messageId: parsed.messageId || '',
          seen,
          flagged: msg.flags?.has('\\Flagged') || false,
          html,
          text: parsed.text || '',
          attachments: downloadableAttachments
        };
      } finally {
        lock.release();
      }
    });

    if (!parsedMsg) {
      return res.status(404).json({ error: 'Kirja ei leitud.' });
    }
    res.json(parsedMsg);
  } catch (err) {
    res.status(500).json({ error: 'Kirja avamine ebaõnnestus.', detail: err.message });
  }
});

// --- ATTACHMENT DOWNLOAD ---

app.get('/api/messages/:uid/attachments/:index', requireAuth, async (req, res) => {
  const uid = parseInt(req.params.uid, 10);
  const index = parseInt(req.params.index, 10);
  const folder = String(req.query.folder || 'INBOX');

  if (req.session.demo) {
    const msg = req.session.demoMessages.find((m) => m.uid === uid && m.folder === folder);
    const att = msg?.attachments?.[index];
    if (!att) return res.status(404).send('Manust ei leitud.');
    res.setHeader('Content-Type', 'text/plain; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="${att.filename}.txt"`);
    return res.send(`Demo-manus: ${att.filename}\nKiri: ${msg.subject}`);
  }

  try {
    const att = await runImapTask(req.session, async (client) => {
      const lock = await client.getMailboxLock(folder);
      try {
        const msg = await client.fetchOne(uid, { source: true }, { uid: true });
        if (!msg?.source) return null;
        const parsed = await simpleParser(msg.source);
        return parsed.attachments?.[index] || null;
      } finally {
        lock.release();
      }
    });

    if (!att) return res.status(404).send('Manust ei leitud.');
    const safeName = (att.filename || 'attachment').replace(/["\r\n]/g, '_');
    res.setHeader('Content-Type', att.contentType || 'application/octet-stream');
    res.setHeader('Content-Disposition', `attachment; filename="${safeName}"`);
    res.send(att.content);
  } catch (err) {
    res.status(500).send('Manuse allalaadimine ebaõnnestus.');
  }
});

// --- FLAGS & BULK ACTIONS ---

app.post('/api/messages/:uid/flags', requireAuth, async (req, res) => {
  const uid = parseInt(req.params.uid, 10);
  const { folder = 'INBOX', seen, flagged } = req.body || {};

  if (req.session.demo) {
    const msg = req.session.demoMessages.find((m) => m.uid === uid && m.folder === folder);
    if (!msg) return res.status(404).json({ error: 'Kirja ei leitud.' });
    if (typeof seen === 'boolean') msg.seen = seen;
    if (typeof flagged === 'boolean') msg.flagged = flagged;
    return res.json({ ok: true, seen: msg.seen, flagged: msg.flagged });
  }

  try {
    await runImapTask(req.session, async (client) => {
      const lock = await client.getMailboxLock(folder);
      try {
        if (typeof seen === 'boolean') {
          if (seen) await client.messageFlagsAdd(uid, ['\\Seen'], { uid: true });
          else await client.messageFlagsRemove(uid, ['\\Seen'], { uid: true });
          req.session.foldersCache = null;
        }
        if (typeof flagged === 'boolean') {
          if (flagged) await client.messageFlagsAdd(uid, ['\\Flagged'], { uid: true });
          else await client.messageFlagsRemove(uid, ['\\Flagged'], { uid: true });
        }
      } finally {
        lock.release();
      }
    });
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ error: 'Kirja oleku muutmine ebaõnnestus.', detail: err.message });
  }
});

app.post('/api/messages/bulk', requireAuth, async (req, res) => {
  const { folder = 'INBOX', uids = [], action, targetFolder } = req.body || {};
  const cleanUids = uids.map((u) => parseInt(u, 10)).filter((u) => !Number.isNaN(u));
  if (cleanUids.length === 0) {
    return res.status(400).json({ error: 'Ühtegi kirja pole valitud.' });
  }

  if (req.session.demo) {
    if (action === 'markRead') {
      req.session.demoMessages.forEach((m) => { if (m.folder === folder && cleanUids.includes(m.uid)) m.seen = true; });
    } else if (action === 'markUnread') {
      req.session.demoMessages.forEach((m) => { if (m.folder === folder && cleanUids.includes(m.uid)) m.seen = false; });
    } else if (action === 'star') {
      req.session.demoMessages.forEach((m) => { if (m.folder === folder && cleanUids.includes(m.uid)) m.flagged = true; });
    } else if (action === 'unstar') {
      req.session.demoMessages.forEach((m) => { if (m.folder === folder && cleanUids.includes(m.uid)) m.flagged = false; });
    } else if (action === 'move' && targetFolder) {
      req.session.demoMessages.forEach((m) => { if (m.folder === folder && cleanUids.includes(m.uid)) m.folder = targetFolder; });
    } else if (action === 'delete') {
      if (folder === 'Trash') {
        req.session.demoMessages = req.session.demoMessages.filter((m) => !(m.folder === folder && cleanUids.includes(m.uid)));
      } else {
        req.session.demoMessages.forEach((m) => { if (m.folder === folder && cleanUids.includes(m.uid)) m.folder = 'Trash'; });
      }
    }
    return res.json({ ok: true });
  }

  try {
    await runImapTask(req.session, async (client) => {
      const lock = await client.getMailboxLock(folder);
      try {
        if (action === 'markRead') {
          await client.messageFlagsAdd(cleanUids, ['\\Seen'], { uid: true });
        } else if (action === 'markUnread') {
          await client.messageFlagsRemove(cleanUids, ['\\Seen'], { uid: true });
        } else if (action === 'star') {
          await client.messageFlagsAdd(cleanUids, ['\\Flagged'], { uid: true });
        } else if (action === 'unstar') {
          await client.messageFlagsRemove(cleanUids, ['\\Flagged'], { uid: true });
        } else if (action === 'move' && targetFolder) {
          await client.messageMove(cleanUids, targetFolder, { uid: true });
        } else if (action === 'delete') {
          const list = await client.list();
          const trashBox = list.find((b) => b.specialUse === '\\Trash' || /^trash$/i.test(b.name));
          if (trashBox && trashBox.path !== folder) {
            await client.messageMove(cleanUids, trashBox.path, { uid: true });
          } else {
            await client.messageDelete(cleanUids, { uid: true });
          }
        }
      } finally {
        lock.release();
      }
    });
    req.session.foldersCache = null;
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ error: 'Tegevus ebaõnnestus.', detail: err.message });
  }
});

// --- SEND EMAIL (SMTP + APPEND TO SENT) ---

app.post('/api/send', requireAuth, upload.array('attachments', 10), async (req, res) => {
  const { to, cc, bcc, subject, text, inReplyTo, references } = req.body || {};
  if (!to || !String(to).trim()) {
    return res.status(400).json({ error: 'Sisesta vähemalt üks saaja (Kellele).' });
  }

  if (req.session.demo) {
    const newUid = Math.max(2000, ...req.session.demoMessages.map((m) => m.uid)) + 1;
    req.session.demoMessages.unshift({
      uid: newUid,
      folder: 'Sent',
      subject: subject || '(Teema puudub)',
      from: [{ name: 'Sina', address: 'demo@zone.ee' }],
      to: [{ name: '', address: String(to).trim() }],
      date: new Date().toISOString(),
      seen: true,
      flagged: false,
      hasAttachments: Boolean(req.files?.length),
      snippet: String(text || '').slice(0, 140),
      html: `<div style="font-family:Inter,Arial,sans-serif;white-space:pre-wrap;">${String(text || '').replace(/</g, '&lt;')}</div>`,
      text: String(text || ''),
      attachments: (req.files || []).map((f, i) => ({
        index: i,
        filename: f.originalname,
        contentType: f.mimetype,
        size: f.size
      }))
    });
    return res.json({ ok: true, demo: true });
  }

  try {
    const cfg = req.session.config;
    const transporter = nodemailer.createTransport({
      host: cfg.smtpHost,
      port: Number(cfg.smtpPort) || 465,
      secure: Number(cfg.smtpPort) === 465,
      auth: {
        user: cfg.email,
        pass: cfg.password
      }
    });

    const attachments = (req.files || []).map((f) => ({
      filename: f.originalname,
      content: f.buffer,
      contentType: f.mimetype
    }));

    const mailOptions = {
      from: cfg.email,
      to: String(to).trim(),
      cc: cc ? String(cc).trim() : undefined,
      bcc: bcc ? String(bcc).trim() : undefined,
      subject: subject || '(Teema puudub)',
      text: text || '',
      inReplyTo: inReplyTo || undefined,
      references: references || undefined,
      attachments
    };

    await transporter.sendMail(mailOptions);

    // Best-effort copy into Sent folder via IMAP
    try {
      const MailComposer = require('nodemailer/lib/mail-composer');
      const raw = await new MailComposer(mailOptions).compile().build();
      await runImapTask(req.session, async (client) => {
        const list = await client.list();
        const sentBox = list.find((b) => b.specialUse === '\\Sent' || /^sent/i.test(b.name));
        if (sentBox) {
          await client.append(sentBox.path, raw, ['\\Seen']);
        }
      });
    } catch (_) {
      // Sending succeeded; failing to append to Sent should not fail the request
    }

    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ error: 'Kirja saatmine ebaõnnestus.', detail: err.message });
  }
});

app.listen(PORT, HOST, () => {
  console.log(`Zone Mail server töötab aadressil http://${HOST}:${PORT}`);
});
