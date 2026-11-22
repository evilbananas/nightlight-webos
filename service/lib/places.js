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
  fs.readFile(file || PLACES_FILE, function (err, gz) {
    if (err) return cb(err);
    zlib.gunzip(gz, function (err, buf) {
      if (err) return cb(err);
      cb(null, nearestIn(buf.toString('utf8'), latitude, longitude));
    });
  });
}

module.exports = { nearest: nearest, nearestIn: nearestIn };
