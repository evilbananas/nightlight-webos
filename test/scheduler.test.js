'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');
const test = require('node:test');
const assert = require('node:assert');
const { getSunTimes } = require('../service/lib/sun');
const schedule = require('../service/lib/schedule');
const Controller = require('../service/lib/controller');
const tzlocation = require('../service/lib/tzlocation');
const places = require('../service/lib/places');

const MIN = 60000;
const near = (actual, expectedIso, toleranceMin = 3) => {
  const diff = Math.abs(actual - Date.parse(expectedIso)) / MIN;
  assert.ok(diff <= toleranceMin, `${new Date(actual).toISOString()} not within ${toleranceMin} min of ${expectedIso}`);
};

const LONDON = { latitude: 51.5074, longitude: -0.1278 };
const TROMSO = { latitude: 69.6492, longitude: 18.9553 };

test('sun times: London summer solstice', () => {
  const t = getSunTimes(Date.parse('2024-06-21T12:00:00Z'), LONDON.latitude, LONDON.longitude);
  near(t.sunrise, '2024-06-21T03:43:00Z');
  near(t.sunset, '2024-06-21T20:21:00Z');
});

test('sun times: Sydney (southern hemisphere, east of UTC)', () => {
  // Local noon AEDT (UTC+11) on 2024-12-21.
  const t = getSunTimes(Date.parse('2024-12-21T01:00:00Z'), -33.8688, 151.2093);
  near(t.sunrise, '2024-12-20T18:41:00Z');
  near(t.sunset, '2024-12-21T09:05:00Z');
});

test('sun times: polar night and midnight sun', () => {
  assert.strictEqual(getSunTimes(Date.parse('2024-12-21T11:00:00Z'), TROMSO.latitude, TROMSO.longitude).polar, 'night');
  assert.strictEqual(getSunTimes(Date.parse('2024-06-21T11:00:00Z'), TROMSO.latitude, TROMSO.longitude).polar, 'day');
});

const cfg = (over) => Object.assign({}, schedule.DEFAULT_CONFIG, over);

test('manual window wrapping midnight', () => {
  const c = cfg({ mode: 'manual', manualStart: '21:00', manualEnd: '07:00' });
  // UTC+1: 22:00 local = 21:00 UTC
  let r = schedule.evaluate(c, null, Date.parse('2024-01-10T21:00:00Z'), 60);
  assert.strictEqual(r.desired, true);
  assert.strictEqual(r.next.on, false);
  assert.strictEqual(r.next.local, '07:00');
  assert.strictEqual(r.next.inMinutes, 9 * 60);

  // 06:59 local is still on, 07:00 local is off.
  assert.strictEqual(schedule.evaluate(c, null, Date.parse('2024-01-11T05:59:00Z'), 60).desired, true);
  r = schedule.evaluate(c, null, Date.parse('2024-01-11T06:00:00Z'), 60);
  assert.strictEqual(r.desired, false);
  assert.strictEqual(r.next.local, '21:00');
});

test('manual window within a single day', () => {
  const c = cfg({ mode: 'manual', manualStart: '01:30', manualEnd: '05:00' });
  assert.strictEqual(schedule.evaluate(c, null, Date.parse('2024-01-10T02:00:00Z'), 0).desired, true);
  assert.strictEqual(schedule.evaluate(c, null, Date.parse('2024-01-10T23:00:00Z'), 0).desired, false);
});

test('sun mode with offsets', () => {
  const c = cfg({ mode: 'sun', sunsetOffset: 30, sunriseOffset: -15 });
  // Sunset 20:21 UTC (+30 -> 20:51), BST = UTC+60
  assert.strictEqual(schedule.evaluate(c, LONDON, Date.parse('2024-06-21T20:40:00Z'), 60).desired, false);
  const r = schedule.evaluate(c, LONDON, Date.parse('2024-06-21T21:00:00Z'), 60);
  assert.strictEqual(r.desired, true);
  assert.strictEqual(r.next.on, false);
  near(r.next.at, '2024-06-22T03:28:00Z');
  assert.match(r.today.sunset, /^21:2[0-3]$/);
});

test('sun mode during polar night stays on with no next transition', () => {
  const r = schedule.evaluate(cfg(), TROMSO, Date.parse('2024-12-21T11:00:00Z'), 60);
  assert.strictEqual(r.desired, true);
  assert.strictEqual(r.next, undefined);
  assert.strictEqual(r.today.polar, 'night');
});

const OSLO = { latitude: 59.9139, longitude: 10.7522 };

test('sun mode stays off when offsets close a short summer night', () => {
  // Night is ~5 h: sunset +180 turns on at ~01:44, after sunrise -180 turns off at ~00:53 (UTC+2).
  const c = cfg({ sunsetOffset: 180, sunriseOffset: -180 });
  for (const iso of ['2024-06-21T00:00:00Z', '2024-06-21T10:00:00Z']) {
    const r = schedule.evaluate(c, OSLO, Date.parse(iso), 120);
    assert.strictEqual(r.desired, false, iso);
    assert.strictEqual(r.next, undefined, iso);
  }
});

test('sun mode stays on when offsets close a short winter day', () => {
  // Day is ~6 h: sunrise +180 turns off at ~12:18, after sunset -180 turns on at ~12:12 (UTC+1).
  const c = cfg({ sunsetOffset: -180, sunriseOffset: 180 });
  for (const iso of ['2024-12-21T11:30:00Z', '2024-12-21T20:00:00Z']) {
    const r = schedule.evaluate(c, OSLO, Date.parse(iso), 60);
    assert.strictEqual(r.desired, true, iso);
    assert.strictEqual(r.next, undefined, iso);
  }
});

