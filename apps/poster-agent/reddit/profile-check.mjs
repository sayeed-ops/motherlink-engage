// The account health check — a step inside a warm-up session, every 3–6 sessions.
//
// ════════════════════════════════════════════════════════════════════════════
// WHAT A PERSON DOES, NOTHING MORE.
//
// Mid-session the pointer drifts to the account icon and rests there for half a
// second to a second and a half. On a shadowbanned account Reddit answers that
// hover with a red "We had a server error..." bar (seen live on Wasim 3,
// 2026-12-25). Then:
//
//   • the bar shows  → note it, close the bar with its ✕ after a beat (what a
//                      person does), and carry on browsing. The profile is NOT
//                      opened.
//   • no bar         → click the icon, click "View Profile" in the menu (never a
//                      typed address), and stay 20–60 s: hover the karma number
//                      for the post/comment split, scroll the Overview, rest on a
//                      comment, scroll back — in a different order every visit.
//                      Comment views are read off the Overview as it scrolls, no
//                      further back than two months. Leave by clicking the logo
//                      or a community, and the session goes on.
//
// No Reddit API, no .json, no typed Reddit address, no extra tab, and never
// old.reddit. Everything is read from the page the account is looking at.
//
// The ban banner ("This account has been permanently banned…") sits on every
// page of a banned account as <faceplate-banner msg="…">. It is read, recorded,
// and the session carries on: the operator decides what to do with the account.
// ════════════════════════════════════════════════════════════════════════════

import {
  aimPoint,
  deepQueryHandle,
  deepQueryWithin,
  elementRect,
  handOf,
  humanClickHandle,
  humanMoveTo,
  humanScroll,
  humanScrollToElement,
  rand,
  sleep,
} from './helpers.mjs';

export const VIEWS_MAX_AGE_DAYS = 60;
const DAY_MS = 86_400_000;

// ---- pure readers (tested in tests/unit/profileCheck.test.mjs) ----------------

/** "1.2k" → 1200, "614" → 614, "2,481" → 2481. NaN-safe: unreadable → null. */
export function parseCount(text) {
  const m = String(text ?? '')
    .replace(/,/g, '')
    .trim()
    .match(/^([\d.]+)\s*([km])?/i);
  if (!m) return null;
  const n = parseFloat(m[1]);
  if (!Number.isFinite(n)) return null;
  return Math.round(n * (m[2] ? (m[2].toLowerCase() === 'k' ? 1e3 : 1e6) : 1));
}

/** "41 views" / "1 view" / "1.2k views" → number, else null. */
export function parseViews(text) {
  const m = String(text ?? '').match(/([\d.,]+\s*[km]?)\s*views?\b/i);
  return m ? parseCount(m[1]) : null;
}

/** The karma tooltip: "595 post karma, 19 comment karma". */
export function parseKarmaSplit(text) {
  const t = String(text ?? '');
  const post = t.match(/([\d.,]+\s*[km]?)\s*post karma/i);
  const comment = t.match(/([\d.,]+\s*[km]?)\s*comment karma/i);
  return { postKarma: post ? parseCount(post[1]) : null, commentKarma: comment ? parseCount(comment[1]) : null };
}

/** "5m" / "1y" / "3d" / "2mo" / "6w" Reddit Age → an approximate creation time. */
export function ageToCreatedMs(ageText, nowMs) {
  const m = String(ageText ?? '').match(/^([\d.]+)\s*(y|yr|yrs|mo|mos|m|w|d|h)\b/i);
  if (!m) return 0;
  const n = parseFloat(m[1]);
  if (!Number.isFinite(n)) return 0;
  const u = m[2].toLowerCase();
  const days = u.startsWith('y') ? 365 : u.startsWith('m') ? 30 : u === 'w' ? 7 : u === 'd' ? 1 : 1 / 24;
  return Math.round(nowMs - n * days * DAY_MS);
}

/**
 * The profile header as read from the page (see profileHeaderInPage), turned
 * into stats. Returns null unless the page is the SIGNED-IN account's own
 * profile — a number from anyone else's card is worse than no number.
 */
