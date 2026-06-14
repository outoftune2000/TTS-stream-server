import 'dotenv/config';
import os from 'os';
import express from 'express';
import cors from 'cors';
import rateLimit from 'express-rate-limit';
import { WorkerPool } from './worker-pool.mjs';

const app = express();
const PORT = process.env.PORT || 3000;

// ── Config ──────────────────────────────────────────────────────
const totalCores = os.cpus().length;
const poolSize = Math.min(
  Number(process.env.WORKER_POOL_SIZE) || totalCores,
  16 // reasonable cap
);

const ompOverride = process.env.OMP_NUM_THREADS;
const ompThreads = ompOverride
  ? Number(ompOverride)
  : Math.max(1, Math.floor(totalCores / poolSize));
process.env.OMP_NUM_THREADS = String(ompThreads);

const MAX_WORDS = Number(process.env.MAX_WORDS) || 1000;
const RATE_LIMIT_MAX = Number(process.env.RATE_LIMIT_MAX) || 40;
const RATE_LIMIT_WINDOW_MS = Number(process.env.RATE_LIMIT_WINDOW_MS) || 60000;

var device = 'cpu';
var gpuEnv = (process.env.KOKORO_GPU || '').toLowerCase();
if (gpuEnv === 'true' || gpuEnv === '1' || gpuEnv === 'yes') {
  device = 'cuda';
} else if (gpuEnv && gpuEnv !== 'false' && gpuEnv !== 'no' && gpuEnv !== '0') {
  device = gpuEnv;
}

let pool = null;
let ready = false;

function serverReady() { return ready; }

// ── Rate limiter (TTS endpoints only) ──────────────────────────
const ttsLimiter = rateLimit({
  windowMs: RATE_LIMIT_WINDOW_MS,
  max: RATE_LIMIT_MAX,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'Too many requests, please try again later.' },
});

// ── Validation helpers ─────────────────────────────────────────
const VALID_SPEEDS = { min: 0.5, max: 2.0 };

let knownVoices = [];
let knownVoiceIds = [];

function setKnownVoices(list) { knownVoices = list; knownVoiceIds = list.map(v => v.id); }

function validateTTS(body) {
  const errors = [];
  const text = (body.text || '').trim();
  if (!text) errors.push('text is required');
  else if (text.split(/\s+/).length > MAX_WORDS) {
    errors.push(`text exceeds ${MAX_WORDS} words`);
  }

  const voice = body.voice || 'af_heart';
  if (knownVoiceIds.length > 0 && !knownVoiceIds.includes(voice)) {
    errors.push(`Unknown voice: ${voice}`);
  }

  const speed = body.speed !== undefined ? Number(body.speed) : 1.0;
  if (isNaN(speed) || speed < VALID_SPEEDS.min || speed > VALID_SPEEDS.max) {
    errors.push(`speed must be between ${VALID_SPEEDS.min} and ${VALID_SPEEDS.max}`);
  }

  return { errors, text, voice, speed };
}

// ── Express setup ──────────────────────────────────────────────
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

// ── Routes ─────────────────────────────────────────────────────

app.get('/health', (_req, res) => {
  res.json({
    status: serverReady() ? 'ok' : 'loading',
    ready,
    device,
    threads: Number(process.env.OMP_NUM_THREADS),
    poolSize,
    workers: pool ? pool.entries.length : 0,
    queued: pool ? pool.queue.length : 0,
  });
});

app.get('/voices', (_req, res) => {
  if (!serverReady()) return res.status(503).json({ error: 'Engine loading' });
  res.json({ voices: knownVoices });
});

