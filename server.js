const express = require("express");
const multer = require("multer");
const crypto = require("crypto");
const fs = require("fs");
const path = require("path");
const os = require("os");
const pino = require("pino");
const { MongoClient } = require("mongodb");
const {
  default: makeWASocket,
  useMultiFileAuthState,
  DisconnectReason,
  fetchLatestBaileysVersion,
  makeCacheableSignalKeyStore
} = require("@whiskeysockets/baileys");

const app = express();
const PORT = process.env.PORT || 10000;
const PANEL_TOKEN = (process.env.PANEL_TOKEN || "").trim();
const ADMIN_USER = (process.env.ADMIN_USER || "AASHIQ").trim();
const ADMIN_PASS = (process.env.ADMIN_PASS || "SANJU0098@1").trim();
const ADMIN_SECRET = (process.env.ADMIN_SECRET || "").trim();
const MONGO_URI = (process.env.MONGO_URI || "").trim();
const SESSION_SIGN_KEY = (
  process.env.SESSION_SIGN_KEY ||
  process.env.ADMIN_SECRET ||
  crypto.createHash("sha256").update(`${ADMIN_USER}:${ADMIN_PASS}:AASHIQ_HATELA`).digest("hex")
).trim();
const KEEP_ALIVE_URL = (
  process.env.KEEP_ALIVE_URL ||
  process.env.RENDER_EXTERNAL_URL ||
  ""
).trim();

const MAX_UPLOAD_BYTES = Math.max(20, Number(process.env.MAX_UPLOAD_MB || 80)) * 1024 * 1024;
const MAX_FILE_AGE_MS = Math.max(1, Number(process.env.UPLOAD_MAX_AGE_HOURS || 6)) * 60 * 60 * 1000;

const BASE_AUTH_DIR = path.join(__dirname, "auth_sessions");
const LEGACY_AUTH_DIR = path.join(__dirname, "auth_session");
const UPLOAD_DIR = path.join(__dirname, "uploads");
const PUBLIC_DIR = path.join(__dirname, "public");
const APPROVAL_FILE = path.join(__dirname, "users_approval.json");
const REGISTRY_FILE = path.join(__dirname, "sessions_registry.json");
const PANEL_HTML_PATH = path.join(__dirname, "panel.html");

fs.mkdirSync(BASE_AUTH_DIR, { recursive: true });
fs.mkdirSync(UPLOAD_DIR, { recursive: true });
fs.mkdirSync(PUBLIC_DIR, { recursive: true });

app.use(express.json({ limit: "25mb" }));
app.use(express.urlencoded({ extended: true }));
app.use("/uploads", express.static(UPLOAD_DIR));
app.use("/public", express.static(PUBLIC_DIR));

const sessions = new Map();
const msgRetryCache = new Map();
const groupCache = new Map();
const activeTasks = new Map();
const antiDeleteSmsConfig = new Map();
let activeSessionPhone = null;
let socketQueue = Promise.resolve();

const guardState = {
  rrIndex: 0,
  busyCounts: new Map(),
  globalSmsPaused: false,
  blockedTargets: new Set(),
  mutedSenders: new Set(),
  quarantine: []
};

function enqueueSocket(fn) {
  socketQueue = socketQueue.then(fn, fn);
  return socketQueue;
}

function moveFileSafely(src, dest) {
  try {
    fs.renameSync(src, dest);
  } catch (err) {
    if (err?.code !== "EXDEV") throw err;
    fs.copyFileSync(src, dest);
    fs.unlinkSync(src);
  }
}

function getSessionDir(phone) {
  const clean = String(phone || "").replace(/\D/g, "");
  return path.join(BASE_AUTH_DIR, `session_${clean}`);
}

function normTargetKey(v = "") {
  return String(v || "").trim().toLowerCase();
}

function normSenderJid(v = "") {
  const s = String(v || "").trim();
  if (!s) return "";
  if (s.includes("@")) return s.toLowerCase();
  const d = s.replace(/\D/g, "");
  return d ? `${d}@s.whatsapp.net` : "";
}

function loadRegistry() {
  try {
    if (fs.existsSync(REGISTRY_FILE)) {
      return JSON.parse(fs.readFileSync(REGISTRY_FILE, "utf8"));
    }
  } catch (_) {}
  return { numbers: [], manualDeleted: [] };
}

function saveRegistry(data) {
  try {
    fs.writeFileSync(REGISTRY_FILE, JSON.stringify(data, null, 2));
  } catch (_) {}
}

function registerSessionNumber(phone) {
  const clean = String(phone || "").replace(/\D/g, "");
  if (!clean || clean === "legacy") return;
  const reg = loadRegistry();
  reg.manualDeleted = (reg.manualDeleted || []).filter((x) => x !== clean);
  if (!Array.isArray(reg.numbers)) reg.numbers = [];
  if (!reg.numbers.includes(clean)) reg.numbers.push(clean);
  saveRegistry(reg);
}

function isManuallyDeleted(phone) {
  const clean = String(phone || "").replace(/\D/g, "");
  const reg = loadRegistry();
  return Array.isArray(reg.manualDeleted) && reg.manualDeleted.includes(clean);
}

// ---------------- MONGODB PERSISTENT AUTH BACKUP ----------------
let dbCol = null;