export function parseProfileHeader(raw, nowMs, expectedUsername = '') {
  if (!raw) return null;
  const me = String(raw.me || '').trim();
  const owner = String(raw.owner || '').trim();
  if (!me || !owner || me.toLowerCase() !== owner.toLowerCase()) return null;
  if (expectedUsername && me.toLowerCase() !== String(expectedUsername).toLowerCase()) return null;
  const side = String(raw.sideText || '');
  const total = parseCount(raw.karmaText);
  if (total === null) return null;
  const { postKarma, commentKarma } = parseKarmaSplit(raw.tip);
  const contributions = side.match(/([\d.,]+\s*[km]?)\s*Contributions/i);
  const age = side.match(/([\d.]+\s*(?:y|yr|yrs|mo|mos|m|w|d|h))\s*Reddit Age/i);
  const active = side.match(/([\d.,]+)\s*Active in/i);
  return {
    username: me,
    totalKarma: total,
    postKarma,
    commentKarma,
    contributions: contributions ? parseCount(contributions[1]) : null,
    redditAge: age ? age[1].replace(/\s+/g, '') : '',
    redditCreatedAtMs: age ? ageToCreatedMs(age[1].replace(/\s+/g, ''), nowMs) : 0,
    activeIn: active ? parseCount(active[1]) : null,
  };
}

/** A ban / suspension banner's message → what it says, or null. */
export function classifyBanner(msg) {
  const t = String(msg ?? '').replace(/\s+/g, ' ').trim();
  if (!t) return null;
  const kind = /\bbanned\b/i.test(t)
    ? 'banned'
    : /\bsuspended\b/i.test(t)
      ? 'suspended'
      : /\b(restricted|locked)\b/i.test(t)
        ? 'restricted'
        : null;
  if (!kind || !/\baccount\b/i.test(t)) return null;
  return { kind, permanent: /permanent/i.test(t), text: t.slice(0, 300) };
}

/** The comment id inside a Reddit comment permalink or a t1_ fullname. */
export function commentIdOf(urlOrId) {
  const s = String(urlOrId ?? '');
  const m = s.match(/\/comment\/([a-z0-9]+)/i) || s.match(/\/comments\/[a-z0-9]+\/[^/]*\/([a-z0-9]+)/i) || s.match(/^t1_([a-z0-9]+)$/i);
  return m ? m[1].toLowerCase() : '';
}

/** Has the Overview scrolled back past the views window? */
export const pastViewsWindow = (oldestAtMs, nowMs, days = VIEWS_MAX_AGE_DAYS) =>
  Number.isFinite(oldestAtMs) && oldestAtMs > 0 && nowMs - oldestAtMs >= days * DAY_MS;

/**
 * Where the health check goes in a warm-up plan. It leaves the profile for Home
 * or a community, so it must sit just BEFORE a step that starts somewhere fresh
 * (Home, a community by name, a search) — never between arriving in a community
 * and joining it or reading its post (28 Dec 2026: two joins skipped as "wrong
 * page" because the check came between r/slots and its Join). Prefers a spot in
 * the middle of the session; with no fresh start there, the first one after it,
 * then the one before; with none at all, the end of the plan.
 */
export const FRESH_START_TYPES = new Set(['open_feed', 'open_subreddit', 'search_subreddit', 'search_keyword']);
export function healthCheckIndex(plan, rnd = Math.random) {
  const n = plan.length;
  const fresh = [];
  for (let i = 1; i < n; i++) if (FRESH_START_TYPES.has(plan[i] && plan[i].type)) fresh.push(i);
  if (!fresh.length) return n;
  const lo = Math.max(1, Math.floor(n * 0.35));
  const hi = Math.max(lo, Math.ceil(n * 0.75));
  const mid = fresh.filter((i) => i >= lo && i <= hi);
  if (mid.length) return mid[Math.floor(rnd() * mid.length)];
  const after = fresh.find((i) => i > hi);
  return after ?? fresh[fresh.length - 1];
}