test('sun mode without location reports an error', () => {
  const r = schedule.evaluate(cfg(), null, Date.now(), 0);
  assert.strictEqual(r.ok, false);
});

function makeController(startIso, config, failFirst = false, resolveTimezone) {
  const calls = [];
  let now = Date.parse(startIso);
  let saved = config;
  const c = new Controller({
    now: () => now,
    resolveTimezone,
    store: { load: () => saved, save: (d) => { saved = d; } },
    luna: {
      call: (uri, params, cb) => {
        calls.push({ uri, params });
        cb(c.failNext ? new Error('denied') : null, {});
      }
    }
  });
  c.failNext = failFirst;
  c.setClock(0);
  return { c, calls, advance: (iso) => { now = Date.parse(iso); c.tick(); } };
}

const setCalls = (calls) => calls.filter((x) => x.uri.endsWith('/setSystemSettings')).map((x) => x.params.settings.eyeComfortMode);

test('controller applies on start, then only on transitions', () => {
  const { c, calls, advance } = makeController('2024-01-10T20:00:00Z', { mode: 'manual', manualStart: '21:00', manualEnd: '07:00' });
  c.start();
  advance('2024-01-10T20:30:00Z');
  advance('2024-01-10T21:00:00Z');
  advance('2024-01-10T23:00:00Z');
  advance('2024-01-11T07:00:00Z');
  assert.deepStrictEqual(setCalls(calls), ['off', 'on', 'off']);
});

test('controller does not undo a manual override until the next transition', () => {
  const { c, calls, advance } = makeController('2024-01-10T22:00:00Z', { mode: 'manual', manualStart: '21:00', manualEnd: '07:00' });
  c.start();
  c.apply(false, 'manual');
  advance('2024-01-10T23:00:00Z');
  advance('2024-01-11T07:00:00Z');
  assert.deepStrictEqual(setCalls(calls), ['on', 'off', 'off']);
});

test('controller retries after a failed write and re-applies on config change', () => {
  const { c, calls, advance } = makeController('2024-01-10T22:00:00Z', { mode: 'manual', manualStart: '21:00', manualEnd: '07:00' }, true);
  c.start();
  assert.strictEqual(c.lastApply.ok, false);
  c.failNext = false;
  advance('2024-01-10T22:00:30Z');
  assert.strictEqual(c.lastApply.ok, true);

  assert.match(c.updateConfig({ manualStart: 'nope' }), /manualStart/);
  assert.strictEqual(c.updateConfig({ manualStart: '23:00' }), null);
  // Two failed attempts (clock sync + start), one successful retry, then the config change.
  assert.deepStrictEqual(setCalls(calls), ['on', 'on', 'on', 'off']);
});

test('controller turns the setting off while a kept-off app is in front', () => {
  const { c, calls, advance } = makeController('2024-01-10T22:00:00Z', { mode: 'manual', manualStart: '21:00', manualEnd: '07:00', keepOffApps: ['com.webos.app.hdmi1'] });
  c.start();
  c.setForegroundApp('com.webos.app.hdmi1');
  assert.deepStrictEqual(setCalls(calls), ['on', 'off']);
  assert.deepStrictEqual(c.status().foreground, { appId: 'com.webos.app.hdmi1', keptOff: true });
  advance('2024-01-10T23:00:00Z');
  assert.deepStrictEqual(setCalls(calls), ['on', 'off']);

  // The empty ID sent between apps changes nothing; switching away applies the schedule again.
  c.setForegroundApp('');
  c.setForegroundApp('com.webos.app.hdmi2');
  assert.deepStrictEqual(setCalls(calls), ['on', 'off', 'on']);

  // Taking an input off the list applies the schedule right away.
  c.setForegroundApp('com.webos.app.hdmi1');
  assert.strictEqual(c.updateConfig({ keepOffApps: [] }), null);
  assert.deepStrictEqual(setCalls(calls), ['on', 'off', 'on', 'off', 'on']);
});

test('controller puts a manual change back after a kept-off app', () => {
  const { c, calls } = makeController('2024-01-10T12:00:00Z', { mode: 'manual', manualStart: '21:00', manualEnd: '07:00', keepOffApps: ['com.webos.app.hdmi1'] });
  c.start();
  c.apply(true, 'manual');
  c.setForegroundApp('com.webos.app.hdmi1');
  c.setForegroundApp('com.webos.app.hdmi2');
  assert.deepStrictEqual(setCalls(calls), ['off', 'on', 'off', 'on']);
  assert.strictEqual(c.lastApply.reason, 'restore');
  assert.strictEqual(c.status().eyeComfort.desired, false);
});

test('controller retries putting a manual change back after a kept-off app', () => {
  const { c, calls, advance } = makeController('2024-01-10T12:00:00Z', { mode: 'manual', manualStart: '21:00', manualEnd: '07:00', keepOffApps: ['com.webos.app.hdmi1'] });
  c.start();
  c.apply(true, 'manual');
  c.setForegroundApp('com.webos.app.hdmi1');
  c.failNext = true;
  c.setForegroundApp('com.webos.app.hdmi2');
  c.failNext = false;
  advance('2024-01-10T12:00:30Z');
  advance('2024-01-10T12:01:00Z');
  assert.deepStrictEqual(setCalls(calls), ['off', 'on', 'off', 'on', 'on']);
  assert.strictEqual(c.lastApply.ok, true);
  // A scheduled change that comes due before the retry works wins instead.
  c.setForegroundApp('com.webos.app.hdmi1');
  c.failNext = true;
  c.setForegroundApp('com.webos.app.hdmi2');
  c.failNext = false;
  advance('2024-01-10T21:00:00Z');
  assert.deepStrictEqual(setCalls(calls).slice(5), ['off', 'on', 'on']);
  assert.strictEqual(c.lastApply.reason, 'schedule');
});

