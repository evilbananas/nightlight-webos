'use strict';
// Checks that PRERELEASE in app/js/app.js is empty. The app shows it after the version, so a release
// with it set would show e.g. "v0.3.0-beta". Run by `npm version` (preversion) and `npm run release`.
// Usage: node tools/check-prerelease.js
const fs = require('fs');
const path = require('path');

function prereleaseError() {
  const appJs = fs.readFileSync(path.join(__dirname, '..', 'app', 'js', 'app.js'), 'utf8');
  const match = appJs.match(/var PRERELEASE = '([^']*)'/);
  if (!match) return "couldn't find PRERELEASE in app/js/app.js";
  if (match[1]) return `PRERELEASE in app/js/app.js is '${match[1]}'. Set it to '' for a release`;
  return null;
}

if (require.main === module) {
  const error = prereleaseError();
  if (error) {
    console.error(`release: ${error}`);
    process.exit(1);
  }
}

module.exports = { prereleaseError };