/** The order of things done on the profile — shuffled, but always reads. */
export function visitOrder(rnd = Math.random) {
  const acts = ['karma', 'read', 'rest', 'back'];
  for (let i = acts.length - 1; i > 0; i--) {
    const j = Math.floor(rnd() * (i + 1));
    [acts[i], acts[j]] = [acts[j], acts[i]];
  }
  // Sometimes a second look further down, sometimes not.
  if (rnd() < 0.5) acts.push('read');
  // Karma hover needs the header on screen: scrolling back up right before it
  // happens naturally when it lands after a read.
  return acts;
}

// ---- in-page readers (run inside the page; no closures) ----------------------

function serverErrorInPage() {
  const q = [document];
  while (q.length) {
    const root = q.shift();
    for (const el of root.querySelectorAll('*')) {
      if (el.shadowRoot) q.push(el.shadowRoot);
      if (el.id === 'banner-text' && /server error/i.test(el.textContent || '')) {
        const r = el.getBoundingClientRect();
        if (r.width > 0 && r.height > 0) return (el.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 120);
      }
    }
  }
  return '';
}

function banBannerInPage() {
  for (const b of document.querySelectorAll('faceplate-banner[msg]')) {
    const m = b.getAttribute('msg') || '';
    if (/\b(banned|suspended|restricted|locked)\b/i.test(m) && /\baccount\b/i.test(m)) return m;
  }
  return '';
}

function profileHeaderInPage() {
  const app = document.querySelector('shreddit-app');
  const me = (app && app.getAttribute('logged-in-username')) || '';
  // Whose profile this is: the address, which the menu link resolved for us.
  const m = location.pathname.match(/^\/user\/([^/]+)/i);
  const owner = m ? decodeURIComponent(m[1]) : '';
  const k = document.querySelector('[data-testid="karma-number"]');
  let tip = '';
  const tipEl = k && k.closest('faceplate-tooltip');
  if (tipEl) for (const c of tipEl.children) if (c !== k) tip += ' ' + (c.textContent || '');
  const side = document.querySelector('#right-sidebar-container') || document.querySelector('aside');
  return {
    me,
    owner,
    karmaText: k ? (k.textContent || '').trim() : '',
    tip: tip.replace(/\s+/g, ' ').trim(),
    sideText: ((side && side.innerText) || '').replace(/\s+/g, ' ').slice(0, 800),
  };
}

/** Where (viewport y) the first Overview item older than `cutoffMs` starts, or
 *  null when none is loaded yet. */
function oldLineInPage(cutoffMs) {
  for (const el of document.querySelectorAll('shreddit-profile-comment, shreddit-post')) {
    const t = el.querySelector('time[datetime]') || el.querySelector('faceplate-timeago[ts]');
    const at = t ? Date.parse(t.getAttribute('datetime') || t.getAttribute('ts')) || 0 : 0;
    if (at && at < cutoffMs) return el.getBoundingClientRect().top;
  }
  return null;
}

function overviewInPage() {
  const items = [];
  for (const c of document.querySelectorAll('shreddit-profile-comment')) {
    const t = c.querySelector('time[datetime]');
    const v = [...c.querySelectorAll('span')].find((s) => s.children.length === 0 && /^\s*[\d.,]+\s*[kKmM]?\s*views?\s*$/.test(s.textContent || ''));
    items.push({
      kind: 'comment',
      id: c.getAttribute('comment-id') || '',
      href: c.getAttribute('href') || '',
      atMs: t ? Date.parse(t.getAttribute('datetime')) || 0 : 0,
      viewsText: v ? v.textContent.trim() : '',
    });
  }
  for (const p of document.querySelectorAll('shreddit-post')) {
    const t = p.querySelector('time[datetime]') || p.querySelector('faceplate-timeago[ts]');
    const at = t ? Date.parse(t.getAttribute('datetime') || t.getAttribute('ts')) || 0 : 0;
    items.push({ kind: 'post', id: p.getAttribute('id') || '', href: p.getAttribute('permalink') || '', atMs: at, viewsText: '' });
  }
  return items;
}

