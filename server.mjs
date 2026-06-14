import 'dotenv/config';
import os from 'os';
import express from 'express';
import cors from 'cors';
import { KokoroTTS, TextSplitterStream } from 'kokoro-js';

// Benchmark: 4 threads is the sweet spot for this q4 model on this CPU
process.env.OMP_NUM_THREADS = process.env.OMP_NUM_THREADS || '4';

const app = express();
const PORT = process.env.PORT || 3000;

var device = 'cpu';
var gpuEnv = (process.env.KOKORO_GPU || '').toLowerCase();
if (gpuEnv === 'true' || gpuEnv === '1' || gpuEnv === 'yes') {
  device = 'cuda';
} else if (gpuEnv && gpuEnv !== 'false' && gpuEnv !== 'no' && gpuEnv !== '0') {
  device = gpuEnv;
}

let tts = null;
let ready = false;

function serverReady() {
  return ready;
}

async function initEngine() {
  console.log('Device: ' + device);
  console.log('Loading Kokoro model (first time downloads ~82MB from HuggingFace)...');
  tts = await KokoroTTS.from_pretrained(
    'onnx-community/Kokoro-82M-v1.0-ONNX',
    { dtype: 'q4', device: device }
  );
  const voiceCount = Object.keys(tts.voices).length;
  console.log(`Kokoro ready — ${voiceCount} voices available`);

  console.log('Warmup inference...');
  await tts.generate('Warmup.', { voice: 'af_heart', speed: 1.0 });
  console.log('Warmup done, model kernels compiled.');
  ready = true;
}

app.use(cors());
app.use(express.json({ limit: '1mb' }));

function logLine(req, extra) {
  var parts = [new Date().toISOString(), req.method, req.path];
  if (extra) parts.push(extra);
  return parts.join(' ');
}

app.use((req, res, next) => {
  var extra = '';
  if (req.path === '/tts' || req.path === '/tts/stream') {
    var body = req.body || {};
    extra = 'voice=' + (body.voice || 'af_heart') + ' len=' + String(body.text || '').length;
  }
  console.log(logLine(req, '→ ' + extra));

  var start = Date.now();
  res.on('finish', function () {
    var ms = Date.now() - start;
    console.log(logLine(req, '← ' + res.statusCode + ' (' + ms + 'ms)'));
  });
  next();
});

app.get('/health', (_req, res) => {
  res.json({
    status: serverReady() ? 'ok' : 'loading',
    ready,
    device: device,
    threads: Number(process.env.OMP_NUM_THREADS),
  });
});

app.get('/voices', (_req, res) => {
  if (!serverReady()) return res.status(503).json({ error: 'Engine loading' });
  const voices = Object.entries(tts.voices).map(([id, v]) => ({
    id,
    name: v.name,
    language: v.language,
    gender: v.gender,
    quality: v.overallGrade,
  }));
  res.json({ voices });
});

app.post('/tts', async (req, res) => {
  if (!serverReady()) return res.status(503).json({ error: 'Engine still loading' });

  const { text, voice = 'af_heart', speed = 1.0 } = req.body;
  if (!text || typeof text !== 'string' || !text.trim()) {
    return res.status(400).json({ error: 'text is required' });
  }

  try {
    const result = await tts.generate(text.trim(), { voice, speed });
    const wavBuffer = result.toWav();

    res.set({
      'Content-Type': 'audio/wav',
      'Content-Length': wavBuffer.byteLength,
      'X-Duration-Sec': (Object.keys(result.audio).length / result.sampling_rate).toFixed(2),
    });
    res.send(Buffer.from(wavBuffer));
  } catch (err) {
    console.error('TTS error:', err);
    res.status(500).json({ error: err.message });
  }
});

app.post('/tts/stream', async (req, res) => {
  if (!serverReady()) return res.status(503).json({ error: 'Engine still loading' });

  const { text, voice = 'af_heart', speed = 1.0 } = req.body;
  if (!text || typeof text !== 'string' || !text.trim()) {
    return res.status(400).json({ error: 'text is required' });
  }

  res.setHeader('Content-Type', 'text/event-stream');
  res.setHeader('Cache-Control', 'no-cache');
  res.setHeader('Connection', 'keep-alive');
  res.setHeader('X-Accel-Buffering', 'no');
  res.flushHeaders();

  try {
    const splitter = new TextSplitterStream();
    const gen = tts.stream(splitter, { voice, speed });

    splitter.push(text);
    splitter.close();

    let index = 0;
    for await (const chunk of gen) {
      const wavBuffer = chunk.audio.toWav();
      const b64 = Buffer.from(wavBuffer).toString('base64');
      const payload = JSON.stringify({
        index,
        text: chunk.text,
        wav: b64,
        durationSec: (Object.keys(chunk.audio.audio).length / chunk.audio.sampling_rate).toFixed(2),
      });
      res.write(`event: chunk\ndata: ${payload}\n\n`);
      index++;
    }

    res.write(`event: done\ndata: ${JSON.stringify({ chunks: index })}\n\n`);
    res.end();
  } catch (err) {
    console.error('Stream error:', err);
    if (!res.headersSent) {
      res.status(500).json({ error: err.message });
    } else {
      res.write(`event: error\ndata: ${JSON.stringify({ error: err.message })}\n\n`);
      res.end();
    }
  }
});

app.use((_req, res) => {
  res.status(404).json({ error: 'Not found. Try POST /tts, POST /tts/stream, GET /voices, GET /health' });
});

initEngine().then(() => {
  app.listen(PORT, () => {
    console.log(`Kokoro server on http://localhost:${PORT}`);
    console.log(`  POST /tts        — text-to-speech`);
    console.log(`  POST /tts/stream — streaming TTS (SSE)`);
    console.log(`  GET  /voices     — list voices`);
    console.log(`  GET  /health     — health check`);
    console.log(`  Device: ${device}, OMP threads: ${process.env.OMP_NUM_THREADS}`);
  });
}).catch(err => {
  console.error('Failed to initialize Kokoro:', err);
  process.exit(1);
});
