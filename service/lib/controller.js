'use strict';
var schedule = require('./schedule');

var SET_URI = 'luna://com.webos.settingsservice/setSystemSettings';
var GET_URI = 'luna://com.webos.settingsservice/getSystemSettings';
var SETTING_KEY = 'eyeComfortMode';

function clone(o) {
  return JSON.parse(JSON.stringify(o));
}

function assign(target) {
  for (var i = 1; i < arguments.length; i++) {
    var src = arguments[i];
    if (!src) continue;
    for (var k in src) if (Object.prototype.hasOwnProperty.call(src, k)) target[k] = src[k];
  }
  return target;
}

/** Copies only keys that exist in the default config, so stale or unknown keys aren't kept. */
function pickKnown(src) {
  var out = {};
  if (!src) return out;
  for (var k in schedule.DEFAULT_CONFIG) {
    if (Object.prototype.hasOwnProperty.call(src, k)) out[k] = src[k];
  }
  return out;
}

/**
 * Scheduler state machine. Platform specifics are injected:
 *  - luna.call(uri, params, cb(err, payload))
 *  - store.load() -> object|null, store.save(object)
 *  - resolveTimezone(tzId) -> {latitude, longitude, label} | null
 *  - nameLocation(latitude, longitude, knownName|null, cb(err, { label, region }|null)), async; see places.describe
 *  - notify(message), optional: shows a message on the TV when the scheduler changes the setting
 *  - setTimer(fn, ms) -> handle, clearTimer(handle), optional: when given, each tick sets a timer for the next
 *    one, at the next scheduled change or after maxTickMs, whichever comes first
 *
 * The schedule is edge-triggered: the TV setting is only written when the desired
 * state changes (or on startup / config change), so a manual change made in the
 * TV's own menu is respected until the next scheduled transition. While a kept-off app is in front the
 * desired state is off, so switching to it turns the setting off and switching away applies the schedule again.
 */
function Controller(opts) {
  this.luna = opts.luna;
  this.store = opts.store;
  this.resolveTimezone = opts.resolveTimezone;
  this.nameLocation = opts.nameLocation || function (lat, lon, name, cb) { cb(null, null); };
  this.notify = opts.notify || null;
  this.now = opts.now || Date.now;
  this.log = opts.log || function () {};
  this.setTimer = opts.setTimer || null;
  this.clearTimer = opts.clearTimer || null;
  this.maxTickMs = opts.maxTickMs || 30000;
  this.timer = null;
  // Without the saved config we'd schedule with defaults, so stay idle until restarted with access.
  this.configAvailable = !(this.store && this.store.available && !this.store.available());
  this.config = assign(clone(schedule.DEFAULT_CONFIG), pickKnown(this.store && this.store.load()));
  // Coordinates saved before places were named have a null label, and places saved before regions
  // were stored have no region. '' means none was found.
  if (needsNaming(this.config.location)) this.labelLocation();
  this.offset = null; // UTC offset in minutes reported by the TV; null = use process timezone
  this.timezone = null;
  this.tzLocation = null; // coordinates of the TV's timezone reference city
  this.lastDesired = null;
  this.lastEval = null;
  this.lastApply = null;
  this.tvState = null;
  this.foregroundApp = null;
  this.lastKeptOff = false;
  this.beforeKeepOff = null; // { on, scheduled } from just before a kept-off app came to the front
}

/** A label of '' means no town was found nearby, so there's no region to find either. */
function needsNaming(loc) {
  return !!loc && (typeof loc.label !== 'string' || (loc.label !== '' && typeof loc.region !== 'string'));
}

/** "Portland, US" -> "Portland"; the country code follows the last comma. */
function labelName(label) {
  var i = label.lastIndexOf(',');
  return i < 0 ? label : label.slice(0, i);
}

/**
 * Looks up, in the background, a name for coordinates saved without one, or the region of a named
 * place saved without one, and saves it.
 */