// ---- page actions -----------------------------------------------------------

/** The ban banner on the page the session is already on. '' when none. */
export async function readBanBanner(page) {
  const msg = await page.evaluate(banBannerInPage).catch(() => '');
  return classifyBanner(msg);
}

export const readServerError = (page) => page.evaluate(serverErrorInPage).catch(() => '');

/** Close the red server-error bar with its ✕, as a person would. */
export async function closeServerError(page, log = () => {}) {
  const host = await page
    .evaluateHandle(() => {
      const q = [document];
      while (q.length) {
        const root = q.shift();
        for (const el of root.querySelectorAll('*')) {
          if (el.shadowRoot) q.push(el.shadowRoot);
          if (el.id === 'banner-text' && /server error/i.test(el.textContent || '')) {
            let n = el;
            for (let i = 0; i < 12 && n; i++) {
              if (n.tagName && n.tagName.toLowerCase() === 'faceplate-banner') return n;
              n = n.parentElement || (n.getRootNode && n.getRootNode().host) || null;
            }
          }
        }
      }
      return null;
    })
    .catch(() => null);
  const el = host && host.asElement();
  if (!el) return false;
  const btn = await deepQueryWithin(el, ['button[aria-label*="close" i]', 'button[aria-label*="dismiss" i]', 'button']);
  if (!btn) return false;
  await humanClickHandle(page, btn, { scroll: false, guard: false });
  await sleep(rand(400, 900));
  const still = await readServerError(page);
  log(still ? 'profile check: the error bar did not close.' : 'profile check: closed the error bar.');
  return !still;
}

/** Drift the pointer back over the main column, off the header. */
const navClick = (page, handle, opts = { scroll: false }) =>
  Promise.all([page.waitForNavigation({ waitUntil: 'domcontentloaded', timeout: 30000 }).catch(() => {}), humanClickHandle(page, handle, opts)]);

/** The visible "Home" item of the left navigation (open or opened). */
function homeNavInPage() {
  const q = [document];
  while (q.length) {
    const root = q.shift();
    for (const el of root.querySelectorAll('*')) {
      if (el.shadowRoot) q.push(el.shadowRoot);
      if (el.tagName !== 'A') continue;
      if ((el.textContent || '').replace(/\s+/g, ' ').trim() !== 'Home') continue;
      const r = el.getBoundingClientRect();
      if (r.width > 20 && r.height > 10 && r.x < window.innerWidth / 2 && r.y > 60) return el;
    }
  }
  return null;
}

/**
 * Back to the home feed the way a person does. Wide windows show the Reddit
 * logo; narrow ones (small profile screens) hide it behind ☰, whose panel has
 * Home at the top. Last resort: the browser's Back. Never a typed address.
 */
export async function goHome(page, log = () => {}) {
  const how = await goHomeRoute(page, log);
  await closeOpenMenus(page, log);
  return how;
}

/**
 * A menu left open must be closed before the session carries on — scrolling
 * the feed under an open profile menu is not something a person does. Back
 * restores the feed exactly as it was left, profile menu included (seen
 * 2026-12-25), so this runs after every way home. Closed the way a person
 * closes it: the same button again; Escape only if that did not work.
 */
export async function closeOpenMenus(page, log = () => {}) {
  await sleep(rand(400, 900));
  for (const sel of ['#expand-user-drawer-button[aria-expanded="true"]', '#navbar-menu-button[aria-expanded="true"]']) {
    const btn = await deepQueryHandle(page, [sel]).catch(() => null);
    if (!btn) continue;
    await sleep(rand(300, 900) * handOf(page).pace);
    await humanClickHandle(page, btn, { scroll: false }).catch(() => {});
    await sleep(rand(400, 800));
    if (await deepQueryHandle(page, [sel]).catch(() => null)) await page.keyboard.press('Escape').catch(() => {});
    log(`home: closed the ${sel.startsWith('#expand') ? 'profile' : 'navigation'} menu left open.`);
  }
}

