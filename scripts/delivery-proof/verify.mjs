import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

import { proofHashes as hashes } from '../../market/community/demo/proof-assets.js';

export function checkedBytes(dir, name) {
  const bytes = readFileSync(join(dir, name));
  const digest = createHash('sha256').update(bytes).digest('hex');
  if (digest !== hashes[name]) throw Error(name + ' SHA-256 mismatch: ' + digest);
  return bytes;
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  const dir = process.argv[2] || 'dist';
  for (const name of Object.keys(hashes)) {
    checkedBytes(dir, name);
    console.log('SHA-256 OK', name);
  }
}
