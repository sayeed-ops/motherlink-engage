import 'server-only';

import { FieldValue } from 'firebase-admin/firestore';
import { adminDb } from './admin';
import { accountPlatform } from '@/modules/accounts/platform';
import { normalizeCommunityList, normalizeSubredditName } from '@/modules/reddit/subreddits';
import {
  heldCommunities,
  mergeRule,
  normalizeHolds,
  normalizeRules,
  postedElsewhere,
  readManualKarma,
  type CommunityRule,
  type HeldCommunity,
  type HoldReason,
  type ManualKarma,
} from '@/modules/reddit/commentHolds';

// Comment holds, stored and read (the rules themselves: modules/reddit/commentHolds.ts).
//   agents/communityRules  { rules: { <subreddit>: CommunityRule } }  — for every account
//   accounts/{id}.commentHolds.<subreddit>                            — this account's removals
//   accounts/{id}.manualKarma { comment, atMs }                       — typed in by a person
// Nothing here reads Reddit.

const rulesRef = () => adminDb().collection('agents').doc('communityRules');
const accounts = () => adminDb().collection('accounts');

const toMs = (v: unknown): number =>
  typeof v === 'number' ? v : v && typeof v === 'object' && 'toMillis' in v ? (v as { toMillis(): number }).toMillis() : 0;

export async function getCommunityRules(): Promise<Record<string, CommunityRule>> {
  const snap = await rulesRef().get();
  return normalizeRules(snap.get('rules'));
}

export function heldFor(account: Record<string, unknown>, rules: Record<string, CommunityRule>, nowMs = Date.now()): HeldCommunity[] {
  return heldCommunities({
    rules,
    holds: normalizeHolds(account.commentHolds),
    karma: readManualKarma(account.manualKarma),
    accountCreatedMs: toMs(account.createdAt),
    nowMs,
  });
}

/** The subreddits this account must not comment in right now. Every comment
 *  path asks this: the autopilot, "Look for a comment", and project replies. */
export async function heldSubreddits(account: Record<string, unknown>, rules?: Record<string, CommunityRule>): Promise<Set<string>> {
  return new Set(heldFor(account, rules ?? (await getCommunityRules())).map((h) => h.subreddit));
}

/** Why a project reply in this subreddit is refused, or '' when it is not. */
export async function holdRefusal(account: Record<string, unknown>, subreddit: string): Promise<string> {
  const name = normalizeSubredditName(subreddit);
  const hold = heldFor(account, await getCommunityRules()).find((h) => h.subreddit === name);
  if (!hold) return '';
  const label = String(account.label ?? 'This account');
  const karma = readManualKarma(account.manualKarma);
  const parts: string[] = [];
  if (hold.minCommentKarma) parts.push(`it needs ${hold.minCommentKarma} comment karma (${karma ? `last entered ${karma.comment}` : 'no karma entered yet'})`);
  if (hold.minAgeDays) parts.push(`it needs an account ${hold.minAgeDays}+ days old`);
  if (hold.other) parts.push('a comment there was removed by its moderators');
  return `${label} is on hold for comments in r/${name}: ${parts.join('; ')}. Enter its karma on its Autopilot tab, or pick another account.`;
}

/** Holds that matter to this account: it has the subreddit tagged Comment, or
 *  was removed there. (A rule still blocks every comment path either way.) */
function relevantHolds(a: Record<string, unknown>, rules: Record<string, CommunityRule>, nowMs: number): HeldCommunity[] {
  const commentOn = new Set(normalizeCommunityList(a.warmupCommunities).filter((c) => c.roles.includes('comment')).map((c) => c.name));
  return heldFor(a, rules, nowMs).filter((h) => h.removedHere || commentOn.has(h.subreddit));
}

async function jobsSince(accountId: string, sinceMs: number) {
  const col = adminDb().collection('jobs');
  const docs = await col
    .where('accountId', '==', accountId)
    .where('createdAt', '>=', new Date(sinceMs))
    .orderBy('createdAt', 'desc')
    .select('kind', 'status', 'subreddit', 'createdAt')
    .get()
    .then((s) => s.docs)
    .catch((err: { code?: number }) => {
      if (err?.code !== 9) throw err; // the accountId + createdAt index is missing
      return col.where('accountId', '==', accountId).select('kind', 'status', 'subreddit', 'createdAt').get().then((s) => s.docs);
    });
  return docs.map((j) => ({ kind: String(j.get('kind') ?? ''), status: String(j.get('status') ?? ''), subreddit: String(j.get('subreddit') ?? ''), atMs: toMs(j.get('createdAt')) }));
}

// ---- The report: what each account is held from, and which need a check ----

export interface HoldRow extends HeldCommunity {
  /** Comments posted elsewhere since `countFromMs`. */
  posted: number;
  every: number;
  due: boolean;
}

export interface AccountHolds {
  accountId: string;
  label: string;
  karma: ManualKarma | null;
  holds: HoldRow[];
}

/**
 * Holds per Reddit account. A rule for every account is shown only where it
 * matters — the account has that subreddit tagged Comment, or was removed
 * there; it still blocks every comment path either way.
 */
