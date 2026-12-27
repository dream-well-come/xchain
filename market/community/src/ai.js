import { models } from './match.js';

function createEncoder() {
  let worker, active, cancel;
  // 切换模型或放弃一次推理时，释放旧 Worker 并结束它的请求。
  function dispose() {
    worker?.terminate();
    worker = active = null;
  }

  function encode(model, texts, task) {
    if (!Object.hasOwn(models, model)) throw new Error('请选择可用的本地模型');
    cancel?.();
    if (active !== model) {
      dispose();
      worker = new Worker(new URL('./encoder.js', import.meta.url), { type: 'module' });
      active = model;
    }
    return new Promise((resolve, reject) => {
      const finish = vectors => {
        clearTimeout(timeout);
        cancel = null;
        worker.onerror = worker.onmessage = null;
        if (vectors) resolve(vectors);
        else {
          dispose();
          reject(new Error('本地模型未完成推理'));
        }
      };
      cancel = () => finish(null);
      const timeout = setTimeout(cancel, 90000);
      worker.onerror = cancel;
      worker.onmessage = ({ data }) => finish(data.vectors);
      worker.postMessage({ model, texts, task });
    });
  }

  encode.cancel = () => cancel?.();
  return encode;
}

export { models, createEncoder };
