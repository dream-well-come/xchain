import { env, pipeline } from '../models/dist/transformers.min.js';

env.allowRemoteModels = false;
env.allowLocalModels = true;
env.useBrowserCache = false;
env.localModelPath = new URL('../models/', import.meta.url).pathname;
const wasm = env.backends.onnx.wasm;
wasm.wasmPaths = new URL('../models/dist/', import.meta.url).href;
wasm.numThreads = 1;

let extract;
self.onmessage = async ({ data: { model, texts, task } }) => {
  try {
    extract ??= await pipeline('feature-extraction', model, { device: 'wasm', dtype: 'q8', local_files_only: true });
    const e5 = model === 'multilingual-e5-small';
    const input = texts.map((text, i) => e5
      ? ((task === 'search' && i > 0 ? 'passage: ' : 'query: ') + text)
      : text);
    const vectors = [];
    for (let i = 0; i < input.length; i += 8) {
      const tensor = await extract(input.slice(i, i + 8), { pooling: e5 ? 'mean' : 'cls', normalize: true });
      vectors.push(...tensor.tolist());
      tensor.dispose();
    }
    self.postMessage({ vectors });
  } catch {
    self.postMessage({ error: true });
  }
};
