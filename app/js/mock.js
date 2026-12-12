/* In-browser stand-in for the Luna bus, used only when PalmServiceBridge is missing
 * (i.e. when index.html is opened on a desktop for UI work). */
window.MockLuna = (function () {
  var state = {
    returnValue: true,
    version: 'dev',
    elevated: false,
    autostartInstalled: false,
    config: {
      enabled: true, mode: 'sun', sunsetOffset: 0, sunriseOffset: 0,
      manualStart: '21:00', manualEnd: '07:00', locationSource: 'tv', location: null, autostart: true, notify: true
    },
    clock: { offset: 60, timezone: 'Europe/Copenhagen', local: '13:15' },
    eyeComfort: { tv: false, desired: false, lastApply: null },
    schedule: {
      ok: true, desired: false,
      next: { on: true, local: '16:09', inMinutes: 174 },
      today: { sunrise: '07:41', sunset: '16:09', onAt: '16:09', offAt: '07:41', polar: null }
    },
    location: null
  };
  var TZ_LOC = { latitude: 55.6667, longitude: 12.5833, label: 'Copenhagen, DK', region: 'Capital Region' };
  var PLACES = [
    ['Portland', 'US', 45.523, -122.676, 652503, 'Oregon'], ['Portland', 'US', 43.661, -70.255, 66881, 'Maine'],
    ['Portlaoise', 'IE', 53.034, -7.299, 23494], ['Portland', 'AU', -38.343, 141.604, 10900],
    ['Paris', 'FR', 48.853, 2.349, 2138551], ['Saint-Jean-sur-Richelieu', 'CA', 45.307, -73.263, 98036],
    ['Zürich', 'CH', 47.367, 8.55, 415367], ['Copenhagen', 'DK', 55.676, 12.566, 1153615]
  ];

  function searchPlaces(query) {
    var q = String(query || '').split(',')[0].trim().normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase();
    if (!q) return [];
    return PLACES.filter(function (p) {
      return p[0].normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().indexOf(q) === 0;
    }).map(function (p) {
      return {
        name: p[0], region: p[5] || '', country: p[1], latitude: p[2], longitude: p[3], population: p[4], label: p[0] + ', ' + p[1],
        today: { onAt: '16:38', offAt: '07:41', sunset: '16:38', sunrise: '07:41', polar: null }
      };
    });
  }

  function copy() {
    var c = state.config;
    // Mirrors the real service, which can't read the saved config until it has root.
    state.configAvailable = state.elevated;
    var loc = c.locationSource === 'manual' ? c.location : TZ_LOC;
    state.location = {
      source: c.locationSource, latitude: loc.latitude, longitude: loc.longitude,
      label: loc.label, region: loc.region || null, timezoneLocation: TZ_LOC, error: null,
      today: { onAt: '16:09', offAt: '07:41', sunset: '16:09', sunrise: '07:41', polar: null }
    };
    return JSON.parse(JSON.stringify(state));
  }

  function call(uri, params, cb) {
    var method = uri.split('/').pop();
    setTimeout(function () {
      if (method === 'searchPlaces') {
        return cb({ returnValue: true, query: params.query || '', results: searchPlaces(params.query) });
      } else if (method === 'getPreferences') {
        return cb({ returnValue: true, timeFormat: 'HH24' });
      } else if (method === 'setConfig') {
        for (var k in params.config) state.config[k] = params.config[k];
        state.autostartInstalled = state.elevated && state.config.autostart;
      } else if (method === 'setEyeComfort') {
        state.eyeComfort.tv = !!params.enabled;
        state.eyeComfort.lastApply = { on: !!params.enabled, reason: 'manual', at: Date.now(), ok: true, error: null };
      } else if (method === 'exec') {
        state.elevated = true;
        return cb({ returnValue: true, stdoutString: 'elevated' });
      }
      cb(copy());
    }, 150);
  }

  return { call: call };
})();
