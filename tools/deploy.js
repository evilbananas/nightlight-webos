'use strict';
// Installs the .ipk for the current version on the TV with ares-install.
// ares-install often fails right after uploading with "Unable to exec" (the TV's SSH server refuses
// the next command on the same connection), and running it again usually works, so this retries.
// Usage: npm run deploy (after npm run package)
const { spawnSync } = require('child_process');
const fs = require('fs');
const path = require('path');

const ATTEMPTS = 5;
const root = path.join(__dirname, '..');
const app = require(path.join(root, 'app', 'appinfo.json'));
const ipk = path.join('dist', `${app.id}_${app.version}_all.ipk`);

if (!fs.existsSync(path.join(root, ipk))) {
  console.error(`deploy: ${ipk} not found. Run npm run package first`);
  process.exit(1);
}

for (let attempt = 1; attempt <= ATTEMPTS; attempt++) {
  // shell: true so ares-install resolves from node_modules/.bin (npm adds it to PATH) and on Windows.
  const r = spawnSync('ares-install', [ipk], { cwd: root, shell: true, encoding: 'utf8' });
  if (r.error) {
    console.error(`deploy: could not run ares-install: ${r.error.message}`);
    process.exit(1);
  }
  const output = (r.stdout || '') + (r.stderr || '');
  if (r.status === 0) {
    process.stdout.write(output);
    process.exit(0);
  }
  if (!/Unable to exec/.test(output) || attempt === ATTEMPTS) {
    process.stderr.write(output);
    process.exit(r.status || 1);
  }
  console.log(`deploy: ares-install failed with "Unable to exec", trying again (${attempt + 1} of ${ATTEMPTS})`);
}
