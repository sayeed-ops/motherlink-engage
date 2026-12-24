import 'server-only';

import { adminDb } from './admin';
import { callModel, LlmError } from '@/server/llm';
import { resolveModelForRun } from '@/server/llm/resolve';
import { getWarmupModel } from './agentControl';
import { allRecords, enqueueApprovedComment, fileScan, recentHistory } from './commentKarma';
import { accountPlatform } from '@/modules/accounts/platform';
import { accountCommentSettings } from '@/modules/forum/reply/settings';
import { CrawlzoError, createCrawlzoReader } from '@/modules/reddit/reader/crawlzo';
import { createFeedWithFallback } from '@/modules/reddit/reader/feedWithFallback';
import { createRssDiscovery } from '@/modules/reddit/reader/rssDiscovery';
import { commentPairs } from '@/modules/reddit/commentKarma/pairs';
import { joinedCommunities } from '@/modules/reddit/joined';
import { normalizeCommunityList, normalizeKeywordList } from '@/modules/reddit/subreddits';
import { seenThreadIds } from '@/modules/forum/reply/drafts';
import { toDraftThread, type ScanOutcome } from '@/modules/forum/reply/pipeline';
import { profileRoom } from '@/modules/forum/reply/roomProfile';
import { botTellPressure } from '@/modules/forum/reply/botTell';
import { screenBeforeGeneration, screenCandidates } from '@/modules/forum/reply/gates';
import { buildReplyPickPrompt, buildReplyPrompt, parseReplyAnswer, parseReplyPick } from '@/modules/forum/reply/replyPrompt';
import { judgeReplyThread, pickReplyTarget, REPLY_LENGTH, REPLY_RULES, type ReplyTarget } from '@/modules/reddit/replyTargets';
import type { ThreadSnapshot } from '@/modules/forum/reader/types';
import { notForComments } from '@/modules/reddit/communityFinder';
import { heldSubreddits } from './commentHolds';

// The autopilot's REPLY: answer one of the first comments in a fast thread.
//
// The comment slot's other mode (server/autopilot.ts → runDueComments picks).
// Only for an account with Replies switched on, and only in communities tagged
// Reply that the account has joined. Same rails as a comment: the account's
// rhythm, holds, one account per thread, every check before typing, and
// enqueueApprovedComment queues it. What differs:
//
//   threads — the newest posts, 8–45 minutes old, gathering comments fast;
//   target  — one of the first comments, near the top of Reddit's Best order,
//             not the OP, not one of ours, few replies yet (modules/reddit/replyTargets.ts);
//   writing — one sentence that builds on that comment (modules/forum/reply/replyPrompt.ts);
//   posting — the agent opens THAT comment's Reply box (draft.thread.replyTo → job.parentCommentId).
//
// The study behind every number: docs/REPLY-PLAYBOOK.md.

const WANT_THREADS = 3;
const MAX_READS = 8;
const READ_LANES = 3;
const READ_UNTIL_MS = 50_000;
const WRITE_UNTIL_MS = 75_000;

const AUTOPILOT_ACTOR = { uid: 'autopilot', mayUseSharedKeys: true };

export interface AutopilotReplyResult {
  status: 'queued' | 'nothing' | 'refused' | 'dry-run';
  detail: string;
  draftId?: string;
  jobId?: string;
  stats: { ms: number; crawlzoReads: number; aiCalls: number; threads: number; options: number };
}

/** Joined communities tagged Reply, not refused and not on hold. */
export function replyPairsOf(account: Record<string, unknown>, held: Set<string>) {
  const rejected = notForComments(account.communityChecks);
  return commentPairs(
    normalizeCommunityList(account.warmupCommunities).filter((c) => !rejected.has(c.name) && !held.has(c.name)),
    normalizeKeywordList(account.warmupKeywords),
    joinedCommunities(account),
    'reply',
  );
}

