// Account health flags the agent raises (apps/poster-agent/reddit/profile-check.mjs).
//
//   health.shadowban  — the red "We had a server error…" bar on hovering the
//                       profile icon: the usual sign of a shadowban.
//   health.banBanner  — Reddit's own "account has been banned/suspended" banner.
//   health.ageCheck   — "Yes, Confirm" on Reddit's 18+ birthday check led to an
//                       ID / age-verification step (or anywhere but the
//                       community); the agent backed out and this account no
//                       longer confirms (reddit/age-gate.mjs).
//
// A flag never stops the account: the operator decides. A NEW flag shows loud
// (a red badge) until somebody clicks "Seen"; after that it is a quiet badge, so
// a roster the operator already knows about is not a wall of red.

export type HealthKey = 'shadowban' | 'banBanner' | 'ageCheck';

export interface HealthFlag {
  key: HealthKey;
  label: string;
  text: string;
  seen: boolean;
  firstSeenAtMs: number;
  lastSeenAtMs: number;
  /** Reddit's own message about it, read once from the inbox (ban banner only). */
  message: string;
}

export const HEALTH_LABELS: Record<HealthKey, string> = {
  shadowban: 'Likely shadowbanned',
  banBanner: 'Ban banner',
  ageCheck: 'Age check needed',
};

export function healthFlagsOf(a: Record<string, unknown> | undefined): HealthFlag[] {
  const h = (a?.health ?? {}) as Record<string, unknown>;
  const out: HealthFlag[] = [];
  for (const key of Object.keys(HEALTH_LABELS) as HealthKey[]) {
    const f = h[key] as Record<string, unknown> | undefined;
    if (!f || f.active !== true) continue;
    out.push({
      key,
      label: HEALTH_LABELS[key],
      text: typeof f.text === 'string' ? f.text : '',
      seen: f.seen === true,
      firstSeenAtMs: Number(f.firstSeenAtMs) || 0,
      lastSeenAtMs: Number(f.lastSeenAtMs) || 0,
      message: typeof f.message === 'string' ? f.message : '',
    });
  }
  return out;
}

export const isHealthKey = (v: unknown): v is HealthKey => v === 'shadowban' || v === 'banBanner' || v === 'ageCheck';
