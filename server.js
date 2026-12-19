const express = require("express");
const app = express();

app.use(express.json({ limit: "10mb" }));
app.use(express.urlencoded({ extended: true, limit: "10mb" }));

const PORT = process.env.PORT || 3000;
const GRAPH_VERSION = process.env.GRAPH_VERSION || "v21.0";
const PHONE_NUMBER_ID = process.env.PHONE_NUMBER_ID || "1571288479391114";
const WHATSAPP_TOKEN = process.env.WHATSAPP_TOKEN || process.env.ACCESS_TOKEN || "";
const VERIFY_TOKEN = process.env.VERIFY_TOKEN || "aashiq_verify_token";

// In-memory state for campaigns & logs
const state = {
  running: false,
  paused: false,
  stopRequested: false,
  currentJob: null,
  stats: {
    sent: 0,
    failed: 0,
    queued: 0,
  },
  mediaList: [],
  logs: [],
};

function addLog(level, message, meta = null) {
  const entry = {
    id: Date.now() + "-" + Math.random().toString(36).slice(2, 7),
    time: new Date().toISOString(),
    level,
    message,
    meta,
  };
  state.logs.unshift(entry);
  if (state.logs.length > 300) state.logs.pop();
  console.log(`[${level.toUpperCase()}] ${message}`);
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function normalizePhone(raw) {
  return String(raw || "").replace(/[^\d]/g, "");
}

async function sendWhatsAppText(to, body) {
  const cleanTo = normalizePhone(to);
  if (!cleanTo) {
    throw new Error("Invalid recipient phone number");
  }

  if (!WHATSAPP_TOKEN) {
    throw new Error("WHATSAPP_TOKEN / ACCESS_TOKEN env var is missing");
  }

  const url = `https://graph.facebook.com/${GRAPH_VERSION}/${PHONE_NUMBER_ID}/messages`;
  const res = await fetch(url, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${WHATSAPP_TOKEN}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      messaging_product: "whatsapp",
      recipient_type: "individual",
      to: cleanTo,
      type: "text",
      text: {
        preview_url: false,
        body: String(body),
      },
    }),
  });

  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    const errMsg =
      data?.error?.message || `Graph API HTTP ${res.status}`;
    throw new Error(errMsg);
  }
  return data;
}

async function sendWhatsAppMedia(to, mediaType, mediaUrlOrId, caption = "") {
  const cleanTo = normalizePhone(to);
  if (!cleanTo) throw new Error("Invalid recipient phone number");
  if (!WHATSAPP_TOKEN) throw new Error("WHATSAPP_TOKEN / ACCESS_TOKEN env var is missing");

  const isUrl = /^https?:\/\//i.test(mediaUrlOrId);
  const mediaPayload = isUrl
    ? { link: mediaUrlOrId, ...(caption ? { caption } : {}) }
    : { id: mediaUrlOrId, ...(caption ? { caption } : {}) };

  const url = `https://graph.facebook.com/${GRAPH_VERSION}/${PHONE_NUMBER_ID}/messages`;
  const res = await fetch(url, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${WHATSAPP_TOKEN}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      messaging_product: "whatsapp",
      recipient_type: "individual",
      to: cleanTo,
      type: mediaType,
      [mediaType]: mediaPayload,
    }),
  });

  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    throw new Error(data?.error?.message || `Graph API HTTP ${res.status}`);
  }
  return data;
}

// Health check (root)
app.get("/", (req, res) => {
  res.json({
    ok: true,
    service: "AASHIQ BOT SERVER",
    tokenConfigured: Boolean(WHATSAPP_TOKEN),
    phoneNumberId: PHONE_NUMBER_ID,
    dashboard: "/dashboard",
  });
});

// Meta Webhook verification
app.get("/webhook", (req, res) => {
  const mode = req.query["hub.mode"];
  const token = req.query["hub.verify_token"];
  const challenge = req.query["hub.challenge"];

  if (mode === "subscribe" && token === VERIFY_TOKEN) {
    addLog("info", "Webhook verified by Meta");
    return res.status(200).send(challenge);
  }
  return res.sendStatus(403);
});

app.post("/webhook", (req, res) => {
  addLog("info", "Incoming webhook event received", req.body?.entry?.[0]?.id || null);
  res.sendStatus(200);
});

// API: Status
app.get("/api/status", (req, res) => {
  res.json({
    ok: true,
    tokenConfigured: Boolean(WHATSAPP_TOKEN),
    phoneNumberId: PHONE_NUMBER_ID,
    graphVersion: GRAPH_VERSION,
    running: state.running,
    paused: state.paused,
    currentJob: state.currentJob,
    stats: state.stats,
    mediaCount: state.mediaList.length,
  });
});

