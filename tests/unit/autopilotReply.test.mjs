// The autopilot's reply mode — thread rules, comment choice, prompt parsers.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { judgeReplyThread, pickReplyTarget } from '../../apps/web/src/modules/reddit/replyTargets.ts';
import { buildReplyPrompt, parseReplyAnswer, parseReplyPick } from '../../apps/web/src/modules/forum/reply/replyPrompt.ts';
import { commentPairs } from '../../apps/web/src/modules/reddit/commentKarma/pairs.ts';

const NOW = 1_800_000_000_000;
const MIN = 60_000;
const post = (over = {}) => ({
  redditPostId: 'abc', subreddit: 'askreddit', title: 'What animal is scariest?', body: '', author: 'op', permalink: '/r/askreddit/comments/abc/x/',
  createdAtMs: NOW - 20 * MIN, score: 5, numComments: 40, upvoteRatio: null, flair: null, media: 'text',
  isLocked: false, isArchived: false, isStickied: false, isNsfw: false, isContestMode: false, isQuarantined: false, isRemoved: false, isScoreHidden: false,
  ...over,
});
const comment = (over = {}) => ({ commentId: 't1_c1', author: 'someone', body: 'Mosquito', score: 1, createdAtMs: NOW - 18 * MIN, isOp: false, replyCount: 0, bestRank: 1, ...over });

test('a fast post in the window passes', () => {
  assert.equal(judgeReplyThread(post(), NOW).ok, true);
});

test('too new, too old, slow, NSFW and locked posts are refused', () => {
  assert.match(judgeReplyThread(post({ createdAtMs: NOW - 3 * MIN }), NOW).reason, /too new/);
  assert.match(judgeReplyThread(post({ createdAtMs: NOW - 90 * MIN }), NOW).reason, /too old/);
  assert.match(judgeReplyThread(post({ numComments: 9, createdAtMs: NOW - 40 * MIN }), NOW).reason, /slow/);
  assert.match(judgeReplyThread(post({ numComments: 3 }), NOW).reason, /only 3/);
  assert.equal(judgeReplyThread(post({ isNsfw: true }), NOW).ok, false);
  assert.equal(judgeReplyThread(post({ isLocked: true }), NOW).ok, false);
});

test('the first comment in Best order is answered, whatever its score', () => {
  const thread = { post: post(), comments: [comment({ commentId: 't1_b', bestRank: 2, score: 9 }), comment({ commentId: 't1_a', bestRank: 1, score: 1 })] };
  assert.equal(pickReplyTarget(thread, new Set()).target.comment.commentId, 't1_a');
});

test('ours, the OP, late, crowded, long, linked and moderator comments are passed over', () => {
  const ours = new Set(['ouraccount']);
  const cs = [
    comment({ commentId: 't1_m', isModerator: true, bestRank: 1 }),
    comment({ commentId: 't1_o', author: 'OurAccount', bestRank: 2 }),
    comment({ commentId: 't1_p', isOp: true, bestRank: 3 }),
    comment({ commentId: 't1_ok', bestRank: 4 }),
  ];
  // The moderator does not count; ours and the OP are skipped; #3 is answered.
  assert.equal(pickReplyTarget({ post: post(), comments: cs }, ours).target.comment.commentId, 't1_ok');
  const none = pickReplyTarget({ post: post(), comments: [cs[1], cs[2], comment({ commentId: 't1_l', bestRank: 3, replyCount: 9 }), cs[3]] }, ours);
  assert.equal(none.target, null); // only the first three in Best order are considered
  assert.match(none.reason, /our accounts/);
  assert.equal(pickReplyTarget({ post: post(), comments: [comment({ createdAtMs: NOW - 5 * MIN })] }, ours).target, null);
  assert.equal(pickReplyTarget({ post: post(), comments: [comment({ replyCount: 7 })] }, ours).target, null);
  assert.equal(pickReplyTarget({ post: post(), comments: [comment({ body: 'x'.repeat(400) })] }, ours).target, null);
  assert.equal(pickReplyTarget({ post: post(), comments: [comment({ body: 'see https://a.b' })] }, ours).target, null);
  assert.equal(pickReplyTarget({ post: post(), comments: [comment({ author: 'AutoModerator' })] }, ours).target, null);
});

test('the writer can skip, and its versions are cleaned and capped', () => {
  assert.deepEqual(parseReplyAnswer({ skip: true, reason: 'politics' }), { skip: true, reason: 'politics', texts: [] });
  const a = parseReplyAnswer({ skip: false, candidates: [{ text: '"One."' }, 'Two.', { text: 'one.' }, 'Three.', 'Four.'] });
  assert.deepEqual(a.texts, ['One.', 'Two.', 'Three.']);
  assert.equal(parseReplyAnswer('nope'), null);
});

test('the pick must name a real option and version', () => {
  const opts = [{ post: { subreddit: 'a', title: 't' }, parent: { body: 'b' }, versions: ['x', 'y'] }];
  assert.deepEqual(parseReplyPick({ option: 1, version: 2, reason: 'r' }, opts), { option: 0, version: 1, reason: 'r' });
  assert.equal(parseReplyPick({ option: 2, version: 1 }, opts), null);
  assert.equal(parseReplyPick({ option: 1, version: 3 }, opts), null);
});

test('the prompt carries the comment, the post and the never-claims', () => {
  const { user } = buildReplyPrompt({ post: { subreddit: 'askreddit', title: 'T', body: '' }, parent: { author: 'x', body: 'Mosquito' }, others: [{ body: 'Shark' }], persona: { topics: [], situation: '', neverClaims: ['a doctor'] } });
  assert.match(user, /Mosquito/);
  assert.match(user, /r\/askreddit/);
  assert.match(user, /a doctor/);
});

test('reply pairs come only from joined communities tagged Reply', () => {
  const list = [
    { name: 'askreddit', roles: ['browse', 'follow', 'reply'] },
    { name: 'soccer', roles: ['browse', 'follow', 'reply'] },
    { name: 'cats', roles: ['comment'] },
  ];
  assert.deepEqual(commentPairs(list, [], ['askreddit', 'cats'], 'reply').map((p) => p.subreddit), ['askreddit']);
  assert.deepEqual(commentPairs(list, [], ['askreddit', 'cats']).map((p) => p.subreddit), ['cats']);
});