test('controller puts the setting back when disabled while a kept-off app is in front', () => {
  const { c, calls } = makeController('2024-01-10T22:00:00Z', { mode: 'manual', manualStart: '21:00', manualEnd: '07:00', keepOffApps: ['com.webos.app.hdmi1'] });
  c.start();
  c.setForegroundApp('com.webos.app.hdmi1');
  assert.strictEqual(c.updateConfig({ enabled: false }), null);
  c.setForegroundApp('com.webos.app.hdmi2');
  assert.deepStrictEqual(setCalls(calls), ['on', 'off', 'on']);
});

test('controller keeps the setting off for a kept-off app while the schedule has no location', () => {
  const { c, calls } = makeController('2024-01-10T22:00:00Z', { mode: 'sun', keepOffApps: ['com.webos.app.hdmi1'] });
  c.start();
  assert.strictEqual(c.lastEval.ok, false);
  c.apply(true, 'manual');
  c.setForegroundApp('com.webos.app.hdmi1');
  c.setForegroundApp('com.webos.app.hdmi2');
  assert.deepStrictEqual(setCalls(calls), ['on', 'off', 'on']);
});

test('controller ignores a malformed keep-off list in the saved config instead of stopping', () => {
  for (const keepOffApps of ['com.webos.app.hdmi1', null, ['com.webos.app.hdmi1 ', 3, '']]) {
    const { c, calls } = makeController('2024-01-10T22:00:00Z', { mode: 'manual', manualStart: '21:00', manualEnd: '07:00', keepOffApps });
    c.start();
    assert.ok(c.lastEval.ok, JSON.stringify(keepOffApps));
    assert.deepStrictEqual(setCalls(calls), ['on']);
    assert.strictEqual(c.updateConfig({ notify: false }), null);
  }
  const { c } = makeController('2024-01-10T22:00:00Z', { keepOffApps: ['com.webos.app.hdmi1 ', 3, ''] });
  assert.deepStrictEqual(c.config.keepOffApps, ['com.webos.app.hdmi1']);
});

test('controller reads the TV before an announced change, so a change made in its menu isn\'t announced again', () => {
  const shown = [];
  let now = Date.parse('2024-01-10T20:00:00Z');
  let tv = 'off';
  const c = new Controller({
    now: () => now,
    store: { load: () => ({ mode: 'manual', manualStart: '21:00', manualEnd: '07:00' }), save: () => {} },
    luna: {
      call: (uri, params, cb) => {
        if (uri.endsWith('/getSystemSettings')) return cb(null, { settings: { eyeComfortMode: tv } });
        tv = params.settings.eyeComfortMode;
        cb(null, {});
      }
    },
    notify: (m) => shown.push(m)
  });
  c.setClock(0);
  now = Date.parse('2024-01-10T21:00:00Z');
  c.tick();
  assert.deepStrictEqual(shown, ['Eye Comfort ON']);
  tv = 'off'; // turned off in the TV's menu
  now = Date.parse('2024-01-11T07:00:00Z');
  c.tick();
  assert.deepStrictEqual(shown, ['Eye Comfort ON']);
});

test('controller applies a scheduled change that came due during a kept-off app', () => {
  const { c, calls, advance } = makeController('2024-01-10T12:00:00Z', { mode: 'manual', manualStart: '21:00', manualEnd: '07:00', keepOffApps: ['com.webos.app.hdmi1'] });
  c.start();
  c.apply(true, 'manual');
  c.setForegroundApp('com.webos.app.hdmi1');
  advance('2024-01-10T21:00:00Z');
  assert.deepStrictEqual(setCalls(calls), ['off', 'on', 'off']);
  c.setForegroundApp('com.webos.app.hdmi2');
  assert.deepStrictEqual(setCalls(calls), ['off', 'on', 'off', 'on']);
  assert.strictEqual(c.lastApply.reason, 'schedule');
});

test('controller reads the TV before a kept-off app and gives up if another app comes first', () => {
  const sets = [];
  let answerGet;
  const c = new Controller({
    now: () => Date.parse('2024-01-10T12:00:00Z'),
    store: { load: () => ({ mode: 'manual', manualStart: '21:00', manualEnd: '07:00', keepOffApps: ['com.webos.app.hdmi1'] }), save: () => {} },
    luna: {
      call: (uri, params, cb) => {
        if (uri.endsWith('/getSystemSettings')) answerGet = () => cb(null, { settings: { eyeComfortMode: 'on' } });
        else { sets.push(params.settings.eyeComfortMode); cb(null, {}); }
      }
    }
  });
  c.setClock(0);
  c.setForegroundApp('com.webos.app.hdmi1');
  c.setForegroundApp('com.webos.app.hdmi2');
  answerGet();
  assert.deepStrictEqual(sets, ['off', 'off']);

  // The TV's own state is put back, even one the service never wrote.
  c.setForegroundApp('com.webos.app.hdmi1');
  answerGet();
  c.setForegroundApp('com.webos.app.hdmi2');
  assert.deepStrictEqual(sets, ['off', 'off', 'off', 'on']);
});

test('controller retries turning the setting off for a kept-off app', () => {
  const { c, calls, advance } = makeController('2024-01-10T22:00:00Z', { mode: 'manual', manualStart: '21:00', manualEnd: '07:00', keepOffApps: ['com.webos.app.hdmi1'] });
  c.start();
  c.failNext = true;
  c.setForegroundApp('com.webos.app.hdmi1');
  c.failNext = false;
  advance('2024-01-10T22:00:30Z');
  assert.deepStrictEqual(setCalls(calls), ['on', 'off', 'off']);
  assert.strictEqual(c.lastApply.ok, true);
});