// API: Logs
app.get("/api/logs", (req, res) => {
  res.json({ ok: true, logs: state.logs });
});

app.post("/api/logs/clear", (req, res) => {
  state.logs = [];
  res.json({ ok: true });
});

// API: Media registry (URL or Media ID)
app.get("/api/media", (req, res) => {
  res.json({ ok: true, media: state.mediaList });
});

app.post("/api/media", (req, res) => {
  const { label, type, ref } = req.body || {};
  if (!ref) {
    return res.status(400).json({ ok: false, error: "Media URL or ID is required" });
  }
  const item = {
    id: "m_" + Date.now().toString(36),
    label: label || "Media asset",
    type: ["image", "video", "document", "audio"].includes(type) ? type : "image",
    ref: String(ref).trim(),
    createdAt: new Date().toISOString(),
  };
  state.mediaList.unshift(item);
  addLog("info", `Saved media asset: ${item.label}`);
  res.json({ ok: true, item });
});

// API: Start campaign
app.post("/api/send/start", async (req, res) => {
  if (state.running) {
    return res.status(409).json({ ok: false, error: "A campaign is already running" });
  }

  const {
    recipients = [],
    messages = [],
    delaySec = 5,
    mode = "text",
    mediaId = "",
    caption = "",
  } = req.body || {};

  const cleanRecipients = recipients
    .map(normalizePhone)
    .filter(Boolean);

  const cleanMessages = messages
    .map((m) => String(m).trim())
    .filter(Boolean);

  if (!cleanRecipients.length) {
    return res.status(400).json({ ok: false, error: "At least one valid recipient number is required" });
  }
  if (mode === "text" && !cleanMessages.length) {
    return res.status(400).json({ ok: false, error: "At least one message line is required" });
  }

  const safeDelayMs = Math.max(2, Number(delaySec) || 5) * 1000;

  state.running = true;
  state.paused = false;
  state.stopRequested = false;
  state.stats = {
    sent: 0,
    failed: 0,
    queued: cleanRecipients.length,
  };
  state.currentJob = {
    total: cleanRecipients.length,
    index: 0,
    mode,
    delaySec: safeDelayMs / 1000,
    startedAt: new Date().toISOString(),
  };

  addLog("info", `Campaign started for ${cleanRecipients.length} recipient(s)`);
  res.json({ ok: true, job: state.currentJob });

  // Background runner
  (async () => {
    try {
      for (let i = 0; i < cleanRecipients.length; i++) {
        if (state.stopRequested) {
          addLog("warn", "Campaign stopped by user");
          break;
        }

        while (state.paused && !state.stopRequested) {
          await sleep(600);
        }
        if (state.stopRequested) break;

        const target = cleanRecipients[i];
        state.currentJob.index = i + 1;
        state.stats.queued = Math.max(0, cleanRecipients.length - (i + 1));

        try {
          if (mode === "media" && mediaId) {
            const mediaItem = state.mediaList.find((m) => m.id === mediaId);
            const ref = mediaItem ? mediaItem.ref : mediaId;
            const mType = mediaItem ? mediaItem.type : "image";
            await sendWhatsAppMedia(target, mType, ref, caption);
          } else {
            const line = cleanMessages[i % cleanMessages.length];
            await sendWhatsAppText(target, line);
          }
          state.stats.sent += 1;
          addLog("success", `Sent to ${target}`);
        } catch (err) {
          state.stats.failed += 1;
          addLog("error", `Failed for ${target}: ${err.message}`);
        }

        if (i < cleanRecipients.length - 1 && !state.stopRequested) {
          await sleep(safeDelayMs);
        }
      }
    } finally {
      state.running = false;
      state.paused = false;
      state.stopRequested = false;
      state.stats.queued = 0;
      addLog("info", "Campaign finished");
    }
  })();
});

app.post("/api/send/pause", (req, res) => {
  if (!state.running) return res.json({ ok: true, paused: false });
  state.paused = !state.paused;
  addLog("info", state.paused ? "Campaign paused" : "Campaign resumed");
  res.json({ ok: true, paused: state.paused });
});

app.post("/api/send/stop", (req, res) => {
  state.stopRequested = true;
  state.paused = false;
  addLog("warn", "Stop requested for active campaign");
  res.json({ ok: true });
});

