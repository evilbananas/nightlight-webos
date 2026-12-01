'use strict';
var fs = require('fs');
var path = require('path');
var zlib = require('zlib');

var PLACES_FILE = path.join(__dirname, '..', 'data', 'places.tsv.gz');
// Beyond this there's no town to name the spot after, e.g. at sea.
var MAX_KM = 100;
var KM_PER_DEG = 111.2;
// A place counts as this many km closer per square root of its population, so a city's name wins
// over the districts GeoNames lists inside it (~7 km for Paris, ~0.25 km for a village of 2,500).
var KM_PER_SQRT_POP = 0.005;

/** `text` has lines of "name\tCC\tlat\tlon\tpopulation". */
function nearestIn(text, latitude, longitude) {
  var cosLat = Math.cos(latitude * Math.PI / 180);
  var maxDLat = MAX_KM / KM_PER_DEG;
  var best = null;
  var bestScore = Infinity;
  // Walks the text instead of splitting it into an array of ~230k lines.
  for (var start = 0, end; start < text.length; start = end + 1) {
    end = text.indexOf('\n', start);
    if (end === -1) end = text.length;
    // Most lines are too far north or south. Reading the latitude before splitting the line
    // makes a lookup about 3.5x faster on the TV.
    var t2 = text.indexOf('\t', text.indexOf('\t', start) + 1);
    if (t2 === -1 || t2 > end) continue;
    var lat = parseFloat(text.substring(t2 + 1, end));
    if (!(Math.abs(lat - latitude) <= maxDLat)) continue;
    var c = text.substring(start, end).split('\t');
    if (c.length < 4) continue;
    var dLat = lat - latitude;
    var dLon = Math.abs(+c[3] - longitude);
    if (dLon > 180) dLon = 360 - dLon;
    dLon *= cosLat;
    var km = Math.sqrt(dLat * dLat + dLon * dLon) * KM_PER_DEG;
    if (km > MAX_KM) continue;
    var score = km - KM_PER_SQRT_POP * Math.sqrt(+c[4] || 0);
    if (score < bestScore) {
      bestScore = score;
      best = c;
    }
  }
  return best ? best[0] + ', ' + best[1] : null;
}

/**
 * Calls `cb(err, label|null)`. Reading and unzipping the file happen off the main thread, so only
 * the scan blocks the service.
 */
function nearest(latitude, longitude, cb, file) {
  readText(file, function (err, text) {
    if (err) return cb(err);
    cb(null, nearestIn(text, latitude, longitude));
  });
}

function readText(file, cb) {
  fs.readFile(file || PLACES_FILE, function (err, gz) {
    if (err) return cb(err);
    zlib.gunzip(gz, function (err, buf) {
      if (err) return cb(err);
      cb(null, buf.toString('utf8'));
    });
  });
}

/** Lower case without accents, so "zurich" finds "Zürich". */
function fold(s) {
  return String(s).normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase();
}

/** Splits places text into rows plus a folded name per row for matching. */
function buildIndex(text) {
  var rows = [];
  var keys = [];
  for (var start = 0, end; start < text.length; start = end + 1) {
    end = text.indexOf('\n', start);
    if (end === -1) end = text.length;
    var line = text.substring(start, end);
    var tab = line.indexOf('\t');
    if (tab <= 0) continue;
    rows.push(line);
    keys.push(fold(line.substring(0, tab)));
  }
  return { rows: rows, keys: keys };
}

/** True when `q` starts a word inside `key` other than the first, as "jean" does in "saint-jean-sur-richelieu". */
function startsLaterWord(key, q) {
  for (var i = key.indexOf(q, 1); i !== -1; i = key.indexOf(q, i + 1)) {
    if (!/[a-z0-9]/.test(key.charAt(i - 1))) return true;
  }
  return false;
}

/**
 * Finds places whose name starts with the query, then places with a later word that does,
 * biggest first within each group. "Name, CC" also filters by country code.
 * Returns up to `limit` of { name, country, latitude, longitude, population, label }.
 */
function searchIn(index, query, limit) {
  var parts = String(query || '').split(',');
  var q = fold(parts[0]).trim();
  var cc = parts.length > 1 ? parts.slice(1).join(',').trim().toUpperCase() : '';
  if (!q) return [];
  var hits = [];
  for (var i = 0; i < index.keys.length; i++) {
    var key = index.keys[i];
    var rank = key.lastIndexOf(q, 0) === 0 ? 0 : startsLaterWord(key, q) ? 1 : -1;
    if (rank < 0) continue;
    var c = index.rows[i].split('\t');
    if (cc && c[1].lastIndexOf(cc, 0) !== 0) continue;
    hits.push({ rank: rank, pop: +c[4] || 0, c: c });
  }
  hits.sort(function (a, b) { return a.rank - b.rank || b.pop - a.pop; });
  return hits.slice(0, limit || 8).map(function (h) {
    return {
      name: h.c[0],
      country: h.c[1],
      latitude: +h.c[2],
      longitude: +h.c[3],
      population: h.pop,
      label: h.c[0] + ', ' + h.c[1]
    };
  });
}

// Searches come one per keystroke, so the index stays in memory between them and is dropped
// once searching stops, since it takes tens of MB.
var KEEP_INDEX_MS = 5 * 60000;
var cached = null;
var loading = null;
var dropTimer = null;

/** Calls `cb(err, results)`. The first search after a pause reads and indexes the file. */
function search(query, limit, cb, file) {
  clearTimeout(dropTimer);
  dropTimer = setTimeout(function () { cached = null; }, KEEP_INDEX_MS);
  if (dropTimer.unref) dropTimer.unref();
  if (cached) return cb(null, searchIn(cached, query, limit));
  if (loading) return loading.push(function (err) { cb(err, err ? null : searchIn(cached, query, limit)); });
  loading = [function (err) { cb(err, err ? null : searchIn(cached, query, limit)); }];
  readText(file, function (err, text) {
    if (!err) cached = buildIndex(text);
    var waiting = loading;
    loading = null;
    waiting.forEach(function (fn) { fn(err); });
  });
}

module.exports = { nearest: nearest, nearestIn: nearestIn, search: search, searchIn: searchIn, buildIndex: buildIndex };
