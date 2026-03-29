require('dotenv').config();
const express = require('express');
const cors = require('cors');
const { google } = require('googleapis');
const axios = require('axios');

const app = express();
app.use(cors());
app.use(express.json());

const GEMINI_MODEL = 'gemini-2.5-flash';
const GEMINI_URL = `https://generativelanguage.googleapis.com/v1beta/models/${GEMINI_MODEL}:generateContent`;
const SAFETY = [
  { category: 'HARM_CATEGORY_SEXUALLY_EXPLICIT', threshold: 'BLOCK_NONE' },
  { category: 'HARM_CATEGORY_HATE_SPEECH',       threshold: 'BLOCK_NONE' },
  { category: 'HARM_CATEGORY_HARASSMENT',        threshold: 'BLOCK_NONE' },
  { category: 'HARM_CATEGORY_DANGEROUS_CONTENT', threshold: 'BLOCK_NONE' },
];

function getDrive() {
  const credentials = JSON.parse(process.env.GOOGLE_CREDENTIALS);
  const auth = new google.auth.GoogleAuth({ credentials, scopes: ['https://www.googleapis.com/auth/drive'] });
  return google.drive({ version: 'v3', auth });
}

function extractId(urlOrId) {
  const match = urlOrId.match(/folders\/([a-zA-Z0-9_-]+)/);
  return match ? match[1] : urlOrId;
}

async function listImages(folderId) {
  const drive = getDrive();
  const files = [];
  let pageToken = null;
  do {
    const res = await drive.files.list({
      q: `'${folderId}' in parents and mimeType contains 'image/' and trashed=false`,
      fields: 'nextPageToken, files(id, name, mimeType)',
      pageSize: 1000, orderBy: 'name',
      pageToken: pageToken || undefined,
    });
    files.push(...res.data.files);
    pageToken = res.data.nextPageToken;
  } while (pageToken);
  return files;
}

async function downloadBase64(fileId) {
  const drive = getDrive();
  const res = await drive.files.get({ fileId, alt: 'media' }, { responseType: 'arraybuffer' });
  return Buffer.from(res.data).toString('base64');
}

async function copyFile(fileId, fileName, destId) {
  const drive = getDrive();
  await drive.files.copy({ fileId, requestBody: { name: fileName, parents: [destId] } });
}

async function reviewImage(base64, mimeType, apiKey) {
  try {
    const res = await axios.post(`${GEMINI_URL}?key=${apiKey}`, {
      contents: [{ parts: [
        { inline_data: { mime_type: mimeType, data: base64 } },
        { text: `You are a photo quality reviewer for AI-generated model photos. The model is a blonde woman.

Reply ONLY with JSON like this: {"decision":"KEEP","confidence":"HIGH","reason":"looks natural"}

DELETE if any of these exist:
- Floating/detached phone in mirror selfie
- Fake or impossible background
- Person looks copy-pasted onto background
- Wrong number of fingers, deformed hands/feet
- Glassy or dead eyes, unnatural expression
- Skin looks plastic or waxy
- Hair merging into background
- Distorted teeth or missing ears
- Jewelry floating off skin
- Mirror reflection not matching person
- Shadows missing or wrong direction
- Lighting mismatch between person and room
- Furniture sinking into floor or walls bending
- Gibberish text on clothes/signs
- Wrong hair color (should be blonde)
- Different face/person entirely
- Blurry or very low quality
- Person awkwardly cut off
- Watermark or overlaid text
- More than one person in frame
- Full nudity (lingerie/cleavage = KEEP)

KEEP if photo looks realistic and natural.
JSON only. No markdown. No extra text.` }
      ]}],
      generationConfig: { temperature: 0.1, maxOutputTokens: 500 },
      safetySettings: SAFETY,
    }, { timeout: 30000 });

    const text = res.data?.candidates?.[0]?.content?.parts?.[0]?.text || '';
    const match = text.match(/\{[\s\S]*?\}/);
    if (!match) throw new Error('No JSON in response');
    return JSON.parse(match[0]);
  } catch (e) {
    return { decision: 'KEEP', confidence: 'LOW', reason: 'Review failed — kept by default' };
  }
}

