import { NextResponse } from 'next/server';
import { requireGlobalPermission, type Caller } from '@/server/auth';
import { withAuth, jsonBody, badRequest } from '@/server/route';
import { getAutopilotSettings } from '@/server/autopilot';
import { clearHold, decideHold, deleteRule, enterKarma, holdsReport, recordRemoval, removalCandidates } from '@/server/commentHolds';
import { writeActivityLog } from '@/server/activityLog';
import type { HoldReason } from '@/modules/reddit/commentHolds';

// Comment holds — subreddits an account must not comment in yet, after its
// comment there was removed by the moderators (server/commentHolds.ts).
//
//   GET  ?accountId=                                       → { accounts, rules, every }
//   GET  ?candidates=<subreddit>&exclude=<accountId>       → { candidates } for the removal form
//   POST { action: 'removed', jobId, reason, minCommentKarma?, minAgeDays?, holdAccountIds, clearAccountIds }
//   POST { action: 'clear', accountId, subreddit }         → "Has enough" without a number
//   POST { action: 'karma', accountId, comment }           → { lifted, still }
//   POST { action: 'allow' | 'wait', accountId, subreddit }
//   POST { action: 'deleteRule', subreddit }
//
// accounts.manage, like the rest of the warm-up settings. Nothing here reads Reddit.

export const GET = withAuth(async (req: Request, caller: Caller) => {
  requireGlobalPermission(caller, 'accounts.manage');
  const params = new URL(req.url).searchParams;
  const candidates = params.get('candidates');
  if (candidates) return NextResponse.json({ candidates: await removalCandidates(candidates, params.get('exclude') ?? '') }, { headers: { 'Cache-Control': 'no-store' } });
  const accountId = params.get('accountId') || undefined;
  const settings = await getAutopilotSettings();
  return NextResponse.json(await holdsReport(settings.karmaCheckEvery, accountId), { headers: { 'Cache-Control': 'no-store' } });
});

const REASONS: HoldReason[] = ['karma', 'age', 'other'];

export const POST = withAuth(async (req: Request, caller: Caller) => {
  requireGlobalPermission(caller, 'accounts.manage');
  const body = await jsonBody<Record<string, unknown>>(req);
  const by = caller.profile.displayName;
  const str = (v: unknown) => (typeof v === 'string' ? v.trim() : '');
  const accountId = str(body.accountId);
  const subreddit = str(body.subreddit);
  const ids = (v: unknown) => (Array.isArray(v) ? [...new Set(v.filter((x): x is string => typeof x === 'string' && x.length > 0))].slice(0, 500) : []);

  try {
    switch (body.action) {
      case 'removed': {
        const jobId = str(body.jobId);
        const reason = body.reason as HoldReason;
        if (!jobId) return badRequest('Which comment?');
        if (!REASONS.includes(reason)) return badRequest('Choose a reason.');
        const r = await recordRemoval({
          jobId,
          reason,
          minCommentKarma: Number(body.minCommentKarma) || 0,
          minAgeDays: Number(body.minAgeDays) || 0,
          holdAccountIds: ids(body.holdAccountIds),
          clearAccountIds: ids(body.clearAccountIds),
          by,
        });
        await writeActivityLog({ caller, action: 'comment.removed_by_mods', targetType: 'account', targetId: r.accountId, targetName: r.accountId, metadata: { jobId, subreddit: r.subreddit, reason, held: r.held, cleared: r.cleared } });
        return NextResponse.json({ ok: true, ...r });
      }
      case 'karma': {
        const comment = Number(body.comment);
        if (!accountId) return badRequest('Which account?');
        if (body.comment === '' || body.comment === null || !Number.isFinite(comment)) return badRequest('Type the comment karma as a number.');
        const r = await enterKarma(accountId, comment, by);
        await writeActivityLog({ caller, action: 'account.karma_entered', targetType: 'account', targetId: accountId, targetName: accountId, metadata: { comment, lifted: r.lifted } });
        return NextResponse.json({ ok: true, ...r });
      }
      case 'allow':
      case 'wait': {
        if (!accountId || !subreddit) return badRequest('Which account and subreddit?');
        await decideHold(accountId, subreddit, body.action);
        await writeActivityLog({ caller, action: 'comment.hold_decided', targetType: 'account', targetId: accountId, targetName: accountId, metadata: { subreddit, decision: body.action } });
        return NextResponse.json({ ok: true });
      }
      case 'clear': {
        if (!accountId || !subreddit) return badRequest('Which account and subreddit?');
        await clearHold(accountId, subreddit, by);
        await writeActivityLog({ caller, action: 'comment.hold_decided', targetType: 'account', targetId: accountId, targetName: accountId, metadata: { subreddit, decision: 'has-enough' } });
        return NextResponse.json({ ok: true });
      }
      case 'deleteRule': {
        if (!subreddit) return badRequest('Which subreddit?');
        await deleteRule(subreddit);
        await writeActivityLog({ caller, action: 'comment.rule_deleted', targetType: 'community', targetId: subreddit, targetName: subreddit, metadata: {} });
        return NextResponse.json({ ok: true });
      }
      default:
        return badRequest('Unknown action.');
    }
  } catch (err) {
    const msg = err instanceof Error ? err.message : '';
    if (/^(No such|Only a posted|That comment|No hold|Which)/.test(msg)) return badRequest(msg);
    throw err;
  }
});
