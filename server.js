const express = require("express");
const axios = require("axios");
const multer = require("multer");
const crypto = require("crypto");

const app = express();
const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 512 * 1024 } });

app.use(express.json());

const PORT = process.env.PORT || 3000;
const VERIFY_TOKEN = process.env.VERIFY_TOKEN || "aashiq_verify_123";
const WHATSAPP_TOKEN = process.env.WHATSAPP_TOKEN || "";
const PHONE_NUMBER_ID = process.env.PHONE_NUMBER_ID || "1571288479391114";
const TEST_RECIPIENT = process.env.TEST_RECIPIENT || "917084856843";

// In-memory state (restart par reset hota hai; permanent chahiye to DB/JSON persistence jodein)
const tasks = new Map();
const webhookLogs = [];

function addLog(type, message) {
  webhookLogs.unshift({
    id: crypto.randomUUID(),
    time: new Date().toISOString(),
    type,
    message
  });
  if (webhookLogs.length > 100) webhookLogs.pop();
}

function parseLines(text = "") {
  return text
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
}

async function sendWhatsAppText(to, body) {
  if (!WHATSAPP_TOKEN) {
    throw new Error("WHATSAPP_TOKEN missing in Render environment variables");
  }
  const url = `https://graph.facebook.com/v21.0/${PHONE_NUMBER_ID}/messages`;
  const response = await axios.post(
    url,
    {
      messaging_product: "whatsapp",
      to,
      type: "text",
      text: { body }
    },
    {
      headers: {
        Authorization: `Bearer ${WHATSAPP_TOKEN}`,
        "Content-Type": "application/json"
      },
      timeout: 15000
    }
  );
  return response.data;
}

async function runTask(taskId) {
  const task = tasks.get(taskId);
  if (!task) return;

  task.status = "running";
  addLog("task", `Task ${taskId} started (${task.recipients.length} recipients)`);

  for (let i = task.index; i < task.recipients.length; i++) {
    const current = tasks.get(taskId);
    if (!current || current.status !== "running") break;

    const recipient = current.recipients[i];
    const message = current.messages[i % current.messages.length];

    try {
      await sendWhatsAppText(recipient, message);
      current.sent += 1;
      addLog("send_ok", `Sent to ${recipient} (Task ${taskId})`);
    } catch (err) {
      current.failed += 1;
      const detail = err.response?.data?.error?.message || err.message;
      addLog("send_err", `Failed ${recipient}: ${detail}`);
    }

    current.index = i + 1;
    current.updatedAt = new Date().toISOString();

    if (current.index < current.recipients.length && current.status === "running") {
      await new Promise((r) => setTimeout(r, current.delayMs));
    }
  }

  const finalTask = tasks.get(taskId);
  if (finalTask && finalTask.status === "running") {
    finalTask.status = "completed";
    finalTask.updatedAt = new Date().toISOString();
    addLog("task", `Task ${taskId} completed (${finalTask.sent} sent, ${finalTask.failed} failed)`);
  }
}

// Health check
app.get("/", (req, res) => {
  res.json({
    ok: true,
    service: "AASHIQ BOT SERVER",
    tokenConfigured: Boolean(WHATSAPP_TOKEN),
    phoneNumberId: PHONE_NUMBER_ID
  });
});

// Meta Webhook Verification
app.get("/webhook", (req, res) => {
  const mode = req.query["hub.mode"];
  const token = req.query["hub.verify_token"];
  const challenge = req.query["hub.challenge"];

  if (mode === "subscribe" && token === VERIFY_TOKEN) {
    addLog("webhook", "Webhook verified successfully");
    return res.status(200).send(challenge);
  }
  return res.sendStatus(403);
});

// Meta Webhook Events
app.post("/webhook", (req, res) => {
  const entry = req.body?.entry?.[0];
  const change = entry?.changes?.[0];
  const msg = change?.value?.messages?.[0];

  if (msg) {
    addLog("incoming", `From ${msg.from}: ${msg.text?.body || `[${msg.type}]`}`);
  } else {
    addLog("webhook", "Event received");
  }
  res.sendStatus(200);
});

// Create & Start Campaign Task (supports optional .txt file with numbers, one per line)
app.post("/api/tasks", upload.single("recipientsFile"), (req, res) => {
  const manualRecipients = parseLines(req.body.recipients || "");
  const fileRecipients = req.file ? parseLines(req.file.buffer.toString("utf8")) : [];
  const recipients = Array.from(new Set([...fileRecipients, ...manualRecipients]));

  const messages = parseLines(req.body.messages || "");
  const delaySeconds = Math.max(5, Number(req.body.delaySeconds || 10)); // safe minimum 5s

  if (!recipients.length || !messages.length) {
    return res.status(400).json({ error: "Recipients (.txt or list) and messages are required" });
  }

  const taskId = crypto.randomBytes(4).toString("hex");
  const task = {
    id: taskId,
    status: "queued",
    recipients,
    messages,
    delayMs: delaySeconds * 1000,
    index: 0,
    sent: 0,
    failed: 0,
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString()
  };

  tasks.set(taskId, task);
  runTask(taskId);

  return res.status(201).json({ ok: true, task });
});