test('controller shows a notification when the schedule changes the setting', () => {
  const shown = [];
  let now = Date.parse('2024-01-10T20:00:00Z');
  let saved = { mode: 'manual', manualStart: '21:00', manualEnd: '07:00', keepOffApps: ['com.webos.app.hdmi1'] };
  const c = new Controller({
    now: () => now,
    store: { load: () => saved, save: (d) => { saved = d; } },
    luna: { call: (uri, params, cb) => cb(null, {}) },
    notify: (m) => shown.push(m)
  });
  const advance = (iso) => { now = Date.parse(iso); c.tick(); };
  // The TV's state isn't known at start, so the first write isn't announced.
  c.setClock(0);
  assert.deepStrictEqual(shown, []);
  advance('2024-01-10T21:00:00Z');
  assert.deepStrictEqual(shown, ['Eye Comfort ON']);

  // Kept-off apps are announced; changes made from the app aren't.
  c.setForegroundApp('com.webos.app.hdmi1');
  c.setForegroundApp('com.webos.app.hdmi2');
  c.apply(false, 'manual');
  // Re-applies the schedule, turning the setting back on.
  assert.strictEqual(c.updateConfig({ manualStart: '20:30' }), null);
  assert.strictEqual(c.tvState, true);
  assert.deepStrictEqual(shown, [
    'Eye Comfort ON',
    'Eye Comfort OFF',
    'Eye Comfort ON'
  ]);

  // Turned off in the config.
  assert.strictEqual(c.updateConfig({ notify: false }), null);
  advance('2024-01-11T07:00:00Z');
  assert.strictEqual(c.tvState, false);
  assert.strictEqual(shown.length, 3);
});

test('controller tidies and checks the keep-off list in the config', () => {
  let saved = null;
  const c = new Controller({
    store: { load: () => null, save: (d) => { saved = d; } },
    luna: { call: (uri, params, cb) => cb(null, {}) }
  });
  assert.deepStrictEqual(c.config.keepOffApps, []);
  assert.ok(!c.isKeptOff('com.webos.app.hdmi1'));
  assert.strictEqual(c.updateConfig({ keepOffApps: [' com.webos.app.hdmi1 ', '', 'com.webos.app.hdmi1', '  '] }), null);
  assert.deepStrictEqual(saved.keepOffApps, ['com.webos.app.hdmi1']);
  assert.ok(c.isKeptOff('com.webos.app.hdmi1'));
  assert.ok(!c.isKeptOff(null));
  assert.match(c.updateConfig({ keepOffApps: 'com.webos.app.hdmi2' }), /keepOffApps/);
  assert.match(c.updateConfig({ keepOffApps: [3] }), /keepOffApps/);
  assert.deepStrictEqual(c.config.keepOffApps, ['com.webos.app.hdmi1']);
});

test('controller drops unknown config keys when loading and saving', () => {
  let saved = { mode: 'manual', timeFormat: '12h' };
  const c = new Controller({
    store: { load: () => saved, save: (d) => { saved = d; } },
    luna: { call: (uri, params, cb) => cb(null, {}) }
  });
  assert.strictEqual(c.config.mode, 'manual');
  assert.strictEqual(c.updateConfig({ enabled: false, bogus: 1 }), null);
  assert.ok(!('timeFormat' in saved) && !('bogus' in saved));
});

test('controller reports a failed save and keeps the previous config', () => {
  const c = new Controller({
    store: { load: () => null, save: () => { throw new Error('ENOSPC'); } },
    luna: { call: (uri, params, cb) => cb(null, {}) }
  });
  assert.match(c.updateConfig({ mode: 'manual' }), /ENOSPC/);
  assert.strictEqual(c.config.mode, 'sun');
});

test('controller stays idle and rejects changes when the config store is unavailable', () => {
  const calls = [];
  const c = new Controller({
    now: () => Date.parse('2024-01-10T22:00:00Z'),
    store: { available: () => false, load: () => null, save: () => assert.fail('should not save') },
    luna: { call: (uri, params, cb) => { calls.push(uri); cb(null, {}); } }
  });
  c.setClock(0);
  c.start();
  c.tick();
  assert.ok(!calls.some((uri) => uri.endsWith('/setSystemSettings')));
  assert.match(c.updateConfig({ mode: 'manual' }), /root access/);
  assert.strictEqual(c.status().configAvailable, false);
});

const ZONE_TAB = [
  '# comment\tline',
  'DK\t+5540+01235\tEurope/Copenhagen',
  'US\t+404251-0740023\tAmerica/New_York\tEastern (most areas)',
  'DE,DK,NO,SE,SJ\t+5230+01322\tEurope/Berlin'
].join('\n');

test('timezone location: zone.tab parsing', () => {
  const cph = tzlocation.findInZoneTab(ZONE_TAB, 'Europe/Copenhagen');
  assert.strictEqual(cph.label, 'Copenhagen, DK');
  assert.ok(Math.abs(cph.latitude - 55.6667) < 1e-3 && Math.abs(cph.longitude - 12.5833) < 1e-3);
  const ny = tzlocation.findInZoneTab(ZONE_TAB, 'America/New_York');
  assert.ok(Math.abs(ny.latitude - 40.7142) < 1e-3 && Math.abs(ny.longitude + 74.0064) < 1e-3);
  assert.strictEqual(ny.label, 'New York, US');
  assert.strictEqual(tzlocation.findInZoneTab(ZONE_TAB, 'Europe/Berlin').label, 'Berlin, DE');
  assert.strictEqual(tzlocation.findInZoneTab(ZONE_TAB, 'Etc/UTC'), null);
});

