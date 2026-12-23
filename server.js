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
const FB_ENC_KEY = (process.env.FB_ENC_KEY || SESSION_SIGN_KEY).trim();
const KEEP_ALIVE_URL = (
  process.env.KEEP_ALIVE_URL ||
  process.env.RENDER_EXTERNAL_URL ||
  ""
).trim();

const MAX_UPLOAD_BYTES = Math.max(20, Number(process.env.MAX_UPLOAD_MB || 80)) * 1024 * 1024;
const MAX_FILE_AGE_MS = Math.max(1, Number(process.env.UPLOAD_MAX_AGE_HOURS || 6)) * 60 * 60 * 1000;
const WATCHDOG_ENABLED = String(process.env.WATCHDOG_ENABLED || "false").toLowerCase() === "true";
const MAX_RAM_MB = Math.max(256, Number(process.env.MAX_RAM_MB || 1000));
const WATCHDOG_HANG_MS = Math.max(60000, Number(process.env.WATCHDOG_HANG_MS || 120000));

const BASE_AUTH_DIR = path.join(__dirname, "auth_sessions");
const LEGACY_AUTH_DIR = path.join(__dirname, "auth_session");
const UPLOAD_DIR = path.join(__dirname, "uploads");
const PUBLIC_DIR = path.join(__dirname, "public");
const APPROVAL_FILE = path.join(__dirname, "users_approval.json");
const REGISTRY_FILE = path.join(__dirname, "sessions_registry.json");
const TASKS_BACKUP_FILE = path.join(__dirname, "tasks_backup.json");
const PANEL_HTML_PATH = path.join(__dirname, "panel.html");

fs.mkdirSync(BASE_AUTH_DIR, { recursive: true });
fs.mkdirSync(UPLOAD_DIR, { recursive: true });
fs.mkdirSync(PUBLIC_DIR, { recursive: true });

app.use(express.json({ limit: "25mb" }));
app.use(express.urlencoded({ extended: true }));
app.use("/uploads", express.static(UPLOAD_DIR));
app.use("/public", express.static(PUBLIC_DIR));

const sessions = new Map();
const fbClients = new Map();
const msgRetryCache = new Map();
const groupCache = new Map();
const activeTasks = new Map();
const antiDeleteSmsConfig = new Map();
let activeSessionPhone = null;
let socketQueue = Promise.resolve();
let lastHeartbeat = Date.now();

const guardState = {
  rrIndex: 0,
  busyCounts: new Map(),
  globalSmsPaused: false,
  blockedTargets: new Set(),
  mutedSenders: new Set(),
  quarantine: []
};

function touchHeartbeat() {
  lastHeartbeat = Date.now();
}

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
  return { numbers: [], manualDeleted: [], owners: {} };
}

function saveRegistry(data) {
  try {
    fs.writeFileSync(REGISTRY_FILE, JSON.stringify(data, null, 2));
  } catch (_) {}
}

function registerSessionNumber(phone, ownerKey = null) {
  const clean = String(phone || "").replace(/\D/g, "");
  if (!clean || clean === "legacy") return;
  const reg = loadRegistry();
  reg.manualDeleted = (reg.manualDeleted || []).filter((x) => x !== clean);
  if (!Array.isArray(reg.numbers)) reg.numbers = [];
  if (!reg.numbers.includes(clean)) reg.numbers.push(clean);
  if (!reg.owners || typeof reg.owners !== "object") reg.owners = {};
  if (ownerKey && !reg.owners[clean]) reg.owners[clean] = ownerKey;
  saveRegistry(reg);
}

function getSessionOwner(phone) {
  const clean = String(phone || "").replace(/\D/g, "");
  const entry = sessions.get(clean);
  if (entry?.owner) return entry.owner;
  const reg = loadRegistry();
  return reg.owners?.[clean] || "ADMIN";
}

function isManuallyDeleted(phone) {
  const clean = String(phone || "").replace(/\D/g, "");
  const reg = loadRegistry();
  return Array.isArray(reg.manualDeleted) && reg.manualDeleted.includes(clean);
}

// ---------------- MONGODB PERSISTENT BACKUP ----------------
let dbCol = null;
let tasksCol = null;
let configCol = null;
let fbCol = null;

function isPlaceholderMongoUri(uri) {
  const s = String(uri || "").trim();
  if (!s) return true;
  if (s.includes("<cluster>") || s.includes("<username>") || s.includes("<password>") || s.includes("YOUR_")) {
    return true;
  }
  return !/^mongodb(\+srv)?:\/\//i.test(s);
}

async function initDb() {
  if (isPlaceholderMongoUri(MONGO_URI)) {
    console.log("[DB] Placeholder or missing MONGO_URI detected, using local disk");
    return;
  }
  try {
    const client = new MongoClient(MONGO_URI, {
      serverSelectionTimeoutMS: 12000,
      connectTimeoutMS: 12000,
      retryWrites: true,
      tls: true,
      tlsAllowInvalidCertificates: false
    });
    await client.connect();
    const db = client.db("aashiq_hatela");
    dbCol = db.collection("wa_sessions");
    tasksCol = db.collection("persistent_tasks");
    configCol = db.collection("bot_config");
    fbCol = db.collection("fb_e2ee_sessions");
    console.log("[DB] MongoDB connected for persistent auth + tasks + fb_e2ee");
  } catch (e) {
    console.error("[DB] Connect failed, using local disk:", e.message);
  }
}

async function backupAuthToDb(phone, authDir, ownerKey = null) {
  if (!dbCol || !phone || phone === "legacy" || !fs.existsSync(authDir)) return;
  try {
    const files = {};
    for (const f of fs.readdirSync(authDir)) {
      const full = path.join(authDir, f);
      if (fs.statSync(full).isFile()) files[f] = fs.readFileSync(full, "utf8");
    }
    if (!Object.keys(files).length) return;
    const owner = ownerKey || getSessionOwner(phone);
    await dbCol.updateOne({ phone }, { $set: { phone, owner, files, updatedAt: new Date() } }, { upsert: true });
  } catch (e) {
    console.error("[DB] Push error:", e.message);
  }
}