Controller.prototype.labelLocation = function () {
  var self = this;
  var loc = this.config.location;
  var known = typeof loc.label === 'string' && loc.label ? labelName(loc.label) : null;
  this.nameLocation(loc.latitude, loc.longitude, known, function (err, info) {
    if (err) return self.log('Failed to name location: ' + err.message);
    var cur = self.config.location;
    // The coordinates changed while looking up.
    if (!cur || cur.latitude !== loc.latitude || cur.longitude !== loc.longitude) return;
    var region = info && typeof info.region === 'string' ? info.region : '';
    if (typeof cur.label !== 'string') {
      cur.label = (info && info.label) || '';
      cur.region = region;
    } else if (typeof cur.region !== 'string' && known !== null && labelName(cur.label) === known) {
      cur.region = region;
    } else {
      // A place picked from search named the coordinates while looking up.
      return;
    }
    if (self.configAvailable && self.store) {
      try {
        self.store.save(self.config);
      } catch (e) {
        self.log('Failed to save location name: ' + e.message);
      }
    }
  });
};

Controller.prototype.getOffset = function () {
  if (this.offset !== null) return this.offset;
  return -new Date(this.now()).getTimezoneOffset();
};

Controller.prototype.setClock = function (offsetMin, timezone) {
  if (typeof offsetMin !== 'number' || !isFinite(offsetMin)) return;
  var changed = offsetMin !== this.offset;
  this.offset = offsetMin;
  if (timezone && timezone !== this.timezone) {
    this.timezone = timezone;
    this.tzLocation = this.resolveTimezone ? this.resolveTimezone(timezone) : null;
    if (!this.tzLocation) this.log('No coordinates found for timezone ' + timezone);
    else this.nameTimezoneRegion(this.tzLocation);
    changed = true;
  }
  if (changed) this.tick();
};

/** Sets the region of the timezone's reference city, from the saved config or looked up in the background. */
Controller.prototype.nameTimezoneRegion = function (tz) {
  var self = this;
  var timezone = this.timezone;
  var saved = this.config.timezoneRegion;
  if (saved && saved.timezone === timezone && typeof saved.region === 'string') {
    tz.region = saved.region;
    return;
  }
  if (!tz.label) return;
  this.nameLocation(tz.latitude, tz.longitude, labelName(tz.label), function (err, info) {
    if (err) return self.log('Failed to find the timezone city\'s region: ' + err.message);
    if (self.tzLocation !== tz) return;
    tz.region = info && typeof info.region === 'string' ? info.region : '';
    self.config.timezoneRegion = { timezone: timezone, region: tz.region };
    if (self.configAvailable && self.store) {
      try {
        self.store.save(self.config);
      } catch (e) {
        self.log('Failed to save the timezone city\'s region: ' + e.message);
      }
    }
  });
};

/** True when Eye Comfort Mode is kept off while `appId` is in front (see keepOffApps in the config). */
Controller.prototype.isKeptOff = function (appId) {
  var apps = this.config.keepOffApps;
  return !!appId && Array.isArray(apps) && apps.indexOf(appId) >= 0;
};

/** Called with the app (or input) in front; empty IDs, sent between one app and the next, are skipped. */
Controller.prototype.setForegroundApp = function (appId) {
  if (typeof appId !== 'string' || !appId || appId === this.foregroundApp) return;
  this.foregroundApp = appId;
  // Turns the setting off for a kept-off app, or back to the schedule after one.
  this.tick();
};

/** Coordinates used for sunrise/sunset, or null. */
Controller.prototype.effectiveLocation = function () {
  if (this.config.locationSource === 'manual') return this.config.location;
  return this.tzLocation;
};

Controller.prototype.locationError = function () {
  if (this.effectiveLocation()) return null;
  if (this.config.locationSource === 'manual') return 'No place chosen.';
  if (!this.timezone) return 'Waiting for the TV timezone…';
  return 'Unknown location for TV timezone "' + this.timezone + '". Search for your place instead.';
};

/**
 * `quiet` is set when the change comes from the user in the app (a config change), so it isn't
 * announced on the TV.
 */
Controller.prototype.tick = function (quiet) {
  this.evaluate(quiet);
  this.scheduleTick();
};

/**
 * Sets the timer for the next tick. It's aimed just past the next scheduled change, so the setting
 * changes on time instead of at the next periodic check. The periodic check stays as a fallback for
 * clock changes, a failed write and the TV waking from standby, which the timer can't see coming.
 */
Controller.prototype.scheduleTick = function () {
  if (!this.setTimer) return;
  var self = this;
  if (this.timer !== null) this.clearTimer(this.timer);
  var delay = this.nextTickDelay();
  this.timer = this.setTimer(function () {
    self.timer = null;
    self.tick();
  }, delay);
};

