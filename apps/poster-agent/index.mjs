// ============================================================
// Engage poster agent (LOCAL — runs on the posting Mac next to AdsPower).
//
// Drains Engage's `jobs` queue. For each queued job it:
//   1. opens the account's AdsPower profile via the Local API,
//   2. VERIFIES the logged-in user == the job's expectedUsername (aborts if not),
//   3. VERIFIES it's on the correct thread (aborts if not),
//   4. types the reply with human-like timing and submits,
//   5. writes the result back (job / draft / item / account counters).
//
// The Firestore half lives in agent-core.mjs (Engage schema). This file is the
// loop + the browser automation, ported byte-for-behaviour from ML Studio's
// agent — new Reddit only since 2026-12-25, the same verify-before-submit safety.
//
// DRY_RUN=1 does everything EXCEPT the final submit (open, verify, type, stop).
// ============================================================

import { readFileSync, statfsSync } from 'node:fs';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { homedir, hostname, uptime } from 'node:os';
import { join } from 'node:path';
import { initializeApp, cert } from 'firebase-admin/app';
import { getFirestore, FieldValue, Timestamp } from 'firebase-admin/firestore';
import puppeteer from 'puppeteer-core';
import { createStore, gate, commentGate } from './agent-core.mjs';
import { captureFailureEvidence } from './failure-evidence.mjs';
import { createUpdater } from './updater.mjs';
import { createQueueWatch } from './queue-watch.mjs';
import { botLabUrl, runBotCheck } from './botcheck.mjs';
import { adsPowerInventory, adsPowerProxyMap, envDryRunDefault, idleSleepMinutes, ipKeysFromAdsPower, keptAwakeUntilMs, proxyUsersOf, readIpInfo, parseAdsPowerBody, jobKind, jobPlatform, lockKeysFor, PLATFORMS, resolveDryRun, sleepDecision } from './scheduler.mjs';
import { runPlan } from './reddit/executor.mjs';
import { WARMUP_TYPES, COMMENT_TYPES, LEAD_TYPES, FIRST_VISIT_TYPES } from './reddit/actions.mjs';
import { readRecentCommunities } from './reddit/shortcuts.mjs';
import { readLoggedInUser, pickLoggedInUser } from './reddit/comment-new.mjs';
import { composeApproachPlan, describePlan } from './reddit/plan.mjs';
import { autoHandleDialogs, deepQueryHandle, CancelledError, HumanCheckError, humanClickHandle, typeChar, quietInspector, setHand, handFor } from './reddit/helpers.mjs';
import { readBanBanner, readBanMessage } from './reddit/profile-check.mjs';
import { postToShopify } from './shopify/post.mjs';
import { openTaskTab } from './tabs.mjs';
import { watchVisibility } from './visibility.mjs';
import { firstDifference, sameText } from './typing.mjs';
import { createSheets, mentionId, rowValues } from './sheets.mjs';

// ---- Config ----
const POLL_INTERVAL_MS = Number(process.env.POLL_INTERVAL_MS || 5000);
// Node does NOT expand ~ in a path — do it ourselves, since operators reach for it.
const rawKeyPath = process.env.SERVICE_ACCOUNT_PATH || './service-account.json';
const SERVICE_ACCOUNT_PATH = rawKeyPath.startsWith('~') ? join(homedir(), rawKeyPath.slice(1)) : rawKeyPath;
const ADSPOWER_API = (process.env.ADSPOWER_API || 'http://local.adspower.net:50325').replace(/\/$/, '');
// AdsPower added auth to the Local API: every /api/v1/* call now answers
// {"code":-1,"msg":"Require api-key"} without it. The key is in AdsPower →
// Settings → Local API, and it goes in an Authorization: Bearer header (the
// header is the form that works; api-key / X-API-KEY / ?api_key= do not).
const ADSPOWER_API_KEY = String(process.env.ADSPOWER_API_KEY || '').trim();
// The env value is only the DEFAULT. The live switch is agents/control.dryRun,
// set from the web UI and re-read every poll — so an operator can flip dry-run
// on/off without touching this file or restarting. See resolveDryRun().
//
// ⚠️ ONLY `DRY_RUN=0` MEANS LIVE. A missing line used to mean live.
const DRY_RUN_DEFAULT = envDryRunDefault(process.env.DRY_RUN);
// How many jobs may run at once. Each is a whole AdsPower browser, so memory is
// the ceiling, and the lock keys (account, profile, IP) decide which jobs may
// overlap at all. 1 is the old behaviour exactly; raise it deliberately.
const MAX_CONCURRENT = Math.max(1, Math.min(8, Math.floor(Number(process.env.MAX_CONCURRENT || 1))));
// A running job writes a heartbeat onto its own document this often…
const JOB_HEARTBEAT_MS = Math.max(5000, Number(process.env.JOB_HEARTBEAT_MS || 20000));
// …and a job silent for this long belongs to a process that is gone: its locks
// are released and it is reclaimed. Kept well clear of the beat interval so a
// slow Firestore write cannot make a live job look dead.
const HEARTBEAT_STALE_MS = Math.max(JOB_HEARTBEAT_MS * 4, Number(process.env.HEARTBEAT_STALE_MS || 3 * 60 * 1000));
// Which machine this is. Keys the "no proxy" lock — every direct-connection
// profile on one machine shares one IP — and is stamped on every claim.
const AGENT_ID = String(process.env.AGENT_ID || hostname()).trim() || 'agent';
// How often the profile → IP map is re-read from AdsPower.
const PROFILE_REFRESH_MS = Number(process.env.PROFILE_REFRESH_MS || 5 * 60 * 1000);
// Reclaim orphaned 'posting' jobs. Raised from 10m for the Phase 2 approach flow:
// a humanized job (browse + hunt + read + skim + type) legitimately runs 4-7
// minutes, and reclaiming a job that is still live would mark a real post failed.
const STALE_POSTING_MS = Number(process.env.STALE_POSTING_MS || 20 * 60 * 1000);
// Warm-up sessions are capped at 12 minutes (MAX_WALL_SEC), so one still claimed
// after 15 is dead — nearly always because the agent was restarted mid-run.
// Making it serve the posting window blocks every further session for that
// account for no reason, and unlike a stranded reply there is nothing to check:
// a browse posts nothing.
const STALE_WARMUP_MS = Number(process.env.STALE_WARMUP_MS || 15 * 60 * 1000);
// How stale captured stats may get before the agent re-reads the profile on its
// next session. Keeps the profile visit occasional (human), not every-post.
const STATS_MAX_AGE_MS = Number(process.env.STATS_MAX_AGE_MS || 3 * 24 * 60 * 60 * 1000); // 3 days
// CLOSE EACH PROFILE WHEN ITS JOB IS DONE (default since 2026-12-06, the
// operator's rule). Before, CLOSE_AFTER=0 left every profile the agent had used
// open until the server slept — up to ten SunBrowsers at once, each keeping a
// logged-in Reddit tab alive in the background, so accounts looked "online" for
// hours after a short session. The old CLOSE_AFTER variable is ignored on
// purpose (the server's .env still says 0); only KEEP_PROFILES_OPEN=1 keeps them
// open, for local debugging. Since 2026-12-06 (evening) a profile stopped by a
// human check is closed too: the operator fixes checks from their own computer
// through the AdsPower team account, and a profile still open on the server
// blocks that.
const CLOSE_AFTER = String(process.env.KEEP_PROFILES_OPEN || '').trim() !== '1';
// The cloud server only: shut Windows down once there has been nothing to do for
// agents/control.idleSleepMinutes (default 5), which on AWS stops the server and
// its bill. Engage starts it again when a task is queued. Off unless set — a
// laptop running the agent must never power itself off.
const SLEEP_WHEN_IDLE = String(process.env.SLEEP_WHEN_IDLE || '').trim() === '1' && process.platform === 'win32';
// After a wake from sleep, claim nothing until Windows has been up this long.
// The first minutes after a cold boot are busy (Defender, updates, AdsPower
// syncing), and a session that started then crawled: on 2026-10-26 one took 49 s
// to open the feed, 216 s to search and 48 s to upvote, then timed out — the
// same account ran normally once the server had settled. Cloud server only.
const SETTLE_AFTER_BOOT_SEC = Math.max(0, Number(process.env.SETTLE_AFTER_BOOT_SEC ?? 300));
// How long the agent waits, claiming nothing, for Windows to finish shutting down.
const SHUTDOWN_GRACE_MS = 5 * 60_000;
// A claim on one sheet row, and how many tries it gets. The window is short
// because appending a row takes a second or two; past it, the process that
// claimed it is gone and another may take over.
const SHEET_CLAIM_STALE_MS = Number(process.env.SHEET_CLAIM_STALE_MS || 2 * 60 * 1000);
const SHEET_MAX_ATTEMPTS = Number(process.env.SHEET_MAX_ATTEMPTS || 5);
// How often the heartbeat is written WHILE a job is running. A humanized job
// takes minutes; the web UI calls the agent offline after 20s without a stamp, so
// the beat has to be independent of the poll loop. Keep it well under that window.
const HEARTBEAT_MS = Math.min(Number(process.env.HEARTBEAT_MS || 5000), 10000);
// Posting surface: NEW REDDIT ONLY (2026-12-25). The old.reddit poster is gone;
// POST_SURFACE in .env and agents/control.postSurface are no longer read.
const POST_SURFACE_DEFAULT = 'new';
// agents/control as of the last poll, and the surface resolved from it.
// `control.ok === false` means the read FAILED — every platform is then in dry
// run until a read succeeds (see resolveDryRun).
let control = { ok: false };
let postSurface = POST_SURFACE_DEFAULT;
/** Is this platform in dry run as of the latest poll? */
const dryRunNow = (platform = 'reddit') => resolveDryRun(control, platform, DRY_RUN_DEFAULT);

// ---- Firebase admin (Engage) ----
let serviceAccount;
try {
  serviceAccount = JSON.parse(readFileSync(SERVICE_ACCOUNT_PATH, 'utf8'));
} catch (e) {
  console.error(`\nCannot read the Firebase key at:\n  ${SERVICE_ACCOUNT_PATH}\n`);
  console.error(`  ${e.message}\n`);
  console.error('Fix SERVICE_ACCOUNT_PATH in .env to an ABSOLUTE path to the Engage admin key,');
  console.error('e.g. /Users/<you>/.config/motherlink-engage/admin.json  (no ~).\n');
  process.exit(1);
}
initializeApp({ credential: cert(serviceAccount) });
const db = getFirestore();
const store = createStore({ db, FieldValue, Timestamp });
// The live queue view claimNext reads instead of the database (queue-watch.mjs).
const queueView = createQueueWatch({ db, log: (...a) => log(...a) });

