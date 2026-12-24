import 'server-only';
import { accountPlatform } from '@/modules/accounts/platform';

import { FieldValue } from 'firebase-admin/firestore';
import { adminDb } from './admin';
import { callModel, LlmError } from '@/server/llm';
import { resolveModelForRun, type RunActor } from '@/server/llm/resolve';
import { getWarmupModel } from './agentControl';
import { normalizeCommunityList, normalizeKeywordList } from '@/modules/reddit/subreddits';
import { CrawlzoError, createCrawlzoReader } from '@/modules/reddit/reader/crawlzo';
import { createFeedWithFallback } from '@/modules/reddit/reader/feedWithFallback';
import { createRssDiscovery } from '@/modules/reddit/reader/rssDiscovery';
import {
  normalizeDraft,
  nextStatus,
  type CommentDraftRecord,
  type ReviewAction,
} from '@/modules/forum/reply/drafts';
import { historyFromPosted, scanForComment, type ScanOutcome } from '@/modules/forum/reply/pipeline';
import { isPostable, seenThreadIds } from '@/modules/forum/reply/drafts';
import { commentGate } from '@/modules/reddit/commentKarma/gate';
import { fitKnobs, toSamples, type LearnedKnobs } from '@/modules/forum/reply/learn';
import {
  commentIdFromPermalink,
  dueCheck,
  readOutcome,
  withCheck,
} from '@/modules/forum/reply/outcomes';
import { composeCommentRoute } from '@/modules/reddit/approach';
import { browseLeadMeta } from '@/modules/reddit/browseLead';
import { browseLeadFor } from './browseLead';
import {
  accountCommentSettings, normalizeCommentSettings,
  scanReadiness,
  type CommentKarmaSettings,
} from '@/modules/forum/reply/settings';
import { commentPairs } from '@/modules/reddit/commentKarma/pairs';
import { joinedCommunities, routeHints } from '@/modules/reddit/joined';
import { humanCheckRefusal } from '@/modules/accounts/humanCheck';
import { wakeAgent } from '@/server/agentWake';
import { blockingJobFor } from './warmupSession';
import { notForComments } from '@/modules/reddit/communityFinder';
import { heldSubreddits } from './commentHolds';

// Comment karma — the thin server half.
//
// Everything that decides anything lives in modules/reddit/commentKarma and is
// pure. This file supplies the three things a pure function cannot have: a
// Crawlzo reader, a resolved model credential, and somewhere to write the
// result. Keep it that way — a judgement that migrates in here stops being
// testable without a network and an API key.
//
// THIS POSTS, as of Phase 5. A scan writes a record; approving one queues a job
// the agent drives to Reddit. The header used to say the opposite and it is
// worth keeping the correction visible: every rail between an approval and a
// live comment is in enqueueApprovedComment, and the agent re-checks its own
// before it opens a browser.
//
// Phase 6 closed the loop: checkCommentOutcomes() goes back and measures what
// each comment scored, and learnedKnobs() turns that into the few adjustments
// the scan is allowed to make to itself.
//
// THE MODEL IS RESOLVED THROUGH @/server/llm, never through the deepseek.ts
// helper, which calls the env key directly and bypasses both the per-project
// grant and the per-person `canUseSharedKeys` entitlement. See API-KEYS.md §4.

const accounts = () => adminDb().collection('accounts');
const drafts = (accountId: string) => accounts().doc(accountId).collection('commentDrafts');

/** Storage argument as warmupPolicy: small behavioural config, a field on the
 *  account doc, rides the existing client subscription, no rules change. */
export async function saveCommentSettings(
  accountId: string,
  settings: Partial<CommentKarmaSettings>,
  savedBy: string,
): Promise<CommentKarmaSettings> {
  const clean = normalizeCommentSettings(settings);
  await accounts().doc(accountId).update({
    commentKarma: clean,
    commentKarmaUpdatedAt: FieldValue.serverTimestamp(),
    commentKarmaUpdatedBy: savedBy,
    updatedAt: FieldValue.serverTimestamp(),
  });
  return clean;
}

export async function getCommentSettings(accountId: string): Promise<CommentKarmaSettings> {
  const snap = await accounts().doc(accountId).get();
  return accountCommentSettings(snap.exists ? snap.data()?.commentKarma : undefined);
}