app.post("/api/tasks/:id/stop", (req, res) => {
  const task = tasks.get(req.params.id);
  if (!task) return res.status(404).json({ error: "Task not found" });
  task.status = "stopped";
  task.updatedAt = new Date().toISOString();
  addLog("task", `Task ${task.id} stopped`);
  return res.json({ ok: true, task });
});

app.get("/api/state", (req, res) => {
  res.json({
    tokenConfigured: Boolean(WHATSAPP_TOKEN),
    testRecipient: TEST_RECIPIENT,
    tasks: Array.from(tasks.values()),
    logs: webhookLogs.slice(0, 40)
  });
});

// Simple Web Dashboard
app.get("/dashboard", (req, res) => {
  res.type("html").send(`<!doctype html>
<html>
<head>
  <meta name="viewport" content="width=device-width,initial-scale=1" />
  <title>AASHIQ BOT PANEL</title>
  <style>
    body{font-family:system-ui,sans-serif;background:#0b1020;color:#e6edf3;margin:0;padding:16px}
    .card{background:#131b31;border:1px solid #263354;border-radius:12px;padding:14px;margin-bottom:14px}
    input,textarea,button{width:100%;box-sizing:border-box;border-radius:8px;border:1px solid #33456e;padding:10px;margin-top:6px;background:#0b1020;color:#fff}
    button{background:#2563eb;border:none;font-weight:600;cursor:pointer}
    .row{display:flex;justify-content:space-between;gap:8px;align-items:center;border-bottom:1px solid #222e4d;padding:8px 0;font-size:13px}
    .stop{width:auto;background:#dc2626;padding:6px 10px}
    small{color:#9fb0d0}
  </style>
</head>
<body>
  <h2>AASHIQ BOT SERVER — Task Panel</h2>
  <div class="card" id="statusBar">Loading...</div>

  <form class="card" id="taskForm" enctype="multipart/form-data">
    <h3>WhatsApp Message Task</h3>
    <label>Recipients (1 number per line, e.g. 917084856843)</label>
    <textarea name="recipients" rows="3">${TEST_RECIPIENT}</textarea>
    <label>Ya .txt File Upload (Optional)</label>
    <input type="file" name="recipientsFile" accept=".txt" />
    <label>Messages (Har line ek message)</label>
    <textarea name="messages" rows="3">Hello\nKaise ho</textarea>
    <label>Delay (Seconds, min 5)</label>
    <input type="number" name="delaySeconds" value="10" min="5" />
    <button type="submit">Start Task</button>
  </form>

  <div class="card">
    <h3>Running / Saved Tasks</h3>
    <div id="tasks">Koi task nahi chal raha.</div>
  </div>

  <div class="card">
    <h3>Webhook & Send Logs</h3>
    <div id="logs">No logs yet.</div>
  </div>

  <script>
    async function refresh() {
      const res = await fetch('/api/state');
      const data = await res.json();
      document.getElementById('statusBar').innerHTML =
        '<b>Token Status:</b> ' + (data.tokenConfigured ? 'Configured (Env)' : 'Missing') +
        ' &nbsp;|&nbsp; <small>Default test: ' + data.testRecipient + '</small>';

      document.getElementById('tasks').innerHTML = data.tasks.length ? data.tasks.map(t =>
        '<div class="row"><div><b>#' + t.id + '</b> [' + t.status + '] ' + t.sent + '/' + t.recipients.length + ' sent (' + t.failed + ' fail)</div>' +
        (t.status === 'running' ? '<button class="stop" onclick="stopTask(\\'' + t.id + '\\')">Stop</button>' : '') + '</div>'
      ).join('') : '<small>Koi task nahi chal raha.</small>';

      document.getElementById('logs').innerHTML = data.logs.map(l =>
        '<div class="row"><span><b>[' + l.type + ']</b> ' + l.message + '</span><small>' + l.time.slice(11,19) + '</small></div>'
      ).join('') || '<small>No logs yet.</small>';
    }

    async function stopTask(id) {
      await fetch('/api/tasks/' + id + '/stop', { method: 'POST' });
      refresh();
    }

    document.getElementById('taskForm').addEventListener('submit', async (e) => {
      e.preventDefault();
      const fd = new FormData(e.target);
      const res = await fetch('/api/tasks', { method: 'POST', body: fd });
      const out = await res.json();
      if (!res.ok) return alert(out.error || 'Error');
      refresh();
    });

    refresh();
    setInterval(refresh, 3000);
  </script>
</body>
</html>`);
});

app.listen(PORT, () => {
  console.log(`AASHIQ BOT SERVER listening on port ${PORT}`);
});
