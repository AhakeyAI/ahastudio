// Isolated CPU decoder. The application passes only PCM on stdin and uses the
// verified model directory as cwd so non-ASCII Windows paths stay out of C APIs.
const { resolve } = require('node:path');
const platform = process.platform === 'win32' ? 'win' : process.platform;
const native = resolve(__dirname, '../../../node_modules/sherpa-onnx-' + platform + '-' + process.arch);
const addon = require(resolve(native, 'sherpa-onnx.node'));

async function decode() {
  const chunks = [];
  for await (const chunk of process.stdin) chunks.push(chunk);
  const pcm = Buffer.concat(chunks);
  const samples = new Float32Array(pcm.buffer, pcm.byteOffset, pcm.byteLength / 4);
  const recognizer = addon.createOfflineRecognizer({
    featConfig: { sampleRate: 16000, featureDim: 80 },
    modelConfig: {
      tokens: 'tokens.txt', zipformerCtc: { model: 'model.int8.onnx' },
      numThreads: 2, provider: 'cpu', debug: 0,
    },
  });
  const stream = addon.createOfflineStream(recognizer);
  addon.acceptWaveformOffline(stream, { samples, sampleRate: 16000 });
  addon.decodeOfflineStream(recognizer, stream);
  const { text } = JSON.parse(addon.getOfflineStreamResultAsJson(stream));
  process.stdout.write(JSON.stringify({ text }));
}

decode().catch(() => { process.exitCode = 1; });
