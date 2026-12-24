import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';

// One file without a default export makes Netlify use Lambda compatibility mode for it, which caps
// all environment variables at 4 KB and stopped the Dec 24, 2026 deploy.
test('every file in netlify/functions has a default export', () => {
  const folder = new URL('../netlify/functions/', import.meta.url);
  const old = readdirSync(folder).filter(name => /\.m?js$/.test(name) && !/^export default /m.test(readFileSync(new URL(name, folder), 'utf8')));
  assert.deepEqual(old, []);
});
