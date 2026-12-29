import { basename, dirname, isAbsolute, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

// 可嵌入 market/community，也可由独立社区显式引用受信任的配套源码。
const parent = fileURLToPath(new URL('../../', import.meta.url));
export function suiteRoot(env = process.env) {
  const root = env.WEB3AI_SUITE_ROOT ?? (basename(parent) === 'market' ? dirname(parent) : parent);
  if (!isAbsolute(root)) throw Error('WEB3AI_SUITE_ROOT 需要绝对路径');
  return resolve(root);
}