/** Every username of ours, lowercased — never answered. */
async function ourUsernames(): Promise<Set<string>> {
  const snap = await adminDb().collection('accounts').select('username').get();
  return new Set(snap.docs.map((d) => String(d.get('username') ?? '').replace(/^u\//i, '').toLowerCase()).filter(Boolean));
}

export async function runAutopilotReply(
  accountId: string,
  opts: { dryRun?: boolean; random?: () => number } = {},
): Promise<AutopilotReplyResult> {
  const random = opts.random ?? Math.random;
  const t0 = Date.now();
  const elapsed = () => Date.now() - t0;
  let aiCalls = 0;
  let crawlzoReads = 0;
  type Option = { thread: ThreadSnapshot; target: ReplyTarget; versions: string[]; trace: string[] };
  const options: Option[] = [];
  const stats = () => ({ ms: elapsed(), crawlzoReads, aiCalls, threads: options.length, options: options.reduce((n, o) => n + o.versions.length, 0) });

  const accSnap = await adminDb().collection('accounts').doc(accountId).get();
  const account = (accSnap.data() ?? {}) as Record<string, unknown>;
  if (accountPlatform(account) !== 'reddit') throw new Error('Replies are a Reddit routine.');
  const settings = accountCommentSettings(account.commentKarma);
  const held = await heldSubreddits(account);
  const pairs = replyPairsOf(account, held);
  if (!pairs.length) return { status: 'nothing', detail: 'No joined community is tagged Reply.', stats: stats() };

  const history = await recentHistory(accountId);
  const records = await allRecords(accountId);
  const seen = new Set([...seenThreadIds(records, Date.now())].map((id) => id.replace(/^t3_/i, '')));
  const pressure = botTellPressure(history);

  // The account's own rhythm, exactly as for a comment.
  let usable = pairs;
  if (!settings.relax.ignoreBotTell) {
    const base = { length: { min: 0, max: 0, target: 0 }, profile: profileRoom([]), comments: [], history, bannedTerms: settings.bannedTerms };
    const verdicts = pairs.map((p) => ({ p, gate: screenBeforeGeneration({ ...base, subreddit: p.subreddit }, Date.now()) }));
    const stop = verdicts.find((v) => !v.gate.ok && v.gate.failures.some((f) => f.code !== 'sub-monotony'));
    if (stop) return { status: 'nothing', detail: stop.gate.failures.map((f) => f.detail).join('; '), stats: stats() };
    usable = verdicts.filter((v) => v.gate.ok).map((v) => v.p);
    if (!usable.length) return { status: 'nothing', detail: 'Every Reply community was over-used lately.', stats: stats() };
  }

  const model = await resolveModelForRun(AUTOPILOT_ACTOR, null, await getWarmupModel(), { requireJson: true });
  async function ask(input: { system: string; user: string; temperature: number; maxTokens: number }): Promise<unknown> {
    for (let attempt = 0; ; attempt += 1) {
      try {
        aiCalls += 1;
        const { content } = await callModel(model, { ...input, json: true });
        return JSON.parse(content);
      } catch (e) {
        const code = e instanceof LlmError ? Number(/returned (\d{3})/.exec(e.message)?.[1] ?? 0) : -1;
        const transient = code === 0 || code === 429 || code >= 500;
        if (!transient || attempt >= 2) throw e;
        await new Promise((r) => setTimeout(r, 2500 * (attempt + 1)));
      }
    }
  }

  const reader = createCrawlzoReader();
  const discovery = createFeedWithFallback(createRssDiscovery(), reader);
  const ours = await ourUsernames();
  const listErrors: string[] = [];
  const trace: string[] = [];

  // ---- the newest posts, in the age window, closest to ~20 minutes first ----
  const nowMs = Date.now();
  const listed = await Promise.all(
    usable.map(async (p) =>
      (
        await discovery.list(p.subreddit, 'new', 25).catch((e) => {
          listErrors.push(`r/${p.subreddit}: ${String((e as Error)?.message ?? e).slice(0, 120)}`);
          return [];
        })
      ).map((post) => ({ ...post, subreddit: post.subreddit || p.subreddit })),
    ),
  );
  if (listErrors.length && listErrors.length >= usable.length) {
    throw new Error(`Could not list any Reply community — ${listErrors[0]}${listErrors.length > 1 ? ` (and ${listErrors.length - 1} more)` : ''}`);
  }
  const ageMin = (ms: number) => (nowMs - ms) / 60_000;
  const candidates = listed
    .flat()
    .filter((post) => {
      const a = ageMin(post.createdAtMs);
      return a >= REPLY_RULES.minPostAgeMinutes && a <= REPLY_RULES.maxPostAgeMinutes && !seen.has(post.redditPostId.replace(/^t3_/i, ''));
    })
    .map((post) => ({ post, key: Math.abs(ageMin(post.createdAtMs) - 20) + random() * 4 }))
    .sort((a, b) => a.key - b.key)
    .map((c) => c.post);
  if (!candidates.length) {
    return { status: 'nothing', detail: `No post ${REPLY_RULES.minPostAgeMinutes}–${REPLY_RULES.maxPostAgeMinutes} minutes old in ${usable.length} Reply communities.`, stats: stats() };
  }

  // ---- read, judge, choose the comment ----
  const accepted: { thread: ThreadSnapshot; target: ReplyTarget }[] = [];
  let next = 0;
  const lane = async () => {
    while (next < candidates.length) {
      if (accepted.length >= WANT_THREADS || crawlzoReads >= MAX_READS || elapsed() > READ_UNTIL_MS) return;
      const post = candidates[next++];
      const id = post.redditPostId.replace(/^t3_/i, '');
      // Another of ours already in this thread? Stay out.
      const same = await adminDb().collection('jobs').where('redditPostId', '==', id).get();
      if (same.docs.some((d) => d.get('accountId') !== accountId && !['failed', 'cancelled'].includes(String(d.get('status'))))) continue;
      if (accepted.length >= WANT_THREADS || crawlzoReads >= MAX_READS) return;
      crawlzoReads += 1;
      let thread: ThreadSnapshot | null;
      try {
        thread = await reader.getThread(id);
      } catch (e) {
        if (e instanceof CrawlzoError && e.retryable) continue;
        throw e;
      }
      if (!thread) continue;
      const verdict = judgeReplyThread(thread.post, Date.now());
      if (!verdict.ok) {
        trace.push(`r/${thread.post.subreddit} ${id}: ${verdict.reason}`);
        continue;
      }
      const { target, reason } = pickReplyTarget(thread, ours);
      if (!target) {
        trace.push(`r/${thread.post.subreddit} ${id}: ${reason}`);
        continue;
      }
      if (accepted.length >= WANT_THREADS) return;
      accepted.push({ thread, target });
    }
  };
  await Promise.all(Array.from({ length: READ_LANES }, lane));
  if (!accepted.length) {
    return { status: 'nothing', detail: `No thread to reply in. ${candidates.length} posts in the window, ${crawlzoReads} read. ${trace.slice(0, 3).join(' · ')}`.slice(0, 400), stats: stats() };
  }

  // ---- write, one thread at a time in parallel ----
  await Promise.all(
    accepted.map(async ({ thread, target }) => {
      if (elapsed() > WRITE_UNTIL_MS) return;
      try {
        const answer = parseReplyAnswer(
          await ask({
            ...buildReplyPrompt({
              post: { subreddit: thread.post.subreddit, title: thread.post.title, body: thread.post.body },
              parent: { author: target.comment.author, body: target.comment.body },
              others: thread.comments.filter((c) => c.commentId !== target.comment.commentId).slice(0, 5),
              persona: settings.persona,
              avoidOpenings: pressure.avoidOpenings,
            }),
            temperature: 0.9,
            maxTokens: 500,
          }),
        );
        if (!answer || answer.skip || !answer.texts.length) {
          trace.push(`r/${thread.post.subreddit} ${thread.post.redditPostId}: writer skipped — ${answer?.reason || 'no usable answer'}`);
          return;
        }
        const profile = profileRoom(thread.comments);
        const ctx = { length: { ...REPLY_LENGTH }, profile, comments: thread.comments, subreddit: thread.post.subreddit, history, bannedTerms: settings.bannedTerms };
        const { survivors } = screenCandidates(answer.texts, ctx, { ignoreBotTell: settings.relax.ignoreBotTell });
        if (!survivors.length) {
          trace.push(`r/${thread.post.subreddit} ${thread.post.redditPostId}: no version passed the checks`);
          return;
        }
        options.push({
          thread,
          target,
          versions: survivors.map((s) => s.text),
          trace: [
            `reply: post ${Math.round((Date.now() - thread.post.createdAtMs) / 60_000)} min old, ${thread.post.numComments} comments`,
            `reply: answering u/${target.comment.author} (#${target.rank} in Best order, written ${Math.round((target.comment.createdAtMs - thread.post.createdAtMs) / 60_000)} min after the post, ${target.comment.replyCount} replies)`,
            `reply: wrote ${answer.texts.length}, ${survivors.length} passed the checks`,
          ],
        });
      } catch {
        // One thread failing never stops the others.
      }
    }),
  );
  if (!options.length) {
    return { status: 'nothing', detail: `No reply worth posting. ${accepted.length} threads written for. ${trace.slice(-2).join(' · ')}`.slice(0, 400), stats: stats() };
  }

  // ---- the final pick ----
  const pickOptions = options.map((o) => ({ post: o.thread.post, parent: o.target.comment, versions: o.versions }));
  const pick = parseReplyPick(await ask({ ...buildReplyPickPrompt(pickOptions), temperature: 0.1, maxTokens: 300 }), pickOptions);
  if (!pick) return { status: 'nothing', detail: 'The final pick did not name one of the options.', stats: stats() };
  const chosen = options[pick.option];
  if (opts.dryRun) {
    return {
      status: 'dry-run',
      detail: `r/${chosen.thread.post.subreddit} — reply to u/${chosen.target.comment.author} ("${chosen.target.comment.body.slice(0, 80)}") — ${chosen.versions[pick.version]} — WHY: ${pick.reason}`,
      stats: stats(),
    };
  }

  const record = (o: Option, text: string, produced: boolean, reason: string): ScanOutcome => ({
    produced,
    skipStage: produced ? null : 'critic',
    skipReason: reason,
    thread: {
      ...toDraftThread(o.thread),
      replyTo: {
        commentId: o.target.comment.commentId.replace(/^t1_/i, ''),
        author: o.target.comment.author,
        body: o.target.comment.body.slice(0, 1000),
        bestRank: o.target.comment.bestRank ?? null,
        createdAtMs: o.target.comment.createdAtMs,
      },
    },
    text,
    words: text.trim().split(/\s+/).filter(Boolean).length,
    gap: { posterWant: 'opinions', gapState: 'absent', angle: `reply to u/${o.target.comment.author}'s comment`, targetCommentId: o.target.comment.commentId, confidence: 1 },
    room: { sampleSize: o.thread.comments.length, medianWinnerWords: REPLY_LENGTH.target, min: REPLY_LENGTH.min, max: REPLY_LENGTH.max, target: REPLY_LENGTH.target },
    criticReason: produced ? pick.reason : '',
    rejected: [],
    relaxed: false,
    exploratory: false,
    trace: [...o.trace, produced ? `autopilot pick: ${pick.reason}` : 'autopilot pick: another thread was chosen'],
  });
  let draftId = '';
  for (let i = 0; i < options.length; i += 1) {
    const o = options[i];
    if (i === pick.option) draftId = await fileScan(accountId, settings, 'Autopilot', record(o, o.versions[pick.version], true, ''), true);
    else await fileScan(accountId, settings, 'Autopilot', record(o, o.versions[0], false, 'The autopilot replied in another thread.'));
  }

  const enqueue = await enqueueApprovedComment(accountId, draftId, { uid: AUTOPILOT_ACTOR.uid, name: 'Autopilot', autopilot: true });
  const where = `r/${chosen.thread.post.subreddit} — reply to u/${chosen.target.comment.author}`;
  return enqueue.queued
    ? { status: 'queued', detail: `${where}, chosen from ${options.length} threads`, draftId, jobId: enqueue.jobId ?? '', stats: stats() }
    : { status: 'refused', detail: enqueue.reason || 'Not queued.', draftId, stats: stats() };
}
