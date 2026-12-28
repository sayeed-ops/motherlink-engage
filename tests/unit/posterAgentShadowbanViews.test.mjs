// A shadowbanned account still has its brand comments' LAST view counts read:
// store.viewsDueDespiteShadowban (apps/poster-agent/agent-core.mjs) decides
// whether a check opens the profile when the hover shows the server error.
//
// What is policy here:
//   - no brand comment with a sheet row → never opened;
//   - not flagged yet → opened (this check may be the one that finds the ban);
//   - flagged → opened while a comment has no count read since the ban began;
//   - once per ban, even if the counts could not be read.

import { test } from 'node:test';
import assert from 'node:assert/strict';

import { createStore } from '../../apps/poster-agent/agent-core.mjs';

function storeWith(account, brand) {
  const snap = { exists: true, get: (k) => account[k] };
  const db = { collection: () => ({ doc: () => ({ get: async () => snap }) }) };
  const store = createStore({ db });
  store.brandCommentsFor = async () => brand;
  return store;
}
const BAN_AT = 1_000_000;
const banned = (extra = {}) => ({ health: { shadowban: { active: true, firstSeenAtMs: BAN_AT, ...extra } } });

test('no brand comment with a sheet row: the profile is not opened', async () => {
  assert.equal(await storeWith({}, []).viewsDueDespiteShadowban('a'), false);
  assert.equal(await storeWith({}, [{ sheetStatus: 'pending' }]).viewsDueDespiteShadowban('a'), false);
});

test('not flagged yet: opened, in case this check finds the ban', async () => {
  assert.equal(await storeWith({}, [{ sheetStatus: 'written', viewsAtMs: 5 }]).viewsDueDespiteShadowban('a'), true);
});

test('flagged: opened until every comment has a count from after the ban', async () => {
  assert.equal(await storeWith(banned(), [{ sheetStatus: 'written' }]).viewsDueDespiteShadowban('a'), true);
  assert.equal(await storeWith(banned(), [{ sheetStatus: 'written', viewsAtMs: BAN_AT - 1 }]).viewsDueDespiteShadowban('a'), true);
  assert.equal(await storeWith(banned(), [{ sheetStatus: 'written', viewsAtMs: BAN_AT + 1 }]).viewsDueDespiteShadowban('a'), false);
});

test('once per ban, even when the counts could not be read', async () => {
  const s = storeWith(banned({ viewsVisitAtMs: BAN_AT + 10 }), [{ sheetStatus: 'written' }]);
  assert.equal(await s.viewsDueDespiteShadowban('a'), false);
  // A new ban (cleared, then seen again later) gets its own visit.
  const s2 = storeWith(banned({ firstSeenAtMs: BAN_AT + 100, viewsVisitAtMs: BAN_AT + 10 }), [{ sheetStatus: 'written' }]);
  assert.equal(await s2.viewsDueDespiteShadowban('a'), true);
});