test('controller uses the TV timezone location, and manual coordinates override it', () => {
  const resolve = (tz) => tzlocation.findInZoneTab(ZONE_TAB, tz);
  // 16:30 local in Copenhagen (UTC+1): after sunset there (~16:09), before sunset in London.
  const { c } = makeController('2026-11-13T15:30:00Z', { mode: 'sun' }, false, resolve);
  assert.strictEqual(c.lastEval.ok, false); // timezone not known yet
  c.setClock(60, 'Europe/Copenhagen');
  assert.strictEqual(c.lastDesired, true);
  assert.strictEqual(c.status().location.label, 'Copenhagen, DK');

  assert.strictEqual(c.updateConfig({ locationSource: 'manual', location: { latitude: 51.5074, longitude: -0.1278 } }), null);
  assert.strictEqual(c.lastDesired, false);

  c.updateConfig({ locationSource: 'tv' });
  c.setClock(0, 'Etc/UTC');
  assert.strictEqual(c.lastEval.ok, false);
  assert.match(c.lastEval.error, /Etc\/UTC/);
});

test('places: nearest town, a city over its own districts, across the antimeridian, and none far out at sea', () => {
  const text = 'Paris\tFR\t48.853\t2.349\t2138551\nParis 01 Louvre\tFR\t48.859\t2.342\t15114\n' +
    'Versailles\tFR\t48.804\t2.135\t85416\nLabasa\tFJ\t-16.433\t179.950\t27949\nApia\tWS\t-13.833\t-171.767\t40407\n';
  assert.strictEqual(places.nearestIn(text, 48.86, 2.34), 'Paris, FR');
  assert.strictEqual(places.nearestIn(text, 48.80, 2.13), 'Versailles, FR');
  assert.strictEqual(places.nearestIn(text, -16.4, -179.9), 'Labasa, FJ');
  assert.strictEqual(places.nearestIn(text, 0, -30), null);
});

test('controller names manual coordinates when they are saved, and ones saved before naming existed', () => {
  let lookups = 0;
  const nameLocation = (lat, lon, name, cb) => { lookups++; cb(null, { label: `${lat}/${lon}`, region: 'R' }); };
  let saved = { locationSource: 'manual', location: { latitude: 48.86, longitude: 2.34, label: null } };
  const c = new Controller({
    nameLocation,
    store: { load: () => saved, save: (d) => { saved = d; } },
    luna: { call: (uri, params, cb) => cb(null, {}) }
  });
  assert.strictEqual(c.config.location.label, '48.86/2.34');
  assert.strictEqual(saved.location.label, '48.86/2.34');
  assert.strictEqual(c.updateConfig({ location: { latitude: 51.5, longitude: -0.12 } }), null);
  assert.strictEqual(saved.location.label, '51.5/-0.12');
  assert.strictEqual(c.updateConfig({ mode: 'manual' }), null);
  assert.strictEqual(saved.location.label, '51.5/-0.12');
  assert.strictEqual(lookups, 2);
});

test('controller keeps the name of a place picked from search instead of looking one up', () => {
  let lookups = 0;
  const nameLocation = (lat, lon, name, cb) => { lookups++; cb(null, { label: 'Portland, US', region: 'Oregon' }); };
  let saved = null;
  const c = new Controller({
    nameLocation,
    store: { load: () => saved, save: (d) => { saved = d; } },
    luna: { call: (uri, params, cb) => cb(null, {}) }
  });
  const beaverton = { latitude: 45.487, longitude: -122.804, label: 'Beaverton, US', region: 'Oregon' };
  assert.strictEqual(c.updateConfig({ locationSource: 'manual', location: beaverton }), null);
  assert.strictEqual(saved.location.label, 'Beaverton, US');
  assert.strictEqual(c.status().location.label, 'Beaverton, US');
  assert.strictEqual(c.status().location.region, 'Oregon');
  assert.strictEqual(lookups, 0);
});

test('controller finds the region of a place saved before regions were stored, keeping its name', () => {
  const asked = [];
  const nameLocation = (lat, lon, name, cb) => { asked.push(name); cb(null, { label: null, region: 'South Denmark' }); };
  let saved = { locationSource: 'manual', location: { latitude: 54.99, longitude: 9.872, label: 'Guderup, DK' } };
  const c = new Controller({
    nameLocation,
    store: { load: () => saved, save: (d) => { saved = JSON.parse(JSON.stringify(d)); } },
    luna: { call: (uri, params, cb) => cb(null, {}) }
  });
  assert.deepStrictEqual(asked, ['Guderup']);
  assert.strictEqual(saved.location.label, 'Guderup, DK');
  assert.strictEqual(saved.location.region, 'South Denmark');
  new Controller({ nameLocation, store: { load: () => saved, save: () => {} }, luna: c.luna });
  assert.strictEqual(asked.length, 1);
});

test('controller finds the region of the TV timezone\'s city', () => {
  const nameLocation = (lat, lon, name, cb) => cb(null, { label: null, region: name === 'Copenhagen' ? 'Capital Region' : '' });
  const c = new Controller({
    nameLocation,
    resolveTimezone: (tz) => tzlocation.findInZoneTab(ZONE_TAB, tz),
    store: { load: () => null, save: () => {} },
    luna: { call: (uri, params, cb) => cb(null, {}) }
  });
  c.setClock(60, 'Europe/Copenhagen');
  assert.strictEqual(c.status().location.timezoneLocation.region, 'Capital Region');
  assert.strictEqual(c.status().location.region, 'Capital Region');
});