/** The account's recent comment history, for the account-level bot-tell gate.
 *
 *  Built from what WE posted, which is a lower bound on what the account did —
 *  it cannot see comments made outside this system. That is honest and it is
 *  also the safe direction: an underestimate makes the gate stricter, never
 *  laxer. */
export async function recentHistory(accountId: string, limit = 20) {
  // Ordered on ONE field and filtered in memory, deliberately. `where('status')`
  // plus `orderBy('createdAtMs')` is a composite index, and a composite index is
  // a second thing that has to be deployed out of band — exactly the drift that
  // left the security rules three weeks behind the code. The volume here is a
  // few dozen documents per account, so the query that needs no index is also
  // the cheap one.
  const snap = await drafts(accountId).orderBy('createdAtMs', 'desc').limit(limit * 5).get();

  return historyFromPosted(
    snap.docs
      .map((d) => normalizeDraft(d.id, d.data()))
      .filter((d): d is CommentDraftRecord => !!d && !!d.thread && d.status === 'posted')
      .slice(0, limit)
      .map((d) => ({
        text: d.text,
        subreddit: d.thread?.subreddit ?? '',
        // When the comment actually went up, written by the agent. The bot-tell
        // gate measures cadence and clock-span off this, so an approval time
        // would describe OUR workflow rather than the account's behaviour — and
        // the whole point of that gate is what a human sees on the profile.
        // Older records without it fall back through review to scan time.
        postedAtMs: d.postedAtMs ?? d.reviewedAtMs ?? d.createdAtMs,
      })),
  );
}

/** Every scan record for one account, newest first.
 *
 *  One read, used by three callers — the bot-tell history, the learning loop and
 *  the outcome sweep. Capped: an account that has been running for months has
 *  hundreds of these, and neither the knobs nor the gate get better for reading
 *  all of them. */
export async function allRecords(accountId: string, cap = 200): Promise<CommentDraftRecord[]> {
  const snap = await drafts(accountId).orderBy('createdAtMs', 'desc').limit(cap).get();
  return snap.docs
    .map((d) => normalizeDraft(d.id, d.data()))
    .filter((d): d is CommentDraftRecord => !!d);
}

/** What this account's own outcomes have taught it.
 *
 *  Returns the unfitted defaults until roughly twenty measured comments exist,
 *  which is the correct state for a new account: nothing is known yet, and a
 *  knob fitted to three data points is worse than no knob at all. */
export async function learnedKnobs(accountId: string): Promise<LearnedKnobs> {
  return fitKnobs(toSamples(await allRecords(accountId)));
}

export interface ScanReport {
  draftId: string;
  outcome: ScanOutcome;
  autoApproved: boolean;
  /** Present only on the auto path. A refusal here is a rail working — the
   *  draft stays approved and the operator can queue it by hand. */
  enqueue?: EnqueueResult;
}

/**
 * Run one scan for one account and file the result.
 *
 * A skip is a normal, recorded outcome. A fault (no Crawlzo key, a model
 * refusing, a network failure) is filed as `skipStage: 'error'` and rethrown as
 * a message the route turns into a 4xx/5xx — the record exists so the panel can
 * show that something ran and broke, rather than silently showing nothing.
 */