const rootLog = (...a) => console.log(new Date().toISOString(), ...a);
const log = rootLog;
const rand = (min, max) => Math.floor(min + Math.random() * (max - min));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---- AdsPower Local API ----
// AdsPower rate-limits the Local API to roughly one request per second and
// answers "Too many request per second" over that — which would fail a job for
// no reason, since start/stop land back-to-back. Serialise calls and keep a
// floor between them.
const ADSPOWER_MIN_GAP_MS = 1100;
let adspowerChain = Promise.resolve();
let adspowerLastAt = 0;

function adspower(path, body) {
  const run = async () => {
    const wait = ADSPOWER_MIN_GAP_MS - (Date.now() - adspowerLastAt);
    if (wait > 0) await sleep(wait);
    adspowerLastAt = Date.now();
    const auth = ADSPOWER_API_KEY ? { Authorization: `Bearer ${ADSPOWER_API_KEY}` } : {};
    // A body means POST (creating a profile); everything else is a GET.
    const res = await fetch(`${ADSPOWER_API}${path}`, body
      ? { method: 'POST', headers: { ...auth, 'Content-Type': 'application/json' }, body: JSON.stringify(body) }
      : { headers: auth });
    // Text first, then a tolerant parse — see parseAdsPowerBody on why
    // res.json() fails on AdsPower's own profile list.
    const json = parseAdsPowerBody(await res.text().catch(() => '')) || {};
    if (json.code !== 0) {
      const hint = /api-key/i.test(json.msg || '')
        ? ' — set ADSPOWER_API_KEY in .env (AdsPower → Settings → Local API)'
        : '';
      throw new Error(`AdsPower API ${path}: ${json.msg || 'unknown error'}${hint}`);
    }
    return json.data;
  };
  // Chain so two callers can never race the rate limit.
  const next = adspowerChain.then(run, run);
  adspowerChain = next.catch(() => {});
  return next;
}
// A window another job's window covers must still count as VISIBLE. Chrome on
// Windows otherwise tells a fully covered page it is hidden, and the job keeps
// scrolling and voting in a page that says nobody can see it — a tell no
// person produces. This switch (the one Puppeteer itself launches with) keeps
// covered windows 'visible'; it is not a feature toggle, so it cannot collide
// with AdsPower's own --disable-features list. visibility.mjs measures whether
// it holds. OCCLUDED_VISIBLE=0 in .env turns it off.
const LAUNCH_ARGS = [
  ...(process.env.OCCLUDED_VISIBLE === '0' ? [] : ['--disable-backgrounding-occluded-windows']),
  // Each profile's page cache capped at 100 MB (Chrome trims the rest itself).
  // A daily-used profile's cache grew to ~1.2 GB, and ~98 of them filled the
  // server's 50 GB disk on 28 Dec ("You are running out of disk space").
  // Cache only: cookies, logins, local storage and the fingerprint are not in
  // it, and a site cannot see the cap. Re-downloads go over the profile's
  // sticky IP (unlimited data). PROFILE_CACHE_MB in .env changes it; 0 = no cap.
  ...(Number(process.env.PROFILE_CACHE_MB ?? 100) > 0
    ? [`--disk-cache-size=${Math.round(Number(process.env.PROFILE_CACHE_MB ?? 100) * 1024 * 1024)}`]
    : []),
];
const startProfile = (profileId) =>
  adspower(
    `/api/v1/browser/start?user_id=${encodeURIComponent(profileId)}&open_tabs=1&headless=0` +
      (LAUNCH_ARGS.length ? `&launch_args=${encodeURIComponent(JSON.stringify(LAUNCH_ARGS))}` : ''),
  );
async function stopProfile(profileId) {
  try {
    await adspower(`/api/v1/browser/stop?user_id=${encodeURIComponent(profileId)}`);
  } catch (e) {
    log('stopProfile warning:', e.message);
  }
}

// ---- Reddit helpers ----
// (The old.reddit poster and its profile parser were removed on 2026-12-25:
// every job runs on new Reddit — see postViaNewReddit.)

// ---- Follow-state capture ---------------------------------------------------
// Which communities does this account ACTUALLY follow?
//
// Read from the COMMUNITIES section of the left sidebar and nothing else.
//
// The first version collected every /r/ link anywhere in the sidebar. The
// sidebar also has a RECENT section listing communities the account merely
// VISITED — and warm-up browsing visits communities all day — plus a games
// link. So communities nobody had joined were recorded as joined, the
// Communities tab hid its "already joined?" button for them, and follow sessions
// skipped them for good. Found by the operator on 2026-10-02 and confirmed on a
// live page the same day:
//
//   reddit-sidebar-nav#left-sidebar
//     ├─ div#recent-communities-section … div#RECENT          ← visited, NOT joined
//     └─ … div#communities_section
//          └─ left-nav-communities-controller
//               └─ left-nav-community-item#t5_…  → a[href="/r/<name>/"]   ← joined
//
// So the read is anchored on <left-nav-communities-controller>. If that element
// is not on the page, NOTHING is reported — an unidentified section is not
// evidence of anything.
//
// The result is a SNAPSHOT that replaces the previous one, not a merge: it is
// the account's own list, so a community left by hand has to be able to drop out
// of it. A snapshot is only written when the section was found AND listed at
// least one community, so a sidebar that had not finished loading cannot wipe a
// good list.
//
// Same human contract as the stats capture: a page a real user opens, dwell,
// read the rendered DOM. No fetch, no .json, no request a browser would not make.
function parseSubscribedCommunities() {
  // Pierces open shadow roots: this codebase has been bitten by shadow DOM four
  // times, and the sidebar is built from custom elements.
  const deep = (root, test, out = [], depth = 0) => {
    // The root's OWN shadow tree too: the community items live inside the
    // controller's shadow root, so a walk of its light children finds none of
    // them. Seen live — the section was found and listed nothing.
    if (root.shadowRoot && depth < 6) deep(root.shadowRoot, test, out, depth + 1);
    for (const el of root.querySelectorAll('*')) {
      if (test(el)) out.push(el);
      if (el.shadowRoot && depth < 6) deep(el.shadowRoot, test, out, depth + 1);
    }
    return out;
  };
  const controllers = deep(document, (el) => el.tagName === 'LEFT-NAV-COMMUNITIES-CONTROLLER');
  if (!controllers.length) return { found: false, subs: [] };

  const out = new Set();
  for (const controller of controllers) {
    for (const a of deep(controller, (el) => el.tagName === 'A')) {
      const m = /^(?:https?:\/\/(?:www\.)?reddit\.com)?\/r\/([A-Za-z0-9_]+)\/?$/.exec(a.getAttribute('href') || '');
      if (m) out.add(m[1].toLowerCase());
    }
  }
  return { found: true, subs: [...out] };
}

async function captureFollowedSubreddits({ wsEndpoint, jc }) {
  const log = jc?.log ?? rootLog;
  const browser = await quietInspector(await puppeteer.connect({ browserWSEndpoint: wsEndpoint, defaultViewport: null, protocolTimeout: 120000 }));
  try {
    // This job's Reddit tab — never whatever happened to be first (tabs.mjs).
    const page = await openTaskTab(browser, { profileId: jc?.job?.adsPowerProfileId ?? 'unknown-profile', platform: 'reddit', log });
    autoHandleDialogs(page, log);

    await page.goto('https://www.reddit.com/', { waitUntil: 'domcontentloaded', timeout: 45000 });
    await sleep(rand(1500, 3000));

    let read = await page.evaluate(parseSubscribedCommunities).catch(() => ({ found: false, subs: [] }));

    // Listed nothing: the section may be collapsed. Open THAT section — the old
    // code clicked the first disclosure in the nav, which is the games one.
    if (read.found && !read.subs.length) {
      const toggle = await deepQueryHandle(page, ['summary[aria-controls="communities_section"]'], { visibleOnly: false }).catch(() => null);
      if (toggle) {
        const tc = await humanClickHandle(page, toggle).catch(() => ({ ok: false }));
        // No forced jump-click: if the mouse could not land, leave it unread.
        if (tc.ok) {
          await sleep(rand(700, 1600));
          read = await page.evaluate(parseSubscribedCommunities).catch(() => ({ found: false, subs: [] }));
        }
      }
    }

    if (!read.found) {
      log('follow-state: the Communities section is not on this page — leaving the known list untouched.');
      return [];
    }
    if (!read.subs.length) {
      log('follow-state: the Communities section lists nothing — leaving the known list untouched.');
      return [];
    }
    log(`follow-state: the account's Communities list has ${read.subs.length}.`);
    return read.subs;
  } finally {
    browser.disconnect();
  }
}

// The old end-of-session profile visit (a typed /user/ address, 2–4 seconds,
// then straight back, with an old.reddit fallback) was removed on 2026-12-25.
// The profile is now read by the check_profile warm-up step
// (reddit/profile-check.mjs): through the account menu, mid-session, every 3–6
// sessions, on new Reddit only.

// Whether to bother capturing this session. Keeping it human means NOT visiting
// the profile after every single comment (that regularity is its own tell): do it
// on first-ever capture, when the last one is stale, or when an operator asked via
// the "Update data" button. Otherwise skip — the karma didn't meaningfully move.
function shouldCaptureStats(account, nowMs) {
  if (account.statsRefreshRequestedAt) return true;
  const last = account.stats?.capturedAtMs || 0;
  if (!last) return true;
  return nowMs - last >= STATS_MAX_AGE_MS;
}

