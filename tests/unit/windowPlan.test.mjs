// The agent's window size: always inside the profile's own screen, the same
// every time for one profile, and not the same for every profile.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { windowPlan } from '../../apps/poster-agent/tabs.mjs';

const AVAIL = { left: 0, top: 0, width: 1920, height: 1040 };

test('the window never leaves the profile screen', () => {
  for (let i = 0; i < 500; i += 1) {
    const p = windowPlan(`k1prof${i}`, AVAIL);
    assert.ok(p.left >= 0 && p.top >= 0, 'starts on screen');
    assert.ok(p.left + p.width <= AVAIL.width && p.top + p.height <= AVAIL.height, 'ends on screen');
    assert.ok(p.width >= AVAIL.width * 0.8 && p.height >= AVAIL.height * 0.85, 'not a small window');
  }
});

test('one profile always gets the same window; profiles differ', () => {
  assert.deepEqual(windowPlan('k1in9ngf', AVAIL), windowPlan('k1in9ngf', AVAIL));
  const sizes = new Set(Array.from({ length: 50 }, (_, i) => JSON.stringify(windowPlan(`p${i}`, AVAIL))));
  assert.ok(sizes.size > 10);
  const full = Array.from({ length: 1000 }, (_, i) => windowPlan(`q${i}`, AVAIL).full).filter(Boolean).length;
  assert.ok(full > 450 && full < 750, `about six in ten fill the screen (${full})`);
});