async function restoreAuthFromDb(phone, authDir) {
  if (!dbCol || !phone || phone === "legacy") return;
  try {
    const doc = await dbCol.findOne({ phone });
    if (doc?.owner) {
      const entry = ensureSessionEntry(phone, doc.owner);
      if (!entry.owner) entry.owner = doc.owner;
    }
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

function readLocalTasksBackup() {
  try {
    if (fs.existsSync(TASKS_BACKUP_FILE)) {
      const arr = JSON.parse(fs.readFileSync(TASKS_BACKUP_FILE, "utf8"));
      return Array.isArray(arr) ? arr : [];
    }
  } catch (_) {}
  return [];
}

function writeLocalTasksBackup(tasks) {
  try {
    fs.writeFileSync(TASKS_BACKUP_FILE, JSON.stringify(tasks.slice(0, 50), null, 2));
  } catch (_) {}
}

async function persistTaskSpec(spec) {
  const local = readLocalTasksBackup().filter((t) => t.id !== spec.id);
  if (spec.running) local.unshift(spec);
  writeLocalTasksBackup(local);

  if (tasksCol) {
    try {
      if (spec.running) {
        await tasksCol.updateOne({ id: spec.id }, { $set: spec }, { upsert: true });
      } else {
        await tasksCol.updateOne({ id: spec.id }, { $set: { running: false, stoppedAt: new Date() } });
      }
    } catch (_) {}
  }
}

async function loadPersistentTasks() {
  const map = new Map();
  for (const t of readLocalTasksBackup()) {
    if (t.running) map.set(t.id, t);
  }
  if (tasksCol) {
    try {
      const docs = await tasksCol.find({ running: true }).toArray();
      for (const d of docs) map.set(d.id, d);
    } catch (_) {}
  }
  return Array.from(map.values());
}

async function saveAntiDeleteConfig(jid, cfg) {
  if (!configCol) return;
  try {
    await configCol.updateOne(
      { _id: "anti_delete_sms" },
      { $set: { [`map.${jid}`]: cfg, updatedAt: new Date() } },
      { upsert: true }
    );
  } catch (_) {}
}

async function loadAntiDeleteConfig() {
  if (!configCol) return;
  try {
    const doc = await configCol.findOne({ _id: "anti_delete_sms" });
    if (doc?.map) {
      for (const [k, v] of Object.entries(doc.map)) {
        antiDeleteSmsConfig.set(k, v);
      }
    }
  } catch (_) {}
}

// ---------------- FB E2EE ENCRYPTION & HELPERS ----------------
function getFbKey() {
  return crypto.createHash("sha256").update(String(FB_ENC_KEY)).digest();
}

function encryptFbSecret(plain) {
  const key = getFbKey();
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv("aes-256-gcm", key, iv);
  const enc = Buffer.concat([cipher.update(String(plain), "utf8"), cipher.final()]);
  const tag = cipher.getAuthTag();
  return `${iv.toString("hex")}:${tag.toString("hex")}:${enc.toString("hex")}`;
}

function decryptFbSecret(payload) {
  if (!payload) return null;
  const [ivHex, tagHex, dataHex] = String(payload).split(":");
  if (!ivHex || !tagHex || !dataHex) throw new Error("Invalid encrypted FB secret");
  const key = getFbKey();
  const decipher = crypto.createDecipheriv("aes-256-gcm", key, Buffer.from(ivHex, "hex"));
  decipher.setAuthTag(Buffer.from(tagHex, "hex"));
  const dec = Buffer.concat([decipher.update(Buffer.from(dataHex, "hex")), decipher.final()]);
  return dec.toString("utf8");
}

function parseFbCookies(input) {
  if (Array.isArray(input)) return input;
  const str = String(input || "").trim();
  if (!str) throw new Error("Cookies required");
  if (str.startsWith("[")) {
    const parsed = JSON.parse(str);
    if (!Array.isArray(parsed) || !parsed.length) throw new Error("Invalid JSON appState");
    return parsed;
  }
  const cookies = str
    .split(";")
    .map((p) => p.trim())
    .filter(Boolean)
    .map((pair) => {
      const idx = pair.indexOf("=");
      if (idx === -1) return null;
      return {
        key: pair.slice(0, idx).trim(),
        value: pair.slice(idx + 1).trim(),
        domain: ".facebook.com",
        path: "/"
      };
    })
    .filter(Boolean);
  if (!cookies.some((c) => c.key === "c_user") || !cookies.some((c) => c.key === "xs")) {
    throw new Error("Cookies must contain c_user and xs");
  }
  return cookies;
}

const localFbSessions = new Map(); // fallback if MongoDB not connected

async function saveFbSessionDoc(doc) {
  localFbSessions.set(doc.id, doc);
  if (fbCol) {
    await fbCol.updateOne({ id: doc.id }, { $set: doc }, { upsert: true });
  }
}

async function getFbSessionDoc(id) {
  if (fbCol) {
    const doc = await fbCol.findOne({ id });
    if (doc) return doc;
  }
  return localFbSessions.get(id) || null;
}

async function listFbSessionDocs(filter) {
  if (fbCol) {
    return await fbCol.find(filter).sort({ updatedAt: -1 }).toArray();
  }
  return Array.from(localFbSessions.values()).filter((d) => {
    if (filter.owner && d.owner !== filter.owner) return false;
    return true;
  });
}

async function connectFbSession(doc, rawSecret) {
  if (doc.authType === "token") {
    const token = String(rawSecret || "").trim();
    if (!token) throw new Error("Access token required");
    const res = await fetch(`https://graph.facebook.com/v21.0/me?fields=id,name&access_token=${encodeURIComponent(token)}`);
    const data = await res.json();
    if (!res.ok || data.error) throw new Error(data?.error?.message || "Invalid FB token");
    fbClients.set(doc.id, { type: "token", token, fbUserId: data.id, fbName: data.name });
    return { fbUserId: data.id, fbName: data.name };
  }
  if (doc.authType === "cookies") {
    const appState = parseFbCookies(rawSecret);
    const cUser = appState.find((c) => c.key === "c_user" || c.name === "c_user");
    const fbUserId = cUser ? String(cUser.value) : null;
    // Wire your FCA / E2EE cookie client login hook here
    const api = { appState, e2ee: doc.mode === "e2ee" };
    fbClients.set(doc.id, { type: "cookies", api, fbUserId, fbName: `Cookie_${fbUserId || "User"}` });
    return { fbUserId, fbName: `Cookie_${fbUserId || "User"}` };
  }
  throw new Error("Unsupported FB authType");
}

async function sendFbMessage(doc, { recipientId, message }) {
  let client = fbClients.get(doc.id);
  if (!client) {
    const secret = doc.authType === "token"
      ? decryptFbSecret(doc.accessTokenEnc)
      : decryptFbSecret(doc.cookiesEnc);
    await connectFbSession(doc, secret);
    client = fbClients.get(doc.id);
  }
  if (client.type === "token") {
    const res = await fetch(`https://graph.facebook.com/v21.0/me/messages?access_token=${encodeURIComponent(client.token)}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ recipient: { id: String(recipientId) }, message: { text: String(message) } })
    });
    const data = await res.json();
    if (!res.ok || data.error) throw new Error(data?.error?.message || "FB Graph send failed");
    return { transport: "graph_api", messageId: data.message_id || null };
  }
  if (typeof client.api?.sendMessage === "function") {
    return await client.api.sendMessage(message, recipientId);
  }
  throw new Error("FB cookie E2EE sender hook not wired yet");
}

// ---------------- SESSION & OWNERSHIP HELPERS ----------------
function ensureSessionEntry(phone, ownerKey = null) {
  const clean = String(phone || "").replace(/\D/g, "");
  if (!sessions.has(clean)) {
    const reg = loadRegistry();
    sessions.set(clean, {
      phone: clean,
      owner: ownerKey || reg.owners?.[clean] || "ADMIN",
      sock: null,
      status: "DISCONNECTED",
      pairingCode: null,
      starting: false,
      pairingMode: false,
      connectedAt: null,
      reconnectTimer: null
    });
  } else if (ownerKey && !sessions.get(clean).owner) {
    sessions.get(clean).owner = ownerKey;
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
    owner: s.owner || "ADMIN",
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
  touchHeartbeat();
  const connected = getConnectedSessions();
  const usedMb = Number((getUploadUsageBytes() / 1024 / 1024).toFixed(2));
  res.json({
    ok: true,
    status: connected.length ? "CONNECTED" : "DISCONNECTED",
    connectedCount: connected.length,
    uploadUsedMb: usedMb,
    uploadLimitMb: Number((MAX_UPLOAD_BYTES / 1024 / 1024).toFixed(0)),
    uptimeSec: Math.floor(process.uptime()),
    ramMb: Number((process.memoryUsage().rss / 1024 / 1024).toFixed(1)),
    activeTasks: activeTasks.size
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
    </defs>
    <rect width="900" height="520" fill="url(#g)"/>
    <text x="48" y="235" fill="#fdba74" font-size="54" font-weight="900" font-family="system-ui,sans-serif">AASHIQ BOT PANEL</text>
  </svg>`);
});

const upload = multer({
  dest: UPLOAD_DIR,
  limits: { fileSize: MAX_UPLOAD_BYTES }
});

function runUpload(fieldMiddleware) {
  return (req, res, next) => {
    fieldMiddleware(req, res, (err) => {
      if (!err) return next();
      addLog("error", `Upload middleware error: ${err.message}`);
      return res.status(400).json({ ok: false, error: err.message || "Upload failed" });
    });
  };
}

function loadApprovals() {
  try {
    if (fs.existsSync(APPROVAL_FILE)) return JSON.parse(fs.readFileSync(APPROVAL_FILE, "utf8"));
  } catch (_) {}
  return { users: {} };
}

function saveApprovals(data) {
  try {
    fs.writeFileSync(APPROVAL_FILE, JSON.stringify(data, null, 2));
  } catch (_) {}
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
  if (sess.role === "ADMIN") return { role: "ADMIN", phone: null, name: ADMIN_USER };
  if (sess.role === "USER" && sess.phone) {
    const entry = approvalStore.users?.[sess.phone];
    if (entry && entry.status === "APPROVED") return { role: "USER", phone: entry.phone, name: entry.name };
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

function getOwnerKey(req) {
  if (isAdminRequest(req)) return "ADMIN";
  const sess = getSessionInfo(req);
  if (sess.role === "USER" && sess.phone) return `USER:${sess.phone}`;
  return null;
}

function canAccessOwnerResource(req, resourceOwner) {
  if (isAdminRequest(req)) return true;
  const ownerKey = getOwnerKey(req);
  return Boolean(ownerKey && resourceOwner === ownerKey);
}

const state = {
  startedAt: Date.now(),
  stats: { sent: 0, images: 0, failed: 0, reports: 0 },
  tasks: [],
  logs: []
};

function addLog(level, message) {
  touchHeartbeat();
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
      const remaining = entries.filter((e) => !e.deleted).sort((a, b) => a.mtimeMs - b.mtimeMs);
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
    if (removed > 0) addLog("info", `Auto-cleaned ${removed} upload file(s).`);
  } catch (err) {
    addLog("warn", `Cleanup skipped: ${err.message}`);
  }
}

function normalizeJid(input) {
  const clean = String(input || "").trim();
  if (!clean) return "";
  if (clean.includes("@g.us") || clean.includes("@s.whatsapp.net") || clean.includes("@lid")) return clean;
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
  if (clean.endsWith("@g.us") || clean.endsWith("@lid")) return clean;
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

function getLiveTimestampTag() {
  const now = new Date();
  const day = now.toLocaleDateString("en-IN", { weekday: "long", timeZone: "Asia/Kolkata" });
  const date = now.toLocaleDateString("en-IN", {
    day: "2-digit",
    month: "2-digit",
    year: "numeric",
    timeZone: "Asia/Kolkata"
  });
  const time = now.toLocaleTimeString("en-IN", {
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hour12: true,
    timeZone: "Asia/Kolkata"
  });
  return `[${day}, ${date} | ${time}]`;
}

function buildFormattedMessage(line, prefix, suffix) {
  const stamp = getLiveTimestampTag();
  return [prefix, line, suffix, stamp].filter(Boolean).join(" ");
}

function parseMentions(input) {
  return String(input || "").split(/[\n,]+/).map(normalizeJid).filter(Boolean);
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
  if (entry.reconnectTimer) {
    clearTimeout(entry.reconnectTimer);
    entry.reconnectTimer = null;
  }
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
  if (clean && sessions.get(clean)?.sock && sessions.get(clean)?.status === "CONNECTED") return sessions.get(clean).sock;
  for (const v of sessions.values()) {
    if (v?.sock && v?.status === "CONNECTED") return v.sock;
  }
  return null;
}

async function waitForConnectedSession(preferredPhone, timeoutMs = 60000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    touchHeartbeat();
    const s = pickSession(preferredPhone) || getConnectedSessions()[0];
    if (s?.sock && s.status === "CONNECTED") return s;
    await sleep(1500);
  }
  return null;
}

async function changeGroupName(sock, groupJid, newSubject, delayMs = 800) {
  if (!sock || !groupJid || !newSubject) return { ok: false, error: "Missing params" };
  const subject = String(newSubject).trim().slice(0, 100);
  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      await sock.groupUpdateSubject(groupJid, subject);
      if (delayMs > 0) await ADV_SLEEP(delayMs);
      return { ok: true, groupJid, subject };
    } catch (e) {
      if (attempt === 3) throw e;
      await ADV_SLEEP(1200 * attempt);
    }
  }
}

function resolveImagePayload(imageInput) {
  if (Buffer.isBuffer(imageInput)) return imageInput;
  if (typeof imageInput === "string") {
    const filePath = path.join(UPLOAD_DIR, path.basename(imageInput));
    if (fs.existsSync(filePath)) return fs.readFileSync(filePath);
    return { url: imageInput };
  }
  return imageInput;
}

async function updateGroupPhotoSingle(sock, groupJid, imageInput) {
  if (!sock || !groupJid || !imageInput) return { ok: false, error: "Missing params" };
  const payload = resolveImagePayload(imageInput);
  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      await sock.updateProfilePicture(groupJid, payload);
      return { ok: true, groupJid };
    } catch (e) {
      if (attempt === 3) throw e;
      await ADV_SLEEP(1500 * attempt);
    }
  }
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
    const meta = groupCache.get(jid) || (await sock.groupMetadata(jid));
    if (meta) groupCache.set(jid, meta);
    const botId = (sock.user?.id || "").split(":")[0] + "@s.whatsapp.net";
    const bot = meta?.participants?.find((p) => p.id === botId);
    if (!bot?.admin) return;

    const sender = msg.key.participant || jid;
    const senderInfo = meta?.participants?.find((p) => p.id === sender);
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
      try {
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
        const revokeKey = m?.message?.protocolMessage?.key;
        const isRevoke = Boolean(m?.message?.protocolMessage?.type === 0 || m?.messageStubType === 68);
        if (jid && isRevoke && !guardState.globalSmsPaused) {
          const cfg = antiDeleteSmsConfig.get(jid) || antiDeleteSmsConfig.get("*");
          if (cfg?.enabled && cfg.message) {
            const targetId = revokeKey?.remoteJid || jid;
            await sock.sendMessage(targetId, { text: cfg.message }).catch(() => {});
          }
        }
      } catch (_) {}
    }
  });
}