/** Milliseconds until the next tick: just after the next scheduled change, but no later than maxTickMs. */
Controller.prototype.nextTickDelay = function () {
  var next = this.lastEval && this.lastEval.ok && this.lastEval.next;
  if (!next) return this.maxTickMs;
  // Node timers can fire a millisecond early; the event only counts once its time has passed.
  var delay = next.at - this.now() + 50;
  return Math.max(50, Math.min(this.maxTickMs, delay));
};

Controller.prototype.evaluate = function (quiet) {
  if (!this.configAvailable || !this.config.enabled) {
    this.lastEval = null;
    this.lastDesired = null;
    this.lastKeptOff = false;
    this.beforeKeepOff = null;
    return;
  }
  var loc = this.effectiveLocation();
  var ev = schedule.evaluate(this.config, loc, this.now(), this.getOffset());
  if (!ev.ok && this.config.mode === 'sun' && !loc) ev.error = this.locationError();
  this.lastEval = ev;
  if (!ev.ok) return;
  var keptOff = this.isKeptOff(this.foregroundApp);
  if (keptOff && !this.lastKeptOff) return this.enterKeepOff(ev.desired, quiet);
  if (!keptOff && this.lastKeptOff) return this.leaveKeepOff(ev.desired, quiet);
  var desired = keptOff ? false : ev.desired;
  if (desired !== this.lastDesired) {
    this.lastDesired = desired;
    this.write(desired, keptOff ? 'keep-off' : 'schedule', !quiet);
  }
};

/**
 * Turns the setting off for a kept-off app, after reading what it was so leaving can put it back.
 * The TV is asked because a change made in its own menu isn't known otherwise.
 */
Controller.prototype.enterKeepOff = function (scheduled, quiet) {
  var self = this;
  this.log(this.foregroundApp + ' is in the keep-off list');
  this.lastKeptOff = true;
  this.lastDesired = false;
  this.beforeKeepOff = null;
  this.refreshTvState(function (err, on) {
    // Another app came to the front while the TV was answering.
    if (!self.lastKeptOff) return;
    self.beforeKeepOff = { on: err || on === null ? scheduled : on, scheduled: scheduled };
    self.write(false, 'keep-off', !quiet);
  });
};

/**
 * Puts back the state from before the kept-off app, including a manual change, unless a scheduled
 * change came due meanwhile, which then wins as it would over any manual change.
 */
Controller.prototype.leaveKeepOff = function (scheduled, quiet) {
  var before = this.beforeKeepOff;
  this.lastKeptOff = false;
  this.beforeKeepOff = null;
  this.lastDesired = scheduled;
  if (before && before.scheduled === scheduled) {
    this.write(before.on, before.on === scheduled ? 'schedule' : 'manual', !quiet);
  } else {
    this.write(scheduled, 'schedule', !quiet);
  }
};

/** Sets Eye Comfort Mode as asked from the app, without a message on the TV. */
Controller.prototype.apply = function (on, reason, cb) {
  this.write(on, reason, false, cb);
};

/**
 * Sets Eye Comfort Mode. With `announce`, and notifications on in the config, a message is shown
 * on the TV if the setting changed. Nothing is shown while the TV's state is unknown (at start),
 * since the setting may already have been what the schedule wants.
 */
Controller.prototype.write = function (on, reason, announce, cb) {
  var self = this;
  var before = this.tvState;
  var settings = {};
  settings[SETTING_KEY] = on ? 'on' : 'off';
  this.log('Setting ' + SETTING_KEY + '=' + settings[SETTING_KEY] + ' (' + reason + ')');
  this.luna.call(SET_URI, { category: 'picture', settings: settings }, function (err) {
    self.lastApply = { on: on, reason: reason, at: self.now(), ok: !err, error: err ? err.message : null };
    if (err) {
      self.log('Failed to set ' + SETTING_KEY + ': ' + err.message);
      // Retry on the next tick.
      if (reason !== 'manual') self.lastDesired = null;
    } else {
      self.tvState = on;
      if (announce && self.notify && self.config.notify && before !== null && before !== on) {
        self.notify(on ? 'Eye Comfort ON' : 'Eye Comfort OFF');
      }
    }
    if (cb) cb(err || null);
  });
};

