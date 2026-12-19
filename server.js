app.get("/dashboard", (req, res) => {
  res.type("html").send(`<!doctype html>
<html>
<head>
  <meta name="viewport" content="width=device-width,initial-scale=1" />
  <title>AASHIQ BOT PANEL</title>
  <style>
    :root{--bg:#070c14;--card:#0f1726;--line:#22324d;--accent:#16a34a;--blue:#2563eb;--text:#e6edf7;--muted:#8fa3c2}
    *{box-sizing:border-box}
    body{margin:0;background:var(--bg);color:var(--text);font-family:system-ui,sans-serif;padding:14px 14px 84px}
    .header{background:var(--card);border:1px solid var(--line);border-radius:16px;padding:12px 16px;display:flex;justify-content:space-between;align-items:center;margin-bottom:14px}
    .brand{font-weight:800;letter-spacing:.6px;color:#4ade80}
    .card{background:var(--card);border:1px solid var(--line);border-radius:16px;padding:16px;margin-bottom:14px}
    label{display:block;font-size:12px;color:var(--muted);margin-top:10px;text-transform:uppercase;letter-spacing:.5px}
    input,textarea,select,button{width:100%;margin-top:6px;border-radius:12px;border:1px solid var(--line);background:#090f1b;color:var(--text);padding:12px;font-size:14px}
    button{border:none;font-weight:700;cursor:pointer}
    .btn-green{background:var(--accent);color:#fff}
    .btn-stop{width:auto;background:#dc2626;padding:7px 12px;border-radius:10px;margin-top:0}
    .row{display:flex;justify-content:space-between;align-items:center;gap:10px;padding:10px 0;border-bottom:1px solid #1a273d;font-size:13px}
    .tab{display:none}.tab.active{display:block}
    .nav{position:fixed;left:0;right:0;bottom:0;background:#0b1220;border-top:1px solid var(--line);display:grid;grid-template-columns:repeat(4,1fr);padding:8px 6px}
    .nav button{margin:0;background:transparent;color:var(--muted);padding:8px 4px;font-size:12px;border-radius:10px}
    .nav button.active{background:#132238;color:#4ade80}
    small{color:var(--muted)}
  </style>
</head>
<body>
  <div class="header">
    <div class="brand">AASHIQ BOT PANEL</div>
    <small id="apiPill">Cloud API</small>
  </div>

  <section id="tab-home" class="tab active">
    <div class="card">
      <h3>Sender & Token Status</h3>
      <div id="statusBox">Loading...</div>
    </div>
    <div class="card">
      <h3>Active / Saved Tasks</h3>
      <div id="tasksHome">Koi task nahi chal raha.</div>
    </div>
  </section>

  <section id="tab-send" class="tab">
    <form class="card" id="taskForm" enctype="multipart/form-data">
      <h3>WhatsApp Cloud Campaign</h3>
      <label>Target Numbers (1 per line)</label>
      <textarea name="recipients" rows="3">${TEST_RECIPIENT}</textarea>
      <label>Upload File (.txt)</label>
      <input type="file" name="recipientsFile" accept=".txt" />
      <label>Messages (Har line ek message)</label>
      <textarea name="messages" rows="3">Hello
Kaise ho</textarea>
      <label>Delay (Seconds, min 5)</label>
      <input type="number" name="delaySeconds" value="10" min="5" />
      <button class="btn-green" type="submit">Start Sending</button>
    </form>
  </section>

  <section id="tab-media" class="tab">
    <div class="card">
      <h3>Media & Templates</h3>
      <p><small>Cloud API mein media messages ke liye approved WhatsApp template ya hosted/uploaded media ID use hota hai. Aapke current server ka send helper text messages support karta hai; image/template sending next step mein add ki ja sakti hai.</small></p>
    </div>
  </section>

  <section id="tab-logs" class="tab">
    <div class="card">
      <h3>Webhook & Delivery Logs</h3>
      <div id="logsBox">No logs yet.</div>
    </div>
  </section>

  <nav class="nav">
    <button class="active" data-tab="home" onclick="showTab('home',this)">HOME</button>
    <button data-tab="send" onclick="showTab('send',this)">SEND</button>
    <button data-tab="media" onclick="showTab('media',this)">MEDIA</button>
    <button data-tab="logs" onclick="showTab('logs',this)">LOGS</button>
  </nav>

  <script>
    function showTab(name, el){
      document.querySelectorAll('.tab').forEach(t => t.classList.remove('active'));
      document.querySelectorAll('.nav button').forEach(b => b.classList.remove('active'));
      document.getElementById('tab-' + name).classList.add('active');
      el.classList.add('active');
    }

    async function refresh(){
      const res = await fetch('/api/state');
      const data = await res.json();
      document.getElementById('apiPill').textContent = data.tokenConfigured ? 'Token OK' : 'Token Missing';
      document.getElementById('statusBox').innerHTML =
        '<div class="row"><span>Token Configured</span><b>' + (data.tokenConfigured ? 'YES' : 'NO') + '</b></div>' +
        '<div class="row"><span>Default Recipient</span><b>' + data.testRecipient + '</b></div>';

      document.getElementById('tasksHome').innerHTML = data.tasks.length ? data.tasks.map(t =>
        '<div class="row"><div><b>#' + t.id + '</b> [' + t.status + '] ' + t.sent + '/' + t.recipients.length + ' sent (' + t.failed + ' fail)</div>' +
        (t.status === 'running' ? '<button class="btn-stop" onclick="stopTask(\\'' + t.id + '\\')">Stop</button>' : '') + '</div>'
      ).join('') : '<small>Koi task nahi chal raha.</small>';

      document.getElementById('logsBox').innerHTML = data.logs.map(l =>
        '<div class="row"><span><b>[' + l.type + ']</b> ' + l.message + '</span><small>' + l.time.slice(11,19) + '</small></div>'
      ).join('') || '<small>No logs yet.</small>';
    }

    async function stopTask(id){
      await fetch('/api/tasks/' + id + '/stop', { method: 'POST' });
      refresh();
    }

    document.getElementById('taskForm').addEventListener('submit', async (e) => {
      e.preventDefault();
      const fd = new FormData(e.target);
      const res = await fetch('/api/tasks', { method: 'POST', body: fd });
      const out = await res.json();
      if (!res.ok) return alert(out.error || 'Error');
      showTab('home', document.querySelector('[data-tab="home"]'));
      refresh();
    });

    refresh();
    setInterval(refresh, 3000);
  </script>
</body>
</html>`);
});