app.use("/api", (req, res, next) => {
  if (
    req.path === "/auth/request" ||
    req.path === "/auth/status" ||
    req.path === "/auth/enter" ||
    req.path === "/auth/logout" ||
    req.path === "/admin/login"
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

  return res.status(403).json({ ok: false, error: "Approval required." });
});

async function startSessionSocket(phone, { pairing = false, freshAuth = false, force = false, ownerKey = null } = {}) {
  const cleanPhone = String(phone || "").replace(/\D/g, "");
  if (!cleanPhone || cleanPhone.length < 6) return null;
  if (!force && !pairing && isManuallyDeleted(cleanPhone)) return null;

  const entry = ensureSessionEntry(cleanPhone, ownerKey);
  if (entry.starting && !pairing) return entry;

  return enqueueSocket(async () => {
    entry.starting = true;
    try {
      closeSessionSocket(entry);
      const authDir = getSessionDir(cleanPhone);

      if (freshAuth) fs.rmSync(authDir, { recursive: true, force: true });
      fs.mkdirSync(authDir, { recursive: true });
      if (!freshAuth) await restoreAuthFromDb(cleanPhone, authDir);
      if (cleanPhone !== "legacy") registerSessionNumber(cleanPhone, ownerKey || entry.owner);

      const { state: authState, saveCreds } = await useMultiFileAuthState(authDir);
      const { version } = await fetchLatestBaileysVersion();
      const logger = pino({ level: "silent" });

      entry.status = "CONNECTING";
      entry.pairingMode = Boolean(pairing);
      entry.pairingCode = null;
      addLog("info", `[${cleanPhone}] Starting Baileys v${version.join(".")}...`);

      const sock = makeWASocket({
        version,
        auth: {
          creds: authState.creds,
          keys: makeCacheableSignalKeyStore(authState.keys, logger)
        },
        logger,
        printQRInTerminal: false,
        browser: ["Ubuntu", "Chrome", "20.0.04"],
        connectTimeoutMs: 60000,
        defaultQueryTimeoutMs: 60000,
        keepAliveIntervalMs: 25000,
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
        try {
          await saveCreds();
          if (!entry.pairingMode && entry.status === "CONNECTED") {
            await backupAuthToDb(cleanPhone, authDir, entry.owner);
          }
        } catch (_) {}
      });
      attachAutoDelete(sock);

      sock.ev.on("connection.update", async (update) => {
        if (entry.sock !== sock) return;
        const { connection, lastDisconnect } = update;
        if (connection === "open") {
          entry.status = "CONNECTED";
          entry.pairingCode = null;
          entry.pairingMode = false;
          entry.connectedAt = Date.now();
          activeSessionPhone = cleanPhone;
          await backupAuthToDb(cleanPhone, authDir, entry.owner);
          addLog("info", `[${cleanPhone}] WhatsApp connected.`);
        } else if (connection === "close") {
          entry.status = "DISCONNECTED";
          if (isManuallyDeleted(cleanPhone)) return;
          const code = lastDisconnect?.error?.output?.statusCode;
          addLog("warn", `[${cleanPhone}] Closed (code: ${code || "unknown"})`);

          if (code === DisconnectReason.loggedOut || code === 401) {
            entry.pairingCode = null;
            entry.pairingMode = false;
            try {
              fs.rmSync(authDir, { recursive: true, force: true });
            } catch (_) {}
            await removeAuthFromDb(cleanPhone);
            addLog("error", `[${cleanPhone}] Logged out (401). Auth cleared — Pair again manually.`);
            return;
          }

          if (entry.pairingMode && code !== 515) {
            entry.pairingMode = false;
            return;
          }

          entry.pairingMode = false;
          if (entry.reconnectTimer) clearTimeout(entry.reconnectTimer);
          entry.reconnectTimer = setTimeout(() => {
            entry.reconnectTimer = null;
            if (!entry.starting && entry.status !== "CONNECTED") {
              startSessionSocket(cleanPhone, { pairing: false, freshAuth: false, ownerKey: entry.owner });
            }
          }, 4000);
        }
      });

      if (pairing && !authState.creds.registered) {
        await sleep(3500);
        if (entry.sock === sock) {
          const code = await sock.requestPairingCode(cleanPhone);
          entry.pairingCode = String(code || "").replace(/[^A-Z0-9]/gi, "").trim() || null;
          addLog("info", `[${cleanPhone}] Pairing code: ${entry.pairingCode}`);
        }
      }

      return entry;
    } catch (err) {
      entry.status = "ERROR";
      entry.pairingMode = false;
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

    if (fs.existsSync(LEGACY_AUTH_DIR) && fs.existsSync(path.join(LEGACY_AUTH_DIR, "creds.json"))) {
      const legacyDest = getSessionDir("legacy");
      if (!fs.existsSync(legacyDest)) fs.cpSync(LEGACY_AUTH_DIR, legacyDest, { recursive: true });
      candidates.add("legacy");
    }

    for (const dir of fs.readdirSync(BASE_AUTH_DIR)) {
      if (!dir.startsWith("session_")) continue;
      const phone = dir.replace("session_", "").replace(/\D/g, "");
      if (phone && phone !== "legacy" && fs.existsSync(path.join(BASE_AUTH_DIR, dir, "creds.json"))) {
        candidates.add(phone);
      }
    }

    if (dbCol) {
      try {
        const docs = await dbCol.find({}, { projection: { phone: 1, owner: 1 } }).toArray();
        for (const d of docs) {
          const p = String(d.phone || "").replace(/\D/g, "");
          if (p) {
            candidates.add(p);
            ensureSessionEntry(p, d.owner || "ADMIN");
          }
        }
      } catch (_) {}
    }

    const list = Array.from(candidates).filter((p) => p && !isManuallyDeleted(p));
    await Promise.allSettled(
      list.map((phone) => {
        const owner = reg.owners?.[phone] || "ADMIN";
        ensureSessionEntry(phone, owner);
        return startSessionSocket(phone, { pairing: false, freshAuth: false, ownerKey: owner });
      })
    );
  } catch (err) {
    addLog("warn", `Session boot scan warning: ${err.message}`);
  }
}

async function runNonstopWorker(spec, ctrl) {
  const isInfinite = Boolean(spec.infinite) || Number(spec.repeatCount) <= 0;
  const maxRepeats = isInfinite ? Infinity : Math.max(1, Number(spec.repeatCount || 1));

  const taskView = {
    id: spec.id,
    owner: spec.owner || "ADMIN",
    type: "nonstop",
    sessionPhone: spec.sessionPhone,
    target: spec.targetJid,
    imageUrl: spec.imageUrl || "",
    lines: spec.queueLines.length,
    repeatCount: isInfinite ? "INF" : maxRepeats,
    delaySec: spec.delaySec,
    sent: 0,
    failed: 0,
    running: true
  };
  state.tasks.unshift(taskView);
  activeTasks.set(spec.id, ctrl);
  await persistTaskSpec({ ...spec, infinite: isInfinite, running: true });

  const imageFile = spec.imageUrl ? path.join(UPLOAD_DIR, path.basename(spec.imageUrl)) : "";
  const cachedImageBuf = imageFile && fs.existsSync(imageFile) ? fs.readFileSync(imageFile) : null;

  for (let r = 0; r < maxRepeats && !ctrl.stop; r++) {
    for (const line of spec.queueLines) {
      if (ctrl.stop) break;
      if (guardState.globalSmsPaused) {
        await sleep(2000);
        continue;
      }

      const sess = await waitForConnectedSession(spec.sessionPhone, 60000);
      if (!sess?.sock) {
        addLog("warn", `[${spec.id}] Waiting for WhatsApp session...`);
        await sleep(3000);
        continue;
      }

      const text = buildFormattedMessage(line, spec.prefix, spec.suffix);
      const payload = cachedImageBuf
        ? { image: cachedImageBuf, caption: text || undefined, mentions: spec.mentions?.length ? spec.mentions : undefined }
        : { text, mentions: spec.mentions?.length ? spec.mentions : undefined };

      try {
        await sess.sock.sendMessage(spec.targetJid, payload);
        if (payload.image) state.stats.images += 1;
        state.stats.sent += 1;
        taskView.sent += 1;
        addLog("info", `[${sess.phone}] Sent to ${spec.targetJid} (${isInfinite ? "INF" : `${r + 1}/${maxRepeats}`})`);
      } catch (err) {
        const detail = formatSendError(err);
        state.stats.failed += 1;
        taskView.failed += 1;
        addLog("error", `[${sess.phone}] Retry ${spec.targetJid}: ${detail}`);
        if (isDeadSocketError(detail)) {
          sess.status = "DISCONNECTED";
          startSessionSocket(sess.phone, { pairing: false, freshAuth: false, ownerKey: sess.owner }).catch(() => {});
          await sleep(3000);
        }
      }
      if (!ctrl.stop) await sleep(spec.delaySec * 1000);
    }
  }

  taskView.running = false;
  activeTasks.delete(spec.id);
  await persistTaskSpec({ ...spec, running: false });
  addLog("info", `Task ${spec.id} stopped`);
}

async function runBulkWorker(spec, ctrl) {
  const isInfinite = Boolean(spec.infinite) || Number(spec.repeatCount) <= 0;
  const maxRepeats = isInfinite ? Infinity : Math.max(1, Number(spec.repeatCount || 1));

  const taskView = {
    id: spec.id,
    owner: spec.owner || "ADMIN",
    type: "bulk",
    sessionPhone: spec.sessionPhone,
    targets: spec.targets.length,
    imageUrl: spec.imageUrl || "",
    repeatCount: isInfinite ? "INF" : maxRepeats,
    delaySec: spec.delaySec,
    sent: 0,
    failed: 0,
    running: true
  };
  state.tasks.unshift(taskView);
  activeTasks.set(spec.id, ctrl);
  await persistTaskSpec({ ...spec, infinite: isInfinite, running: true });

  const imageFile = spec.imageUrl ? path.join(UPLOAD_DIR, path.basename(spec.imageUrl)) : "";
  const cachedImageBuf = imageFile && fs.existsSync(imageFile) ? fs.readFileSync(imageFile) : null;

  for (let r = 0; r < maxRepeats && !ctrl.stop; r++) {
    for (const rawJid of spec.targets) {
      if (ctrl.stop) break;
      if (guardState.globalSmsPaused) {
        await sleep(2000);
        continue;
      }

      const sess = await waitForConnectedSession(spec.sessionPhone, 60000);
      if (!sess?.sock) {
        addLog("warn", `[${spec.id}] Waiting for WhatsApp session...`);
        await sleep(3000);
        continue;
      }

      const jid = rawJid.includes("@") ? rawJid : await resolveRecipientJid(sess.sock, rawJid);
      if (!jid || guardState.blockedTargets.has(normTargetKey(jid))) continue;

      try {
        const stampedMsg = [spec.message, getLiveTimestampTag()].filter(Boolean).join(" ");
        if (cachedImageBuf) {
          await sess.sock.sendMessage(jid, { image: cachedImageBuf, caption: stampedMsg || undefined });
          state.stats.images += 1;
        } else {
          await sess.sock.sendMessage(jid, { text: stampedMsg });
        }
        state.stats.sent += 1;
        taskView.sent += 1;
        addLog("info", `[${sess.phone}] Sent to ${jid} (${isInfinite ? "INF" : `${r + 1}/${maxRepeats}`})`);
      } catch (err) {
        const detail = formatSendError(err);
        state.stats.failed += 1;
        taskView.failed += 1;
        addLog("error", `[${sess.phone}] Retry ${jid}: ${detail}`);
        if (isDeadSocketError(detail)) {
          sess.status = "DISCONNECTED";
          startSessionSocket(sess.phone, { pairing: false, freshAuth: false, ownerKey: sess.owner }).catch(() => {});
          await sleep(3000);
        }
      }
      if (!ctrl.stop) await sleep(spec.delaySec * 1000);
    }
  }

  taskView.running = false;
  activeTasks.delete(spec.id);
  await persistTaskSpec({ ...spec, running: false });
  addLog("info", `Task ${spec.id} stopped`);
}

// ---------------- AUTH & ADMIN ROUTES ----------------
app.post("/api/admin/login", (req, res) => {
  const { username, password } = req.body || {};
  if (!verifyAdminCredentials(username, password)) return res.status(401).json({ ok: false, error: "Invalid Admin ID or Password" });
  setPanelCookie(res, { role: "ADMIN" });
  res.json({ ok: true, role: "ADMIN", admin: ADMIN_USER });
});

app.post("/api/auth/request", (req, res) => {
  const phone = String(req.body?.phone || "").replace(/\D/g, "");
  const name = String(req.body?.name || "").trim().slice(0, 50);
  if (!phone || phone.length < 8) return res.status(400).json({ ok: false, error: "Valid phone/ID required" });
  const existing = approvalStore.users[phone];
  if (existing && existing.status === "APPROVED") {
    setPanelCookie(res, { role: "USER", phone });
    return res.json({ ok: true, status: "APPROVED", message: "Approved! Panel unlocked." });
  }
  approvalStore.users[phone] = { phone, name: name || "User", status: "PENDING", requestedAt: new Date().toISOString(), updatedAt: new Date().toISOString() };
  saveApprovals(approvalStore);
  res.json({ ok: true, status: "PENDING", message: "Request sent. Wait for Admin approval." });
});

app.get("/api/auth/status", (req, res) => {
  const sess = getSessionInfo(req);
  if (sess.role === "ADMIN") return res.json({ ok: true, authenticated: true, role: "ADMIN", name: ADMIN_USER });
  const phone = String(req.query?.phone || sess.phone || "").replace(/\D/g, "");
  const entry = approvalStore.users[phone];
  if (!entry) return res.json({ ok: true, authenticated: false, status: "NONE" });
  if (entry.status === "APPROVED" && sess.role === "USER" && sess.phone === phone) {
    return res.json({ ok: true, authenticated: true, role: "USER", status: "APPROVED", phone: entry.phone, name: entry.name });
  }
  res.json({ ok: true, authenticated: false, status: entry.status, phone: entry.phone, name: entry.name });
});

app.post("/api/auth/enter", (req, res) => {
  const phone = String(req.body?.phone || "").replace(/\D/g, "");
  const entry = approvalStore.users[phone];
  if (!entry || entry.status !== "APPROVED") return res.status(403).json({ ok: false, error: "Not approved" });
  setPanelCookie(res, { role: "USER", phone });
  res.json({ ok: true, role: "USER", phone: entry.phone, name: entry.name });
});

app.post("/api/auth/logout", (req, res) => {
  clearPanelCookie(res);
  res.json({ ok: true });
});

app.get("/api/admin/users", (req, res) => {
  if (!isAdminRequest(req)) return res.status(401).json({ ok: false, error: "Admin unauthorized" });
  res.json({ ok: true, users: Object.values(approvalStore.users) });
});

app.post("/api/admin/approve", (req, res) => {
  if (!isAdminRequest(req)) return res.status(401).json({ ok: false, error: "Admin unauthorized" });
  const phone = String(req.body?.phone || "").replace(/\D/g, "");
  const entry = approvalStore.users[phone];
  if (!entry) return res.status(404).json({ ok: false, error: "User not found" });
  entry.status = "APPROVED";
  entry.updatedAt = new Date().toISOString();
  saveApprovals(approvalStore);
  res.json({ ok: true, phone, status: "APPROVED" });
});

app.post("/api/admin/revoke", (req, res) => {
  if (!isAdminRequest(req)) return res.status(401).json({ ok: false, error: "Admin unauthorized" });
  const phone = String(req.body?.phone || "").replace(/\D/g, "");
  const entry = approvalStore.users[phone];
  if (!entry) return res.status(404).json({ ok: false, error: "User not found" });
  entry.status = "REVOKED";
  entry.updatedAt = new Date().toISOString();
  saveApprovals(approvalStore);
  res.json({ ok: true, phone, status: "REVOKED" });
});

// ---------------- SESSIONS & GUARD (OWNER ISOLATED) ----------------
app.get("/api/sessions", (req, res) => {
  const admin = isAdminRequest(req);
  const ownerKey = getOwnerKey(req);
  const all = Array.from(sessions.values()).filter((s) => admin || s.owner === ownerKey);
  const list = all.map((s) => ({
    phone: s.phone,
    status: s.status,
    pairingCode: s.pairingCode,
    connectedAt: s.connectedAt,
    ...(admin ? { owner: s.owner || "ADMIN" } : {})
  }));
  res.json({
    ok: true,
    isAdmin: admin,
    activePhone: admin ? activeSessionPhone : (list[0]?.phone || null),
    connectedCount: list.filter((s) => s.status === "CONNECTED").length,
    totalCount: list.length,
    sessions: list
  });
});

app.get("/api/guard/state", (req, res) => {
  if (!isAdminRequest(req)) return res.status(403).json({ ok: false, error: "Admin only" });
  res.json({ ok: true, ...guardSnapshot() });
});

app.post("/api/guard/balancer/pick", (req, res) => {
  const picked = pickBalancedSession(req.body?.preferredPhone || "auto");
  if (!picked) return res.status(409).json({ ok: false, error: "No connected session" });
  res.json({ ok: true, session: { phone: picked.phone, status: picked.status, busyCount: guardState.busyCounts.get(picked.phone) || 0 } });
});

app.post("/api/guard/sms/kill-switch", (req, res) => {
  if (!isAdminRequest(req)) return res.status(403).json({ ok: false, error: "Admin only" });
  const { paused, target, action = "add" } = req.body || {};
  if (typeof paused === "boolean") guardState.globalSmsPaused = paused;
  const key = normTargetKey(target);
  if (key) action === "remove" ? guardState.blockedTargets.delete(key) : guardState.blockedTargets.add(key);
  res.json({ ok: true, ...guardSnapshot() });
});

app.post("/api/guard/quarantine/sender", (req, res) => {
  if (!isAdminRequest(req)) return res.status(403).json({ ok: false, error: "Admin only" });
  const jid = normSenderJid(req.body?.sender || "");
  const action = req.body?.action || "add";
  if (jid) action === "remove" ? guardState.mutedSenders.delete(jid) : guardState.mutedSenders.add(jid);
  res.json({ ok: true, ...guardSnapshot() });
});

async function handlePairRequest(req, res) {
  const phone = String(req.body?.phone || "").replace(/\D/g, "");
  if (!phone || phone.length < 8) {
    return res.status(400).json({ ok: false, error: "Valid phone number required" });
  }
  const ownerKey = getOwnerKey(req) || "ADMIN";
  const existing = sessions.get(phone);
  if (existing && !canAccessOwnerResource(req, existing.owner)) {
    return res.status(403).json({ ok: false, error: "Forbidden: number belongs to another user" });
  }

  const entry = ensureSessionEntry(phone, ownerKey);
  entry.pairingCode = null;
  entry.status = "CONNECTING";
  try {
    const updated = await startSessionSocket(phone, { pairing: true, freshAuth: true, force: true, ownerKey: entry.owner });
    const code = updated?.pairingCode || entry.pairingCode || null;
    const status = updated?.status || entry.status;
    if (!code) {
      entry.status = "DISCONNECTED";
      entry.pairingMode = false;
      return res.status(502).json({ ok: false, phone, status: entry.status, error: "Pairing code not generated" });
    }
    res.json({ ok: true, phone, pairingCode: code, status });
  } catch (err) {
    entry.status = "DISCONNECTED";
    entry.pairingMode = false;
    res.status(500).json({ ok: false, error: err.message });
  }
}

app.post("/api/sessions/pair", handlePairRequest);
app.post("/api/pair", handlePairRequest);

app.post("/api/sessions/delete", async (req, res) => {
  const phone = String(req.body?.phone || "").replace(/\D/g, "");
  if (!phone) return res.status(400).json({ ok: false, error: "Valid phone required" });
  const entry = sessions.get(phone);
  if (entry && !canAccessOwnerResource(req, entry.owner)) {
    return res.status(403).json({ ok: false, error: "Forbidden" });
  }

  const reg = loadRegistry();
  reg.numbers = (reg.numbers || []).filter((x) => x !== phone);
  reg.manualDeleted = Array.from(new Set([...(reg.manualDeleted || []), phone]));
  if (reg.owners) delete reg.owners[phone];
  saveRegistry(reg);

  if (entry) { closeSessionSocket(entry); sessions.delete(phone); }
  if (activeSessionPhone === phone) activeSessionPhone = null;

  const authDir = getSessionDir(phone);
  if (fs.existsSync(authDir)) fs.rmSync(authDir, { recursive: true, force: true });
  await removeAuthFromDb(phone);
  res.json({ ok: true, deleted: phone });
});

app.post("/api/sessions/select", (req, res) => {
  const phone = String(req.body?.phone || "").replace(/\D/g, "");
  const entry = sessions.get(phone);
  if (!entry) return res.status(404).json({ ok: false, error: "Session not found" });
  if (!canAccessOwnerResource(req, entry.owner)) return res.status(403).json({ ok: false, error: "Forbidden" });
  activeSessionPhone = phone;
  res.json({ ok: true, activePhone: activeSessionPhone });
});
async function callFbCookieBridge(path, payload) {
  const workerUrl = String(process.env.FB_COOKIE_WORKER_URL || "").trim().replace(/\/+$/, "");
  if (!workerUrl) {
    throw new Error("FB_COOKIE_WORKER_URL env set nahi hai");
  }

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 15000);

  try {
    const res = await fetch(`${workerUrl}${path}`, {
      method: "POST",
      signal: controller.signal,
      headers: {
        "Content-Type": "application/json",
        ...(process.env.FB_COOKIE_WORKER_SECRET
          ? { "x-bridge-secret": process.env.FB_COOKIE_WORKER_SECRET }
          : {})
      },
      body: JSON.stringify(payload)
    });

    const data = await res.json().catch(() => ({}));
    if (!res.ok || data.ok === false) {
      throw new Error(data.error || `Bridge ${path} failed (${res.status})`);
    }
    return data;
  } finally {
    clearTimeout(timeout);
  }
}

async function sendFbCookieViaBridge(doc, { recipientId, message }) {
  const rawCookies = decryptFbSecret(doc.cookiesEnc);
  return callFbCookieBridge("/send", {
    sessionId: doc.id,
    fbUserId: doc.fbUserId || null,
    cookies: rawCookies,
    threadId: String(recipientId),
    message: String(message)
  });
}

async function changeFbCookieNicknameViaBridge(doc, { threadId, participantId, nickname }) {
  const rawCookies = decryptFbSecret(doc.cookiesEnc);
  return callFbCookieBridge("/nickname", {
    sessionId: doc.id,
    fbUserId: doc.fbUserId || null,
    cookies: rawCookies,
    threadId: String(threadId),
    participantId: String(participantId || ""),
    nickname: String(nickname || "")
  });
}

function shouldStopFbTaskOnError(errMessage = "") {
  return /hook not wired|FB_COOKIE_WORKER_URL|Unsupported post request|OAuthException|Error validating access token/i.test(
    String(errMessage)
  );
}

// ---------------- FB E2EE ROUTES (TOKEN + COOKIES) ----------------
app.post("/api/fb/connect", async (req, res) => {
  try {
    const ownerKey = getOwnerKey(req) || "ADMIN";
    const { authType, mode = "e2ee", label, accessToken, cookies } = req.body || {};
    if (!["token", "cookies"].includes(authType)) {
      return res.status(400).json({ ok: false, error: "authType must be token or cookies" });
    }
    const rawSecret = authType === "token" ? accessToken : cookies;
    if (!rawSecret) return res.status(400).json({ ok: false, error: `${authType} is required` });

    const doc = {
      id: `fb-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
      owner: ownerKey,
      label: String(label || `FB ${authType.toUpperCase()}`).trim(),
      authType,
      mode: mode === "standard" ? "standard" : "e2ee",
      accessTokenEnc: authType === "token" ? encryptFbSecret(accessToken) : null,
      cookiesEnc: authType === "cookies" ? encryptFbSecret(typeof cookies === "string" ? cookies : JSON.stringify(cookies)) : null,
      status: "disconnected",
      fbUserId: null,
      fbName: null,
      lastError: null,
      updatedAt: new Date()
    };

    const meta = await connectFbSession(doc, rawSecret);
    doc.fbUserId = meta.fbUserId;
    doc.fbName = meta.fbName;
    doc.status = "connected";
    doc.updatedAt = new Date();
    await saveFbSessionDoc(doc);

    res.json({
      ok: true,
      session: {
        id: doc.id,
        label: doc.label,
        authType: doc.authType,
        mode: doc.mode,
        fbUserId: doc.fbUserId,
        fbName: doc.fbName,
        status: doc.status
      }
    });
  } catch (err) {
    res.status(400).json({ ok: false, error: err.message });
  }
});

app.get("/api/fb/sessions", async (req, res) => {
  const admin = isAdminRequest(req);
  const ownerKey = getOwnerKey(req);
  const docs = await listFbSessionDocs(admin ? {} : { owner: ownerKey });
  const safe = docs.map((d) => ({
    id: d.id,
    label: d.label,
    authType: d.authType,
    mode: d.mode,
    fbUserId: d.fbUserId,
    fbName: d.fbName,
    status: d.status,
    lastError: d.lastError || null,
    ...(admin ? { owner: d.owner } : {})
  }));
  res.json({ ok: true, isAdmin: admin, sessions: safe });
});

app.post("/api/fb/send", async (req, res) => {
  try {
    const { sessionId, recipientId, message } = req.body || {};
    const doc = await getFbSessionDoc(String(sessionId || ""));
    if (!doc) return res.status(404).json({ ok: false, error: "FB session not found" });
    if (!canAccessOwnerResource(req, doc.owner)) return res.status(403).json({ ok: false, error: "Forbidden" });

    const out = await sendFbMessage(doc, { recipientId, message });
    doc.status = "connected";
    doc.lastError = null;
    doc.updatedAt = new Date();
    await saveFbSessionDoc(doc);
    res.json({ ok: true, result: out });
  } catch (err) {
    res.status(400).json({ ok: false, error: err.message });
  }
});

app.post("/api/fb/sessions/:id/disconnect", async (req, res) => {
  const doc = await getFbSessionDoc(String(req.params.id || ""));
  if (!doc) return res.status(404).json({ ok: false, error: "FB session not found" });
  if (!canAccessOwnerResource(req, doc.owner)) return res.status(403).json({ ok: false, error: "Forbidden" });

  fbClients.delete(doc.id);
  doc.status = "disconnected";
  doc.updatedAt = new Date();
  await saveFbSessionDoc(doc);
  res.json({ ok: true, status: "disconnected" });
});
// ---------------- FB E2EE TASKS, STATUS & NICKNAME ----------------
const fbTasks = new Map();

function addFbTaskLog(task, level, message) {
  const entry = {
    time: new Date().toLocaleTimeString("en-IN", { timeZone: "Asia/Kolkata" }),
    level,
    message
  };
  if (task) {
    task.logs.unshift(entry);
    if (task.logs.length > 100) task.logs.length = 100;
  }
  addLog(level, `[FB:${task?.threadId || "panel"}] ${message}`);
}

app.post("/api/fb/task/start", async (req, res) => {
  try {
    const ownerKey = getOwnerKey(req) || "ADMIN";
    const {
      sessionId,
      threadId,
      messages = [],
      delaySec = 3,
      repeatCount = 0,
      prefix = "",
      suffix = ""
    } = req.body || {};

    const doc = await getFbSessionDoc(String(sessionId || ""));
    if (!doc) return res.status(404).json({ ok: false, error: "FB session not found" });
    if (!canAccessOwnerResource(req, doc.owner)) return res.status(403).json({ ok: false, error: "Forbidden" });

    const cleanThread = String(threadId || "").trim();
    const queue = (Array.isArray(messages) ? messages : String(messages || "").split(/\r?\n/))
      .map((l) => l.trim())
      .filter(Boolean);

    if (!cleanThread || !queue.length) {
      return res.status(400).json({ ok: false, error: "Target Inbox ID aur messages required hain" });
    }

    const taskId = `fbtask-${Date.now()}-${Math.random().toString(36).slice(2, 5)}`;
    const task = {
      id: taskId,
      owner: ownerKey,
      sessionId: doc.id,
      threadId: cleanThread,
      delaySec: Math.max(1, Number(delaySec || 3)),
      repeatCount: Number(repeatCount || 0),
      sent: 0,
      failed: 0,
      running: true,
      stop: false,
      logs: []
    };

    fbTasks.set(taskId, task);
    addFbTaskLog(task, "info", `Started -> ${cleanThread} (${queue.length} lines, ${task.delaySec}s)`);

    (async () => {
      const maxLoops = task.repeatCount > 0 ? task.repeatCount : Infinity;
      let loop = 0;
      while (!task.stop && loop < maxLoops) {
        for (const line of queue) {
          if (task.stop) break;
          if (guardState.globalSmsPaused) {
            await sleep(2000);
            continue;
          }
          const text = [prefix, line, suffix].filter(Boolean).join(" ");
          try {
            await sendFbMessage(doc, { recipientId: cleanThread, message: text });
            task.sent += 1;
            state.stats.sent += 1;
            addFbTaskLog(task, "info", `Sent #${task.sent} -> ${cleanThread}`);
          } catch (err) {
            task.failed += 1;
            state.stats.failed += 1;
            addFbTaskLog(task, "error", `Failed -> ${err.message}`);
          }
          if (task.stop) break;
          await sleep(task.delaySec * 1000);
        }
        loop += 1;
      }
      task.running = false;
      addFbTaskLog(task, "warn", "Task stopped/finished");
    })();

    res.json({ ok: true, taskId });
  } catch (err) {
    res.status(400).json({ ok: false, error: err.message });
  }
});

