// Bot self-check: does this profile, driven by THIS agent, look automated?
//
// Per account, off by default (accounts/{id}.botCheck.enabled, switched on the
// account's Autopilot tab). When on, a warm-up session or a karma comment runs
// two tests from deviceandbrowserinfo.com in a SEPARATE tab of the same
// profile, with the same connection, mouse and keyboard code as the Reddit work:
//
//   before  — /are_you_a_bot: fingerprint and timing signals, nothing typed.
//   after   — /are_you_a_bot_interactions: a login form filled and submitted
//             with humanClickHandle + guardedType, so it scores the agent's
//             own behaviour (mouse, typing rhythm, Shift, CDP mouse leak).
//
// Nothing from that site goes near a Reddit page: its tab opens, is read, and
// closes, and the Reddit tab is brought back to the front. A check that breaks
// is recorded as an error and never fails the job.
//
// The result lands on the job (jobs/{id}.botCheck.before / .after) and Activity
// → Details shows it. Background: docs/AGENT.md → "Looking human to bot checks".

import { humanClickHandle, humanScroll, humanScrollToElement, rand, sleep } from './reddit/helpers.mjs';
import { guardedType } from './typing.mjs';

const SITE = 'https://deviceandbrowserinfo.com';
const PAGES = { before: '/are_you_a_bot', after: '/are_you_a_bot_interactions' };

// The bot lab: Engage's own Reddit-like page (apps/web/src/app/bot-lab), scored
// by Google reCAPTCHA v3 and Castle on the agent's scroll/Join/type/Comment.
// Runs only when BOT_LAB_URL is set (e.g. http://localhost:3010/bot-lab).
export const botLabUrl = () => String(process.env.BOT_LAB_URL || '').trim();
const LAB_COMMENTS = [
  'Going for a short walk after lunch, every day. Helps more than I expected.',
  'Writing tomorrow\'s three tasks down before bed. Mornings got way calmer!',
  'Drinking water first thing. Sounds silly but it stuck.',
  'Leaving the laptop at work. Took a month to stop missing it.',
];

/** The result block the site renders: {"isBot": …, "details": {…}}. */
async function readResult(page, timeoutMs) {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    const raw = await page
      .evaluate(() => {
        const el = [...document.querySelectorAll('pre, code')].find((e) => /"isBot"\s*:/.test(e.textContent || ''));
        return el ? el.textContent : null;
      })
      .catch(() => null);
    if (raw) {
      try {
        return JSON.parse(raw);
      } catch {
        // Still being written; read again.
      }
    }
    await sleep(800);
  }
  return null;
}

/** Turn the site's JSON into what is stored: the verdict and the flags that fired. */
export function summarizeBotResult(json) {
  const details = json && typeof json.details === 'object' && json.details ? json.details : {};
  const flags = Object.entries(details)
    .filter(([, v]) => v === true)
    .map(([k]) => k)
    .sort();
  const clean = {};
  for (const [k, v] of Object.entries(details)) if (typeof v === 'boolean') clean[k] = v;
  const out = { isBot: json?.isBot === true, flags, details: clean };
  // The bot lab also returns raw numbers (reCAPTCHA / Castle scores, its own counts).
  if (json && typeof json.scores === 'object' && json.scores) {
    const scores = {};
    for (const [k, v] of Object.entries(json.scores)) if (typeof v === 'number' && Number.isFinite(v)) scores[k] = v;
    out.scores = scores;
  }
  if (json && typeof json.detectors === 'object' && json.detectors) {
    out.detectors = Object.fromEntries(Object.entries(json.detectors).map(([k, v]) => [k, typeof v === 'string' ? v : v ? 'ran' : 'off']));
  }
  return out;
}

const randomEmail = () => {
  const names = ['alex', 'sam', 'jordan', 'casey', 'riley', 'morgan', 'jamie', 'taylor'];
  return `${names[rand(0, names.length)]}.${rand(1000, 99999)}@example.com`;
};
// The form insists on one of > ! ? @ # $ & in the password, or it will not submit.
const randomPassword = () => `Blue${rand(100, 999)}river!${rand(10, 99)}`;

