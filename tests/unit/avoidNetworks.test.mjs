// New profiles avoid some exit networks (RCN since 2026-12-20).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { avoidedNetwork } from '../../apps/web/src/modules/accounts/proxyPool.ts';

test('RCN is avoided, by ASN or by name', () => {
  assert.equal(avoidedNetwork('AS6079 RCN')?.name, 'RCN');
  assert.equal(avoidedNetwork('as6079 Something Else')?.name, 'RCN');
  assert.equal(avoidedNetwork('RCN Telecom Services')?.name, 'RCN');
});

test('other networks and empty values pass', () => {
  assert.equal(avoidedNetwork('AS7922 Comcast Cable Communications, LLC'), null);
  assert.equal(avoidedNetwork('AS5089 Virgin Media Limited'), null);
  assert.equal(avoidedNetwork('AS60790 Not RCN-ish'.replace('RCN-ish', 'Other')), null);
  assert.equal(avoidedNetwork('Circnet'), null);
  assert.equal(avoidedNetwork(''), null);
  assert.equal(avoidedNetwork(undefined), null);
});