app.post("/api/fb/task/stop", (req, res) => {
  const taskId = String(req.body?.taskId || "").trim();
  const task = fbTasks.get(taskId);
  if (!task) return res.status(404).json({ ok: false, error: "FB task not found" });
  if (!canAccessOwnerResource(req, task.owner)) return res.status(403).json({ ok: false, error: "Forbidden" });

  task.stop = true;
  task.running = false;
  addFbTaskLog(task, "warn", "Stopped manually");
  res.json({ ok: true, taskId: task.id });
});

app.get("/api/fb/status", (req, res) => {
  const admin = isAdminRequest(req);
  const ownerKey = getOwnerKey(req);
  const tasks = Array.from(fbTasks.values())
    .filter((t) => admin || t.owner === ownerKey)
    .map(({ stop, ...rest }) => rest);

  const totalSent = tasks.reduce((sum, t) => sum + (t.sent || 0), 0);
  const totalFailed = tasks.reduce((sum, t) => sum + (t.failed || 0), 0);
  const logs = tasks
    .flatMap((t) => t.logs.map((l) => ({ taskId: t.id, threadId: t.threadId, ...l })))
    .slice(0, 100);

  res.json({ ok: true, totalSent, totalFailed, tasks, logs });
});

app.post("/api/fb/nickname", async (req, res) => {
  try {
    const { sessionId, threadId, participantId, nickname } = req.body || {};
    const doc = await getFbSessionDoc(String(sessionId || ""));
    if (!doc) return res.status(404).json({ ok: false, error: "FB session not found" });
    if (!canAccessOwnerResource(req, doc.owner)) return res.status(403).json({ ok: false, error: "Forbidden" });

    let client = fbClients.get(doc.id);
    if (!client && doc.authType === "cookies") {
      await connectFbSession(doc, decryptFbSecret(doc.cookiesEnc));
      client = fbClients.get(doc.id);
    }

    if (client?.type !== "cookies" || typeof client.api?.changeNickname !== "function") {
      return res.status(400).json({
        ok: false,
        error: "Cookie FCA client changeNickname hook wire nahi hai"
      });
    }

    await client.api.changeNickname(
      String(nickname || ""),
      String(threadId || ""),
      String(participantId || "")
    );
    res.json({ ok: true, threadId, participantId, nickname });
  } catch (err) {
    res.status(400).json({ ok: false, error: err.message });
  }
});