// Post via NEW reddit — connect to the open AdsPower profile and run the plan
// through the shared executor. The plan is the humanized approach itinerary
// (subreddit → browse → find the post → read → maybe skim comments → comment);
// Phase 3 will generate it at enqueue time and store it on the job for display,
// which changes nothing here. Returns the same { ok, dryRun, permalink } shape as
// the old.reddit postComment().
//
// `allow` is an optional step-type allowlist — the kind-specific backstop. A
// reviewed reply runs its plan unfiltered (a human approved that text against
// that thread); a KARMA COMMENT job passes COMMENT_TYPES, so even a corrupt or
// hand-edited job cannot make a karma session do anything outside the
// vocabulary that kind is allowed. Deliberately NOT a widened WARMUP_TYPES —
// see reddit/actions.mjs for why that set must keep having no exceptions.
async function postViaNewReddit({ wsEndpoint, job, allow = null, jc }) {
  const log = jc.log;
  const browser = await quietInspector(await puppeteer.connect({ browserWSEndpoint: wsEndpoint, defaultViewport: null, protocolTimeout: 120000 }));
  let page = null;
  let ageGate = null; // read in finally, so declared out here
  try {
    // This job's Reddit tab — never whatever happened to be first (tabs.mjs).
    page = await openTaskTab(browser, { profileId: jc?.job?.adsPowerProfileId ?? 'unknown-profile', platform: 'reddit', log });
    // This account's own way of moving the mouse (helpers.mjs handFor).
    setHand(page, handFor(job.accountId || job.adsPowerProfileId || ''));
    await page.bringToFront().catch(() => {});
    // Answer "Reload site? Changes you made may not be saved." without a human.
    // The AdsPower tab is reused between jobs, so a previous run that typed but
    // didn't submit (every dry run) leaves the composer dirty — and the FIRST
    // navigation of the next job then hangs on that dialog forever.
    autoHandleDialogs(page, log);
    // Treat the page as focused even when the AdsPower window isn't frontmost, so
    // Chromium will move DOM focus onto the comment box (else activeElement stays
    // BODY and keystrokes become Reddit shortcuts).
    try {
      const cdp = await page.target().createCDPSession();
      await cdp.send('Emulation.setFocusEmulationEnabled', { enabled: true });
      log('focus emulation ON.');
    } catch (e) {
      log(`focus emulation unavailable: ${e.message}`);
    }
    page.setDefaultTimeout(30000);
    page.setDefaultNavigationTimeout(45000);
    ageGate = await ageGateState(job, log);
    const ctx = {
      ageGate,
      threadUrl: job.threadUrl,
      redditPostId: job.redditPostId,
      subreddit: job.subreddit,
      expectedUsername: job.expectedUsername,
      body: job.body,
      // Set on a REPLY (the autopilot's reply mode): post_comment opens this
      // comment's own Reply box instead of the thread's comment box.
      parentCommentId: job.parentCommentId || '',
      parentAuthor: job.parentAuthor || '',
      // For find_target's title search — the fallback before a direct visit.
      postTitle: job.postTitle || '',
      // A GETTER, not a value: comment-new.mjs reads ctx.dryRun at the moment of
      // submit, so switching dry run on while this job types still stops it.
      get dryRun() {
        return jc.dryRun;
      },
      log,
    };
    // Bot self-check, when switched on for the account (botcheck.mjs).
    if (jc.botCheck) await store.saveBotCheck(jc.ref, await runBotCheck(browser, 'before', { log, returnTo: page }));
    // ── THE FIRST VISIT ──────────────────────────────────────────────────
    // On a job that comes back: look in on the community — sometimes open and
    // read the post — and leave. The lead below is the time away, and the
    // approach returns through Recent or Recent Posts. Empty on most jobs,
    // which then run exactly as they did before this existed.
    //
    // SOFT, and filtered to FIRST_VISIT_TYPES (cannot post). If it breaks, the
    // approach's own first step falls back to search and the hunt, so nothing
    // here can fail the job.
    const firstVisit = (Array.isArray(job.firstVisitPlan) ? job.firstVisitPlan : []).filter(
      (s) => s && FIRST_VISIT_TYPES.has(s.type) && (!allow || allow.has(s.type)),
    );
    if (firstVisit.length) {
      jc.setStage(`looking in on r/${job.subreddit || '?'}`);
      log(`first visit: ${firstVisit.length} step(s) — ${firstVisit.map((s) => s.type).join(' → ')}`);
      let firstTrace = [];
      try {
        firstTrace = (await runPlan(page, firstVisit, ctx)).trace || [];
      } catch (e) {
        if (e.humanCheck) throw e; // never "carry on" past one
        firstTrace = e.trace || [];
        log(`first visit: stopped early — ${e.message}. Carrying on.`);
      }
      await store.writeFirstVisitTrace(jc.ref, firstTrace);
      // Putting it down before wandering off.
      await sleep(rand(1500, 6000));
    }

    // ── THE BROWSE LEAD ──────────────────────────────────────────────────
    // A short browsing session before the approach, composed by the web app
    // from the account's own warm-up communities and frozen onto the job. When
    // it ends, the approach starts at the search bar.
    //
    // SOFT, like a warm-up: it is filtered to LEAD_TYPES (cannot post, cannot
    // join), and nothing it does can fail the job. A browse that breaks is
    // logged and the approach runs regardless — search works from any Reddit
    // page, and falls back to Home by itself if it is somewhere else entirely.
    //
    // Its own ctx, with no subreddit and no thread: nothing in a lead may be
    // aimed at the post this job is about.
    const lead = (Array.isArray(job.browsePlan) ? job.browsePlan : []).filter((s) => s && LEAD_TYPES.has(s.type));
    if (lead.length) {
      jc.setStage('browsing first');
      log(`browse lead: ${lead.length} step(s) — ${lead.map((s) => s.type).join(' → ')}`);
      const leadCtx = {
        ageGate,
        subreddit: '',
        expectedUsername: job.expectedUsername || '',
        get dryRun() {
          return jc.dryRun;
        },
        log,
      };
      let browseTrace = [];
      try {
        browseTrace = (await runPlan(page, lead, leadCtx)).trace || [];
      } catch (e) {
        if (e.humanCheck) {
          await store.writeBrowseTrace(jc.ref, e.trace || []);
          throw e; // never "carry on" past one
        }
        browseTrace = e.trace || [];
        log(`browse lead: stopped early — ${e.message}. Carrying on to the approach.`);
      }
      await store.writeBrowseTrace(jc.ref, browseTrace);
      jc.setStage(`${job.kind === 'comment' ? 'commenting in' : 'posting to'} r/${job.subreddit || '?'}`);
      // The pause between putting the feed down and going to look for something.
      await sleep(rand(1500, 6000));
    }

    // job.approachPlan is honoured when present (Phase 3 stores it at enqueue
    // time); otherwise compose one now.
    const composed = Array.isArray(job.approachPlan) && job.approachPlan.length ? job.approachPlan : composeApproachPlan(job);
    const plan = allow ? composed.filter((s) => s && allow.has(s.type)) : composed;
    const dropped = composed.length - plan.length;
    if (dropped) log(`dropped ${dropped} step(s) outside this job kind's vocabulary.`);
    if (!plan.length) throw new Error('The plan had no steps this job kind is allowed to run.');
    log(`approach plan: ${describePlan(plan)}`);
    const { terminalResult, trace } = await runPlan(page, plan, ctx);
    // What the sidebar's Recent list holds now — the next plan for this account
    // reads it to know whether Recent is a way in it could really take.
    await store.writeRecentSnapshot(job.accountId, await readRecentCommunities(page));
    if (!terminalResult?.ok && !jc.dryRun) jc.failureEvidence = await captureFailureEvidence(page);
    if (jc.botCheck) await store.saveBotCheck(jc.ref, await runBotCheck(browser, 'after', { log, returnTo: page }));
    if (jc.botCheck && botLabUrl()) await store.saveBotCheck(jc.ref, await runBotCheck(browser, 'lab', { log, returnTo: page }));
    return { ...(terminalResult || { ok: false, dryRun: jc.dryRun, permalink: '' }), trace };
  } catch (e) {
    // Before the profile closes: what was on screen when it broke. A human check
    // is excluded — that page is Reddit's challenge and is handled on its own.
    if (!e?.humanCheck) jc.failureEvidence = await captureFailureEvidence(page);
    throw e;
  } finally {
    if (ageGate) await recordAgeGate(job, ageGate, log);
    browser.disconnect();
  }
}

// ---- A human check -----------------------------------------------------------
// Reddit asked the account to prove it is human (reddit/helpers.mjs). The run
// has already stopped. Here: flag the ACCOUNT, so nothing else runs from it
// until a person marks it solved; CLOSE the profile (operator's rule, 2026-12-06:
// they solve checks from their own computer via the AdsPower team account, which
// cannot open a profile the server still has open); and fail the job saying
// exactly that. Never retried.
async function haltForHumanCheck(jc, job, e) {
  const info = e.humanCheck || {};
  jc.log(`HUMAN CHECK — job stopped, account flagged, profile closed. ${info.reason || ''} ${info.url || ''}`);
  if (CLOSE_AFTER) await stopProfile(job.adsPowerProfileId).catch(() => {});
  await store.flagHumanCheck(job.accountId, {
    reason: String(info.reason || 'verification'),
    text: String(info.text || '').slice(0, 200),
    url: String(info.url || '').slice(0, 500),
    jobId: jc.ref.id,
    kind: jc.info.kind || job.kind || 'post',
  });
  return store.failJob(jc.ref, e.message, e.trace);
}

// ---- Warm-up ----------------------------------------------------------------
// A browsing session. Same executor, same primitives, same profile lifecycle as
// posting — the ONLY difference is the plan it is handed, which is exactly what
// executor.mjs was built for.
//
// Two guarantees this function is responsible for:
//   1. It can never post. The plan is filtered to WARMUP_TYPES, so even a
//      corrupt or hand-edited job carrying post_comment cannot submit anything.
//      STILL TRUE AFTER PHASE 5. Karma comments post, but they are a different
//      job kind running a different allowlist (COMMENT_TYPES) — WARMUP_TYPES was
//      deliberately not widened, so this guarantee did not become conditional.
//   2. It can never fail the account. Every warm-up primitive soft-skips, so a
//      session degrades to "did less than planned" rather than throwing.
/**
 * After a warm-up's plan: what the session learned about the account's health.
 *  - The ban banner, on the page already open — every session, no extra step.
 *  - The profile check's result, when it ran (check_profile): flags, profile
 *    numbers, brand comments' views, then those views into the project sheet.
 * Never fails the session: the job carries on and the operator decides.
 * Returns the flags newly raised.
 */
/** Per-job state for Reddit's 18+ birthday gate (reddit/age-gate.mjs). An
 *  account already flagged "Age check needed" never clicks Yes, Confirm again. */
async function ageGateState(job, log) {
  const noClick = await store.healthFlagActive(job.accountId, 'ageCheck').catch(() => false);
  if (noClick) log('age gate: this account is flagged "Age check needed" — it will back out of any 18+ gate instead of confirming.');
  return { noClick, hit: null, confirmed: false };
}