test('controller previews a place\'s sun times with the offsets, even in custom times mode', () => {
  const { c } = makeController('2024-06-21T12:00:00Z', { mode: 'manual', sunsetOffset: 30, sunriseOffset: -15 });
  const p = c.preview(LONDON);
  const mins = (s) => +s.slice(0, 2) * 60 + +s.slice(3);
  assert.ok(Math.abs(mins(p.sunset) - mins('20:21')) <= 2, p.sunset);
  assert.ok(Math.abs(mins(p.sunrise) - mins('03:43')) <= 2, p.sunrise);
  // Tomorrow's sunrise, not this morning's: near the equinox in Tromsø they differ by several minutes.
  const { c: march } = makeController('2024-03-20T12:00:00Z', { mode: 'sun' });
  const sunriseToday = schedule.evaluate(cfg({ mode: 'sun' }), TROMSO, Date.parse('2024-03-20T12:00:00Z'), 0).today.sunrise;
  const sunriseTomorrow = schedule.evaluate(cfg({ mode: 'sun' }), TROMSO, Date.parse('2024-03-21T12:00:00Z'), 0).today.sunrise;
  assert.notStrictEqual(sunriseToday, sunriseTomorrow);
  assert.strictEqual(march.preview(TROMSO).sunrise, sunriseTomorrow);
  assert.strictEqual(mins(p.onAt) - mins(p.sunset), 30);
  assert.strictEqual(mins(p.offAt) - mins(p.sunrise), -15);
  assert.strictEqual(c.config.mode, 'manual');
  assert.strictEqual(c.status().location.today, null);
  assert.strictEqual(c.updateConfig({ locationSource: 'manual', location: LONDON }), null);
  assert.deepStrictEqual(c.status().location.today, p);
});

// Rows without a region are in the format older versions shipped.
const PLACES = 'Portland\tUS\t45.523\t-122.676\t652503\tOregon\nPortland\tUS\t43.661\t-70.255\t66881\tMaine\n' +
  'Portlaoise\tIE\t53.034\t-7.299\t22050\nSaint-Jean-sur-Richelieu\tCA\t45.307\t-73.263\t95114\n' +
  'Zürich\tCH\t47.367\t8.550\t341730\tZurich\nJeannette\tUS\t40.328\t-79.615\t9654\nPortland\tAU\t-38.343\t141.604\t10900\n';

test('places search: name prefix before a later word, biggest first, accents and case ignored', () => {
  const index = places.buildIndex(PLACES);
  const portl = places.searchIn(index, 'portl', 8).map((p) => p.label);
  assert.deepStrictEqual(portl, ['Portland, US', 'Portland, US', 'Portlaoise, IE', 'Portland, AU']);
  assert.deepStrictEqual(places.searchIn(index, 'JEAN', 8).map((p) => p.name), ['Jeannette', 'Saint-Jean-sur-Richelieu']);
  assert.strictEqual(places.searchIn(index, 'zurich', 8)[0].label, 'Zürich, CH');
  assert.deepStrictEqual(places.searchIn(index, 'zurich', 8)[0], {
    name: 'Zürich', region: 'Zurich', country: 'CH', latitude: 47.367, longitude: 8.55, population: 341730, label: 'Zürich, CH'
  });
  assert.deepStrictEqual(places.searchIn(index, 'portland', 3).map((p) => p.region), ['Oregon', 'Maine', '']);
  assert.strictEqual(places.searchIn(index, 'portland', 2).length, 2);
  assert.deepStrictEqual(places.searchIn(index, '  ', 8), []);
  assert.deepStrictEqual(places.searchIn(index, 'land', 8), []);
});

test('places search: "name, country" filters by country code', () => {
  const index = places.buildIndex(PLACES);
  assert.deepStrictEqual(places.searchIn(index, 'portland, au', 8).map((p) => p.label), ['Portland, AU']);
  assert.deepStrictEqual(places.searchIn(index, 'portland,', 8).length, 3);
});

test('places search: name followed by a region, region code or country, with or without a comma', () => {
  const index = places.buildIndex([
    ['Rochester', 'US', '43.155', '-77.616', '209802', 'New York', 'NY'],
    ['Rochester', 'US', '44.022', '-92.470', '112225', 'Minnesota', 'MN'],
    ['Rochester', 'US', '41.065', '-86.216', '6065', 'Indiana', 'IN'],
    ['Rochester', 'GB', '51.388', '0.505', '28671', 'England', 'ENG'],
    ['Rochester', 'AU', '-36.364', '144.701', '2971', 'Victoria', ''],
    ['New York City', 'US', '40.714', '-74.006', '8804190', 'New York', 'NY'],
    ['Newyork', 'XX', '0', '0', '1', 'York', '']
  ].map((c) => c.join(String.fromCharCode(9))).join(String.fromCharCode(10)));
  const where = (q) => places.searchIn(index, q, 8).map((p) => p.region);
  assert.deepStrictEqual(where('rochester in'), ['Indiana']);
  assert.deepStrictEqual(where('rochester, in'), ['Indiana']);
  assert.deepStrictEqual(where('rochester mn'), ['Minnesota']);
  assert.deepStrictEqual(where('rochester minnesota'), ['Minnesota']);
  assert.deepStrictEqual(where('rochester new york'), ['New York']);
  assert.deepStrictEqual(where('rochester eng'), ['England']);
  assert.deepStrictEqual(where('rochester australia'), ['Victoria']);
  assert.deepStrictEqual(where('rochester, gb'), ['England']);
  // A whole-name match comes before a name-plus-region match.
  assert.deepStrictEqual(places.searchIn(index, 'new york', 8).map((p) => p.name), ['New York City', 'Newyork']);
  assert.deepStrictEqual(where('rochester xyz'), []);
});

