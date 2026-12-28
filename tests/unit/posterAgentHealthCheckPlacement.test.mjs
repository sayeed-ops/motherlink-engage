// Where the health check sits in a warm-up plan (reddit/profile-check.mjs,
// healthCheckIndex). The check leaves the profile for Home or a community, so
// it must come just before a step that starts somewhere fresh — never between
// arriving in a community and joining it (28 Dec 2026, J-7zCTIZ: r/slots).

import { test } from 'node:test';
import assert from 'node:assert/strict';

import { healthCheckIndex, FRESH_START_TYPES } from '../../apps/poster-agent/reddit/profile-check.mjs';

const plan = (...types) => types.map((type) => ({ type }));
const seq = (...xs) => { let i = 0; return () => xs[i++ % xs.length]; };

test('the J-7zCTIZ plan: never between r/slots and its join', () => {
  const p = plan('open_feed', 'scroll_feed', 'search_keyword', 'open_feed_post', 'read_post', 'skim_comments',
    'open_post_subreddit', 'scroll_feed', 'join_subreddit', 'scroll_feed', 'open_feed_post', 'read_post', 'skim_comments', 'skim_comments');
  for (const r of [0, 0.3, 0.6, 0.99]) {
    const at = healthCheckIndex(p, () => r);
    assert.ok(at === p.length || FRESH_START_TYPES.has(p[at].type), `index ${at} is before ${p[at]?.type}`);
    assert.equal(at, 2, 'before the search, on the home feed: the only fresh start'); // well before r/slots and its join
  }
});

test('prefers a fresh start in the middle of the session', () => {
  const p = plan('open_feed', 'scroll_feed', 'open_feed_post', 'read_post', 'open_subreddit', 'scroll_feed', 'search_keyword', 'scroll_feed', 'open_feed', 'scroll_feed');
  const seen = new Set([0, 0.5, 0.99].map((r) => healthCheckIndex(p, () => r)));
  for (const at of seen) assert.ok([4, 6, 8].includes(at), `index ${at}`);
});

test('no fresh start in the middle: the first one after it', () => {
  const p = plan('open_feed', 'scroll_feed', 'open_feed_post', 'read_post', 'skim_comments', 'upvote_post', 'scroll_feed', 'read_post', 'open_feed', 'scroll_feed');
  assert.equal(healthCheckIndex(p, seq(0.5)), 8);
});

test('no fresh start after the first step: the end of the plan', () => {
  const p = plan('open_feed', 'scroll_feed', 'open_feed_post', 'read_post');
  assert.equal(healthCheckIndex(p), 4);
});