/** The click on Yes, Confirm led somewhere other than the community: flag THIS
 *  account (no other account is affected). Never throws. */
async function recordAgeGate(job, state, log) {
  if (!state || !state.hit) return false;
  try {
    const h = state.hit;
    const text = `After "Yes, Confirm" on the 18+ birthday check${h.community ? ` in r/${h.community}` : ''}: ${h.reason}. The agent backed out to Home and will not confirm again on this account.`;
    const fresh = await store.raiseHealthFlag(job.accountId, 'ageCheck', text, h.atMs || Date.now());
    log(`health: ⚠ ${text}${fresh ? ' Flagged "Age check needed".' : ''}`);
    return fresh;
  } catch (e) {
    log(`health: could not save the age-check flag — ${e.message}`);
    return false;
  }
}

async function recordHealth({ page, job, jc, ctx, log }) {
  const raised = [];
  const now = Date.now();
  if (await recordAgeGate(job, ctx.ageGate, log)) raised.push('ageCheck');
  try {
    const banner = (ctx.profileResult && ctx.profileResult.banner) || (await readBanBanner(page));
    if (banner && (await store.raiseHealthFlag(job.accountId, 'banBanner', banner.text, now))) {
      raised.push('banBanner');
      log(`health: ⚠ Reddit shows a ${banner.permanent ? 'permanent ' : ''}${banner.kind} banner — "${banner.text}". Flagged on the account; the session carried on.`);
    }
    // The banner says "check your inbox" — a person would, once. Only while the
    // flag is up and its message has not been read; never again after that.
    if (banner && (await store.banMessageDue(job.accountId))) {
      const message = await readBanMessage(page, log);
      if (message !== undefined) await store.saveBanMessage(job.accountId, message, Date.now());
    }
  } catch (e) {
    log(`health: banner read failed — ${e.message}`);
  }
  const res = ctx.profileResult;
  if (!res) return raised;
  try {
    const saved = await store.saveProfileCheck(job.accountId, jc.ref?.id || '', res, now);
    for (const f of saved.flagged) raised.push(f);
    const s = res.stats;
    log(
      `health: ${res.health === 'server-error' ? `server error on hover — likely shadowbanned; ${res.visited ? 'profile opened for the last view counts' : 'profile not opened'}` : res.health || 'checked'}` +
        (s ? ` · karma ${s.totalKarma ?? '?'} (${s.postKarma ?? '?'} post / ${s.commentKarma ?? '?'} comment) · ${s.contributions ?? '?'} contributions` : '') +
        (saved.viewsSaved ? ` · views saved for ${saved.viewsSaved} brand comment(s)` : '') +
        (saved.flagged.length ? ` · NEW flag: ${saved.flagged.join(', ')}` : ''),
    );
    for (const u of saved.sheetUpdates) {
      try {
        const row = await sheets().updateViews(u.spreadsheetId, u.tabName, { mention: u.mention, permalink: u.permalink, views: u.views, atMs: now });
        log(row ? `sheet: ${u.mention || 'comment'} → ${u.views} views (row ${row}).` : `sheet: ${u.mention || u.permalink} not found in the sheet — views kept on the job only.`);
      } catch (e) {
        log(`sheet: views not written (${e.message}) — kept on the job.`);
      }
    }
  } catch (e) {
    log(`health: could not save the check — ${e.message}`);
  }
  return raised;
}

async function runWarmupSession({ wsEndpoint, job, jc }) {
  const log = jc.log;
  const browser = await quietInspector(await puppeteer.connect({ browserWSEndpoint: wsEndpoint, defaultViewport: null, protocolTimeout: 120000 }));
  let vis = null;
  try {
    // This job's Reddit tab — never whatever happened to be first (tabs.mjs).
    const page = await openTaskTab(browser, { profileId: jc?.job?.adsPowerProfileId ?? 'unknown-profile', platform: 'reddit', log });
    setHand(page, handFor(job.accountId || job.adsPowerProfileId || ''));
    await page.bringToFront().catch(() => {});
    autoHandleDialogs(page, log);
    // Same focus emulation as posting. With several profiles open only one
    // window can be frontmost, and search_keyword TYPES — without this its
    // keystrokes land on BODY in a background window and the step soft-skips.
    try {
      const cdp = await page.target().createCDPSession();
      await cdp.send('Emulation.setFocusEmulationEnabled', { enabled: true });
    } catch (e) {
      log(`focus emulation unavailable: ${e.message}`);
    }
    // Was this page visible while it worked? (visibility.mjs)
    vis = watchVisibility(page);
    page.setDefaultTimeout(30000);
    page.setDefaultNavigationTimeout(45000);

    const raw = Array.isArray(job.warmupPlan) ? job.warmupPlan : [];
    // The backstop. The composer is already gated on the same list; this is the
    // agent refusing to be the reason a warm-up posts something.
    const plan = raw.filter((s) => s && WARMUP_TYPES.has(s.type));
    const dropped = raw.length - plan.length;
    if (dropped) log(`warm-up: dropped ${dropped} step(s) not in the warm-up vocabulary.`);
    if (!plan.length) return { trace: [], summary: { planned: 0, ran: 0, skipped: 0, failed: 0, upvoted: 0 } };
    // Health check (profile-check.mjs): every 3–6 sessions per account, at a
    // random point mid-session — added HERE, after the filter, because it is the
    // agent's own step and not something a queued plan may ask for. Off unless
    // agents/control.profileChecks is 'on' or the account is switched on alone.
    let profileCheck = { due: false, force: false };
    try {
      profileCheck = await store.profileCheckTurn(job.accountId, control.ok && control.data?.profileChecks === 'on');
    } catch (e) {
      log(`health check: could not read the turn — ${e.message}`);
    }
    if (profileCheck.due && plan.length >= 2) {
      const lo = Math.max(1, Math.floor(plan.length * 0.35));
      const hi = Math.max(lo, Math.ceil(plan.length * 0.75));
      const at = lo + Math.floor(Math.random() * (hi - lo + 1));
      plan.splice(Math.min(at, plan.length), 0, { type: 'check_profile' });
      log(`health check: due this session (step ${Math.min(at, plan.length - 1) + 1} of ${plan.length})${profileCheck.force ? ' — FORCED profile walk (test)' : ''}.`);
      // A shadowbanned account still has its brand comments' last view counts
      // taken, once (store.viewsDueDespiteShadowban).
      profileCheck.viewsDue = await store.viewsDueDespiteShadowban(job.accountId).catch(() => false);
    }
    // Bot self-check, when switched on for the account (botcheck.mjs).
    if (jc.botCheck) await store.saveBotCheck(jc.ref, await runBotCheck(browser, 'before', { log, returnTo: page }));

    const ctx = {
      ageGate: await ageGateState(job, log),
      subreddit: job.subreddit || '',
      expectedUsername: job.expectedUsername || '',
      // Communities this account will comment in: the only ones the commenting
      // limits block a join for. Absent on older jobs, which join strictly.
      commentCommunities: Array.isArray(job.commentCommunities)
        ? new Set(job.commentCommunities.map((s) => String(s).toLowerCase()))
        : null,
      get dryRun() {
        return jc.dryRun;
      },
      cancel: jc.cancel,
      log,
      profileCheck: { force: profileCheck.force === true, viewsDue: profileCheck.viewsDue === true },
    };
    log(`warm-up plan: ${plan.length} step(s) — ${plan.map((s) => s.type).join(' → ')}`);

    let trace = [];
    try {
      const res = await runPlan(page, plan, ctx);
      trace = res.trace || [];
    } catch (e) {
      // A warm-up primitive should never throw, but open_home/scroll_feed are
      // shared with posting and are not wrapped. Keep the partial trace: a
      // session that got 8 steps in is still a session, and the trace is what
      // stuck-detection reads later.
      if (e.humanCheck || e.cancelled) throw e; // a warm-up stops here too, and says why
      trace = e.trace || [];
      log(`warm-up: stopped early — ${e.message}`);
    }
    // A warm-up visits communities all session, so it is what changes Recent
    // most. Same reading the posting path takes — see writeRecentSnapshot.
    await store.writeRecentSnapshot(job.accountId, await readRecentCommunities(page));
    const healthFlags = await recordHealth({ page, job, jc, ctx, log });
    // An account added without its Reddit username: read it off the page the
    // session is already on (<shreddit-app logged-in-username>) — no extra page,
    // no visit to the profile. ONCE per account: the account doc is checked
    // first (sessions queued before the name was saved carry none), and once a
    // name is saved every later job carries it, so this never runs again.
    if (!job.expectedUsername && !(await store.usernameOf(job.accountId))) {
      const { who } = pickLoggedInUser(await readLoggedInUser(page), '');
      if (who && (await store.fillUsernameIfBlank(job.accountId, who))) log(`username: recorded u/${who} from the open page (the account had none).`);
    }
    if (jc.botCheck) await store.saveBotCheck(jc.ref, await runBotCheck(browser, 'after', { log, returnTo: page }));
    if (jc.botCheck && botLabUrl()) await store.saveBotCheck(jc.ref, await runBotCheck(browser, 'lab', { log, returnTo: page }));

    const visibility = vis.stop();
    log(`visibility: hidden in ${visibility.hidden} of ${visibility.samples} samples (${visibility.hiddenPct}%), unfocused in ${visibility.unfocused}.`);
    const summary = {
      visibility,
      planned: plan.length,
      ran: trace.length,
      skipped: trace.filter((t) => t.skipped).length,
      failed: trace.filter((t) => t.ok === false).length,
      upvoted: trace.filter((t) => t.upvoted === true).length,
      // The LIVE switch as of this session — deliberately not job.dryRun, which
      // nothing writes. Reading it off the job made the first real run record
      // itself as live when it was a dry run, which would have made the whole
      // history untrustworthy.
      dryRun: jc.dryRun,
      // A dry run places no votes and that is not a failure. Counting intent
      // separately stops "allowed 1, placed 0" reading as a drifted selector —
      // the one signal stuck-detection is meant to key on.
      wouldUpvote: trace.filter((t) => t.dryRun === true).length,
      // Joins CONFIRMED by re-reading the button, not merely clicked.
      joined: trace.filter((t) => t.type === 'join_subreddit' && t.joined === true).length,
      // Skipped because the account already followed it — expected and healthy,
      // not a miss. Kept separate so it cannot be mistaken for a drifted selector.
      alreadyJoined: trace.filter((t) => t.type === 'join_subreddit' && t.reason === 'already-joined').length,
      // Health flags RAISED this session (new ones only — a flag already up is
      // not news). The activity view reads this.
      ...(healthFlags.length ? { healthFlags } : {}),
    };
    return { trace, summary };
  } finally {
    vis?.stop();
    browser.disconnect();
  }
}