test('places search: names with commas, and letters the folding keeps are not word breaks', () => {
  const index = places.buildIndex('Washington, D.C.\tUS\t38.895\t-77.036\t689545\n' +
    'Østerbro\tDK\t55.707\t12.573\t75000\nŁódź\tPL\t51.759\t19.456\t768755\n\'s-Hertogenbosch\tNL\t51.699\t5.304\t152000\n');
  const labels = (q) => places.searchIn(index, q, 8).map((p) => p.label);
  assert.deepStrictEqual(labels('Washington, D.C.'), ['Washington, D.C., US']);
  assert.deepStrictEqual(labels('Washington, D.C., US'), ['Washington, D.C., US']);
  assert.deepStrictEqual(labels('washington, d'), ['Washington, D.C., US']);
  assert.deepStrictEqual(labels('sterbro'), []);
  assert.deepStrictEqual(labels('odz'), []);
  assert.deepStrictEqual(labels('lodz'), ['Łódź, PL']);
  assert.deepStrictEqual(labels('osterbro'), ['Østerbro, DK']);
  assert.deepStrictEqual(labels('hertogen'), ['\'s-Hertogenbosch, NL']);
});

test('controller keeps a searched place\'s name when an older lookup for the same coordinates finishes', () => {
  const pending = [];
  const nameLocation = (lat, lon, name, cb) => pending.push(cb);
  let saved = { locationSource: 'manual', location: { latitude: 45.487, longitude: -122.804, label: null } };
  const store = { load: () => saved, save: (d) => { saved = JSON.parse(JSON.stringify(d)); } };
  const c = new Controller({ nameLocation, store, luna: { call: (uri, params, cb) => cb(null, {}) } });
  const beaverton = { latitude: 45.487, longitude: -122.804, label: 'Beaverton, US', region: 'Oregon' };
  assert.strictEqual(c.updateConfig({ location: beaverton }), null);
  pending.shift()(null, { label: 'Portland, US', region: 'Oregon' });
  assert.strictEqual(c.config.location.label, 'Beaverton, US');
  assert.strictEqual(saved.location.label, 'Beaverton, US');
});

test('places: region of a named place near the coordinates, not of one with the same name far away', () => {
  assert.strictEqual(places.regionIn(PLACES, 43.66, -70.25, 'Portland'), 'Maine');
  assert.strictEqual(places.regionIn(PLACES, 45.5, -122.7, 'Portland'), 'Oregon');
  assert.strictEqual(places.regionIn(PLACES, -38.3, 141.6, 'Portland'), '');
  assert.strictEqual(places.regionIn(PLACES, 10, 10, 'Portland'), null);
});

test('places: region of a timezone city spelled without accents or with fewer words, else the nearest place\'s', () => {
  const text = [
    ['São Paulo', 'BR', '-23.548', '-46.636', '12400232', 'São Paulo'],
    ['Guarulhos', 'BR', '-23.463', '-46.533', '1169577', 'São Paulo'],
    ['Ho Chi Minh City', 'VN', '10.823', '106.630', '8993082', 'Ho Chi Minh'],
    ['Thu Duc', 'VN', '10.850', '106.770', '500000', 'Other']
  ].map((c) => c.join(String.fromCharCode(9))).join(String.fromCharCode(10));
  assert.strictEqual(places.regionIn(text, -23.533, -46.617, 'Sao Paulo'), 'São Paulo');
  assert.strictEqual(places.regionIn(text, 10.75, 106.667, 'Ho Chi Minh'), 'Ho Chi Minh');
  assert.strictEqual(places.regionIn(text, 10.85, 106.76, 'Saigon'), 'Other');
  assert.strictEqual(places.regionIn(text, 0, 0, 'Saigon'), null);
});

test('places: region of a place just across the 180° line', () => {
  const text = ['Labasa', 'FJ', '-16.433', '179.950', '27949', 'Northern'].join(String.fromCharCode(9));
  assert.strictEqual(places.regionIn(text, -16.43, -179.98, 'Labasa'), 'Northern');
});

test('places search: a small limit keeps the best matches, ties in list order', () => {
  const index = places.buildIndex(PLACES);
  const all = places.searchIn(index, 'p', 20).map((p) => p.label + ' ' + p.population);
  assert.deepStrictEqual(all, ['Portland, US 652503', 'Portland, US 66881', 'Portlaoise, IE 22050', 'Portland, AU 10900']);
  assert.deepStrictEqual(places.searchIn(index, 'p', 2).map((p) => p.population), [652503, 66881]);
  const tied = places.buildIndex(['A1', 'A2', 'A3'].map((n) => [n, 'XX', '0', '0', '5'].join(String.fromCharCode(9))).join(String.fromCharCode(10)));
  assert.deepStrictEqual(places.searchIn(tied, 'a', 2).map((p) => p.name), ['A1', 'A2']);
});

test('places: lookups made at the same time share one read of the file', (t, done) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nightlight-places-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'places.tsv.gz');
  fs.writeFileSync(file, require('zlib').gzipSync(PLACES));
  const realReadFile = fs.readFile;
  let reads = 0;
  fs.readFile = function (f) { if (f === file) reads++; return realReadFile.apply(fs, arguments); };
  t.after(() => { fs.readFile = realReadFile; });
  let left = 2;
  const check = (err, info) => {
    assert.ifError(err);
    assert.strictEqual(info.region, 'Oregon');
    if (--left === 0) {
      assert.strictEqual(reads, 1);
      done();
    }
  };
  places.describe(45.52, -122.68, 'Portland', check, file);
  places.describe(45.52, -122.68, null, check, file);
});