export async function holdsReport(every: number, accountId?: string): Promise<{ accounts: AccountHolds[]; rules: Record<string, CommunityRule>; every: number }> {
  const [rules, docs] = await Promise.all([
    getCommunityRules(),
    accountId
      ? accounts().doc(accountId).get().then((d) => (d.exists ? [d] : []))
      : accounts().select('label', 'platform', 'status', 'createdAt', 'commentHolds', 'manualKarma', 'warmupCommunities').get().then((s) => s.docs),
  ]);
  const nowMs = Date.now();
  const out = await Promise.all(
    docs.map(async (d): Promise<AccountHolds | null> => {
      const a = (d.data() ?? {}) as Record<string, unknown>;
      if (accountPlatform(a) !== 'reddit' || a.status === 'banned') return null;
      const held = relevantHolds(a, rules, nowMs);
      if (!held.length) return null;
      const jobs = await jobsSince(d.id, Math.min(...held.map((h) => h.countFromMs)));
      return {
        accountId: d.id,
        label: String(a.label ?? d.id),
        karma: readManualKarma(a.manualKarma),
        holds: held.map((h) => {
          const posted = postedElsewhere(jobs, h.subreddit, h.countFromMs);
          return { ...h, posted, every, due: h.checkable && posted >= every };
        }),
      };
    }),
  );
  return { accounts: out.filter((x): x is AccountHolds => x !== null).sort((x, y) => x.label.localeCompare(y.label)), rules, every };
}

// ---- Changes ----

/** "Removed by mods" on a posted comment in Activity. */
export async function recordRemoval(input: {
  jobId: string;
  reason: HoldReason;
  minCommentKarma: number;
  minAgeDays: number;
  allAccounts: boolean;
  by: string;
}): Promise<{ accountId: string; subreddit: string; ruleForAll: boolean }> {
  const jobRef = adminDb().collection('jobs').doc(input.jobId);
  const job = await jobRef.get();
  if (!job.exists) throw new Error('No such comment.');
  const kind = String(job.get('kind') ?? '');
  if (kind !== 'comment' && kind !== 'post') throw new Error('Only a posted comment can be marked removed.');
  if (job.get('status') !== 'posted') throw new Error('That comment was never posted.');
  const accountId = String(job.get('accountId') ?? '');
  const subreddit = normalizeSubredditName(String(job.get('subreddit') ?? ''));
  if (!accountId || !subreddit) throw new Error('That comment has no account or subreddit.');

  const nowMs = Date.now();
  const minCommentKarma = input.reason === 'karma' ? Math.max(1, Math.round(input.minCommentKarma) || 0) : 0;
  const minAgeDays = input.reason === 'age' ? Math.max(1, Math.round(input.minAgeDays) || 0) : 0;
  const ruleForAll = input.allAccounts && input.reason !== 'other';

  await Promise.all([
    jobRef.update({ modRemoved: { reason: input.reason, minCommentKarma, minAgeDays, atMs: nowMs, by: input.by } }),
    accounts()
      .doc(accountId)
      .update({ [`commentHolds.${subreddit}`]: { reason: input.reason, minCommentKarma, minAgeDays, sinceMs: nowMs }, updatedAt: FieldValue.serverTimestamp() }),
    ruleForAll
      ? adminDb().runTransaction(async (tx) => {
          const snap = await tx.get(rulesRef());
          const rules = normalizeRules(snap.get('rules'));
          tx.set(rulesRef(), { rules: { ...rules, [subreddit]: mergeRule(rules[subreddit], { minCommentKarma, minAgeDays }, input.by, nowMs) } }, { merge: false });
        })
      : Promise.resolve(),
  ]);
  return { accountId, subreddit, ruleForAll };
}

/** The karma a person read off the profile. Lifts every hold it meets. */
export async function enterKarma(accountId: string, comment: number, by: string): Promise<{ lifted: string[]; still: HeldCommunity[] }> {
  const ref = accounts().doc(accountId);
  const before = await ref.get();
  if (!before.exists) throw new Error('No such account.');
  const rules = await getCommunityRules();
  const nowMs = Date.now();
  const heldBefore = relevantHolds(before.data() ?? {}, rules, nowMs).map((h) => h.subreddit);

  const karma = { comment: Math.max(-100_000, Math.min(10_000_000, Math.round(comment))), atMs: nowMs, by };
  const after = { ...(before.data() ?? {}), manualKarma: karma };
  const still = relevantHolds(after, rules, nowMs + 1);
  const stillNames = new Set(heldFor(after, rules, nowMs + 1).map((h) => h.subreddit));
  // Holds this number meets are deleted, so the account's list stays tidy.
  const metHolds = Object.entries(normalizeHolds(before.get('commentHolds')))
    .filter(([name, h]) => h.reason === 'karma' && !stillNames.has(name))
    .map(([name]) => name);
  await ref.update({
    manualKarma: karma,
    ...Object.fromEntries(metHolds.map((name) => [`commentHolds.${name}`, FieldValue.delete()])),
    updatedAt: FieldValue.serverTimestamp(),
  });
  return { lifted: heldBefore.filter((n) => !stillNames.has(n)), still };
}

/** An "other" hold: allow comments again, or wait for more comments elsewhere. */
export async function decideHold(accountId: string, subreddit: string, decision: 'allow' | 'wait'): Promise<void> {
  const name = normalizeSubredditName(subreddit);
  if (!name) throw new Error('Which subreddit?');
  const ref = accounts().doc(accountId);
  const snap = await ref.get();
  if (!snap.exists) throw new Error('No such account.');
  if (!normalizeHolds(snap.get('commentHolds'))[name]) throw new Error(`No hold on r/${name} for this account.`);
  await ref.update({
    [decision === 'allow' ? `commentHolds.${name}` : `commentHolds.${name}.sinceMs`]: decision === 'allow' ? FieldValue.delete() : Date.now(),
    updatedAt: FieldValue.serverTimestamp(),
  });
}

/** Take a rule for every account away (recorded by mistake). Accounts' own holds stay. */
export async function deleteRule(subreddit: string): Promise<void> {
  const name = normalizeSubredditName(subreddit);
  await adminDb().runTransaction(async (tx) => {
    const snap = await tx.get(rulesRef());
    const rules = normalizeRules(snap.get('rules'));
    delete rules[name];
    tx.set(rulesRef(), { rules }, { merge: false });
  });
}
