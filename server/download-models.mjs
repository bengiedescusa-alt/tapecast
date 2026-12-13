// Downloads the AI models ahead of time, so the first recording does not wait for them.
//
//   npm run models

import path from 'node:path';
import { AI_ENABLED, LLM_MODEL, MODELS_DIR, WHISPER_MODEL } from './lib/config.mjs';

if (!AI_ENABLED) {
  console.log('AI is turned off (TAPECAST_AI=0); nothing to download.');
  process.exit(0);
}

function meter(label) {
  let shown = -1;
  return (fraction) => {
    const percent = Math.floor(fraction * 100);
    if (percent === shown) return;
    shown = percent;
    process.stdout.write(`\r${label}: ${percent}%   `);
  };
}

console.log(`Models are stored in ${MODELS_DIR}\n`);

console.log(`Speech model: ${WHISPER_MODEL}`);
const { pipeline, env } = await import('@huggingface/transformers');
env.cacheDir = path.join(MODELS_DIR, 'speech');
env.allowLocalModels = false;
const speech = meter('  downloading');
const recognizer = await pipeline('automatic-speech-recognition', WHISPER_MODEL, {
  dtype: 'q8',
  progress_callback: (info) => info.status === 'progress_total' && speech(info.progress / 100),
});
await recognizer.dispose?.();
console.log('\r  ready                 ');

console.log(`\nLanguage model: ${LLM_MODEL}`);
const { getLlama, resolveModelFile } = await import('node-llama-cpp');
const language = meter('  downloading');
const modelPath = await resolveModelFile(LLM_MODEL, {
  directory: path.join(MODELS_DIR, 'language'),
  cli: false,
  onProgress: ({ totalSize, downloadedSize }) => totalSize && language(downloadedSize / totalSize),
});
console.log('\r  ready                 ');

const llama = await getLlama({ logLevel: 'error' });
console.log(`\nGraphics acceleration for the language model: ${llama.gpu || 'none (it will run on the processor)'}`);
console.log(`Model file: ${modelPath}`);
process.exit(0);
