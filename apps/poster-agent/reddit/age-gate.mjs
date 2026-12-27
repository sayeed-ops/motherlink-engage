// Reddit's 18+ birthday gate.
//
// Gambling (and other mature) communities open behind a blurred page and, a
// moment after load, a dialog: "Confirm your birthday to continue … confirm that
// your birthday is <date>" with "Yes, Confirm" / "Correct My Birthday" / "Not
// Now". "Not Now" (or doing nothing) turns into "You're unable to view this
// content — We're sending you to the Home feed in 6 seconds."
//
// That redirect is what walked warm-ups out of r/blackjack, r/casino,
// r/gambling and r/sportsgambling into random home-feed posts (27 Dec 2026: 13
// of 97 joins in a week skipped as wrong-page). The address said /r/blackjack
// when the step checked it; six seconds later it was the Home feed.
//
// A person who is over 18 clicks "Yes, Confirm" — it only confirms the date
// already on the account. We never touch "Correct My Birthday". If Reddit says
// the content cannot be viewed (an under-18 date, or confirm did not take), we
// report "blocked" and let the caller stop; the redirect happens on its own.

import { sleep, rand, humanClickHandle } from './helpers.mjs';

const BIRTHDAY = 'confirm your birthday to continue';
const BLOCKED = "you're unable to view this content";

/** Which gate text is visible right now: 'birthday' | 'blocked' | ''. */
async function gateShown(page) {
  return page
    .evaluate(
      (b, x) => {
        const visible = (el) => {
          const r = el.getBoundingClientRect();
          if (r.width <= 4 || r.height <= 4) return false;
          const cs = getComputedStyle(el);
          return cs.visibility !== 'hidden' && cs.display !== 'none';
        };
        const queue = [document];
        const seen = new Set();
        let found = '';
        while (queue.length && !found) {
          const root = queue.shift();
          for (const el of root.querySelectorAll('h1,h2,h3,h4,p,span,div[slot],[role="dialog"] *')) {
            if (el.children.length > 3) continue;
            const t = (el.textContent || '').trim().toLowerCase().replace(/[’]/g, "'");
            if (t.length > 80) continue;
            if (t.startsWith(b) && visible(el)) { found = 'birthday'; break; }
            if (t.startsWith(x) && visible(el)) { found = 'blocked'; break; }
          }
          for (const node of root.querySelectorAll('*')) {
            if (node.shadowRoot && !seen.has(node.shadowRoot)) {
              seen.add(node.shadowRoot);
              queue.push(node.shadowRoot);
            }
          }
        }
        return found;
      },
      BIRTHDAY,
      BLOCKED,
    )
    .catch(() => '');
}

/** The visible button whose own text is exactly `label` (case-insensitive). */
async function buttonByText(page, label) {
  const h = await page
    .evaluateHandle((want) => {
      const visible = (el) => {
        const r = el.getBoundingClientRect();
        return r.width > 4 && r.height > 4 && getComputedStyle(el).visibility !== 'hidden';
      };
      const queue = [document];
      const seen = new Set();
      while (queue.length) {
        const root = queue.shift();
        for (const el of root.querySelectorAll('button')) {
          if ((el.textContent || '').trim().toLowerCase() === want && visible(el)) return el;
        }
        for (const node of root.querySelectorAll('*')) {
          if (node.shadowRoot && !seen.has(node.shadowRoot)) {
            seen.add(node.shadowRoot);
            queue.push(node.shadowRoot);
          }
        }
      }
      return null;
    }, label.toLowerCase())
    .catch(() => null);
  const el = h && h.asElement();
  if (!el) {
    if (h) await h.dispose().catch(() => {});
    return null;
  }
  return el;
}

/**
 * Wait briefly for the gate and get past it the way an adult would.
 * Returns 'none' (no gate), 'confirmed' (clicked Yes, Confirm; content shows),
 * or 'blocked' (Reddit will not show it — the caller should stop the leg).
 */
export async function passAgeGate(page, log = () => {}, { waitMs = 8000 } = {}) {
  const start = Date.now();
  const deadline = start + waitMs;
  let shown = '';
  while (Date.now() < deadline) {
    shown = await gateShown(page);
    if (shown) break;
    // A gated page renders NO posts (probe 27 Dec: r/blackjack had zero
    // shreddit-post behind the blur). Posts showing = no gate; don't spend the
    // full wait on every ordinary community.
    const posts = await page.evaluate(() => document.querySelectorAll('shreddit-post').length).catch(() => 0);
    // (A thread page keeps its own post in the DOM, so give the dialog a
    // couple of seconds to appear before trusting that.)
    if (posts > 0 && Date.now() - start > 2500) return 'none';
    await sleep(500);
  }
  if (!shown) return 'none';
  if (shown === 'blocked') {
    log('age gate: Reddit says this content cannot be viewed — it will send us Home.');
    return 'blocked';
  }

  await sleep(rand(1200, 3000)); // reading the dialog
  const yes = await buttonByText(page, 'Yes, Confirm');
  if (!yes) {
    log('age gate: birthday dialog showed, but no "Yes, Confirm" button was found.');
    return 'blocked';
  }
  const clicked = await humanClickHandle(page, yes, { padX: [40, 200], padY: [8, 18] });
  if (!clicked.ok) {
    log('age gate: the "Yes, Confirm" click did not land.');
    return 'blocked';
  }
  await sleep(rand(2000, 3500));
  const after = await gateShown(page);
  if (after) {
    log(`age gate: still gated after confirming (${after}).`);
    return 'blocked';
  }
  log('age gate: confirmed the birthday on file — content shows.');
  return 'confirmed';
}