// ---- Job processing ----
const deferLogged = {};
let postedSession = 0;
let queuedCount = 0;

/**
 * Every job in flight, by id.
 *
 * ════════════════════════════════════════════════════════════════════════════
 * SEVERAL JOBS, EACH WITH ITS OWN CONTEXT
 *
 * This used to be one `currentJob` and one global `dryRun`, which was only
 * correct because one job ran at a time. Now each running job has a context
 * (`jc`) that carries its own id, its own log prefix, its own stage, and its own
 * view of dry run:
 *
 *   jc.dryRun === (dry run when it was CLAIMED) || (dry run NOW)
 *
 * so switching dry run ON stops a job already in flight at its next check —
 * posting code reads it at the moment of submit — while switching it OFF never
 * turns a job that started as a rehearsal into a real post halfway through.
 * ════════════════════════════════════════════════════════════════════════════
 */
const running = new Map();
const FAILURE_LOG_LINES = 40;


function makeJobContext(ref, job, keys) {
  const platform = jobPlatform(job);
  const claimDry = dryRunNow(platform);
  const info = {
    jobId: ref.id,
    kind: jobKind(job),
    platform,
    subreddit: job.subreddit || '',
    expectedUsername: job.expectedUsername || '',
    startedAtMs: Date.now(),
    stage: 'claimed',
  };
  const tag = `[${ref.id.slice(0, 6)}${job.expectedUsername ? ` u/${job.expectedUsername}` : ''}]`;
  // The last lines this job logged, kept so a failure can be saved WITH its log
  // (the panel's own buffer is in memory and is gone once the server sleeps).
  const logTail = [];
  return {
    ref,
    job,
    keys,
    info,
    cancel: makeCancel(),
    jobId: ref.id,
    platform,
    postSurface,
    logTail,
    log: (...a) => {
      rootLog(tag, ...a);
      logTail.push(`${new Date().toISOString().slice(11, 19)} ${a.map((x) => (typeof x === 'string' ? x : String(x?.message ?? x))).join(' ')}`.slice(0, 400));
      if (logTail.length > FAILURE_LOG_LINES) logTail.shift();
    },
    get dryRun() {
      return claimDry || dryRunNow(platform);
    },
    setStage(stage) {
      info.stage = stage;
      // Straight onto the job as well as into the next agent heartbeat, so the
      // job row says what it is doing without waiting for the ticker.
      void store.beatJob(ref, stage);
    },
  };
}

// Free space on the drive AdsPower keeps its profiles on (the user's home), for
// Engage's warning. Read at most every 5 minutes; null where it cannot be read.
let diskCache = { atMs: 0, freeGb: null, totalGb: null };
function diskSpace() {
  if (Date.now() - diskCache.atMs < 5 * 60_000) return diskCache;
  try {
    const st = statfsSync(homedir());
    diskCache = { atMs: Date.now(), freeGb: Math.round(((st.bavail * st.bsize) / 1024 ** 3) * 10) / 10, totalGb: Math.round((st.blocks * st.bsize) / 1024 ** 3) };
  } catch {
    diskCache = { atMs: Date.now(), freeGb: null, totalGb: null };
  }
  return diskCache;
}

const beat = () =>
  store.heartbeat({
    disk: (({ freeGb, totalGb }) => ({ freeGb, totalGb }))(diskSpace()),
    // Reddit's effective switch, for the existing chip. A failed control read
    // shows as dry run, which is what the agent is actually doing.
    dryRun: dryRunNow('reddit'),
    queued: queuedCount,
    postedSession,
    pid: process.pid,
    agentId: AGENT_ID,
    slots: MAX_CONCURRENT,
    running: [...running.values()].map((r) => ({ ...r.jc.info })),
    platforms: PLATFORMS,
  });

/** Keep the agent doc fresh even while every slot is busy and the loop sleeps. */
function startAgentTicker() {
  const t = setInterval(() => {
    beat().catch(() => {});
  }, HEARTBEAT_MS);
  t.unref?.();
  return () => clearInterval(t);
}

// ---- AdsPower profile → IP --------------------------------------------------
//
// The IP lock is only as good as knowing which IP a profile uses, so that comes
// from AdsPower itself rather than from a field somebody types into Engage.
// Refreshed every few minutes; one paged list call, through the same rate-limit
// chain as every other AdsPower call.
//
// ⚠️ IF THE MAP CANNOT BE READ, NOTHING IS CLAIMED. A job whose IP is unknown
// cannot be proven not to collide with one already running — and with AdsPower
// unreachable it could not open a profile anyway. Holding a job queued costs a
// delay; running it on a guess could put two accounts on one IP at once.
const profiles = { byId: new Map(), list: [], loadedAt: 0, ok: false, error: '' };

async function refreshProfiles(force = false) {
  if (!force && profiles.ok && Date.now() - profiles.loadedAt < PROFILE_REFRESH_MS) return;
  try {
    const byId = new Map();
    const all = [];
    for (let page = 1; page <= 50; page += 1) {
      const data = await adspower(`/api/v1/user/list?page=${page}&page_size=100`);
      const list = Array.isArray(data?.list) ? data.list : [];
      for (const prof of list) {
        if (prof?.user_id) byId.set(String(prof.user_id), { ipKeys: ipKeysFromAdsPower(prof, AGENT_ID) });
      }
      all.push(...list);
      if (list.length < 100) break;
    }
    const was = profiles.ok;
    Object.assign(profiles, { byId, list: all, loadedAt: Date.now(), ok: true, error: '' });
    await publishInventory(all);
    if (!was) log(`AdsPower: ${byId.size} profile(s) read — IP locks active.`);
  } catch (e) {
    // A recent map is still true: profiles do not change proxy every minute.
    // Past twice the refresh window it is too old to vouch for a new claim.
    const tooOld = Date.now() - profiles.loadedAt > PROFILE_REFRESH_MS * 2;
    if (tooOld && profiles.ok) log(`AdsPower profile list unreadable (${e.message}) — not claiming until it answers.`);
    if (tooOld) Object.assign(profiles, { ok: false, error: e.message });
  }
}

// ---- AdsPower work from Engage: proxy tests and new profiles ----

let lastInventory = '';
let lastProxies = '';
/** Groups and profile names for Engage's form, and (separately, server-only)
 *  each profile's proxy host and port. Never fails the refresh. */
async function publishInventory(all) {
  try {
    const proxies = adsPowerProxyMap(all);
    const proxyKey = JSON.stringify(proxies);
    if (proxyKey !== lastProxies) {
      await store.publishAdsPowerProxies(proxies);
      lastProxies = proxyKey;
    }
  } catch (e) {
    log(`AdsPower proxies for Engage not published: ${e.message}`);
  }
  try {
    const data = await adspower('/api/v1/group/list?page=1&page_size=100');
    const inv = adsPowerInventory(all, Array.isArray(data?.list) ? data.list : []);
    const key = JSON.stringify(inv);
    if (key === lastInventory) return;
    await store.publishAdsPowerInventory(inv);
    lastInventory = key;
  } catch (e) {
    log(`AdsPower groups/profiles for Engage not published: ${e.message}`);
  }
}

/** One request through the proxy, from this server, with curl (on Windows since
 *  2018, and on macOS): the exit IP and where it is. */
async function testProxy(proxy) {
  const scheme = proxy.type === 'socks5' ? 'socks5h' : proxy.type === 'https' ? 'https' : 'http';
  const args = ['-sS', '--max-time', '25', '--proxy', `${scheme}://${proxy.host}:${proxy.port}`];
  if (proxy.user) args.push('--proxy-user', `${proxy.user}:${proxy.password}`);
  args.push('https://ipinfo.io/json');
  const { stdout } = await promisify(execFile)('curl', args, { windowsHide: true, timeout: 30_000 }).catch((e) => {
    // curl's own message ("Proxy CONNECT aborted", "Could not resolve proxy"),
    // never the command line — it holds the password.
    throw new Error(String(e?.stderr || e?.message || 'the proxy did not answer').split('\n')[0].replace(/^curl: \(\d+\) /, '').slice(0, 200));
  });
  const info = readIpInfo(stdout);
  if (!info) throw new Error('the proxy answered, but not with an IP — check the login.');
  return info;
}

async function runProfileTask({ ref, task }) {
  if (task.kind === 'proxy-test') {
    try {
      const info = await testProxy(task.proxy || {});
      await refreshProfiles(true);
      // A rotating proxy changes IP on every connection, so nothing can be "in use".
      const usedBy = task.rotating ? [] : proxyUsersOf(profiles.list, task.proxy, info.ip);
      log(`proxy test: exit ${info.ip} (${info.city}, ${info.country})${usedBy.length ? ` — already used by ${usedBy.join(', ')}` : ''}`);
      await store.finishProfileTask(ref, { status: 'done', result: { ...info, usedBy } });
    } catch (e) {
      log(`proxy test failed: ${e.message}`);
      await store.finishProfileTask(ref, { status: 'failed', error: `The proxy test failed: ${e.message}` });
    }
    return;
  }
  if (task.kind === 'create-profile') {
    try {
      // v2 is AdsPower's current create call; an AdsPower too old to have it
      // answers with no JSON at all ("unknown error"), and v1 takes the same body.
      const data = await adspower('/api/v2/browser-profile/create', task.body).catch((e) =>
        /unknown error|not found|404/i.test(e.message) ? adspower('/api/v1/user/create', task.body) : Promise.reject(e),
      );
      const profileId = String(data?.profile_id ?? data?.id ?? '');
      if (!profileId) throw new Error('AdsPower did not return the new profile id.');
      await store.linkCreatedProfile(task.accountId, profileId);
      await store.finishProfileTask(ref, { status: 'done', result: { profileId } });
      log(`created AdsPower profile ${profileId} for account ${task.accountId}.`);
      await refreshProfiles(true);
    } catch (e) {
      const why = String(e.message || e).replace(/^AdsPower API [^:]+: /, '');
      log(`could not create the AdsPower profile for account ${task.accountId}: ${why}`);
      await store.failCreatedProfile(task.accountId, `AdsPower refused: ${why}`).catch(() => {});
      await store.finishProfileTask(ref, { status: 'failed', error: `AdsPower refused: ${why}` });
    }
    return;
  }
  if (task.kind === 'update-remark') {
    // The owner edited the account's comment in Engage: copy it into the
    // profile's remark. v2 first, v1 for an older AdsPower (same as create).
    const { profileId = '', remark = '' } = task.body || {};
    try {
      if (!profileId) throw new Error('no AdsPower profile id on the task.');
      await adspower('/api/v2/browser-profile/update', { profile_id: profileId, remark }).catch((e) =>
        /unknown error|not found|404/i.test(e.message) ? adspower('/api/v1/user/update', { user_id: profileId, remark }) : Promise.reject(e),
      );
      await store.finishProfileTask(ref, { status: 'done', result: { profileId } });
      log(`updated the AdsPower remark of profile ${profileId} (account ${task.accountId}).`);
    } catch (e) {
      const why = String(e.message || e).replace(/^AdsPower API [^:]+: /, '');
      log(`could not update the AdsPower remark for account ${task.accountId}: ${why}`);
      await store.finishProfileTask(ref, { status: 'failed', error: `AdsPower refused: ${why}` });
    }
    return;
  }
  await store.finishProfileTask(ref, { status: 'failed', error: `Unknown task "${task.kind}".` });
}