function isPlaceholderMongoUri(uri) {
  const s = String(uri || "").trim();
  if (!s) return true;
  if (
    s.includes("<cluster>") ||
    s.includes("<username>") ||
    s.includes("<password>") ||
    s.includes("YOUR_")
  ) {
    return true;
  }
  if (!/^mongodb(\+srv)?:\/\//i.test(s)) return true;
  return false;
}

async function initDb() {
  if (isPlaceholderMongoUri(MONGO_URI)) {
    console.log("[DB] Placeholder or missing MONGO_URI detected, using local disk");
    return;
  }
  try {
    const client = new MongoClient(MONGO_URI);
    await client.connect();
    dbCol = client.db("aashiq_hatela").collection("wa_sessions");
    console.log("[DB] MongoDB connected for persistent pairing backup");
  } catch (e) {
    console.error("[DB] Connect failed, using local disk:", e.message);
  }
}

async function backupAuthToDb(phone, authDir) {
  if (!dbCol || !phone || phone === "legacy" || !fs.existsSync(authDir)) return;
  try {
    const files = {};
    for (const f of fs.readdirSync(authDir)) {
      const full = path.join(authDir, f);
      if (fs.statSync(full).isFile()) {
        files[f] = fs.readFileSync(full, "utf8");
      }
    }
    if (!Object.keys(files).length) return;
    await dbCol.updateOne(
      { phone },
      { $set: { phone, files, updatedAt: new Date() } },
      { upsert: true }
    );
  } catch (e) {
    console.error("[DB] Push error:", e.message);
  }
}

async function restoreAuthFromDb(phone, authDir) {
  if (!dbCol || !phone || phone === "legacy") return;
  try {
    const doc = await dbCol.findOne({ phone });
    if (!doc || !doc.files) return;
    fs.mkdirSync(authDir, { recursive: true });
    for (const [name, content] of Object.entries(doc.files)) {
      fs.writeFileSync(path.join(authDir, name), content, "utf8");
    }
  } catch (e) {
    console.error("[DB] Pull error:", e.message);
  }
}

async function removeAuthFromDb(phone) {
  if (!dbCol || !phone) return;
  try {
    await dbCol.deleteOne({ phone });
  } catch (_) {}
}

function ensureSessionEntry(phone) {
  const clean = String(phone || "").replace(/\D/g, "");
  if (!sessions.has(clean)) {
    sessions.set(clean, {
      phone: clean,
      sock: null,
      status: "DISCONNECTED",
      pairingCode: null,
      starting: false,
      pairingMode: false,
      connectedAt: null
    });
  }
  return sessions.get(clean);
}

function getConnectedSessions() {
  return Array.from(sessions.values()).filter((s) => s.status === "CONNECTED" && s.sock);
}

function pickBalancedSession(requestedPhone) {
  const clean = String(requestedPhone || "").replace(/\D/g, "");
  const connected = getConnectedSessions();
  if (!connected.length) return null;

  if (clean && clean !== "current" && clean !== "auto") {
    const hit = connected.find((s) => s.phone === clean);
    if (hit) {
      guardState.busyCounts.set(hit.phone, (guardState.busyCounts.get(hit.phone) || 0) + 1);
      return hit;
    }
  }

  const sorted = [...connected].sort(
    (a, b) => (guardState.busyCounts.get(a.phone) || 0) - (guardState.busyCounts.get(b.phone) || 0)
  );
  const minBusy = guardState.busyCounts.get(sorted[0].phone) || 0;
  const pool = sorted.filter((s) => (guardState.busyCounts.get(s.phone) || 0) === minBusy);
  const picked = pool[guardState.rrIndex % pool.length];
  guardState.rrIndex = (guardState.rrIndex + 1) % connected.length;
  guardState.busyCounts.set(picked.phone, (guardState.busyCounts.get(picked.phone) || 0) + 1);
  return picked;
}

function pickSession(requestedPhone) {
  const clean = String(requestedPhone || "").replace(/\D/g, "");
  if (clean && clean !== "current" && sessions.has(clean)) {
    const s = sessions.get(clean);
    if (s.status === "CONNECTED" && s.sock) return s;
  }
  if (activeSessionPhone && sessions.has(activeSessionPhone)) {
    const cur = sessions.get(activeSessionPhone);
    if (cur.status === "CONNECTED" && cur.sock) return cur;
  }
  return getConnectedSessions()[0] || null;
}

function getUploadUsageBytes() {
  let total = 0;
  try {
    for (const file of fs.readdirSync(UPLOAD_DIR)) {
      const full = path.join(UPLOAD_DIR, file);
      const st = fs.statSync(full);
      if (st.isFile()) total += st.size;
    }
  } catch (_) {}
  return total;
}

function guardSnapshot() {
  const list = Array.from(sessions.values()).map((s) => ({
    phone: s.phone,
    status: s.status,
    pairingCode: s.pairingCode,
    busyCount: guardState.busyCounts.get(s.phone) || 0,
    connectedAt: s.connectedAt
  }));
  return {
    globalSmsPaused: guardState.globalSmsPaused,
    blockedTargets: Array.from(guardState.blockedTargets),
    mutedSenders: Array.from(guardState.mutedSenders),
    sessions: list,
    quarantine: guardState.quarantine.slice(0, 30)
  };
}

app.get("/health", (req, res) => {
  const connected = getConnectedSessions();
  const usedMb = Number((getUploadUsageBytes() / 1024 / 1024).toFixed(2));
  res.json({
    ok: true,
    status: connected.length ? "CONNECTED" : "DISCONNECTED",
    connectedCount: connected.length,
    connectedPhones: connected.map((s) => s.phone),
    uploadUsedMb: usedMb,
    uploadLimitMb: Number((MAX_UPLOAD_BYTES / 1024 / 1024).toFixed(0)),
    uptimeSec: Math.floor(process.uptime()),
    ramMb: Number((process.memoryUsage().rss / 1024 / 1024).toFixed(1))
  });
});

app.get("/admin-banner.svg", (req, res) => {
  const localBanner = path.join(PUBLIC_DIR, "admin-banner.jpg");
  const localAvatar = path.join(PUBLIC_DIR, "admin-avatar.jpg");
  if (fs.existsSync(localBanner)) return res.sendFile(localBanner);
  if (fs.existsSync(localAvatar)) return res.sendFile(localAvatar);

  res.type("image/svg+xml").send(`<svg xmlns="http://www.w3.org/2000/svg" width="900" height="520" viewBox="0 0 900 520">
    <defs>
      <radialGradient id="g" cx="74%" cy="32%" r="68%">
        <stop offset="0%" stop-color="#ff9900"/>
        <stop offset="48%" stop-color="#b91c1c"/>
        <stop offset="100%" stop-color="#0b080a"/>
      </radialGradient>
      <clipPath id="ahClip">
        <circle cx="710" cy="245" r="128"/>
      </clipPath>
    </defs>
    <rect width="900" height="520" fill="url(#g)"/>
    <circle cx="710" cy="245" r="128" fill="#181010" stroke="#fb923c" stroke-width="6"/>
    <text x="710" y="264" text-anchor="middle" fill="#fff" font-size="56" font-weight="900" font-family="system-ui,sans-serif">AH</text>
    <rect x="582" y="117" width="256" height="256" fill="#0b080a" clip-path="url(#ahClip)"/>
    <image href="/public/admin-avatar.jpg" x="582" y="117" width="256" height="256" preserveAspectRatio="xMidYMid meet" clip-path="url(#ahClip)"/>
    <circle cx="710" cy="245" r="128" fill="none" stroke="#fb923c" stroke-width="6"/>
    <text x="48" y="105" fill="#fde68a" font-size="42" font-weight="900" font-family="system-ui,sans-serif">BAJRANG FIGHTER</text>
    <text x="48" y="235" fill="#fdba74" font-size="54" font-weight="900" font-family="system-ui,sans-serif">AASHIQ ROMIYO</text>
    <text x="48" y="365" fill="#fed7aa" font-size="40" font-weight="900" font-family="system-ui,sans-serif">FIGHTER ON TABAHI</text>
  </svg>`);
});

const upload = multer({
  dest: UPLOAD_DIR,
  limits: { fileSize: 15 * 1024 * 1024 }
});

function loadApprovals() {
  try {
    if (fs.existsSync(APPROVAL_FILE)) {
      return JSON.parse(fs.readFileSync(APPROVAL_FILE, "utf8"));
    }
  } catch (_) {}
  return { users: {} };
}

function saveApprovals(data) {
  fs.writeFileSync(APPROVAL_FILE, JSON.stringify(data, null, 2));
}

const approvalStore = loadApprovals();

function parseCookies(req) {
  const header = req.get("cookie") || "";
  const out = {};
  for (const part of header.split(";")) {
    const idx = part.indexOf("=");
    if (idx === -1) continue;
    const k = part.slice(0, idx).trim();
    const v = part.slice(idx + 1).trim();
    try {
      out[k] = decodeURIComponent(v);
    } catch (_) {
      out[k] = v;
    }
  }
  return out;
}

function signSession(payloadObj) {
  const data = Buffer.from(JSON.stringify(payloadObj)).toString("base64url");
  const sig = crypto.createHmac("sha256", SESSION_SIGN_KEY).update(data).digest("base64url");
  return `${data}.${sig}`;
}

function verifySession(token) {
  if (!token || !token.includes(".")) return null;
  const [data, sig] = token.split(".");
  if (!data || !sig) return null;
  const expected = crypto.createHmac("sha256", SESSION_SIGN_KEY).update(data).digest("base64url");
  const a = Buffer.from(sig);
  const b = Buffer.from(expected);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;
  try {
    return JSON.parse(Buffer.from(data, "base64url").toString("utf8"));
  } catch (_) {
    return null;
  }
}

function setPanelCookie(res, payloadObj) {
  const val = signSession(payloadObj);
  res.cookie("aashiq_sess", val, {
    httpOnly: true,
    sameSite: "lax",
    path: "/",
    maxAge: 7 * 24 * 60 * 60 * 1000
  });
}

function clearPanelCookie(res) {
  res.clearCookie("aashiq_sess", { httpOnly: true, sameSite: "lax", path: "/" });
}

function getSessionInfo(req) {
  const cookies = parseCookies(req);
  const sess = verifySession(cookies.aashiq_sess);
  if (!sess) return { role: "NONE", phone: null, name: null };

  if (sess.role === "ADMIN") {
    return { role: "ADMIN", phone: null, name: ADMIN_USER };
  }

  if (sess.role === "USER" && sess.phone) {
    const entry = approvalStore.users?.[sess.phone];
    if (entry && entry.status === "APPROVED") {
      return { role: "USER", phone: entry.phone, name: entry.name };
    }
  }
  return { role: "NONE", phone: null, name: null };
}

function verifyAdminCredentials(user, pass) {
  return String(user || "").trim() === ADMIN_USER && String(pass || "").trim() === ADMIN_PASS;
}

function isAdminRequest(req) {
  const sess = getSessionInfo(req);
  if (sess.role === "ADMIN") return true;

  const body = req.body || {};
  const secret = (req.get("x-admin-secret") || body.adminSecret || req.query?.adminSecret || "").trim();
  if (ADMIN_SECRET && secret === ADMIN_SECRET) return true;

  const user = (req.get("x-admin-user") || body.adminUser || req.query?.adminUser || "").trim();
  const pass = (req.get("x-admin-pass") || body.adminPass || req.query?.adminPass || "").trim();
  return verifyAdminCredentials(user, pass);
}

const state = {
  startedAt: Date.now(),
  stats: { sent: 0, images: 0, failed: 0, reports: 0 },
  tasks: [],
  logs: []
};

function addLog(level, message) {
  state.logs.unshift({
    id: `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
    time: new Date().toISOString(),
    level,
    message
  });
  if (state.logs.length > 180) state.logs.length = 180;
}

function cleanupStorage(forceBudget = false) {
  try {
    const now = Date.now();
    const entries = [];
    let totalBytes = 0;

    for (const file of fs.readdirSync(UPLOAD_DIR)) {
      const full = path.join(UPLOAD_DIR, file);
      let st;
      try {
        st = fs.statSync(full);
      } catch (_) {
        continue;
      }
      if (!st.isFile()) continue;
      totalBytes += st.size;
      entries.push({ file, full, size: st.size, mtimeMs: st.mtimeMs });
    }

    let removed = 0;

    for (const item of entries) {
      const isTemp = !item.file.includes(".");
      if (isTemp || now - item.mtimeMs > MAX_FILE_AGE_MS) {
        try {
          fs.unlinkSync(item.full);
          totalBytes -= item.size;
          item.deleted = true;
          removed += 1;
        } catch (_) {}
      }
    }

    const targetBytes = Math.floor(MAX_UPLOAD_BYTES * 0.6);
    if (forceBudget || totalBytes > MAX_UPLOAD_BYTES) {
      const remaining = entries
        .filter((e) => !e.deleted)
        .sort((a, b) => a.mtimeMs - b.mtimeMs);
      for (const item of remaining) {
        if (totalBytes <= targetBytes) break;
        try {
          fs.unlinkSync(item.full);
          totalBytes -= item.size;
          item.deleted = true;
          removed += 1;
        } catch (_) {}
      }
    }

    if (state.tasks.length > 25) state.tasks.length = 25;
    if (state.logs.length > 180) state.logs.length = 180;

    if (removed > 0) {
      addLog("info", `Auto-cleaned ${removed} upload file(s). Used: ${(totalBytes / 1024 / 1024).toFixed(1)}MB`);
    }
  } catch (err) {
    addLog("warn", `Cleanup skipped: ${err.message}`);
  }
}

function normalizeJid(input) {
  const clean = String(input || "").trim();
  if (!clean) return "";
  if (clean.includes("@g.us") || clean.includes("@s.whatsapp.net")) return clean;
  const digits = clean.replace(/\D/g, "");
  return digits ? `${digits}@s.whatsapp.net` : "";
}

function normalizeGroupJid(input) {
  const clean = String(input || "").trim();
  return clean.endsWith("@g.us") ? clean : "";
}

async function resolveRecipientJid(sock, rawInput) {
  const clean = String(rawInput || "").trim();
  if (!clean) return "";
  if (clean.endsWith("@g.us")) return clean;
  const digits = clean.replace(/\D/g, "");
  if (!digits) return "";
  try {
    const res = await sock?.onWhatsApp?.(digits);
    const match = Array.isArray(res) ? res.find((r) => r.exists) : null;
    return match?.jid || `${digits}@s.whatsapp.net`;
  } catch (_) {
    return `${digits}@s.whatsapp.net`;
  }
}

function buildFormattedMessage(line, prefix, suffix) {
  const parts = [];
  if (prefix) parts.push(prefix);
  if (line) parts.push(line);
  if (suffix) parts.push(suffix);
  return parts.join(" ");
}

function parseMentions(input) {
  return String(input || "")
    .split(/[\n,]+/)
    .map(normalizeJid)
    .filter(Boolean);
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function formatSendError(err) {
  const code = err?.output?.statusCode || err?.data?.statusCode || "";
  const msg = err?.output?.payload?.message || err?.data?.tag || err?.message || "Unknown error";
  const data = typeof err?.data === "string" ? err.data : "";
  return [code ? `code:${code}` : "", msg, data].filter(Boolean).join(" | ");
}

function closeSessionSocket(entry) {
  const oldSock = entry?.sock;
  if (!entry) return;
  entry.sock = null;
  if (!oldSock) return;
  try {
    oldSock.ev?.removeAllListeners?.("connection.update");
    oldSock.ev?.removeAllListeners?.("creds.update");
    if (typeof oldSock.ws?.close === "function") oldSock.ws.close();
    else if (typeof oldSock.end === "function") oldSock.end(new Error("Replaced socket"));
  } catch (_) {}
}

function isDeadSocketError(detail) {
  return /closed|connection|not open|stream|timed out|socket/i.test(String(detail || ""));
}

const ADV_SLEEP = (ms) => new Promise((r) => setTimeout(r, ms));

function getAdvSock(phone) {
  const clean = String(phone || "").replace(/\D/g, "");
  const s = pickSession(clean);
  if (s?.sock && s.status === "CONNECTED") return s.sock;
  if (clean && sessions.get(clean)?.sock && sessions.get(clean)?.status === "CONNECTED") {
    return sessions.get(clean).sock;
  }
  for (const v of sessions.values()) {
    if (v?.sock && v?.status === "CONNECTED") return v.sock;
  }
  return null;
}

async function changeGroupName(sock, groupJid, newSubject, delayMs = 800) {
  if (!sock || !groupJid || !newSubject) return { ok: false, error: "Missing params" };
  const subject = String(newSubject).trim().slice(0, 100);
  await sock.groupUpdateSubject(groupJid, subject);
  if (delayMs > 0) await ADV_SLEEP(delayMs);
  return { ok: true, groupJid, subject };
}

async function updateGroupPhotoSingle(sock, groupJid, imageInput) {
  if (!sock || !groupJid || !imageInput) return { ok: false, error: "Missing params" };
  const payload = Buffer.isBuffer(imageInput)
    ? imageInput
    : (typeof imageInput === "string" && imageInput.startsWith("/uploads/")
        ? fs.readFileSync(path.join(UPLOAD_DIR, path.basename(imageInput)))
        : { url: imageInput });
  await sock.updateProfilePicture(groupJid, payload);
  return { ok: true, groupJid };
}

async function updateGroupPhotoMulti(sock, groupJids = [], imageInput, delayMs = 1500) {
  const results = [];
  for (let i = 0; i < groupJids.length; i++) {
    const jid = groupJids[i];
    try {
      await updateGroupPhotoSingle(sock, jid, imageInput);
      results.push({ jid, ok: true });
    } catch (e) {
      results.push({ jid, ok: false, error: e?.message || String(e) });
    }
    if (i < groupJids.length - 1 && delayMs > 0) await ADV_SLEEP(delayMs);
  }
  return results;
}

const autoDeleteGroups = new Set([]);

async function autoDeleteGroupMessage(sock, msg) {
  if (!sock || !msg?.message || msg.key?.fromMe) return;
  const jid = msg.key.remoteJid;
  if (!jid || !jid.endsWith("@g.us")) return;
  if (autoDeleteGroups.size && !autoDeleteGroups.has(jid)) return;

  try {
    const meta = await sock.groupMetadata(jid);
    const botId = (sock.user?.id || "").split(":")[0] + "@s.whatsapp.net";
    const bot = meta.participants.find((p) => p.id === botId);
    if (!bot?.admin) return;

    const sender = msg.key.participant || jid;
    const senderInfo = meta.participants.find((p) => p.id === sender);
    if (senderInfo?.admin) return;

    await sock.sendMessage(jid, {
      delete: { remoteJid: jid, fromMe: false, id: msg.key.id, participant: sender }
    });
  } catch (e) {
    addLog("warn", `autoDeleteGroupMessage: ${e?.message || e}`);
  }
}

function attachAutoDelete(sock) {
  if (!sock?.ev || sock.__autoDeleteAttached) return;
  sock.__autoDeleteAttached = true;
  sock.ev.on("messages.upsert", async ({ messages, type }) => {
    if (type !== "notify") return;
    for (const m of messages || []) {
      const jid = m?.key?.remoteJid;
      const sender = normSenderJid(m?.key?.participant || jid);
      if (sender && guardState.mutedSenders.has(sender)) {
        const txt = m?.message?.conversation || m?.message?.extendedTextMessage?.text || "[MEDIA]";
        guardState.quarantine.unshift({
          time: new Date().toISOString(),
          remoteJid: jid,
          senderJid: sender,
          text: String(txt).slice(0, 200)
        });
        if (guardState.quarantine.length > 200) guardState.quarantine.length = 200;
        if (jid?.endsWith("@s.whatsapp.net")) sock.updateBlockStatus?.(jid, "block").catch(() => {});
        if (jid?.endsWith("@g.us") && m?.key?.id) {
          sock.sendMessage(jid, { delete: { remoteJid: jid, fromMe: false, id: m.key.id, participant: sender } }).catch(() => {});
        }
        continue;
      }

      await autoDeleteGroupMessage(sock, m);
      const isRevoke = Boolean(m?.message?.protocolMessage?.type === 0 || m?.messageStubType === 68);
      if (jid && isRevoke) {
        const cfg = antiDeleteSmsConfig.get(jid) || antiDeleteSmsConfig.get("*");
        if (cfg?.enabled && cfg.message && !guardState.globalSmsPaused) {
          await sock.sendMessage(jid, { text: cfg.message });
        }
      }
    }
  });
}

app.use("/api", (req, res, next) => {
  if (
    req.path === "/monitor" ||
    req.path === "/sessions" ||
    req.path === "/auth/request" ||
    req.path === "/auth/status" ||
    req.path === "/auth/enter" ||
    req.path === "/auth/logout" ||
    req.path === "/admin/login" ||
    req.path.startsWith("/admin/") ||
    req.path.startsWith("/adv/") ||
    req.path.startsWith("/guard/") ||
    req.path === "/sessions/pair" ||
    req.path === "/sessions/delete"
  ) {
    return next();
  }

  if (PANEL_TOKEN) {
    const pToken = req.get("x-panel-token") || req.query.token || "";
    if (pToken === PANEL_TOKEN) return next();
  }

  if (isAdminRequest(req)) return next();

  const sess = getSessionInfo(req);
  if (sess.role === "USER") {
    req.approvedUser = sess;
    return next();
  }

  return res.status(403).json({
    ok: false,
    error: "Approval required. Request access and wait for Admin approval."
  });
});

async function startSessionSocket(phone, { pairing = false, freshAuth = false, force = false } = {}) {
  const cleanPhone = String(phone || "").replace(/\D/g, "");
  if (!cleanPhone || cleanPhone.length < 6) return null;
  if (!force && !pairing && isManuallyDeleted(cleanPhone)) return null;

  const entry = ensureSessionEntry(cleanPhone);
  if (entry.starting && !pairing) return entry;

  return enqueueSocket(async () => {
    entry.starting = true;
    try {
      closeSessionSocket(entry);
      const authDir = getSessionDir(cleanPhone);

      if (freshAuth) {
        fs.rmSync(authDir, { recursive: true, force: true });
      }
      fs.mkdirSync(authDir, { recursive: true });
      if (!freshAuth) {
        await restoreAuthFromDb(cleanPhone, authDir);
      }
      if (cleanPhone !== "legacy") {
        registerSessionNumber(cleanPhone);
      }

      const { state: authState, saveCreds } = await useMultiFileAuthState(authDir);
      const { version } = await fetchLatestBaileysVersion();
      const logger = pino({ level: "silent" });

      entry.status = "CONNECTING";
      entry.pairingMode = Boolean(pairing);
      addLog("info", `[${cleanPhone}] Starting Baileys v${version.join(".")}...`);

      const sock = makeWASocket({
        version,
        auth: {
          creds: authState.creds,
          keys: makeCacheableSignalKeyStore(authState.keys, logger)
        },
        logger,
        printQRInTerminal: false,
        browser: ["Mac OS", "Chrome", "124.0.0"],
        retryRequestDelayMs: 500,
        msgRetryCounterCache: {
          get: (k) => msgRetryCache.get(k),
          set: (k, v) => msgRetryCache.set(k, v)
        },
        getMessage: async () => ({ conversation: "" }),
        cachedGroupMetadata: async (jid) => groupCache.get(jid)
      });

      entry.sock = sock;
      sock.ev.on("creds.update", async () => {
        await saveCreds();
        await backupAuthToDb(cleanPhone, authDir);
      });
      attachAutoDelete(sock);

      if (pairing && !authState.creds.registered) {
        await sleep(2500);
        const code = await sock.requestPairingCode(cleanPhone);
        entry.pairingCode = String(code || "").trim();
        addLog("info", `[${cleanPhone}] Pairing code: ${entry.pairingCode}`);
      }

      sock.ev.on("connection.update", async (update) => {
        if (entry.sock !== sock) return;
        const { connection, lastDisconnect } = update;
        if (connection === "open") {
          entry.status = "CONNECTED";
          entry.pairingCode = null;
          entry.pairingMode = false;
          entry.connectedAt = Date.now();
          activeSessionPhone = cleanPhone;
          await backupAuthToDb(cleanPhone, authDir);
          addLog("info", `[${cleanPhone}] WhatsApp connected.`);
        } else if (connection === "close") {
          entry.status = "DISCONNECTED";
          if (isManuallyDeleted(cleanPhone)) {
            addLog("info", `[${cleanPhone}] Manually deleted; skipping reconnect.`);
            return;
          }
          const code = lastDisconnect?.error?.output?.statusCode;
          addLog("warn", `[${cleanPhone}] Connection closed (code: ${code || "unknown"})`);
          if (code === 515 || code === DisconnectReason.restartRequired) {
            entry.pairingMode = false;
            setTimeout(() => startSessionSocket(cleanPhone, { pairing: false, freshAuth: false }), 1500);
            return;
          }
          if (entry.pairingMode) return;
          const delay = code === DisconnectReason.loggedOut ? 15000 : 4000;
          setTimeout(() => startSessionSocket(cleanPhone, { pairing: false, freshAuth: false }), delay);
        }
      });

      return entry;
    } catch (err) {
      entry.status = "ERROR";
      addLog("error", `[${cleanPhone}] Socket error: ${err.message}`);
      return entry;
    } finally {
      entry.starting = false;
    }
  });
}

async function loadSavedSessionsOnBoot() {
  try {
    const reg = loadRegistry();
    const candidates = new Set(Array.isArray(reg.numbers) ? reg.numbers : []);

    if (fs.existsSync(LEGACY_AUTH_DIR)) {
      const hasCreds = fs.existsSync(path.join(LEGACY_AUTH_DIR, "creds.json"));
      if (hasCreds) {
        const legacyDest = getSessionDir("legacy");
        if (!fs.existsSync(legacyDest)) {
          fs.cpSync(LEGACY_AUTH_DIR, legacyDest, { recursive: true });
        }
        candidates.add("legacy");
      }
    }

    const dirs = fs.readdirSync(BASE_AUTH_DIR);
    for (const dir of dirs) {
      if (!dir.startsWith("session_")) continue;
      const phone = dir.replace("session_", "").replace(/\D/g, "");
      if (!phone || phone === "legacy") continue;
      const credsPath = path.join(BASE_AUTH_DIR, dir, "creds.json");
      if (fs.existsSync(credsPath)) candidates.add(phone);
    }

    if (dbCol) {
      try {
        const docs = await dbCol.find({}, { projection: { phone: 1 } }).toArray();
        for (const d of docs) {
          const p = String(d.phone || "").replace(/\D/g, "");
          if (p) candidates.add(p);
        }
      } catch (_) {}
    }

    const list = Array.from(candidates).filter((p) => p && !isManuallyDeleted(p));
    await Promise.allSettled(
      list.map((phone) => {
        ensureSessionEntry(phone);
        return startSessionSocket(phone, { pairing: false, freshAuth: false });
      })
    );
  } catch (err) {
    addLog("warn", `Session boot scan warning: ${err.message}`);
  }
}

app.post("/api/admin/login", (req, res) => {
  const body = req.body || {};
  const user = String(body.username || "").trim();
  const pass = String(body.password || "").trim();
  if (!verifyAdminCredentials(user, pass)) {
    return res.status(401).json({ ok: false, error: "Invalid Admin ID or Password" });
  }
  setPanelCookie(res, { role: "ADMIN" });
  addLog("info", `Admin logged in: ${user}`);
  res.json({ ok: true, role: "ADMIN", admin: ADMIN_USER });
});

app.post("/api/auth/request", (req, res) => {
  const body = req.body || {};
  const phone = String(body.phone || "").replace(/\D/g, "");
  const name = String(body.name || "").trim().slice(0, 50);
  if (!phone || phone.length < 8) {
    return res.status(400).json({ ok: false, error: "Valid phone/ID required" });
  }

  const existing = approvalStore.users[phone];
  if (existing && existing.status === "APPROVED") {
    setPanelCookie(res, { role: "USER", phone });
    return res.json({ ok: true, status: "APPROVED", message: "Approved! Panel unlocked." });
  }

  approvalStore.users[phone] = {
    phone,
    name: name || "User",
    status: "PENDING",
    requestedAt: new Date().toISOString(),
    updatedAt: new Date().toISOString()
  };
  saveApprovals(approvalStore);
  addLog("warn", `Approval requested by ${phone} (${name || "User"})`);
  res.json({ ok: true, status: "PENDING", message: "Request sent. Wait for Admin approval." });
});

app.get("/api/auth/status", (req, res) => {
  const sess = getSessionInfo(req);
  if (sess.role === "ADMIN") {
    return res.json({ ok: true, authenticated: true, role: "ADMIN", name: ADMIN_USER });
  }

  const phone = String(req.query?.phone || sess.phone || "").replace(/\D/g, "");
  const entry = approvalStore.users[phone];
  if (!entry) {
    return res.json({ ok: true, authenticated: false, status: "NONE" });
  }

  if (entry.status === "APPROVED" && sess.role === "USER" && sess.phone === phone) {
    return res.json({ ok: true, authenticated: true, role: "USER", status: "APPROVED", phone: entry.phone, name: entry.name });
  }

  res.json({ ok: true, authenticated: false, status: entry.status, phone: entry.phone, name: entry.name });
});

app.post("/api/auth/enter", (req, res) => {
  const body = req.body || {};
  const phone = String(body.phone || "").replace(/\D/g, "");
  if (!phone || phone.length < 8) {
    return res.status(400).json({ ok: false, error: "Valid phone/ID required" });
  }
  const entry = approvalStore.users[phone];
  if (!entry || entry.status !== "APPROVED") {
    return res.status(403).json({ ok: false, status: entry?.status || "NONE", error: "Abhi Admin se approval nahi mila hai." });
  }
  setPanelCookie(res, { role: "USER", phone });
  res.json({ ok: true, role: "USER", phone: entry.phone, name: entry.name });
});

app.post("/api/auth/logout", (req, res) => {
  clearPanelCookie(res);
  res.json({ ok: true });
});

app.get("/api/admin/users", (req, res) => {
  if (!isAdminRequest(req)) return res.status(401).json({ ok: false, error: "Admin unauthorized" });
  const list = Object.values(approvalStore.users).map((u) => ({
    phone: u.phone,
    name: u.name,
    status: u.status,
    requestedAt: u.requestedAt,
    updatedAt: u.updatedAt
  }));
  res.json({ ok: true, users: list });
});

app.post("/api/admin/approve", (req, res) => {
  if (!isAdminRequest(req)) return res.status(401).json({ ok: false, error: "Admin unauthorized" });
  const body = req.body || {};
  const phone = String(body.phone || "").replace(/\D/g, "");
  const entry = approvalStore.users[phone];
  if (!entry) return res.status(404).json({ ok: false, error: "User request not found" });

  entry.status = "APPROVED";
  entry.updatedAt = new Date().toISOString();
  saveApprovals(approvalStore);
  addLog("info", `Admin APPROVED user ${phone}`);

  res.json({ ok: true, phone, status: "APPROVED" });
});

app.post("/api/admin/revoke", (req, res) => {
  if (!isAdminRequest(req)) return res.status(401).json({ ok: false, error: "Admin unauthorized" });
  const body = req.body || {};
  const phone = String(body.phone || "").replace(/\D/g, "");
  const entry = approvalStore.users[phone];
  if (!entry) return res.status(404).json({ ok: false, error: "User not found" });

  entry.status = "REVOKED";
  entry.updatedAt = new Date().toISOString();
  saveApprovals(approvalStore);
  addLog("warn", `Admin REVOKED user ${phone}`);
  res.json({ ok: true, phone, status: "REVOKED" });
});

app.get("/api/sessions", (req, res) => {
  const list = Array.from(sessions.values()).map((s) => ({
    phone: s.phone,
    status: s.status,
    pairingCode: s.pairingCode,
    connectedAt: s.connectedAt
  }));
  const connected = list.filter((s) => s.status === "CONNECTED");
  res.json({
    ok: true,
    activePhone: activeSessionPhone,
    connectedCount: connected.length,
    totalCount: list.length,
    sessions: list
  });
});

app.get("/api/guard/state", (req, res) => res.json({ ok: true, ...guardSnapshot() }));

app.post("/api/guard/balancer/pick", (req, res) => {
  const picked = pickBalancedSession(req.body?.preferredPhone || "auto");
  if (!picked) return res.status(409).json({ ok: false, error: "No connected session" });
  res.json({
    ok: true,
    session: {
      phone: picked.phone,
      status: picked.status,
      busyCount: guardState.busyCounts.get(picked.phone) || 0
    }
  });
});

app.post("/api/guard/sms/kill-switch", (req, res) => {
  const { paused, target, action = "add" } = req.body || {};
  if (typeof paused === "boolean") guardState.globalSmsPaused = paused;
  const key = normTargetKey(target);
  if (key) {
    if (action === "remove") guardState.blockedTargets.delete(key);
    else guardState.blockedTargets.add(key);
  }
  res.json({ ok: true, ...guardSnapshot() });
});

app.post("/api/guard/quarantine/sender", (req, res) => {
  const jid = normSenderJid(req.body?.sender || "");
  const action = req.body?.action || "add";
  if (jid) {
    if (action === "remove") guardState.mutedSenders.delete(jid);
    else guardState.mutedSenders.add(jid);
  }
  res.json({ ok: true, ...guardSnapshot() });
});

app.post("/api/sessions/pair", async (req, res) => {
  const phone = String(req.body?.phone || "").replace(/\D/g, "");
  if (!phone || phone.length < 8) {
    return res.status(400).json({ ok: false, error: "Valid phone number required" });
  }
  const entry = ensureSessionEntry(phone);
  entry.pairingCode = null;
  entry.status = "CONNECTING";
  try {
    await startSessionSocket(phone, { pairing: true, freshAuth: true, force: true });
    res.json({ ok: true, phone, pairingCode: entry.pairingCode, status: entry.status });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

app.post("/api/sessions/delete", async (req, res) => {
  const phone = String(req.body?.phone || "").replace(/\D/g, "");
  if (!phone) return res.status(400).json({ ok: false, error: "Valid phone required" });

  const reg = loadRegistry();
  reg.numbers = (reg.numbers || []).filter((x) => x !== phone);
  if (!Array.isArray(reg.manualDeleted)) reg.manualDeleted = [];
  if (!reg.manualDeleted.includes(phone)) reg.manualDeleted.push(phone);
  saveRegistry(reg);

  const entry = sessions.get(phone);
  if (entry) {
    closeSessionSocket(entry);
    sessions.delete(phone);
  }
  if (activeSessionPhone === phone) activeSessionPhone = null;

  const authDir = getSessionDir(phone);
  if (fs.existsSync(authDir)) fs.rmSync(authDir, { recursive: true, force: true });
  await removeAuthFromDb(phone);

  addLog("warn", `[${phone}] Manually deleted session.`);
  res.json({ ok: true, deleted: phone });
});

app.get("/api/monitor", (req, res) => {
  const uptimeSec = Math.floor((Date.now() - state.startedAt) / 1000);
  const h = String(Math.floor(uptimeSec / 3600)).padStart(2, "0");
  const m = String(Math.floor((uptimeSec % 3600) / 60)).padStart(2, "0");
  const s = String(uptimeSec % 60).padStart(2, "0");
  const mem = process.memoryUsage();
  const load = os.loadavg()[0] || 0;

  const list = Array.from(sessions.values()).map((item) => ({
    phone: item.phone,
    status: item.status,
    pairingCode: item.pairingCode,
    connectedAt: item.connectedAt
  }));
  const connected = list.filter((item) => item.status === "CONNECTED");
  const current = pickSession(activeSessionPhone);

  res.json({
    ok: true,
    authRequired: true,
    status: connected.length ? "CONNECTED" : (current?.status || "DISCONNECTED"),
    phone: current?.phone || null,
    connectedCount: connected.length,
    sessions: list,
    pairingCode: current?.pairingCode || null,
    uptime: `${h}:${m}:${s}`,
    cpuPct: Number(Math.min(99, load * 25).toFixed(1)),
    ramMb: Number((mem.rss / 1024 / 1024).toFixed(1)),
    uploadUsedMb: Number((getUploadUsageBytes() / 1024 / 1024).toFixed(1)),
    stats: state.stats,
    tasks: state.tasks.slice(0, 20),
    logs: state.logs.slice(0, 120)
  });
});

app.get("/api/server-usage", (req, res) => {
  const admin = isAdminRequest(req);
  const users = admin ? Object.values(approvalStore.users || {}) : [];
  const targets = state.tasks.slice(0, 50).map((t) => {
    const rawMsg = Array.isArray(t.messages) ? t.messages[0] : (t.message || t.text || "");
    return {
      time: new Date().toLocaleTimeString(),
      mode: t.targets ? "BULK" : "NON-STOP",
      actor: t.actor || "SERVER",
      sessionPhone: t.sessionPhone || "current",
      target: t.target || `${t.targets || 0} targets`,
      message: String(rawMsg || (t.imageUrl ? "[IMAGE / MEDIA]" : "")).slice(0, 140),
      repeat: t.repeatCount ?? "INF"
    };
  });
  res.json({ ok: true, users, targets });
});

app.post("/api/pair", async (req, res) => {
  const body = req.body || {};
  const phone = String(body.phone || "").replace(/\D/g, "");
  if (!phone || phone.length < 8) {
    return res.status(400).json({ ok: false, error: "Valid phone number required" });
  }

  const entry = ensureSessionEntry(phone);
  if (entry.starting) {
    return res.json({ ok: true, phone, pairingCode: entry.pairingCode, status: "CONNECTING" });
  }

  entry.pairingCode = null;
  entry.status = "CONNECTING";

  try {
    await startSessionSocket(phone, { pairing: true, freshAuth: true, force: true });
    res.json({ ok: true, phone, pairingCode: entry.pairingCode, status: entry.status });
  } catch (err) {
    entry.status = "ERROR";
    addLog("error", `[${phone}] Pairing error: ${err.message}`);
    res.status(500).json({ ok: false, error: err.message });
  }
});

app.post("/api/sessions/select", (req, res) => {
  const body = req.body || {};
  const phone = String(body.phone || "").replace(/\D/g, "");
  if (!sessions.has(phone)) return res.status(404).json({ ok: false, error: "Session not found" });
  activeSessionPhone = phone;
  res.json({ ok: true, activePhone: activeSessionPhone });
});

app.post("/api/upload-txt", upload.single("file"), (req, res) => {
  if (!req.file) return res.status(400).json({ ok: false, error: "No file uploaded" });
  const raw = fs.readFileSync(req.file.path, "utf8");
  fs.unlinkSync(req.file.path);
  const lines = raw.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  res.json({ ok: true, count: lines.length, lines });
});

app.post("/api/upload-messages-txt", upload.single("file"), (req, res) => {
  if (!req.file) return res.status(400).json({ ok: false, error: "No file uploaded" });
  const raw = fs.readFileSync(req.file.path, "utf8");
  fs.unlinkSync(req.file.path);
  const lines = raw.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  res.json({ ok: true, count: lines.length, lines });
});

app.post("/api/upload-image", upload.single("image"), (req, res) => {
  if (!req.file) return res.status(400).json({ ok: false, error: "No image uploaded" });
  cleanupStorage(true);
  const ext = path.extname(req.file.originalname || ".jpg") || ".jpg";
  const finalName = `${Date.now()}${ext}`;
  const dest = path.join(UPLOAD_DIR, finalName);
  moveFileSafely(req.file.path, dest);
  res.json({ ok: true, fileName: finalName, path: dest, url: `/uploads/${finalName}` });
});

app.post("/api/upload", upload.single("file"), (req, res) => {
  if (!req.file) return res.status(400).json({ ok: false, error: "No file uploaded" });
  cleanupStorage(true);
  const ext = path.extname(req.file.originalname || ".bin") || ".bin";
  const finalName = `${Date.now()}${ext}`;
  const dest = path.join(UPLOAD_DIR, finalName);
  moveFileSafely(req.file.path, dest);
  res.json({ ok: true, fileName: finalName, path: dest, url: `/uploads/${finalName}` });
});

app.post("/api/stop-task", (req, res) => {
  const body = req.body || {};
  const taskId = String(body.taskId || "").trim();
  const ctrl = activeTasks.get(taskId);
  if (!ctrl) return res.status(404).json({ ok: false, error: "Task not found or already stopped" });
  ctrl.stop = true;
  res.json({ ok: true, taskId });
});

app.post("/api/send-nonstop", async (req, res) => {
  if (guardState.globalSmsPaused) {
    return res.status(423).json({ ok: false, error: "Global SMS Kill-Switch is PAUSED" });
  }
  const body = req.body || {};
  const sess = pickSession(body.sessionPhone);
  if (!sess || !sess.sock || sess.status !== "CONNECTED") {
    return res.status(400).json({ ok: false, error: "Selected WhatsApp session not connected" });
  }

  const targetType = String(body.targetType || "single");
  const rawTarget = String(body.target || "").trim();
  const targetJid = targetType === "group"
    ? normalizeGroupJid(rawTarget)
    : await resolveRecipientJid(sess.sock, rawTarget);

  if (!targetJid) {
    return res.status(400).json({ ok: false, error: "Invalid target number or @g.us group JID" });
  }
  if (guardState.blockedTargets.has(normTargetKey(targetJid)) || guardState.blockedTargets.has(normTargetKey(rawTarget))) {
    return res.status(403).json({ ok: false, error: "Target is blocked by Kill-Switch" });
  }

  const prefix = String(body.prefix || "").trim();
  const suffix = String(body.suffix || "").trim();
  const mentions = parseMentions(body.mentions);
  const delaySec = Math.max(3, Number(body.delaySec || 5));
  const repeatCount = Math.max(1, Math.min(500, Number(body.repeatCount || 1)));
  const imageUrl = String(body.imageUrl || "").trim();
  const imageFile = imageUrl ? path.join(UPLOAD_DIR, path.basename(imageUrl)) : "";

  const lines = (Array.isArray(body.messages)
    ? body.messages
    : String(body.messages || "").split(/\r?\n/)
  ).map((l) => l.trim()).filter(Boolean);

  if (!lines.length && !imageFile) {
    return res.status(400).json({ ok: false, error: "Messages (.txt / lines) or image required" });
  }
  const queueLines = lines.length ? lines : [""];

  const taskId = `nonstop-${Date.now()}`;
  const ctrl = { stop: false };
  activeTasks.set(taskId, ctrl);

  const task = {
    id: taskId,
    sessionPhone: sess.phone,
    target: targetJid,
    lines: queueLines.length,
    repeatCount,
    delaySec,
    sent: 0,
    failed: 0,
    running: true
  };
  state.tasks.unshift(task);
  res.json({ ok: true, taskId });

  (async () => {
    let consecutiveErrors = 0;
    const cachedImageBuf = imageFile && fs.existsSync(imageFile) ? fs.readFileSync(imageFile) : null;
    for (let r = 0; r < repeatCount && !ctrl.stop; r++) {
      for (const line of queueLines) {
        if (ctrl.stop || guardState.globalSmsPaused) break;
        const text = buildFormattedMessage(line, prefix, suffix);
        const payload = cachedImageBuf
          ? { image: cachedImageBuf, caption: text || undefined, mentions: mentions.length ? mentions : undefined }
          : { text, mentions: mentions.length ? mentions : undefined };
        try {
          await sess.sock.sendMessage(targetJid, payload);
          if (payload.image) state.stats.images += 1;
          state.stats.sent += 1;
          task.sent += 1;
          consecutiveErrors = 0;
          addLog("info", `[${sess.phone}] Sent to ${targetJid} (${r + 1}/${repeatCount})`);
        } catch (err) {
          const detail = formatSendError(err);
          state.stats.failed += 1;
          task.failed += 1;
          consecutiveErrors += 1;
          addLog("error", `[${sess.phone}] Failed ${targetJid}: ${detail}`);
          if (isDeadSocketError(detail)) {
            sess.status = "DISCONNECTED";
            addLog("warn", `[${sess.phone}] Socket looks dead; stopping task & reconnecting.`);
            ctrl.stop = true;
            setTimeout(() => startSessionSocket(sess.phone, { pairing: false, freshAuth: false }), 2500);
          } else if (consecutiveErrors >= 3) {
            addLog("warn", `[${sess.phone}] 3 consecutive errors; stopping task ${taskId}.`);
            ctrl.stop = true;
          }
        }
        if (!ctrl.stop) await sleep(delaySec * 1000);
      }
    }
    task.running = false;
    activeTasks.delete(taskId);
    addLog("info", `Task ${taskId} stopped/finished`);
  })();
});

app.post("/api/send-bulk", async (req, res) => {
  if (guardState.globalSmsPaused) {
    return res.status(423).json({ ok: false, error: "Global SMS Kill-Switch is PAUSED" });
  }
  const body = req.body || {};
  const sess = pickSession(body.sessionPhone);
  if (!sess || !sess.sock || sess.status !== "CONNECTED") {
    return res.status(400).json({ ok: false, error: "Selected WhatsApp session not connected" });
  }

  const targetsRaw = Array.isArray(body.targets)
    ? body.targets
    : String(body.targets || "").split(/[\n,]+/);
  const targets = targetsRaw
    .map(normalizeJid)
    .filter((jid) => jid && !guardState.blockedTargets.has(normTargetKey(jid)));
  const message = String(body.message || "").trim();
  const delaySec = Math.max(3, Number(body.delaySec || 4));
  const repeatCount = Math.max(1, Math.min(500, Number(body.repeatCount || 1)));
  const imageUrl = String(body.imageUrl || "").trim();
  const imageFile = imageUrl ? path.join(UPLOAD_DIR, path.basename(imageUrl)) : "";

  if (!targets.length) return res.status(400).json({ ok: false, error: "No valid target numbers/groups" });
  if (!message && !imageFile) return res.status(400).json({ ok: false, error: "Message or image required" });

  const taskId = `task-${Date.now()}`;
  const ctrl = { stop: false };
  activeTasks.set(taskId, ctrl);
  const task = { id: taskId, sessionPhone: sess.phone, targets: targets.length, repeatCount, delaySec, sent: 0, failed: 0, running: true };
  state.tasks.unshift(task);
  res.json({ ok: true, taskId });

  (async () => {
    let consecutiveErrors = 0;
    const cachedImageBuf = imageFile && fs.existsSync(imageFile) ? fs.readFileSync(imageFile) : null;
    for (let r = 0; r < repeatCount && !ctrl.stop; r++) {
      for (const jid of targets) {
        if (ctrl.stop || guardState.globalSmsPaused) break;
        try {
          if (cachedImageBuf) {
            await sess.sock.sendMessage(jid, { image: cachedImageBuf, caption: message || undefined });
            state.stats.images += 1;
          } else {
            await sess.sock.sendMessage(jid, { text: message });
          }
          state.stats.sent += 1;
          task.sent += 1;
          consecutiveErrors = 0;
          addLog("info", `[${sess.phone}] Sent to ${jid} (${r + 1}/${repeatCount})`);
        } catch (err) {
          state.stats.failed += 1;
          task.failed += 1;
          consecutiveErrors += 1;
          const detail = formatSendError(err);
          addLog("error", `[${sess.phone}] Failed ${jid}: ${detail}`);
          if (isDeadSocketError(detail)) {
            sess.status = "DISCONNECTED";
            ctrl.stop = true;
            setTimeout(() => startSessionSocket(sess.phone, { pairing: false, freshAuth: false }), 2500);
          } else if (consecutiveErrors >= 3) {
            ctrl.stop = true;
          }
        }
        if (!ctrl.stop) await sleep(delaySec * 1000);
      }
    }
    task.running = false;
    activeTasks.delete(taskId);
    addLog("info", `Task ${taskId} finished`);
  })();
});

app.post("/api/adv/group-name", async (req, res) => {
  try {
    const { groupJid, name, phone } = req.body || {};
    const sock = getAdvSock(phone);
    if (!sock) return res.status(400).json({ ok: false, error: "No connected socket" });
    const out = await changeGroupName(sock, groupJid, name);
    res.json(out);
  } catch (e) {
    res.status(500).json({ ok: false, error: e?.message || String(e) });
  }
});

app.post("/api/adv/group-name-multi", async (req, res) => {
  try {
    const { phone, items = [], delayMs = 1500 } = req.body || {};
    const sock = getAdvSock(phone);
    if (!sock) return res.status(400).json({ ok: false, error: "No connected socket" });
    const results = [];
    for (let i = 0; i < items.length; i++) {
      const { groupJid, name } = items[i] || {};
      try {
        const out = await changeGroupName(sock, groupJid, name, 0);
        results.push({ groupJid, ok: true, out });
      } catch (e) {
        results.push({ groupJid, ok: false, error: e.message });
      }
      if (i < items.length - 1 && delayMs > 0) await ADV_SLEEP(delayMs);
    }
    res.json({ ok: true, results });
  } catch (e) {
    res.status(500).json({ ok: false, error: e.message });
  }
});

app.post("/api/adv/group-dp-single", async (req, res) => {
  try {
    const { groupJid, imageUrl, phone } = req.body || {};
    const sock = getAdvSock(phone);
    if (!sock) return res.status(400).json({ ok: false, error: "No connected socket" });
    const out = await updateGroupPhotoSingle(sock, groupJid, imageUrl);
    res.json(out);
  } catch (e) {
    res.status(500).json({ ok: false, error: e?.message || String(e) });
  }
});

app.post("/api/adv/group-dp-multi", async (req, res) => {
  try {
    const { groupJids = [], imageUrl, delayMs = 1500, phone } = req.body || {};
    const sock = getAdvSock(phone);
    if (!sock) return res.status(400).json({ ok: false, error: "No connected socket" });
    const out = await updateGroupPhotoMulti(sock, groupJids, imageUrl, delayMs);
    res.json({ ok: true, results: out });
  } catch (e) {
    res.status(500).json({ ok: false, error: e?.message || String(e) });
  }
});

app.post("/api/adv/anti-delete-sms", (req, res) => {
  const { jid = "", message = "", enabled = true } = req.body || {};
  antiDeleteSmsConfig.set(jid || "*", { message, enabled: Boolean(enabled) });
  res.json({ ok: true, jid: jid || "*", enabled: Boolean(enabled) });
});

app.post("/api/spam-report", async (req, res) => {
  const body = req.body || {};
  const sess = pickSession(body.sessionPhone);
  if (!sess || !sess.sock || sess.status !== "CONNECTED") {
    return res.status(400).json({ ok: false, error: "Selected WhatsApp session not connected" });
  }
  const jid = normalizeJid(body.target);
  const count = Math.max(1, Math.min(50, Number(body.count || 3)));
  const delaySec = Math.max(1, Number(body.delaySec || 1));
  if (!jid) return res.status(400).json({ ok: false, error: "Invalid target" });

  let okCount = 0;
  for (let i = 0; i < count; i++) {
    addLog("warn", `[${sess.phone}] Report/spam log marker ${i + 1}/${count} for ${jid}`);
    state.stats.reports += 1;
    okCount += 1;
    await sleep(delaySec * 1000);
  }
  res.json({ ok: true, processed: okCount, target: jid, note: "Logged only (no native Baileys report API)" });
});

app.get("/api/groups", async (req, res) => {
  const sess = pickSession(req.query?.sessionPhone);
  if (!sess || !sess.sock || sess.status !== "CONNECTED") {
    return res.status(400).json({ ok: false, error: "Selected WhatsApp session not connected" });
  }
  try {
    let groups = await sess.sock.groupFetchAllParticipating();
    if (!groups || !Object.keys(groups).length) {
      await sleep(1500);
      groups = await sess.sock.groupFetchAllParticipating();
    }
    const list = Object.values(groups || {}).map((g) => {
      groupCache.set(g.id, g);
      return {
        id: g.id,
        subject: g.subject,
        participants: g.participants?.length || 0
      };
    });
    res.json({ ok: true, sessionPhone: sess.phone, groups: list });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

app.post("/api/group-rename", async (req, res) => {
  const body = req.body || {};
  const sess = pickSession(body.sessionPhone);
  if (!sess || !sess.sock || sess.status !== "CONNECTED") {
    return res.status(400).json({ ok: false, error: "Selected WhatsApp session not connected" });
  }
  const jid = normalizeGroupJid(body.groupId);
  const name = String(body.name || "").trim();
  if (!jid || !name) return res.status(400).json({ ok: false, error: "Valid @g.us Group ID & name required" });

  try {
    await sess.sock.groupUpdateSubject(jid, name);
    addLog("info", `[${sess.phone}] Renamed group ${jid} -> ${name}`);
    res.json({ ok: true });
  } catch (err) {
    addLog("error", `[${sess.phone}] Rename failed: ${err.message}`);
    res.status(500).json({ ok: false, error: err.message });
  }
});

app.post("/api/profile-rename", async (req, res) => {
  const body = req.body || {};
  const sess = pickSession(body.sessionPhone);
  if (!sess || !sess.sock || sess.status !== "CONNECTED") {
    return res.status(400).json({ ok: false, error: "Selected WhatsApp session not connected" });
  }
  const name = String(body.name || "").trim();
  if (!name) return res.status(400).json({ ok: false, error: "Profile name required" });
  try {
    await sess.sock.updateProfileName(name);
    addLog("info", `[${sess.phone}] Updated profile name -> ${name}`);
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

app.post("/api/logs/clear", (req, res) => {
  state.logs = [];
  res.json({ ok: true });
});

app.get(["/", "/dashboard"], (req, res) => {
  try {
    const html = fs.readFileSync(PANEL_HTML_PATH, "utf8");
    res.type("html").send(html);
  } catch (err) {
    res.status(500).type("text/plain").send(`Panel load error: ${err.message}`);
  }
});

process.on("uncaughtException", (err) => {
  addLog("error", `uncaughtException: ${err.message}`);
});

process.on("unhandledRejection", (reason) => {
  addLog("error", `unhandledRejection: ${reason?.message || String(reason)}`);
});

cleanupStorage(true);
setInterval(() => cleanupStorage(true), 10 * 60 * 1000);

if (KEEP_ALIVE_URL && typeof fetch === "function") {
  setInterval(async () => {
    try {
      const target = `${KEEP_ALIVE_URL.replace(/\/+$/, "")}/health`;
      const opts = typeof AbortSignal?.timeout === "function"
        ? { signal: AbortSignal.timeout(8000) }
        : {};
      await fetch(target, opts);
    } catch (_) {}
  }, 4 * 60 * 1000);
}

app.listen(PORT, async () => {
  addLog("info", `Panel listening on port ${PORT}`);
  await initDb();
  await loadSavedSessionsOnBoot();
});