/** Read a little, Join, read on, then write and send a comment — as on Reddit. */
async function driveLab(page) {
  const need = async (sel) => {
    const h = await page.$(sel);
    if (!h) throw new Error(`the lab page has no ${sel}`);
    return h;
  };
  await humanScroll(page, { steps: rand(1, 3), distance: [150, 400] });
  const join = await need('#lab-join');
  await humanScrollToElement(page, join);
  await sleep(rand(600, 1500));
  await humanClickHandle(page, join);
  await sleep(rand(1500, 3500));
  await humanScroll(page, { steps: rand(3, 6), distance: [250, 650] });
  const box = await need('#lab-comment');
  await humanScrollToElement(page, box);
  await sleep(rand(800, 2000));
  await humanClickHandle(page, box);
  await sleep(rand(300, 800));
  await guardedType(page, LAB_COMMENTS[rand(0, LAB_COMMENTS.length)], {
    isFocused: () => box.evaluate((e) => document.activeElement === e).catch(() => false),
    refocus: () => humanClickHandle(page, box),
  });
  await sleep(rand(900, 2200));
  const send = await need('#lab-submit');
  await humanScrollToElement(page, send);
  await humanClickHandle(page, send);
}

/**
 * What the profile shows sites about the machine: screen, pixel density,
 * window, graphics card, cores. The screen and density follow the computer
 * that opens the profile unless the profile sets them, so this is how the
 * server's real values are learned. Never throws.
 */
export async function readDevice(page) {
  return page
    .evaluate(() => {
      const gl = document.createElement('canvas').getContext('webgl');
      const ext = gl && gl.getExtension('WEBGL_debug_renderer_info');
      return {
        screen: `${screen.width}x${screen.height}`,
        avail: `${screen.availWidth}x${screen.availHeight}`,
        dpr: devicePixelRatio,
        window: `${outerWidth}x${outerHeight}`,
        gpu: ext ? String(gl.getParameter(ext.UNMASKED_RENDERER_WEBGL)).slice(0, 160) : null,
        cores: navigator.hardwareConcurrency,
        memory: navigator.deviceMemory ?? null,
        platform: navigator.platform,
      };
    })
    .catch(() => null);
}

/**
 * Run one phase in a new tab and return the record to store. Never throws.
 * `returnTo` is the Reddit tab, brought back to the front afterwards.
 */
export async function runBotCheck(browser, phase, { log = () => {}, returnTo = null, keepOpen = false } = {}) {
  const startedAtMs = Date.now();
  const url = phase === 'lab' ? botLabUrl() : SITE + PAGES[phase];
  const record = { phase, page: phase === 'lab' ? 'bot-lab' : PAGES[phase], atMs: startedAtMs };
  let page = null;
  try {
    page = await browser.newPage();
    await page.bringToFront().catch(() => {});
    if (!url) throw new Error('BOT_LAB_URL is not set');
    await page.goto(url, { waitUntil: 'networkidle2', timeout: 60000 });
    await sleep(rand(2500, 4500));
    record.device = await readDevice(page);

    if (phase === 'after') {
      const fields = [
        ['#email', randomEmail()],
        ['#password', randomPassword()],
      ];
      for (const [sel, text] of fields) {
        const h = await page.$(sel);
        if (!h) throw new Error(`the test form has no ${sel}`);
        await humanClickHandle(page, h);
        await sleep(rand(250, 600));
        await guardedType(page, text, {
          isFocused: () => h.evaluate((e) => document.activeElement === e).catch(() => false),
          refocus: () => humanClickHandle(page, h),
        });
        await sleep(rand(500, 1300));
      }
      const btn = await page.evaluateHandle(() =>
        [...document.querySelectorAll('button[type=submit]')].find((b) => (b.textContent || '').trim() === 'Login'),
      );
      const el = btn.asElement();
      if (!el) throw new Error('the test form has no Login button');
      await humanClickHandle(page, el);
    }

    if (phase === 'lab') await driveLab(page);

    const json = await readResult(page, phase === 'lab' ? 40000 : 25000);
    if (!json) throw new Error('the site showed no result');
    Object.assign(record, { ok: true, ...summarizeBotResult(json) });
    log(`bot check (${phase}): ${record.isBot ? `FLAGGED — ${record.flags.join(', ') || 'no flag named'}` : 'passed'}.`);
  } catch (e) {
    Object.assign(record, { ok: false, error: String(e?.message || e).slice(0, 300) });
    log(`bot check (${phase}) could not run: ${record.error}`);
  } finally {
    record.tookMs = Date.now() - startedAtMs;
    if (page && !keepOpen) await page.close().catch(() => {});
    if (returnTo) await returnTo.bringToFront().catch(() => {});
  }
  return record;
}
