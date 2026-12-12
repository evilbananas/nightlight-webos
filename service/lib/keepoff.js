'use strict';
var fs = require('fs');
var path = require('path');

var FILE_NAME = 'keep-off.json';
var TEMPLATE = { apps: [] };

/**
 * Reads the list of foreground app IDs during which Eye Comfort Mode is kept off.
 * TV inputs are apps too (com.webos.app.hdmi1 and so on). The file is edited by hand:
 *
 *   { "apps": ["com.webos.app.hdmi1"] }
 *
 * It's read again whenever it changes, so edits take effect without restarting the service.
 * Without a `dir` (no root yet), the list is always empty.
 */
function KeepOffList(dir, log) {
  this.file = dir ? path.join(dir, FILE_NAME) : null;
  this.log = log || function () {};
  this.mtime = null;
  this.apps = [];
}

KeepOffList.FILE_NAME = FILE_NAME;

/** Writes an empty list if there's no file yet, so there's one to find and edit. */
KeepOffList.prototype.ensureFile = function () {
  if (!this.file || fs.existsSync(this.file)) return;
  try {
    fs.writeFileSync(this.file, JSON.stringify(TEMPLATE, null, 2) + '\n');
  } catch (e) {
    this.log('Could not create ' + this.file + ': ' + e.message);
  }
};

/** The kept-off app IDs, re-read from the file when its modification time changes. */
KeepOffList.prototype.list = function () {
  if (!this.file) return [];
  var mtime;
  try {
    mtime = fs.statSync(this.file).mtimeMs;
  } catch (e) {
    this.mtime = null;
    this.apps = [];
    return this.apps;
  }
  if (mtime === this.mtime) return this.apps;
  this.mtime = mtime;
  try {
    this.apps = parse(fs.readFileSync(this.file, 'utf8'));
    this.log('Keep-off list: ' + (this.apps.length ? this.apps.join(', ') : 'empty'));
  } catch (e) {
    // Keep the last good list, so a typo while editing doesn't turn the filter back on.
    this.log('Skipping unreadable ' + this.file + ': ' + e.message);
  }
  return this.apps;
};

KeepOffList.prototype.has = function (appId) {
  return !!appId && this.list().indexOf(appId) >= 0;
};

function parse(text) {
  var data = JSON.parse(text);
  var apps = data && data.apps;
  if (!Array.isArray(apps)) throw new Error('expected { "apps": [ ... ] }');
  return apps
    .filter(function (a) { return typeof a === 'string'; })
    .map(function (a) { return a.trim(); })
    .filter(function (a) { return a; });
}

KeepOffList.parse = parse;

module.exports = KeepOffList;
