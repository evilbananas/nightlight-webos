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

/**
 * The columns of the nearest town to the coordinates, or null. `text` has lines of
 * "name\tCC\tlat\tlon\tpopulation\tregion" (region may be empty or missing).
 */
function nearestRow(text, latitude, longitude) {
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
  return best;
}

/** "Name, CC" of the nearest town, or null. */
function nearestIn(text, latitude, longitude) {
  var c = nearestRow(text, latitude, longitude);
  return c ? c[0] + ', ' + c[1] : null;
}

// A place with the same name further away than this is another place.
var SAME_PLACE_DEG = 0.5;

/** Degrees of longitude between two places, the short way round, so 179.9 and -179.9 are 0.2 apart. */
function lonDistance(a, b) {
  var d = Math.abs(a - b);
  return d > 180 ? 360 - d : d;
}

/**
 * Region of the place called `name` closest to the coordinates ('' if it has none). Names are
 * compared without accents, and the list's name may have more words, so the timezone city
 * "Sao Paulo" finds "São Paulo" and "Ho Chi Minh" finds "Ho Chi Minh City". Without a match, it's
 * the nearest place's region; null when there's no place nearby at all.
 */
function regionIn(text, latitude, longitude, name) {
  var q = fold(name);
  var named = null;
  var namedDist = SAME_PLACE_DEG;
  var any = null;
  var anyDist = SAME_PLACE_DEG;
  for (var start = 0, end; start < text.length; start = end + 1) {
    end = text.indexOf('\n', start);
    if (end === -1) end = text.length;
    // Reading the latitude first skips most lines without splitting them, as in nearestRow.
    var t2 = text.indexOf('\t', text.indexOf('\t', start) + 1);
    if (t2 === -1 || t2 > end) continue;
    if (!(Math.abs(parseFloat(text.substring(t2 + 1, end)) - latitude) < SAME_PLACE_DEG)) continue;
    var c = text.substring(start, end).split('\t');
    var d = Math.abs(+c[2] - latitude) + lonDistance(+c[3], longitude);
    if (d >= SAME_PLACE_DEG) continue;
    if (d < anyDist) {
      anyDist = d;
      any = c;
    }
    var key = fold(c[0]);
    if (d < namedDist && (key === q || key.lastIndexOf(q + ' ', 0) === 0)) {
      namedDist = d;
      named = c;
    }
  }
  var best = named || any;
  return best ? best[5] || '' : null;
}

/**
 * Names coordinates for display. With `name` (a place already named, e.g. picked before regions
 * were stored), finds only its region. Calls `cb(err, { label, region })`: label is "Name, CC" of
 * the nearest town ('' if none, null when `name` was given), region is '' when unknown. Reading
 * and unzipping the file happen off the main thread, so only the scan blocks the service.
 */
function describe(latitude, longitude, name, cb, file) {
  readText(file, function (err, text) {
    if (err) return cb(err);
    if (name) {
      cb(null, { label: null, region: regionIn(text, latitude, longitude, name) || '' });
      return;
    }
    var c = nearestRow(text, latitude, longitude);
    cb(null, { label: c ? c[0] + ', ' + c[1] : '', region: c ? c[5] || '' : '' });
  });
}

// Callers waiting for a read of each file that's in progress. At startup the saved place and the
// timezone city can both need a region; they share one read instead of holding two copies.
var reading = {};

function readText(file, cb) {
  file = file || PLACES_FILE;
  if (reading[file]) return reading[file].push(cb);
  reading[file] = [cb];
  function done(err, text) {
    var waiting = reading[file];
    delete reading[file];
    waiting.forEach(function (fn) { fn(err, text); });
  }
  fs.readFile(file, function (err, gz) {
    if (err) return done(err);
    zlib.gunzip(gz, function (err, buf) {
      if (err) return done(err);
      done(null, buf.toString('utf8'));
    });
  });
}

// Letters that aren't a base letter plus an accent, so NFD leaves them alone.
var EXTRA_FOLDS = { 'ł': 'l', 'ø': 'o', 'æ': 'ae', 'ß': 'ss', 'đ': 'd', 'œ': 'oe', 'þ': 'th', 'ı': 'i' };