async function goHomeRoute(page, log) {
  const logo = await deepQueryHandle(page, ['a#reddit-logo']);
  if (logo) {
    await navClick(page, logo);
    return 'logo';
  }
  const burger = await deepQueryHandle(page, ['#navbar-menu-button']);
  if (burger) {
    await humanClickHandle(page, burger, { scroll: false });
    await sleep(rand(700, 1500));
    const home = await page.evaluateHandle(homeNavInPage);
    if (home.asElement()) {
      await navClick(page, home.asElement());
      return 'menu';
    }
    await page.keyboard.press('Escape').catch(() => {});
  }
  log('home: no logo or menu Home on this page — using Back.');
  await page.goBack({ waitUntil: 'domcontentloaded', timeout: 30000 }).catch(() => {});
  return 'back';
}

/** Reddit's own message, on the page it opens on. */
function banMessageInPage() {
  const d = document.querySelector('announcement-detail') || document.querySelector('main');
  if (!d) return null;
  const text = (d.innerText || '').replace(/\s+/g, ' ').trim();
  return text ? text.slice(0, 1200) : null;
}

/**
 * The ban banner says "Check your inbox" — so, ONCE, do that: click the
 * banner's own "Visit inbox", open Reddit's message about it, read it, go home.
 * Returns { text, url }; null when the inbox opened but held no such message;
 * undefined when the inbox never opened (so it is tried again next session).
 */
export async function readBanMessage(page, log = () => {}) {
  const hand = handOf(page);
  const visit = await deepQueryHandle(page, ['faceplate-banner[appearance="error"] a[href="/notifications"]', '#notifications-inbox-button']);
  if (!visit) {
    log('ban message: no "Visit inbox" on the page.');
    return undefined;
  }
  // The banner sits at the top of the feed; after a session of scrolling it is
  // usually off screen, so go back up to it (as a person would) and read it.
  await humanScrollToElement(page, visit, { target: 0.25 });
  await sleep(rand(1200, 2600) * hand.pace);
  await navClick(page, visit);
  if (!/\/notifications/.test(page.url())) {
    log(`ban message: "Visit inbox" did not open the inbox (still on ${new URL(page.url()).pathname}).`);
    return undefined;
  }
  await sleep(rand(2000, 4500) * hand.pace);
  const items = await page.$$('a[href^="/notifications/a/"]');
  let msg = null;
  for (const h of items) {
    const t = await h.evaluate((a) => a.textContent || '').catch(() => '');
    if (/u\/reddit\b/i.test(t) && /\b(banned|suspended|restricted)\b/i.test(t)) {
      msg = h;
      break;
    }
  }
  let out = null;
  if (msg) {
    await navClick(page, msg, { scroll: true });
    await sleep(rand(1500, 2500));
    const text = await page.evaluate(banMessageInPage).catch(() => null);
    if (text) out = { text: text.replace(/^Notification\s*/i, ''), url: new URL(page.url()).pathname };
    await sleep(rand(4000, 9000) * hand.pace); // actually reading it
  } else {
    log('ban message: no message from u/reddit about it in the inbox.');
    await sleep(rand(2000, 4000));
  }
  const how = await goHome(page, log);
  log(`ban message: ${out ? `read — "${out.text.slice(0, 160)}"` : 'not found'}; back home via ${how}.`);
  return out;
}

async function moveAway(page) {
  const v = await page.evaluate(() => ({ w: window.innerWidth, h: window.innerHeight })).catch(() => ({ w: 1280, h: 800 }));
  await humanMoveTo(page, Math.round(v.w * (0.35 + Math.random() * 0.3)), Math.round(v.h * (0.4 + Math.random() * 0.35)));
}

/** Rest the pointer on something for a beat. */
async function hoverHandle(page, handle, ms) {
  const r = await elementRect(handle);
  if (!r || r.w < 2 || r.h < 2) return false;
  const p = aimPoint(r, handOf(page).aimSpread);
  await humanMoveTo(page, p.x, p.y);
  await sleep(ms);
  return true;
}

