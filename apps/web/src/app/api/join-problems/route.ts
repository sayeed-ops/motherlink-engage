import { NextResponse } from 'next/server';
import { requireGlobalPermission, type Caller } from '@/server/auth';
import { withAuth } from '@/server/route';
import { adminDb } from '@/server/admin';

// GET /api/join-problems?days=7 — every join an account tried and did not get,
// across ALL accounts, from the warm-up session traces. One list, so a failed
// join no longer has to be found account by account. Read-only; nothing here
// reads Reddit.

export interface JoinProblem {
  accountId: string;
  label: string;
  username: string;
  subreddit: string;
  reason: string;
  detail: string;
  atMs: number;
  /** A later session joined it, or found it already joined. */
  resolved: boolean;
}

const OK = new Set(['already-joined', 'dry-run']);

export const GET = withAuth(async (req: Request, caller: Caller) => {
  requireGlobalPermission(caller, 'accounts.manage');
  const days = Math.min(30, Math.max(1, Number(new URL(req.url).searchParams.get('days')) || 7));
  const since = Date.now() - days * 864e5;
  const db = adminDb();
  const accounts = await db.collection('accounts').get();
  const problems: JoinProblem[] = [];
  await Promise.all(
    accounts.docs.map(async (a) => {
      const d = a.data() as Record<string, unknown>;
      const joined = new Set(((d.joinedConfirmed as string[] | undefined) ?? []).map((s) => String(s).toLowerCase()));
      const runs = await a.ref.collection('warmupRuns').where('ranAt', '>=', new Date(since)).get();
      for (const r of runs.docs) {
        const rd = r.data() as { ranAt?: { toMillis(): number }; trace?: Record<string, unknown>[]; dryRun?: boolean };
        if (rd.dryRun) continue;
        for (const t of rd.trace ?? []) {
          if (t?.type !== 'join_subreddit' || t.joined === true || t.dryRun === true) continue;
          const reason = String(t.reason ?? 'unknown');
          if (OK.has(reason)) continue;
          const sub = String(t.subreddit ?? '').toLowerCase();
          problems.push({
            accountId: a.id,
            label: String(d.label ?? ''),
            username: String(d.username ?? ''),
            subreddit: sub,
            reason,
            detail: String(t.detail ?? t.checkReason ?? ''),
            atMs: rd.ranAt?.toMillis() ?? 0,
            resolved: !!sub && joined.has(sub),
          });
        }
      }
    }),
  );
  problems.sort((x, y) => y.atMs - x.atMs);
  return NextResponse.json({ days, problems }, { headers: { 'Cache-Control': 'no-store' } });
});
