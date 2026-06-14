import { KokoroTTS, TextSplitterStream } from 'kokoro-js';

let tts = null;
let aborted = false;

process.on('message', async (msg) => {
  if (msg.type === 'abort') {
    aborted = true;
    return;
  }
  if (msg.type !== 'run') return;

  aborted = false;
  const { taskId, text, voice, speed, mode, device, warmup } = msg;

  try {
    if (!tts) {
      tts = await KokoroTTS.from_pretrained(
        'onnx-community/Kokoro-82M-v1.0-ONNX',
        { dtype: 'q4', device }
      );
    }

    if (warmup) {
      await tts.generate('Warmup.', { voice: 'af_heart', speed: 1.0 });
      process.send({ type: 'warmup_done', taskId });
      return;
    }

    if (!tts.voices[voice]) {
      process.send({ type: 'error', taskId, message: `Unknown voice: ${voice}` });
      return;
    }

    if (mode === 'stream') {
      const splitter = new TextSplitterStream();
      const gen = tts.stream(splitter, { voice, speed });
      splitter.push(text);
      splitter.close();

      let index = 0;
      for await (const chunk of gen) {
        if (aborted) break;
        const wavBuffer = chunk.audio.toWav();
        const samples = chunk.audio.audio.length;
        const durationSec = (samples / chunk.audio.sampling_rate).toFixed(2);

        process.send({
          type: 'chunk',
          taskId,
          index,
          text: chunk.text,
          wav: Buffer.from(wavBuffer).toString('base64'),
          durationSec,
        });
        index++;
      }

      process.send({
        type: aborted ? 'aborted' : 'done',
        taskId,
        chunks: index,
      });
    } else {
      const result = await tts.generate(text, { voice, speed });
      const wavBuffer = result.toWav();
      const samples = result.audio.length;
      const durationSec = (samples / result.sampling_rate).toFixed(2);

      process.send({
        type: 'result',
        taskId,
        durationSec,
        wav: Buffer.from(wavBuffer).toString('base64'),
      });
    }
  } catch (err) {
    process.send({ type: 'error', taskId, message: err.message });
  }
});