app.post('/tts', ttsLimiter, async (req, res) => {
  if (!serverReady()) return res.status(503).json({ error: 'Engine still loading' });

  const { errors, text, voice, speed } = validateTTS(req.body);
  if (errors.length) return res.status(400).json({ error: errors.join('; ') });

  const ac = new AbortController();
  req.on('close', () => ac.abort());

  try {
    const result = await pool.runTask({
      text,
      voice,
      speed,
      mode: 'wav',
      signal: ac.signal,
      timeout: 60000,
    });

    if (!result || !result.wav) {
      return res.status(500).json({ error: 'No audio generated' });
    }

    const wavBuf = Buffer.from(result.wav, 'base64');
    res.set({
      'Content-Type': 'audio/wav',
      'Content-Length': wavBuf.length,
      'X-Duration-Sec': result.durationSec,
    });
    res.send(wavBuf);
  } catch (err) {
    if (err.message === 'Request aborted by client' || err.message === 'Request aborted') {
      if (!res.headersSent) res.end();
      return;
    }
    console.error('TTS error:', err);
    if (!res.headersSent) {
      res.status(err.message === 'Task timed out' ? 503 : 500)
        .json({ error: err.message });
    }
  }
});

app.post('/tts/stream', ttsLimiter, async (req, res) => {
  if (!serverReady()) return res.status(503).json({ error: 'Engine still loading' });

  const { errors, text, voice, speed } = validateTTS(req.body);
  if (errors.length) return res.status(400).json({ error: errors.join('; ') });

  res.setHeader('Content-Type', 'text/event-stream');
  res.setHeader('Cache-Control', 'no-cache');
  res.setHeader('Connection', 'keep-alive');
  res.setHeader('X-Accel-Buffering', 'no');
  res.flushHeaders();

  const ac = new AbortController();
  req.on('close', () => ac.abort());

  let streamEnded = false;
  function endStream() {
    if (streamEnded) return;
    streamEnded = true;
    res.end();
  }

  try {
    await pool.runTask({
      text,
      voice,
      speed,
      mode: 'stream',
      signal: ac.signal,
      timeout: 60000,
      onChunk: (chunk) => {
        if (streamEnded) return;
        const payload = JSON.stringify({
          index: chunk.index,
          text: chunk.text,
          wav: chunk.wav,
          durationSec: chunk.durationSec,
        });
        res.write(`event: chunk\ndata: ${payload}\n\n`);
      },
    });

    if (!streamEnded) {
      res.write(`event: done\ndata: {}\n\n`);
      res.end();
    }
  } catch (err) {
    if (err.message === 'Request aborted by client' || err.message === 'Request aborted') {
      endStream();
      return;
    }
    console.error('Stream error:', err);
    if (!streamEnded) {
      if (!res.headersSent) {
        res.status(500).json({ error: err.message });
      } else {
        res.write(`event: error\ndata: ${JSON.stringify({ error: err.message })}\n\n`);
        res.end();
      }
    }
  }
});

app.use((_req, res) => {
  res.status(404).json({ error: 'Not found. Try POST /tts, POST /tts/stream, GET /voices, GET /health' });
});

// ── Startup ────────────────────────────────────────────────────

