import { NextResponse } from 'next/server';
import { requireGlobalPermission, type Caller } from '@/server/auth';
import { withAuth, jsonBody, badRequest } from '@/server/route';
import { adminDb } from '@/server/admin';
import { FieldValue } from 'firebase-admin/firestore';
import { accountExists, getAccount } from '@/server/accounts';
import { addCommentSlotNow, cancelPlannedSessions, getAutopilotSettings, pauseReason, planAccount, setAccountAutopilot, timezoneOf } from '@/server/autopilot';
import { replyPairsOf } from '@/server/autopilotReply';
import { heldSubreddits } from '@/server/commentHolds';
import { writeActivityLog } from '@/server/activityLog';
import { isTimezone, stageFor } from '@/modules/reddit/autopilot';
import { warmupDayFor } from '@/modules/reddit/warmupWalk';

// POST /api/accounts/[accountId]/autopilot  { enabled?, comments?, replies?, botCheck?, timezone?, replan?, runComment?, runReply? }
//
// Switch the account's warm-up autopilot on or off, set its time zone, or plan
// the rest of today again. Switching on plans what is left of today straight
// away; switching off cancels the sessions it planned that have not started.
// Same gate as running a session by hand.

type Ctx = { params: Promise<{ accountId: string }> };

// GET — what the Autopilot tab shows: the account's stage, time zone, and
// today's sessions with how each is going. Job statuses are read here because
// warm-up jobs belong to no project, so most people cannot read them directly.
export const GET = withAuth<Ctx>(async (_req: Request, caller: Caller, ctx: Ctx) => {
  requireGlobalPermission(caller, 'accounts.manage');
  const { accountId } = await ctx.params;
  const account = await getAccount(accountId);
  if (!account) return badRequest('No such account.');
  const settings = await getAutopilotSettings();
  const ap = (account.autopilot ?? {}) as { enabled?: boolean; commentsOff?: boolean; replies?: boolean; timezone?: string; lastPlan?: { sessions?: { jobId?: string }[] } };
  const startedAtMs = (account.warmupStartedAt as { toMillis?: () => number } | undefined)?.toMillis?.() ?? 0;
  const day = startedAtMs ? warmupDayFor(startedAtMs, Date.now()) : 0;
  const ids = (ap.lastPlan?.sessions ?? []).map((s) => s.jobId).filter((x): x is string => !!x);
  const jobs = ids.length ? await adminDb().getAll(...ids.map((id) => adminDb().collection('jobs').doc(id))) : [];
  const status: Record<string, { status: string; error: string }> = {};
  for (const j of jobs) if (j.exists) status[j.id] = { status: String(j.get('status') ?? ''), error: String(j.get('error') ?? '').slice(0, 160) };
  return NextResponse.json({
    enabled: ap.enabled === true,
    comments: ap.commentsOff !== true,
    replies: ap.replies === true,
    // Joined communities tagged Reply — where a reply may go.
    replyCommunities: replyPairsOf(account as Record<string, unknown>, await heldSubreddits(account as Record<string, unknown>)).map((p) => p.subreddit),
    commentsGlobal: settings.commentsEnabled,
    botCheck: (account.botCheck as { enabled?: boolean } | undefined)?.enabled === true,
    timezone: timezoneOf(account, settings),
    ownTimezone: typeof ap.timezone === 'string' ? ap.timezone : '',
    day,
    stage: stageFor(settings, Math.max(1, day)).stage.name,
    paused: pauseReason(account),
    lastPlan: ap.lastPlan ?? null,
    jobStatus: status,
    // For the tab's "next plan in …" countdown.
    wakeStart: settings.wakeStart,
    wakeEnd: settings.wakeEnd,
  });
});

