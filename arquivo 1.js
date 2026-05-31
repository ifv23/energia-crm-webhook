const express = require('express');
const axios = require('axios');
const { google } = require('googleapis');
const app = express();

app.use(express.json());

// ── CONFIG ────────────────────────────────────────────────────────────────
const VERIFY_TOKEN = process.env.VERIFY_TOKEN || 'energiacrm2026';
const WA_TOKEN     = process.env.WA_TOKEN;       // WhatsApp API token
const ANTHROPIC_KEY= process.env.ANTHROPIC_KEY;  // Anthropic API key
const DRIVE_CREDS  = process.env.DRIVE_CREDS;    // Google service account JSON

// ── WEBHOOK VERIFICATION ─────────────────────────────────────────────────
app.get('/webhook', (req, res) => {
  const mode  = req.query['hub.mode'];
  const token = req.query['hub.verify_token'];
  const challenge = req.query['hub.challenge'];
  if (mode === 'subscribe' && token === VERIFY_TOKEN) {
    console.log('Webhook verified');
    res.status(200).send(challenge);
  } else {
    res.sendStatus(403);
  }
});

// ── RECEIVE MESSAGES ─────────────────────────────────────────────────────
app.post('/webhook', async (req, res) => {
  res.sendStatus(200); // Always respond fast

  try {
    const entry = req.body?.entry?.[0];
    const changes = entry?.changes?.[0];
    const value = changes?.value;
    const messages = value?.messages;

    if (!messages?.length) return;

    const msg = messages[0];
    const from = msg.from; // sender phone number
    const msgType = msg.type;

    console.log(`Message from ${from}, type: ${msgType}`);

    // Only process image messages
    if (msgType !== 'image') {
      await sendWhatsApp(from, 'Por favor envie uma *foto* do medidor de energia. 📷');
      return;
    }

    // Download image from WhatsApp
    const mediaId = msg.image.id;
    const mediaUrl = await getWhatsAppMediaUrl(mediaId);
    if (!mediaUrl) { console.error('Could not get media URL'); return; }

    const imageB64 = await downloadWhatsAppMedia(mediaUrl);
    if (!imageB64) { console.error('Could not download media'); return; }

    // Read meter with Claude AI
    await sendWhatsApp(from, '⏳ Lendo seu medidor com IA...');
    const reading = await readMeterWithClaude(imageB64);

    if (!reading) {
      await sendWhatsApp(from, '❌ Não consegui ler o medidor. Tente uma foto mais clara, com boa iluminação e sem reflexo.');
      return;
    }

    // Save to Google Drive backup
    const saved = await saveMeterReading(from, reading, imageB64);

    if (saved) {
      await sendWhatsApp(from, `✅ Leitura registrada: *${reading} kWh*\n\nObrigado! 🙏`);
    } else {
      await sendWhatsApp(from, `✅ Leitura: *${reading} kWh*\n\n⚠️ Não foi possível salvar automaticamente. O proprietário foi notificado.`);
    }

  } catch (e) {
    console.error('Webhook error:', e.message);
  }
});

// ── WHATSAPP HELPERS ─────────────────────────────────────────────────────
async function getWhatsAppMediaUrl(mediaId) {
  try {
    const r = await axios.get(`https://graph.facebook.com/v19.0/${mediaId}`, {
      headers: { Authorization: `Bearer ${WA_TOKEN}` }
    });
    return r.data.url;
  } catch (e) { console.error('getMediaUrl error:', e.message); return null; }
}

async function downloadWhatsAppMedia(url) {
  try {
    const r = await axios.get(url, {
      headers: { Authorization: `Bearer ${WA_TOKEN}` },
      responseType: 'arraybuffer'
    });
    return Buffer.from(r.data).toString('base64');
  } catch (e) { console.error('downloadMedia error:', e.message); return null; }
}

async function sendWhatsApp(to, text) {
  try {
    // Get phone number ID from env
    const phoneNumberId = process.env.PHONE_NUMBER_ID;
    await axios.post(
      `https://graph.facebook.com/v19.0/${phoneNumberId}/messages`,
      { messaging_product: 'whatsapp', to, type: 'text', text: { body: text } },
      { headers: { Authorization: `Bearer ${WA_TOKEN}`, 'Content-Type': 'application/json' } }
    );
  } catch (e) { console.error('sendWhatsApp error:', e.message); }
}

// ── CLAUDE AI ─────────────────────────────────────────────────────────────
async function readMeterWithClaude(imageB64) {
  try {
    const r = await axios.post(
      'https://api.anthropic.com/v1/messages',
      {
        model: 'claude-sonnet-4-6',
        max_tokens: 100,
        messages: [{
          role: 'user',
          content: [
            { type: 'image', source: { type: 'base64', media_type: 'image/jpeg', data: imageB64 } },
            { type: 'text', text: 'Foto de medidor de energia elétrica. Leia o número inteiro do display e o número de série (abaixo do código de barras). Responda SOMENTE JSON: {"reading":21760,"serial":"98647144"}. Se não ler algum campo use null.' }
          ]
        }]
      },
      { headers: { 'x-api-key': ANTHROPIC_KEY, 'anthropic-version': '2023-06-01', 'Content-Type': 'application/json' } }
    );
    const text = r.data.content[0].text;
    const match = text.match(/\{[\s\S]*?\}/);
    if (!match) return null;
    const data = JSON.parse(match[0]);
    return data.reading || null;
  } catch (e) { console.error('Claude error:', e.message); return null; }
}

// ── GOOGLE DRIVE ──────────────────────────────────────────────────────────
async function saveMeterReading(phone, reading, imageB64) {
  try {
    if (!DRIVE_CREDS) return false;
    const creds = JSON.parse(DRIVE_CREDS);
    const auth = new google.auth.GoogleAuth({
      credentials: creds,
      scopes: ['https://www.googleapis.com/auth/drive']
    });
    const drive = google.drive({ version: 'v3', auth });

    // Find backup file
    const files = await drive.files.list({ q: "name='energia-crm-backup.json' and trashed=false", fields: 'files(id)' });
    if (!files.data.files.length) return false;
    const fileId = files.data.files[0].id;

    // Read current backup
    const res = await drive.files.get({ fileId, alt: 'media' }, { responseType: 'text' });
    const backup = JSON.parse(res.data);

    // Add incoming reading to pendingMeterReadings
    if (!backup.pendingMeterReadings) backup.pendingMeterReadings = [];
    backup.pendingMeterReadings.push({
      phone: phone.replace('55', ''),
      reading,
      imageB64,
      receivedAt: new Date().toISOString()
    });

    // Save back
    const { Readable } = require('stream');
    const stream = Readable.from([JSON.stringify(backup)]);
    await drive.files.update({
      fileId,
      media: { mimeType: 'application/json', body: stream }
    });

    console.log(`Saved reading ${reading} from ${phone}`);
    return true;
  } catch (e) { console.error('Drive save error:', e.message); return false; }
}

// ── START ─────────────────────────────────────────────────────────────────
const PORT = process.env.PORT || 3000;
app.listen(PORT, () => console.log(`EnergiaCRM Webhook running on port ${PORT}`));
