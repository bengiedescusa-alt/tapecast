// Settings, all optional. Put them in a file named .env in the project folder
// (one NAME=value per line; see .env.example) or set them as environment variables.
//
//   PORT              port to listen on (8787)
//   HOST              interface to bind (127.0.0.1; use 0.0.0.0 to accept other computers)
//   PUBLIC_URL        address other people use to reach this server; used in share links
//   DATA_DIR          where the database, videos and models are stored (server/data)
//   MODELS_DIR        where AI models are downloaded (DATA_DIR/models)
//   MAX_VIDEO_BYTES   size limit per video (4 GiB)
//   TAPECAST_AI=0     turn off transcripts, titles, summaries and chapters
//   WHISPER_MODEL     speech model: base | small | large-v3-turbo, or a Hugging Face id (small)
//   WHISPER_LANGUAGE  language spoken in recordings: auto to hear it in each video,
//                     or a language code such as en or de (auto)
//   LLM_MODEL         language model: a node-llama-cpp model address or a .gguf path
//   SETUP_CODE        fixed first-run setup code (random by default)
//   TAPECAST_DESKTOP_BUBBLE=0  never show the camera bubble over other apps (desktop/)
//   TAPECAST_BUBBLE_TEST=1     test mode for that bubble: a fake camera, and a route that describes its window

import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
if (process.env.TAPECAST_NO_ENV_FILE !== '1') {
  try {
    process.loadEnvFile(path.resolve(here, '../../.env'));
  } catch {
    // No .env file: defaults and real environment variables apply.
  }
}
const env = process.env;

export const SERVER_DIR = path.resolve(here, '..');
export const WEB_DIR = path.join(SERVER_DIR, 'web');
export const PORT = Number(env.PORT || 8787);
export const HOST = env.HOST || '127.0.0.1';
export const PUBLIC_URL = (env.PUBLIC_URL || '').replace(/\/+$/, '');
export const DATA_DIR = path.resolve(env.DATA_DIR || path.join(SERVER_DIR, 'data'));
export const VIDEOS_DIR = path.join(DATA_DIR, 'videos');
export const MODELS_DIR = path.resolve(env.MODELS_DIR || path.join(DATA_DIR, 'models'));
export const MAX_VIDEO_BYTES = Number(env.MAX_VIDEO_BYTES || 4 * 1024 ** 3);
export const SETUP_CODE = env.SETUP_CODE || '';

export const AI_ENABLED = env.TAPECAST_AI !== '0';
export const DESKTOP_BUBBLE = env.TAPECAST_DESKTOP_BUBBLE !== '0';
export const BUBBLE_TEST = env.TAPECAST_BUBBLE_TEST === '1';

const WHISPER_MODELS = {
  base: 'onnx-community/whisper-base_timestamped',
  small: 'onnx-community/whisper-small_timestamped',
  'large-v3-turbo': 'onnx-community/whisper-large-v3-turbo_timestamped',
};
export const WHISPER_MODEL = WHISPER_MODELS[env.WHISPER_MODEL || 'small'] || env.WHISPER_MODEL;
export const WHISPER_LANGUAGE = (env.WHISPER_LANGUAGE || 'auto').toLowerCase();
export const LLM_MODEL = env.LLM_MODEL || 'hf:unsloth/Qwen3-4B-Instruct-2507-GGUF:Q4_K_M';
