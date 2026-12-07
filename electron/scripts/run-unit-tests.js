'use strict';
// npm test — runs every fast unit test (no Electron window, no network).
const { spawnSync } = require('child_process');
const fs = require('fs'), path = require('path');
const tests = fs.readdirSync(__dirname)
  .filter(f => /^test-.*\.js$/.test(f) || f === 'test-backend-validation.mjs')
  .sort();
let failed = 0;
for (const t of tests) {
  const r = spawnSync(process.execPath, [path.join(__dirname, t)], { encoding: 'utf8', timeout: 120000 });
  const ok = r.status === 0;
  if (!ok) failed++;
  console.log(`${ok ? '✓' : '✗'}  ${t}`);
  if (!ok) console.log((r.stdout || '') + (r.stderr || ''));
}
console.log(`\n${tests.length - failed}/${tests.length} unit test files passed`);
process.exit(failed ? 1 : 0);