/** Work through queued tasks one at a time, beside the posting loop. Not
 *  awaited by it, like drainSheetQueue, so a slow proxy never delays a claim. */
let profileTasksBusy = false;
async function drainProfileTasks() {
  if (profileTasksBusy) return;
  profileTasksBusy = true;
  try {
    for (let n = 0; n < 5 && !stopping; n += 1) {
      const claimed = await store.claimProfileTask(AGENT_ID);
      if (!claimed) break;
      await runProfileTask(claimed);
    }
  } catch (e) {
    log(`profile tasks: ${e.message}`);
  } finally {
    profileTasksBusy = false;
  }
}

/** A job's lock keys, or null when they cannot be known right now. */
function keysFor(job) {
  if (!profiles.ok) return null;
  const prof = profiles.byId.get(String(job.adsPowerProfileId || ''));
  // A profile this AdsPower does not have: claim it on account + profile alone
  // and let it fail at "open profile" with its own clear message, as before.
  // It cannot collide on an IP it cannot open.
  return lockKeysFor(job, prof ? prof.ipKeys : null);
}

// `jc.job` is the data the claim transaction already read — no second fetch.
async function processJob(jc) {
  const { ref, job } = jc;
  const log = jc.log;
  const nowMs = Date.now();

  // A platform this agent has no posting code for. Explicit, so a Shopify job
  // queued before its executor exists fails with a reason instead of being
  // driven through the Reddit path.
  if (!PLATFORMS.includes(jc.platform)) {
    return store.failJob(ref, `This agent has no code for platform "${jc.platform}" yet — nothing was done.`);
  }
  if (!job.adsPowerProfileId) return store.failJob(ref, 'No AdsPower profile id on the job.');

  const accountSnap = await store.accountRef(job.accountId).get();
  if (!accountSnap.exists) return store.failJob(ref, 'Account no longer exists.');
  const account = accountSnap.data();
  // Bot self-check (botcheck.mjs): per account, off unless switched on.
  jc.botCheck = jc.platform === 'reddit' && account.botCheck?.enabled === true;
  // THREE KINDS. `comment` is a karma comment: it browses like a warm-up and
  // then posts exactly one thing, so it belongs to neither of the other two —
  // the posting rails would spend a reply slot on it, and the warm-up path
  // cannot post at all (by construction, and that must stay true).
  const kind = jc.info.kind;

  // The rails are re-read HERE, on a fresh account read, and are now safe to
  // read-then-write minutes later: the ACCOUNT lock taken with the claim means
  // no other job for this account can be running in between.
  const defer = async (g) => {
    await store.deferJob(ref, g.retryAtMs);
    const t = Date.now();
    if (!deferLogged[ref.id] || t - deferLogged[ref.id] > 60000) {
      const until = g.retryAtMs ? ` — waiting until ${new Date(g.retryAtMs).toISOString()}` : '';
      log(`${kind === 'comment' ? 'comment job' : 'job'} waiting: ${g.reason}${until}`);
      deferLogged[ref.id] = t;
    }
    return 'deferred';
  };

  // ── AN UNSOLVED HUMAN CHECK ──────────────────────────────────────────────
  // Reddit asked this account to prove it is human, and nobody has marked it
  // solved. Nothing runs from it — not a reply, a comment or a warm-up — and
  // the browser is not even opened: driving it again before a person has
  // looked is exactly how a check turns into a ban.
  if (account.humanCheck && account.humanCheck.status === 'open') {
    log(`refused: ${account.username ? `u/${account.username}` : job.accountId} has an unsolved human check.`);
    if (kind === 'comment') await store.releaseCommentDraft(job, 'approved', 'Held back — the account has an unsolved human check.');
    return store.failJob(
      ref,
      'Not run — this account has an unsolved "prove you are human" check. Solve it in its browser, mark it solved on the account page, then queue this again.',
    );
  }

  // ── SHOPIFY COMMUNITY ────────────────────────────────────────────────────
  // Its own path, before any Reddit rail is consulted: a Shopify job shares
  // nothing with Reddit's plan, warm-up or stats capture.
  if (jc.platform === 'shopify') return processShopifyJob(jc, account, defer);

  if (kind === 'warmup') {
    // The POSTING rails deliberately do NOT apply. dailyCap and
    // minIntervalMinutes count submitted comments; letting a browse consume a
    // posting slot would silently throttle real replies. The STATUS rails still
    // apply — never drive a banned or flagged account anywhere.
    if (account.status === 'banned' || account.status === 'flagged') {
      return store.failJob(ref, `Account ${account.status} — not browsing from it.`);
    }
  } else if (kind === 'comment') {
    if (account.status === 'banned' || account.status === 'flagged') {
      return store.failJob(ref, `Account ${account.status} — not commenting from it.`);
    }
    const g = commentGate(account, nowMs);
    if (!g.ok) return g.hard ? store.failJob(ref, g.reason) : defer(g);
  } else {
    const g = gate(account, nowMs);
    if (!g.ok) return g.hard ? store.failJob(ref, g.reason) : defer(g);
  }

  let data;
  jc.setStage('opening profile');
  try {
    data = await startProfile(job.adsPowerProfileId);
  } catch (e) {
    return store.failJob(ref, `AdsPower could not open profile ${job.adsPowerProfileId}: ${e.message}`);
  }
  const wsEndpoint = data?.ws?.puppeteer;
  if (!wsEndpoint) return store.failJob(ref, 'AdsPower did not return a Puppeteer endpoint.');
  await sleep(1500);

  // --- warm-up: browse, then stop. Never reaches the posting path below. ---
  if (kind === 'warmup') {
    jc.setStage(`warming up${job.subreddit ? ` · r/${job.subreddit}` : ''}`);
    let out;
    try {
      out = await runWarmupSession({ wsEndpoint, job, jc });
      // Cancelled after the last step: skip the extra reads and the write-back.
      if (jc.cancel.requested) throw new CancelledError();
    } catch (e) {
      if (e.humanCheck) return haltForHumanCheck(jc, job, e);
      if (CLOSE_AFTER) await stopProfile(job.adsPowerProfileId);
      // Already marked cancelled by Engage; recording anything here would undo that.
      if (e.cancelled || jc.cancel.requested) {
        log('warm-up stopped — cancelled by an operator.');
        return 'done';
      }
      return store.failJob(ref, e.message, e.trace);
    }

    // Reconcile what the account really follows — occasionally, and the first
    // time regardless: until its Communities list has been read once, nothing
    // knows what the account joined by hand.
    if (shouldCaptureStats(account, Date.now()) || account.joinedOnRedditAt == null) {
      jc.setStage('reading followed communities');
      try {
        const subs = await captureFollowedSubreddits({ wsEndpoint, jc });
        if (subs.length) await store.writeJoinedSnapshot(job.accountId, subs);
      } catch (e) {
        log(`warm-up follow-state capture skipped: ${e.message}`);
      }
    }

    if (CLOSE_AFTER) await stopProfile(job.adsPowerProfileId);
    await store.completeWarmupRun(ref, job, out);
    const s = out.summary;
    log(`warm-up done — ${s.ran}/${s.planned} step(s), ${s.skipped} skipped, ${s.upvoted} upvote(s)${s.dryRun ? ' [DRY RUN]' : ''}.`);
    return 'done';
  }

  // --- karma comment: browse to the thread, post one comment, stop. ---
  if (kind === 'comment') {
    jc.setStage(`commenting in r/${job.subreddit || '?'}`);
    let out;
    try {
      out = await postViaNewReddit({ wsEndpoint, job, allow: COMMENT_TYPES, jc });
    } catch (e) {
      if (e.humanCheck) {
        await store.releaseCommentDraft(job, 'approved', 'Stopped by a human check — not posted.');
        return haltForHumanCheck(jc, job, e);
      }
      if (CLOSE_AFTER) await stopProfile(job.adsPowerProfileId);
      await store.releaseCommentDraft(job, 'failed', e.message);
      await store.saveFailureEvidence(ref, jc.logTail, jc.failureEvidence);
      return store.failJob(ref, e.message, e.trace);
    }

    if (CLOSE_AFTER) await stopProfile(job.adsPowerProfileId);

    if (out.dryRun) {
      await store.releaseCommentDraft(job, 'approved', 'Dry run — typed but not submitted.');
      await store.failJob(ref, 'Dry run — typed but did not submit. Turn off Dry run on the Accounts page, then approve it again.', out.trace);
      log('comment job DRY_RUN complete (not posted).');
      return 'done';
    }

    // A plan can finish having SKIPPED its terminal step. Recording that as
    // posted would invent a comment in the account's history.
    if (!out.ok) {
      await store.releaseCommentDraft(job, 'failed', 'The comment step did not run.');
      await store.saveFailureEvidence(ref, jc.logTail, jc.failureEvidence);
      return store.failJob(ref, 'The plan finished without posting the comment.', out.trace);
    }

    await store.completeCommentJob(ref, job, account, out.permalink, out.trace);
    postedSession += 1;
    log(`comment job POSTED ${out.permalink || job.threadUrl}`);
    return 'done';
  }

  let result;
  jc.setStage(`posting to r/${job.subreddit || '?'}`);
  try {
    result = await postViaNewReddit({ wsEndpoint, job, jc });
  } catch (e) {
    if (e.humanCheck) return haltForHumanCheck(jc, job, e);
    if (CLOSE_AFTER) await stopProfile(job.adsPowerProfileId);
    await store.saveFailureEvidence(ref, jc.logTail, jc.failureEvidence);
    return store.failJob(ref, e.message, e.trace);
  }

  if (CLOSE_AFTER) await stopProfile(job.adsPowerProfileId);

  if (result.dryRun) {
    await store.failJob(
      ref,
      'Dry run — typed but did not submit. Turn off Dry run on the Accounts page to post for real, then Post again.',
      result.trace,
    );
    log('DRY_RUN complete (not posted).');
    return 'done';
  }

  await store.writeSuccess(ref, job, account, result.permalink, result.trace);
  postedSession += 1;
  log(`POSTED ${result.permalink || job.threadUrl}`);
  await recordSheetRow(ref, jc.log);
  return 'done';
}

