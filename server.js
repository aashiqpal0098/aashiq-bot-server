const express = require("express");
const multer = require("multer");
const fs = require("fs");
const path = require("path");
const os = require("os");
const pino = require("pino");
const {
  default: makeWASocket,
  useMultiFileAuthState,
  DisconnectReason,
  fetchLatestBaileysVersion
} = require("@whiskeysockets/baileys");

const app = express();
const PORT = process.env.PORT || 10000;
const PANEL_TOKEN = (process.env.PANEL_TOKEN || "").trim();
const AUTH_DIR = path.join(__dirname, "auth_session");
const UPLOAD_DIR = path.join(__dirname, "uploads");
fs.mkdirSync(AUTH_DIR, { recursive: true });
fs.mkdirSync(UPLOAD_DIR, { recursive: true });

app.use(express.json({ limit: "25mb" }));
app.use(express.urlencoded({ extended: true }));
app.use("/uploads", express.static(UPLOAD_DIR));

const upload = multer({ dest: UPLOAD_DIR });

const state = {
  startedAt: Date.now(),
  sock: null,
  status: "DISCONNECTED",
  phone: null,
  pairingCode: null,
  starting: false,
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
  if (state.logs.length > 250) state.logs.length = 250;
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

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function closeExistingSocket() {
  const oldSock = state.sock;
  state.sock = null;
  if (!oldSock) return;
  try {
    oldSock.ev?.removeAllListeners?.("connection.update");
    oldSock.ev?.removeAllListeners?.("creds.update");
    if (typeof oldSock.ws?.close === "function") oldSock.ws.close();
    else if (typeof oldSock.end === "function") oldSock.end(new Error("Replaced socket"));
  } catch (_) {}
}

// Optional API auth when PANEL_TOKEN env var is configured
app.use("/api", (req, res, next) => {
  if (!PANEL_TOKEN || req.path === "/monitor") return next();
  const token = req.get("x-panel-token") || req.query.token || "";
  if (token !== PANEL_TOKEN) {
    return res.status(401).json({ ok: false, error: "Unauthorized" });
  }
  next();
});

async function startSocket(pairingPhone = null) {
  if (state.starting && !pairingPhone) return;
  state.starting = true;

  try {
    closeExistingSocket();

    const { state: authState, saveCreds } = await useMultiFileAuthState(AUTH_DIR);
    const { version } = await fetchLatestBaileysVersion();

    state.status = "CONNECTING";
    addLog("info", `Starting Baileys v${version.join(".")}...`);

    const sock = makeWASocket({
      version,
      auth: authState,
      logger: pino({ level: "silent" }),
      printQRInTerminal: false,
      browser: ["AASHIQ PANEL", "Chrome", "120.0.0"]
    });

    state.sock = sock;
    sock.ev.on("creds.update", saveCreds);

    if (pairingPhone && !authState.creds.registered) {
      const digits = String(pairingPhone).replace(/\D/g, "");
      await sleep(2500);
      const code = await sock.requestPairingCode(digits);
      state.pairingCode = code;
      addLog("info", `Pairing code generated for ${digits}: ${code}`);
    }

    sock.ev.on("connection.update", async (update) => {
      if (state.sock !== sock) return;
      const { connection, lastDisconnect } = update;
      if (connection === "open") {
        state.status = "CONNECTED";
        state.pairingCode = null;
        state.phone = sock.user?.id?.split(":")[0] || null;
        addLog("info", `WhatsApp connected: ${state.phone || "OK"}`);
      } else if (connection === "close") {
        state.status = "DISCONNECTED";
        const code = lastDisconnect?.error?.output?.statusCode;
        addLog("warn", `Connection closed (code: ${code || "unknown"})`);
        if (code !== DisconnectReason.loggedOut) {
          setTimeout(() => startSocket(), 4000);
        } else {
          fs.rmSync(AUTH_DIR, { recursive: true, force: true });
          fs.mkdirSync(AUTH_DIR, { recursive: true });
          state.phone = null;
          addLog("warn", "Logged out. Auth folder cleared for fresh pairing.");
        }
      }
    });
  } catch (err) {
    state.status = "ERROR";
    addLog("error", `Socket error: ${err.message}`);
  } finally {
    state.starting = false;
  }
}

startSocket();

// ---------------- API ROUTES ----------------
app.get("/api/monitor", (req, res) => {
  const uptimeSec = Math.floor((Date.now() - state.startedAt) / 1000);
  const h = String(Math.floor(uptimeSec / 3600)).padStart(2, "0");
  const m = String(Math.floor((uptimeSec % 3600) / 60)).padStart(2, "0");
  const s = String(uptimeSec % 60).padStart(2, "0");
  const mem = process.memoryUsage();
  const load = os.loadavg()[0] || 0;

  res.json({
    ok: true,
    authRequired: Boolean(PANEL_TOKEN),
    status: state.status,
    phone: state.phone,
    pairingCode: state.pairingCode,
    uptime: `${h}:${m}:${s}`,
    cpuPct: Number(Math.min(99, load * 25).toFixed(1)),
    ramMb: Number((mem.rss / 1024 / 1024).toFixed(1)),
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
  state.pairingCode = null;
  await startSocket(phone);
  for (let i = 0; i < 15 && !state.pairingCode; i++) {
    await sleep(500);
  }
  res.json({ ok: true, pairingCode: state.pairingCode, status: state.status });
});

app.post("/api/upload-txt", upload.single("file"), (req, res) => {
  if (!req.file) return res.status(400).json({ ok: false, error: "No file uploaded" });
  const raw = fs.readFileSync(req.file.path, "utf8");
  fs.unlinkSync(req.file.path);
  const lines = raw
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
  res.json({ ok: true, count: lines.length, lines });
});

app.post("/api/upload-image", upload.single("image"), (req, res) => {
  if (!req.file) return res.status(400).json({ ok: false, error: "No image uploaded" });
  const ext = path.extname(req.file.originalname || ".jpg") || ".jpg";
  const finalName = `${Date.now()}${ext}`;
  const dest = path.join(UPLOAD_DIR, finalName);
  fs.renameSync(req.file.path, dest);
  res.json({ ok: true, fileName: finalName, path: dest, url: `/uploads/${finalName}` });
});

app.post("/api/send-bulk", async (req, res) => {
  if (!state.sock || state.status !== "CONNECTED") {
    return res.status(400).json({ ok: false, error: "WhatsApp not connected" });
  }

  const targetsRaw = Array.isArray(req.body.targets)
    ? req.body.targets
    : String(req.body.targets || "").split(/[\n,]+/);
  const targets = targetsRaw.map(normalizeJid).filter(Boolean);
  const message = String(req.body.message || "").trim();
  const delaySec = Math.max(0, Number(req.body.delaySec || 2));
  const repeatCount = Math.max(1, Math.min(500, Number(req.body.repeatCount || 1)));
  const imageUrl = String(req.body.imageUrl || "").trim();
  const imageFile = imageUrl ? path.join(UPLOAD_DIR, path.basename(imageUrl)) : "";

  if (!targets.length) {
    return res.status(400).json({ ok: false, error: "No valid target numbers/groups" });
  }
  if (!message && !imageFile) {
    return res.status(400).json({ ok: false, error: "Message or image required" });
  }

  const taskId = `task-${Date.now()}`;
  const task = {
    id: taskId,
    targets: targets.length,
    repeatCount,
    delaySec,
    sent: 0,
    failed: 0,
    running: true
  };
  state.tasks.unshift(task);
  res.json({ ok: true, taskId });

  (async () => {
    for (let r = 0; r < repeatCount; r++) {
      for (const jid of targets) {
        try {
          if (imageFile && fs.existsSync(imageFile)) {
            await state.sock.sendMessage(jid, {
              image: fs.readFileSync(imageFile),
              caption: message || undefined
            });
            state.stats.images += 1;
          } else {
            await state.sock.sendMessage(jid, { text: message });
          }
          state.stats.sent += 1;
          task.sent += 1;
          addLog("info", `Sent to ${jid} (${r + 1}/${repeatCount})`);
        } catch (err) {
          state.stats.failed += 1;
          task.failed += 1;
          addLog("error", `Failed ${jid}: ${err.message}`);
        }
        if (delaySec > 0) await sleep(delaySec * 1000);
      }
    }
    task.running = false;
    addLog("info", `Task ${taskId} finished`);
  })();
});

app.post("/api/spam-report", async (req, res) => {
  if (!state.sock || state.status !== "CONNECTED") {
    return res.status(400).json({ ok: false, error: "WhatsApp not connected" });
  }
  const jid = normalizeJid(req.body.target);
  const count = Math.max(1, Math.min(50, Number(req.body.count || 3)));
  const delaySec = Math.max(0, Number(req.body.delaySec || 1));
  if (!jid) return res.status(400).json({ ok: false, error: "Invalid target" });

  let okCount = 0;
  for (let i = 0; i < count; i++) {
    try {
      // Note: Baileys does not expose a guaranteed official spam-report API across versions
      addLog("warn", `Report/spam log marker ${i + 1}/${count} for ${jid}`);
      state.stats.reports += 1;
      okCount += 1;
    } catch (err) {
      addLog("error", `Report error on ${jid}: ${err.message}`);
    }
    if (delaySec > 0) await sleep(delaySec * 1000);
  }
  res.json({ ok: true, processed: okCount, target: jid, note: "Logged only (no native Baileys report API)" });
});

app.get("/api/groups", async (req, res) => {
  if (!state.sock || state.status !== "CONNECTED") {
    return res.status(400).json({ ok: false, error: "WhatsApp not connected" });
  }
  try {
    const groups = await state.sock.groupFetchAllParticipating();
    const list = Object.values(groups).map((g) => ({
      id: g.id,
      subject: g.subject,
      participants: g.participants?.length || 0
    }));
    res.json({ ok: true, groups: list });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

app.post("/api/group-rename", async (req, res) => {
  if (!state.sock || state.status !== "CONNECTED") {
    return res.status(400).json({ ok: false, error: "WhatsApp not connected" });
  }
  const jid = normalizeGroupJid(req.body.groupId);
  const name = String(req.body.name || "").trim();
  if (!jid || !name) {
    return res.status(400).json({ ok: false, error: "Valid @g.us Group ID & name required" });
  }

  try {
    await state.sock.groupUpdateSubject(jid, name);
    addLog("info", `Renamed group ${jid} -> ${name}`);
    res.json({ ok: true });
  } catch (err) {
    addLog("error", `Rename failed: ${err.message}`);
    res.status(500).json({ ok: false, error: err.message });
  }
});

app.post("/api/profile-rename", async (req, res) => {
  if (!state.sock || state.status !== "CONNECTED") {
    return res.status(400).json({ ok: false, error: "WhatsApp not connected" });
  }
  const name = String(req.body.name || "").trim();
  if (!name) return res.status(400).json({ ok: false, error: "Profile name required" });
  try {
    await state.sock.updateProfileName(name);
    addLog("info", `Updated profile name -> ${name}`);
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

app.post("/api/logs/clear", (req, res) => {
  state.logs = [];
  res.json({ ok: true });
});

// ---------------- DASHBOARD UI ----------------
app.get(["/", "/dashboard"], (req, res) => {
  res.type("html").send(`<!doctype html>
<html>
<head>
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>AASHIQ BOT PANEL</title>
<style>
body{margin:0;background:#090d16;color:#e6edf7;font-family:system-ui,sans-serif;padding:14px 14px 78px}
.card{background:#121a2b;border:1px solid #22304d;border-radius:14px;padding:14px;margin-bottom:12px}
.row{display:flex;justify-content:space-between;align-items:center;gap:8px}
.grid{display:grid;grid-template-columns:1fr 1fr;gap:10px}
.badge{padding:5px 10px;border-radius:999px;background:#16382c;color:#4ade80;font-size:12px;font-weight:700}
input,textarea,button{width:100%;box-sizing:border-box;margin-top:8px;padding:10px;border-radius:10px;border:1px solid #2b3c5e;background:#0c1220;color:#fff}
button{background:#2563eb;border:none;font-weight:700;cursor:pointer}
button.danger{background:#dc2626}
.code{font-size:24px;letter-spacing:4px;font-weight:800;color:#38bdf8;text-align:center;padding:8px}
.nav{position:fixed;left:0;right:0;bottom:0;background:#0d1322;border-top:1px solid #22304d;display:grid;grid-template-columns:repeat(4,1fr)}
.nav button{margin:0;border-radius:0;background:none;padding:12px 4px;font-size:12px;color:#94a3b8}
.nav button.active{color:#38bdf8;background:#131d33}
.log{font-size:12px;border-bottom:1px solid #1d2942;padding:6px 0;word-break:break-word}
.grp{padding:8px;border:1px solid #22304d;border-radius:10px;margin-top:8px;font-size:13px}
</style>
</head>
<body>
  <div class="card row">
    <div><b>AASHIQ BOT PANEL</b><div id="phone" style="font-size:12px;color:#94a3b8">No session</div></div>
    <span id="status" class="badge">CHECKING</span>
  </div>

  <div id="tab-monitor">
    <div class="grid">
      <div class="card"><div style="font-size:11px;color:#94a3b8">UPTIME</div><b id="uptime">00:00:00</b></div>
      <div class="card"><div style="font-size:11px;color:#94a3b8">CPU / RAM</div><b id="cpuram">0% / 0MB</b></div>
      <div class="card"><div style="font-size:11px;color:#94a3b8">SENT</div><b id="sent">0</b></div>
      <div class="card"><div style="font-size:11px;color:#94a3b8">IMAGES</div><b id="images">0</b></div>
    </div>
    <div class="card">
      <b>LIVE LOGS</b>
      <button class="danger" onclick="clearLogs()">CLEAR LOGS</button>
      <div id="logs"></div>
    </div>
  </div>

  <div id="tab-sessions" style="display:none">
    <div class="card">
      <b>PAIRING CODE (8-DIGIT / WA CODE)</b>
      <input id="panelToken" type="password" placeholder="Optional PANEL_TOKEN (if set)">
      <input id="pairPhone" placeholder="917084856843">
      <button onclick="requestPair()">GET PAIRING CODE</button>
      <div id="pairCode" class="code">--------</div>
    </div>
    <div class="card">
      <b>PROFILE NAME CHANGER</b>
      <input id="profileName" placeholder="New WhatsApp profile name">
      <button onclick="renameProfile()">UPDATE PROFILE NAME</button>
    </div>
  </div>

  <div id="tab-sender" style="display:none">
    <div class="card">
      <b>MESSAGE + IMAGE SENDER</b>
      <input type="file" accept=".txt" onchange="uploadTxt(this)">
      <textarea id="targets" rows="4" placeholder="Numbers or group JIDs (one per line)"></textarea>
      <textarea id="msg" rows="3" placeholder="Message / Caption"></textarea>
      <div class="grid">
        <input id="delaySec" type="number" value="2" placeholder="Delay (sec)">
        <input id="repeatCount" type="number" value="1" placeholder="Repeat">
      </div>
      <input type="file" accept="image/*" onchange="uploadImg(this)">
      <input id="imageUrl" placeholder="Uploaded image URL (auto-filled)">
      <button onclick="sendBulk()">START SENDING</button>
    </div>
    <div class="card">
      <b>SPAM / REPORT ACTION</b>
      <input id="reportTarget" placeholder="Target number or group JID">
      <div class="grid">
        <input id="reportCount" type="number" value="3">
        <input id="reportDelay" type="number" value="1">
      </div>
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
      <button onclick="renameGroup()">CHANGE GROUP NAME</button>
    </div>
  </div>

  <div class="nav">
    <button class="active" onclick="showTab('monitor',this)">MONITOR</button>
    <button onclick="showTab('sessions',this)">PAIR</button>
    <button onclick="showTab('sender',this)">SENDER</button>
    <button onclick="showTab('group',this)">GROUP</button>
  </div>

<script>
function escapeHtml(s){
  return String(s||"").replace(/[&<>"']/g,m=>({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;"}[m]));
}
function apiHeaders(extra={}){
  const h = Object.assign({}, extra);
  const t = panelToken.value.trim();
  if(t) h["x-panel-token"] = t;
  return h;
}
function showTab(name, el){
  ["monitor","sessions","sender","group"].forEach(t=>{
    document.getElementById("tab-"+t).style.display = t===name ? "block" : "none";
  });
  document.querySelectorAll(".nav button").forEach(b=>b.classList.remove("active"));
  if(el) el.classList.add("active");
}
async function refresh(){
  try{
    const r = await fetch("/api/monitor");
    const d = await r.json();
    status.textContent = d.status;
    phone.textContent = d.phone ? "Connected: " + d.phone : "Not connected";
    uptime.textContent = d.uptime;
    cpuram.textContent = d.cpuPct + "% / " + d.ramMb + "MB";
    sent.textContent = d.stats.sent;
    images.textContent = d.stats.images;
    if(d.pairingCode) pairCode.textContent = d.pairingCode;
    logs.innerHTML = d.logs.map(l=>'<div class="log">['+escapeHtml(l.level)+'] '+escapeHtml(l.message)+'</div>').join("");
  }catch(e){ status.textContent = "OFFLINE"; }
}
async function requestPair(){
  const r = await fetch("/api/pair",{method:"POST",headers:apiHeaders({"Content-Type":"application/json"}),body:JSON.stringify({phone:pairPhone.value})});
  const d = await r.json();
  pairCode.textContent = d.pairingCode || d.error || "WAIT";
}
async function uploadTxt(inp){
  if(!inp.files[0]) return;
  const fd = new FormData(); fd.append("file", inp.files[0]);
  const r = await fetch("/api/upload-txt",{method:"POST",headers:apiHeaders(),body:fd});
  const d = await r.json();
  if(d.ok) targets.value = d.lines.join("\\n");
}
async function uploadImg(inp){
  if(!inp.files[0]) return;
  const fd = new FormData(); fd.append("image", inp.files[0]);
  const r = await fetch("/api/upload-image",{method:"POST",headers:apiHeaders(),body:fd});
  const d = await r.json();
  if(d.ok) imageUrl.value = d.url;
}
async function sendBulk(){
  const r = await fetch("/api/send-bulk",{method:"POST",headers:apiHeaders({"Content-Type":"application/json"}),body:JSON.stringify({
    targets: targets.value, message: msg.value, delaySec: delaySec.value, repeatCount: repeatCount.value, imageUrl: imageUrl.value
  })});
  const d = await r.json();
  alert(d.ok ? "Task started: " + d.taskId : d.error);
}
async function sendReport(){
  const r = await fetch("/api/spam-report",{method:"POST",headers:apiHeaders({"Content-Type":"application/json"}),body:JSON.stringify({
    target: reportTarget.value, count: reportCount.value, delaySec: reportDelay.value
  })});
  const d = await r.json();
  alert(d.ok ? "Processed: " + d.processed : d.error);
}
async function fetchGroups(){
  const r = await fetch("/api/groups",{headers:apiHeaders()});
  const d = await r.json();
  if(!d.ok) return alert(d.error);
  const box = document.getElementById("groupList");
  box.innerHTML = d.groups.map(g=>'<div class="grp" data-gid="'+escapeHtml(g.id)+'"><b>'+escapeHtml(g.subject)+'</b><br><small>'+escapeHtml(g.id)+' ('+Number(g.participants||0)+')</small></div>').join("");
  box.querySelectorAll(".grp").forEach(el=>{
    el.onclick = ()=>{ groupId.value = el.dataset.gid || ""; };
  });
}
async function renameGroup(){
  const r = await fetch("/api/group-rename",{method:"POST",headers:apiHeaders({"Content-Type":"application/json"}),body:JSON.stringify({groupId:groupId.value,name:groupName.value})});
  const d = await r.json();
  alert(d.ok ? "Group renamed" : d.error);
}
async function renameProfile(){
  const r = await fetch("/api/profile-rename",{method:"POST",headers:apiHeaders({"Content-Type":"application/json"}),body:JSON.stringify({name:profileName.value})});
  const d = await r.json();
  alert(d.ok ? "Profile name updated" : d.error);
}
async function clearLogs(){ await fetch("/api/logs/clear",{method:"POST",headers:apiHeaders()}); refresh(); }
refresh(); setInterval(refresh, 3000);
</script>
</body>
</html>`);
});

app.listen(PORT, () => addLog("info", `Panel listening on port ${PORT}`));
