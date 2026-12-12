'use strict';
var Service = require('webos-service');
var Controller = require('./lib/controller');
var Store = require('./lib/store');
var KeepOffList = require('./lib/keepoff');
var tzlocation = require('./lib/tzlocation');
var places = require('./lib/places');
var autostart = require('./lib/autostart');
var pkg = require('./package.json');

var SERVICE_ID = pkg.name;
var TICK_MS = 30000;

var service = new Service(SERVICE_ID);

function log(msg) {
  console.log('[nightlight] ' + msg);
}

function isRoot() {
  return typeof process.getuid === 'function' && process.getuid() === 0;
}

var luna = {
  call: function (uri, params, cb) {
    service.call(uri, params, function (msg) {
      var p = msg.payload || {};
      if (p.returnValue) return cb(null, p);
      cb(new Error(p.errorText || 'Call to ' + uri + ' failed'), p);
    });
  }
};

// Apps and inputs during which Eye Comfort Mode is kept off, edited by hand.
var keepOffList = new KeepOffList(isRoot() ? Store.CONFIG_DIR : null, log);
keepOffList.ensureFile();

var controller = new Controller({
  luna: luna,
  // Without root the service runs in a jail with its own empty /home/root, which would
  // pass the store's checks but hide the real config.
  store: new Store(isRoot() ? Store.CONFIG_DIR : null),
  resolveTimezone: function (tz) { return tzlocation.resolve(tz); },
  nameLocation: function (lat, lon, name, cb) { places.describe(lat, lon, name, cb); },
  isKeptOff: function (appId) { return keepOffList.has(appId); },
  log: log
});

function syncAutostart() {
  if (!isRoot()) return null;
  try {
    if (controller.config.autostart) autostart.install(SERVICE_ID);
    else autostart.uninstall(SERVICE_ID);
    return null;
  } catch (e) {
    log('Autostart: ' + e.message);
    return e.message;
  }
}

function fullStatus() {
  var s = controller.status();
  s.returnValue = true;
  s.version = pkg.version;
  s.elevated = isRoot();
  s.autostartInstalled = autostart.isInstalled(SERVICE_ID);
  return s;
}

function fail(message, text) {
  message.respond({ returnValue: false, errorText: text });
}

// Keep the service process alive; webOS otherwise stops idle JS services.
service.activityManager.create('keepAlive');

var clockSub = service.subscribe('luna://com.palm.systemservice/time/getSystemTime', { subscribe: true });
clockSub.on('response', function (msg) {
  var p = msg.payload || {};
  if (p.returnValue !== false) controller.setClock(p.offset, p.timezone);
});

// TV inputs show up here as apps too (com.webos.app.hdmi1 and so on). The subscription ends if the
// application manager restarts, so it's renewed after a short wait.
function watchForegroundApp() {
  var sub = service.subscribe('luna://com.webos.applicationManager/getForegroundAppInfo', { subscribe: true });
  sub.on('response', function (msg) {
    var p = msg.payload || {};
    if (p.returnValue !== false) controller.setForegroundApp(p.appId);
  });
  var renewing = false;
  sub.on('cancel', function () {
    if (renewing) return;
    renewing = true;
    setTimeout(watchForegroundApp, 5000);
  });
}
// Without root the call is denied, and there's no saved keep-off list to apply anyway.
if (isRoot()) watchForegroundApp();

service.register('start', function (message) {
  message.respond({ returnValue: true, running: true, elevated: isRoot() });
});

service.register('getStatus', function (message) {
  controller.refreshTvState(function () {
    message.respond(fullStatus());
  });
});

service.register('setConfig', function (message) {
  var patch = (message.payload && message.payload.config) || {};
  var err = controller.updateConfig(patch);
  if (err) return fail(message, err);
  var autostartErr = syncAutostart();
  var s = fullStatus();
  if (autostartErr) s.warning = autostartErr;
  message.respond(s);
});

service.register('setEyeComfort', function (message) {
  var enabled = !!(message.payload && message.payload.enabled);
  controller.apply(enabled, 'manual', function (err) {
    if (err) return fail(message, err.message);
    message.respond(fullStatus());
  });
});

service.register('searchPlaces', function (message) {
  var p = message.payload || {};
  var limit = Math.min(Math.max(Number(p.limit) || 8, 1), 50);
  var query = typeof p.query === 'string' ? p.query : '';
  places.search(query, limit, function (err, results) {
    if (err) return fail(message, 'Could not read the places list: ' + err.message);
    results.forEach(function (r) { r.today = controller.preview(r); });
    message.respond({ returnValue: true, query: query, results: results });
  });
});

// Exits so the next call relaunches the service, e.g. with root after elevation.
service.register('restart', function (message) {
  message.respond({ returnValue: true });
  setTimeout(function () { process.exit(0); }, 250);
});

log('Starting v' + pkg.version + (isRoot() ? ' (root)' : ' (not elevated)'));
syncAutostart();
controller.start();
setInterval(function () { controller.tick(); }, TICK_MS);
