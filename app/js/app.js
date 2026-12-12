(function () {
  // Also in service/package.json (name) and service/lib/autostart.js (ELEVATE).
  var SERVICE_ID = 'org.nightlightwebos.app.service';
  var SERVICE = 'luna://' + SERVICE_ID + '/';
  var HBCHANNEL_EXEC = 'luna://org.webosbrew.hbchannel.service/exec';
  var SYSTEM_PREFS = 'luna://com.palm.systemservice/getPreferences';
  var ELEVATE = '/media/developer/apps/usr/palm/services/org.webosbrew.hbchannel.service/elevate-service';
  var POLL_MS = 5000;
  var SAVE_DELAY_MS = 600;
  // Shown after the version, e.g. 'beta' gives "v0.3.0-beta". webOS only allows x.y.z as the package version.
  // Set to '' for a release.
  var PRERELEASE = '';

  var status = null;
  var draft = null; // config as shown in the UI, including unsaved edits
  var pending = {}; // unsaved config changes
  var saveTimer = null;
  var saving = false;
  var pollTimer = null;
  var serviceError = null;
  // Search picked as the source but no place chosen yet; saved once a place is picked.
  var manualDraft = false;
  var elevateState = 'idle'; // 'idle' | 'running' | 'done' | 'failed'
  var elevateError = null;
  var timeFormat = '24h'; // from the TV's clock setting; '24h' | '12h'

  function $(id) { return document.getElementById(id); }
  function qsa(sel) { return Array.prototype.slice.call(document.querySelectorAll(sel)); }
  function clone(o) { return JSON.parse(JSON.stringify(o)); }
  function hasPending() { for (var k in pending) return true; return false; }

  var TOAST_MS = 3500;

  function toast(text) {
    var bar = $('statusBar');
    var el = $('toast');
    bar.classList.add('toasting');
    // A long toast stays up until it has scrolled to the end and paused there.
    var scrollMs = marquee(el, text);
    clearTimeout(toast.t);
    toast.t = setTimeout(function () {
      marquee(el, '');
      bar.classList.remove('toasting');
      // The status text was hidden, so re-measure it in case it needs to scroll.
      var statusEl = $('statusText');
      var text = statusEl.getAttribute('data-text');
      statusEl.removeAttribute('data-text');
      setStatusText(text || '');
    }, scrollMs ? Math.max(TOAST_MS, scrollMs + 2 * SCROLL_PAUSE_MS) : TOAST_MS);
  }

  // Text too long for the footer scrolls to the end, pauses, and jumps back. Speed is in rem so it
  // looks the same at any resolution, since the layout scales with the viewport.
  var SCROLL_REM_PER_S = 2;
  var SCROLL_PAUSE_MS = 2500;

  // Unchanged text is skipped so the 5 s poll doesn't restart a running scroll.
  function setStatusText(text) {
    var el = $('statusText');
    if (el.getAttribute('data-text') === text) return;
    el.setAttribute('data-text', text);
    marquee(el, text);
  }

  /**
   * Shows `text` in a .marquee element, scrolling it if it doesn't fit. Unchanged text keeps
   * scrolling undisturbed. A hidden element can't be measured, so it's measured again by
   * remeasureScrollText() once it shows.
   */
  function setScrollText(el, text) {
    if (el.getAttribute('data-text') === text && el.getAttribute('data-measured') === '1') return;
    el.setAttribute('data-text', text);
    if (el.offsetParent === null) {
      clearTimeout(el.scrollTimer);
      el.classList.remove('scrolling');
      el.textContent = text;
      el.setAttribute('data-measured', '0');
      return;
    }
    el.setAttribute('data-measured', '1');
    marquee(el, text);
  }

  /** Measures scrolling text that was set while hidden and shows now. */
  function remeasureScrollText() {
    qsa('.marquee[data-measured="0"]').forEach(function (el) {
      if (el.offsetParent !== null) setScrollText(el, el.getAttribute('data-text'));
    });
  }

  /** Shows `text` in a .marquee element, which must be visible. Returns the scroll time in ms, or 0 if it fits. */
  function marquee(el, text) {
    clearTimeout(el.scrollTimer);
    el.classList.remove('scrolling');
    el.textContent = '';
    var span = document.createElement('span');
    span.textContent = text;
    el.appendChild(span);

    var dist = el.scrollWidth - el.clientWidth;
    if (dist <= 0) return 0;
    el.classList.add('scrolling');
    var remPx = parseFloat(getComputedStyle(document.documentElement).fontSize);
    var ms = Math.round(dist / (SCROLL_REM_PER_S * remPx) * 1000);
    function move(x, dur) {
      span.style.webkitTransition = dur ? '-webkit-transform ' + dur + 'ms linear' : 'none';
      span.style.transition = dur ? 'transform ' + dur + 'ms linear' : 'none';
      span.style.webkitTransform = span.style.transform = 'translateX(' + x + 'px)';
    }
    (function loop() {
      move(0, 0);
      el.scrollTimer = setTimeout(function () {
        move(-dist, ms);
        el.scrollTimer = setTimeout(loop, ms + SCROLL_PAUSE_MS);
      }, SCROLL_PAUSE_MS);
    })();
    return ms;
  }

  // ---- formatting --------------------------------------------------------

  function duration(min) {
    var h = Math.floor(min / 60);
    var m = min % 60;
    if (h && m) return h + ' h ' + m + ' min';
    if (h) return h + ' h';
    return m + ' min';
  }

  function formatOffset(min, event) {
    if (!min) return 'At ' + event;
    return duration(Math.abs(min)) + (min > 0 ? ' after ' : ' before ') + event;
  }

  function parseTime(s) {
    var p = String(s).split(':');
    return (+p[0]) * 60 + (+p[1]);
  }

  function formatTime(min) {
    min = ((min % 1440) + 1440) % 1440;
    var h = Math.floor(min / 60);
    var m = min % 60;
    return (h < 10 ? '0' : '') + h + ':' + (m < 10 ? '0' : '') + m;
  }

  // Times stay HH:MM everywhere else; this only changes what's shown.
  function displayTime(s) {
    if (!s) return '—';
    var m = /^(\d{1,2}):(\d{2})$/.exec(s);
    if (!m || timeFormat !== '12h') return s;
    var h = +m[1];
    return (h % 12 || 12) + ':' + m[2] + ' ' + (h < 12 ? 'AM' : 'PM');
  }

  function coordsText(loc) {
    return loc.latitude.toFixed(4) + ', ' + loc.longitude.toFixed(4);
  }

  /**
   * A place as two lines: "Portland, Oregon" over "United States · 45.5234, -122.6762". Places
   * without a name (older saved coordinates with no town nearby) show only their coordinates.
   */
  function placeLines(loc) {
    if (!loc.label) return { top: coordsText(loc), bottom: '' };
    var i = loc.label.lastIndexOf(',');
    var cc = i < 0 ? '' : loc.label.slice(i + 1).trim();
    var name = i < 0 ? loc.label : loc.label.slice(0, i);
    return {
      top: name + (loc.region ? ', ' + loc.region : ''),
      bottom: (cc ? countryName(cc) + ' · ' : '') + coordsText(loc)
    };
  }

  function hasCoords(loc) {
    return loc && loc.latitude !== null && loc.latitude !== undefined;
  }

  // ---- rendering ---------------------------------------------------------

  function setBadge(text, kind) {
    var el = $('badge');
    el.textContent = text || '';
    el.className = 'badge' + (kind ? ' ' + kind : '') + (text ? '' : ' hidden');
  }

  function renderStatus() {
    var stateEl = $('state');

    if (!status) {
      stateEl.textContent = '—';
      stateEl.className = 'state';
      $('next').textContent = serviceError ? 'Service unavailable' : 'Connecting to service…';
      setBadge(null);
      renderStatusBar(serviceError ? 'error' : 'idle',
        serviceError ? 'Service unavailable: ' + serviceError : 'Connecting to service…');
      return;
    }

    var tv = status.eyeComfort.tv;
    stateEl.textContent = tv === true ? 'ON' : tv === false ? 'OFF' : '?';
    stateEl.className = 'state' + (tv === true ? ' on' : tv === false ? ' off' : '');
    $('toggleBtn').textContent = tv === true ? 'Turn off now' : 'Turn on now';

    var sched = status.schedule || {};
    var ready = status.configAvailable !== false;
    var la = status.eyeComfort.lastApply;
    var next;
    if (!ready) next = 'Waiting for root access…';
    else if (!status.config.enabled) next = 'None, scheduler is off';
    else if (!sched.ok) next = 'Not scheduled';
    else if (sched.next) next = (sched.next.on ? 'On' : 'Off') + ' at ' + displayTime(sched.next.local) + ' · in ' + duration(sched.next.inMinutes);
    else if (sched.today && sched.today.polar === 'night') next = 'None, polar night: on all day';
    else if (sched.today && sched.today.polar === 'day') next = 'None, midnight sun: off all day';
    else next = '—';
    $('next').textContent = next;

    if (!ready) setBadge(null);
    else if (!status.config.enabled) setBadge('Scheduler off', 'muted');
    else if (la && la.ok && (la.reason === 'manual' || la.reason === 'restore') && tv === la.on && la.on !== status.eyeComfort.desired) setBadge('Manual');
    else if (sched.ok) setBadge('Scheduled');
    else setBadge(null);

    var today = sched.today || {};
    $('onAt').textContent = ready && sched.ok ? displayTime(today.onAt) : '—';
    $('offAt').textContent = ready && sched.ok ? displayTime(today.offAt) : '—';

    var loc = status.location;
    if (ready && hasCoords(loc)) {
      var lines = placeLines(loc);
      setScrollText($('locationName'), lines.top);
      setScrollText($('locationDetail'), (lines.bottom ? lines.bottom + ' · ' : '') + (loc.source === 'tv' ? 'TV timezone' : 'Chosen place'));
    } else {
      setScrollText($('locationName'), ready && loc && loc.error ? 'Not set' : '—');
      setScrollText($('locationDetail'), ready && loc && loc.error ? loc.error : '');
    }
    $('version').textContent = 'v' + status.version + (PRERELEASE ? '-' + PRERELEASE : '');

    var problems = [];
    var level = 'ok';
    function problem(text, isError) {
      problems.push(text);
      if (isError) level = 'error';
      else if (level !== 'error') level = 'warn';
    }
    if (!status.elevated && elevateState === 'failed') {
      problem('No root access, so the schedule won\'t start after a reboot until you open this app. Homebrew Channel said: ' + elevateError);
    }
    if (ready && status.config.enabled && sched.error) problem(sched.error, true);
    if (la && !la.ok) problem('Could not change Eye Comfort Mode: ' + la.error, true);
    if (status.warning) problem(status.warning);
    else if (ready && status.elevated && status.config.autostart && !status.autostartInstalled) {
      problem('The boot hook isn\'t installed, so the schedule won\'t start after a reboot until you open this app.');
    }

    if (problems.length) {
      renderStatusBar(level, problems.join(' · '));
      return;
    }

    if (!status.elevated) {
      level = 'warn';
      renderStatusBar(level, elevateState === 'running' ? 'Requesting root access…' : 'No root access');
      return;
    }
    renderStatusBar(level, 'Running');
  }

  function renderStatusBar(level, text) {
    var bar = $('statusBar');
    ['idle', 'ok', 'warn', 'error'].forEach(function (l) { bar.classList.toggle(l, l === level); });
    setStatusText(text);
  }

  function renderSettings() {
    $('settings').classList.toggle('loading', !draft);
    if (!draft) {
      Nav.ensureFocus();
      return;
    }
    qsa('.seg').forEach(function (seg) {
      var value = String(draft[seg.getAttribute('data-key')]);
      Array.prototype.forEach.call(seg.children, function (opt) {
        opt.classList.toggle('selected', opt.getAttribute('data-value') === value);
      });
    });
    qsa('.stepper').forEach(function (st) {
      var key = st.getAttribute('data-key');
      var text = st.getAttribute('data-kind') === 'offset'
        ? formatOffset(draft[key], st.getAttribute('data-event'))
        : displayTime(draft[key]);
      st.querySelector('.value').textContent = text;
    });
    qsa('.mode-sun').forEach(function (el) { el.classList.toggle('hidden', draft.mode !== 'sun'); });
    qsa('.mode-manual').forEach(function (el) { el.classList.toggle('hidden', draft.mode !== 'manual'); });
    qsa('.loc-tv').forEach(function (el) { el.classList.toggle('hidden', draft.locationSource !== 'tv'); });
    qsa('.loc-manual').forEach(function (el) { el.classList.toggle('hidden', draft.locationSource !== 'manual'); });

    var tzLoc = status && status.location ? status.location.timezoneLocation : null;
    var tzLines = tzLoc ? placeLines(tzLoc) : null;
    setScrollText($('tzLocationName'), tzLines
      ? tzLines.top
      : status && status.clock.timezone ? 'Unknown for ' + status.clock.timezone : '—');
    setScrollText($('tzLocationDetail'), tzLines ? tzLines.bottom : '');

    var place = draft.location;
    var placeText = place ? placeLines(place) : null;
    setScrollText($('placeName'), placeText ? placeText.top : 'Search for a town or city');
    $('placeName').classList.toggle('empty', !place);
    setScrollText($('placeDetail'), placeText ? placeText.bottom : 'Using the TV timezone until you pick a place');
    // The source switch above may have just shown the Place or timezone row.
    remeasureScrollText();

    Nav.ensureFocus();
  }

  function render() {
    renderStatus();
    renderSettings();
  }

  // ---- service calls -----------------------------------------------------

  function onStatus(res, quiet) {
    if (!res.returnValue) {
      if (!quiet) toast(res.errorText || 'Request failed');
      if (!status) serviceError = res.errorText || 'Could not reach ' + SERVICE_ID;
      render();
      return false;
    }
    serviceError = null;
    status = res;
    if (!res.elevated && elevateState === 'idle') elevate();
    if (!hasPending() && !saving) {
      draft = res.configAvailable === false ? null : clone(res.config);
      if (draft && manualDraft) draft.locationSource = 'manual';
    }
    render();
    return true;
  }

  function refresh() {
    Luna.call(SERVICE + 'getStatus', {}, function (res) { onStatus(res, true); });
  }

  // Keeps the current format if the preference can't be read.
  function loadTimeFormat() {
    Luna.call(SYSTEM_PREFS, { keys: ['timeFormat'] }, function (res) {
      if (!res.returnValue || (res.timeFormat !== 'HH12' && res.timeFormat !== 'HH24')) return;
      var next = res.timeFormat === 'HH12' ? '12h' : '24h';
      if (next === timeFormat) return;
      timeFormat = next;
      render();
    });
  }

  function startPolling() {
    stopPolling();
    loadTimeFormat();
    refresh();
    pollTimer = setInterval(refresh, POLL_MS);
  }

  function stopPolling() {
    if (pollTimer) clearInterval(pollTimer);
    pollTimer = null;
  }

  function save(doneText) {
    if (!hasPending()) return;
    var patch = pending;
    pending = {};
    saving = true;
    Luna.call(SERVICE + 'setConfig', { config: patch }, function (res) {
      saving = false;
      if (!onStatus(res)) {
        // Roll the UI back to what the service has.
        if (status) draft = status.configAvailable === false ? null : clone(status.config);
        render();
      } else {
        toast(doneText || 'Saved');
      }
    });
  }

  function setValue(key, value) {
    if (!draft) return;
    if (key === 'locationSource') {
      manualDraft = value === 'manual' && !draft.location;
      if (manualDraft) {
        draft.locationSource = value;
        renderSettings();
        toast('Pick a place to use Search');
        return;
      }
    }
    draft[key] = value;
    pending[key] = value;
    renderSettings();
    clearTimeout(saveTimer);
    saveTimer = setTimeout(save, SAVE_DELAY_MS);
  }

  // ---- controls ----------------------------------------------------------

  function parseValue(v) {
    return v === 'true' ? true : v === 'false' ? false : v;
  }

  function adjust(el, dir) {
    if (!draft) return;
    var key = el.getAttribute('data-key');
    if (el.classList.contains('seg')) {
      var values = Array.prototype.map.call(el.children, function (c) { return c.getAttribute('data-value'); });
      var idx = values.indexOf(String(draft[key]));
      var nextIdx = dir === 0 ? (idx + 1) % values.length : Math.min(Math.max(idx + dir, 0), values.length - 1);
      if (nextIdx !== idx) setValue(key, parseValue(values[nextIdx]));
      return;
    }
    var step = +el.getAttribute('data-step') * (dir === 0 ? 1 : dir);
    if (el.getAttribute('data-kind') === 'offset') {
      var v = Math.min(Math.max(draft[key] + step, +el.getAttribute('data-min')), +el.getAttribute('data-max'));
      if (v !== draft[key]) setValue(key, v);
    } else {
      var other = key === 'manualStart' ? draft.manualEnd : draft.manualStart;
      var s = Math.abs(step);
      // Snap to the step grid so ‹/› lands on round times; start and end must differ.
      var t = Math.round((parseTime(draft[key]) + step) / s) * s;
      if (formatTime(t) === other) t += step;
      setValue(key, formatTime(t));
    }
  }

  function setEyeComfort(enabled) {
    Luna.call(SERVICE + 'setEyeComfort', { enabled: enabled }, function (res) {
      if (onStatus(res)) toast('Eye Comfort Mode turned ' + (enabled ? 'on' : 'off') + ' until the next scheduled change');
    });
  }

  // ---- place search ------------------------------------------------------

  var SEARCH_DELAY_MS = 250;
  // Fits above the TV's on-screen keyboard.
  var SEARCH_LIMIT = 6;
  var searchOpen = false;
  var searchTimer = null;
  var searchSeq = 0;
  var searchQuery = '';
  var results = [];
  // Set when Enter is pressed before the results for the typed text have arrived.
  var focusFirstResult = false;
  var currentPlace = null; // the current place in the places list, looked up when the search screen opens
  var currentPlaceSeq = 0; // counts those lookups, so only the latest one's reply is used
  var regionNames = null;
  try {
    regionNames = new Intl.DisplayNames(['en'], { type: 'region' });
  } catch (e) { /* country codes are shown instead */ }

  function countryName(cc) {
    try {
      return (regionNames && regionNames.of(cc)) || cc;
    } catch (e) {
      return cc;
    }
  }

  /** "Oregon, United States", or just the country when the place has no region. */
  function placeArea(r) {
    return (r.region ? r.region + ', ' : '') + countryName(r.country);
  }

  // Folding, separators and query parsing match service/lib/places.js, so the app bolds the part
  // of a name the service matched.
  var EXTRA_FOLDS = { 'ł': 'l', 'ø': 'o', 'æ': 'ae', 'ß': 'ss', 'đ': 'd', 'œ': 'oe', 'þ': 'th', 'ı': 'i' };

  function fold(s) {
    return String(s).normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase()
      .replace(/[łøæßđœþı]/g, function (c) { return EXTRA_FOLDS[c]; });
  }

  /**
   * fold() plus, for each folded character, where it came from in `s`, so a match in the folded
   * text can be cut from the original. Folding can change the length ("ß" -> "ss", accents
   * stored as separate marks drop out), so the same index doesn't work for both.
   */
  function foldWithMap(s) {
    var key = '';
    var from = []; // index in `s` of the character each folded character came from
    s = String(s);
    for (var i = 0; i < s.length; i++) {
      var f = fold(s.charAt(i));
      for (var k = 0; k < f.length; k++) from.push(i);
      key += f;
    }
    return { key: key, from: from };
  }

  /** The original text of folded characters [at, at + len) in `s`, with the accent marks after it. */
  function originalSpan(s, map, at, len) {
    var start = map.from[at];
    var end = map.from[at + len - 1] + 1;
    while (end < s.length && /[̀-ͯ]/.test(s.charAt(end))) end++;
    return { start: start, end: end };
  }

  var WORD_SEPARATOR = /[\s\-'’.,()\/]/;

  /**
   * The texts the service tries as names, in its order (parseQuery in service/lib/places.js): the
   * whole query, then the part before the last comma, or else the query without its last words.
   */
  function queryNames(query) {
    var text = fold(query).trim();
    var names = [text];
    var comma = text.lastIndexOf(',');
    if (comma >= 0) {
      names.push(text.slice(0, comma).trim());
    } else {
      var words = text.split(/\s+/);
      for (var i = words.length - 1; i >= 1; i--) names.push(words.slice(0, i).join(' '));
    }
    return names.filter(function (n) { return n; });
  }

  /** Where `q` starts the folded name `key` or a later word in it, or -1. */
  function matchAt(key, q) {
    if (!q) return -1;
    if (key.lastIndexOf(q, 0) === 0) return 0;
    for (var i = key.indexOf(q, 1); i !== -1; i = key.indexOf(q, i + 1)) {
      if (WORD_SEPARATOR.test(key.charAt(i - 1))) return i;
    }
    return -1;
  }

  /** "Washington, D.C., US" -> "Washington, D.C." */
  function labelName(label) {
    var i = label.lastIndexOf(',');
    return i < 0 ? label : label.slice(0, i);
  }

  function people(n) {
    if (n >= 1e6) return (n / 1e6).toFixed(1).replace(/\.0$/, '') + 'M people';
    if (n >= 1000) return Math.round(n / 1000) + 'k people';
    return n ? n + ' people' : '';
  }

  function showSearchScreen(show) {
    searchOpen = show;
    document.querySelector('main').classList.toggle('hidden', show);
    $('search').classList.toggle('hidden', !show);
    document.querySelector('.main-hints').classList.toggle('hidden', show);
    document.querySelector('.search-hints').classList.toggle('hidden', !show);
    remeasureScrollText();
  }

  function openSearch() {
    if (!draft) return;
    searchQuery = '';
    results = [];
    $('searchInput').value = '';
    showSearchScreen(true);
    currentPlace = null;
    renderResults(null);
    lookUpCurrentPlace();
    Nav.focus($('searchInput'));
    $('searchInput').focus();
  }

  /**
   * Saved places and the timezone location only have a name, so this finds the current place in
   * the places list to show its region and population. It also loads the service's place index, so the first
   * letter typed isn't slow.
   */
  function lookUpCurrentPlace() {
    var loc = status && status.location;
    var label = hasCoords(loc) && loc.label ? loc.label : '';
    // A reply from an earlier opening of the screen, for the place that was current then, is ignored.
    var seq = ++currentPlaceSeq;
    // A bigger limit than a normal search, for small towns that share a name with bigger ones.
    Luna.call(SERVICE + 'searchPlaces', { query: label, limit: 50 }, function (res) {
      if (!res.returnValue || !searchOpen || seq !== currentPlaceSeq) return;
      // Compared like regionIn in the service: the timezone city "Sao Paulo" is "São Paulo" in the
      // places list, and "Ho Chi Minh" is "Ho Chi Minh City".
      var name = fold(labelName(label));
      var best = null;
      var bestDist = 0.5; // degrees; further away it's another place with the same name
      res.results.forEach(function (r) {
        // Longitude the short way round, so places either side of the 180° line are close.
        var dLon = Math.abs(r.longitude - loc.longitude);
        var d = Math.abs(r.latitude - loc.latitude) + (dLon > 180 ? 360 - dLon : dLon);
        var key = fold(r.name);
        if ((key === name || key.lastIndexOf(name + ' ', 0) === 0) && d < bestDist) {
          best = r;
          bestDist = d;
        }
      });
      if (!best) return;
      currentPlace = best;
      // While results are listed, the preview shows them; the current place appears once the box is cleared.
      if (!results.length) showPreview(null);
    });
  }

  function closeSearch() {
    clearTimeout(searchTimer);
    searchSeq++;
    focusFirstResult = false;
    $('searchInput').blur();
    showSearchScreen(false);
    Nav.focus($('placeBox'));
  }

  function runSearch() {
    clearTimeout(searchTimer);
    var query = $('searchInput').value;
    var seq = ++searchSeq;
    if (!query.trim()) {
      focusFirstResult = false;
      searchQuery = '';
      results = [];
      renderResults(null);
      return;
    }
    Luna.call(SERVICE + 'searchPlaces', { query: query, limit: SEARCH_LIMIT }, function (res) {
      if (seq !== searchSeq || !searchOpen) return;
      searchQuery = query;
      results = res.returnValue ? res.results : [];
      renderResults(res.returnValue ? null : res.errorText || 'Search failed');
      if (focusFirstResult) {
        focusFirstResult = false;
        if (results.length) Nav.focus(document.querySelector('.result'));
      }
    });
  }

  function renderResults(error) {
    var list = $('searchResults');
    // A newer search can arrive while a result is highlighted; the highlight stays on the same row.
    var focusedRow = document.querySelector('.result.focused');
    var focusedIndex = focusedRow ? +focusedRow.getAttribute('data-index') : -1;
    list.textContent = '';
    var names = queryNames(searchQuery);
    results.forEach(function (r, i) {
      var row = document.createElement('div');
      row.className = 'nav-row';
      var b = document.createElement('button');
      b.className = 'focusable result';
      b.setAttribute('data-action', 'pick');
      b.setAttribute('data-index', i);
      var name = document.createElement('span');
      var map = foldWithMap(r.name);
      var at = -1;
      var len = 0;
      for (var n = 0; n < names.length && at < 0; n++) {
        at = matchAt(map.key, names[n]);
        len = names[n].length;
      }
      if (at >= 0) {
        var span = originalSpan(r.name, map, at, len);
        name.appendChild(document.createTextNode(r.name.slice(0, span.start)));
        var bold = document.createElement('b');
        bold.textContent = r.name.slice(span.start, span.end);
        name.appendChild(bold);
        name.appendChild(document.createTextNode(r.name.slice(span.end)));
      } else {
        name.textContent = r.name;
      }
      var country = document.createElement('span');
      country.className = 'country marquee';
      country.textContent = placeArea(r);
      var meta = document.createElement('span');
      meta.className = 'meta';
      meta.textContent = r.latitude.toFixed(2) + ', ' + r.longitude.toFixed(2);
      b.appendChild(name);
      b.appendChild(country);
      b.appendChild(meta);
      row.appendChild(b);
      list.appendChild(row);
    });
    $('searchMessage').textContent = error
      || (searchQuery && !results.length ? 'No places match “' + searchQuery + '”' : '');
    if (focusedIndex < 0) {
      showPreview(results[0] || null);
    } else if (results.length) {
      Nav.focus(list.children[Math.min(focusedIndex, results.length - 1)].firstChild);
    } else {
      Nav.focus($('searchInput'));
      showPreview(null);
    }
  }

  /** Shows the highlighted place, or the current location when `r` is null. */
  function showPreview(r) {
    var today;
    if (r) {
      $('previewCaption').textContent = 'Highlighted';
      setScrollText($('previewName'), r.name + ', ' + placeArea(r));
      setScrollText($('previewDetail'), coordsText(r) + (r.population ? ' · ' + people(r.population) : ''));
      today = r.today;
    } else {
      var loc = status && status.location;
      $('previewCaption').textContent = 'Current place';
      setScrollText($('previewName'), currentPlace ? currentPlace.name + ', ' + placeArea(currentPlace)
        : hasCoords(loc) ? placeLines(loc).top : 'Not set');
      setScrollText($('previewDetail'), hasCoords(loc)
        ? coordsText(loc) + (currentPlace && currentPlace.population ? ' · ' + people(currentPlace.population) : '') : '');
      today = loc && loc.today;
    }
    today = today || {};
    var sunMode = !draft || draft.mode === 'sun';
    $('previewOnCaption').textContent = sunMode ? 'Tonight on' : 'Sunset';
    $('previewOffCaption').textContent = sunMode ? 'Tomorrow off' : 'Sunrise';
    var on = sunMode ? today.onAt : today.sunset;
    var off = sunMode ? today.offAt : today.sunrise;
    if (today.polar === 'night') on = off = 'Polar night';
    else if (today.polar === 'day') on = off = 'Midnight sun';
    $('previewOn').textContent = on ? displayTime(on) : '—';
    $('previewOff').textContent = off ? displayTime(off) : '—';
  }

  // Only the highlighted result's region and country scroll, so the list isn't all moving at once.
  var scrollingResult = null;

  function onNavFocus(el) {
    if (scrollingResult) {
      clearTimeout(scrollingResult.scrollTimer);
      scrollingResult.classList.remove('scrolling');
      scrollingResult.textContent = scrollingResult.getAttribute('data-text');
      scrollingResult = null;
    }
    if (!searchOpen || !el.classList.contains('result')) return;
    var area = el.querySelector('.country');
    area.setAttribute('data-text', area.textContent);
    marquee(area, area.textContent);
    scrollingResult = area;
    showPreview(results[+el.getAttribute('data-index')] || null);
  }

  function pick(i) {
    var r = results[i];
    if (!r || !draft) return;
    setValue('location', { latitude: r.latitude, longitude: r.longitude, label: r.label, region: r.region });
    setValue('locationSource', 'manual');
    manualDraft = false;
    clearTimeout(saveTimer);
    save('Location set to ' + r.name + (r.region ? ', ' + r.region : ''));
    // After the source is Search, so the Place box is showing to take focus.
    closeSearch();
  }

  $('searchInput').addEventListener('input', function () {
    clearTimeout(searchTimer);
    searchTimer = setTimeout(runSearch, SEARCH_DELAY_MS);
  }, false);

  // nav.js closes the keyboard on Enter; this then moves on to the first result.
  $('searchInput').addEventListener('keydown', function (e) {
    if (e.keyCode !== 13) return;
    var value = $('searchInput').value;
    if (value.trim() && value !== searchQuery) {
      focusFirstResult = true;
      runSearch();
    } else if (results.length) {
      setTimeout(function () { Nav.focus(document.querySelector('.result')); }, 0);
    }
  }, false);

  // Requests root for the service through Homebrew Channel, once per app launch, the
  // same way other homebrew apps do. Nothing is shown on the TV unless it fails.
  function elevate() {
    elevateState = 'running';
    Luna.call(HBCHANNEL_EXEC, { command: ELEVATE + ' ' + SERVICE_ID }, function (res) {
      var err = res.returnValue ? null : res.errorText || res.stderrString || 'exec failed';
      // elevate-service can fail on its final service rescan after it has already
      // patched the service, so restart and check before reporting a failure.
      Luna.call(SERVICE + 'restart', {}, function () {
        setTimeout(function () {
          Luna.call(SERVICE + 'getStatus', {}, function (st) {
            if (err && !(st.returnValue && st.elevated)) {
              elevateState = 'failed';
              elevateError = shorten(err);
            } else {
              elevateState = 'done';
            }
            onStatus(st, true);
          });
        }, 1500);
      });
    });
  }

  // First line only, so a stack trace from the exec doesn't fill the screen.
  function shorten(text) {
    var line = String(text).split('\n')[0].trim();
    return line.length > 120 ? line.slice(0, 117) + '…' : line;
  }

  function onClick(e) {
    var el = e.target;
    if (el.parentNode && el.parentNode.classList && el.parentNode.classList.contains('seg')) {
      setValue(el.parentNode.getAttribute('data-key'), parseValue(el.getAttribute('data-value')));
      return;
    }
    if (el.classList.contains('arrow')) {
      adjust(el.parentNode, +el.getAttribute('data-dir'));
      return;
    }
    // Buttons with text and icons inside: a click can land on a child.
    while (el && el !== document && !(el.getAttribute && el.getAttribute('data-action'))) el = el.parentNode;
    if (!el || el === document) return;
    switch (el.getAttribute('data-action')) {
      case 'toggle': if (status) setEyeComfort(status.eyeComfort.tv !== true); break;
      case 'open-search': openSearch(); break;
      case 'pick': pick(+el.getAttribute('data-index')); break;
    }
  }

  function onBack() {
    if (searchOpen) closeSearch();
    else exitApp();
  }

  function exitApp() {
    if (window.PalmSystem && window.PalmSystem.platformBack) window.PalmSystem.platformBack();
    else window.close();
  }

  function onVisibility() {
    if (document.hidden || document.webkitHidden) stopPolling();
    else startPolling();
  }

  Nav.init({ adjust: adjust, back: onBack, focus: onNavFocus });
  document.addEventListener('click', onClick, false);
  document.addEventListener('visibilitychange', onVisibility, false);
  document.addEventListener('webkitvisibilitychange', onVisibility, false);
  document.addEventListener('webOSRelaunch', startPolling, false);
  render();
  startPolling();
})();
