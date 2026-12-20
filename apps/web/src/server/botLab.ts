// Bot lab — a Reddit-like test page the poster agent drives (scroll, Join,
// type, Comment) with its own mouse and keyboard code, scored by outside bot
// detectors that judge BEHAVIOUR on the page itself:
//
//   Google reCAPTCHA v3 — a 0.0 (bot) … 1.0 (human) score per action.
//   Castle (free plan)  — Filter API: bot score, policy action, signals.
//   Cloudflare Turnstile (invisible) — pass/fail only; no score.
//
// Each is optional: with no keys it is reported as "not configured" and the
// rest still runs. The page is off in production unless BOT_LAB_ENABLED=1, so
// a public deploy cannot be used to spend the detectors' free quotas.
//
// Keys come from the environment, or — on the dev machine — from the files the
// operator keeps outside the repo:
//   ~/.config/motherlink-engage/recaptcha.env  RECAPTCHA_SITE_KEY=…  RECAPTCHA_SECRET=…
//   ~/.config/motherlink-engage/castle.env     CASTLE_PUBLISHABLE_KEY=…  CASTLE_API_SECRET=…
//   ~/.config/motherlink-engage/turnstile.env  TURNSTILE_SITE_KEY=…  TURNSTILE_SECRET=…
//   ~/.config/motherlink-engage/webdecoy.env   WEBDECOY_AID=…  WEBDECOY_SID=…  WEBDECOY_ENDPOINT=…
// (WebDecoy reports only to its own dashboard: Detections / Requests.)
import 'server-only';
import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

export function botLabEnabled(): boolean {
  return process.env.NODE_ENV !== 'production' || String(process.env.BOT_LAB_ENABLED || '').trim() === '1';
}

