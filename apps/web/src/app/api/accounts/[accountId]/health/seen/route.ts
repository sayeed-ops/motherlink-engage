import { NextResponse } from 'next/server';
import { FieldValue } from 'firebase-admin/firestore';
import { requireGlobalPermission, type Caller } from '@/server/auth';
import { withAuth, badRequest } from '@/server/route';
import { adminDb } from '@/server/admin';
import { healthFlagsOf, isHealthKey } from '@/modules/accounts/health';

// POST /api/accounts/:accountId/health/seen  { key: 'shadowban' | 'banBanner' | 'ageCheck' }
//
// "I have seen this flag." Turns the loud red badge into a quiet one. The flag
// itself stays up (and so does its category) — only a later healthy check or
// the operator takes it away. Who saw it, and when, is kept.

type Ctx = { params: Promise<{ accountId: string }> };

export const POST = withAuth<Ctx>(async (req: Request, caller: Caller, ctx: Ctx) => {
  requireGlobalPermission(caller, 'accounts.manage');
  const { accountId } = await ctx.params;
  const body = (await req.json().catch(() => ({}))) as { key?: unknown };
  if (!isHealthKey(body.key)) return badRequest('Unknown flag.');
  const ref = adminDb().collection('accounts').doc(accountId);
  const snap = await ref.get();
  if (!snap.exists) return badRequest('No such account.');
  if (!healthFlagsOf(snap.data()).some((f) => f.key === body.key)) return badRequest('That flag is not up on this account.');
  await ref.update({
    [`health.${body.key}.seen`]: true,
    [`health.${body.key}.seenAtMs`]: Date.now(),
    [`health.${body.key}.seenBy`]: caller.uid,
    updatedAt: FieldValue.serverTimestamp(),
  });
  return NextResponse.json({ ok: true });
});
