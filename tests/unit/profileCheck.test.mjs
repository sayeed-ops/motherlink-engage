// The account health check's pure half (apps/poster-agent/reddit/profile-check.mjs)
// and the per-account mouse "hand" (reddit/helpers.mjs). The page-driving half is
// checked live; what is here is everything a wrong number would come from.
import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import {
  parseCount,
  parseViews,
  parseKarmaSplit,
  ageToCreatedMs,
  parseProfileHeader,
  classifyBanner,
  commentIdOf,
  pastViewsWindow,
  visitOrder,
} from '../../apps/poster-agent/reddit/profile-check.mjs';
import { aimPoint, handFor, seededRandom } from '../../apps/poster-agent/reddit/helpers.mjs';
import { VIEW_COLS, VIEW_HEADERS, SHEET_COLUMNS } from '../../apps/poster-agent/sheets.mjs';

const NOW = Date.UTC(2026, 11, 25);
const DAY = 86_400_000;

test('counts and views read the way Reddit writes them', () => {
  assert.equal(parseCount('614'), 614);
  assert.equal(parseCount('2,481'), 2481);
  assert.equal(parseCount('1.2k'), 1200);
  assert.equal(parseCount(''), null);
  assert.equal(parseViews('41 views'), 41);
  assert.equal(parseViews('1 view'), 1);
  assert.equal(parseViews('1.5k views'), 1500);
  assert.equal(parseViews('Reply'), null);
});

test('the karma tooltip splits post from comment karma', () => {
  assert.deepEqual(parseKarmaSplit('595 post karma, 19 comment karma'), { postKarma: 595, commentKarma: 19 });
  assert.deepEqual(parseKarmaSplit(''), { postKarma: null, commentKarma: null });
});

test('Reddit Age becomes an approximate creation time', () => {
  assert.equal(ageToCreatedMs('5m', NOW), NOW - 150 * DAY);
  assert.equal(ageToCreatedMs('1y', NOW), NOW - 365 * DAY);
  assert.equal(ageToCreatedMs('nonsense', NOW), 0);
});

const RAW = {
  me: 'Sample-User42',
  owner: 'Sample-User42',
  karmaText: '614',
  tip: '595 post karma, 19 comment karma',
  sideText: '614 Karma 33 Contributions 5m Reddit Age 9 Active in 0 Gold earned',
};

test('the profile header is read only off the signed-in account’s own profile', () => {
  const s = parseProfileHeader(RAW, NOW, 'sample-user42');
  assert.equal(s.totalKarma, 614);
  assert.equal(s.postKarma, 595);
  assert.equal(s.commentKarma, 19);
  assert.equal(s.contributions, 33);
  assert.equal(s.redditAge, '5m');
  assert.equal(s.activeIn, 9);
  assert.equal(parseProfileHeader({ ...RAW, owner: 'Someone-Else' }, NOW), null);
  assert.equal(parseProfileHeader(RAW, NOW, 'Different-Name'), null);
  assert.equal(parseProfileHeader({ ...RAW, karmaText: '' }, NOW), null);
});

test('ban banners are told apart; anything else is not a banner', () => {
  const b = classifyBanner('This account has been permanently banned. Check your inbox for a message with more information.');
  assert.equal(b.kind, 'banned');
  assert.equal(b.permanent, true);
  assert.equal(classifyBanner('Your account has been suspended').kind, 'suspended');
  assert.equal(classifyBanner('We had a server error...'), null);
  assert.equal(classifyBanner(''), null);
});

test('comment ids come out of every permalink shape', () => {
  assert.equal(commentIdOf('/r/x/comments/abc12/comment/def34/?context=3'), 'def34');
  assert.equal(commentIdOf('https://www.reddit.com/r/x/comments/abc12/some_title/def34/'), 'def34');
  assert.equal(commentIdOf('t1_DEF34'), 'def34');
  assert.equal(commentIdOf('https://www.reddit.com/r/x/comments/abc12/some_title/'), '');
});

test('the Overview stops at two months back', () => {
  assert.equal(pastViewsWindow(NOW - 59 * DAY, NOW), false);
  assert.equal(pastViewsWindow(NOW - 61 * DAY, NOW), true);
  assert.equal(pastViewsWindow(0, NOW), false);
});

test('the profile visit order varies but always does each thing', () => {
  const seen = new Set();
  for (let i = 0; i < 40; i++) {
    const o = visitOrder(seededRandom(`s${i}`));
    for (const a of ['karma', 'read', 'rest', 'back']) assert.ok(o.includes(a));
    seen.add(o.join(','));
  }
  assert.ok(seen.size > 5, 'order should not repeat');
});

test('each account has its own hand, the same one every time', () => {
  assert.deepEqual(handFor('acct-a'), handFor('acct-a'));
  assert.notDeepEqual(handFor('acct-a'), handFor('acct-b'));
  const h = handFor('acct-a');
  assert.ok(h.speed >= 0.78 && h.speed <= 1.3);
  assert.ok(h.aimSpread >= 0.14 && h.aimSpread <= 0.3);
});

test('small targets are hit near the middle, never on the edge', () => {
  const r = { x: 100, y: 50, w: 40, h: 40 };
  const rnd = seededRandom('aim');
  for (let i = 0; i < 500; i++) {
    const p = aimPoint(r, 0.3, rnd);
    assert.ok(p.x >= 100 + 40 * 0.12 && p.x <= 100 + 40 * 0.88);
    assert.ok(p.y >= 50 + 40 * 0.15 && p.y <= 50 + 40 * 0.85);
  }
});

test('views go after the posting columns, never into them', () => {
  assert.equal(VIEW_COLS[0], String.fromCharCode(65 + SHEET_COLUMNS.length));
  assert.deepEqual(VIEW_HEADERS, ['Views', 'Views updated']);
});
