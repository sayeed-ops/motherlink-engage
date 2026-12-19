// The agent's pointer travels to a target instead of jumping onto it.
// A bot test (deviceandbrowserinfo.com, 2026-12-19) flagged the old one-event
// jump as "suspicious client-side behaviour".
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mousePath } from '../../apps/poster-agent/reddit/helpers.mjs';

const seeded = (seed) => () => {
  seed = (seed * 16807) % 2147483647;
  return (seed - 1) / 2147483646;
};

test('a path ends exactly on the target', () => {
  for (let s = 1; s < 200; s++) {
    const p = mousePath({ x: 100, y: 700 }, { x: 640, y: 120 }, seeded(s));
    assert.deepEqual({ x: p.at(-1).x, y: p.at(-1).y }, { x: 640, y: 120 });
  }
});

test('a real move is many small steps spread over time, not one jump', () => {
  const p = mousePath({ x: 50, y: 50 }, { x: 900, y: 600 }, seeded(7));
  assert.ok(p.length >= 6, `only ${p.length} steps`);
  const total = p.reduce((t, q) => t + q.waitMs, 0);
  assert.ok(total >= 150 && total <= 1500, `took ${total} ms`);
  let prev = { x: 50, y: 50 };
  for (const q of p) {
    assert.ok(Math.hypot(q.x - prev.x, q.y - prev.y) < 400, 'no single step crosses most of the screen');
    prev = q;
  }
});

test('the path is not a straight line', () => {
  let curved = 0;
  for (let s = 1; s < 50; s++) {
    const p = mousePath({ x: 0, y: 0 }, { x: 800, y: 0 }, seeded(s));
    if (Math.max(...p.map((q) => Math.abs(q.y))) > 3) curved += 1;
  }
  assert.ok(curved > 40, `only ${curved}/49 paths bowed`);
});

test('a tiny move is a single step', () => {
  assert.equal(mousePath({ x: 10, y: 10 }, { x: 11, y: 10 }).length, 1);
});

import { needsShift } from '../../apps/poster-agent/reddit/helpers.mjs';

test('Shift is held for capitals and shifted symbols only', () => {
  for (const ch of 'AZ@!?:"(') assert.equal(needsShift(ch), true, ch);
  for (const ch of 'az09.,;\'-/ ') assert.equal(needsShift(ch), false, JSON.stringify(ch));
  assert.equal(needsShift('é'), false);
});