/**
 * A reply on the Shopify Community.
 *
 * Replies only — there is no Shopify warm-up or karma routine. The account must
 * BE a Shopify Community account: the job was checked when it was queued, and is
 * checked again here because an account's platform is what decides which site
 * the agent drives it on. The posting rails are the same counters as Reddit's,
 * on that account's own document.
 *
 * Dry run is `jc.dryRun` for platform 'shopify' — anything but an explicit
 * `dryRunByPlatform.shopify === false` — read again at the moment of submit.
 */
async function processShopifyJob(jc, account, defer) {
  const { ref, job } = jc;
  const log = jc.log;
  if (account.platform !== 'shopify') {
    return store.failJob(ref, 'The job names an account that is not a Shopify Community account — nothing was done.');
  }
  if (jc.info.kind !== 'post') {
    return store.failJob(ref, `Shopify Community jobs can only be replies (got "${job.kind}") — nothing was done.`);
  }
  if (account.status === 'banned' || account.status === 'flagged') {
    return store.failJob(ref, `Account ${account.status} — not posting from it.`);
  }
  const g = gate(account, Date.now());
  if (!g.ok) return g.hard ? store.failJob(ref, g.reason) : defer(g);

  let data;
  jc.setStage('opening profile');
  try {
    data = await startProfile(job.adsPowerProfileId);
  } catch (e) {
    return store.failJob(ref, `AdsPower could not open profile ${job.adsPowerProfileId}: ${e.message}`);
  }
  const wsEndpoint = data?.ws?.puppeteer;
  if (!wsEndpoint) return store.failJob(ref, 'AdsPower did not return a Puppeteer endpoint.');
  await sleep(1500);

  jc.setStage('replying on the Shopify Community');
  let result;
  try {
    result = await postToShopify({ puppeteer, wsEndpoint, job, jc });
  } catch (e) {
    if (CLOSE_AFTER) await stopProfile(job.adsPowerProfileId);
    return store.failJob(ref, e.message, e.trace);
  }
  if (CLOSE_AFTER) await stopProfile(job.adsPowerProfileId);

  if (result.dryRun) {
    await store.failJob(
      ref,
      'Dry run — opened the thread, verified the account, typed the reply and emptied the composer. Nothing was submitted. Turn Shopify posting live in the module settings to post for real.',
      result.trace,
    );
    log('Shopify DRY_RUN complete (not posted).');
    return 'done';
  }
  if (!result.ok) return store.failJob(ref, 'The plan finished without posting the reply.', result.trace);

  await store.writeShopifySuccess(ref, job, account, result.permalink, result.trace);
  postedSession += 1;
  log(`Shopify POSTED ${result.permalink}`);
  await recordSheetRow(ref, jc.log);
  return 'done';
}

/** Set when an operator cancels the job in Engage. `promise` rejects the moment
 *  that happens, so the plan executor can race a long step against it. */
function makeCancel() {
  let reject;
  const promise = new Promise((_, r) => (reject = r));
  promise.catch(() => {}); // only ever observed through the executor's race
  const cancel = {
    requested: false,
    promise,
    trigger() {
      if (cancel.requested) return;
      cancel.requested = true;
      reject(new CancelledError());
    },
  };
  return cancel;
}

/** Listen to the job document and trip `jc.cancel` the moment Engage marks it
 *  cancelled — a listener, not the 20s heartbeat, so Cancel takes effect at once.
 *  Returns the unsubscribe. */
function watchForCancel(ref, jc) {
  return ref.onSnapshot(
    (snap) => {
      if (snap.exists && snap.data().status === 'cancelled' && !jc.cancel.requested) {
        jc.log('cancelled by an operator — stopping now.');
        jc.cancel.trigger();
      }
    },
    (e) => jc.log(`cancel watch unavailable: ${e.message}`),
  );
}

/**
 * Run one claimed job in the background, with its own heartbeat.
 *
 * Never awaited by the loop — that is what lets the loop fill the next slot.
 * Every path out of here frees the slot; an exception fails the job with an
 * honest "outcome unknown" rather than leaving it claimed until reclaim.
 */
function launch(ref, job, keys) {
  const jc = makeJobContext(ref, job, keys);
  const beatTimer = setInterval(() => void store.beatJob(ref, jc.info.stage), JOB_HEARTBEAT_MS);
  beatTimer.unref?.();
  // Only warm-ups stop part-way: they post nothing, so stopping mid-browse is
  // always safe. A reply cancelled mid-run still runs to the end, as before.
  const unwatchCancel = jc.info.kind === 'warmup' ? watchForCancel(ref, jc) : () => {};
  running.set(ref.id, { jc, beatTimer });
  jc.log(`started ${jc.info.kind}${jc.info.subreddit ? ` r/${jc.info.subreddit}` : ''} — ${running.size}/${MAX_CONCURRENT} slot(s) busy${jc.dryRun ? ' [dry-run]' : ''}`);
  void beat();

  processJob(jc)
    .then((outcome) => {
      if (outcome === 'deferred') queuedCount += 1;
    })
    .catch(async (e) => {
      jc.log('job crashed:', e?.stack || e?.message || e);
      // Outcome unknown by construction: the crash may have come after a submit.
      await store
        .failJob(ref, `Agent error mid-job (${String(e?.message || e).slice(0, 200)}) — outcome unknown. Check the account before retrying; it may already be up.`)
        .catch(() => {});
    })
    .finally(() => {
      clearInterval(beatTimer);
      unwatchCancel();
      running.delete(ref.id);
      void beat();
    });
}

// ---- The tracking sheet ----
//
// ⚠️ EVERYTHING HERE RUNS AFTER A COMMENT IS ALREADY POSTED, AND NOTHING HERE
// CAN FAIL A JOB. A sheet that is unshared, an API that is not enabled, a
// laptop that lost its network: the comment is still up, the job still says
// posted, and the row simply stays pending for a later poll. Treating a
// bookkeeping failure as a posting failure would be the worst kind of wrong —
// it would invite somebody to post the same reply twice.
//
// One client per process; google-auth-library refreshes the token itself. It
// is built on first use, so an agent whose projects log to no sheet never
// touches Google at all.
let sheetsApi = null;
const sheets = () => (sheetsApi ??= createSheets({ serviceAccount }));

/**
 * Append one posted comment to its project's sheet.
 *
 * The claim (and the Mention ID) come from a transaction in agent-core, so two
 * jobs finishing together cannot take the same number. Returns true if the row
 * is in the sheet when this returns.
 */
async function recordSheetRow(ref, logLine = log) {
  let claim;
  try {
    claim = await store.claimSheetRow(ref, Date.now(), SHEET_CLAIM_STALE_MS);
  } catch (e) {
    logLine(`sheet: could not claim a row — ${e.message}`);
    return false;
  }
  if (!claim) return false;

  const mention = mentionId(claim.mentionPrefix, claim.number);
  try {
    const api = sheets();
    await api.ensureTab(claim.spreadsheetId, claim.tabName);
    await api.ensureHeader(claim.spreadsheetId, claim.tabName);

    // A retry means an earlier attempt may have appended the row and died
    // before it could say so. Look for it before writing it again: the Mention
    // ID when the project numbers its rows, the permalink when it does not.
    if (claim.retry) {
      const [column, needle] = mention
        ? [await api.column(claim.spreadsheetId, claim.tabName, 'B'), mention]
        : [await api.column(claim.spreadsheetId, claim.tabName, 'G'), claim.permalink];
      if (needle && column.includes(needle)) {
        logLine(`sheet: ${needle} is already in the sheet — not writing it twice.`);
        await store.sheetRowWritten(ref, claim.projectId, Date.now());
        return true;
      }
    }

    await api.append(
      claim.spreadsheetId,
      claim.tabName,
      rowValues({ payload: claim.payload, mention, postedAtMs: claim.postedAtMs, permalink: claim.permalink }),
    );
    await store.sheetRowWritten(ref, claim.projectId, Date.now());
    logLine(`sheet: logged ${mention || 'the reply'} to "${claim.tabName}".`);
    return true;
  } catch (e) {
    const attempts = claim.attempts + 1;
    const giveUp = attempts >= SHEET_MAX_ATTEMPTS;
    await store
      .sheetRowFailed(ref, claim.projectId, e.message, attempts, SHEET_MAX_ATTEMPTS)
      .catch(() => {});
    logLine(
      `sheet: the comment IS posted but its row was not written (${attempts}/${SHEET_MAX_ATTEMPTS}) — ${e.message}` +
        (giveUp ? ' Not retrying; use "Retry failed rows" on the project page once it is fixed.' : ''),
    );
    return false;
  }
}

/**
 * Rows left over from an earlier poll — or an earlier run of the agent.
 *
 * NEVER awaited by the poll loop. A sheet that is slow must not delay claiming
 * the next job, for the same reason nothing here may fail one: posting is the
 * work, and this is the paperwork. The guard keeps one sweep in flight at a
 * time, so a slow sweep cannot pile up behind a 5-second poll.
 */
let sheetDraining = false;
async function drainSheetQueue() {
  if (sheetDraining) return;
  sheetDraining = true;
  try {
    const refs = await store.pendingSheetJobs(10);
    for (const ref of refs) {
      if (stopping) break;
      await recordSheetRow(ref);
    }
  } catch (e) {
    log(`sheet: could not look for unwritten rows — ${e.message}`);
  } finally {
    sheetDraining = false;
  }
}

