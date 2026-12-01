import express from 'express';
import cors from 'cors';
import pino from 'pino';
import QRCode from 'qrcode';
import fs from 'fs';
import path from 'path';
import makeWASocketModule, {
  useMultiFileAuthState,
  fetchLatestBaileysVersion,
  DisconnectReason,
  Browsers,
} from '@whiskeysockets/baileys';

const makeWASocket = makeWASocketModule.default || makeWASocketModule;
const app = express();
app.use(cors());
app.use(express.json());

const PORT = process.env.PORT || 3000;
const AUTH_ROOT = '/tmp/wa_analytics_sessions';
fs.mkdirSync(AUTH_ROOT, { recursive: true });

const sessions = new Map();

function extractText(msg) {
  if (!msg?.message) return '';
  const m = msg.message;
  return (
    m.conversation ||
    m.extendedTextMessage?.text ||
    m.imageMessage?.caption ||
    m.videoMessage?.caption ||
    m.documentMessage?.caption ||
    (m.imageMessage ? '[Gambar]' : '') ||
    (m.audioMessage ? '[Pesan Suara]' : '') ||
    (m.videoMessage ? '[Video]' : '') ||
    (m.documentMessage ? '[Dokumen]' : '') ||
    ''
  ).trim();
}

function getOrInitState(sessionId) {
  if (!sessions.has(sessionId)) {
    sessions.set(sessionId, {
      sock: null,
      status: 'disconnected',
      qrDataUrl: null,
      pairingCode: null,
      user: null,
      messages: [],
      seenIds: new Set(),
    });
  }
  return sessions.get(sessionId);
}

function recordMessages(session, rawMessages) {
  for (const msg of rawMessages) {
    const jid = msg?.key?.remoteJid;
    if (!jid || jid.endsWith('@g.us') || jid === 'status@broadcast' || jid.endsWith('@newsletter')) {
      continue;
    }
    const id = msg?.key?.id;
    if (!id || session.seenIds.has(id)) continue;

    const text = extractText(msg);
    if (!text) continue;

    const tsRaw = Number(msg.messageTimestamp || Math.floor(Date.now() / 1000));
    const ts = tsRaw > 1e12 ? tsRaw : tsRaw * 1000;

    session.seenIds.add(id);
    session.messages.push({
      id,
      jid,
      phone: jid.split('@')[0],
      name: msg.pushName || jid.split('@')[0],
      fromMe: Boolean(msg.key.fromMe),
      text: text.slice(0, 280),
      ts,
    });
  }

  // Urutkan kronologis & batasi 1.500 pesan terbaru agar hemat RAM server gratis
  session.messages.sort((a, b) => a.ts - b.ts);
  if (session.messages.length > 1500) {
    session.messages = session.messages.slice(-1500);
  }
}

function buildAnalytics(session) {
  const msgs = session.messages;
  const contacts = new Map();
  const hourly = Array(24).fill(0);
  const responseTimesMin = [];
  let totalIncoming = 0;
  let totalOutgoing = 0;

  for (const m of msgs) {
    const hour = new Date(m.ts).getHours();
    if (m.fromMe) {
      totalOutgoing++;
    } else {
      totalIncoming++;
      hourly[hour]++;
    }

    if (!contacts.has(m.jid)) {
      contacts.set(m.jid, {
        jid: m.jid,
        phone: m.phone,
        name: m.fromMe ? m.phone : m.name,
        incoming: 0,
        outgoing: 0,
        lastMessage: m.text,
        lastFromMe: m.fromMe,
        lastTs: m.ts,
        pendingIncomingTs: null,
      });
    }

    const c = contacts.get(m.jid);
    if (!m.fromMe && m.name && m.name !== m.phone) c.name = m.name;

    if (!m.fromMe) {
      c.incoming++;
      if (!c.pendingIncomingTs) c.pendingIncomingTs = m.ts;
    } else {
      c.outgoing++;
      if (c.pendingIncomingTs && m.ts >= c.pendingIncomingTs) {
        const diffMin = (m.ts - c.pendingIncomingTs) / 60000;
        if (diffMin <= 1440) responseTimesMin.push(diffMin);
        c.pendingIncomingTs = null;
      }
    }

    c.lastMessage = m.text;
    c.lastFromMe = m.fromMe;
    c.lastTs = m.ts;
  }

  const avgResponseMinutes = responseTimesMin.length
    ? Number((responseTimesMin.reduce((a, b) => a + b, 0) / responseTimesMin.length).toFixed(1))
    : 0;

  const now = Date.now();
  const unansweredChats = Array.from(contacts.values())
    .filter((c) => !c.lastFromMe)
    .map((c) => ({
      name: c.name,
      phone: c.phone,
      lastMessage: c.lastMessage,
      waitingMinutes: Math.max(1, Math.round((now - c.lastTs) / 60000)),
    }))
    .sort((a, b) => b.waitingMinutes - a.waitingMinutes)
    .slice(0, 20);

  let busiestHour = 0;
  for (let i = 1; i < 24; i++) {
    if (hourly[i] > hourly[busiestHour]) busiestHour = i;
  }

  const recentTranscript = msgs
    .slice(-40)
    .map((m) => `[${m.fromMe ? 'ADMIN' : m.name}] ${m.text}`)
    .join('\n');

  return {
    totalIncoming,
    totalOutgoing,
    totalContacts: contacts.size,
    avgResponseMinutes,
    unansweredCount: unansweredChats.length,
    unansweredChats,
    peakHours: hourly,
    busiestHourLabel: `${String(busiestHour).padStart(2, '0')}:00 - ${String((busiestHour + 1) % 24).padStart(2, '0')}:00`,
    recentTranscript,
  };
}

