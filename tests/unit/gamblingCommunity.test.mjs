import { test } from 'node:test';
import assert from 'node:assert/strict';
import { isGamblingCommunity } from '../../apps/web/src/modules/reddit/gamblingCommunity.ts';

test('gambling communities are recognised by name; others are not', () => {
  for (const n of ['slots', 'onlinegambling', 'sportsbook', 'soccerbetting', 'sportsgambling', 'r/poker', 'bet', 'stake', 'casino'])
    assert.equal(isGamblingCommunity(n), true, n);
  for (const n of ['gunnersatgames', 'football', 'chelsea', 'mistakes', 'betterment', 'alphabet', 'pokemon', 'diy', ''])
    assert.equal(isGamblingCommunity(n), false, n);
});