// ---- Main loop ----
let stopping = false;
process.on('SIGINT', () => (stopping = true));
process.on('SIGTERM', () => (stopping = true));

let controlEverRead = false;
let settleLogged = false;

async function readControlAndSurface() {
  const prevDry = dryRunNow('reddit');
  const prevOk = control.ok;
  const first = !controlEverRead;
  control = await store.readControl();
  if (!control.ok && (first || prevOk)) log(`agents/control unreadable (${control.error}) — treating EVERY platform as dry run until it reads.`);
  if (control.ok && !first && !prevOk) log('agents/control readable again.');
  if (control.ok) controlEverRead = true;
  const nextDry = dryRunNow('reddit');
  if (nextDry !== prevDry) log(`dry-run switched ${nextDry ? 'ON (will not submit)' : 'OFF (posting for real)'}.`);
  // One read of agents/control per poll serves both switches — it used to be
  // read twice.
  postSurface = 'new';
}

// ---- Sleeping when idle ----

/** Is a person connected to this server over Remote Desktop right now? A session
 *  handed back to the server's own screen after a disconnect reads "console" and
 *  does not count. Anything unreadable counts as yes — never sleep on a guess. */
async function operatorConnected() {
  const out = await promisify(execFile)('query', ['user'], { windowsHide: true })
    .then((r) => r.stdout)
    .catch((e) => (typeof e?.stdout === 'string' && e.stdout ? e.stdout : null));
  if (out == null) return true;
  return out.split(/\r?\n/).some((l) => /rdp-tcp#\d+/i.test(l) && /\bActive\b/i.test(l));
}

/** The last decision, so the loop knows whether to restart the idle clock. */
let lastSleepCheck = { sleep: false, busy: true, reason: 'starting' };

/** Decide on the queue first; only when that says "sleep" are the two slower
 *  checks (open human checks, someone connected) worth making. */
async function shouldSleep(claim, idleSinceMs) {
  const args = {
    nowMs: Date.now(),
    idleSinceMs,
    idleMinutes: idleSleepMinutes(control),
    running: running.size,
    waitingDue: claim.queued - claim.notDue,
    nextDueMs: claim.nextDueMs ?? null,
    humanCheckOpen: false,
    operatorConnected: false,
    awakeUntilMs: keptAwakeUntilMs(control),
  };
  lastSleepCheck = sleepDecision(args);
  if (!lastSleepCheck.sleep) return false;
  const taskPending = profileTasksBusy || (await store.anyProfileTaskPending());
  lastSleepCheck = sleepDecision({
    ...args,
    waitingDue: args.waitingDue + (taskPending ? 1 : 0),
    // An open human check no longer keeps the server awake (operator, 2026-12-06):
    // the profile is closed and the person fixes it from their own computer.
    humanCheckOpen: false,
    operatorConnected: await operatorConnected(),
  });
  if (!lastSleepCheck.sleep) log(`staying awake — ${lastSleepCheck.reason}.`);
  return lastSleepCheck.sleep;
}

async function main() {
  log(`agent started — id=${AGENT_ID}, slots=${MAX_CONCURRENT}, DRY_RUN default=${DRY_RUN_DEFAULT} (live switch: agents/control.dryRun), poll=${POLL_INTERVAL_MS}ms, AdsPower=${ADSPOWER_API}, project=${serviceAccount.project_id}`);
  if (serviceAccount.project_id !== 'motherlink-engage') {
    log(`ERROR: this key is for "${serviceAccount.project_id}", not motherlink-engage.`);
    log('Point SERVICE_ACCOUNT_PATH at the Engage admin key (~/.config/motherlink-engage/admin.json), then restart.');
    process.exit(1);
  }
  await store.ensureControl(DRY_RUN_DEFAULT);
  queueView.start();
  await readControlAndSurface();
  log(`posting surface: ${postSurface}`);

  try {
    await db.collection('agents').doc('agent').set(
      {
        lastSeenAt: FieldValue.serverTimestamp(),
        dryRun: dryRunNow('reddit'),
        queued: 0,
        postedSession: 0,
        pid: process.pid,
        agentId: AGENT_ID,
        slots: MAX_CONCURRENT,
        running: [],
        // Clear anything left by an agent that died mid-job.
        current: FieldValue.delete(),
        // Awake again after an idle sleep.
        asleep: false,
        asleepAt: FieldValue.delete(),
      },
      { merge: true },
    );
    log(`connected to Engage — heartbeat written (reddit dry-run is ${dryRunNow('reddit') ? 'ON' : 'OFF — posting for real'}).`);
  } catch (e) {
    log(`ERROR: connected but could NOT write agents/agent: ${e.message}`);
    log('The key likely lacks write access. Use the Engage ADMIN key, not a read-only one.');
    process.exit(1);
  }

  // Self-update (updater.mjs): only where AUTO_UPDATE=1. Never interrupts a job.
  const updater = createUpdater({
    log,
    report: (fields) => db.collection('agents').doc('agent').set(fields, { merge: true }).catch(() => {}),
  });
  await updater.startup();

  const stopTicker = startAgentTicker();
  let lastPollLog = '';
  let idleSinceMs = Date.now();
  if (SLEEP_WHEN_IDLE) log(`sleeps when idle — after ${idleSleepMinutes(control)} min with nothing to do (live setting: agents/control.idleSleepMinutes).`);

  while (!stopping) {
    try {
      await readControlAndSurface();
      await refreshProfiles();

      const cleared = await store.reclaimStalePosting(STALE_POSTING_MS, Date.now(), STALE_WARMUP_MS, {
        heartbeatStaleMs: HEARTBEAT_STALE_MS,
        isRunningHere: (id) => running.has(id),
      });
      if (cleared) log(`cleared ${cleared} stuck 'posting' job(s) → failed; review and Post again in the UI if needed.`);

      // Rows whose append failed, or whose agent died between posting and
      // writing. Deliberately not awaited — see drainSheetQueue.
      void drainSheetQueue();
      // Proxy tests and new profiles from Engage's account form.
      void drainProfileTasks();

      // Fill free slots. Claims are sequential within this loop, and each is a
      // transaction that re-reads what is running, so a claim always sees the
      // one before it.
      let claim = { queued: 0, blocked: 0, notDue: 0 };
      const settling = SLEEP_WHEN_IDLE && uptime() < SETTLE_AFTER_BOOT_SEC;
      if (settling && !settleLogged) {
        log(`just woke — letting the server settle; first claim in ${Math.ceil(SETTLE_AFTER_BOOT_SEC - uptime())}s.`);
        settleLogged = true;
      }
      // New agent code on main: claim nothing new; install once the running
      // jobs have finished on their own (updater.mjs). Exits on success.
      const holding = await updater.holdClaims();
      if (holding) await updater.installIfIdle(running.size);
      while (running.size < MAX_CONCURRENT && !stopping && !settling && !holding) {
        if (!control.ok) break; // cannot know dry run — claim nothing
        claim = await store.claimNext({
          view: queueView,
          agentId: AGENT_ID,
          keysFor,
          nowMs: Date.now(),
          heartbeatStaleMs: HEARTBEAT_STALE_MS,
          legacyStaleMs: Math.max(STALE_POSTING_MS, STALE_WARMUP_MS),
        });
        if (!claim.ref) break;
        launch(claim.ref, claim.job, claim.keys);
      }
      queuedCount = claim.queued;

      const parts = [`${running.size}/${MAX_CONCURRENT} running`, `${claim.queued} waiting`];
      if (claim.blocked) parts.push(`${claim.blocked} held by a lock`);
      if (claim.notDue) parts.push(`${claim.notDue} scheduled later`);
      if (!profiles.ok) parts.push('AdsPower profiles unknown — not claiming');
      if (!control.ok) parts.push('control unreadable — not claiming');
      if (holding) parts.push('update waiting — not claiming');
      if (dryRunNow('reddit')) parts.push('[dry-run]');
      const line = `poll — ${parts.join(', ')}`;
      // Only when something changed: with jobs running for minutes, an
      // identical line every five seconds buries the job logs.
      if (line !== lastPollLog) log(line);
      lastPollLog = line;
      await beat();

      // Never sleep while settling: the server was woken for a reason.
      if (SLEEP_WHEN_IDLE && settling) idleSinceMs = Date.now();
      if (SLEEP_WHEN_IDLE && !settling && !holding && control.ok && (await shouldSleep(claim, idleSinceMs))) {
        stopTicker();
        await store.markAsleep();
        log('nothing to do — shutting the server down. Engage starts it again when a task is queued.');
        try {
          await promisify(execFile)('shutdown', ['/s', '/t', '5', '/c', 'Motherlink agent: nothing to do, sleeping.'], { windowsHide: true });
        } catch (e) {
          // Already marked asleep with the ticker stopped: exit, and the restart
          // that follows marks it awake again rather than leaving it half-asleep.
          log(`could not shut the server down (${e.message}) — restarting the agent instead.`);
          process.exit(1);
        }
        // Do NOT exit. The keep-alive loop would start a fresh agent within
        // seconds — before Windows has finished shutting down — and that one
        // marks itself awake, so the server went off reading "offline" instead
        // of "asleep". Sit here, claiming nothing, until Windows ends us. If it
        // never does, exit after a while and let the restart recover.
        await sleep(SHUTDOWN_GRACE_MS);
        log(`still running ${SHUTDOWN_GRACE_MS / 60_000} min after asking Windows to shut down — restarting the agent.`);
        process.exit(1);
      }
      if (SLEEP_WHEN_IDLE && lastSleepCheck.busy) idleSinceMs = Date.now();
    } catch (e) {
      log('loop error:', e?.message || e);
    }
    await sleep(POLL_INTERVAL_MS);
  }

  log(`stopping — waiting for ${running.size} running job(s) to finish (no new claims).`);
  while (running.size) await sleep(1000);
  stopTicker();
  queueView.stop();
  log('agent stopped.');
  process.exit(0);
}


// A test script may load this file to run ONE job through the real code
// (processJob) without starting the agent: it sets AGENT_NO_MAIN=1 first.
export { processJob, makeJobContext, keysFor, readControlAndSurface, store };
if (String(process.env.AGENT_NO_MAIN || '').trim() !== '1') main();