export async function runCommentScan(
  accountId: string,
  actor: RunActor,
  actorName: string,
): Promise<ScanReport> {
  const snap = await accounts().doc(accountId).get();
  if (!snap.exists) throw new Error('No such account.');
  const account = snap.data() ?? {};
  if (accountPlatform(account) !== 'reddit') throw new Error('Comment karma is a Reddit routine — this is a Shopify Community account.');

  const settings = accountCommentSettings(account.commentKarma);
  // Never one its visit found outside the commenting limits.
  const notForComment = notForComments(account.communityChecks);
  // On hold after a removal by the moderators (server/commentHolds.ts).
  const held = await heldSubreddits(account);
  const communities = normalizeCommunityList(account.warmupCommunities).filter((c) => !notForComment.has(c.name) && !held.has(c.name));
  // Per-community keywords, falling back to the account's pool — the same
  // helper the panel uses to decide whether the button is usable, so the two
  // can never disagree about whether a scan is possible.
  // Only communities the account has JOINED. It used to scan every community
  // tagged Comment, so an account could be writing comments in a community it
  // had never joined.
  const accountKeywords = normalizeKeywordList(account.warmupKeywords);
  const pairs = commentPairs(communities, accountKeywords, joinedCommunities(account));
  const notJoined = commentPairs(communities, accountKeywords).length - pairs.length;

  const ready = scanReadiness(settings, pairs, notJoined);
  if (!ready.ok) throw new Error(ready.reason);

  const history = await recentHistory(accountId);
  // One read for both the learned knobs and the threads already looked at.
  const records = await allRecords(accountId);
  const reader = createCrawlzoReader();
  // Reddit's own feeds, through the residential proxy. Free and keyless — the
  // one read path that does not go through Crawlzo, because Crawlzo's search
  // requires a query and therefore cannot answer "what is this community
  // reading right now".
  // Refused by Reddit since 2026-11-20: then the community's newest text
  // posts through Crawlzo (see feedWithFallback).
  const discovery = createFeedWithFallback(createRssDiscovery(), reader);

  // Resolved once and reused across the three calls of a scan: the alternative
  // is three resolutions that could disagree mid-scan if a grant changes.
  const model = await resolveModelForRun(actor, null, await getWarmupModel(), { requireJson: true });

  const nowMs = Date.now();
  let outcome: ScanOutcome;
  try {
    outcome = await scanForComment(
      {
        reader,
        discovery,
        nowMs,
        ask: async ({ system, user, temperature, maxTokens }) => {
          const { content } = await callModel(model, { system, user, temperature, maxTokens, json: true });
          return JSON.parse(content);
        },
      },
      {
        settings,
        pairs,
        history,
        limits: settings.limits,
        learned: fitKnobs(toSamples(records)),
        // Threads earlier scans already opened — never read or drafted again.
        seenThreadIds: [...seenThreadIds(records, nowMs)],
      },
    );
  } catch (err) {
    const message =
      err instanceof CrawlzoError || err instanceof LlmError
        ? err.message
        : err instanceof Error
          ? err.message
          : 'Unknown failure.';
    const draftId = await fileScan(accountId, settings, actorName, {
      produced: false,
      skipStage: 'error',
      skipReason: message,
      thread: null,
      text: null,
      words: 0,
      gap: null,
      room: null,
      criticReason: '',
      rejected: [],
      exploratory: false,
      relaxed: false,
      trace: [`error: ${message}`],
    });
    throw Object.assign(new Error(message), { draftId });
  }

  const draftId = await fileScan(accountId, settings, actorName, outcome);
  // A relaxed draft is never auto-approved. The switches exist to force the
  // pipeline past its own judgement so the machinery can be exercised, and the
  // whole point of the result is that a person looks at it — auto-approving one
  // would post exactly the filler the design spends every other rule avoiding.
  const autoApproved = outcome.produced && settings.autoPost && !outcome.relaxed;

  // The auto path runs the SAME enqueue as the reviewed one — including the
  // freshness re-check and every rail. "Approve automatically" moves who says
  // yes, and nothing else.
  const enqueue = autoApproved
    ? await enqueueApprovedComment(accountId, draftId, { uid: actor.uid, name: actorName })
    : undefined;

  return { draftId, outcome, autoApproved, enqueue };
}

/** Write one scan record. Every scan writes one, including the skips — see the
 *  header of modules/reddit/commentKarma/drafts.ts for why. Exported for the
 *  autopilot (server/autopilotComment.ts), which files its own records. */
export async function fileScan(
  accountId: string,
  settings: CommentKarmaSettings,
  actorName: string,
  outcome: ScanOutcome,
  autopilot = false,
): Promise<string> {
  const ref = drafts(accountId).doc();
  // Auto only decides WHO says yes. The pipeline and every gate above it are
  // identical on both paths, which is the whole reason the switch ships now
  // rather than being retrofitted over a review-only design.
  const autoApproved = outcome.produced && (settings.autoPost || autopilot);

  await ref.set({
    draftId: ref.id,
    accountId,
    status: outcome.produced ? (autoApproved ? 'approved' : 'pending') : 'skipped',
    skipStage: outcome.skipStage,
    skipReason: outcome.skipReason,
    thread: outcome.thread,
    text: outcome.text,
    words: outcome.words,
    gap: outcome.gap,
    room: outcome.room,
    criticReason: outcome.criticReason,
    rejected: outcome.rejected,
    trace: outcome.trace,
    autoApproved,
    // Carried onto the record because it changes what the sample MEANS: an
    // exploratory comment's outcome is evidence about the scorer, and the rest
    // are evidence about comments the scorer already liked.
    exploratory: outcome.exploratory,
    relaxed: outcome.relaxed,
    // Epoch ms rather than a serverTimestamp: the record is ordered against
    // thread ages and snapshot times, which are epoch ms from Reddit, and a
    // mixed-unit sort is a bug waiting for a slow day.
    createdAtMs: Date.now(),
    createdAt: FieldValue.serverTimestamp(),
    reviewedBy: autoApproved ? (autopilot ? 'autopilot' : 'auto') : null,
    reviewedByName: autoApproved ? `Auto (${actorName})` : '',
    reviewedAtMs: autoApproved ? Date.now() : null,
    reviewNote: '',
  });
  return ref.id;
}