async function checkSimilarity(b64A, mimeA, b64B, mimeB, apiKey) {
  try {
    const res = await axios.post(`${GEMINI_URL}?key=${apiKey}`, {
      contents: [{ parts: [
        { inline_data: { mime_type: mimeA, data: b64A } },
        { inline_data: { mime_type: mimeB, data: b64B } },
        { text: 'Are these two photos nearly identical (same pose, angle, expression)?\nJSON only: {"too_similar":false,"score":30}' }
      ]}],
      generationConfig: { temperature: 0.1, maxOutputTokens: 100 },
      safetySettings: SAFETY,
    }, { timeout: 30000 });

    const text = res.data?.candidates?.[0]?.content?.parts?.[0]?.text || '';
    const match = text.match(/\{[\s\S]*?\}/);
    if (!match) return { too_similar: false };
    return JSON.parse(match[0]);
  } catch (e) {
    return { too_similar: false };
  }
}

const sleep = ms => new Promise(r => setTimeout(r, ms));

app.get('/health', (req, res) => res.json({ status: 'ok' }));

app.get('/api/sort', async (req, res) => {
  const { sourceUrl, destUrl, geminiKey } = req.query;
  if (!sourceUrl || !destUrl) return res.status(400).json({ error: 'sourceUrl and destUrl required' });

  const apiKey = geminiKey || process.env.GEMINI_API_KEY;
  if (!apiKey) return res.status(400).json({ error: 'Gemini API key required' });

  res.setHeader('Content-Type', 'text/event-stream');
  res.setHeader('Cache-Control', 'no-cache');
  res.setHeader('Connection', 'keep-alive');
  res.setHeader('X-Accel-Buffering', 'no');
  res.flushHeaders();

  const send = data => res.write(`data: ${JSON.stringify(data)}\n\n`);
  const ping = setInterval(() => res.write(': ping\n\n'), 15000);

  try {
    const sourceId = extractId(sourceUrl);
    const destId = extractId(destUrl);

    send({ type: 'status', message: 'Fetching image list...' });
    const images = await listImages(sourceId);

    if (!images.length) {
      send({ type: 'error', message: 'No images found. Make sure you shared the folder with the service account email.' });
      return;
    }

    send({ type: 'total', total: images.length });
    let kept = 0, deleted = 0;

    for (let i = 0; i < images.length; i += 3) {
      const batch = images.slice(i, i + 3);
      send({ type: 'status', message: `Set ${Math.floor(i/3)+1} — images ${i+1}–${i+batch.length}` });

      const results = [];
      for (const file of batch) {
        send({ type: 'reviewing', name: file.name, index: i + results.length + 1, total: images.length });
        try {
          const base64 = await downloadBase64(file.id);
          const result = await reviewImage(base64, file.mimeType, apiKey);
          results.push({ file, base64, result });
          send({ type: 'result', name: file.name, ...result });
        } catch (e) {
          results.push({ file, base64: null, result: { decision: 'KEEP', confidence: 'LOW', reason: 'Error — kept by default' } });
        }
        await sleep(1000);
      }

      // Similarity check among keeps
      const keeps = results.map((r, idx) => ({ ...r, idx })).filter(r => r.result.decision === 'KEEP' && r.base64);
      for (let a = 0; a < keeps.length; a++) {
        for (let b = a + 1; b < keeps.length; b++) {
          const sim = await checkSimilarity(keeps[a].base64, keeps[a].file.mimeType, keeps[b].base64, keeps[b].file.mimeType, apiKey);
          if (sim.too_similar || sim.score >= 75) {
            results[keeps[b].idx].result = { decision: 'DELETE', confidence: 'HIGH', reason: `Too similar to ${keeps[a].file.name}` };
            send({ type: 'result', name: keeps[b].file.name, decision: 'DELETE', confidence: 'HIGH', reason: `Too similar to ${keeps[a].file.name}` });
          }
          await sleep(500);
        }
      }

      // Copy keeps
      for (const { file, result } of results) {
        if (result.decision === 'KEEP') {
          try { await copyFile(file.id, file.name, destId); kept++; }
          catch (e) { console.error('Copy failed:', e.message); }
        } else { deleted++; }
      }

      send({ type: 'progress', kept, deleted, processed: Math.min(i + 3, images.length), total: images.length });
    }

    send({ type: 'done', kept, deleted, total: images.length });
  } catch (e) {
    send({ type: 'error', message: e.message });
  } finally {
    clearInterval(ping);
    res.end();
  }
});

const PORT = process.env.PORT || 3000;
app.listen(PORT, () => console.log(`✅ Running on port ${PORT}`));
