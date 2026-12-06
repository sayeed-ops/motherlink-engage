import { NextResponse } from 'next/server';
import { requireOwner, type Caller } from '@/server/auth';
import { adminDb } from '@/server/admin';
import { badRequest, jsonBody, withAuth } from '@/server/route';
import { canStoreComment, openAccountComment, queueUpdateRemark, saveAccountComment } from '@/server/profileTasks';
import { REMARK_MAX } from '@/modules/accounts/profileSpec';
import { writeActivityLog } from '@/server/activityLog';

// GET /api/accounts/[accountId]/comment — reveal the account's comment (logins,
// recovery details). Owner only, decrypted on request, never cached, and every
// reveal is written to the activity log.
//
// PUT { comment } — the owner edits it. Saved encrypted in Engage, then, when the
// account has an AdsPower profile, handed to the agent to copy into the
// profile's remark (the same text AdsPower shows). → { taskId | null }

type Ctx = { params: Promise<{ accountId: string }> };

export const GET = withAuth<Ctx>(async (_req: Request, caller: Caller, ctx: Ctx) => {
  requireOwner(caller);
  const { accountId } = await ctx.params;
  const comment = await openAccountComment(accountId);
  await writeActivityLog({
    caller,
    action: 'account.comment_revealed',
    targetType: 'account',
    targetId: accountId,
    targetName: accountId,
  });
  return NextResponse.json({ comment }, { headers: { 'Cache-Control': 'no-store' } });
});

export const PUT = withAuth<Ctx>(async (req: Request, caller: Caller, ctx: Ctx) => {
  requireOwner(caller);
  const { accountId } = await ctx.params;
  if (!canStoreComment()) return badRequest('Comments cannot be stored: encryption is not set up on this server.');
  const body = await jsonBody<{ comment?: unknown }>(req);
  if (typeof body.comment !== 'string') return badRequest('`comment` must be text.');
  const comment = body.comment.trim();
  if (comment.length > REMARK_MAX) return badRequest(`Keep it under ${REMARK_MAX} characters — AdsPower refuses a longer remark.`);
  const account = await adminDb().collection('accounts').doc(accountId).get();
  if (!account.exists) return NextResponse.json({ error: 'No such account.' }, { status: 404 });
  await saveAccountComment(accountId, comment);
  const profileId = String(account.get('adsPowerProfileId') ?? '');
  const taskId = profileId ? await queueUpdateRemark(accountId, profileId, comment, caller.uid) : null;
  await writeActivityLog({
    caller,
    action: 'account.comment_edited',
    targetType: 'account',
    targetId: accountId,
    targetName: String(account.get('label') ?? accountId),
  });
  return NextResponse.json({ taskId });
});