// ---------------- MONITOR & UPLOADS ----------------
app.get("/api/monitor", (req, res) => {
  const admin = isAdminRequest(req);
  const ownerKey = getOwnerKey(req);
  const uptimeSec = Math.floor((Date.now() - state.startedAt) / 1000);
  const h = String(Math.floor(uptimeSec / 3600)).padStart(2, "0");
  const m = String(Math.floor((uptimeSec % 3600) / 60)).padStart(2, "0");
  const s = String(uptimeSec % 60).padStart(2, "0");
  const mem = process.memoryUsage();
  const load = os.loadavg()[0] || 0;

  const visibleSessions = Array.from(sessions.values())
    .filter((item) => admin || item.owner === ownerKey)
    .map((item) => ({
      phone: item.phone,
      status: item.status,
      pairingCode: item.pairingCode,
      connectedAt: item.connectedAt,
      ...(admin ? { owner: item.owner || "ADMIN" } : {})
    }));

  const connected = visibleSessions.filter((item) => item.status === "CONNECTED");
  const current = visibleSessions[0] || null;
  const visibleTasks = state.tasks.filter((t) => admin || t.owner === ownerKey).slice(0, 20);

  res.json({
    ok: true,
    isAdmin: admin,
    authRequired: true,
    status: connected.length ? "CONNECTED" : (current?.status || "DISCONNECTED"),
    phone: current?.phone || null,
    connectedCount: connected.length,
    sessions: visibleSessions,
    pairingCode: current?.pairingCode || null,
    uptime: `${h}:${m}:${s}`,
    cpuPct: Number(Math.min(99, load * 25).toFixed(1)),
    ramMb: Number((mem.rss / 1024 / 1024).toFixed(1)),
    uploadUsedMb: Number((getUploadUsageBytes() / 1024 / 1024).toFixed(1)),
    stats: state.stats,
    tasks: visibleTasks,
    logs: admin ? state.logs.slice(0, 120) : []
  });
});

