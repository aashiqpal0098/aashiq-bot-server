const express = require("express");
const os = require("os");
const app = express();

app.use(express.json({ limit: "15mb" }));
app.use(express.urlencoded({ extended: true, limit: "15mb" }));

const PORT = process.env.PORT || 3000;
const startedAt = Date.now();
const GRAPH_VERSION = process.env.GRAPH_VERSION || "v21.0";
const PHONE_NUMBER_ID = process.env.PHONE_NUMBER_ID || "1571288479391114";
const WHATSAPP_TOKEN = process.env.WHATSAPP_TOKEN || process.env.ACCESS_TOKEN || "";
const VERIFY_TOKEN = process.env.VERIFY_TOKEN || "aashiq_verify_token";

const state = {
  running: false,
  paused: false,
  stopRequested: false,
  stats: {
    msgSent: 0,
    imgSent: 0,
    failed: 0,
    queued: 0,
  },
  sessions: [
    { id: "Aashiq_Main", label: "Aashiq", phone: "917084856843", status: "CLOUD_READY" },
  ],
  tasks: [],
  mediaList: [],
  logs: [],
  pairing: {
    sessionName: "",
    phone: "",
    status: "CLOUD_API_ONLY",
    updatedAt: null,
  },
};

function addLog(level, message) {
  state.logs.unshift({
    id: Date.now() + "-" + Math.random().toString(36).slice(2, 7),
    time: new Date().toISOString(),
    level,
    message,
  });
  if (state.logs.length > 400) state.logs.pop();
  console.log("[" + level.toUpperCase() + "] " + message);
}

