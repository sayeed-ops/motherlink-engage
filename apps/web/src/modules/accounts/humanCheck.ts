// "Prove you are human" — the one stop the agent never gets past by itself.
//
// When Reddit asks an account to prove it is human, the agent halts the job,
// closes the profile (since 2026-12-06) and records it on the account as an
// OPEN check (flagHumanCheck in apps/poster-agent/agent-core.mjs). From then
// on nothing runs from that account — the agent refuses every job for it, and
// every path in the web app that queues one refuses here first — until a
// person has solved it (from AdsPower on their own computer) and marked it solved on the account
// page.
//
// PURE — the account page, the routes and the tests all read it.

export interface HumanCheck {
  status: 'open' | 'resolved';
  reason: string;
  text: string;
  url: string;
  jobId: string;
  kind: string;
  detectedAtMs: number;
  resolvedAtMs: number | null;
  resolvedBy: string | null;
  resolvedByName: string;
}

/** The account's latest human check, or null if it has never had one. */
export function humanCheckOf(account: Record<string, unknown> | null | undefined): HumanCheck | null {
  const raw = account?.humanCheck as Record<string, unknown> | undefined;
  if (!raw || typeof raw !== 'object') return null;
  const str = (v: unknown) => (typeof v === 'string' ? v : '');
  const num = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? v : null);
  return {
    status: raw.status === 'open' ? 'open' : 'resolved',
    reason: str(raw.reason),
    text: str(raw.text),
    url: str(raw.url),
    jobId: str(raw.jobId),
    kind: str(raw.kind),
    detectedAtMs: num(raw.detectedAtMs) ?? 0,
    resolvedAtMs: num(raw.resolvedAtMs),
    resolvedBy: typeof raw.resolvedBy === 'string' ? raw.resolvedBy : null,
    resolvedByName: str(raw.resolvedByName),
  };
}

/** The agent found the profile signed out of Reddit, or on Reddit's login page —
 *  stopped and flagged the same way as a "prove you are human" check. */
export function isSignedOutCheck(check: HumanCheck | null): boolean {
  return !!check && (check.reason === 'logged out' || check.reason === 'asked to log in');
}

/** One line for a card or a notice. */
export function humanCheckHeadline(check: HumanCheck): string {
  if (isSignedOutCheck(check)) return 'Signed out of Reddit — automation stopped until someone signs in again.';
  if (check.reason === 'Reddit locked the account') return 'Reddit locked this account (reset password) — automation stopped until it is done.';
  if (check.reason === 'Reddit asked to verify the account') return 'Reddit asked to verify this account — automation stopped until it is done.';
  return 'Human check — automation stopped until it is solved.';
}

/** Why nothing may be queued for this account, or null when it may. */
export function humanCheckRefusal(account: Record<string, unknown> | null | undefined): string | null {
  const check = humanCheckOf(account);
  if (!check || check.status !== 'open') return null;
  return 'This account has an unsolved “prove you are human” check. Nothing will run from it until someone solves it in the account’s browser and marks it solved on the account page.';
}
