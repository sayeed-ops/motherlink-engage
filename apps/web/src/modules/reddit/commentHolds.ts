import { normalizeSubredditName } from './subreddits';

// Comment holds: a subreddit an account must not comment in yet.
//
// A comment removed by a subreddit's moderators (usually AutoModerator: "not
// enough comment karma") is recorded by hand from Activity. That saves:
//   - a RULE for the subreddit (`agents/communityRules`), which holds every
//     account that has not shown it meets it, before it ever comments there;
//   - a HOLD on the account that was removed (`account.commentHolds`), which
//     only lifts on a karma number entered AFTER the removal.
// Nothing here reads Reddit. The only karma Engage trusts for this is the number
// a person typed in (`account.manualKarma`), with the date it was typed.
//
// While held, the account still browses and upvotes there; only comments stop.
// After `every` comments posted elsewhere, the hold asks a person to look again.

export type HoldReason = 'karma' | 'age' | 'other';

export const HOLD_REASON_LABEL: Record<HoldReason, string> = {
  karma: 'Not enough comment karma',
  age: 'Account too new',
  other: 'Other / unknown',
};

export interface CommunityRule {
  minCommentKarma: number;
  minAgeDays: number;
  setAtMs: number;
  setBy: string;
}

export interface AccountHold {
  reason: HoldReason;
  minCommentKarma: number;
  minAgeDays: number;
  /** When the removal was recorded, or "not yet" was last answered. */
  sinceMs: number;
}

/** A person confirmed this account already meets the subreddit's rule (unticked
 *  when the removal was recorded, or "Has enough" on its Autopilot tab) without
 *  typing a number. Valid up to the rule it was given for: a stricter rule later
 *  holds the account again. */
export interface CommentClear {
  minCommentKarma: number;
  minAgeDays: number;
  atMs: number;
}

export interface ManualKarma {
  comment: number;
  atMs: number;
}

/** Comments posted elsewhere before a hold asks for a check (Settings → Autopilot). */
export const DEFAULT_CHECK_EVERY = 3;
export const MAX_RULE_KARMA = 10_000;
export const MAX_RULE_AGE_DAYS = 3_650;

const DAY_MS = 86_400_000;
const int = (v: unknown, max: number) => {
  const n = Math.round(Number(v));
  return Number.isFinite(n) ? Math.min(max, Math.max(0, n)) : 0;
};
const isReason = (v: unknown): v is HoldReason => v === 'karma' || v === 'age' || v === 'other';

export function normalizeRules(raw: unknown): Record<string, CommunityRule> {
  const out: Record<string, CommunityRule> = {};
  if (!raw || typeof raw !== 'object') return out;
  for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
    const name = normalizeSubredditName(key);
    const v = (value ?? {}) as Record<string, unknown>;
    const rule = {
      minCommentKarma: int(v.minCommentKarma, MAX_RULE_KARMA),
      minAgeDays: int(v.minAgeDays, MAX_RULE_AGE_DAYS),
      setAtMs: int(v.setAtMs, Number.MAX_SAFE_INTEGER),
      setBy: typeof v.setBy === 'string' ? v.setBy.slice(0, 80) : '',
    };
    if (name && (rule.minCommentKarma > 0 || rule.minAgeDays > 0)) out[name] = rule;
  }
  return out;
}

export function normalizeHolds(raw: unknown): Record<string, AccountHold> {
  const out: Record<string, AccountHold> = {};
  if (!raw || typeof raw !== 'object') return out;
  for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
    const name = normalizeSubredditName(key);
    const v = (value ?? {}) as Record<string, unknown>;
    if (!name || !isReason(v.reason)) continue;
    out[name] = {
      reason: v.reason,
      minCommentKarma: int(v.minCommentKarma, MAX_RULE_KARMA),
      minAgeDays: int(v.minAgeDays, MAX_RULE_AGE_DAYS),
      sinceMs: int(v.sinceMs, Number.MAX_SAFE_INTEGER),
    };
  }
  return out;
}

export function normalizeClears(raw: unknown): Record<string, CommentClear> {
  const out: Record<string, CommentClear> = {};
  if (!raw || typeof raw !== 'object') return out;
  for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
    const name = normalizeSubredditName(key);
    const v = (value ?? {}) as Record<string, unknown>;
    if (!name || !v || typeof v !== 'object') continue;
    out[name] = { minCommentKarma: int(v.minCommentKarma, MAX_RULE_KARMA), minAgeDays: int(v.minAgeDays, MAX_RULE_AGE_DAYS), atMs: int(v.atMs, Number.MAX_SAFE_INTEGER) };
  }
  return out;
}

export function readManualKarma(raw: unknown): ManualKarma | null {
  const v = raw as Record<string, unknown> | null;
  if (!v || typeof v !== 'object') return null;
  const comment = Number(v.comment);
  const atMs = Number(v.atMs);
  if (!Number.isFinite(comment) || !Number.isFinite(atMs) || atMs <= 0) return null;
  return { comment: Math.round(comment), atMs };
}

export interface HeldCommunity {
  subreddit: string;
  /** The karma it needs (0 = no karma requirement left unmet). */
  minCommentKarma: number;
  /** The account age it needs, in days (0 = met or none). */
  minAgeDays: number;
  /** A removal for another reason: lifted only by a person. */
  other: boolean;
  /** This account was removed there (an account hold), not only a rule for all. */
  removedHere: boolean;
  /** Comments posted elsewhere count from here. */
  countFromMs: number;
  /** A person can lift it: karma to enter, or an "other" hold to decide. An
   *  age-only hold lifts by itself at `liftsAtMs`. */
  checkable: boolean;
  liftsAtMs: number;
}