app.get("/api/server-usage", (req, res) => {
  const admin = isAdminRequest(req);
  const ownerKey = getOwnerKey(req);
  if (!admin) {
    return res.json({ ok: true, users: [], targets: [] });
  }
  const users = Object.values(approvalStore.users || {});
  const targets = state.tasks.slice(0, 50).map((t) => ({
    time: new Date().toLocaleTimeString(),
    mode: t.targets ? "BULK" : "NON-STOP",
    actor: t.owner || "SERVER",
    sessionPhone: t.sessionPhone || "current",
    target: t.target || `${t.targets || 0} targets`,
    message: t.imageUrl ? "[IMAGE / MEDIA]" : "ACTIVE",
    repeat: t.repeatCount ?? "INF"
  }));
  res.json({ ok: true, users, targets });
});

app.post("/api/upload-txt", runUpload(upload.single("file")), (req, res) => {
  if (!req.file) return res.status(400).json({ ok: false, error: "No file uploaded" });
  const raw = fs.readFileSync(req.file.path, "utf8");
  fs.unlinkSync(req.file.path);
  const lines = raw.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  res.json({ ok: true, count: lines.length, lines });
});

app.post("/api/upload-messages-txt", runUpload(upload.single("file")), (req, res) => {
  if (!req.file) return res.status(400).json({ ok: false, error: "No file uploaded" });
  const raw = fs.readFileSync(req.file.path, "utf8");
  fs.unlinkSync(req.file.path);
  const lines = raw.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  res.json({ ok: true, count: lines.length, lines });
});