Controller.prototype.refreshTvState = function (cb) {
  var self = this;
  this.luna.call(GET_URI, { category: 'picture', keys: [SETTING_KEY] }, function (err, payload) {
    if (!err && payload && payload.settings && payload.settings[SETTING_KEY] !== undefined) {
      self.tvState = payload.settings[SETTING_KEY] === 'on';
    }
    if (cb) cb(err || null, self.tvState);
  });
};

/** Merges `patch` into the config. Returns an error string or null. */
Controller.prototype.updateConfig = function (patch) {
  if (!this.configAvailable) return 'Settings can\'t be read or saved until the service has root access';
  var next = assign(clone(this.config), pickKnown(patch));
  next.enabled = !!next.enabled;
  next.autostart = !!next.autostart;
  next.notify = !!next.notify;
  next.sunsetOffset = Number(next.sunsetOffset);
  next.sunriseOffset = Number(next.sunriseOffset);
  if (Array.isArray(next.keepOffApps)) {
    next.keepOffApps = next.keepOffApps
      .map(function (a) { return typeof a === 'string' ? a.trim() : a; })
      .filter(function (a, i, all) { return a !== '' && all.indexOf(a) === i; });
  }
  if (next.location) {
    next.location = {
      latitude: Number(next.location.latitude),
      longitude: Number(next.location.longitude),
      label: typeof next.location.label === 'string' ? next.location.label : null,
      region: typeof next.location.region === 'string' ? next.location.region : null
    };
  }
  var err = schedule.validateConfig(next);
  if (err) return err;
  // A place picked from search arrives with its name and region. Bare coordinates get named in the background.
  var newLocation = !!(patch && patch.location);
  if (newLocation && !(typeof patch.location.label === 'string' && patch.location.label)) {
    next.location.label = null;
    next.location.region = null;
  }
  if (this.store) {
    try {
      this.store.save(next);
    } catch (e) {
      this.log('Failed to save settings: ' + e.message);
      return 'Could not save settings: ' + e.message;
    }
  }
  this.config = next;
  if (newLocation && needsNaming(next.location)) this.labelLocation();
  // Force re-applying the schedule with the new settings.
  this.lastDesired = null;
  this.tick(true);
  return null;
};

/**
 * Tonight's sunset and tomorrow morning's sunrise at `loc` on the TV's clock, with the configured
 * offsets applied as onAt/offAt, whatever the current mode. Used to preview a place.
 */
Controller.prototype.preview = function (loc) {
  var config = assign(clone(this.config), { mode: 'sun', locationSource: 'tv' });
  var today = schedule.evaluate(config, loc, this.now(), this.getOffset());
  var tomorrow = schedule.evaluate(config, loc, this.now() + 86400000, this.getOffset());
  if (!today.ok || !tomorrow.ok) return null;
  return {
    sunset: today.today.sunset,
    onAt: today.today.onAt,
    sunrise: tomorrow.today.sunrise,
    offAt: tomorrow.today.offAt,
    polar: today.today.polar
  };
};

Controller.prototype.start = function () {
  this.tick();
};

Controller.prototype.status = function () {
  var ev = this.lastEval;
  var loc = this.effectiveLocation();
  return {
    configAvailable: this.configAvailable,
    config: clone(this.config),
    clock: {
      offset: this.getOffset(),
      timezone: this.timezone,
      local: schedule.localTime(this.now(), this.getOffset())
    },
    eyeComfort: {
      tv: this.tvState,
      desired: this.lastDesired,
      lastApply: this.lastApply
    },
    foreground: {
      appId: this.foregroundApp,
      keptOff: this.isKeptOff(this.foregroundApp)
    },
    schedule: ev ? clone(ev) : { ok: false, error: this.config.enabled ? null : 'Scheduler is disabled' },
    location: {
      source: this.config.locationSource,
      latitude: loc ? loc.latitude : null,
      longitude: loc ? loc.longitude : null,
      label: loc ? loc.label || null : null,
      region: loc ? loc.region || null : null,
      timezoneLocation: this.tzLocation ? clone(this.tzLocation) : null,
      // Sun times at the current place whatever the mode, for the search screen's preview.
      today: loc ? this.preview(loc) : null,
      error: this.locationError()
    }
  };
};

module.exports = Controller;