/**
 * The subreddits this account must not comment in now. Rules for every account
 * are met by any entered karma at or above them; the account's own hold only
 * by karma entered after the removal (the number from before is what got it
 * removed).
 */
export function heldCommunities(input: {
  rules: Record<string, CommunityRule>;
  holds: Record<string, AccountHold>;
  /** Confirmed as meeting a rule without a number (CommentClear). */
  clears?: Record<string, CommentClear>;
  karma: ManualKarma | null;
  accountCreatedMs: number;
  nowMs: number;
}): HeldCommunity[] {
  const { rules, holds, karma, accountCreatedMs, nowMs } = input;
  const clears = input.clears ?? {};
  const out: HeldCommunity[] = [];
  const names = [...new Set([...Object.keys(rules), ...Object.keys(holds)])].sort();
  const ageDays = accountCreatedMs > 0 ? (nowMs - accountCreatedMs) / DAY_MS : -1;
  for (const subreddit of names) {
    const rule = rules[subreddit];
    const hold = holds[subreddit];
    const ruleKarma = rule?.minCommentKarma ?? 0;
    const holdKarma = hold && hold.reason === 'karma' ? Math.max(1, hold.minCommentKarma) : 0;
    const clear = clears[subreddit];
    const ruleKarmaMet = ruleKarma === 0 || (!!karma && karma.comment >= ruleKarma) || (!!clear && clear.minCommentKarma >= ruleKarma);
    const holdKarmaMet = holdKarma === 0 || (!!karma && karma.comment >= holdKarma && karma.atMs > hold!.sinceMs);
    const karmaMet = ruleKarmaMet && holdKarmaMet;
    // A rule's age is also met by a clear; the account's own removal only by age.
    const ruleAge = rule?.minAgeDays ?? 0;
    const holdAge = hold && hold.reason === 'age' ? hold.minAgeDays : 0;
    const ruleAgeMet = ruleAge === 0 || ageDays >= ruleAge || (!!clear && clear.minAgeDays >= ruleAge);
    const holdAgeMet = holdAge === 0 || ageDays >= holdAge;
    const ageMet = ruleAgeMet && holdAgeMet;
    const minAge = Math.max(ruleAgeMet ? 0 : ruleAge, holdAgeMet ? 0 : holdAge);
    const other = hold?.reason === 'other';
    if (karmaMet && ageMet && !other) continue;
    // Counting restarts at the removal, the rule, or the last karma entered
    // while the karma was still short ("not yet").
    const countFromMs = Math.max(
      karmaMet ? 0 : (rule?.setAtMs ?? 0),
      hold?.sinceMs ?? 0,
      !karmaMet && karma ? karma.atMs : 0,
    );
    out.push({
      subreddit,
      minCommentKarma: karmaMet ? 0 : Math.max(ruleKarma, holdKarma),
      minAgeDays: ageMet ? 0 : minAge,
      other,
      removedHere: !!hold,
      countFromMs,
      checkable: !karmaMet || other,
      liftsAtMs: !ageMet && karmaMet && !other && accountCreatedMs > 0 ? accountCreatedMs + minAge * DAY_MS : 0,
    });
  }
  return out;
}

/** What is missing, in words. */
export function holdNeed(h: HeldCommunity): string {
  const parts: string[] = [];
  if (h.minCommentKarma > 0) parts.push(`needs ${h.minCommentKarma} comment karma`);
  if (h.minAgeDays > 0) parts.push(`needs an account ${h.minAgeDays}+ days old`);
  if (h.other) parts.push('removed by mods (reason not known)');
  return parts.join(' · ');
}

export interface PostedJob {
  kind: string;
  status: string;
  subreddit: string;
  atMs: number;
}

/** Comments posted in OTHER subreddits since `sinceMs` — warm-up comments and
 *  project replies alike. Failed, cancelled and queued ones do not count. */
export function postedElsewhere(jobs: PostedJob[], subreddit: string, sinceMs: number): number {
  return jobs.filter(
    (j) => (j.kind === 'comment' || j.kind === 'post') && j.status === 'posted' && j.atMs >= sinceMs && normalizeSubredditName(j.subreddit) !== subreddit,
  ).length;
}

/** A rule recorded for every account only ever gets stricter: the higher
 *  number of the old rule and the new removal wins. */
export function mergeRule(old: CommunityRule | undefined, add: { minCommentKarma: number; minAgeDays: number }, by: string, nowMs: number): CommunityRule {
  return {
    minCommentKarma: Math.max(old?.minCommentKarma ?? 0, int(add.minCommentKarma, MAX_RULE_KARMA)),
    minAgeDays: Math.max(old?.minAgeDays ?? 0, int(add.minAgeDays, MAX_RULE_AGE_DAYS)),
    setAtMs: nowMs,
    setBy: by.slice(0, 80),
  };
}

/** The badge text for a subreddit's rule, e.g. "needs 1 comment karma". */
export function ruleLabel(rule: CommunityRule): string {
  const parts: string[] = [];
  if (rule.minCommentKarma > 0) parts.push(`${rule.minCommentKarma} comment karma`);
  if (rule.minAgeDays > 0) parts.push(`account ${rule.minAgeDays}+ days`);
  return `needs ${parts.join(' + ')}`;
}