app.post("/api/upload-image", runUpload(upload.single("image")), (req, res) => {
  if (!req.file) return res.status(400).json({ ok: false, error: "No image uploaded" });
  cleanupStorage(false);
  const ext = path.extname(req.file.originalname || ".jpg") || ".jpg";
  const finalName = `${Date.now()}${ext}`;
  const dest = path.join(UPLOAD_DIR, finalName);
  moveFileSafely(req.file.path, dest);
  res.json({ ok: true, fileName: finalName, path: dest, url: `/uploads/${finalName}` });
});

app.post("/api/upload", runUpload(upload.single("file")), (req, res) => {
  if (!req.file) return res.status(400).json({ ok: false, error: "No file uploaded" });
  cleanupStorage(false);
  const ext = path.extname(req.file.originalname || ".bin") || ".bin";
  const finalName = `${Date.now()}${ext}`;
  const dest = path.join(UPLOAD_DIR, finalName);
  moveFileSafely(req.file.path, dest);
  res.json({ ok: true, fileName: finalName, path: dest, url: `/uploads/${finalName}` });
});

// ---------------- MESSAGING TASKS ----------------
app.post("/api/stop-task", async (req, res) => {
  const taskId = String(req.body?.taskId || "").trim();
  if (!taskId) return res.status(400).json({ ok: false, error: "taskId required" });

  const view = state.tasks.find((t) => t.id === taskId);
  if (view && !canAccessOwnerResource(req, view.owner)) {
    return res.status(403).json({ ok: false, error: "Forbidden" });
  }

  const ctrl = activeTasks.get(taskId);
  if (ctrl) ctrl.stop = true;
  activeTasks.delete(taskId);

  for (const v of state.tasks) {
    if (v.id === taskId) v.running = false;
  }

  await persistTaskSpec({ id: taskId, running: false });
  res.json({ ok: true, taskId });
});

