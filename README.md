# Kokoro-82M TTS Server

A lightweight HTTP server for neural text-to-speech using the [Kokoro-82M](https://huggingface.co/onnx-community/Kokoro-82M-v1.0-ONNX) model via `kokoro-js`. Delivers full WAV files or real-time streaming audio over Server-Sent Events (SSE).

- ~82 MB quantized ONNX model (q4), first download from HuggingFace on startup
- 28 voices across multiple languages and genders, each with a quality grade
- CUDA GPU acceleration supported via ONNX Runtime
- Streaming SSE endpoint for low-latency audio chunk delivery

---

## Quick Start

```bash
# 1. Install dependencies
npm install

# 2. (Optional) Configure environment
cp .env.example .env   # edit PORT or KOKORO_GPU as needed

# 3. Start the server
bash start.sh
# or directly:
node server.mjs
```

On first launch, the server downloads the model from HuggingFace (~82 MB). Subsequent starts load from cache.

```bash
# Verify the server is running
curl http://localhost:3000/health
```

### Docker

```bash
# Build the image
docker build -t kokoro-server .

# Run (CPU)
docker run -d -p 3000:3000 --name kokoro kokoro-server

# Run with custom port and thread count
docker run -d -p 8080:3000 \
  -e OMP_NUM_THREADS=2 \
  --name kokoro kokoro-server

# Check logs
docker logs -f kokoro
```

The Docker image uses `node:22-bookworm-slim` and defaults to CPU inference. Model weights are cached inside the container and persist across restarts as long as the container isn't removed.

---

## Configuration

Create a `.env` file in the project root (`.env` is gitignored by default):

```bash
# Server port (default: 3000)
PORT=3000

# GPU acceleration — set to "true", "1", or a specific device name
# (default: cpu, unset or "false" disables GPU)
# KOKORO_GPU=true

# OMP thread count — set via environment variable
# (default: 4, tuned for the q4 model on typical CPUs)
# OMP_NUM_THREADS=4
```

The startup script (`start.sh`) sources `.env` automatically and——if `KOKORO_GPU` is enabled——injects `/tmp/cuda12-compat` into `LD_LIBRARY_PATH` for CUDA 12 compatibility.

---

## API Reference

### `GET /health`

Returns the server's operational status.

**Response `200 OK`:**

```json
{
  "status": "ok",
  "ready": true,
  "device": "cpu",
  "threads": 4
}
```

| Field     | Type      | Description                                      |
|-----------|-----------|--------------------------------------------------|
| `status`  | `string`  | `"ok"` when the model is loaded, `"loading"` during initialization |
| `ready`   | `boolean` | `true` once the model is ready for inference     |
| `device`  | `string`  | Execution device: `"cpu"`, `"cuda"`, or a custom device name |
| `threads` | `number`  | Value of `OMP_NUM_THREADS`                       |

---

### `GET /voices`

Lists all available TTS voices with metadata and quality grades.

**Response `200 OK`:**

```json
{
  "voices": [
    {
      "id": "af_heart",
      "name": "Heart",
      "language": "en-us",
      "gender": "female",
      "quality": "A"
    },
    {
      "id": "am_adam",
      "name": "Adam",
      "language": "en-us",
      "gender": "male",
      "quality": "B"
    }
  ]
}
```

**Response `503 Service Unavailable`** (engine still loading):

```json
{ "error": "Engine loading" }
```

| Field      | Type     | Description                              |
|------------|----------|------------------------------------------|
| `id`       | `string` | Voice identifier (use in TTS requests)   |
| `name`     | `string` | Human-readable voice name                |
| `language` | `string` | Language code (e.g. `"en-us"`, `"ja"`)   |
| `gender`   | `string` | `"female"` or `"male"`                   |
| `quality`  | `string` | Letter grade `"A"` through `"F"`         |

The server exposes **28 voices** in total. See the [Voice Quality Grades](#voice-quality-grades) section for an explanation of the rating system.

---

### `POST /tts`

Generates a complete WAV audio file from text.

**Request:**

```json
{
  "text": "Welcome to Kokoro, the high-quality neural text-to-speech engine.",
  "voice": "af_heart",
  "speed": 1.0
}
```

| Parameter | Type     | Default      | Description                                    |
|-----------|----------|--------------|------------------------------------------------|
| `text`    | `string` | **(required)** | The text to synthesize                           |
| `voice`   | `string` | `"af_heart"` | Voice ID from the `/voices` endpoint           |
| `speed`   | `number` | `1.0`        | Speaking speed multiplier (`0.5` – `2.0`)      |

**Response `200 OK`:**

- **Content-Type:** `audio/wav`
- **Content-Length:** byte size of the WAV data
- **X-Duration-Sec:** exact duration in seconds (e.g. `"3.45"`)
- **Body:** raw WAV binary data

**Error responses:**

| Status | Body                                 |
|--------|--------------------------------------|
| 400    | `{ "error": "text is required" }`    |
| 500    | `{ "error": "<inference error>" }`   |
| 503    | `{ "error": "Engine still loading" }`|

**Example with `curl`:**

```bash
curl -X POST http://localhost:3000/tts \
  -H "Content-Type: application/json" \
  -d '{"text":"Hello world","voice":"af_heart"}' \
  --output hello.wav
```

---

### `POST /tts/stream`

Streams synthesized audio chunk-by-chunk over Server-Sent Events (SSE). Each chunk is a separate sentence or phrase, delivered as a base64-encoded WAV.

**Request** (same body as `/tts`):

```json
{
  "text": "This is a longer sentence that will be split into chunks. Each chunk arrives as a separate SSE event.",
  "voice": "af_heart",
  "speed": 1.0
}
```

**Response:**

- **Content-Type:** `text/event-stream`
- **Cache-Control:** `no-cache`
- **Connection:** `keep-alive`
- **X-Accel-Buffering:** `no` (disables nginx buffering)

**Event types:**

#### `event: chunk`

Delivered once per synthesized sentence/phrase.

```
event: chunk
data: {"index":0,"text":"This is a longer sentence that will be split into chunks.","wav":"<base64-encoded WAV data>","durationSec":"3.12"}
```

| Field         | Type     | Description                                        |
|---------------|----------|----------------------------------------------------|
| `index`       | `number` | Zero-based chunk sequence number                   |
| `text`        | `string` | The text fragment synthesized in this chunk        |
| `wav`         | `string` | WAV audio data, base64-encoded                     |
| `durationSec` | `string` | Duration of this chunk's audio in seconds          |

#### `event: done`

Sent after all chunks are complete.

```
event: done
data: {"chunks":5}
```

| Field    | Type     | Description                   |
|----------|----------|-------------------------------|
| `chunks` | `number` | Total number of chunks streamed |

#### `event: error`

Sent if an error occurs mid-stream (after headers are sent).

```
event: error
data: {"error":"<error message>"}
```

**Pre-header error** (before any event is sent): returns HTTP `503` or `400` as a standard JSON body.

**Example with `curl`:**

```bash
curl -N -X POST http://localhost:3000/tts/stream \
  -H "Content-Type: application/json" \
  -d '{"text":"Hello from Kokoro. This streams in pieces."}'
```

**Example client (JavaScript):**

```javascript
const response = await fetch('http://localhost:3000/tts/stream', {
  method: 'POST',
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify({ text: 'Hello from Kokoro. This streams in pieces.' }),
});

const reader = response.body.getReader();
const decoder = new TextDecoder();
let buffer = '';

while (true) {
  const { done, value } = await reader.read();
  if (done) break;
  buffer += decoder.decode(value, { stream: true });

  const parts = buffer.split('\n\n');
  buffer = parts.pop(); // keep incomplete part

  for (const part of parts) {
    if (part.startsWith('event: chunk')) {
      const dataLine = part.split('\n').find(l => l.startsWith('data: '));
      const payload = JSON.parse(dataLine.slice(6));
      const wavBytes = Uint8Array.from(atob(payload.wav), c => c.charCodeAt(0));
      const audioUrl = URL.createObjectURL(new Blob([wavBytes], { type: 'audio/wav' }));
      new Audio(audioUrl).play();
    } else if (part.startsWith('event: done')) {
      console.log('Stream complete');
    }
  }
}
```

---

## Voice Quality Grades

Each voice in Kokoro-82M is labelled with a **quality grade** (`A` through `F`) that estimates its overall naturalness and fidelity. This rating is built into the `kokoro-js` model metadata.

| Grade | Meaning                                                    |
|-------|------------------------------------------------------------|
| **A** | **Excellent** — near-human naturalness, minimal artifacts  |
| **B** | **Good** — very natural, occasional subtle artifacts       |
| **C** | **Average** — intelligible and clean, but sounds synthetic |
| **D** | **Below average** — noticeable artifacts, less natural     |
| **E** | **Poor** — robotic, frequent artifacts                     |
| **F** | **Lowest** — heavily synthetic, use only if necessary      |

The grade is an **aggregate score** computed by the model trainer. It correlates with pronunciation accuracy, prosody, and audio clarity. When choosing a voice, start with grade `A` or `B` voices (e.g. `af_heart`, `af_bella`, `am_adam`) for the best quality.

---

## Performance Notes

### Quantization

The server loads the model in **q4 (4-bit) quantization**:

```js
tts = await KokoroTTS.from_pretrained('onnx-community/Kokoro-82M-v1.0-ONNX', {
  dtype: 'q4',
  device: device
});
```

This reduces the model size from ~180 MB (fp32) to ~82 MB and significantly speeds up CPU inference with minimal quality loss.

### OMP Thread Tuning

`OMP_NUM_THREADS` controls how many CPU threads ONNX Runtime uses for matrix operations. The default is **4 threads**, which benchmarks as the sweet spot for this q4 model on typical server CPUs.

- **Increase** (e.g. `8`) on machines with many cores — can improve throughput but may hit diminishing returns due to thread contention.
- **Decrease** (e.g. `2`) on shared systems or when running alongside other CPU-bound workloads.

Set it via environment variable:

```bash
export OMP_NUM_THREADS=8
node server.mjs
```

Or add it to `.env`:

```
OMP_NUM_THREADS=8
```

### GPU vs CPU

| Aspect        | CPU                          | CUDA GPU                          |
|---------------|------------------------------|-----------------------------------|
| Latency       | ~200–500 ms per sentence     | ~50–150 ms per sentence           |
| Throughput    | 1–2× realtime (4 threads)    | 5–10× realtime                    |
| Setup         | Zero config                  | Requires CUDA 12 runtime + compat |
| Memory        | ~300 MB RSS                  | ~400 MB VRAM + ~200 MB RSS        |

To enable GPU:

```bash
# .env
KOKORO_GPU=true
```

The startup script (`start.sh`) automatically adds `/tmp/cuda12-compat` to `LD_LIBRARY_PATH` when `KOKORO_GPU` is active. If you have a different CUDA installation, set `LD_LIBRARY_PATH` yourself or edit `start.sh`.

You can also pass any valid ONNX Runtime device string (e.g. `"dml"` for DirectML on Windows):

```
KOKORO_GPU=dml
```

---

## Environment Variables

| Variable           | Default   | Description                                     |
|--------------------|-----------|-------------------------------------------------|
| `PORT`             | `3000`    | HTTP server listen port                         |
| `KOKORO_GPU`       | _(unset)_ | Enables GPU: `true`, `1`, `yes`, or device name (`cuda`, `dml`, etc.) |
| `OMP_NUM_THREADS`  | `4`       | CPU threads for ONNX Runtime inference          |

All variables are loaded from `.env` by the startup script, or can be set directly in the shell environment.

---

## Dependencies

| Package              | Role                                        |
|----------------------|---------------------------------------------|
| `kokoro-js`         | Kokoro-82M model binding (TTS engine)        |
| `onnxruntime-node`  | ONNX Runtime backend for Node.js (peer dep, installed via `allowScripts` in package.json) |
| `express`           | HTTP server framework                        |
| `cors`              | Cross-Origin Resource Sharing middleware      |
| `dotenv`            | `.env` file loading                          |

Install everything with:

```bash
npm install
```

> **Note:** `onnxruntime-node` requires native compilation or prebuilt binaries. The `allowScripts` field in `package.json` permits its install scripts to run. If you skip scripts during install (`npm install --ignore-scripts`), ONNX Runtime won't work.

---

## Project Structure

```
kokoro-server/
├── server.mjs         # Express server, all endpoints, model init
├── start.sh           # Env loader + optional CUDA compat path
├── .env               # User configuration (gitignored)
├── .env.example       # Example config (if present)
├── package.json       # Dependencies and scripts
├── .gitignore
└── README.md
```

---

## License

This project is licensed under [Apache 2.0](./LICENSE) (or see `package.json`).
