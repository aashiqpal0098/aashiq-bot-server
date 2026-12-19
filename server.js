require('dotenv').config();
const express = require('express');
const axios = require('axios');

const app = express();
app.use(express.json());

const {
  PORT = 3000,
  VERIFY_TOKEN,
  WHATSAPP_TOKEN,
  PHONE_NUMBER_ID,
  TEST_RECIPIENT,
} = process.env;

const logs = [];

app.get('/', (req, res) => {
  res.json({ ok: true, service: 'AASHIQ BOT SERVER' });
});

app.get('/webhook', (req, res) => {
  const mode = req.query['hub.mode'];
  const token = req.query['hub.verify_token'];
  const challenge = req.query['hub.challenge'];

  if (mode === 'subscribe' && token === VERIFY_TOKEN) {
    return res.status(200).send(challenge);
  }
  return res.sendStatus(403);
});

app.post('/webhook', (req, res) => {
  const value = req.body?.entry?.[0]?.changes?.[0]?.value;

  if (value?.messages?.[0]) {
    const msg = value.messages[0];
    logs.unshift({
      time: new Date().toISOString(),
      type: 'incoming',
      from: msg.from,
      text: msg.text?.body || msg.type,
    });
  }

  if (value?.statuses?.[0]) {
    const st = value.statuses[0];
    logs.unshift({
      time: new Date().toISOString(),
      type: 'status',
      id: st.id,
      status: st.status,
    });
  }

  res.sendStatus(200);
});

app.post('/send-test', async (req, res) => {
  const to = req.body?.to || TEST_RECIPIENT;
  try {
    const r = await axios.post(
      `https://graph.facebook.com/v21.0/${PHONE_NUMBER_ID}/messages`,
      {
        messaging_product: 'whatsapp',
        to,
        type: 'template',
        template: {
          name: 'order_confirmation',
          language: { code: 'en_US' },
        },
      },
      {
        headers: {
          Authorization: `Bearer ${WHATSAPP_TOKEN}`,
          'Content-Type': 'application/json',
        },
      }
    );
    res.json({ ok: true, data: r.data });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.response?.data || err.message });
  }
});

app.get('/dashboard', (req, res) => {
  const rows = logs
    .slice(0, 30)
    .map(
      (l) =>
        `<tr><td>${l.time}</td><td>${l.type}</td><td>${l.from || l.id || '-'}</td><td>${l.text || l.status || '-'}</td></tr>`
    )
    .join('');

  res.send(`
    <html>
      <head><title>AASHIQ BOT SERVER</title></head>
      <body style="font-family:sans-serif;padding:16px">
        <h2>AASHIQ BOT SERVER — Live Logs</h2>
        <table border="1" cellpadding="6" cellspacing="0">
          <tr><th>Time</th><th>Type</th><th>From/ID</th><th>Detail</th></tr>
          ${rows || '<tr><td colspan="4">No events yet</td></tr>'}
        </table>
      </body>
    </html>
  `);
});

app.listen(PORT, () => {
  console.log(`AASHIQ BOT SERVER running on ${PORT}`);
});