export interface OutcomeSweep {
  checked: number;
  removed: number;
  /** Records still owed a check later. */
  pending: number;
  /** Reads paid for. One per check — the cost of knowing anything. */
  calls: number;
  notes: string[];
}

/**
 * Look at what happened to the comments this account has posted.
 *
 * OPERATOR-TRIGGERED, like the scan, and for the same reason: each check is a
 * billed Crawlzo read. There is no scheduler here, so a check "falls due" and
 * then waits for someone to press the button — which is fine, because
 * `dueCheck` is time-based rather than tick-based and a late sweep still
 * records a real measurement, only a later one. The `ageHours` on each check is
 * stored so a late reading is never mistaken for an on-time one.
 *
 * A comment that is no longer in its thread is recorded as REMOVED and its
 * schedule stops. That is not a zero score — it is the room rejecting the
 * account, which is the failure this whole system exists to avoid, and the
 * learning loop weighs it far more heavily than a low score.
 */
export async function checkCommentOutcomes(accountId: string, cap = 8): Promise<OutcomeSweep> {
  const records = await allRecords(accountId);
  const nowMs = Date.now();
  const sweep: OutcomeSweep = { checked: 0, removed: 0, pending: 0, calls: 0, notes: [] };

  const posted = records.filter((r) => r.status === 'posted' && r.permalink && !r.outcome.done);
  const due = posted.filter((r) => !!dueCheck(r.outcome, r.postedAtMs ?? r.createdAtMs, nowMs));
  sweep.pending = posted.length - due.length;

  if (!due.length) return sweep;

  const reader = createCrawlzoReader();

  // Capped per sweep. Every one is a charge, and an account returning from a
  // week off would otherwise spend twenty reads in one press with no warning.
  for (const record of due.slice(0, cap)) {
    const commentId = commentIdFromPermalink(record.permalink ?? '');
    if (!commentId || !record.thread) {
      sweep.notes.push(`${record.draftId}: no comment id in the permalink — cannot measure it.`);
      continue;
    }

    const thread = await reader.getThread(record.thread.redditPostId);
    sweep.calls += 1;
    // The whole POST is gone, not just our comment. Same conclusion, and it
    // costs the same read to learn.
    const check = thread ? readOutcome(thread, commentId, record.postedAtMs ?? record.createdAtMs, nowMs) : null;
    const outcome = withCheck(record.outcome, check);

    await drafts(accountId).doc(record.draftId).update({
      outcome,
      updatedAt: FieldValue.serverTimestamp(),
    });

    sweep.checked += 1;
    if (outcome.removed) {
      sweep.removed += 1;
      sweep.notes.push(`${record.thread.subreddit}: the comment is gone from the thread.`);
    } else if (check) {
      sweep.notes.push(
        `r/${record.thread.subreddit}: ${check.score} point(s), rank ${check.rank} of ${check.totalTopLevel}, ${check.replies} repl(ies) at ${check.ageHours}h.`,
      );
    }
  }

  if (due.length > cap) sweep.notes.push(`${due.length - cap} more were due and were left for the next sweep.`);
  return sweep;
}

export interface EnqueueResult {
  queued: boolean;
  jobId: string | null;
  /** Why not, when it did not queue. Always worth showing — every one of these
   *  is a rail doing its job, not an error. */
  reason: string;
}

/**
 * Put an approved comment on the queue.
 *
 * THIS IS THE ONE PLACE A COMMENT BECOMES SOMETHING THE AGENT WILL POST, and
 * every check it makes is made HERE rather than trusted from earlier:
 *
 *   - freshness, because an approval is a statement about a thread as it was;
 *   - the comment rails, because the approval may have happened days ago;
 *   - one job per account, because two jobs would fight over one AdsPower window;
 *   - one job per draft, because a double-queue is a double comment.
 *
 * It never throws for a refusal. A refusal is a rail working, and the caller
 * shows the reason next to a draft that stays approved.
 */