function normalizePhone(raw) {
  return String(raw || "").replace(/[^\d]/g, "");
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function formatUptime(ms) {
  const sec = Math.floor(ms / 1000);
  const h = String(Math.floor(sec / 3600)).padStart(2, "0");
  const m = String(Math.floor((sec % 3600) / 60)).padStart(2, "0");
  const s = String(sec % 60).padStart(2, "0");
  return h + ":" + m + ":" + s;
}

async function sendCloudText(to, body) {
  const cleanTo = normalizePhone(to);
  if (!cleanTo) throw new Error("Invalid phone number");
  if (!WHATSAPP_TOKEN) throw new Error("WHATSAPP_TOKEN / ACCESS_TOKEN missing");

  const url = "https://graph.facebook.com/" + GRAPH_VERSION + "/" + PHONE_NUMBER_ID + "/messages";
  const res = await fetch(url, {
    method: "POST",
    headers: {
      Authorization: "Bearer " + WHATSAPP_TOKEN,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      messaging_product: "whatsapp",
      recipient_type: "individual",
      to: cleanTo,
      type: "text",
      text: { preview_url: false, body: String(body) },
    }),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data?.error?.message || "Graph API HTTP " + res.status);
  return data;
}

async function sendCloudMedia(to, mediaType, ref, caption) {
  const cleanTo = normalizePhone(to);
  if (!cleanTo) throw new Error("Invalid phone number");
  if (!WHATSAPP_TOKEN) throw new Error("WHATSAPP_TOKEN / ACCESS_TOKEN missing");

  const isUrl = /^https?:\/\//i.test(ref);
  const payload = isUrl
    ? { link: ref, ...(caption ? { caption } : {}) }
    : { id: ref, ...(caption ? { caption } : {}) };

  const url = "https://graph.facebook.com/" + GRAPH_VERSION + "/" + PHONE_NUMBER_ID + "/messages";
  const res = await fetch(url, {
    method: "POST",
    headers: {
      Authorization: "Bearer " + WHATSAPP_TOKEN,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      messaging_product: "whatsapp",
      recipient_type: "individual",
      to: cleanTo,
      type: mediaType,
      [mediaType]: payload,
    }),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data?.error?.message || "Graph API HTTP " + res.status);
  return data;
}

app.get("/", (req, res) => {
  res.json({
    ok: true,
    service: "AASHIQ BOT SERVER",
    tokenConfigured: Boolean(WHATSAPP_TOKEN),
    phoneNumberId: PHONE_NUMBER_ID,
    dashboard: "/dashboard",
  });
});

app.get("/webhook", (req, res) => {
  if (req.query["hub.mode"] === "subscribe" && req.query["hub.verify_token"] === VERIFY_TOKEN) {
    return res.status(200).send(req.query["hub.challenge"]);
  }
  return res.sendStatus(403);
});

app.post("/webhook", (req, res) => {
  addLog("info", "Webhook event received");
  res.sendStatus(200);
});

app.get("/api/monitor", (req, res) => {
  const mem = process.memoryUsage();
  const load = os.loadavg()[0] || 0;
  const cpuEst = Math.min(99, Math.max(1, Number(((load / Math.max(1, os.cpus().length)) * 100).toFixed(1))));
  res.json({
    ok: true,
    tokenConfigured: Boolean(WHATSAPP_TOKEN),
    phoneNumberId: PHONE_NUMBER_ID,
    uptime: formatUptime(Date.now() - startedAt),
    cpuPct: cpuEst,
    ramMb: Number((mem.rss / 1024 / 1024).toFixed(1)),
    activeSessions: state.sessions.length,
    stats: state.stats,
    tasks: state.tasks,
    logs: state.logs.slice(0, 120),
  });
});

app.get("/api/sessions", (req, res) => res.json({ ok: true, sessions: state.sessions }));

app.delete("/api/sessions/:id", (req, res) => {
  state.sessions = state.sessions.filter((s) => s.id !== req.params.id);
  addLog("warn", "Removed session " + req.params.id);
  res.json({ ok: true });
});

app.post("/api/pair/request", (req, res) => {
  const sessionName = String(req.body?.sessionName || "").trim();
  const phone = normalizePhone(req.body?.phone);
  if (phone.length < 10) {
    return res.status(400).json({ ok: false, error: "Country code ke saath valid number daalein" });
  }
  state.pairing = {
    sessionName: sessionName || "Session_" + phone.slice(-4),
    phone,
    status: "CLOUD_API_ONLY",
    updatedAt: new Date().toISOString(),
  };
  addLog("warn", "Pairing requested for " + phone + " (Cloud API server does not support Baileys 8-digit code)");
  res.json({
    ok: false,
    error: "Render Cloud API server par 8-digit Baileys pairing code nahi ban sakta. Alag Baileys worker chahiye.",
    pairing: state.pairing,
  });
});

app.get("/api/media", (req, res) => res.json({ ok: true, media: state.mediaList }));

app.post("/api/media", (req, res) => {
  const label = String(req.body?.label || "Asset").trim();
  const type = ["image", "video", "document", "audio"].includes(req.body?.type) ? req.body.type : "image";
  const ref = String(req.body?.ref || "").trim();
  if (!ref) return res.status(400).json({ ok: false, error: "URL or Media ID required" });
  const item = { id: "m_" + Date.now().toString(36), label, type, ref };
  state.mediaList.unshift(item);
  addLog("info", "Saved media: " + label);
  res.json({ ok: true, item });
});

app.post("/api/tasks/:id/delay", (req, res) => {
  const delaySec = Math.max(2, Number(req.body?.delaySec) || 5);
  const task = state.tasks.find((t) => t.id === req.params.id);
  if (!task) return res.status(404).json({ ok: false, error: "Task not found" });
  task.delaySec = delaySec;
  addLog("info", "Updated delay for task " + task.type + " to " + delaySec + "s");
  res.json({ ok: true, task });
});

app.post("/api/tasks/:id/stop", (req, res) => {
  const task = state.tasks.find((t) => t.id === req.params.id);
  if (!task) return res.status(404).json({ ok: false, error: "Task not found" });
  task.stopRequested = true;
  task.status = "STOPPING";
  addLog("warn", "Stopping task " + task.type);
  res.json({ ok: true });
});

app.post("/api/sender/start", async (req, res) => {
  const session = String(req.body?.session || "Aashiq");
  const targetType = String(req.body?.targetType || "Single Number");
  const recipients = (req.body?.recipients || []).map(normalizePhone).filter(Boolean);
  const messages = (req.body?.messages || []).map((m) => String(m).trim()).filter(Boolean);
  const prefix = String(req.body?.prefix || "").trim();
  const suffix = String(req.body?.suffix || "").trim();
  const mentions = String(req.body?.mentions || "").trim();
  const delaySec = Math.max(2, Number(req.body?.delaySec) || 5);
  const mode = req.body?.mode === "media" ? "media" : "text";
  const mediaId = String(req.body?.mediaId || "");
  const caption = String(req.body?.caption || "");

  if (!recipients.length) return res.status(400).json({ ok: false, error: "Recipient number required" });
  if (mode === "text" && !messages.length) return res.status(400).json({ ok: false, error: "Message text required" });

  const task = {
    id: "t_" + Date.now().toString(36),
    type: mode === "media" ? "MEDIA SEND" : "TXT SENDER",
    session,
    target: recipients.join(", ") + " (" + targetType + ")",
    delaySec,
    sent: 0,
    failed: 0,
    status: "RUNNING",
    stopRequested: false,
    startedAt: Date.now(),
  };
  state.tasks.unshift(task);
  state.stats.queued += recipients.length;
  addLog("info", "Started " + task.type + " for " + recipients.length + " target(s)");
  res.json({ ok: true, task });

  (async () => {
    try {
      for (let i = 0; i < recipients.length; i++) {
        if (task.stopRequested) break;
        const to = recipients[i];
        try {
          if (mode === "media" && mediaId) {
            const m = state.mediaList.find((x) => x.id === mediaId);
            await sendCloudMedia(to, m ? m.type : "image", m ? m.ref : mediaId, caption);
            task.sent += 1;
            state.stats.imgSent += 1;
          } else {
            const base = messages[i % messages.length];
            const parts = [];
            if (prefix) parts.push(prefix);
            parts.push(base);
            if (suffix) parts.push(suffix);
            if (mentions) parts.push(mentions);
            await sendCloudText(to, parts.join(" "));
            task.sent += 1;
            state.stats.msgSent += 1;
          }
          addLog("success", "Sent to " + to);
        } catch (err) {
          task.failed += 1;
          state.stats.failed += 1;
          addLog("error", "Failed " + to + ": " + err.message);
        } finally {
          state.stats.queued = Math.max(0, state.stats.queued - 1);
        }
        if (i < recipients.length - 1 && !task.stopRequested) {
          await sleep(task.delaySec * 1000);
        }
      }
    } finally {
      task.status = task.stopRequested ? "STOPPED" : "DONE";
      state.tasks = state.tasks.filter((t) => t.id !== task.id || t.status === "RUNNING");
      addLog("info", "Task finished: " + task.type);
    }
  })();
});

app.post("/api/group/action", (req, res) => {
  const action = String(req.body?.action || "GROUP_ACTION");
  const groupId = String(req.body?.groupId || "Cloud Group").trim();
  const delaySec = Math.max(3, Number(req.body?.delaySec) || 10);
  addLog("warn", "Group action [" + action + "] queued for " + groupId + " (Cloud API does not support live group loop mutations)");
  res.json({
    ok: false,
    error: "Cloud API se Group Name/DP/Description loop nahi chalta; iske liye alag Baileys session worker chahiye.",
    action,
    groupId,
    delaySec,
  });
});

app.post("/api/logs/clear", (req, res) => {
  state.logs = [];
  res.json({ ok: true });
});

app.get("/dashboard", (req, res) => {
  res.type("html").send(`<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>Aashiq Bot Server</title>
  <style>
    :root {
      --bg:#060b14; --card:#0d1626; --card2:#121e33; --border:#20324d;
      --text:#e8f0ff; --muted:#8fa4c4; --green:#16c784; --blue:#2563eb; --red:#ef4444; --purple:#8b5cf6;
    }
    * { box-sizing:border-box; font-family:system-ui,-apple-system,Segoe UI,Roboto,sans-serif; }
    body { margin:0; background:radial-gradient(circle at top,#0f1e36 0%,var(--bg) 55%); color:var(--text); padding:14px 12px 92px; }
    .wrap { max-width:580px; margin:0 auto; }
    .hdr { display:flex; align-items:center; justify-content:space-between; background:var(--card); border:1.5px solid var(--border); border-radius:16px; padding:12px 14px; margin-bottom:12px; }
    .hdr-title { font-weight:800; font-size:15px; letter-spacing:0.6px; }
    .badge { background:rgba(22,199,132,0.14); color:var(--green); border:1px solid rgba(22,199,132,0.35); border-radius:999px; padding:5px 10px; font-size:11px; font-weight:800; }
    .grid2 { display:grid; grid-template-columns:repeat(2,1fr); gap:10px; margin-bottom:12px; }
    .kpi { background:var(--card); border:1.5px solid var(--border); border-radius:16px; padding:13px; }
    .kpi .lbl { font-size:10.5px; color:var(--muted); font-weight:800; letter-spacing:0.6px; }
    .kpi .val { font-size:22px; font-weight:900; margin-top:4px; }
    .kpi .sub { font-size:11px; color:var(--green); margin-top:3px; }
    .card { background:var(--card); border:1.5px solid var(--border); border-radius:18px; padding:14px; margin-bottom:12px; }
    .title { font-size:13px; font-weight:800; letter-spacing:0.6px; margin-bottom:10px; color:var(--green); }
    label { display:block; font-size:11px; color:var(--muted); font-weight:700; margin:10px 0 5px; text-transform:uppercase; }
    input,select,textarea { width:100%; background:var(--bg); color:var(--text); border:1.5px solid var(--border); border-radius:12px; padding:11px 12px; font-size:13.5px; outline:none; }
    textarea { min-height:82px; resize:vertical; }
    .row2 { display:grid; grid-template-columns:1fr 1fr; gap:10px; }
    .btn { width:100%; border:0; border-radius:14px; padding:12px 14px; font-weight:800; font-size:13px; cursor:pointer; margin-top:10px; color:#fff; }
    .btn-green { background:var(--green); color:#04140d; }
    .btn-blue { background:var(--blue); }
    .btn-purple { background:var(--purple); }
    .btn-red { background:var(--red); }
    .task { background:var(--card2); border:1px solid var(--border); border-radius:14px; padding:12px; margin-bottom:10px; }
    .task-top { display:flex; justify-content:space-between; align-items:center; font-size:12px; font-weight:800; margin-bottom:6px; }
    .task-meta { font-size:12px; color:var(--muted); margin-bottom:8px; }
    .task-ctrl { display:flex; gap:8px; align-items:center; }
    .task-ctrl input { width:72px; padding:8px; }
    .task-ctrl .btn { margin-top:0; padding:9px 12px; width:auto; }
    .page { display:none; }
    .page.active { display:block; }
    .log { font-size:12px; border-bottom:1px solid var(--border); padding:8px 2px; }
    .nav { position:fixed; left:0; right:0; bottom:0; background:rgba(7,13,24,0.96); border-top:1.5px solid var(--border); display:grid; grid-template-columns:repeat(4,1fr); padding:8px 4px 12px; }
    .nav button { background:none; border:0; color:var(--muted); font-size:10.5px; font-weight:800; display:flex; flex-direction:column; align-items:center; gap:3px; cursor:pointer; }
    .nav button.active { color:var(--green); }
    .file-lbl { display:block; text-align:center; background:var(--card2); border:1px solid var(--border); border-radius:12px; padding:10px; font-size:12.5px; font-weight:700; cursor:pointer; }
    input[type="file"] { display:none; }
    .note { font-size:12px; color:var(--muted); background:var(--card2); border:1px dashed var(--border); border-radius:12px; padding:10px; margin-top:10px; }
  </style>
</head>
<body>
  <div class="wrap">
    <div class="hdr">
      <div class="hdr-title">ASHU / AASHIQ SERVER</div>
      <div id="hdrStatus" class="badge">CHECKING</div>
    </div>

    <section id="p-monitor" class="page active">
      <div class="grid2">
        <div class="kpi"><div class="lbl">SERVER UPTIME</div><div id="kUptime" class="val">00:00:00</div><div class="sub">Render Node</div></div>
        <div class="kpi"><div class="lbl">CPU / RAM LOAD</div><div id="kLoad" class="val">0% / 0MB</div><div id="kSess" class="sub">0 Active Sessions</div></div>
        <div class="kpi"><div class="lbl">MESSAGES SENT</div><div id="kMsg" class="val">0</div><div class="sub">Live Counter</div></div>
        <div class="kpi"><div class="lbl">IMAGES / MEDIA</div><div id="kImg" class="val">0</div><div class="sub">Live Counter</div></div>
      </div>
      <div class="card">
        <div class="title">RUNNING TASKS</div>
        <div id="tasksBox"><div class="note">No active tasks.</div></div>
      </div>
      <div class="card">
        <div class="title">LIVE LOGS</div>
        <button class="btn btn-red" style="margin-top:0;margin-bottom:8px;" onclick="clearLogs()">CLEAR LOGS</button>
        <div id="logsBox"></div>
      </div>
    </section>

    <section id="p-sessions" class="page">
      <div class="card">
        <div class="title">LINK NEW WHATSAPP (PAIRING CODE)</div>
        <label>Session Name (Unique ID)</label>
        <input id="pairName" placeholder="Aashiq_Main_1" />
        <label>WhatsApp Number (Country code ke saath)</label>
        <input id="pairPhone" placeholder="917084856843" />
        <button class="btn btn-green" onclick="requestPair()">GET 8-DIGIT PAIRING CODE</button>
        <div id="pairMsg" class="note">Cloud API server par real 8-digit pairing code ke liye alag Baileys worker chahiye.</div>
      </div>
      <div class="card">
        <div class="title">CONNECTED SESSIONS</div>
        <div id="sessionsBox"></div>
      </div>
    </section>

    <section id="p-sender" class="page">
      <div class="card">
        <div class="title">NON-STOP TXT & MEDIA SENDER</div>
        <label>Active Session</label>
        <select id="sendSession"><option value="Aashiq">Aashiq (917084856843)</option></select>
        <div class="row2">
          <div><label>Target Type</label><select id="targetType"><option>Single Number</option><option>Broadcast List</option></select></div>
          <div><label>Delay (Seconds)</label><input id="sendDelay" type="number" min="2" value="5" /></div>
        </div>
        <label>Target Numbers (1 per line)</label>
        <textarea id="sendTargets" placeholder="917084856843"></textarea>
        <label class="file-lbl" for="txtFile">UPLOAD .TXT RECIPIENTS</label>
        <input id="txtFile" type="file" accept=".txt" />
        <div class="row2">
          <div><label>Prefix (Optional)</label><input id="sendPrefix" placeholder="Prefix" /></div>
          <div><label>Suffix (Optional)</label><input id="sendSuffix" placeholder="Suffix" /></div>
        </div>
        <label>Mention Numbers (Optional)</label>
        <input id="sendMentions" placeholder="919811111111" />
        <label>Mode</label>
        <select id="sendMode" onchange="toggleSendMode()">
          <option value="text">Text Messages</option>
          <option value="media">Saved Media Asset</option>
        </select>
        <div id="mediaPickerWrap" style="display:none;">
          <label>Saved Media</label>
          <select id="sendMediaId"></select>
          <label>Caption</label>
          <input id="sendCaption" placeholder="Optional caption" />
        </div>
        <div id="textPickerWrap">
          <label>Messages (1 per line)</label>
          <textarea id="sendMessages" placeholder="Hello&#10;Kaise ho"></textarea>
        </div>
        <button class="btn btn-green" onclick="startSender()">START SENDING</button>
      </div>
      <div class="card">
        <div class="title">MEDIA REGISTRY</div>
        <label>Label</label><input id="mLabel" placeholder="Banner" />
        <label>Type</label><select id="mType"><option>image</option><option>video</option><option>document</option><option>audio</option></select>
        <label>HTTPS URL or Media ID</label><input id="mRef" placeholder="https://..." />
        <button class="btn btn-blue" onclick="saveMedia()">SAVE MEDIA</button>
        <div id="mediaBox" style="margin-top:10px;"></div>
      </div>
    </section>

    <section id="p-group" class="page">
      <div class="card">
        <div class="title">GROUP CONTROLS (CLOUD NOTICE)</div>
        <label>Group ID / Name</label>
        <input id="grpId" placeholder="Wp server testing gc" />
        <label>Group Name Loop Text</label>
        <textarea id="grpNameText" placeholder="Har line alag name"></textarea>
        <div class="row2">
          <div><label>Mode</label><select><option>Non-Stop Loop</option></select></div>
          <div><label>Delay (s)</label><input id="grpDelay" type="number" min="3" value="10" /></div>
        </div>
        <button class="btn btn-purple" onclick="groupAction('GROUP_NAME')">APPLY GROUP NAME</button>
        <button class="btn btn-blue" onclick="groupAction('GROUP_DP')">UPDATE GROUP ICON</button>
        <button class="btn btn-green" onclick="groupAction('GROUP_DESC')">UPDATE GROUP DESC</button>
        <div class="note">Note: Cloud API mein group name/DP/desc loop supported nahi hai; ye buttons status/log test ke liye hain.</div>
      </div>
    </section>
  </div>

  <nav class="nav">
    <button class="active" data-p="monitor"><span>📊</span><span>MONITOR</span></button>
    <button data-p="sessions"><span>🔗</span><span>SESSIONS</span></button>
    <button data-p="sender"><span>💬</span><span>SENDER</span></button>
    <button data-p="group"><span>👥</span><span>GROUP</span></button>
  </nav>

  <script>
    document.querySelectorAll(".nav button").forEach((b) => {
      b.addEventListener("click", () => {
        document.querySelectorAll(".nav button").forEach((x) => x.classList.remove("active"));
        b.classList.add("active");
        document.querySelectorAll(".page").forEach((p) => p.classList.remove("active"));
        document.getElementById("p-" + b.dataset.p).classList.add("active");
        refresh();
      });
    });

    function toggleSendMode() {
      const isMedia = document.getElementById("sendMode").value === "media";
      document.getElementById("mediaPickerWrap").style.display = isMedia ? "block" : "none";
      document.getElementById("textPickerWrap").style.display = isMedia ? "none" : "block";
    }

    document.getElementById("txtFile").addEventListener("change", async (e) => {
      const f = e.target.files?.[0];
      if (!f) return;
      const t = await f.text();
      const el = document.getElementById("sendTargets");
      el.value = (el.value.trim() ? el.value.trim() + "\\n" : "") + t.trim();
    });

    async function requestPair() {
      const sessionName = document.getElementById("pairName").value;
      const phone = document.getElementById("pairPhone").value;
      const r = await fetch("/api/pair/request", {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ sessionName, phone }),
      });
      const d = await r.json();
      document.getElementById("pairMsg").textContent = d.error || "Done";
      refresh();
    }

    async function saveMedia() {
      const label = document.getElementById("mLabel").value;
      const type = document.getElementById("mType").value;
      const ref = document.getElementById("mRef").value;
      const r = await fetch("/api/media", {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ label, type, ref }),
      });
      const d = await r.json();
      if (!d.ok) return alert(d.error || "Failed");
      document.getElementById("mLabel").value = "";
      document.getElementById("mRef").value = "";
      refresh();
    }

    async function startSender() {
      const recipients = document.getElementById("sendTargets").value.split(/[\\n,]+/).map((s) => s.trim()).filter(Boolean);
      const messages = document.getElementById("sendMessages").value.split(/\\n+/).map((s) => s.trim()).filter(Boolean);
      const body = {
        session: document.getElementById("sendSession").value,
        targetType: document.getElementById("targetType").value,
        delaySec: Number(document.getElementById("sendDelay").value || 5),
        prefix: document.getElementById("sendPrefix").value,
        suffix: document.getElementById("sendSuffix").value,
        mentions: document.getElementById("sendMentions").value,
        mode: document.getElementById("sendMode").value,
        mediaId: document.getElementById("sendMediaId").value,
        caption: document.getElementById("sendCaption").value,
        recipients, messages,
      };
      const r = await fetch("/api/sender/start", {
        method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body),
      });
      const d = await r.json();
      alert(d.ok ? "Task started" : (d.error || "Failed"));
      refresh();
    }

    async function updateTaskDelay(id) {
      const delaySec = Number(document.getElementById("d_" + id).value || 5);
      await fetch("/api/tasks/" + id + "/delay", {
        method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ delaySec }),
      });
      refresh();
    }

    async function stopTask(id) {
      await fetch("/api/tasks/" + id + "/stop", { method: "POST" });
      refresh();
    }

    async function groupAction(action) {
      const r = await fetch("/api/group/action", {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action,
          groupId: document.getElementById("grpId").value,
          delaySec: Number(document.getElementById("grpDelay").value || 10),
        }),
      });
      const d = await r.json();
      alert(d.error || "Queued");
      refresh();
    }

    async function delSession(id) {
      await fetch("/api/sessions/" + id, { method: "DELETE" });
      refresh();
    }

    async function clearLogs() {
      await fetch("/api/logs/clear", { method: "POST" });
      refresh();
    }

    async function refresh() {
      try {
        const [mRes, sRes, medRes] = await Promise.all([
          fetch("/api/monitor"), fetch("/api/sessions"), fetch("/api/media"),
        ]);
        const m = await mRes.json();
        const s = await sRes.json();
        const med = await medRes.json();

        document.getElementById("hdrStatus").textContent = m.tokenConfigured ? "TOKEN READY" : "NO TOKEN";
        document.getElementById("kUptime").textContent = m.uptime || "00:00:00";
        document.getElementById("kLoad").textContent = (m.cpuPct || 0) + "% / " + (m.ramMb || 0) + "MB";
        document.getElementById("kSess").textContent = (m.activeSessions || 0) + " Active Sessions";
        document.getElementById("kMsg").textContent = m.stats?.msgSent ?? 0;
        document.getElementById("kImg").textContent = m.stats?.imgSent ?? 0;

        const tasks = m.tasks || [];
        document.getElementById("tasksBox").innerHTML = tasks.length
          ? tasks.map((t) => '<div class="task"><div class="task-top"><span>' + t.type + '</span><span>' + t.status + ' (' + t.sent + ' SENT)</span></div><div class="task-meta">Session: ' + t.session + ' | Target: ' + t.target + '</div><div class="task-ctrl"><input id="d_' + t.id + '" type="number" min="2" value="' + t.delaySec + '" /><button class="btn btn-blue" onclick="updateTaskDelay(\'' + t.id + '\')">Save</button><button class="btn btn-red" onclick="stopTask(\'' + t.id + '\')">Stop</button></div></div>').join("")
          : '<div class="note">No active tasks.</div>';

        const sess = s.sessions || [];
        document.getElementById("sessionsBox").innerHTML = sess.length
          ? sess.map((x) => '<div class="task"><div class="task-top"><span>' + x.label + ' (+' + x.phone + ')</span><button class="btn btn-red" style="margin:0;padding:6px 10px;width:auto;" onclick="delSession(\'' + x.id + '\')">Delete</button></div></div>').join("")
          : '<div class="note">No sessions.</div>';

        const items = med.media || [];
        document.getElementById("sendMediaId").innerHTML = items.map((x) => '<option value="' + x.id + '">' + x.label + ' (' + x.type + ')</option>').join("");
        document.getElementById("mediaBox").innerHTML = items.map((x) => '<div class="log"><strong>' + x.label + '</strong> [' + x.type + '] - ' + x.ref + '</div>').join("");

        const logs = m.logs || [];
        document.getElementById("logsBox").innerHTML = logs.length
          ? logs.map((l) => '<div class="log"><strong>' + l.level.toUpperCase() + '</strong>: ' + l.message + '</div>').join("")
          : '<div class="note">No logs yet.</div>';
      } catch (e) {}
    }

    refresh();
    setInterval(refresh, 3000);
  </script>
</body>
</html>`);
});

app.listen(PORT, () => {
  addLog("info", "AASHIQ BOT SERVER listening on port " + PORT);
});