async function startSession(sessionId, phoneNumber = '') {
  const safeId = sessionId.replace(/[^a-zA-Z0-9_-]/g, '');
  const session = getOrInitState(safeId);

  if (session.sock && session.status === 'connected') {
    return session;
  }

  const authDir = path.join(AUTH_ROOT, safeId);
  fs.mkdirSync(authDir, { recursive: true });

  const { state, saveCreds } = await useMultiFileAuthState(authDir);
  const { version } = await fetchLatestBaileysVersion();

  session.status = 'connecting';
  session.qrDataUrl = null;
  session.pairingCode = null;

  const sock = makeWASocket({
    version,
    auth: state,
    logger: pino({ level: 'silent' }),
    browser: Browsers.ubuntu('Chrome'),
    printQRInTerminal: false,
    syncFullHistory: false,
    markOnlineOnConnect: false,
  });

  session.sock = sock;
  sock.ev.on('creds.update', saveCreds);

  // Mode READ-ONLY: hanya membaca riwayat & pesan masuk untuk analitik
  sock.ev.on('messaging-history.set', ({ messages }) => {
    if (messages?.length) recordMessages(session, messages);
  });

  sock.ev.on('messages.upsert', ({ messages }) => {
    if (messages?.length) recordMessages(session, messages);
  });

  sock.ev.on('connection.update', async (update) => {
    const { connection, lastDisconnect, qr } = update;

    if (qr && !phoneNumber) {
      session.status = 'qr';
      session.qrDataUrl = await QRCode.toDataURL(qr);
    }

    if (connection === 'open') {
      session.status = 'connected';
      session.qrDataUrl = null;
      session.pairingCode = null;
      session.user = {
        id: sock.user?.id?.split(':')[0] || '',
        name: sock.user?.name || 'WhatsApp Aktif',
      };
    }

    if (connection === 'close') {
      const code = lastDisconnect?.error?.output?.statusCode;
      if (code === DisconnectReason.loggedOut) {
        session.status = 'disconnected';
        session.sock = null;
        session.user = null;
        fs.rmSync(authDir, { recursive: true, force: true });
      } else {
        session.status = 'connecting';
        setTimeout(() => startSession(safeId), 2500);
      }
    }
  });

  if (phoneNumber && !state.creds.registered) {
    const cleanPhone = phoneNumber.replace(/\D/g, '');
    if (cleanPhone.length >= 10) {
      setTimeout(async () => {
        try {
          const code = await sock.requestPairingCode(cleanPhone);
          session.pairingCode = code;
          session.status = 'pairing';
        } catch {
          session.status = 'disconnected';
        }
      }, 2000);
    }
  }

  return session;
}

app.get('/', (_req, res) => {
  res.json({ ok: true, mode: 'read-only-analytics', message: 'WA SmartAgent Analytics Bridge Aktif' });
});

app.post('/api/session/start', async (req, res) => {
  try {
    const { sessionId, phoneNumber } = req.body || {};
    if (!sessionId) return res.status(400).json({ error: 'sessionId wajib diisi' });
    await startSession(sessionId, phoneNumber || '');
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ error: err?.message || 'Gagal memulai sesi' });
  }
});

app.get('/api/session/status/:sessionId', (req, res) => {
  const safeId = req.params.sessionId.replace(/[^a-zA-Z0-9_-]/g, '');
  const session = getOrInitState(safeId);
  res.json({
    status: session.status,
    qrDataUrl: session.qrDataUrl,
    pairingCode: session.pairingCode,
    user: session.user,
    analytics: buildAnalytics(session),
  });
});

app.post('/api/session/logout/:sessionId', async (req, res) => {
  const safeId = req.params.sessionId.replace(/[^a-zA-Z0-9_-]/g, '');
  const session = sessions.get(safeId);
  try {
    if (session?.sock) await session.sock.logout();
  } catch {}
  sessions.delete(safeId);
  fs.rmSync(path.join(AUTH_ROOT, safeId), { recursive: true, force: true });
  res.json({ ok: true });
});

app.listen(PORT, () => console.log(`WA Analytics Bridge berjalan di port ${PORT}`));