export const POST = withAuth<Ctx>(async (req: Request, caller: Caller, ctx: Ctx) => {
  requireGlobalPermission(caller, 'accounts.manage');
  const { accountId } = await ctx.params;
  if (!(await accountExists(accountId))) return badRequest('No such account.');
  const body = await jsonBody<{ enabled?: unknown; comments?: unknown; replies?: unknown; botCheck?: unknown; timezone?: unknown; replan?: unknown; runComment?: unknown; runReply?: unknown }>(req);

  // Bot self-check on or off for this account (apps/poster-agent/botcheck.mjs).
  // Off by default. On: each warm-up session and karma comment also runs the
  // deviceandbrowserinfo.com tests in a separate tab and stores the verdict on
  // the job, shown in Activity → Details. Adds a minute or two per job.
  if (typeof body.botCheck === 'boolean') {
    await adminDb()
      .collection('accounts')
      .doc(accountId)
      .update({ 'botCheck.enabled': body.botCheck, 'botCheck.updatedBy': caller.uid, 'botCheck.updatedAt': FieldValue.serverTimestamp() });
    await writeActivityLog({ caller, action: body.botCheck ? 'account.bot_check_on' : 'account.bot_check_off', targetType: 'account', targetId: accountId, targetName: accountId, metadata: {} });
    return NextResponse.json({
      ok: true,
      result: {
        outcome: 'saved',
        detail: body.botCheck
          ? 'Bot self-check on: from the next session or comment, the agent also runs a bot test in a separate tab. The result is in Activity → Details.'
          : 'Bot self-check off.',
      },
    });
  }

  // "Run a comment now": a slot due now; the next 5-minute check runs it.
  if (body.runComment === true) {
    const refused = await addCommentSlotNow(accountId, await getAutopilotSettings());
    if (refused) return badRequest(refused);
    await writeActivityLog({ caller, action: 'warmup.autopilot_comment_now', targetType: 'account', targetId: accountId, targetName: accountId, metadata: {} });
    return NextResponse.json({
      ok: true,
      result: { outcome: 'planned', detail: 'A comment is due now. The next check, within about 5 minutes, runs it; this table updates by itself.' },
    });
  }

  // "Run a reply now": like runComment, but the slot replies to a top comment.
  if (body.runReply === true) {
    const refused = await addCommentSlotNow(accountId, await getAutopilotSettings(), Date.now(), 'reply');
    if (refused) return badRequest(refused);
    await writeActivityLog({ caller, action: 'warmup.autopilot_reply_now', targetType: 'account', targetId: accountId, targetName: accountId, metadata: {} });
    return NextResponse.json({
      ok: true,
      result: { outcome: 'planned', detail: 'A reply is due now. The next check, within about 5 minutes, runs it; this table updates by itself.' },
    });
  }

  // This account's replies on or off. Off by default; on lets a comment slot
  // reply to a top comment in a joined Reply community instead.
  if (typeof body.replies === 'boolean') {
    await setAccountAutopilot(accountId, { replies: body.replies });
    await writeActivityLog({ caller, action: body.replies ? 'warmup.autopilot_replies_on' : 'warmup.autopilot_replies_off', targetType: 'account', targetId: accountId, targetName: accountId, metadata: {} });
    return NextResponse.json({
      ok: true,
      result: {
        outcome: 'saved',
        detail: body.replies
          ? 'Replies on for this account: from the next plan, a comment slot may reply to a top comment in a joined Reply community. To try one now, use “Run a reply now”.'
          : 'Replies off for this account.',
      },
    });
  }

  // This account's comments on or off. Off cancels today's comment slots that
  // have not started; on applies from the next plan (or "Run a comment now").
  if (typeof body.comments === 'boolean') {
    await setAccountAutopilot(accountId, { comments: body.comments });
    await writeActivityLog({ caller, action: body.comments ? 'warmup.autopilot_comments_on' : 'warmup.autopilot_comments_off', targetType: 'account', targetId: accountId, targetName: accountId, metadata: {} });
    return NextResponse.json({
      ok: true,
      result: {
        outcome: 'saved',
        detail: body.comments
          ? 'Comments on for this account, from the next plan. To comment today, use “Run a comment now”.'
          : 'Comments off for this account. Today’s comments that had not started are cancelled; browsing and joining carry on.',
      },
    });
  }

  if (body.timezone !== undefined && body.timezone !== null && body.timezone !== '' && !isTimezone(body.timezone)) {
    return badRequest('Unknown time zone — use a name like Europe/London or America/Chicago.');
  }
  const enabled = typeof body.enabled === 'boolean' ? body.enabled : undefined;
  await setAccountAutopilot(accountId, {
    enabled,
    timezone: body.timezone === undefined ? undefined : (body.timezone as string) || null,
  });

  let result = null;
  if (enabled === true || body.replan === true) {
    const replan = body.replan === true;
    if (replan) await cancelPlannedSessions(accountId);
    result = await planAccount(accountId, await getAutopilotSettings(), { force: true, replan });
  }
  if (enabled !== undefined) {
    await writeActivityLog({
      caller,
      action: enabled ? 'warmup.autopilot_on' : 'warmup.autopilot_off',
      targetType: 'account',
      targetId: accountId,
      targetName: accountId,
      metadata: result ? { outcome: result.outcome, detail: result.detail } : {},
    });
  }
  return NextResponse.json({ ok: true, result });
});