/** Lower case without accents, so "zurich" finds "Zürich" and "lodz" finds "Łódź". Same as fold() in app/js/app.js. */
function fold(s) {
  return String(s).normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase()
    .replace(/[łøæßđœþı]/g, function (c) { return EXTRA_FOLDS[c]; });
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

// Characters that separate words in place names. Letters the accent folding leaves alone, such as
// "ø" or "ł", are not separators, so "sterbro" doesn't match "Østerbro".
var WORD_SEPARATOR = /[\s\-'’.,()\/]/;

/** True when `q` starts a word inside `key` other than the first, as "jean" does in "saint-jean-sur-richelieu". */
function startsLaterWord(key, q) {
  for (var i = key.indexOf(q, 1); i !== -1; i = key.indexOf(q, i + 1)) {
    if (WORD_SEPARATOR.test(key.charAt(i - 1))) return true;
  }
  return false;
}

/** 0 when `key` starts with `q`, 1 when a later word does, -1 when neither. */
function matchRank(key, q) {
  if (!q) return -1;
  return key.lastIndexOf(q, 0) === 0 ? 0 : startsLaterWord(key, q) ? 1 : -1;
}

/**
 * The ways to read a query as a name followed by where the place is. "rochester, in" is
 * "rochester" in "in". Without a comma, "rochester new york" is tried as "rochester" in
 * "new york" and "rochester new" in "york". The whole query is also always tried as a name,
 * so names with commas or several words, such as "Misato, Saitama" or "New York City", still work.
 */
function parseQuery(query) {
  var text = fold(query).trim();
  var splits = [];
  var comma = text.lastIndexOf(',');
  if (comma >= 0) {
    splits.push({ name: text.slice(0, comma).trim(), area: text.slice(comma + 1).trim() });
  } else {
    var words = text.split(/\s+/);
    for (var i = words.length - 1; i >= 1; i--) {
      splits.push({ name: words.slice(0, i).join(' '), area: words.slice(i).join(' ') });
    }
  }
  return { full: text, splits: splits.filter(function (s) { return s.name; }) };
}

var countryNames = {};
var regionNames = null;
try {
  regionNames = new Intl.DisplayNames(['en'], { type: 'region' });
} catch (e) { /* country names can't be matched, codes still can */ }

/** Folded English name of a country code, e.g. "us" -> "united states". */
function countryName(cc) {
  if (!(cc in countryNames)) {
    var name = '';
    try {
      name = regionNames ? fold(regionNames.of(cc) || '') : '';
    } catch (e) { /* unknown code */ }
    countryNames[cc] = name;
  }
  return countryNames[cc];
}

/**
 * True when `area` (folded) starts the place's region or region code ("mn" for Minnesota), a
 * word of its region, its country code, or its country's name. An empty area matches any place.
 */
function areaMatches(c, area) {
  if (!area) return true;
  if (area.length <= 2 && c[1].toLowerCase().lastIndexOf(area, 0) === 0) return true;
  if (c[6] && c[6].toLowerCase().lastIndexOf(area, 0) === 0) return true;
  if (c[5] && matchRank(fold(c[5]), area) >= 0) return true;
  return matchRank(countryName(c[1]), area) >= 0;
}

/**
 * Finds places whose name starts with the query, then places with a later word that does,
 * then places whose name starts the query and whose region or country is the rest of it
 * ("rochester in", "portland, oregon", "paris texas"), biggest first within each group.
 * Returns up to `limit` of { name, region, country, latitude, longitude, population, label }.
 */
/** True when search hit `a` ranks above `b`: a better kind of match, or the same kind and more people. */
function better(a, b) {
  return a.rank < b.rank || (a.rank === b.rank && a.pop > b.pop);
}

/** The population column of a row, read without splitting the whole row. */
function population(row) {
  var t = -1;
  for (var k = 0; k < 4; k++) t = row.indexOf('\t', t + 1);
  var end = row.indexOf('\t', t + 1);
  return +row.substring(t + 1, end === -1 ? row.length : end) || 0;
}

function searchIn(index, query, limit) {
  var p = parseQuery(query);
  if (!p.full) return [];
  limit = limit || 8;
  // The best `limit` hits so far, best first. A short query like "s" matches tens of thousands
  // of places, so keeping only these is much faster than collecting and sorting them all.
  var hits = [];
  for (var i = 0; i < index.keys.length; i++) {
    var key = index.keys[i];
    var rank = matchRank(key, p.full);
    var c = null;
    for (var s = 0; rank < 0 && s < p.splits.length; s++) {
      var r = matchRank(key, p.splits[s].name);
      if (r < 0) continue;
      c = c || index.rows[i].split('\t');
      if (areaMatches(c, p.splits[s].area)) rank = 2 + r;
    }
    if (rank < 0) continue;
    var hit = { rank: rank, pop: c ? +c[4] || 0 : population(index.rows[i]), i: i };
    if (hits.length === limit && !better(hit, hits[limit - 1])) continue;
    // Insert after equal hits, so ties stay in list order.
    var pos = hits.length;
    while (pos > 0 && better(hit, hits[pos - 1])) pos--;
    hits.splice(pos, 0, hit);
    if (hits.length > limit) hits.pop();
  }
  return hits.map(function (h) {
    h.c = index.rows[h.i].split('\t');
    return {
      name: h.c[0],
      region: h.c[5] || '',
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

module.exports = { describe: describe, nearestIn: nearestIn, regionIn: regionIn, search: search, searchIn: searchIn, buildIndex: buildIndex };