test('controller remembers the timezone city\'s region instead of looking it up at every start', () => {
  let lookups = 0;
  const nameLocation = (lat, lon, name, cb) => { lookups++; cb(null, { label: null, region: 'Capital Region' }); };
  let saved = null;
  const opts = () => ({
    nameLocation,
    resolveTimezone: (tz) => tzlocation.findInZoneTab(ZONE_TAB, tz),
    store: { load: () => saved, save: (d) => { saved = JSON.parse(JSON.stringify(d)); } },
    luna: { call: (uri, params, cb) => cb(null, {}) }
  });
  new Controller(opts()).setClock(60, 'Europe/Copenhagen');
  assert.strictEqual(lookups, 1);
  assert.deepStrictEqual(saved.timezoneRegion, { timezone: 'Europe/Copenhagen', region: 'Capital Region' });
  const c = new Controller(opts());
  c.setClock(60, 'Europe/Copenhagen');
  assert.strictEqual(lookups, 1);
  assert.strictEqual(c.status().location.timezoneLocation.region, 'Capital Region');
  c.setClock(0, 'America/New_York');
  assert.strictEqual(lookups, 2);
});

test('controller doesn\'t look up a region for coordinates with no town nearby', () => {
  let lookups = 0;
  const nameLocation = (lat, lon, name, cb) => { lookups++; cb(null, { label: '', region: '' }); };
  const saved = { locationSource: 'manual', location: { latitude: 0, longitude: -30, label: '' } };
  new Controller({ nameLocation, store: { load: () => saved, save: () => {} }, luna: { call: (uri, params, cb) => cb(null, {}) } });
  assert.strictEqual(lookups, 0);
});

test('places search: reads the gzipped file once for searches made while it loads', (t, done) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nightlight-places-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'places.tsv.gz');
  fs.writeFileSync(file, require('zlib').gzipSync(PLACES));
  let left = 2;
  const check = (expected) => (err, results) => {
    assert.ifError(err);
    assert.strictEqual(results[0].label, expected);
    if (--left === 0) done();
  };
  places.search('zur', 8, check('Zürich, CH'), file);
  places.search('saint', 8, check('Saint-Jean-sur-Richelieu, CA'), file);
});

test('controller remembers when no place is nearby, and drops a name looked up for old coordinates', () => {
  const pending = [];
  let lookups = 0;
  const nameLocation = (lat, lon, name, cb) => { lookups++; pending.push(cb); };
  let saved = { locationSource: 'manual', location: { latitude: 0, longitude: -30, label: null } };
  const store = { load: () => saved, save: (d) => { saved = JSON.parse(JSON.stringify(d)); } };
  const luna = { call: (uri, params, cb) => cb(null, {}) };
  const c = new Controller({ nameLocation, store, luna });
  pending.shift()(null, null);
  assert.strictEqual(saved.location.label, '');
  assert.strictEqual(c.status().location.label, null);
  new Controller({ nameLocation, store, luna });
  assert.strictEqual(lookups, 1);
  assert.strictEqual(c.updateConfig({ mode: 'manual' }), null);
  assert.strictEqual(saved.location.label, '');

  assert.strictEqual(c.updateConfig({ location: { latitude: 48.86, longitude: 2.34 } }), null);
  assert.strictEqual(c.updateConfig({ location: { latitude: 51.5, longitude: -0.12 } }), null);
  pending.shift()(null, { label: 'Paris, FR', region: 'Île-de-France' });
  assert.strictEqual(c.config.location.label, null);
  pending.shift()(null, { label: 'London, GB', region: 'England' });
  assert.strictEqual(saved.location.label, 'London, GB');
  assert.strictEqual(saved.location.region, 'England');
});

test('timezone location: reads zone.tab first, then zone1970.tab, skipping missing files', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nightlight-tz-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const zoneTab = path.join(dir, 'zone.tab');
  const zone1970 = path.join(dir, 'zone1970.tab');
  fs.writeFileSync(zoneTab, 'DK\t+5540+01235\tEurope/Copenhagen\n');
  // Made-up conflicting entry, to check which file wins when both list a zone.
  fs.writeFileSync(zone1970, 'DE,DK\t+5230+01322\tEurope/Copenhagen\nUS\t+404251-0740023\tAmerica/New_York\n');
  const files = [path.join(dir, 'missing.tab'), zoneTab, zone1970];

  assert.strictEqual(tzlocation.resolve('Europe/Copenhagen', files).label, 'Copenhagen, DK');
  assert.strictEqual(tzlocation.resolve('America/New_York', files).label, 'New York, US');
  assert.strictEqual(tzlocation.resolve('Etc/UTC', files), null);
});

test('controller times the next tick to the next scheduled change', () => {
  let now = Date.parse('2024-01-10T20:59:40Z');
  const timers = [];
  const calls = [];
  const c = new Controller({
    now: () => now,
    store: { load: () => ({ mode: 'manual', manualStart: '21:00', manualEnd: '07:00' }), save: () => {} },
    luna: { call: (uri, params, cb) => { calls.push({ uri, params }); cb(null, {}); } },
    setTimer: (fn, ms) => { const t = { fn, ms, cleared: false }; timers.push(t); return t; },
    clearTimer: (t) => { t.cleared = true; },
    maxTickMs: 30000
  });
  c.setClock(0);
  const live = () => timers.filter((t) => !t.cleared);
  assert.strictEqual(live().length, 1);
  // 21:00 is 20 s away, so the timer is aimed just past it rather than 30 s out.
  assert.strictEqual(live()[0].ms, 20050);
  now += 20050;
  const fired = live()[0];
  fired.cleared = true;
  fired.fn();
  assert.deepStrictEqual(setCalls(calls), ['off', 'on']);
  // The next change is hours away, so the fallback check takes over.
  assert.strictEqual(live().length, 1);
  assert.strictEqual(live()[0].ms, 30000);
});