async function startup() {
  console.log(`Device: ${device}`);
  console.log(`Pool: ${poolSize} workers, OMP: ${ompThreads} threads each, cores: ${totalCores}`);

  pool = new WorkerPool({ size: poolSize, device });

  // Warm up workers sequentially (parallel warmup causes segfaults in ONNX Runtime)
  console.log('Warming up workers...');
  const warmupStart = Date.now();
  for (let i = 0; i < poolSize; i++) {
    await pool.runTask({
      warmup: true,
      mode: 'wav',
      text: 'Warmup.',
      voice: 'af_heart',
      speed: 1.0,
      timeout: 120000,
    });
    console.log(`  Worker ${i + 1}/${poolSize} ready`);
  }
  const warmupMs = Date.now() - warmupStart;
  console.log(`All workers ready (${warmupMs}ms)`);

  // Build voice list from any worker
  knownVoices = [
    { id: 'af_heart', name: 'Heart', language: 'en-us', gender: 'Female', quality: 'A' },
    { id: 'af_alloy', name: 'Alloy', language: 'en-us', gender: 'Female', quality: 'C' },
    { id: 'af_aoede', name: 'Aoede', language: 'en-us', gender: 'Female', quality: 'C+' },
    { id: 'af_bella', name: 'Bella', language: 'en-us', gender: 'Female', quality: 'A-' },
    { id: 'af_jessica', name: 'Jessica', language: 'en-us', gender: 'Female', quality: 'D' },
    { id: 'af_kore', name: 'Kore', language: 'en-us', gender: 'Female', quality: 'C' },
    { id: 'af_nicole', name: 'Nicole', language: 'en-us', gender: 'Female', quality: 'B-' },
    { id: 'af_nova', name: 'Nova', language: 'en-us', gender: 'Female', quality: 'C' },
    { id: 'af_river', name: 'River', language: 'en-us', gender: 'Female', quality: 'C' },
    { id: 'af_sarah', name: 'Sarah', language: 'en-us', gender: 'Female', quality: 'B' },
    { id: 'af_sky', name: 'Sky', language: 'en-us', gender: 'Female', quality: 'C' },
    { id: 'am_adam', name: 'Adam', language: 'en-us', gender: 'Male', quality: 'C+' },
    { id: 'am_echo', name: 'Echo', language: 'en-us', gender: 'Male', quality: 'D' },
    { id: 'am_eric', name: 'Eric', language: 'en-us', gender: 'Male', quality: 'C' },
    { id: 'am_fenrir', name: 'Fenrir', language: 'en-us', gender: 'Male', quality: 'B' },
    { id: 'am_liam', name: 'Liam', language: 'en-us', gender: 'Male', quality: 'D' },
    { id: 'am_michael', name: 'Michael', language: 'en-us', gender: 'Male', quality: 'D' },
    { id: 'am_onyx', name: 'Onyx', language: 'en-us', gender: 'Male', quality: 'D' },
    { id: 'am_puck', name: 'Puck', language: 'en-us', gender: 'Male', quality: 'D' },
    { id: 'bf_emma', name: 'Emma', language: 'en-gb', gender: 'Female', quality: 'D' },
    { id: 'bf_isabella', name: 'Isabella', language: 'en-gb', gender: 'Female', quality: 'C' },
    { id: 'bm_george', name: 'George', language: 'en-gb', gender: 'Male', quality: 'C' },
    { id: 'bm_lewis', name: 'Lewis', language: 'en-gb', gender: 'Male', quality: 'C' },
    { id: 'ff_siwus', name: 'Siwus', language: 'fr-fr', gender: 'Female', quality: 'B' },
  ];
  setKnownVoices(knownVoices);

  ready = true;
  const server = app.listen(PORT, () => {
    console.log(`Kokoro server on http://localhost:${PORT}`);
    console.log(`  POST /tts        — text-to-speech`);
    console.log(`  POST /tts/stream — streaming TTS (SSE)`);
    console.log(`  GET  /voices     — list voices`);
    console.log(`  GET  /health     — health check`);
    console.log(`  Device: ${device}, Pool: ${poolSize} workers, OMP: ${ompThreads} threads`);
  });

  // ── Graceful shutdown ────────────────────────────────────────
  async function shutdown(signal) {
    console.log(`\n${signal} received — shutting down...`);
    ready = false;
    // Health check returns false immediately
    server.close(() => console.log('HTTP server closed'));

    try {
      await pool.drain(30000);
      console.log('Pool drained');
    } catch {
      console.log('Pool drain timeout, forcing terminate');
    }
    await pool.destroy();
    console.log('Workers terminated');
    process.exit(0);
  }

  process.on('SIGTERM', () => shutdown('SIGTERM'));
  process.on('SIGINT', () => shutdown('SIGINT'));
}

startup().catch(err => {
  console.error('Failed to start:', err);
  process.exit(1);
});