export async function enqueueApprovedComment(
  accountId: string,
  draftId: string,
  // `hold`: tests only — the job is written as 'testing' (no agent claims it,
  // none is woken) for a script to run through the real agent code.
  actor: { uid: string; name: string; autopilot?: boolean; hold?: boolean },
): Promise<EnqueueResult> {
  const refuse = (reason: string): EnqueueResult => ({ queued: false, jobId: null, reason });

  const accountSnap = await accounts().doc(accountId).get();
  if (!accountSnap.exists) return refuse('No such account.');
  const account = accountSnap.data() ?? {};
  if (accountPlatform(account) !== 'reddit') return refuse('Comment karma is a Reddit routine — this is a Shopify Community account.');

  const profileId = (account.adsPowerProfileId as string) || '';
  if (!profileId) return refuse('This account has no AdsPower profile id — the agent cannot open a browser for it.');
  const humanCheck = humanCheckRefusal(account);
  if (humanCheck) return refuse(humanCheck);

  const draftRef = drafts(accountId).doc(draftId);
  const draftSnap = await draftRef.get();
  const draft = normalizeDraft(draftSnap.id, draftSnap.data());
  if (!draft) return refuse('No such draft.');

  const settings = accountCommentSettings(account.commentKarma);

  const nowMs = Date.now();
  // Against the ACCOUNT'S OWN age window, not the default. The moment those
  // thresholds became tunable this was a live bug: an operator widening the
  // window to 24h for a slow community would have every draft written happily
  // and then refused here as stale against a 6h constant they had just changed.
  const postable = isPostable(draft, nowMs, settings.limits);
  if (!postable.ok) return refuse(postable.reason);
  const history = await recentHistory(accountId);
  const gate = commentGate(
    {
      status: (account.status as 'active') ?? 'active',
      settings,
      commentCountToday: Number(account.commentCountToday) || 0,
      commentCountResetAtMs: toMillis(account.commentCountResetAt),
      lastCommentAtMs: toMillis(account.lastCommentAt),
      // Read, never written. See gate.ts.
      postCountToday: Number(account.postCountToday) || 0,
      postCountResetAtMs: toMillis(account.postCountResetAt),
      history,
      subreddit: draft.thread?.subreddit ?? '',
    },
    nowMs,
  );
  if (!gate.ok) return refuse(gate.reason ?? 'The comment rails refused this one.');

  // One job at a time per account: two would fight over the same AdsPower
  // window. Same check the warm-up run route makes, and for the same reason —
  // a session the autopilot planned for later does not count (blockingJobFor).
  const inFlight = await blockingJobFor(accountId, nowMs);
  if (inFlight) {
    const kind = (inFlight as { kind?: string }).kind ?? 'post';
    return refuse(
      kind === 'warmup'
        ? 'A warm-up session is queued for this account — let it finish first.'
        : 'This account already has something queued — let it finish first.',
    );
  }

  // And one job per draft. Filtered in memory to avoid a composite index, the
  // same way hasActiveJobForDraft does it for replies.
  const existing = await adminDb().collection('jobs').where('commentDraftId', '==', draftId).get();
  if (existing.docs.some((d) => ['queued', 'posting'].includes(d.data().status))) {
    return refuse('This comment is already on the queue.');
  }

  const thread = draft.thread as NonNullable<typeof draft.thread>;

  // Autopilot only: never two of our accounts in one thread — a reply or a
  // comment from any other account, queued, running or posted, means stay out.
  // Two personas answering the same post is the most visible link between them.
  if (actor.autopilot && thread.redditPostId) {
    const same = await adminDb().collection('jobs').where('redditPostId', '==', thread.redditPostId).get();
    const other = same.docs.find((d) => d.get('accountId') !== accountId && !['failed', 'cancelled'].includes(String(d.get('status'))));
    if (other) return refuse('Another of our accounts is already in this thread.');
  }

  // The walk, composed HERE and frozen onto the job — the agent re-rolls
  // nothing. Same composer the posting path uses, because arriving at a thread
  // is the same act whether the comment is a client reply or karma building:
  // land on Reddit, find the community, scroll, find the post, read it, then
  // comment. A comment that teleports straight to a thread and types is the
  // clearest automation signal there is.
  //
  // It browses first, exactly as a reply does (modules/reddit/browseLead.ts),
  // and then the plan starts at the search bar instead of on Home.
  const lead = await browseLeadFor(accountId, account, thread.subreddit);
  // And like a reply it may arrive in two visits (composeCommentRoute).
  const route = composeCommentRoute({
    subreddit: thread.subreddit,
    redditPostId: thread.redditPostId,
    threadUrl: thread.threadUrl,
    arrivesBrowsing: lead.plan.length > 0 || lead.skipped === 'recent-warmup',
    hasLead: lead.plan.length > 0,
    ...routeHints(account, thread.subreddit),
  });
  const approachPlan = route.approach;

  const jobRef = adminDb().collection('jobs').doc();
  await jobRef.set({
    jobId: jobRef.id,
    // A THIRD KIND, not a warm-up and not a reply. The agent dispatches on it,
    // and it is what keeps `WARMUP_TYPES` — the set that stops a warm-up ever
    // posting — untouched.
    kind: 'comment',
    accountId,
    commentDraftId: draftId,
    adsPowerProfileId: profileId,
    expectedUsername: (account.username as string) || '',
    redditPostId: thread.redditPostId,
    subreddit: thread.subreddit,
    threadUrl: thread.threadUrl,
    postTitle: thread.title,
    body: draft.text,
    // A reply to one comment (the autopilot's reply mode): the agent opens that
    // comment's own Reply box instead of the thread's comment box.
    ...(thread.replyTo?.commentId
      ? { parentCommentId: thread.replyTo.commentId, parentAuthor: thread.replyTo.author, parentBody: thread.replyTo.body.slice(0, 300) }
      : {}),
    approachPlan,
    firstVisitPlan: route.firstVisit,
    routeShape: route.shape,
    browsePlan: lead.plan,
    browseMeta: browseLeadMeta(lead),
    ...(actor.autopilot ? { autopilot: true } : {}),
    status: actor.hold ? 'testing' : 'queued',
    attempts: 0,
    createdBy: actor.uid,
    createdByName: actor.name,
    createdAt: FieldValue.serverTimestamp(),
    updatedAt: FieldValue.serverTimestamp(),
  });

  await draftRef.update({
    status: 'queued',
    jobId: jobRef.id,
    queuedAtMs: nowMs,
    updatedAt: FieldValue.serverTimestamp(),
  });

  if (!actor.hold) await wakeAgent('karma comment queued');
  return { queued: true, jobId: jobRef.id, reason: '' };
}

