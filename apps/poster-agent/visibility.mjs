// Is the page this job drives VISIBLE while it works?
//
// With two jobs at once on the server, the newer window comes to the front and
// often covers the other one completely (six in ten profiles open full-screen).
// Chrome on Windows then tells the covered page it is hidden
// (document.visibilityState = 'hidden') — while the job keeps scrolling,
// reading and voting in it. No person does that, and a site can see it.
//
// The fix is at launch (startProfile passes --disable-backgrounding-occluded-
// windows, so a covered window stays 'visible'). This is the measurement that
// proves whether it happens and whether the fix holds: a sample every few
// seconds, summed into the session's summary.
//
// Cheap: one property read per sample on a browser that is already running.
// Never throws, never blocks a step; a sample taken mid-navigation is counted
// as unknown and skipped.

export function watchVisibility(page, { everyMs = 5000 } = {}) {
  let samples = 0;
  let hidden = 0;
  let unfocused = 0;
  let unknown = 0;
  let stopped = false;
  let timer = null;

  const tick = async () => {
    if (stopped) return;
    try {
      if (page.isClosed()) {
        unknown++;
      } else {
        const s = await page.evaluate(() => ({ v: document.visibilityState, f: document.hasFocus() }));
        samples++;
        if (s.v === 'hidden') hidden++;
        if (!s.f) unfocused++;
      }
    } catch {
      unknown++; // mid-navigation: the context went away under the read
    }
    if (!stopped) timer = setTimeout(tick, everyMs);
  };
  timer = setTimeout(tick, Math.round(everyMs / 2));

  return {
    /** Stop sampling and return the totals. Safe to call more than once. */
    stop() {
      stopped = true;
      if (timer) clearTimeout(timer);
      return {
        samples,
        hidden,
        unfocused,
        unknown,
        hiddenPct: samples ? Math.round((hidden / samples) * 100) : 0,
      };
    },
  };
}
