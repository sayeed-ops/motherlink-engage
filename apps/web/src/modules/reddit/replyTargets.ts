// The autopilot's REPLY mode: which threads to enter and which comment to answer.
//
// PURE — no I/O — so the rules can be tested and read in one place. The server
// half (finding posts, reading threads, writing, queueing) is
// server/autopilotReply.ts.
//
// Where these numbers come from (docs/REPLY-PLAYBOOK.md, December 2026): 38
// comments by four accounts that earn a lot of comment karma. Almost all are
// replies, not top-level comments. The comment they answer was written in the
// first ~4 minutes after the post and sits first in Reddit's Best order; they
// answer it 10–45 minutes after the post, with one short sentence that builds on
// it. A vote count is NOT a signal at that moment: early in AskReddit every
// comment still reads 1, so the order Reddit shows is what a person goes by.

import type { PostSummary, ThreadComment, ThreadSnapshot } from '@/modules/forum/reader/types';

export const REPLY_RULES = {
  /** The post's age when the reply is written, in minutes. Earlier and no
   *  comment has had time to win; later and the top of the thread has filled up. */
  minPostAgeMinutes: 8,
  maxPostAgeMinutes: 45,
  /** A post that is going somewhere: enough comments, arriving fast enough. */
  minComments: 8,
  minCommentsPerMinute: 0.4,
  /** The comment answered was one of the first: written this soon after the post. */
  parentWithinMinutes: 6,
  /** …and is still near the top of Reddit's Best order (1 = first shown). */
  maxParentRank: 3,
  /** …and has not gathered a pile of replies yet — joining late in a crowded
   *  chain buries the reply. */
  maxParentReplies: 3,
  /** Short answers make the best openings ("Mosquito", "Crash"); a wall of text
   *  is someone else's essay. */
  maxParentChars: 280,
} as const;

/** One sentence. Measured on the sample: 8–21 words. */
export const REPLY_LENGTH = { min: 5, max: 24, target: 14 } as const;

/** Never answered, whatever their place. */
const SKIP_AUTHORS = new Set(['automoderator', '[deleted]', '[removed]']);

export interface ReplyThreadVerdict {
  ok: boolean;
  reason: string;
  ageMinutes: number;
  commentsPerMinute: number;
}

export function judgeReplyThread(post: PostSummary, nowMs: number, rules = REPLY_RULES): ReplyThreadVerdict {
  const ageMinutes = (nowMs - post.createdAtMs) / 60_000;
  const commentsPerMinute = post.numComments / Math.max(1, ageMinutes);
  const no = (reason: string): ReplyThreadVerdict => ({ ok: false, reason, ageMinutes, commentsPerMinute });
  if (post.isNsfw) return no('NSFW');
  if (post.isLocked || post.isArchived) return no('locked or archived');
  if (post.isRemoved || post.isQuarantined) return no('removed or quarantined');
  if (post.isContestMode) return no('contest mode (random comment order)');
  if (post.isStickied) return no('a pinned post');
  if (ageMinutes < rules.minPostAgeMinutes) return no(`too new (${Math.round(ageMinutes)} min)`);
  if (ageMinutes > rules.maxPostAgeMinutes) return no(`too old (${Math.round(ageMinutes)} min)`);
  if (post.numComments < rules.minComments) return no(`only ${post.numComments} comments`);
  if (commentsPerMinute < rules.minCommentsPerMinute) return no(`slow (${commentsPerMinute.toFixed(2)} comments/min)`);
  return { ok: true, reason: '', ageMinutes, commentsPerMinute };
}

export interface ReplyTarget {
  comment: ThreadComment;
  /** Its place in Reddit's Best order among the comments we could answer. */
  rank: number;
}

/**
 * The comment to answer, or null with the reason.
 *
 * `ourUsernames`: every account of ours, lowercased. Replying to one of our own
 * accounts is the clearest sign of a network there is.
 */
export function pickReplyTarget(
  thread: Pick<ThreadSnapshot, 'post' | 'comments'>,
  ourUsernames: ReadonlySet<string>,
  rules = REPLY_RULES,
): { target: ReplyTarget | null; reason: string } {
  // Best order where the reader gave it; score order otherwise.
  const ordered = [...thread.comments]
    .filter((c) => !c.isModerator)
    .sort((a, b) => (a.bestRank ?? Number.MAX_SAFE_INTEGER) - (b.bestRank ?? Number.MAX_SAFE_INTEGER) || b.score - a.score);
  const reasons: string[] = [];
  for (let i = 0; i < Math.min(ordered.length, rules.maxParentRank); i += 1) {
    const c = ordered[i];
    const author = c.author.toLowerCase();
    const why = (() => {
      if (SKIP_AUTHORS.has(author) || author.endsWith('bot')) return 'a bot or deleted';
      if (ourUsernames.has(author)) return 'one of our accounts';
      if (c.isOp) return 'the post’s author';
      if (!c.body.trim()) return 'empty';
      if ((c.createdAtMs - thread.post.createdAtMs) / 60_000 > rules.parentWithinMinutes) return 'not one of the first comments';
      if (c.replyCount > rules.maxParentReplies) return `already ${c.replyCount} replies`;
      if (c.body.length > rules.maxParentChars) return 'too long';
      if (/https?:\/\/|\]\(/i.test(c.body)) return 'has a link';
      return '';
    })();
    if (!why) return { target: { comment: c, rank: i + 1 }, reason: '' };
    reasons.push(`#${i + 1} ${why}`);
  }
  return { target: null, reason: reasons.length ? `no comment to answer (${reasons.join('; ')})` : 'no comments yet' };
}
