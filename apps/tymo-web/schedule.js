// Demo scheduler for /company-intake.html and the /meeting/<token> manage page.
//
// Progressive enhancement: without JavaScript the server renders the next open
// times as radio buttons inside the same form, and the manage page points to
// the calendar invite. The browser API is in docs/plans/demo-meeting-contracts.md §5.
(() => {
  'use strict';

  const slotsUrl = '/api/meetings/slots';
  const fallbackZone = 'America/Chicago';
  const commonZones = ['America/New_York', 'America/Chicago', 'America/Denver', 'America/Phoenix', 'America/Los_Angeles', 'America/Anchorage', 'Pacific/Honolulu'];
  const weekdayNames = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
  const takenWords = 'That time was just booked. Pick another.';
  const tokenPattern = /^\/meeting\/([A-Za-z0-9_-]{43})\/?$/;

  // ---- Small helpers -------------------------------------------------------

  /** Builds an element. `text` sets textContent, `on<event>` adds a listener, null and false skip. */
  function h(tag, attrs = {}, ...children) {
    const el = document.createElement(tag);
    for (const [key, value] of Object.entries(attrs)) {
      if (value === false || value == null) continue;
      if (key === 'class') el.className = value;
      else if (key === 'text') el.textContent = value;
      else if (key.startsWith('on')) el.addEventListener(key.slice(2), value);
      else el.setAttribute(key, value === true ? '' : String(value));
    }
    el.append(...children.flat().filter(child => child != null && child !== false));
    return el;
  }

  function capitalize(text) {
    return text.charAt(0).toUpperCase() + text.slice(1);
  }

  function uuid() {
    if (globalThis.crypto?.randomUUID) return crypto.randomUUID();
    const bytes = crypto.getRandomValues(new Uint8Array(16));
    bytes[6] = (bytes[6] & 15) | 64;
    bytes[8] = (bytes[8] & 63) | 128;
    const hex = Array.from(bytes, byte => byte.toString(16).padStart(2, '0')).join('');
    return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
  }

  function timeoutSignal(ms) {
    if (typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function') return AbortSignal.timeout(ms);
    const controller = new AbortController();
    setTimeout(() => controller.abort(), ms);
    return controller.signal;
  }

  /** Fetches JSON with a 15 second timeout. Rejects only when the request never completes. */
  async function requestJSON(url, { method = 'GET', body } = {}) {
    const response = await fetch(url, {
      method, body, credentials: 'same-origin', headers: { Accept: 'application/json' }, signal: timeoutSignal(15000),
    });
    let data = null;
    try {
      data = await response.json();
    } catch {
      // A proxy error page or an empty body: the status code still tells us what happened.
    }
    return { status: response.status, ok: response.ok, data };
  }

  function serverWords(data) {
    return data && typeof data.message === 'string' && data.message.trim() ? data.message.trim() : '';
  }

  function httpsUrl(value) {
    try {
      const url = new URL(value);
      return url.protocol === 'https:' ? url : null;
    } catch {
      return null;
    }
  }

  /** One polite live region per page section, for changes that move no focus. */
  function makeAnnouncer(container) {
    const region = h('p', { class: 'sr-only', role: 'status', 'aria-live': 'polite', 'aria-atomic': 'true' });
    container.append(region);
    let timer;
    return text => {
      clearTimeout(timer);
      region.textContent = '';
      // A short gap makes screen readers repeat a message that hasn't changed.
      timer = setTimeout(() => { region.textContent = text; }, 60);
    };
  }

  function scrollToTop(el) {
    if (el.getBoundingClientRect().top < 0) el.scrollIntoView({ block: 'start' });
  }

  function reveal(el) {
    el.classList.remove('is-entering');
    void el.offsetWidth; // restart the animation
    el.classList.add('is-entering');
    el.addEventListener('animationend', () => el.classList.remove('is-entering'), { once: true });
  }

  // ---- Dates and time zones ------------------------------------------------
  // Calendar dates are "YYYY-MM-DD" strings handled as UTC midnights, so no
  // device time zone leaks into the grid. Instants are ISO strings shown in a
  // chosen IANA zone through Intl.

  function validZone(zone) {
    if (typeof zone !== 'string' || !zone) return false;
    try {
      new Intl.DateTimeFormat('en-US', { timeZone: zone });
      return true;
    } catch {
      return false;
    }
  }

  function deviceZone() {
    try {
      const zone = Intl.DateTimeFormat().resolvedOptions().timeZone;
      return validZone(zone) ? zone : null;
    } catch {
      return null;
    }
  }

  const formatters = new Map();
  function formatter(key, options) {
    let format = formatters.get(key);
    if (!format) {
      format = new Intl.DateTimeFormat('en-US', options);
      formatters.set(key, format);
    }
    return format;
  }

  function dateIn(iso, zone) {
    const parts = {};
    const format = formatter(`date|${zone}`, { timeZone: zone, year: 'numeric', month: '2-digit', day: '2-digit' });
    for (const part of format.formatToParts(new Date(iso))) parts[part.type] = part.value;
    return `${parts.year}-${parts.month}-${parts.day}`;
  }

  const timeIn = (iso, zone) => formatter(`time|${zone}`, { timeZone: zone, hour: 'numeric', minute: '2-digit' }).format(new Date(iso));

  function zonePart(zone, style, iso) {
    try {
      const format = formatter(`zone|${style}|${zone}`, { timeZone: zone, timeZoneName: style });
      return format.formatToParts(iso ? new Date(iso) : new Date()).find(part => part.type === 'timeZoneName')?.value || '';
    } catch {
      return '';
    }
  }

  /** "Central Time", from the browser's own zone names. */
  function zoneName(zone) {
    return zonePart(zone, 'longGeneric') || zonePart(zone, 'long') || zone.split('/').pop().replace(/_/g, ' ');
  }

  /** "CT" where a short generic name exists, else "GMT+5:30" style. */
  function zoneShort(zone, iso) {
    const generic = zonePart(zone, 'shortGeneric', iso);
    return /^[A-Z]{1,5}$/.test(generic) ? generic : zonePart(zone, 'short', iso) || zone;
  }

  function zoneCity(zone) {
    return zone.split('/').pop().replace(/_/g, ' ');
  }

  const utc = date => {
    const [year, month, day] = date.split('-').map(Number);
    return new Date(Date.UTC(year, month - 1, day));
  };
  const isoDate = value => value.toISOString().slice(0, 10);
  const addDays = (date, count) => {
    const value = utc(date);
    value.setUTCDate(value.getUTCDate() + count);
    return isoDate(value);
  };
  const daysBetween = (from, to) => Math.round((utc(to) - utc(from)) / 86400000);
  const weekday = date => utc(date).getUTCDay();
  const monthOf = date => date.slice(0, 7);
  const addMonths = (month, count) => {
    const [year, number] = month.split('-').map(Number);
    return isoDate(new Date(Date.UTC(year, number - 1 + count, 1))).slice(0, 7);
  };
  const monthLength = month => {
    const [year, number] = month.split('-').map(Number);
    return new Date(Date.UTC(year, number, 0)).getUTCDate();
  };
  const isDate = value => typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value);

  /** "Monday, December 7" */
  const dayLong = date => formatter('dayLong', { timeZone: 'UTC', weekday: 'long', month: 'long', day: 'numeric' }).format(utc(date));
  /** "Mon, Dec 7" */
  const dayShort = date => formatter('dayShort', { timeZone: 'UTC', weekday: 'short', month: 'short', day: 'numeric' }).format(utc(date));
  /** "Dec 7" */
  const monthDay = date => formatter('monthDay', { timeZone: 'UTC', month: 'short', day: 'numeric' }).format(utc(date));
  /** "Mon" */
  const weekdayShort = date => formatter('weekdayShort', { timeZone: 'UTC', weekday: 'short' }).format(utc(date));
  const monthName = month => formatter('monthName', { timeZone: 'UTC', month: 'long' }).format(utc(`${month}-01`));

  /** "Monday, December 7 at 12:30 PM Central Time" */
  function slotWords(iso, zone) {
    return `${dayLong(dateIn(iso, zone))} at ${timeIn(iso, zone)} ${zoneName(zone)}`;
  }

  /** The calendar chip: { day: "Mon", time: "Dec 7 · 12:30 PM CT" }. */
  function chipWords(iso, zone) {
    const date = dateIn(iso, zone);
    return { day: weekdayShort(date), time: `${monthDay(date)} · ${timeIn(iso, zone)} ${zoneShort(zone, iso)}` };
  }

  /** "30 minutes", from a booking's start and end. */
  function lengthWords(startsAt, endsAt) {
    const minutes = Math.round((Date.parse(endsAt) - Date.parse(startsAt)) / 60000);
    return Number.isFinite(minutes) && minutes > 0 ? `${minutes} minutes` : '30 minutes';
  }

  /**
   * Fills a booked demo's details list (With, When, Length). The host's name
   * arrives only with a booking; without one the With row stays hidden.
   */
  function fillFacts(root, prefix, meeting, zone) {
    const host = typeof meeting.hostName === 'string' ? meeting.hostName.trim() : '';
    const hostEl = root.querySelector(`[data-${prefix}-host]`);
    hostEl.textContent = host;
    hostEl.closest('[data-fact="host"]').hidden = !host;
    root.querySelector(`[data-${prefix}-when]`).textContent = slotWords(meeting.startsAt, zone);
    root.querySelector(`[data-${prefix}-length]`).textContent = lengthWords(meeting.startsAt, meeting.endsAt);
  }

  function countWords(count) {
    if (!count) return 'no times';
    return count === 1 ? '1 time open' : `${count} times open`;
  }

  // ---- The picker: month calendar, open times, time zone -------------------

  let pickerCount = 0;

  class SlotsError extends Error {}

  /**
   * Renders the time picker into `root`. Used for booking (step 01) and for
   * rescheduling on the manage page.
   */
  function createPicker(root, { zone: startZone, announce, onConfirm, onLoad, confirmText = 'Confirm', barLabel = 'Your time' }) {
    const id = `pick-${++pickerCount}`;
    const device = deviceZone();
    const state = {
      hostZone: null, zone: validZone(startZone) ? startZone : device,
      firstDate: null, lastDate: null, minDate: null, maxDate: null,
      hostDays: new Map(), loaded: new Set(), byDay: new Map(),
      month: null, day: null, focusDate: null, slot: null, busy: false,
    };

    const monthTitle = h('h2', { class: 'month-name', id: `${id}-month` });
    const prev = h('button', { type: 'button', class: 'round-button', 'aria-label': 'Previous month', onclick: () => stepMonth(-1) },
      h('span', { 'aria-hidden': 'true', text: '‹' }));
    const next = h('button', { type: 'button', class: 'round-button', 'aria-label': 'Next month', onclick: () => stepMonth(1) },
      h('span', { 'aria-hidden': 'true', text: '›' }));
    const grid = h('div', { class: 'cal', role: 'grid', 'aria-labelledby': `${id}-month`, onkeydown: onGridKey, onclick: onGridClick });
    const zoneWords = h('p', { class: 'tz-words' });
    const zoneSelect = h('select', { id: `${id}-zone-select`, onchange: () => setZone(zoneSelect.value) });
    const zoneBox = h('div', { class: 'tz-pick', id: `${id}-zone`, hidden: true },
      h('label', { for: `${id}-zone-select`, text: 'Show times in' }), zoneSelect);
    const zoneToggle = h('button', {
      type: 'button', class: 'text-button', 'aria-expanded': 'false', 'aria-controls': `${id}-zone`, onclick: toggleZone,
    }, 'Change', h('span', { class: 'sr-only', text: ' time zone' }));
    const dayTitle = h('h3', { class: 'slots-day', id: `${id}-day` });
    const openCount = h('span', { class: 'open-count' });
    const slotList = h('div', {
      class: 'slots', role: 'radiogroup', 'aria-labelledby': `${id}-day`, onchange: onSlotChange, onkeydown: onSlotKey, onclick: onSlotClick,
    });
    const barTime = h('strong');
    const barButton = h('button', { type: 'button', class: 'intake-submit bar-button', onclick: confirm },
      confirmText, h('span', { 'aria-hidden': 'true', text: '→' }));
    const bar = h('div', { class: 'pick-bar', hidden: true },
      h('p', {}, h('span', { class: 'pick-bar-label', text: barLabel }), barTime), barButton);
    const note = h('div', { class: 'pick-note', hidden: true });
    const body = h('div', { class: 'pick', hidden: true },
      h('div', { class: 'pick-cal' },
        h('div', { class: 'month' }, monthTitle, h('div', { class: 'month-nav' }, prev, next)),
        grid,
        h('div', { class: 'tz' }, zoneWords, zoneToggle),
        zoneBox),
      h('div', { class: 'pick-slots' },
        h('div', { class: 'slots-head' }, dayTitle, openCount),
        slotList));
    root.replaceChildren(note, body, bar);

    // -- Loading

    async function fetchRange(from, days) {
      const query = from ? `?from=${from}&days=${days}` : '';
      let result;
      try {
        result = await requestJSON(slotsUrl + query);
      } catch {
        throw new SlotsError('We couldn’t load open times. Check your connection, then try again.');
      }
      const { ok, data } = result;
      if (!ok || !data?.ok || !Array.isArray(data.days) || !isDate(data.firstDate) || !isDate(data.lastDate)) {
        throw new SlotsError(serverWords(data) || 'We couldn’t load open times right now. Please try again in a minute.');
      }
      if (!state.hostZone) {
        state.hostZone = validZone(data.timeZone) ? data.timeZone : fallbackZone;
        if (!state.zone) state.zone = state.hostZone;
        renderZone();
      }
      state.firstDate = data.firstDate;
      state.lastDate = data.lastDate;
      for (const day of data.days) {
        if (!isDate(day?.date)) continue;
        const slots = Array.isArray(day.slots) ? day.slots.filter(iso => typeof iso === 'string' && !Number.isNaN(Date.parse(iso))) : [];
        state.hostDays.set(day.date, slots);
        state.loaded.add(day.date);
      }
      // Every requested day counts as loaded, even if the server clipped it.
      if (from) for (let i = 0; i < days; i++) state.loaded.add(addDays(from, i));
      onLoad?.(data);
    }

    function missingBetween(from, to) {
      const missing = [];
      if (!state.firstDate) return missing;
      const start = from < state.firstDate ? state.firstDate : from;
      const end = to > state.lastDate ? state.lastDate : to;
      for (let date = start; date <= end; date = addDays(date, 1)) if (!state.loaded.has(date)) missing.push(date);
      return missing;
    }

    async function loadBetween(from, to) {
      let missing = missingBetween(from, to);
      while (missing.length) {
        const first = missing[0];
        await fetchRange(first, Math.min(42, daysBetween(first, missing[missing.length - 1]) + 1));
        missing = missingBetween(from, to);
      }
    }

    /** Groups the host's days into days in the visitor's zone. */
    function regroup() {
      const byDay = new Map();
      for (const slots of state.hostDays.values()) {
        for (const iso of slots) {
          const date = dateIn(iso, state.zone);
          if (!byDay.has(date)) byDay.set(date, []);
          byDay.get(date).push(iso);
        }
      }
      for (const slots of byDay.values()) slots.sort((a, b) => Date.parse(a) - Date.parse(b));
      state.byDay = byDay;
      const dates = [...byDay.keys()].sort();
      state.minDate = dates.length && dates[0] < state.firstDate ? dates[0] : state.firstDate;
      state.maxDate = dates.length && dates[dates.length - 1] > state.lastDate ? dates[dates.length - 1] : state.lastDate;
    }

    const slotsOn = date => (date && state.byDay.get(date)) || [];
    const firstOpen = () => [...state.byDay.keys()].sort().find(date => slotsOn(date).length) || null;

    async function load({ keepDay = false } = {}) {
      const keep = keepDay ? state.day : null;
      state.slot = null;
      state.hostDays = new Map();
      state.loaded = new Set();
      showNote('Loading open times…');
      try {
        await fetchRange('', 0);
        regroup();
        let first = firstOpen();
        while (!first) {
          const gap = missingBetween(state.firstDate, state.lastDate)[0];
          if (!gap) break;
          await fetchRange(gap, Math.min(42, daysBetween(gap, state.lastDate) + 1));
          regroup();
          first = firstOpen();
        }
        if (!first) {
          const days = daysBetween(state.firstDate, state.lastDate) + 1;
          showNote(`Every time in the next ${days} days is taken. New times open each day, so please check back soon.`, 'Check again');
          return;
        }
        state.day = slotsOn(keep).length ? keep : first;
        state.focusDate = state.day;
        note.hidden = true;
        body.hidden = false;
        await showMonth(monthOf(state.day));
        renderSlots();
      } catch (error) {
        showNote(error instanceof SlotsError ? error.message : 'We couldn’t load open times. Please try again.', 'Try again');
      }
    }

    function showNote(text, retryText) {
      note.replaceChildren(
        h('p', { text }),
        retryText ? h('button', { type: 'button', class: 'ghost-button', onclick: () => load({ keepDay: true }), text: retryText }) : null,
      );
      note.hidden = false;
      body.hidden = true;
      bar.hidden = true;
      if (retryText) announce(text);
    }

    // -- Month and calendar grid

    function clampMonth(month) {
      if (month < monthOf(state.minDate)) return monthOf(state.minDate);
      if (month > monthOf(state.maxDate)) return monthOf(state.maxDate);
      return month;
    }

    async function showMonth(month, { focus = false } = {}) {
      month = clampMonth(month);
      state.month = month;
      renderMonth();
      const from = addDays(`${month}-01`, -1);
      const to = addDays(`${month}-${String(monthLength(month)).padStart(2, '0')}`, 1);
      if (missingBetween(from, to).length) {
        body.classList.add('is-loading');
        grid.setAttribute('aria-busy', 'true');
        try {
          await loadBetween(from, to);
          regroup();
        } catch (error) {
          showNote(error instanceof SlotsError ? error.message : 'We couldn’t load open times. Please try again.', 'Try again');
          return;
        } finally {
          body.classList.remove('is-loading');
          grid.removeAttribute('aria-busy');
        }
        if (state.month !== month) return;
        renderMonth();
      }
      if (focus) focusCell();
    }

    function stepMonth(count) {
      const month = clampMonth(addMonths(state.month, count));
      if (month === state.month) return;
      const inMonth = [...state.byDay.keys()].sort().find(date => monthOf(date) === month && slotsOn(date).length);
      state.focusDate = inMonth || `${month}-01`;
      showMonth(month).then(() => announce(`${monthName(month)} ${month.slice(0, 4)}. ${capitalize(openDaysWords(month))}.`));
    }

    function openDaysWords(month) {
      const open = [...state.byDay.keys()].filter(date => monthOf(date) === month && slotsOn(date).length).length;
      if (!open) return 'no open days';
      return open === 1 ? '1 day with open times' : `${open} days with open times`;
    }

    function tabStop() {
      const inMonth = date => date && monthOf(date) === state.month;
      if (inMonth(state.focusDate)) return state.focusDate;
      if (inMonth(state.day)) return state.day;
      return [...state.byDay.keys()].sort().find(date => inMonth(date) && slotsOn(date).length) || `${state.month}-01`;
    }

    function renderMonth() {
      const month = state.month;
      monthTitle.replaceChildren(`${monthName(month)} `, h('em', { text: month.slice(0, 4) }));
      prev.disabled = month <= monthOf(state.minDate);
      next.disabled = month >= monthOf(state.maxDate);
      const today = dateIn(new Date().toISOString(), state.zone);
      const stop = tabStop();
      const head = h('div', { role: 'row', class: 'cal-row cal-head' }, weekdayNames.map(name =>
        h('div', { role: 'columnheader', class: 'dow' },
          h('span', { 'aria-hidden': 'true', text: name.charAt(0) }), h('span', { class: 'sr-only', text: name }))));
      const cells = [];
      const first = `${month}-01`;
      for (let i = 0; i < weekday(first); i++) cells.push(h('div', { role: 'gridcell', class: 'cal-blank' }));
      for (let day = 1; day <= monthLength(month); day++) {
        const date = `${month}-${String(day).padStart(2, '0')}`;
        const count = slotsOn(date).length;
        const classes = ['day'];
        if (count) classes.push('is-open');
        if (date === today) classes.push('is-today');
        cells.push(h('button', {
          type: 'button', role: 'gridcell', class: classes.join(' '), 'data-date': date,
          tabindex: date === stop ? '0' : '-1',
          'aria-selected': String(date === state.day),
          'aria-disabled': count ? null : 'true',
          'aria-current': date === today ? 'date' : null,
          'aria-label': `${dayLong(date)}${date === today ? ', today' : ''}, ${countWords(count)}`,
        }, String(day)));
      }
      while (cells.length % 7) cells.push(h('div', { role: 'gridcell', class: 'cal-blank' }));
      const rows = [head];
      for (let i = 0; i < cells.length; i += 7) rows.push(h('div', { role: 'row', class: 'cal-row' }, cells.slice(i, i + 7)));
      grid.replaceChildren(...rows);
    }

    function focusCell() {
      grid.querySelector('[tabindex="0"]')?.focus();
    }

    function moveFocus(target) {
      const low = `${monthOf(state.minDate)}-01`;
      const high = `${monthOf(state.maxDate)}-${String(monthLength(monthOf(state.maxDate))).padStart(2, '0')}`;
      if (target < low) target = low;
      if (target > high) target = high;
      state.focusDate = target;
      if (monthOf(target) !== state.month) {
        showMonth(monthOf(target), { focus: true });
        return;
      }
      for (const cell of grid.querySelectorAll('[data-date]')) cell.tabIndex = cell.dataset.date === target ? 0 : -1;
      focusCell();
    }

    function sameDayInMonth(date, count) {
      const month = addMonths(monthOf(date), count);
      const day = Math.min(Number(date.slice(8)), monthLength(month));
      return `${month}-${String(day).padStart(2, '0')}`;
    }

    function onGridKey(event) {
      const cell = event.target.closest('[data-date]');
      if (!cell) return;
      const date = cell.dataset.date;
      const moves = {
        ArrowLeft: () => addDays(date, -1),
        ArrowRight: () => addDays(date, 1),
        ArrowUp: () => addDays(date, -7),
        ArrowDown: () => addDays(date, 7),
        Home: () => addDays(date, -weekday(date)),
        End: () => addDays(date, 6 - weekday(date)),
        PageUp: () => sameDayInMonth(date, -1),
        PageDown: () => sameDayInMonth(date, 1),
      };
      if (!moves[event.key]) return;
      event.preventDefault();
      moveFocus(moves[event.key]());
    }

    function onGridClick(event) {
      const cell = event.target.closest('[data-date]');
      if (!cell) return;
      const date = cell.dataset.date;
      state.focusDate = date;
      if (!slotsOn(date).length) {
        announce(`No open times on ${dayLong(date)}.`);
        return;
      }
      pickDay(date);
    }

    function pickDay(date) {
      if (date !== state.day) state.slot = null;
      state.day = date;
      state.focusDate = date;
      for (const cell of grid.querySelectorAll('[data-date]')) {
        cell.setAttribute('aria-selected', String(cell.dataset.date === date));
        cell.tabIndex = cell.dataset.date === date ? 0 : -1;
      }
      renderSlots();
      announce(`${capitalize(countWords(slotsOn(date).length))} on ${dayLong(date)}.`);
    }

    // -- Open times

    function renderSlots() {
      const date = state.day;
      const slots = slotsOn(date);
      dayTitle.textContent = date ? dayLong(date) : 'Pick a day';
      openCount.textContent = capitalize(countWords(slots.length));
      openCount.classList.toggle('is-none', !slots.length);
      slotList.replaceChildren(...slots.map(iso => {
        const label = timeIn(iso, state.zone);
        const input = h('input', { type: 'radio', name: `${id}-slot`, value: iso, class: 'sr-only', form: `${id}-none` });
        input.checked = iso === state.slot;
        return h('div', { class: iso === state.slot ? 'slot is-chosen' : 'slot' },
          h('label', { class: 'slot-time' }, input, h('span', { text: label })),
          h('button', { type: 'button', class: 'slot-go', 'data-go': iso, 'aria-label': `${confirmText} ${label}`, disabled: state.busy },
            confirmText, h('span', { 'aria-hidden': 'true', text: '→' })));
      }));
      if (!slots.length) slotList.append(h('p', { class: 'slots-empty', text: 'No open times on this day. Pick a day with a dot under it.' }));
      renderBar();
    }

    function chooseSlot(iso) {
      state.slot = iso;
      for (const row of slotList.querySelectorAll('.slot')) {
        const input = row.querySelector('input');
        row.classList.toggle('is-chosen', input.value === iso);
        if (input.value === iso) input.checked = true;
      }
      renderBar();
    }

    function onSlotChange(event) {
      if (event.target.matches('input[type="radio"]')) chooseSlot(event.target.value);
    }

    function onSlotKey(event) {
      if (event.key !== 'Enter' || !event.target.matches('input[type="radio"]')) return;
      event.preventDefault();
      chooseSlot(event.target.value);
      confirm();
    }

    function onSlotClick(event) {
      const go = event.target.closest('[data-go]');
      if (!go) return;
      chooseSlot(go.dataset.go);
      confirm();
    }

    function renderBar() {
      bar.hidden = !state.slot;
      if (!state.slot) return;
      barTime.textContent = `${dayShort(dateIn(state.slot, state.zone))} · ${timeIn(state.slot, state.zone)}`;
      barButton.setAttribute('aria-label', `${confirmText} ${slotWords(state.slot, state.zone)}`);
      barButton.disabled = state.busy;
    }

    function confirm() {
      if (!state.slot || state.busy) return;
      onConfirm({ iso: state.slot, zone: state.zone });
    }

    // -- Time zone

    function renderZone() {
      zoneWords.replaceChildren('Times in ', h('strong', { text: zoneName(state.zone) }));
      const zones = [...commonZones];
      for (const zone of [device, state.hostZone, state.zone]) if (validZone(zone) && !zones.includes(zone)) zones.push(zone);
      zoneSelect.replaceChildren(...zones.map(zone => h('option', {
        value: zone, text: `${zoneName(zone)} (${zoneCity(zone)})${zone === device ? ', this device' : ''}`,
      })));
      zoneSelect.value = state.zone;
    }

    function toggleZone() {
      const open = zoneBox.hidden;
      zoneBox.hidden = !open;
      zoneToggle.setAttribute('aria-expanded', String(open));
      if (open) zoneSelect.focus();
    }

    function setZone(zone) {
      if (!validZone(zone) || zone === state.zone) return;
      state.zone = zone;
      renderZone();
      if (!state.firstDate) return;
      regroup();
      if (state.slot) state.day = dateIn(state.slot, zone);
      else if (!slotsOn(state.day).length) state.day = firstOpen();
      state.focusDate = state.day;
      if (state.day) showMonth(monthOf(state.day));
      renderSlots();
      announce(`Times now in ${zoneName(zone)}.`);
    }

    return {
      start: () => load(),
      refresh: () => load({ keepDay: true }),
      get zone() { return state.zone; },
      selection: () => (state.slot ? { iso: state.slot, zone: state.zone } : null),
      focus() {
        const target = slotList.querySelector('input:checked') || grid.querySelector('[tabindex="0"]') || note.querySelector('button');
        target?.focus();
      },
      setBusy(busy) {
        state.busy = busy;
        for (const button of slotList.querySelectorAll('.slot-go')) button.disabled = busy;
        barButton.disabled = busy;
      },
    };
  }

  // ---- /company-intake.html: 01 Time, 02 Details, 03 Confirmed --------------

  function initBooking(form) {
    const slip = form.closest('.slip');
    const status = form.querySelector('[data-meeting-status]');
    const slotInput = form.querySelector('[data-slot-start]');
    const zoneInput = form.querySelector('[data-time-zone]');
    const chosen = form.querySelector('[data-chosen]');
    const chosenTime = form.querySelector('[data-chosen-time]');
    const button = form.querySelector('[data-book]');
    const panes = {
      time: form.querySelector('[data-pane="time"]'),
      details: form.querySelector('[data-pane="details"]'),
      done: slip.querySelector('[data-pane="done"]'),
    };
    const order = ['time', 'details', 'done'];
    const announce = makeAnnouncer(slip);
    const pickerRoot = form.querySelector('[data-picker]');

    // The no-JavaScript fallback sends its own slot_start and time_zone; with
    // JavaScript on, these hidden inputs carry the picker's choice instead.
    slotInput.disabled = false;
    zoneInput.disabled = false;
    pickerRoot.hidden = false;
    chosen.hidden = false;

    let requestId = form.querySelector('input[name="_request_id"]');
    if (!requestId) {
      requestId = h('input', { type: 'hidden', name: '_request_id' });
      form.prepend(requestId);
    }
    if (!requestId.value) requestId.value = uuid();

    const picker = createPicker(pickerRoot, { announce, onConfirm: toDetails });

    function setStatus(text) {
      status.textContent = text;
      status.hidden = !text;
    }

    function show(step, { animate = true } = {}) {
      const current = order.indexOf(step);
      slip.dataset.step = step;
      form.hidden = step === 'done';
      panes.time.hidden = step !== 'time';
      panes.details.hidden = step !== 'details';
      panes.done.hidden = step !== 'done';
      for (const item of slip.querySelectorAll('.steps [data-step]')) {
        const index = order.indexOf(item.dataset.step);
        if (index === current) item.setAttribute('aria-current', 'step');
        else item.removeAttribute('aria-current');
        item.classList.toggle('is-done', index < current);
        item.querySelector('[data-step-state]').textContent = index < current ? ', done' : '';
      }
      if (animate) reveal(panes[step]);
    }

    function toDetails({ iso, zone }) {
      chosenTime.textContent = slotWords(iso, zone);
      setStatus('');
      show('details');
      chosen.focus({ preventScroll: true });
      scrollToTop(slip);
    }

    form.querySelector('[data-change-time]').addEventListener('click', () => {
      show('time');
      picker.focus();
      scrollToTop(slip);
    });

    function finish() {
      sending = false;
      button.disabled = false;
      button.removeAttribute('aria-busy');
    }

    function booked(meeting, choice, email) {
      const zone = validZone(choice.zone) ? choice.zone : picker.zone;
      const chip = chipWords(meeting.startsAt, zone);
      slip.querySelector('[data-done-day]').textContent = chip.day;
      slip.querySelector('[data-done-time]').textContent = chip.time;
      fillFacts(slip, 'done', meeting, zone);
      const meet = slip.querySelector('[data-done-meet]');
      const meetUrl = httpsUrl(meeting.meetUrl);
      if (meetUrl) {
        meet.href = meetUrl.href;
        meet.textContent = `${meetUrl.host}${meetUrl.pathname}`;
      } else {
        meet.removeAttribute('href');
        meet.textContent = 'The link is in your calendar invite';
      }
      const manage = slip.querySelector('[data-done-manage]');
      if (typeof meeting.manageUrl === 'string' && meeting.manageUrl.startsWith('/meeting/')) manage.href = meeting.manageUrl;
      else manage.hidden = true;
      slip.querySelector('[data-done-note]').textContent = email
        ? `Google Calendar emailed the invite to ${email}. It has the same Meet link.`
        : 'Google Calendar emailed you the invite. It has the same Meet link.';
      form.reset();
      show('done');
      slip.querySelector('[data-done-title]').focus({ preventScroll: true });
      scrollToTop(slip);
      announce(`Booked for ${slotWords(meeting.startsAt, zone)}.`);
      if (location.search) history.replaceState(null, '', location.pathname + location.hash);
    }

    function failureWords(code, data) {
      const words = serverWords(data);
      if (code === 400) return words || 'Check your answers and try again.';
      if (code === 429) return words || 'Too many tries in a short time. Please wait a few minutes, then try again.';
      if (code === 503) return words || 'The calendar isn’t answering right now. Your answers are still here. Please try again in a minute.';
      return 'We couldn’t confirm your booking. Your answers are still here. Please try again.';
    }

    let sending = false;
    form.addEventListener('submit', async event => {
      event.preventDefault();
      if (slip.dataset.step !== 'details' || sending) return;
      const choice = picker.selection();
      if (!choice) {
        show('time');
        setStatus('Pick a time first.');
        picker.focus();
        return;
      }
      slotInput.value = choice.iso;
      zoneInput.value = choice.zone;
      const data = new FormData(form);
      sending = true;
      button.disabled = true;
      button.setAttribute('aria-busy', 'true');
      setStatus('Booking your demo…');

      let result;
      try {
        result = await requestJSON(form.action, { method: 'POST', body: data });
      } catch {
        // The same _request_id is sent again, so a retry can't book twice.
        setStatus('We couldn’t confirm your booking. Your answers are still here. Please try again.');
        finish();
        return;
      }
      const { status: code, ok, data: body } = result;
      if (ok && body?.ok && body.meeting?.startsAt) {
        finish();
        booked(body.meeting, choice, String(data.get('email') || '').trim());
        return;
      }
      finish();
      if (code === 409) {
        requestId.value = uuid();
        show('time');
        setStatus(serverWords(body) || takenWords);
        await picker.refresh();
        picker.focus();
        return;
      }
      if (code === 503) requestId.value = uuid();
      setStatus(failureWords(code, body));
    });

    show('time', { animate: false });
    picker.start();
  }

  // ---- /meeting/<token>: see, reschedule or cancel ------------------------

  function initManage(main) {
    const slip = main.querySelector('#manage');
    const find = selector => slip.querySelector(selector);
    const status = find('[data-manage-status]');
    const loading = find('[data-manage-loading]');
    const panes = {
      view: find('[data-manage-view]'),
      cancel: find('[data-manage-cancel]'),
      move: find('[data-manage-move]'),
      missing: find('[data-manage-missing]'),
      error: find('[data-manage-error]'),
    };
    const announce = makeAnnouncer(slip);
    const token = tokenPattern.exec(location.pathname)?.[1] || null;
    let justBooked = new URLSearchParams(location.search).get('booked') === '1';
    const endpoint = token ? `/api/meetings/${token}` : null;
    let meeting = null;
    let zone = deviceZone() || fallbackZone;
    let picker = null;
    let busy = false;

    function setStatus(text) {
      status.textContent = text;
      status.hidden = !text;
    }

    function showPane(name, { focus = true } = {}) {
      loading.hidden = true;
      for (const [key, pane] of Object.entries(panes)) pane.hidden = key !== name;
      reveal(panes[name]);
      if (focus) {
        panes[name].querySelector('[tabindex="-1"]')?.focus({ preventScroll: true });
        scrollToTop(slip);
      }
    }

    function setTitle(el, plain, emphasis) {
      el.replaceChildren(`${plain} `, h('em', { text: emphasis }));
    }

    function render() {
      const { startsAt, endsAt, status: state, meetUrl } = meeting;
      const ended = Date.parse(endsAt) < Date.now();
      const live = (state === 'booked' || state === 'holding') && !ended;
      const chip = chipWords(startsAt, zone);
      find('[data-view-day]').textContent = chip.day;
      find('[data-view-time]').textContent = chip.time;
      find('.meet-chip').classList.toggle('is-off', !live);
      fillFacts(slip, 'view', meeting, zone);
      find('[data-view-facts]').hidden = !live;

      const title = find('[data-view-title]');
      const words = {
        cancelled: ['Cancelled', 'Cancelled', ['Demo', 'cancelled.'], 'Google Calendar emailed the cancellation. Pick a new time whenever it suits you.'],
        failed: ['Not booked', 'Not booked', ['This booking', 'didn’t go through.'], 'Nothing was added to your calendar. Pick a time again and we’ll book it.'],
        ended: ['Finished', 'Finished', ['This demo', 'has ended.'], 'Thanks for your time. Want to talk again? Book a new time.'],
        holding: ['Being confirmed', 'Being confirmed', ['Your demo is', 'almost booked.'], 'Google Calendar is sending the invite now. Reload this page in a minute to see the Meet link.'],
        booked: ['Booked', 'On the schedule', justBooked ? ['You’re on', 'the schedule.'] : ['Your demo is', 'booked.'],
          justBooked ? 'Google Calendar emailed you the invite. It has the same Meet link.'
            : 'The invite in your calendar has the same Meet link. If you move or cancel here, Google Calendar emails everyone the update.'],
      };
      const key = ended && (state === 'booked' || state === 'holding') ? 'ended' : words[state] ? state : 'failed';
      const [kicker, chipState, heading, noteText] = words[key];
      find('[data-view-kicker]').textContent = kicker;
      find('[data-view-state]').textContent = chipState;
      setTitle(title, heading[0], heading[1]);
      find('[data-view-note]').textContent = noteText;

      const meet = find('[data-view-meet]');
      const url = httpsUrl(meetUrl);
      find('[data-view-meet-row]').hidden = !(key === 'booked' && url);
      if (url) {
        meet.href = url.href;
        meet.textContent = `${url.host}${url.pathname}`;
      }
      find('[data-view-actions]').hidden = !(key === 'booked' || key === 'holding');
      find('[data-view-rebook]').hidden = key === 'booked' || key === 'holding';
    }

    async function load() {
      if (!endpoint) {
        showPane('missing', { focus: false });
        return;
      }
      for (const pane of Object.values(panes)) pane.hidden = true;
      loading.hidden = false;
      try {
        const { status: code, ok, data } = await requestJSON(endpoint);
        if (code === 404) {
          showPane('missing', { focus: false });
          return;
        }
        if (!ok || !data?.meeting?.startsAt) throw new Error('not loaded');
        meeting = data.meeting;
        if (validZone(meeting.timeZone)) zone = meeting.timeZone;
        render();
        showPane('view', { focus: false });
      } catch {
        showPane('error', { focus: false });
      }
    }

    async function post(params, control) {
      if (busy) return null;
      busy = true;
      // After a change, the page no longer frames a fresh booking.
      if (justBooked) {
        justBooked = false;
        history.replaceState(null, '', location.pathname);
      }
      if (control) control.disabled = true;
      try {
        return await requestJSON(endpoint, { method: 'POST', body: new URLSearchParams(params) });
      } catch {
        return null;
      } finally {
        busy = false;
        if (control) control.disabled = false;
      }
    }

    find('[data-manage-retry]').addEventListener('click', load);

    find('[data-cancel]').addEventListener('click', () => {
      find('[data-cancel-copy]').textContent = `Your demo on ${slotWords(meeting.startsAt, zone)} will be cancelled, and Google Calendar will email everyone that it’s off.`;
      setStatus('');
      showPane('cancel');
    });
    find('[data-cancel-no]').addEventListener('click', () => {
      showPane('view');
    });
    find('[data-cancel-yes]').addEventListener('click', async event => {
      setStatus('Cancelling your demo…');
      const result = await post({ action: 'cancel' }, event.currentTarget);
      if (result?.ok && result.data?.meeting) {
        meeting = result.data.meeting;
        render();
        setStatus('Your demo is cancelled.');
        showPane('view');
        return;
      }
      setStatus(result ? serverWords(result.data) || 'We couldn’t cancel your demo. Please try again.'
        : 'We couldn’t reach Tymo. Check your connection, then try again.');
    });

    async function move({ iso, zone: chosenZone }) {
      picker.setBusy(true);
      setStatus('Moving your demo…');
      const result = await post({ action: 'move', slot_start: iso, time_zone: chosenZone });
      picker.setBusy(false);
      if (result?.ok && result.data?.meeting) {
        meeting = result.data.meeting;
        zone = chosenZone;
        render();
        setStatus(`Moved to ${slotWords(meeting.startsAt, zone)}. Google Calendar emailed everyone the updated invite.`);
        showPane('view');
        return;
      }
      if (result?.status === 409) {
        setStatus(serverWords(result.data) || takenWords);
        await picker.refresh();
        picker.focus();
        return;
      }
      setStatus(result ? serverWords(result.data) || 'We couldn’t move your demo. Please try again.'
        : 'We couldn’t reach Tymo. Check your connection, then try again.');
    }

    find('[data-reschedule]').addEventListener('click', () => {
      find('[data-move-current]').textContent = `Now: ${slotWords(meeting.startsAt, zone)}. Pick a new time below; the current one stays booked until you confirm.`;
      setStatus('');
      showPane('move');
      if (!picker) {
        picker = createPicker(find('[data-picker]'), { zone, announce, onConfirm: move, barLabel: 'New time' });
        picker.start();
      } else {
        picker.refresh();
      }
    });
    find('[data-move-back]').addEventListener('click', () => {
      setStatus('');
      showPane('view');
    });

    load();
  }

  const bookingForm = document.getElementById('meeting-form');
  if (bookingForm) initBooking(bookingForm);
  const managePage = document.querySelector('[data-meeting-page]');
  if (managePage) initManage(managePage);
})();