app.post("/api/send-nonstop", async (req, res) => {
  const body = req.body || {};
  const ownerKey = getOwnerKey(req) || "ADMIN";
  const targetType = String(body.targetType || "single");
  const rawTarget = String(body.target || "").trim();
  const sess = pickSession(body.sessionPhone);

  const targetJid = targetType === "group"
    ? normalizeGroupJid(rawTarget)
    : (sess?.sock ? await resolveRecipientJid(sess.sock, rawTarget) : normalizeJid(rawTarget));

  if (!targetJid) return res.status(400).json({ ok: false, error: "Invalid target number or @g.us group JID" });
  if (guardState.blockedTargets.has(normTargetKey(targetJid)) || guardState.blockedTargets.has(normTargetKey(rawTarget))) {
    return res.status(403).json({ ok: false, error: "Target is blocked by Kill-Switch" });
  }

  const lines = (Array.isArray(body.messages) ? body.messages : String(body.messages || "").split(/\r?\n/)).map((l) => l.trim()).filter(Boolean);
  const imageUrl = String(body.imageUrl || "").trim();
  if (!lines.length && !imageUrl) return res.status(400).json({ ok: false, error: "Messages or image required" });

  const infinite = Boolean(body.infinite) || Number(body.repeatCount) === 0;
  const spec = {
    id: `nonstop-${Date.now()}`,
    owner: ownerKey,
    type: "nonstop",
    infinite,
    sessionPhone: sess?.phone || String(body.sessionPhone || "auto"),
    targetJid,
    prefix: String(body.prefix || "").trim(),
    suffix: String(body.suffix || "").trim(),
    mentions: parseMentions(body.mentions),
    delaySec: Math.max(2, Number(body.delaySec || 5)),
    repeatCount: infinite ? 0 : Math.max(1, Math.min(100000, Number(body.repeatCount || 500))),
    imageUrl,
    queueLines: lines.length ? lines : [""],
    running: true
  };

  res.json({ ok: true, taskId: spec.id });
  runNonstopWorker(spec, { stop: false }).catch(() => {});
});

app.post("/api/send-bulk", async (req, res) => {
  const body = req.body || {};
  const ownerKey = getOwnerKey(req) || "ADMIN";
  const targetsRaw = Array.isArray(body.targets) ? body.targets : String(body.targets || "").split(/[\n,]+/);
  const targets = targetsRaw.map(normalizeJid).filter((jid) => jid && !guardState.blockedTargets.has(normTargetKey(jid)));
  const message = String(body.message || "").trim();
  const imageUrl = String(body.imageUrl || "").trim();

  if (!targets.length) return res.status(400).json({ ok: false, error: "No valid targets" });
  if (!message && !imageUrl) return res.status(400).json({ ok: false, error: "Message or image required" });

  const infinite = Boolean(body.infinite) || Number(body.repeatCount) === 0;
  const sess = pickSession(body.sessionPhone);
  const spec = {
    id: `task-${Date.now()}`,
    owner: ownerKey,
    type: "bulk",
    infinite,
    sessionPhone: sess?.phone || String(body.sessionPhone || "auto"),
    targets,
    message,
    delaySec: Math.max(2, Number(body.delaySec || 4)),
    repeatCount: infinite ? 0 : Math.max(1, Math.min(100000, Number(body.repeatCount || 500))),
    imageUrl,
    running: true
  };

  res.json({ ok: true, taskId: spec.id });
  runBulkWorker(spec, { stop: false }).catch(() => {});
});

// ---------------- GROUP / DP / NICKNAME / ANTI-DELETE ----------------
app.post("/api/adv/group-name", async (req, res) => {
  try {
    const { groupJid, name, phone } = req.body || {};
    const sock = getAdvSock(phone);
    if (!sock) return res.status(400).json({ ok: false, error: "No connected socket" });
    res.json(await changeGroupName(sock, groupJid, name));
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
        results.push({ groupJid, ok: true, out: await changeGroupName(sock, groupJid, name, 0) });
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
    res.json(await updateGroupPhotoSingle(sock, groupJid, imageUrl));
  } catch (e) {
    res.status(500).json({ ok: false, error: e?.message || String(e) });
  }
});

app.post("/api/adv/group-dp-multi", async (req, res) => {
  try {
    const { groupJids = [], imageUrl, delayMs = 1500, phone } = req.body || {};
    const sock = getAdvSock(phone);
    if (!sock) return res.status(400).json({ ok: false, error: "No connected socket" });
    res.json({ ok: true, results: await updateGroupPhotoMulti(sock, groupJids, imageUrl, delayMs) });
  } catch (e) {
    res.status(500).json({ ok: false, error: e?.message || String(e) });
  }
});

app.post("/api/adv/anti-delete-sms", async (req, res) => {
  if (!isAdminRequest(req)) return res.status(403).json({ ok: false, error: "Admin only" });
  const { jid = "", message = "", enabled = true } = req.body || {};
  const key = jid || "*";
  const cfg = { message, enabled: Boolean(enabled) };
  antiDeleteSmsConfig.set(key, cfg);
  await saveAntiDeleteConfig(key, cfg);
  res.json({ ok: true, jid: key, enabled: cfg.enabled });
});

app.post("/api/spam-report", async (req, res) => {
  const jid = normalizeJid(req.body?.target);
  const count = Math.max(1, Math.min(50, Number(req.body?.count || 3)));
  if (!jid) return res.status(400).json({ ok: false, error: "Invalid target" });
  state.stats.reports += count;
  res.json({ ok: true, processed: count, target: jid });
});

app.get("/api/groups", async (req, res) => {
  const sess = pickSession(req.query?.sessionPhone);
  if (!sess?.sock || sess.status !== "CONNECTED") return res.status(400).json({ ok: false, error: "Selected WhatsApp session not connected" });
  try {
    let groups = await sess.sock.groupFetchAllParticipating();
    if (!groups || !Object.keys(groups).length) {
      await sleep(1500);
      groups = await sess.sock.groupFetchAllParticipating();
    }
    const list = Object.values(groups || {}).map((g) => {
      groupCache.set(g.id, g);
      return { id: g.id, subject: g.subject, participants: g.participants?.length || 0 };
    });
    res.json({ ok: true, sessionPhone: sess.phone, groups: list });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

app.post("/api/group-rename", async (req, res) => {
  const sess = pickSession(req.body?.sessionPhone);
  if (!sess?.sock || sess.status !== "CONNECTED") return res.status(400).json({ ok: false, error: "Selected WhatsApp session not connected" });
  const jid = normalizeGroupJid(req.body?.groupId);
  const name = String(req.body?.name || "").trim();
  if (!jid || !name) return res.status(400).json({ ok: false, error: "Valid @g.us Group ID & name required" });
  try {
    await changeGroupName(sess.sock, jid, name, 0);
    addLog("info", `[${sess.phone}] Renamed group ${jid} -> ${name}`);
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

app.post("/api/profile-rename", async (req, res) => {
  const sess = pickSession(req.body?.sessionPhone);
  if (!sess?.sock || sess.status !== "CONNECTED") return res.status(400).json({ ok: false, error: "Selected WhatsApp session not connected" });
  const name = String(req.body?.name || "").trim().slice(0, 25);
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
  if (!isAdminRequest(req)) return res.status(403).json({ ok: false, error: "Admin only" });
  state.logs = [];
  res.json({ ok: true });
});

app.get(["/", "/dashboard"], (req, res) => {
  try {
    res.type("html").send(fs.readFileSync(PANEL_HTML_PATH, "utf8"));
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

cleanupStorage(false);
setInterval(() => cleanupStorage(false), 10 * 60 * 1000);

if (KEEP_ALIVE_URL && typeof fetch === "function") {
  setInterval(async () => {
    try {
      const target = `${KEEP_ALIVE_URL.replace(/\/+$/, "")}/health`;
      const opts = typeof AbortSignal?.timeout === "function" ? { signal: AbortSignal.timeout(8000) } : {};
      await fetch(target, opts);
    } catch (_) {}
  }, 4 * 60 * 1000);
}

setInterval(() => {
  const ramMb = process.memoryUsage().rss / 1024 / 1024;
  const hung = Date.now() - lastHeartbeat > WATCHDOG_HANG_MS;
  if (WATCHDOG_ENABLED && (ramMb > MAX_RAM_MB || hung)) {
    console.warn(`[WATCHDOG] Rebooting (ram=${ramMb.toFixed(1)}MB, hung=${hung})`);
    process.exit(1);
  }
}, 10000);

app.listen(PORT, async () => {
  touchHeartbeat();
  addLog("info", `Panel listening on port ${PORT}`);
  await initDb();
  await loadAntiDeleteConfig();
  await loadSavedSessionsOnBoot();

  const savedTasks = await loadPersistentTasks();
  for (const spec of savedTasks) {
    if (activeTasks.has(spec.id)) continue;
    addLog("info", `Auto-resuming task ${spec.id}`);
    if (spec.type === "bulk") runBulkWorker(spec, { stop: false }).catch(() => {});
    else runNonstopWorker(spec, { stop: false }).catch(() => {});
  }
});
