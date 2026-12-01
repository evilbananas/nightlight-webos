'use strict';
// Builds service/data/places.tsv.gz from GeoNames' cities500.txt (every place with 500+ people) and
// admin1CodesASCII.txt (names of states and regions).
// Usage: node tools/make-places.js <cities500.txt> <admin1CodesASCII.txt>
// Get the inputs from https://download.geonames.org/export/dump/ (cities500.zip and admin1CodesASCII.txt, CC BY 4.0).
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');

const [input, admin1File] = process.argv.slice(2);
if (!input || !admin1File) {
  console.error('Usage: node tools/make-places.js <cities500.txt> <admin1CodesASCII.txt>');
  process.exit(1);
}

// "US.OR\tOregon\tOregon\t5744337" -> { 'US.OR': 'Oregon' }
const regions = {};
for (const line of fs.readFileSync(admin1File, 'utf8').split('\n')) {
  const c = line.split('\t');
  if (c.length >= 2) regions[c[0]] = c[1];
}

// Columns: name, country code, latitude, longitude, population, region, region code. Region and
// region code may be empty. Only letter codes are kept (US states such as "MN", "ENG" for England),
// since people type those; many countries use numbers, which nobody would search by.
// PPLX rows are districts of a bigger place (e.g. "Paris 01 Louvre"), so they're left out.
// 3 decimals is ~100 m, plenty for picking the nearest town.
const lines = fs.readFileSync(input, 'utf8').split('\n').filter(Boolean)
  .map((line) => line.split('\t'))
  .filter((c) => c[7] !== 'PPLX')
  .map((c) => [
    c[1], c[8], (+c[4]).toFixed(3), (+c[5]).toFixed(3), +c[14] || 0,
    regions[c[8] + '.' + c[10]] || '',
    /^[A-Z]+$/.test(c[10]) ? c[10] : ''
  ].join('\t'));

const out = path.join(__dirname, '..', 'service', 'data', 'places.tsv.gz');
fs.mkdirSync(path.dirname(out), { recursive: true });
fs.writeFileSync(out, zlib.gzipSync(lines.join('\n') + '\n', { level: 9 }));
console.log(`${out}: ${lines.length} places, ${lines.filter((l) => !l.split('\t')[5]).length} without a region`);