/**
 * The warm-up step. ctx.profileCheck = { force } (force: TEST ONLY — visit the
 * profile even when the hover shows the error). Writes ctx.profileResult; the
 * session saves it after the plan (index.mjs), so this step never touches the
 * database.
 */
export async function checkProfile(page, _step, ctx) {
  const log = ctx.log || (() => {});
  const hand = handOf(page);
  const started = Date.now();
  const secs = () => Math.round((Date.now() - started) / 1000);
  const out = { atMs: started, health: '', banner: null, stats: null, items: [], forced: !!ctx.profileCheck?.force, visited: false };
  ctx.profileResult = out;

  out.banner = await readBanBanner(page);
  if (out.banner) log(`profile check: ban banner on the page — "${out.banner.text}"`);

  const av = await deepQueryHandle(page, ['#expand-user-drawer-button']);
  if (!av) {
    out.health = 'not-checked';
    return { ok: true, skipped: true, reason: 'no account button on this page', seconds: secs() };
  }

  // 1. The hover.
  await hoverHandle(page, av, rand(500, 1500));
  let err = await readServerError(page);
  if (!err) {
    await sleep(rand(150, 400));
    err = await readServerError(page);
  }
  out.health = err ? 'server-error' : 'ok';
  if (err) {
    log('profile check: hovering the account icon showed "We had a server error" — likely shadowbanned.');
    await sleep(rand(500, 1500));
    await closeServerError(page, log);
    if (!out.forced && !ctx.profileCheck?.viewsDue) {
      await moveAway(page);
      return { ok: true, health: out.health, seconds: secs() };
    }
    log(
      out.forced
        ? 'profile check: TEST RUN — opening the profile anyway.'
        : 'profile check: opening the profile anyway, once, for the last view counts of its brand comments.',
    );
  }

  // 2. Through the menu to the profile. View Profile links to /user/me/ on some
  // accounts and to /user/<name>/ on others (seen 2026-12-25): accept both, and
  // never the Achievements link (/user/<name>/achievements) beside it.
  const VIEW_PROFILE = ['#user-drawer-content a[href="/user/me/"]', '#user-drawer-content a[href^="/user/"][href$="/"]'];
  await humanClickHandle(page, av, { scroll: false });
  await sleep(rand(700, 1400));
  if (await readServerError(page)) {
    await sleep(rand(500, 1200));
    await closeServerError(page, log);
    // Closing the bar can close the menu with it: open it again.
    if (!(await deepQueryHandle(page, VIEW_PROFILE))) {
      await humanClickHandle(page, av, { scroll: false });
      await sleep(rand(700, 1300));
    }
  }
  const viewProfile = await deepQueryHandle(page, VIEW_PROFILE);
  if (!viewProfile) {
    await closeOpenMenus(page, log);
    return { ok: true, health: out.health, skipped: true, reason: 'the menu had no View Profile', seconds: secs() };
  }
  await Promise.all([
    page.waitForNavigation({ waitUntil: 'domcontentloaded', timeout: 30000 }).catch(() => {}),
    humanClickHandle(page, viewProfile, { scroll: false }),
  ]);
  for (let i = 0; i < 10 && !/^\/user\//.test(new URL(page.url()).pathname); i++) await sleep(500);
  if (!/^\/user\//.test(new URL(page.url()).pathname)) {
    return { ok: true, health: out.health, skipped: true, reason: 'the profile did not open', seconds: secs() };
  }
  out.visited = true;
  await sleep(rand(1800, 3500) * hand.pace);

  // 3. The visit: its length and its order differ every time.
  const budgetMs = rand(20000, 60000) * hand.pace;
  const visitStart = Date.now();
  const left = () => budgetMs - (Date.now() - visitStart);
  const maxScreens = Math.round(rand(3, 7));
  let screens = 0;
  let header = null;
  const seen = new Map();
  const collect = async () => {
    for (const it of await page.evaluate(overviewInPage).catch(() => [])) if (it.id && !seen.has(it.id)) seen.set(it.id, it);
  };
  const readHeader = async () => {
    const raw = await page.evaluate(profileHeaderInPage).catch(() => null);
    header = parseProfileHeader(raw, Date.now(), ctx.expectedUsername || '') || header;
  };

  await collect();
  await readHeader();
  for (const act of visitOrder()) {
    if (left() <= 0) break;
    if (act === 'karma') {
      // The header has to be on screen to hover it.
      const y = await page.evaluate(() => window.scrollY).catch(() => 0);
      if (y > 300) await humanScroll(page, { steps: Math.round(rand(2, 4)), distance: [-700, -350] });
      const k = await deepQueryHandle(page, ['[data-testid="karma-number"]']);
      if (k) {
        await hoverHandle(page, k, rand(500, 1500));
        await readHeader();
      }
    } else if (act === 'read') {
      const want = Math.round(rand(1, 3));
      for (let i = 0; i < want && screens < maxScreens && left() > 0; i++) {
        // Down to the two-month line and no further: once the first item older
        // than that is on screen there is nothing newer left below it.
        const line = await page.evaluate(oldLineInPage, Date.now() - VIEWS_MAX_AGE_DAYS * DAY_MS).catch(() => null);
        if (line !== null && line < (await page.evaluate(() => window.innerHeight)) * 0.85) break;
        await humanScroll(page, { steps: Math.round(rand(1, 3)), distance: [220, 520] });
        screens += 1;
        await sleep(rand(900, 2600) * hand.pace);
        await collect();
      }
    } else if (act === 'rest') {
      const items = await page.$$('shreddit-profile-comment');
      const visible = [];
      for (const h of items) {
        const r = await elementRect(h);
        if (r && r.y > 90 && r.y + 40 < (await page.evaluate(() => window.innerHeight))) visible.push(h);
      }
      if (visible.length) await hoverHandle(page, visible[Math.floor(Math.random() * visible.length)], rand(900, 3200) * hand.pace);
    } else if (act === 'back') {
      await humanScroll(page, { steps: Math.round(rand(1, 2)), distance: [-420, -180] });
      await sleep(rand(700, 1800) * hand.pace);
    }
    await sleep(rand(300, 1100));
  }
  if (left() > 0) await sleep(Math.min(left(), rand(1000, 4000)));
  await collect();
  if (!header) await readHeader();
  out.stats = header;
  const now = Date.now();
  out.items = [...seen.values()]
    .filter((i) => i.kind === 'comment' && !pastViewsWindow(i.atMs, now))
    .map((i) => ({ id: commentIdOf(i.id) || commentIdOf(i.href), href: i.href, atMs: i.atMs, views: parseViews(i.viewsText) }))
    .filter((i) => i.id);

  // 4. Leave the way a person does: the logo, or a community from the list.
  let left2 = false;
  if (Math.random() < 0.45) {
    const subs = await page.$$('shreddit-profile-comment a[href^="/r/"]');
    for (const h of subs.slice(0, 6)) {
      const r = await elementRect(h);
      if (r && r.y > 90 && r.y + 20 < (await page.evaluate(() => window.innerHeight))) {
        await Promise.all([page.waitForNavigation({ waitUntil: 'domcontentloaded', timeout: 30000 }).catch(() => {}), humanClickHandle(page, h, { scroll: false })]);
        left2 = true;
        break;
      }
    }
  }
  if (!left2) await goHome(page, log);
  await sleep(rand(1200, 2600));

  const s = out.stats;
  log(
    `profile check: ${s ? `karma ${s.totalKarma}${s.postKarma !== null ? ` (${s.postKarma} post, ${s.commentKarma} comment)` : ''}, ${s.contributions ?? '?'} contributions, age ${s.redditAge || '?'}` : 'header not readable'}; ${out.items.length} comment(s) in the last ${VIEWS_MAX_AGE_DAYS} days read, ${screens} screen(s), ${secs()} s.`,
  );
  return { ok: true, health: out.health, karma: s?.totalKarma ?? undefined, viewsRead: out.items.length, seconds: secs() };
}
