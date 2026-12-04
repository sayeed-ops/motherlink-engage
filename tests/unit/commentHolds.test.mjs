// Comment holds: subreddits an account must not comment in after a removal by
// the moderators, lifted by karma a person typed in (never read from Reddit).

import { test } from 'node:test';
import assert from 'node:assert/strict';

import {
  heldCommunities, holdNeed, mergeRule, normalizeClears, normalizeHolds, normalizeRules, postedElsewhere, readManualKarma, ruleLabel,
} from '../../apps/web/src/modules/reddit/commentHolds.ts';

const DAY = 86_400_000;
const NOW = Date.UTC(2026, 11, 4, 12);
const created = NOW - 40 * DAY;
const rule = (k, at = NOW - 5 * DAY, age = 0) => ({ minCommentKarma: k, minAgeDays: age, setAtMs: at, setBy: 'x' });
const held = (o) => heldCommunities({ rules: {}, holds: {}, karma: null, accountCreatedMs: created, nowMs: NOW, ...o });

test('a rule for every account holds accounts with no karma entered, before they ever comment there', () => {
  const h = held({ rules: { onlinegambling: rule(1) } });
  assert.equal(h.length, 1);
  assert.equal(h[0].subreddit, 'onlinegambling');
  assert.equal(h[0].minCommentKarma, 1);
  assert.equal(h[0].removedHere, false);
  assert.equal(h[0].checkable, true);
});

test('a rule is met by any karma entered at or above it, old or new', () => {
  assert.equal(held({ rules: { onlinegambling: rule(1) }, karma: { comment: 1, atMs: NOW - 30 * DAY } }).length, 0);
  assert.equal(held({ rules: { onlinegambling: rule(2) }, karma: { comment: 1, atMs: NOW } }).length, 1);
});

test('the removed account is only cleared by karma entered AFTER the removal', () => {
  const holds = { onlinegambling: { reason: 'karma', minCommentKarma: 1, minAgeDays: 0, sinceMs: NOW - DAY } };
  // 5 karma typed in before the removal: that number is what got it removed.
  assert.equal(held({ holds, karma: { comment: 5, atMs: NOW - 2 * DAY } }).length, 1);
  assert.equal(held({ holds, karma: { comment: 1, atMs: NOW - 1000 } }).length, 0);
  assert.equal(held({ holds, karma: { comment: 0, atMs: NOW - 1000 } }).length, 1);
});

test('counting restarts at the removal, and again at a karma check that was still short', () => {
  const holds = { onlinegambling: { reason: 'karma', minCommentKarma: 1, minAgeDays: 0, sinceMs: NOW - 3 * DAY } };
  assert.equal(held({ holds, rules: { onlinegambling: rule(1, NOW - 4 * DAY) } })[0].countFromMs, NOW - 3 * DAY);
  assert.equal(held({ holds, karma: { comment: 0, atMs: NOW - DAY } })[0].countFromMs, NOW - DAY);
});

test('an "other" hold is never lifted by karma, only by a person', () => {
  const holds = { slots: { reason: 'other', minCommentKarma: 0, minAgeDays: 0, sinceMs: NOW - DAY } };
  const h = held({ holds, karma: { comment: 500, atMs: NOW } });
  assert.equal(h.length, 1);
  assert.equal(h[0].other, true);
  assert.equal(h[0].checkable, true);
  assert.match(holdNeed(h[0]), /reason not known/);
});

test('an age rule lifts by itself, with the day it lifts', () => {
  const h = held({ rules: { soccerbetting: rule(0, NOW - DAY, 60) } });
  assert.equal(h.length, 1);
  assert.equal(h[0].checkable, false);
  assert.equal(h[0].liftsAtMs, created + 60 * DAY);
  assert.equal(held({ rules: { soccerbetting: rule(0, NOW - DAY, 30) } }).length, 0);
});

test('only posted comments in OTHER subreddits count', () => {
  const jobs = [
    { kind: 'comment', status: 'posted', subreddit: 'football', atMs: NOW - 1000 },
    { kind: 'post', status: 'posted', subreddit: 'LaLiga', atMs: NOW - 1000 },
    { kind: 'comment', status: 'posted', subreddit: 'OnlineGambling', atMs: NOW - 1000 }, // the held one
    { kind: 'comment', status: 'failed', subreddit: 'football', atMs: NOW - 1000 },
    { kind: 'warmup', status: 'completed', subreddit: '', atMs: NOW - 1000 },
    { kind: 'comment', status: 'posted', subreddit: 'football', atMs: NOW - 10 * DAY }, // before the hold
  ];
  assert.equal(postedElsewhere(jobs, 'onlinegambling', NOW - DAY), 2);
});

test('a rule only ever gets stricter', () => {
  const r = mergeRule(rule(5), { minCommentKarma: 1, minAgeDays: 10 }, 'me', NOW);
  assert.equal(r.minCommentKarma, 5);
  assert.equal(r.minAgeDays, 10);
  assert.equal(ruleLabel(r), 'needs 5 comment karma + account 10+ days');
});

test('untrusted input is cleaned', () => {
  assert.deepEqual(Object.keys(normalizeRules({ 'r/OnlineGambling': rule(1), empty: rule(0), bad: null })), ['onlinegambling']);
  assert.deepEqual(Object.keys(normalizeHolds({ slots: { reason: 'nope' }, Poker: { reason: 'other', sinceMs: 1 } })), ['poker']);
  assert.equal(readManualKarma({ comment: 'x', atMs: 1 }), null);
  assert.deepEqual(readManualKarma({ comment: 3, atMs: 5 }), { comment: 3, atMs: 5 });
});

test('an account unticked at the removal (cleared) is not held by the rule, until the rule gets stricter', () => {
  const clears = { onlinegambling: { minCommentKarma: 1, minAgeDays: 0, atMs: NOW - DAY } };
  assert.equal(held({ rules: { onlinegambling: rule(1) }, clears }).length, 0);
  assert.equal(held({ rules: { onlinegambling: rule(3) }, clears }).length, 1);
  // A clear for one subreddit says nothing about another.
  assert.equal(held({ rules: { slots: rule(1) }, clears }).length, 1);
});

test("a clear never lifts the account's own removal", () => {
  const clears = { onlinegambling: { minCommentKarma: 1, minAgeDays: 0, atMs: NOW } };
  const holds = { onlinegambling: { reason: 'karma', minCommentKarma: 1, minAgeDays: 0, sinceMs: NOW - DAY } };
  assert.equal(held({ rules: { onlinegambling: rule(1) }, holds, clears }).length, 1);
});