/** Admin Timestamp | Date | number | undefined → epoch ms. */
function toMillis(value: unknown): number {
  if (typeof value === 'number') return value;
  const ts = value as { toMillis?: () => number } | undefined;
  return ts?.toMillis?.() ?? 0;
}

/**
 * Approve or reject one draft.
 *
 * The transition runs inside a transaction against the CURRENT status, because
 * approval is a race: two operators with the panel open, or an operator and the
 * auto switch. `nextStatus` refuses anything that is not pending, so the loser
 * gets a refusal instead of overwriting the winner.
 */
export async function reviewDraft(
  accountId: string,
  draftId: string,
  action: ReviewAction,
  note: string,
  reviewer: { uid: string; name: string },
): Promise<CommentDraftRecord> {
  const ref = drafts(accountId).doc(draftId);

  const updated = await adminDb().runTransaction(async (tx) => {
    const snap = await tx.get(ref);
    if (!snap.exists) throw new Error('No such draft.');
    const record = normalizeDraft(snap.id, snap.data());
    if (!record) throw new Error('That draft is unreadable.');

    const status = nextStatus(record.status, action);
    if (!status) throw new Error(`This draft is already ${record.status}; it cannot be ${action}d.`);

    const patch = {
      status,
      reviewedBy: reviewer.uid,
      reviewedByName: reviewer.name,
      reviewedAtMs: Date.now(),
      // The note is the training data — "too eager", "wrong register" — and is
      // worth more than the rejection itself, so it is kept on approvals too.
      reviewNote: note.trim().slice(0, 1000),
      updatedAt: FieldValue.serverTimestamp(),
    };
    tx.update(ref, patch);
    return { ...record, ...patch };
  });

  return updated;
}
