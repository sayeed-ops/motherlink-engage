import 'server-only';

import { FieldValue } from 'firebase-admin/firestore';
import { adminDb } from './admin';
import { accountPlatform } from '@/modules/accounts/platform';
import { normalizeCommunityList, normalizeSubredditName } from '@/modules/reddit/subreddits';
import {
  heldCommunities,
  mergeRule,
  normalizeClears,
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
//   accounts/{id}.commentClears.<subreddit>                           — confirmed as meeting a rule
//   accounts/{id}.manualKarma { comment, atMs }                       — typed in by a person
// Nothing here reads Reddit.

const HOLD_FIELDS = ['label', 'platform', 'status', 'createdAt', 'commentHolds', 'commentClears', 'manualKarma', 'warmupCommunities'];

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
    clears: normalizeClears(account.commentClears),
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
      : accounts().select(...HOLD_FIELDS).get().then((s) => s.docs),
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

/** The other accounts, for the "Removed by mods" form: which to hold too. */
export async function removalCandidates(subreddit: string, excludeAccountId: string) {
  const name = normalizeSubredditName(subreddit);
  const docs = (await accounts().select(...HOLD_FIELDS).get()).docs;
  return docs
    .filter((d) => d.id !== excludeAccountId && accountPlatform(d.data()) === 'reddit' && d.get('status') !== 'banned')
    .map((d) => {
      const a = d.data() as Record<string, unknown>;
      const row = normalizeCommunityList(a.warmupCommunities).find((c) => c.name === name);
      return {
        accountId: d.id,
        label: String(a.label ?? d.id),
        karma: readManualKarma(a.manualKarma),
        /** On its list tagged Comment: the accounts this really matters for. */
        commentsThere: !!row?.roles.includes('comment'),
        onList: !!row,
      };
    })
    .sort((x, y) => Number(y.commentsThere) - Number(x.commentsThere) || x.label.localeCompare(y.label));
}

/**
 * "Removed by mods" on a posted comment in Activity. The removed account is
 * always held. Of the others, `holdAccountIds` are held the same way and
 * `clearAccountIds` are recorded as already meeting the rule. For karma and age
 * the subreddit also gets a rule, which holds every account not in either list
 * (new accounts included) until its karma is known to be enough.
 */
export async function recordRemoval(input: {
  jobId: string;
  reason: HoldReason;
  minCommentKarma: number;
  minAgeDays: number;
  holdAccountIds: string[];
  clearAccountIds: string[];
  by: string;
}): Promise<{ accountId: string; subreddit: string; held: number; cleared: number }> {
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
  const hold = { reason: input.reason, minCommentKarma, minAgeDays, sinceMs: nowMs };
  const holdIds = [...new Set([accountId, ...input.holdAccountIds])];
  const clearIds = input.reason === 'other' ? [] : [...new Set(input.clearAccountIds)].filter((id) => !holdIds.includes(id));

  // The rule (karma, age) — only ever stricter. Clears are given at its level.
  let rule: CommunityRule | null = null;
  if (input.reason !== 'other') {
    rule = await adminDb().runTransaction(async (tx) => {
      const snap = await tx.get(rulesRef());
      const rules = normalizeRules(snap.get('rules'));
      const next = mergeRule(rules[subreddit], { minCommentKarma, minAgeDays }, input.by, nowMs);
      tx.set(rulesRef(), { rules: { ...rules, [subreddit]: next } }, { merge: false });
      return next;
    });
  }

  const known = new Set((await adminDb().getAll(...[...holdIds, ...clearIds].map((id) => accounts().doc(id)))).filter((d) => d.exists).map((d) => d.id));
  const batch = adminDb().batch();
  batch.update(jobRef, { modRemoved: { reason: input.reason, minCommentKarma, minAgeDays, atMs: nowMs, by: input.by } });
  for (const id of holdIds.filter((x) => known.has(x))) {
    batch.update(accounts().doc(id), { [`commentHolds.${subreddit}`]: hold, [`commentClears.${subreddit}`]: FieldValue.delete(), updatedAt: FieldValue.serverTimestamp() });
  }
  for (const id of clearIds.filter((x) => known.has(x))) {
    batch.update(accounts().doc(id), {
      [`commentClears.${subreddit}`]: { minCommentKarma: rule!.minCommentKarma, minAgeDays: rule!.minAgeDays, atMs: nowMs, by: input.by },
      [`commentHolds.${subreddit}`]: FieldValue.delete(),
      updatedAt: FieldValue.serverTimestamp(),
    });
  }
  await batch.commit();
  return { accountId, subreddit, held: holdIds.filter((x) => known.has(x)).length, cleared: clearIds.filter((x) => known.has(x)).length };
}

/** "Has enough" on the Autopilot tab: a person confirms the account meets the
 *  subreddit's rule without typing a number. Its own hold there goes too. */
export async function clearHold(accountId: string, subreddit: string, by: string): Promise<void> {
  const name = normalizeSubredditName(subreddit);
  if (!name) throw new Error('Which subreddit?');
  const [snap, rules] = await Promise.all([accounts().doc(accountId).get(), getCommunityRules()]);
  if (!snap.exists) throw new Error('No such account.');
  const own = normalizeHolds(snap.get('commentHolds'))[name];
  const rule = rules[name];
  await accounts()
    .doc(accountId)
    .update({
      [`commentClears.${name}`]: {
        minCommentKarma: Math.max(rule?.minCommentKarma ?? 0, own?.minCommentKarma ?? 0),
        minAgeDays: Math.max(rule?.minAgeDays ?? 0, own?.minAgeDays ?? 0),
        atMs: Date.now(),
        by,
      },
      [`commentHolds.${name}`]: FieldValue.delete(),
      updatedAt: FieldValue.serverTimestamp(),
    });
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