function fileVars(name: string): Record<string, string> {
  try {
    const text = readFileSync(join(homedir(), '.config', 'motherlink-engage', name), 'utf8');
    const out: Record<string, string> = {};
    for (const line of text.split(/\r?\n/)) {
      const m = line.match(/^\s*(?:export\s+)?([A-Z0-9_]+)\s*=\s*(.*?)\s*$/);
      if (m) out[m[1]] = m[2].replace(/^['"]|['"]$/g, '');
    }
    return out;
  } catch {
    return {};
  }
}

export type BotLabKeys = {
  recaptchaSite: string;
  recaptchaSecret: string;
  castlePk: string;
  castleSecret: string;
  webdecoy: { aid: string; sid: string; endpoint: string };
  turnstileSite: string;
  turnstileSecret: string;
};

export function botLabKeys(): BotLabKeys {
  const r = fileVars('recaptcha.env');
  const c = fileVars('castle.env');
  const w = fileVars('webdecoy.env');
  const t = fileVars('turnstile.env');
  const pick = (k: string, f: Record<string, string>) => String(process.env[k] || f[k] || '').trim();
  return {
    recaptchaSite: pick('RECAPTCHA_SITE_KEY', r),
    recaptchaSecret: pick('RECAPTCHA_SECRET', r),
    castlePk: pick('CASTLE_PUBLISHABLE_KEY', c),
    castleSecret: pick('CASTLE_API_SECRET', c),
    webdecoy: { aid: pick('WEBDECOY_AID', w), sid: pick('WEBDECOY_SID', w), endpoint: pick('WEBDECOY_ENDPOINT', w) },
    turnstileSite: pick('TURNSTILE_SITE_KEY', t),
    turnstileSecret: pick('TURNSTILE_SECRET', t),
  };
}

/** Below this reCAPTCHA v3 score an action counts as a bot (Google's own default). */
export const RECAPTCHA_BOT_BELOW = 0.5;
/** At or above this Castle bot score the visit counts as a bot. */
export const CASTLE_BOT_FROM = 0.7;

export type RecaptchaResult = { ok: boolean; score?: number; action?: string; hostname?: string; errors?: string[] };

export async function verifyRecaptcha(secret: string, token: string, ip?: string): Promise<RecaptchaResult> {
  if (!token) return { ok: false, errors: ['no-token'] };
  try {
    const body = new URLSearchParams({ secret, response: token });
    if (ip) body.set('remoteip', ip);
    const res = await fetch('https://www.google.com/recaptcha/api/siteverify', { method: 'POST', body, signal: AbortSignal.timeout(15000) });
    const j = (await res.json()) as Record<string, unknown>;
    return {
      ok: j.success === true,
      score: typeof j.score === 'number' ? j.score : undefined,
      action: typeof j.action === 'string' ? j.action : undefined,
      hostname: typeof j.hostname === 'string' ? j.hostname : undefined,
      errors: Array.isArray(j['error-codes']) ? (j['error-codes'] as unknown[]).map(String) : undefined,
    };
  } catch (e) {
    return { ok: false, errors: [String((e as Error)?.message || e).slice(0, 200)] };
  }
}

export type TurnstileResult = { ok: boolean; hostname?: string; action?: string; errors?: string[] };

/** Cloudflare Turnstile siteverify. Turnstile gives no score: a token passes or it does not. */
export async function verifyTurnstile(secret: string, token: string, ip?: string): Promise<TurnstileResult> {
  if (!token) return { ok: false, errors: ['no-token'] };
  // The page sends "ERR:<code>" when the widget itself failed (Turnstile's client error code).
  if (token.startsWith('ERR:')) return { ok: false, errors: ['widget ' + token.slice(4, 120)] };
  try {
    const body = new URLSearchParams({ secret, response: token });
    if (ip) body.set('remoteip', ip);
    const res = await fetch('https://challenges.cloudflare.com/turnstile/v0/siteverify', { method: 'POST', body, signal: AbortSignal.timeout(15000) });
    const j = (await res.json()) as Record<string, unknown>;
    return {
      ok: j.success === true,
      hostname: typeof j.hostname === 'string' ? j.hostname : undefined,
      action: typeof j.action === 'string' ? j.action : undefined,
      errors: Array.isArray(j['error-codes']) && (j['error-codes'] as unknown[]).length ? (j['error-codes'] as unknown[]).map(String) : undefined,
    };
  } catch (e) {
    return { ok: false, errors: [String((e as Error)?.message || e).slice(0, 200)] };
  }
}

export type CastleResult = {
  ok: boolean;
  status?: number;
  action?: string;
  botScore?: number;
  riskScore?: number;
  signals?: string[];
  error?: string;
};

/** Castle Filter API, for an anonymous action (no user id). */
export async function castleFilter(
  secret: string,
  requestToken: string,
  ctx: { ip: string; headers: Record<string, string> },
): Promise<CastleResult> {
  if (!requestToken) return { ok: false, error: 'no request token from the page' };
  const payload = JSON.stringify({
    type: '$custom',
    name: 'Bot lab comment',
    request_token: requestToken,
    context: { ip: ctx.ip, headers: ctx.headers },
  });
  const send = (auth: string) =>
    fetch('https://api.castle.io/v1/filter', {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: auth },
      body: payload,
      signal: AbortSignal.timeout(15000),
    });
  try {
    // Castle documents HTTP Basic with the secret as the password; some of its
    // newer examples use a Bearer header. Try Basic, fall back on a 401.
    let res = await send('Basic ' + Buffer.from(':' + secret).toString('base64'));
    if (res.status === 401) res = await send('Bearer ' + secret);
    const j = (await res.json().catch(() => ({}))) as Record<string, unknown>;
    if (!res.ok) return { ok: false, status: res.status, error: String(j.message || j.type || res.statusText).slice(0, 200) };
    const scores = (j.scores || {}) as Record<string, { score?: number }>;
    const policy = (j.policy || {}) as { action?: string };
    const signals = j.signals && typeof j.signals === 'object' ? Object.keys(j.signals as object).sort() : [];
    return {
      ok: true,
      status: res.status,
      action: policy.action || (typeof j.action === 'string' ? j.action : undefined),
      botScore: typeof scores.bot?.score === 'number' ? scores.bot.score : undefined,
      riskScore: typeof j.risk === 'number' ? j.risk : typeof scores.account_abuse?.score === 'number' ? scores.account_abuse.score : undefined,
      signals,
    };
  } catch (e) {
    return { ok: false, error: String((e as Error)?.message || e).slice(0, 200) };
  }
}

/** What the page measured itself, from its own event listeners. Numbers only. */
export type LabLocal = Record<string, number>;

/**
 * One verdict out of everything: `details` is booleans (true = a bot sign, the
 * same shape deviceandbrowserinfo returns, so the agent and Activity read both
 * alike) and `scores` the raw numbers.
 */
export function labVerdict(input: {
  recaptcha: { join?: RecaptchaResult; comment?: RecaptchaResult } | null;
  castle: CastleResult | null;
  local: LabLocal;
  botd?: { bot: boolean; botKind?: string; error?: string } | null;
  turnstile?: TurnstileResult | null;
}) {
  const details: Record<string, boolean> = {};
  const scores: Record<string, number> = {};
  const r = input.recaptcha;
  if (r) {
    for (const [k, v] of Object.entries(r)) {
      if (!v) continue;
      if (typeof v.score === 'number') scores[`recaptcha_${k}`] = v.score;
      details[`recaptchaLowScore_${k}`] = !v.ok || typeof v.score !== 'number' || v.score < RECAPTCHA_BOT_BELOW;
    }
  }
  const c = input.castle;
  if (c && c.ok) {
    if (typeof c.botScore === 'number') scores.castle_bot = c.botScore;
    if (typeof c.riskScore === 'number') scores.castle_risk = c.riskScore;
    details.castleBotScoreHigh = typeof c.botScore === 'number' && c.botScore >= CASTLE_BOT_FROM;
    details.castleDenied = c.action === 'deny';
    details.castleChallenged = c.action === 'challenge';
    for (const s of c.signals || []) if (/bot|headless|automation|spoof|tamper/i.test(s)) details[`castle_${s}`] = true;
  }
  if (input.botd && !input.botd.error) details[`botd${input.botd.botKind ? '_' + input.botd.botKind : ''}`] = input.botd.bot;
  if (input.turnstile) details.turnstileFailed = !input.turnstile.ok;
  const l = input.local;
  details.untrustedEvents = (l.untrusted || 0) > 0;
  details.clickWithoutMouseMove = (l.clicksWithoutMove || 0) > 0;
  details.exactCentreClicks = (l.clicks || 0) > 0 && (l.centreClicks || 0) === l.clicks;
  details.shiftMissing = (l.shiftedChars || 0) > 0 && (l.shiftedWithoutShift || 0) > 0;
  details.noScrollWheel = (l.scrollPx || 0) > 300 && (l.wheel || 0) === 0;
  for (const [k, v] of Object.entries(l)) if (typeof v === 'number' && Number.isFinite(v)) scores[`local_${k}`] = v;
  const isBot = Object.values(details).some(Boolean);
  return { isBot, details, scores };
}
