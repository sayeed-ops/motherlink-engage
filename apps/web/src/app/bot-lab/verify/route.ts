// POST /bot-lab/verify — the test page sends its detector tokens and its own
// measurements; this asks reCAPTCHA and Castle, and returns one verdict in the
// same {isBot, details} shape deviceandbrowserinfo uses. See src/server/botLab.ts.
import { botLabEnabled, botLabKeys, castleFilter, labVerdict, verifyRecaptcha, verifyTurnstile, type LabLocal } from '@/server/botLab';

export const dynamic = 'force-dynamic';

// Headers Castle reads; cookies and anything private are left out.
const PASS = ['user-agent', 'accept', 'accept-language', 'accept-encoding', 'origin', 'referer', 'sec-ch-ua', 'sec-ch-ua-mobile', 'sec-ch-ua-platform', 'sec-fetch-site', 'sec-fetch-mode', 'sec-fetch-dest', 'content-type'];

export async function POST(req: Request) {
  if (!botLabEnabled()) return new Response('Not found', { status: 404 });
  const body = (await req.json().catch(() => ({}))) as {
    recaptcha?: { join?: string; comment?: string };
    castle?: string;
    ip?: string;
    local?: Record<string, unknown>;
    botd?: { bot?: unknown; botKind?: unknown; error?: unknown };
    turnstile?: string;
  };
  const keys = botLabKeys();
  const ipRaw = String(body.ip || '').trim();
  const ip = /^[0-9a-f.:]{3,45}$/i.test(ipRaw) ? ipRaw : (req.headers.get('x-forwarded-for') || '').split(',')[0].trim() || '127.0.0.1';

  const local: LabLocal = {};
  for (const [k, v] of Object.entries(body.local || {})) if (typeof v === 'number' && Number.isFinite(v)) local[k.slice(0, 40)] = v;

  const [join, comment, castle, turnstile] = await Promise.all([
    keys.recaptchaSecret && body.recaptcha?.join ? verifyRecaptcha(keys.recaptchaSecret, String(body.recaptcha.join), ip) : Promise.resolve(undefined),
    keys.recaptchaSecret ? verifyRecaptcha(keys.recaptchaSecret, String(body.recaptcha?.comment || ''), ip) : Promise.resolve(undefined),
    keys.castleSecret
      ? castleFilter(keys.castleSecret, String(body.castle || ''), {
          ip,
          headers: Object.fromEntries(PASS.map((h) => [h, req.headers.get(h)]).filter(([, v]) => v)) as Record<string, string>,
        })
      : Promise.resolve(null),
    keys.turnstileSecret ? verifyTurnstile(keys.turnstileSecret, String(body.turnstile || ''), ip) : Promise.resolve(null),
  ]);
  const recaptcha = keys.recaptchaSecret ? { join, comment } : null;
  const botd = body.botd && typeof body.botd === 'object'
    ? { bot: body.botd.bot === true, botKind: typeof body.botd.botKind === 'string' ? body.botd.botKind.slice(0, 40) : undefined, error: typeof body.botd.error === 'string' ? body.botd.error.slice(0, 120) : undefined }
    : null;
  const verdict = labVerdict({ recaptcha, castle, local, botd, turnstile });
  return Response.json(
    {
      ...verdict,
      ip,
      detectors: {
        recaptcha: keys.recaptchaSecret && keys.recaptchaSite ? recaptcha : 'not configured',
        castle: keys.castleSecret && keys.castlePk ? castle : 'not configured',
        botd: botd ?? 'did not run',
        turnstile: keys.turnstileSecret && keys.turnstileSite ? turnstile : 'not configured',
      },
    },
    { headers: { 'cache-control': 'no-store' } },
  );
}
