/**
 * newsCalendar.js — high-impact USD news windows (EUR/USD is very sensitive to these)
 * ================================================================================
 * Used by the "news blackout" filter: no new setups from NEWS_BEFORE_MIN minutes
 * before a release until NEWS_AFTER_MIN minutes after it (the first minutes are
 * the spike / fake-out; the cleaner move usually comes after).
 *
 * There is no free live calendar feed in this stack, so the dates are kept here:
 *   - FOMC statements (14:00 New York time) and CPI / jobs reports (08:30 New York time)
 *     are listed for the dates that were checked against the Fed / BLS calendars.
 *   - NFP follows "first Friday of the month 08:30 NY" unless overridden below.
 *   - Anything else (a surprise event, a date not listed): add it in the host's
 *     NEWS_EXTRA environment variable as comma-separated ISO UTC times,
 *     e.g.  NEWS_EXTRA=2027-01-13T13:30:00Z,2027-01-27T19:00:00Z
 *
 * IMPORTANT: this list is only as complete as it is kept. Dates marked
 * (unverified) were filled from the usual pattern and should be checked against
 * federalreserve.gov / bls.gov before you rely on them.
 */

// New York wall-clock time -> UTC Date (handles US daylight saving automatically).
function nyToUtc(y, m, d, hh, mm) {
  const guess = Date.UTC(y, m - 1, d, hh, mm);
  const fmt = new Intl.DateTimeFormat('en-US', { timeZone: 'America/New_York', hourCycle: 'h23',
    year: 'numeric', month: 'numeric', day: 'numeric', hour: 'numeric', minute: 'numeric' });
  const at = t => {
    const p = Object.fromEntries(fmt.formatToParts(new Date(t)).map(x => [x.type, +x.value]));
    return Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute);
  };
  // offset = what NY shows minus the UTC instant; correct the guess by it (twice for DST edges)
  let t = guess - (at(guess) - guess);
  t = guess - (at(t) - t);
  return new Date(t);
}

const EVENTS = [];  // { at: Date, name }
let calendarError = null;
const add = (y, m, d, hh, mm, name) => EVENTS.push({ at: nyToUtc(y, m, d, hh, mm), name });

try {
// FOMC statement, 14:00 ET on the second day of each meeting
[[2026, 1, 28], [2026, 3, 18], [2026, 4, 29] /* (unverified) */, [2026, 6, 17], [2026, 7, 29],
 [2026, 9, 16] /* (unverified) */, [2026, 10, 28], [2026, 12, 9],
 [2027, 3, 17], [2027, 4, 28], [2027, 6, 9], [2027, 7, 28], [2027, 9, 15], [2027, 12, 8]]
  .forEach(([y, m, d]) => add(y, m, d, 14, 0, 'FOMC statement'));

// CPI, 08:30 ET (dates checked against the BLS schedule)
[[2026, 1, 13], [2026, 2, 13], [2026, 3, 11], [2026, 4, 10], [2026, 6, 10], [2026, 7, 14], [2026, 12, 10]]
  .forEach(([y, m, d]) => add(y, m, d, 8, 30, 'US CPI'));

// NFP: first Friday of every month, 08:30 ET, with the known exceptions
const NFP_OVERRIDES = { '2026-7': 2 };   // July 2026 report moves to Thursday 2 July (holiday)
for (const y of [2026, 2027]) {
  for (let m = 1; m <= 12; m++) {
    let d = 1;
    while (new Date(Date.UTC(y, m - 1, d)).getUTCDay() !== 5) d++;
    add(y, m, NFP_OVERRIDES[`${y}-${m}`] || d, 8, 30, 'US NFP (jobs)');
  }
}

} catch (err) {
  // Missing timezone data on the host: keep the server up, the blackout filter just has no built-in dates.
  calendarError = err.message;
  EVENTS.length = 0;
  console.error('[NEWS] built-in calendar disabled:', err.message);
}

// Extra events from the environment (ISO UTC, comma separated)
for (const s of String(process.env.NEWS_EXTRA || '').split(',').map(x => x.trim()).filter(Boolean)) {
  const t = new Date(s);
  if (Number.isFinite(t.getTime())) EVENTS.push({ at: t, name: 'Custom event' });
}

/**
 * @returns {{blocked:boolean, event?:string, at?:string, minutes?:number}}
 *   minutes: negative = event is still ahead, positive = it already happened
 */
function checkBlackout(asOf, beforeMin = 15, afterMin = 5) {
  const t = asOf.getTime();
  for (const e of EVENTS) {
    const mins = (t - e.at.getTime()) / 60000;
    if (mins >= -beforeMin && mins <= afterMin) {
      return { blocked: true, event: e.name, at: e.at.toISOString(), minutes: Math.round(mins) };
    }
  }
  return { blocked: false };
}

module.exports = { checkBlackout, nyToUtc, EVENTS, get calendarError() { return calendarError; } };
