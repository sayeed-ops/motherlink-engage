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
// of 97 joins in a week skipped as wrong-page).
//
// WHAT WE DO (agreed with the operator, 28 Dec 2026):
//   - Click "Yes, Confirm" — it only confirms the date already on the account.
//     Never "Correct My Birthday".
//   - Success is STRICT: same tab in front, no new tab, still on the same
//     community (or post), dialog gone, and that community's own posts showing.
//   - ANYTHING else — an ID / age-verification page, a new tab or window, a
//     different site, still gated, nothing settling in time — means back out:
//     close the extra tabs, go Home the way a person does, end the leg, and
//     report it so THIS account gets the "Age check needed" flag. That account
//     never clicks again (ctx.ageGate.noClick); every other account is untouched.
//
// ctx.ageGate (set per job by index.mjs): { noClick: boolean, hit: null | {…} }.

import { sleep, rand, humanClickHandle } from './helpers.mjs';
import { goHome } from './profile-check.mjs';

const BIRTHDAY = 'confirm your birthday to continue';
const BLOCKED = "you're unable to view this content";
// Words of an identity / age-verification step. Matched on visible text only.
const VERIFY_WORDS = [
  'verify your age',
  'age verification',
  'verify your identity',
  'identity verification',
  'government id',
  'government-issued',
  'photo id',
  'upload a photo',
  'take a selfie',
  'selfie',
  'persona',
  'yoti',
  'scan your',
];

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

/** The first verification phrase visible on the page (through shadow roots), or ''. */
async function verificationText(page) {
  return page
    .evaluate((words) => {
      const queue = [document];
      const seen = new Set();
      let text = '';
      while (queue.length) {
        const root = queue.shift();
        for (const el of root.querySelectorAll('h1,h2,h3,h4,p,span,label,button,a,div[slot]')) {
          if (el.children.length > 3) continue;
          const r = el.getBoundingClientRect();
          if (r.width <= 4 || r.height <= 4) continue;
          const t = (el.textContent || '').trim().toLowerCase();
          if (t && t.length < 200) text += ' ' + t;
        }
        for (const node of root.querySelectorAll('*')) {
          if (node.shadowRoot && !seen.has(node.shadowRoot)) {
            seen.add(node.shadowRoot);
            queue.push(node.shadowRoot);
          }
        }
      }
      return words.find((w) => text.includes(w)) || '';
    }, VERIFY_WORDS)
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

/** '/r/<name>' of a path, lowercased, or ''. */
const communityOf = (path) => {
  const m = /^\/r\/([^/]+)/i.exec(path || '');
  return m ? m[1].toLowerCase() : '';
};

async function ownPostsVisible(page, sub) {
  return page
    .evaluate((n) => [...document.querySelectorAll('shreddit-post')].some((el) => (el.getAttribute('subreddit-name') || '').toLowerCase() === n), sub)
    .catch(() => false);
}

/** Close every tab that was not open before the click; bring ours back. */
async function closeNewTabs(page, before) {
  let closed = 0;
  try {
    const now = await page.browser().pages();
    for (const p of now) {
      if (p === page || before.has(p)) continue;
      await p.close().catch(() => {});
      closed++;
    }
    if (closed) await page.bringToFront().catch(() => {});
  } catch {}
  return closed;
}

/** Leave whatever this is, the way a person would: back to Home. */
async function backOut(page, before, log, why) {
  const closed = before ? await closeNewTabs(page, before) : 0;
  log(`age gate: backing out — ${why}${closed ? ` (closed ${closed} new tab${closed > 1 ? 's' : ''})` : ''}.`);
  await sleep(rand(1200, 2600));
  let url = '';
  try {
    url = new URL(page.url());
  } catch {}
  // Off Reddit entirely: a person uses Back; the Reddit logo is not there.
  if (!url || !/(^|\.)reddit\.com$/i.test(url.hostname)) {
    await page.goBack({ waitUntil: 'domcontentloaded', timeout: 20000 }).catch(() => {});
    await sleep(rand(1200, 2400));
  }
  await goHome(page, log).catch(() => {});
}

/**
 * Wait briefly for the gate and get past it the way an adult would — or back out.
 * `ctx` is the step ctx (or a bare log function, for callers without one).
 * Returns:
 *   'none'      — no gate;
 *   'confirmed' — clicked Yes, Confirm and the community's own content shows;
 *   'blocked'   — Reddit will not show it, or we backed out (the caller ends
 *                 the leg; when we backed out the page is already at Home).
 */
export async function passAgeGate(page, ctx, { waitMs = 8000, settleMs = 10000 } = {}) {
  const c = typeof ctx === 'function' ? { log: ctx } : ctx || {};
  const log = typeof c.log === 'function' ? c.log : () => {};
  const state = c.ageGate || null;

  const start = Date.now();
  let shown = '';
  while (Date.now() - start < waitMs) {
    shown = await gateShown(page);
    if (shown) break;
    // A gated page renders NO posts (probe 27 Dec: r/blackjack had zero
    // shreddit-post behind the blur). Posts showing = no gate — but a thread
    // page keeps its own post in the DOM, so give the dialog 2.5 s first.
    const posts = await page.evaluate(() => document.querySelectorAll('shreddit-post').length).catch(() => 0);
    if (posts > 0 && Date.now() - start > 2500) return 'none';
    await sleep(500);
  }
  if (!shown) return 'none';
  if (shown === 'blocked') {
    log('age gate: Reddit says this content cannot be viewed — it will send us Home.');
    return 'blocked';
  }

  // This account already hit a verification step once: never click again.
  if (state && state.noClick) {
    await backOut(page, null, log, 'this account is flagged "Age check needed", so it does not confirm');
    return 'blocked';
  }

  // Snapshot what "still here" means before touching anything.
  const startPath = await page.evaluate(() => location.pathname).catch(() => '');
  const sub = communityOf(startPath);
  let before = new Set();
  try {
    before = new Set(await page.browser().pages());
  } catch {}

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

  // Watch what the click did. Success only when every check holds at once.
  const deadline = Date.now() + settleMs;
  let why = 'nothing settled within 10 s';
  while (Date.now() < deadline) {
    await sleep(500);
    const newTabs = await closeNewTabs(page, before);
    if (newTabs) {
      why = `the click opened ${newTabs} new tab${newTabs > 1 ? 's' : ''}`;
      break;
    }
    let here;
    try {
      here = new URL(page.url());
    } catch {
      continue;
    }
    if (!/(^|\.)reddit\.com$/i.test(here.hostname)) {
      why = `it went off Reddit (${here.hostname})`;
      break;
    }
    if (sub && communityOf(here.pathname) !== sub) {
      why = `it left r/${sub} (now at ${here.pathname})`;
      break;
    }
    const gate = await gateShown(page);
    if (gate === 'blocked') {
      why = 'Reddit still says the content cannot be viewed';
      break;
    }
    // Success first: a community showing its own posts is not a verification
    // page, even if a post title says "selfie".
    if (!gate && (!sub || (await ownPostsVisible(page, sub)))) {
      log(`age gate: confirmed the birthday on file — r/${sub || '?'} shows its own posts.`);
      if (state) state.confirmed = true;
      return 'confirmed';
    }
    const verify = await verificationText(page);
    if (verify) {
      why = `an identity / age-verification step showed ("${verify}")`;
      break;
    }
  }

  if (state) state.hit = { reason: why, community: sub, atMs: Date.now() };
  await backOut(page, before, log, why);
  return 'blocked';
}
