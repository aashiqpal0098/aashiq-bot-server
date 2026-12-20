const express = require("express");
const multer = require("multer");
const crypto = require("crypto");
const fs = require("fs");
const path = require("path");
const os = require("os");
const pino = require("pino");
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
const SESSION_SIGN_KEY = (
  process.env.SESSION_SIGN_KEY ||
  ADMIN_SECRET ||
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
let activeSessionPhone = null;
let socketQueue = Promise.resolve();

function enqueueSocket(fn) {
  socketQueue = socketQueue.then(fn, fn);
  return socketQueue;
}

function getSessionDir(phone) {
  const clean = String(phone || "").replace(/\D/g, "");
  return path.join(BASE_AUTH_DIR, `session_${clean}`);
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

function pickSession(requestedPhone) {
  const clean = String(requestedPhone || "").replace(/\D/g, "");
  if (clean && clean !== "current" && sessions.has(clean)) {
    return sessions.get(clean);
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
const activeTasks = new Map();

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
    out[k] = decodeURIComponent(v);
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

  const secret = (req.get("x-admin-secret") || req.body?.adminSecret || req.query?.adminSecret || "").trim();
  if (ADMIN_SECRET && secret === ADMIN_SECRET) return true;

  const user = (req.get("x-admin-user") || req.body?.adminUser || req.query?.adminUser || "").trim();
  const pass = (req.get("x-admin-pass") || req.body?.adminPass || req.query?.adminPass || "").trim();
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

app.use("/api", (req, res, next) => {
  if (
    req.path === "/monitor" ||
    req.path === "/sessions" ||
    req.path === "/auth/request" ||
    req.path === "/auth/status" ||
    req.path === "/auth/enter" ||
    req.path === "/auth/logout" ||
    req.path === "/admin/login" ||
    req.path.startsWith("/admin/")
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

async function startSessionSocket(phone, { pairing = false, freshAuth = false } = {}) {
  const cleanPhone = String(phone || "").replace(/\D/g, "");
  if (!cleanPhone || cleanPhone.length < 8) return null;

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
      sock.ev.on("creds.update", saveCreds);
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
          addLog("info", `[${cleanPhone}] WhatsApp connected.`);
        } else if (connection === "close") {
          entry.status = "DISCONNECTED";
          const code = lastDisconnect?.error?.output?.statusCode;
          addLog("warn", `[${cleanPhone}] Connection closed (code: ${code || "unknown"})`);
          if (code === 515 || code === DisconnectReason.restartRequired) {
            entry.pairingMode = false;
            setTimeout(() => startSessionSocket(cleanPhone, { pairing: false, freshAuth: false }), 1500);
            return;
          }
          if (entry.pairingMode) return;
          if (code !== DisconnectReason.loggedOut) {
            setTimeout(() => startSessionSocket(cleanPhone, { pairing: false, freshAuth: false }), 4000);
          } else {
            fs.rmSync(authDir, { recursive: true, force: true });
            fs.mkdirSync(authDir, { recursive: true });
            addLog("warn", `[${cleanPhone}] Logged out. Session auth cleared.`);
          }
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

function loadSavedSessionsOnBoot() {
  try {
    if (fs.existsSync(LEGACY_AUTH_DIR)) {
      const hasCreds = fs.existsSync(path.join(LEGACY_AUTH_DIR, "creds.json"));
      if (hasCreds) {
        const legacyDest = getSessionDir("legacy");
        if (!fs.existsSync(legacyDest)) {
          fs.cpSync(LEGACY_AUTH_DIR, legacyDest, { recursive: true });
        }
        ensureSessionEntry("legacy");
        startSessionSocket("legacy", { pairing: false, freshAuth: false });
      }
    }

    const dirs = fs.readdirSync(BASE_AUTH_DIR);
    for (const dir of dirs) {
      if (!dir.startsWith("session_")) continue;
      const phone = dir.replace("session_", "").replace(/\D/g, "");
      if (!phone || phone === "legacy") continue;
      const credsPath = path.join(BASE_AUTH_DIR, dir, "creds.json");
      if (fs.existsSync(credsPath)) {
        ensureSessionEntry(phone);
        startSessionSocket(phone, { pairing: false, freshAuth: false });
      }
    }
  } catch (err) {
    addLog("warn", `Session boot scan warning: ${err.message}`);
  }
}

loadSavedSessionsOnBoot();

app.post("/api/admin/login", (req, res) => {
  const user = String(req.body.username || "").trim();
  const pass = String(req.body.password || "").trim();
  if (!verifyAdminCredentials(user, pass)) {
    return res.status(401).json({ ok: false, error: "Invalid Admin ID or Password" });
  }
  setPanelCookie(res, { role: "ADMIN" });
  addLog("info", `Admin logged in: ${user}`);
  res.json({ ok: true, role: "ADMIN", admin: ADMIN_USER });
});

app.post("/api/auth/request", (req, res) => {
  const phone = String(req.body.phone || "").replace(/\D/g, "");
  const name = String(req.body.name || "").trim().slice(0, 50);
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

  const phone = String(req.query.phone || sess.phone || "").replace(/\D/g, "");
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
  const phone = String(req.body.phone || "").replace(/\D/g, "");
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
  const phone = String(req.body.phone || "").replace(/\D/g, "");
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
  const phone = String(req.body.phone || "").replace(/\D/g, "");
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

app.post("/api/pair", async (req, res) => {
  const phone = String(req.body.phone || "").replace(/\D/g, "");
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
    await startSessionSocket(phone, { pairing: true, freshAuth: true });
    res.json({ ok: true, phone, pairingCode: entry.pairingCode, status: entry.status });
  } catch (err) {
    entry.status = "ERROR";
    addLog("error", `[${phone}] Pairing error: ${err.message}`);
    res.status(500).json({ ok: false, error: err.message });
  }
});

app.post("/api/sessions/select", (req, res) => {
  const phone = String(req.body.phone || "").replace(/\D/g, "");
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
  fs.renameSync(req.file.path, dest);
  res.json({ ok: true, fileName: finalName, path: dest, url: `/uploads/${finalName}` });
});

app.post("/api/stop-task", (req, res) => {
  const taskId = String(req.body.taskId || "").trim();
  const ctrl = activeTasks.get(taskId);
  if (!ctrl) return res.status(404).json({ ok: false, error: "Task not found or already stopped" });
  ctrl.stop = true;
  res.json({ ok: true, taskId });
});

app.post("/api/send-nonstop", async (req, res) => {
  const sess = pickSession(req.body.sessionPhone);
  if (!sess || !sess.sock || sess.status !== "CONNECTED") {
    return res.status(400).json({ ok: false, error: "Selected WhatsApp session not connected" });
  }

  const targetType = String(req.body.targetType || "single");
  const rawTarget = String(req.body.target || "").trim();
  const targetJid = targetType === "group"
    ? normalizeGroupJid(rawTarget)
    : await resolveRecipientJid(sess.sock, rawTarget);

  if (!targetJid) {
    return res.status(400).json({ ok: false, error: "Invalid target number or @g.us group JID" });
  }

  const prefix = String(req.body.prefix || "").trim();
  const suffix = String(req.body.suffix || "").trim();
  const mentions = parseMentions(req.body.mentions);
  const delaySec = Math.max(3, Number(req.body.delaySec || 5));
  const repeatCount = Math.max(1, Math.min(500, Number(req.body.repeatCount || 1)));
  const imageUrl = String(req.body.imageUrl || "").trim();
  const imageFile = imageUrl ? path.join(UPLOAD_DIR, path.basename(imageUrl)) : "";

  const lines = (Array.isArray(req.body.messages)
    ? req.body.messages
    : String(req.body.messages || "").split(/\r?\n/)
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
    for (let r = 0; r < repeatCount && !ctrl.stop; r++) {
      for (const line of queueLines) {
        if (ctrl.stop) break;
        const text = buildFormattedMessage(line, prefix, suffix);
        const payload = imageFile && fs.existsSync(imageFile)
          ? { image: fs.readFileSync(imageFile), caption: text || undefined, mentions: mentions.length ? mentions : undefined }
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
  const sess = pickSession(req.body.sessionPhone);
  if (!sess || !sess.sock || sess.status !== "CONNECTED") {
    return res.status(400).json({ ok: false, error: "Selected WhatsApp session not connected" });
  }

  const targetsRaw = Array.isArray(req.body.targets)
    ? req.body.targets
    : String(req.body.targets || "").split(/[\n,]+/);
  const targets = targetsRaw.map(normalizeJid).filter(Boolean);
  const message = String(req.body.message || "").trim();
  const delaySec = Math.max(3, Number(req.body.delaySec || 4));
  const repeatCount = Math.max(1, Math.min(500, Number(req.body.repeatCount || 1)));
  const imageUrl = String(req.body.imageUrl || "").trim();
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
    for (let r = 0; r < repeatCount && !ctrl.stop; r++) {
      for (const jid of targets) {
        if (ctrl.stop) break;
        try {
          if (imageFile && fs.existsSync(imageFile)) {
            await sess.sock.sendMessage(jid, { image: fs.readFileSync(imageFile), caption: message || undefined });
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
const antiDeleteSmsConfig = new Map();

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

app.post("/api/adv/anti-delete-sms", (req, res) => {
  const { jid = "", message = "", enabled = true } = req.body || {};
  antiDeleteSmsConfig.set(jid || "*", { message, enabled: Boolean(enabled) });
  res.json({ ok: true, jid: jid || "*", enabled: Boolean(enabled) });
});

app.post("/api/spam-report", async (req, res) => {
  const sess = pickSession(req.body.sessionPhone);
  if (!sess || !sess.sock || sess.status !== "CONNECTED") {
    return res.status(400).json({ ok: false, error: "Selected WhatsApp session not connected" });
  }
  const jid = normalizeJid(req.body.target);
  const count = Math.max(1, Math.min(50, Number(req.body.count || 3)));
  const delaySec = Math.max(1, Number(req.body.delaySec || 1));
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
  const sess = pickSession(req.query.sessionPhone);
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
  const sess = pickSession(req.body.sessionPhone);
  if (!sess || !sess.sock || sess.status !== "CONNECTED") {
    return res.status(400).json({ ok: false, error: "Selected WhatsApp session not connected" });
  }
  const jid = normalizeGroupJid(req.body.groupId);
  const name = String(req.body.name || "").trim();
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
  const sess = pickSession(req.body.sessionPhone);
  if (!sess || !sess.sock || sess.status !== "CONNECTED") {
    return res.status(400).json({ ok: false, error: "Selected WhatsApp session not connected" });
  }
  const name = String(req.body.name || "").trim();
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
  res.type("html").send(`<!doctype html>
<html>
<head>
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>🚩💥AASHIQ HATELA💥🚩</title>
<style>
:root{--bg-fire:radial-gradient(circle at 75% 20%,rgba(255,145,0,.34),rgba(190,45,0,.26) 38%,rgba(12,10,16,.96) 76%),linear-gradient(160deg,#1a0c08 0%,#09090d 65%)}
body{margin:0;background:var(--bg-fire);color:#f3f4f6;font-family:system-ui,sans-serif;padding:14px 14px 82px;min-height:100vh}
.gate{position:fixed;inset:0;z-index:999;overflow-y:auto;padding:16px;background:var(--bg-fire)}
.gate-box{max-width:520px;margin:0 auto}
.hero{position:relative;border-radius:18px;overflow:hidden;border:2px solid rgba(255,138,0,.55);box-shadow:0 14px 36px rgba(255,80,0,.28);margin-bottom:14px;background:#1a0d08}
.hero img{width:100%;height:260px;object-fit:contain;object-position:center;display:block;background:#0b080a}
.hero-overlay{position:absolute;inset:0;background:linear-gradient(180deg,rgba(0,0,0,.15) 0%,rgba(14,7,5,.88) 100%);display:flex;flex-direction:column;justify-content:flex-end;padding:14px}
.card{background:rgba(20,14,15,.88);backdrop-filter:blur(8px);border:1px solid rgba(255,130,0,.32);border-radius:14px;padding:14px;margin-bottom:12px}
.row{display:flex;justify-content:space-between;align-items:center;gap:8px}
.grid{display:grid;grid-template-columns:1fr 1fr;gap:10px}
.badge{padding:5px 10px;border-radius:999px;background:#2b150c;color:#fb923c;border:1px solid rgba(251,146,60,.4);font-size:12px;font-weight:700}
input,textarea,select,button{width:100%;box-sizing:border-box;margin-top:8px;padding:10px;border-radius:10px;border:1px solid rgba(255,140,0,.35);background:rgba(10,9,13,.9);color:#fff}
button{background:linear-gradient(90deg,#ea580c,#f97316);border:none;font-weight:700;cursor:pointer}
button.success{background:linear-gradient(90deg,#15803d,#22c55e)}
button.danger{background:linear-gradient(90deg,#991b1b,#dc2626)}
button.ghost{background:rgba(255,255,255,.08);border:1px solid rgba(255,140,0,.35)}
.code{font-size:24px;letter-spacing:4px;font-weight:800;color:#fdba74;text-align:center;padding:8px}
.nav{position:fixed;left:0;right:0;bottom:0;background:rgba(14,10,12,.95);border-top:1px solid rgba(255,130,0,.35);display:grid;grid-template-columns:repeat(5,1fr)}
.nav button{margin:0;border-radius:0;background:none;padding:12px 2px;font-size:11px;color:#cbd5e1}
.nav button.active{color:#fb923c;background:rgba(249,115,22,.16)}
.log{font-size:12px;border-bottom:1px solid rgba(255,130,0,.16);padding:6px 0;word-break:break-word}
.grp{padding:8px;border:1px solid rgba(255,130,0,.3);border-radius:10px;margin-top:8px;font-size:13px;cursor:pointer}
label{display:block;font-size:12px;color:#fed7aa;margin-top:8px}
.avatar{width:68px;height:68px;border-radius:999px;object-fit:contain;background:#0b080a;border:2px solid #fb923c;flex-shrink:0}
</style>
</head>
<body>
  <div id="gate" class="gate">
    <div class="gate-box">
      <div class="hero">
        <img src="/public/admin-banner.jpg" alt="AASHIQ HATELA" onerror="this.onerror=null;this.src='/admin-banner.svg';">
        <div class="hero-overlay">
          <div style="font-size:11px;letter-spacing:1.5px;color:#fdba74;font-weight:700">LOCKED GATE • APPROVAL REQUIRED</div>
          <div style="font-size:20px;font-weight:900">🚩💥AASHIQ HATELA💥🚩</div>
        </div>
      </div>
      <div class="card">
        <b>USER ACCESS (SIRF APPROVE SE CHALEGA)</b>
        <input id="gateName" placeholder="Aapka naam">
        <input id="gatePhone" placeholder="Phone / ID (e.g. 919876543210)">
        <button class="ghost" onclick="gateRequestAccess()">REQUEST APPROVAL</button>
        <button class="success" onclick="gateCheckAndEnter()">CHECK APPROVAL & ENTER</button>
        <div id="gateMsg" style="font-size:12px;color:#fed7aa;margin-top:8px"></div>
      </div>
      <div class="card">
        <b>ADMIN LOGIN</b>
        <input id="gateAdminUser" placeholder="Admin ID">
        <input id="gateAdminPass" type="password" placeholder="Admin Password">
        <button onclick="gateAdminLogin()">ADMIN LOGIN & ENTER PANEL</button>
      </div>
    </div>
  </div>

  <div id="appShell" style="display:none">
    <div class="card row">
      <div><b>🚩💥AASHIQ HATELA💥🚩</b><div id="phone" style="font-size:12px;color:#fed7aa">0 numbers connected</div></div>
      <span id="status" class="badge">CHECKING</span>
    </div>

    <div id="tab-monitor">
      <div class="grid">
        <div class="card"><div style="font-size:11px;color:#fed7aa">UPTIME</div><b id="uptime">00:00:00</b></div>
        <div class="card"><div style="font-size:11px;color:#fed7aa">CONNECTED NOS</div><b id="connCount">0</b></div>
        <div class="card"><div style="font-size:11px;color:#fed7aa">SENT</div><b id="sent">0</b></div>
        <div class="card"><div style="font-size:11px;color:#fed7aa">UPLOADS / RAM</div><b id="cpuram">0MB / 0MB</b></div>
      </div>
      <div class="card">
        <b>CONNECTED NUMBERS LIST</b>
        <div id="sessionList"></div>
      </div>
      <div class="card">
        <b>LIVE LOGS</b>
        <button class="danger" onclick="clearLogs()">CLEAR LOGS</button>
        <div id="logs"></div>
      </div>
    </div>

    <div id="tab-sessions" style="display:none">
      <div class="card">
        <b>PAIR NEW NUMBER (MULTI-SESSION)</b>
        <input id="pairPhone" placeholder="917084856843">
        <button onclick="requestPair()">GET PAIRING CODE</button>
        <div id="pairCode" class="code">--------</div>
      </div>
      <div class="card">
        <b>ALL PAIRED NUMBERS</b>
        <div id="pairSessionList"></div>
      </div>
      <div class="card">
        <b>PROFILE NAME CHANGER</b>
        <input id="profileName" placeholder="New WhatsApp profile name">
        <button onclick="renameProfile()">UPDATE PROFILE NAME</button>
      </div>
    </div>

    <div id="tab-sender" style="display:none">
      <div class="card">
        <b>NON-STOP TXT & MESSAGE SENDER</b>
        <label>Active WhatsApp Session</label>
        <select id="sessionSelect"><option value="current">No Active Session</option></select>
        <div class="grid">
          <div><label>Target Type</label><select id="targetType"><option value="single">Single Number</option><option value="group">Group JID (@g.us)</option></select></div>
          <div><label>Speed / Delay (Seconds)</label><input id="nsDelay" type="number" value="5" min="3"></div>
        </div>
        <label>Target Phone Number / Group JID</label>
<div class="row" style="gap:6px">
  <input id="nsTarget" placeholder="919876543210 ya 120363...@g.us" style="flex:1">
  <button type="button" class="ghost" style="width:auto;white-space:nowrap;padding:10px 12px" onclick="fetchGroupsInline()">FETCH</button>
</div>
<select id="nsGroupSelect" style="display:none" onchange="if(this.value){nsTarget.value=this.value;targetType.value='group';}">
  <option value="">-- Group Select Karein --</option>
</select>

        <div class="grid">
          <div><label>Prefix</label><input id="prefixName" placeholder="Optional prefix"></div>
          <div><label>Suffix</label><input id="suffixName" placeholder="Optional suffix"></div>
        </div>
        <label>Mention Numbers</label>
        <input id="mentionNums" placeholder="919811111111, 919822222222">
        <label>Upload .TXT File</label>
        <input type="file" accept=".txt" onchange="uploadMsgTxt(this)">
        <label>Direct Messages</label>
        <textarea id="msgLines" rows="4" placeholder="Line 1&#10;Line 2&#10;Line 3"></textarea>
        <label>Image (optional)</label>
        <input type="file" accept="image/*" onchange="uploadImg(this)">
        <input id="imageUrl" placeholder="Uploaded image URL (auto-filled)">
        <label>Repeat Cycles</label>
        <input id="nsRepeat" type="number" value="1" min="1">
        <button class="success" onclick="startNonStop()">START NON-STOP SENDER</button>
        <button class="danger" onclick="stopNonStop()">STOP TASK</button>
      </div>
      <div class="card">
        <b>BULK TARGET SENDER (.TXT NUMBERS)</b>
        <input type="file" accept=".txt" onchange="uploadTxt(this)">
        <textarea id="targets" rows="3" placeholder="Numbers or group JIDs"></textarea>
        <textarea id="msg" rows="2" placeholder="Message / Caption"></textarea>
        <div class="grid">
          <input id="delaySec" type="number" value="4" placeholder="Delay (sec)">
          <input id="repeatCount" type="number" value="1" placeholder="Repeat">
        </div>
        <button onclick="sendBulk()">START BULK SENDING</button>
      </div>
      <div class="card">
        <b>SPAM / REPORT ACTION</b>
        <input id="reportTarget" placeholder="Target number or group JID">
        <div class="grid"><input id="reportCount" type="number" value="3"><input id="reportDelay" type="number" value="1"></div>
        <button class="danger" onclick="sendReport()">RUN REPORT / SPAM</button>
      </div>
    </div>

    <div id="tab-group" style="display:none">
      <div class="card">
        <b>GROUP FETCH & NAME CHANGER</b>
        <button onclick="fetchGroups()">FETCH GROUPS</button>
        <div id="groupList"></div>
        <input id="groupId" placeholder="Group JID (120363...@g.us)">
        <input id="groupName" placeholder="New Group Name">
        <button onclick="renameGroup()">Rename Group</button></div>
    <div class="card" style="margin-top:12px;">
  <div class="card-title">MULTI GROUP NAME CHANGER</div>
  <input id="advMultiNameFile" type="file" accept=".txt" />
  <textarea id="advMultiNameList" rows="3" placeholder="groupJid|New Name (one per line)"></textarea>
  <input id="advMultiNameDefault" type="text" placeholder="Default Name (if |Name missing)" />
  <input id="advMultiNameDelay" type="number" value="1500" placeholder="Delay ms" />
  <button id="btnAdvMultiName" class="btn" type="button">RUN MULTI GROUP NAME</button>
</div>

<div class="card" style="margin-top:12px;">
  <div class="card-title">GROUP / PROFILE DP CHANGER</div>
  <input id="advDpPhone" type="text" placeholder="Session phone (optional)" />
  <textarea id="advDpJids" rows="2" placeholder="Group/User JIDs (comma or newline separated)"></textarea>
  <input id="advDpFile" type="file" accept="image/*" />
  <input id="advDpUrl" type="text" placeholder="Or image URL / uploaded path" />
  <button id="btnAdvDpSingle" class="btn" type="button">SET SINGLE DP</button>
  <button id="btnAdvDpMulti" class="btn" type="button">SET MULTI DP</button>
</div>

<div class="card" style="margin-top:12px;">
  <div class="card-title">ANTI-DELETE AUTO SMS</div>
  <input id="advAntiDelTarget" type="text" placeholder="Target JID or * for all" />
  <input id="advAntiDelMsg" type="text" placeholder="Auto SMS text on delete" />
  <button id="btnAdvAntiDelSave" class="btn" type="button">SAVE ANTI-DELETE SMS</button>
</div>

    </div>

    <div id="tab-admin" style="display:none">
      <div class="card row" style="justify-content:flex-start;gap:12px">
        <img class="avatar" src="/public/admin-avatar.jpg" alt="AASHIQ HATELA" onerror="this.onerror=null;this.src='/admin-banner.svg';">
        <div><b>🚩💥AASHIQ HATELA💥🚩</b><div style="font-size:12px;color:#fed7aa">Admin Approval Control</div></div>
      </div>
      <div class="card">
        <b>ADMIN APPROVAL PANEL</b>
        <button class="success" onclick="loadAdminUsers()">LOAD REQUESTS</button>
        <button class="danger" onclick="lockPanel()">LOCK / LOGOUT</button>
        <div id="adminUsers"></div>
      </div>
    </div>

    <div class="nav">
      <button class="active" onclick="showTab('monitor',this)">MONITOR</button>
      <button onclick="showTab('sessions',this)">PAIR</button>
      <button onclick="showTab('sender',this)">SENDER</button>
      <button onclick="showTab('group',this)">GROUP</button>
      <button id="navAdmin" onclick="showTab('admin',this)">ADMIN</button>
    </div>
  </div>

<script>
let lastTaskId = "";
let currentRole = "NONE";
function escapeHtml(s){ return String(s||"").replace(/[&<>"']/g,m=>({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;"}[m])); }
function unlockPanel(role){ currentRole=role; gate.style.display="none"; appShell.style.display="block"; navAdmin.style.display=role==="ADMIN"?"block":"none"; if(role==="ADMIN") loadAdminUsers(); }
async function lockPanel(){ await fetch("/api/auth/logout",{method:"POST"}); currentRole="NONE"; appShell.style.display="none"; gate.style.display="block"; }
async function gateRequestAccess(){ const phone=gatePhone.value.trim(); const r=await fetch("/api/auth/request",{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({name:gateName.value,phone})}); const d=await r.json(); if(phone) localStorage.setItem("reqPhone",phone); gateMsg.textContent=d.message||d.error||""; if(d.status==="APPROVED") unlockPanel("USER"); }
async function gateCheckAndEnter(){ const phone=(gatePhone.value||localStorage.getItem("reqPhone")||"").trim(); if(!phone) return alert("Phone / ID daalein"); localStorage.setItem("reqPhone",phone); const st=await fetch("/api/auth/status?phone="+encodeURIComponent(phone)); const sd=await st.json(); if(sd.status!=="APPROVED"){ gateMsg.textContent="Status: "+(sd.status||"NONE")+" — Admin ke approve ka wait karein."; return; } const ent=await fetch("/api/auth/enter",{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({phone})}); const ed=await ent.json(); if(!ed.ok) return alert(ed.error||"Access denied"); unlockPanel("USER"); }
async function gateAdminLogin(){ const r=await fetch("/api/admin/login",{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({username:gateAdminUser.value.trim(),password:gateAdminPass.value.trim()})}); const d=await r.json(); if(!d.ok) return alert(d.error||"Invalid admin login"); unlockPanel("ADMIN"); }
function showTab(name,el){ if(name==="admin" && currentRole!=="ADMIN") return alert("Admin only"); ["monitor","sessions","sender","group","admin"].forEach(t=>document.getElementById("tab-"+t).style.display=t===name?"block":"none"); document.querySelectorAll(".nav button").forEach(b=>b.classList.remove("active")); if(el) el.classList.add("active"); if(name==="admin" && currentRole==="ADMIN") loadAdminUsers(); }
function renderSessions(list, activePhone){
  const html = (list||[]).length
    ? list.map(s=>'<div class="grp" onclick="selectSession(\\''+escapeHtml(s.phone)+'\\')"><b>'+escapeHtml(s.phone)+'</b> — <span class="badge">'+escapeHtml(s.status)+'</span>'+(s.phone===activePhone?' <small style="color:#fdba74">(ACTIVE)</small>':'')+'</div>').join("")
    : '<div class="log">Koi number paired nahi hai</div>';
  sessionList.innerHTML = html;
  pairSessionList.innerHTML = html;
  const prev = sessionSelect.value;
  sessionSelect.innerHTML = list.length
    ? list.map(s=>'<option value="'+escapeHtml(s.phone)+'">'+escapeHtml(s.phone)+' ('+escapeHtml(s.status)+')</option>').join("")
    : '<option value="current">No Active Session</option>';
  if(prev && Array.from(sessionSelect.options).some(o=>o.value===prev)) sessionSelect.value = prev;
  else if(activePhone) sessionSelect.value = activePhone;
}
async function selectSession(phone){
  await fetch("/api/sessions/select",{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({phone})});
  refresh();
}
async function refresh(){
  try{
    const r=await fetch("/api/monitor");
    const d=await r.json();
    status.textContent=d.status;
    connCount.textContent=d.connectedCount||0;
    phone.textContent=(d.connectedCount||0)+" number(s) connected";
    uptime.textContent=d.uptime;
    cpuram.textContent=(d.uploadUsedMb||0)+"MB / "+(d.ramMb||0)+"MB";
    sent.textContent=d.stats.sent;
    if(d.pairingCode) pairCode.textContent=d.pairingCode;
    renderSessions(d.sessions||[], d.phone);
    logs.innerHTML=d.logs.map(l=>'<div class="log">['+escapeHtml(l.level)+'] '+escapeHtml(l.message)+'</div>').join("");
  }catch(e){ status.textContent="OFFLINE"; }
}
async function loadAdminUsers(){ const r=await fetch("/api/admin/users"); const d=await r.json(); if(!d.ok) return alert(d.error); adminUsers.innerHTML=d.users.map(u=>'<div class="grp"><b>'+escapeHtml(u.name)+'</b> ('+escapeHtml(u.phone)+') - <b>'+escapeHtml(u.status)+'</b><button onclick="approveUser(\\''+escapeHtml(u.phone)+'\\')">APPROVE</button><button class="danger" onclick="revokeUser(\\''+escapeHtml(u.phone)+'\\')">REVOKE</button></div>').join(""); }
async function approveUser(phone){ const r=await fetch("/api/admin/approve",{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({phone})}); const d=await r.json(); if(!d.ok) return alert(d.error); alert("Approved: "+phone); loadAdminUsers(); }
async function revokeUser(phone){ const r=await fetch("/api/admin/revoke",{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({phone})}); const d=await r.json(); alert(d.ok?"Revoked: "+phone:d.error); loadAdminUsers(); }
async function requestPair(){ const r=await fetch("/api/pair",{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({phone:pairPhone.value})}); const d=await r.json(); pairCode.textContent=d.pairingCode||d.error||"WAIT"; refresh(); }
async function uploadTxt(inp){ if(!inp.files[0]) return; const fd=new FormData(); fd.append("file",inp.files[0]); const r=await fetch("/api/upload-txt",{method:"POST",body:fd}); const d=await r.json(); if(d.ok) targets.value=d.lines.join("\\n"); }
async function uploadMsgTxt(inp){ if(!inp.files[0]) return; const fd=new FormData(); fd.append("file",inp.files[0]); const r=await fetch("/api/upload-messages-txt",{method:"POST",body:fd}); const d=await r.json(); if(d.ok) msgLines.value=d.lines.join("\\n"); }
async function uploadImg(inp){ if(!inp.files[0]) return; const fd=new FormData(); fd.append("image",inp.files[0]); const r=await fetch("/api/upload-image",{method:"POST",body:fd}); const d=await r.json(); if(d.ok) imageUrl.value=d.url; }
async function startNonStop(){ const r=await fetch("/api/send-nonstop",{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({sessionPhone:sessionSelect.value,targetType:targetType.value,target:nsTarget.value,delaySec:nsDelay.value,prefix:prefixName.value,suffix:suffixName.value,mentions:mentionNums.value,messages:msgLines.value,repeatCount:nsRepeat.value,imageUrl:imageUrl.value})}); const d=await r.json(); if(d.ok){ lastTaskId=d.taskId; alert("Started: "+d.taskId); } else alert(d.error); }
async function stopNonStop(){ if(!lastTaskId) return alert("No running taskId"); const r=await fetch("/api/stop-task",{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({taskId:lastTaskId})}); const d=await r.json(); alert(d.ok?"Stopped: "+d.taskId:d.error); }
async function sendBulk(){ const r=await fetch("/api/send-bulk",{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({sessionPhone:sessionSelect.value,targets:targets.value,message:msg.value,delaySec:delaySec.value,repeatCount:repeatCount.value,imageUrl:imageUrl.value})}); const d=await r.json(); alert(d.ok?"Task started: "+d.taskId:d.error); }
async function sendReport(){ const r=await fetch("/api/spam-report",{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({sessionPhone:sessionSelect.value,target:reportTarget.value,count:reportCount.value,delaySec:reportDelay.value})}); const d=await r.json(); alert(d.ok?"Processed: "+d.processed:d.error); }
async function fetchGroups(){ const r=await fetch("/api/groups?sessionPhone="+encodeURIComponent(sessionSelect.value)); const d=await r.json(); if(!d.ok) return alert(d.error); const box=document.getElementById("groupList"); box.innerHTML=d.groups.map(g=>'<div class="grp" data-gid="'+escapeHtml(g.id)+'"><b>'+escapeHtml(g.subject)+'</b><br><small>'+escapeHtml(g.id)+' ('+Number(g.participants||0)+')</small></div>').join(""); box.querySelectorAll(".grp").forEach(el=>el.onclick=()=>groupId.value=el.dataset.gid||""); }
async function renameGroup(){ const r=await fetch("/api/group-rename",{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({sessionPhone:sessionSelect.value,groupId:groupId.value,name:groupName.value})}); const d=await r.json(); alert(d.ok?"Group renamed":d.error); }
async function renameProfile(){ const r=await fetch("/api/profile-rename",{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({sessionPhone:sessionSelect.value,name:profileName.value})}); const d=await r.json(); alert(d.ok?"Profile name updated":d.error); }
async function clearLogs(){ await fetch("/api/logs/clear",{method:"POST"}); refresh(); }
(async function init(){ const savedPhone=localStorage.getItem("reqPhone")||""; if(savedPhone) gatePhone.value=savedPhone; const r=await fetch("/api/auth/status"); const d=await r.json(); if(d.authenticated && d.role==="ADMIN") unlockPanel("ADMIN"); else if(d.authenticated && d.role==="USER") unlockPanel("USER"); refresh(); setInterval(refresh,3000); })();
async function fetchGroupsInline(){
  const sel = document.getElementById("nsGroupSelect");
  try{
    const r = await fetch("/api/groups?sessionPhone=" + encodeURIComponent(sessionSelect.value));
    const d = await r.json();
    if(!d.ok) return alert(d.error || "Groups load nahi hue");
    if(!d.groups || !d.groups.length) return alert("Koi group nahi mila");
    sel.style.display = "block";
    sel.innerHTML = '<option value="">-- Group Select Karein (' + d.groups.length + ') --</option>' +
      d.groups.map(g => '<option value="' + escapeHtml(g.id) + '">' + escapeHtml(g.subject) + ' (' + Number(g.participants||0) + ')</option>').join("");
    targetType.value = "group";
  }catch(e){ alert("Error: " + e.message); }
}
async function advUploadFile(inputEl) {
  const f = inputEl?.files?.[0];
  if (!f) return "";
  const fd = new FormData();
  fd.append("file", f);
  const r = await fetch("/api/upload", { method: "POST", body: fd });
  const j = await r.json();
  return j.url || j.path || "";
}

function advGetPhone() {
  return (document.getElementById("advDpPhone")?.value || "").trim();
}

document.getElementById("btnAdvMultiName")?.addEventListener("click", async () => {
  try {
    const fileUrl = await advUploadFile(document.getElementById("advMultiNameFile"));
    const defName = (document.getElementById("advMultiNameDefault")?.value || "").trim();
    const delayMs = Number(document.getElementById("advMultiNameDelay")?.value || 1500);
    let raw = (document.getElementById("advMultiNameList")?.value || "").trim();
    if (!raw && fileUrl) {
      const txt = await (await fetch(fileUrl)).text();
      raw = txt;
    }
    const items = raw.split(/\r?\n/).map(s => s.trim()).filter(Boolean).map(line => {
      const [groupJid, ...rest] = line.split("|");
      return { groupJid: (groupJid || "").trim(), name: (rest.join("|") || defName).trim() };
    }).filter(x => x.groupJid && x.name);

    const r = await fetch("/api/adv/group-name-multi", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ phone: advGetPhone(), items, delayMs })
    });
    const text = await r.text();
    alert(text);
  } catch (e) {
    alert("Error: " + (e?.message || e));
  }
});

async function advRunDp(endpoint) {
  const uploaded = await advUploadFile(document.getElementById("advDpFile"));
  const imageUrl = uploaded || (document.getElementById("advDpUrl")?.value || "").trim();
  const jids = (document.getElementById("advDpJids")?.value || "")
    .split(/[\n,]+/).map(s => s.trim()).filter(Boolean);

  const r = await fetch(endpoint, {
    method: "POST",
    async function advRunDp(endpoint) {
  try {
    const uploaded = await advUploadFile(document.getElementById("advDpFile"));
    const imageUrl = uploaded || (document.getElementById("advDpUrl")?.value || "").trim();
    const jids = (document.getElementById("advDpJids")?.value || "")
      .split(/[\n,]+/)
      .map(s => s.trim())
      .filter(Boolean);

    const r = await fetch(endpoint, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ phone: advGetPhone(), jids, groupJids: jids, imageUrl })
    });
    const text = await r.text();
    alert(text);
  } catch (e) {
    alert("Error: " + (e?.message || e));
  }
}

document.getElementById("btnAdvDpSingle")?.addEventListener("click", () => advRunDp("/api/adv/group-dp-single"));
document.getElementById("btnAdvDpMulti")?.addEventListener("click", () => advRunDp("/api/adv/group-dp-multi"));

document.getElementById("btnAdvAntiDelSave")?.addEventListener("click", async () => {
  try {
    const jid = (document.getElementById("advAntiDelTarget")?.value || "*").trim();
    const message = (document.getElementById("advAntiDelMsg")?.value || "").trim();
    const r = await fetch("/api/adv/anti-delete-sms", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ phone: advGetPhone(), jid, message })
    });
    const text = await r.text();
    alert(text);
  } catch (e) {
    alert("Error: " + (e?.message || e));
  }
});

document.getElementById("btnAdvAntiDelSave")?.addEventListener("click", async () => {
  try {
    const jid = (document.getElementById("advAntiDelTarget")?.value || "*").trim();
    const message = (document.getElementById("advAntiDelMsg")?.value || "").trim();
    const r = await fetch("/api/adv/anti-delete-sms", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ phone: advGetPhone(), jid, message })
    });
    const text = await r.text();
    alert(text);
  } catch (e) {
    alert("Error: " + (e?.message || e));
  }
});

</script>
</body>
</html>`);
});

process.on("uncaughtException", (err) => {
  addLog("error", `uncaughtException: ${err.message}`);
});
process.on("unhandledRejection", (reason) => {
  addLog("error", `unhandledRejection: ${reason?.message || String(reason)}`);
});

cleanupStorage(true);
setInterval(() => cleanupStorage(true), 10 * 60 * 1000);

if (KEEP_ALIVE_URL) {
  setInterval(async () => {
    try {
      const target = `${KEEP_ALIVE_URL.replace(/\/+$/, "")}/health`;
      await fetch(target, { signal: AbortSignal.timeout(8000) });
    } catch (_) {}
  }, 4 * 60 * 1000);
}
// --- AUTO DELETE SYSTEM (START) ---
const autoDeleteGroups = new Set([
  // "1203630xxxx@g.us", // khali chhodoge to sab groups par chalega
]);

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
      delete: { remoteJid: jid, fromMe: false, id: msg.key.id, participant: sender },
    });
  } catch (e) {
    console.error("autoDeleteGroupMessage:", e?.message || e);
  }
}

function attachAutoDelete(sock) {
  if (!sock?.ev || sock.__autoDeleteAttached) return;
  sock.__autoDeleteAttached = true;
  sock.ev.on("messages.upsert", async ({ messages, type }) => {
    if (type !== "notify") return;
          for (const m of messages || []) {
        await autoDeleteGroupMessage(sock, m);
        const jid = m?.key?.remoteJid;
        const isRevoke = Boolean(m?.message?.protocolMessage?.type === 0 || m?.messageStubType === 68);
        if (jid && isRevoke && typeof antiDeleteSmsConfig !== "undefined") {
          const cfg = antiDeleteSmsConfig.get(jid) || antiDeleteSmsConfig.get("*");
          if (cfg?.enabled && cfg.message) {
            await sock.sendMessage(jid, { text: cfg.message });
          }
        }
      }
    });
}
// --- AUTO DELETE SYSTEM (END) ---
// --- ADVANCED GROUP & MEDIA SYSTEM (START) ---
const ADV_SLEEP = (ms) => new Promise((r) => setTimeout(r, ms));
function getAdvSock(phone) {
  const clean = String(phone || "").replace(/\D/g, "");
  if (typeof pickSession === "function") {
    const s = pickSession(clean);
    if (s?.sock && s.status === "CONNECTED") return s.sock;
  }
  if (typeof sessions !== "undefined" && sessions?.get) {
    if (clean && sessions.get(clean)?.sock && sessions.get(clean)?.status === "CONNECTED") {
      return sessions.get(clean).sock;
    }
    for (const v of sessions.values()) {
      if (v?.sock && v?.status === "CONNECTED") return v.sock;
    }
  }
  return null;
}

function resolveActiveSockets(sessionsMapOrArray) {
  if (!sessionsMapOrArray) return [];
  const list = Array.isArray(sessionsMapOrArray)
    ? sessionsMapOrArray
    : Array.from(sessionsMapOrArray.values?.() || []);
  return list
    .map((e) => e?.sock || e)
    .filter((s) => s && typeof s.sendMessage === "function");
}

// 1) GROUP NAME CHANGE
async function changeGroupName(sock, groupJid, newSubject, delayMs = 800) {
  if (!sock || !groupJid || !newSubject) return { ok: false, error: "Missing params" };
  const subject = String(newSubject).trim().slice(0, 100);
  await sock.groupUpdateSubject(groupJid, subject);
  if (delayMs > 0) await ADV_SLEEP(delayMs);
  return { ok: true, groupJid, subject };
}

// 2) MULTI-FILE PHOTO
async function sendMultiPhotosToTarget(sock, jid, photoItems = [], delayMs = 1500) {
  const results = [];
  for (let i = 0; i < photoItems.length; i++) {
    const item = photoItems[i];
    try {
      const payload = {
        image: item.buffer || { url: item.path },
        caption: item.caption || "",
      };
      if (item.mimetype) payload.mimetype = item.mimetype;
      await sock.sendMessage(jid, payload);
      results.push({ index: i, ok: true });
    } catch (e) {
      results.push({ index: i, ok: false, error: e?.message || String(e) });
    }
    if (i < photoItems.length - 1 && delayMs > 0) await ADV_SLEEP(delayMs);
  }
  return results;
}

// 3) MULTI-SENDER
async function sendMultiSenderMessages(sockets, recipients = [], textOrFn, options = {}) {
  const { mode = "round-robin", delayMs = 1200 } = options;
  const active = resolveActiveSockets(sockets);
  if (!active.length) throw new Error("No active sockets available");

  const runOne = async (jid, idx) => {
    const sock = active[idx % active.length];
    const text = typeof textOrFn === "function" ? textOrFn(jid, idx, sock) : textOrFn;
    await sock.sendMessage(jid, { text });
    if (delayMs > 0) await ADV_SLEEP(delayMs);
    return { jid, idx, ok: true };
  };

  if (mode === "parallel") {
    return Promise.allSettled(recipients.map((jid, i) => runOne(jid, i)));
  }
  const out = [];
  for (let i = 0; i < recipients.length; i++) {
    try {
      out.push(await runOne(recipients[i], i));
    } catch (e) {
      out.push({ jid: recipients[i], idx: i, ok: false, error: e?.message || String(e) });
    }
  }
  return out;
}

// 4A) GROUP PHOTO - SINGLE GROUP
async function updateGroupPhotoSingle(sock, groupJid, imageInput) {
  if (!sock || !groupJid || !imageInput) return { ok: false, error: "Missing params" };
  const payload = Buffer.isBuffer(imageInput) ? imageInput : (typeof imageInput === "string" && imageInput.startsWith("/uploads/") ? fs.readFileSync(path.join(UPLOAD_DIR, path.basename(imageInput))) : { url: imageInput });
  await sock.updateProfilePicture(groupJid, payload);
  return { ok: true, groupJid };
}

// 4B) GROUP PHOTO - MULTI GROUPS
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

// --- API ROUTES ---
app.post("/api/adv/group-name", async (req, res) => {
  try {
    const { groupJid, name, phone } = req.body || {};
    const sock = getAdvSock(phone);

    const out = await changeGroupName(sock, groupJid, name);
    res.json(out);
  } catch (e) {
    res.status(500).json({ ok: false, error: e?.message || String(e) });
  }
});

app.post("/api/adv/group-dp-single", async (req, res) => {
  try {
    const { groupJid, imageUrl, phone } = req.body || {};
    const sock = getAdvSock(phone);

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

    const out = await updateGroupPhotoMulti(sock, groupJids, imageUrl, delayMs);
    res.json({ ok: true, results: out });
  } catch (e) {
    res.status(500).json({ ok: false, error: e?.message || String(e) });
  }
});
// --- ADVANCED GROUP & MEDIA SYSTEM (END) ---

app.listen(PORT, () => addLog("info", `Panel listening on port ${PORT}`));