// Dark-themed tabbed Dashboard UI
app.get("/dashboard", (req, res) => {
  res.type("html").send(`<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>Aashiq Cloud Panel</title>
  <style>
    :root {
      --bg: #070c14;
      --card: #0f1726;
      --card-2: #131f33;
      --border: #22334d;
      --text: #e6eefc;
      --muted: #8ea3c2;
      --green: #16c784;
      --green-glow: rgba(22, 199, 132, 0.35);
      --blue: #2563eb;
      --red: #ef4444;
    }
    * { box-sizing: border-box; font-family: system-ui, -apple-system, Segoe UI, Roboto, sans-serif; }
    body {
      margin: 0;
      background: radial-gradient(circle at top, #0f1d33 0%, var(--bg) 55%);
      color: var(--text);
      min-height: 100vh;
      padding: 16px 14px 92px;
    }
    .wrap { max-width: 560px; margin: 0 auto; }
    .topbar {
      display: flex; align-items: center; justify-content: space-between;
      background: var(--card); border: 1.5px solid var(--border);
      border-radius: 18px; padding: 14px 16px; margin-bottom: 14px;
    }
    .brand { font-weight: 800; letter-spacing: 0.6px; font-size: 15px; }
    .pill {
      font-size: 12px; padding: 5px 10px; border-radius: 999px;
      background: rgba(22, 199, 132, 0.14); color: var(--green); border: 1px solid rgba(22, 199, 132, 0.35);
      font-weight: 700;
    }
    .pill.warn { background: rgba(239, 68, 68, 0.14); color: #fca5a5; border-color: rgba(239, 68, 68, 0.4); }
    .card {
      background: var(--card); border: 1.5px solid var(--border);
      border-radius: 20px; padding: 16px; margin-bottom: 14px;
      box-shadow: 0 10px 30px rgba(0, 0, 0, 0.35);
    }
    .title { font-size: 14px; font-weight: 800; text-transform: uppercase; letter-spacing: 0.8px; color: var(--green); margin: 0 0 12px; }
    label { display: block; font-size: 11px; font-weight: 700; letter-spacing: 0.8px; color: var(--muted); margin: 12px 0 6px; text-transform: uppercase; }
    input, select, textarea {
      width: 100%; background: var(--bg); color: var(--text);
      border: 1.5px solid var(--border); border-radius: 14px;
      padding: 12px 14px; font-size: 14px; outline: none;
    }
    textarea { min-height: 92px; resize: vertical; }
    input:focus, select:focus, textarea:focus { border-color: var(--green); }
    .grid-3 { display: grid; grid-template-columns: repeat(3, 1fr); gap: 10px; }
    .stat {
      background: var(--card-2); border: 1px solid var(--border);
      border-radius: 16px; padding: 12px; text-align: center;
    }
    .stat .num { font-size: 22px; font-weight: 800; }
    .stat .lbl { font-size: 11px; color: var(--muted); margin-top: 2px; }
    .btn {
      width: 100%; border: 0; border-radius: 16px; padding: 14px 16px;
      font-size: 14px; font-weight: 800; letter-spacing: 0.8px; text-transform: uppercase;
      cursor: pointer; margin-top: 12px;
    }
    .btn-green { background: var(--green); color: #04130c; box-shadow: 0 0 22px var(--green-glow); }
    .btn-blue { background: var(--blue); color: #fff; }
    .btn-red { background: var(--red); color: #fff; }
    .btn-ghost { background: var(--card-2); color: var(--text); border: 1px solid var(--border); }
    .row { display: flex; gap: 10px; }
    .row .btn { margin-top: 10px; }
    .tab-page { display: none; }
    .tab-page.active { display: block; }
    .log-item {
      border-bottom: 1px solid var(--border); padding: 10px 2px; font-size: 12.5px;
    }
    .log-item:last-child { border-bottom: 0; }
    .log-time { color: var(--muted); font-size: 11px; }
    .bottom-nav {
      position: fixed; left: 0; right: 0; bottom: 0;
      background: rgba(9, 15, 26, 0.96); backdrop-filter: blur(12px);
      border-top: 1.5px solid var(--border);
      display: grid; grid-template-columns: repeat(4, 1fr);
      padding: 8px 6px 12px; z-index: 50;
    }
    .nav-btn {
      background: none; border: 0; color: var(--muted);
      display: flex; flex-direction: column; align-items: center; gap: 4px;
      font-size: 11px; font-weight: 800; letter-spacing: 0.6px; cursor: pointer;
    }
    .nav-btn.active { color: var(--green); text-shadow: 0 0 12px var(--green-glow); }
    .file-btn {
      display: inline-flex; align-items: center; justify-content: center; width: 100%;
      background: var(--blue); color: #fff; border-radius: 14px; padding: 12px;
      font-weight: 800; font-size: 13px; cursor: pointer; margin-top: 6px;
    }
    input[type="file"] { display: none; }
  </style>
</head>
<body>
  <div class="wrap">
    <div class="topbar">
      <div class="brand">AASHIQ CLOUD PANEL</div>
      <div id="tokenPill" class="pill warn">Checking...</div>
    </div>

    <!-- HOME -->
    <section id="page-home" class="tab-page active">
      <div class="card">
        <div class="title">Overview</div>
        <div class="grid-3">
          <div class="stat"><div id="stSent" class="num">0</div><div class="lbl">SENT</div></div>
          <div class="stat"><div id="stFailed" class="num">0</div><div class="lbl">FAILED</div></div>
          <div class="stat"><div id="stQueued" class="num">0</div><div class="lbl">QUEUED</div></div>
        </div>
        <label>Phone Number ID</label>
        <input id="phoneIdView" type="text" readonly />
        <label>Campaign Status</label>
        <input id="runStatusView" type="text" readonly value="IDLE" />
      </div>
    </section>

    <!-- SEND -->
    <section id="page-send" class="tab-page">
      <div class="card">
        <div class="title">WhatsApp Cloud Campaign</div>
        <label>Target Numbers (one per line or comma separated)</label>
        <textarea id="recipientsInput" placeholder="917084856843"></textarea>

        <label>Upload Recipients (.txt)</label>
        <label class="file-btn" for="txtUpload">CHOOSE .TXT FILE</label>
        <input id="txtUpload" type="file" accept=".txt" />

        <label>Mode</label>
        <select id="modeSelect">
          <option value="text">Text Messages</option>
          <option value="media">Saved Media Asset</option>
        </select>

        <div id="mediaSelectWrap" style="display:none;">
          <label>Select Media Asset</label>
          <select id="mediaSelect"></select>
          <label>Caption (optional)</label>
          <input id="captionInput" type="text" placeholder="Enter caption" />
        </div>

        <div id="textWrap">
          <label>Messages (rotates line by line)</label>
          <textarea id="messagesInput" placeholder="Hello from Cloud API"></textarea>
        </div>

        <label>Delay (Seconds, min 2)</label>
        <input id="delayInput" type="number" min="2" value="5" />

        <button id="startBtn" class="btn btn-green">▶ START SENDING</button>
        <div class="row">
          <button id="pauseBtn" class="btn btn-ghost">PAUSE / RESUME</button>
          <button id="stopBtn" class="btn btn-red">STOP</button>
        </div>
      </div>
    </section>

    <!-- MEDIA -->
    <section id="page-media" class="tab-page">
      <div class="card">
        <div class="title">Media Registry</div>
        <label>Label</label>
        <input id="mediaLabel" type="text" placeholder="Promo Banner" />
        <label>Type</label>
        <select id="mediaType">
          <option value="image">image</option>
          <option value="video">video</option>
          <option value="document">document</option>
          <option value="audio">audio</option>
        </select>
        <label>Public HTTPS URL or WhatsApp Media ID</label>
        <input id="mediaRef" type="text" placeholder="https://... or media_id" />
        <button id="saveMediaBtn" class="btn btn-blue">SAVE MEDIA</button>
      </div>
      <div class="card">
        <div class="title">Saved Assets</div>
        <div id="mediaList"></div>
      </div>
    </section>

    <!-- LOGS -->
    <section id="page-logs" class="tab-page">
      <div class="card">
        <div class="title">Live Logs</div>
        <button id="clearLogsBtn" class="btn btn-ghost" style="margin-top:0;margin-bottom:10px;">CLEAR LOGS</button>
        <div id="logsContainer"></div>
      </div>
    </section>
  </div>

  <nav class="bottom-nav">
    <button class="nav-btn active" data-tab="home"><span>🏠</span><span>HOME</span></button>
    <button class="nav-btn" data-tab="send"><span>📨</span><span>SEND</span></button>
    <button class="nav-btn" data-tab="media"><span>🖼️</span><span>MEDIA</span></button>
    <button class="nav-btn" data-tab="logs"><span>📜</span><span>LOGS</span></button>
  </nav>

  <script>
    const navBtns = document.querySelectorAll(".nav-btn");
    navBtns.forEach((btn) => {
      btn.addEventListener("click", () => {
        navBtns.forEach((b) => b.classList.remove("active"));
        btn.classList.add("active");
        document.querySelectorAll(".tab-page").forEach((p) => p.classList.remove("active"));
        document.getElementById("page-" + btn.dataset.tab).classList.add("active");
        refreshAll();
      });
    });

    const modeSelect = document.getElementById("modeSelect");
    modeSelect.addEventListener("change", () => {
      const isMedia = modeSelect.value === "media";
      document.getElementById("mediaSelectWrap").style.display = isMedia ? "block" : "none";
      document.getElementById("textWrap").style.display = isMedia ? "none" : "block";
    });

    document.getElementById("txtUpload").addEventListener("change", async (e) => {
      const file = e.target.files?.[0];
      if (!file) return;
      const text = await file.text();
      const cur = document.getElementById("recipientsInput").value.trim();
      document.getElementById("recipientsInput").value = cur ? cur + "\\n" + text.trim() : text.trim();
    });

    document.getElementById("startBtn").addEventListener("click", async () => {
      const recipients = document.getElementById("recipientsInput").value
        .split(/[\\n,]+/).map((s) => s.trim()).filter(Boolean);
      const messages = document.getElementById("messagesInput").value
        .split(/\\n+/).map((s) => s.trim()).filter(Boolean);
      const delaySec = Number(document.getElementById("delayInput").value || 5);
      const mode = modeSelect.value;
      const mediaId = document.getElementById("mediaSelect").value;
      const caption = document.getElementById("captionInput").value;

      const res = await fetch("/api/send/start", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ recipients, messages, delaySec, mode, mediaId, caption }),
      });
      const data = await res.json();
      alert(data.ok ? "Campaign started!" : (data.error || "Failed to start"));
      refreshAll();
    });

    document.getElementById("pauseBtn").addEventListener("click", async () => {
      await fetch("/api/send/pause", { method: "POST" });
      refreshAll();
    });

    document.getElementById("stopBtn").addEventListener("click", async () => {
      await fetch("/api/send/stop", { method: "POST" });
      refreshAll();
    });

    document.getElementById("saveMediaBtn").addEventListener("click", async () => {
      const label = document.getElementById("mediaLabel").value;
      const type = document.getElementById("mediaType").value;
      const ref = document.getElementById("mediaRef").value;
      const res = await fetch("/api/media", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ label, type, ref }),
      });
      const data = await res.json();
      if (!data.ok) return alert(data.error || "Failed");
      document.getElementById("mediaLabel").value = "";
      document.getElementById("mediaRef").value = "";
      refreshAll();
    });

    document.getElementById("clearLogsBtn").addEventListener("click", async () => {
      await fetch("/api/logs/clear", { method: "POST" });
      refreshAll();
    });

    async function refreshAll() {
      try {
        const [stRes, mRes, lRes] = await Promise.all([
          fetch("/api/status"),
          fetch("/api/media"),
          fetch("/api/logs"),
        ]);
        const st = await stRes.json();
        const media = await mRes.json();
        const logs = await lRes.json();

        const pill = document.getElementById("tokenPill");
        if (st.tokenConfigured) {
          pill.textContent = "TOKEN READY";
          pill.className = "pill";
        } else {
          pill.textContent = "NO TOKEN";
          pill.className = "pill warn";
        }

        document.getElementById("phoneIdView").value = st.phoneNumberId || "";
        document.getElementById("stSent").textContent = st.stats?.sent ?? 0;
        document.getElementById("stFailed").textContent = st.stats?.failed ?? 0;
        document.getElementById("stQueued").textContent = st.stats?.queued ?? 0;
        document.getElementById("runStatusView").value = st.running
          ? (st.paused ? "PAUSED" : "RUNNING")
          : "IDLE";

        const select = document.getElementById("mediaSelect");
        const listEl = document.getElementById("mediaList");
        const items = media.media || []
        select.innerHTML = items.map((m) => '<option value="' + m.id + '">' + m.label + ' (' + m.type + ')</option>').join('');

        listEl.innerHTML = items.length
          ? items.map((m) => `<div class="log-item"><strong>${m.label}</strong> [${m.type}]<div class="log-time">${m.ref}</div></div>`).join("")
          : `<div class="log-time">No media saved yet.</div>`;

        const logsEl = document.getElementById("logsContainer");
        const entries = logs.logs || [];
        logsEl.innerHTML = entries.length
          ? entries.map((e) => `<div class="log-item"><span class="log-time">${e.time.slice(11, 19)}</span> · <strong>${e.level.toUpperCase()}</strong>: ${e.message}</div>`).join("")
          : `<div class="log-time">No logs yet.</div>`;
      } catch (e) {
        // ignore transient poll errors
      }
    }

    refreshAll();
    setInterval(refreshAll, 3000);
  </script>
</body>
</html>`);
});

app.listen(PORT, () => {
  addLog("info", `Server listening on port ${PORT}`);
});
