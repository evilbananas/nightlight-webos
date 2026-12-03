'use strict';
// Tags the version already set in package.json and pushes the tag, which starts the release workflow.
// For when the version was set ahead of time (for example on a release branch) and `npm version` would
// fail with "Version not changed".
// Usage: npm run release [-- --dry-run]
// --dry-run runs the checks and the tests but doesn't create or push the tag.
const { execFileSync, execSync } = require('child_process');
const fs = require('fs');
const path = require('path');

const root = path.join(__dirname, '..');
const dryRun = process.argv.includes('--dry-run');

function git(...args) {
  return execFileSync('git', args, { cwd: root, encoding: 'utf8' }).trim();
}

function fail(message) {
  console.error(`release: ${message}`);
  process.exit(1);
}

function readJson(file) {
  return JSON.parse(fs.readFileSync(path.join(root, file), 'utf8'));
}

const version = readJson('package.json').version;
const tag = `v${version}`;
if (!/^\d+\.\d+\.\d+$/.test(version || '')) fail(`package.json has version "${version}", expected x.y.z`);

const lock = readJson('package-lock.json');
const versions = {
  'package-lock.json': lock.version,
  'package-lock.json (packages[""])': lock.packages && lock.packages[''] && lock.packages[''].version,
  'app/appinfo.json': readJson('app/appinfo.json').version,
  'service/package.json': readJson('service/package.json').version,
};
for (const [file, v] of Object.entries(versions)) {
  if (v !== version) fail(`${file} has version ${v}, but package.json has ${version}. Run node tools/set-version.js ${version}`);
}

// The app shows this after the version, so a release with it set would show e.g. "v0.3.0-beta".
const appJs = fs.readFileSync(path.join(root, 'app/js/app.js'), 'utf8');
const prerelease = appJs.match(/var PRERELEASE = '([^']*)'/);
if (!prerelease) fail("couldn't find PRERELEASE in app/js/app.js");
if (prerelease[1]) fail(`PRERELEASE in app/js/app.js is '${prerelease[1]}'. Set it to '' for a release`);

const branch = git('rev-parse', '--abbrev-ref', 'HEAD');
if (branch !== 'main') fail(`on branch ${branch}. Releases are tagged on main`);
if (git('status', '--porcelain')) fail('there are uncommitted changes');

git('fetch', '--quiet', '--tags', 'origin', 'main');
if (git('rev-parse', 'HEAD') !== git('rev-parse', 'origin/main')) {
  fail('main is not the same as origin/main. Pull or push first');
}
if (git('tag', '--list', tag)) fail(`tag ${tag} already exists`);
if (git('ls-remote', '--tags', 'origin', `refs/tags/${tag}`)) fail(`tag ${tag} already exists on origin`);

try {
  execSync('npm test', { cwd: root, stdio: 'inherit' });
} catch {
  fail('tests failed');
}

if (dryRun) {
  console.log(`release: checks passed. Without --dry-run this would tag ${tag} and push it.`);
  process.exit(0);
}

git('tag', '--annotate', tag, '--message', `Release ${tag}`);
git('push', 'origin', tag);
console.log(`release: pushed ${tag}. The release workflow builds and publishes it.`);
