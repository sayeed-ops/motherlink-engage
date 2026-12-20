// The bot self-check stores the site's verdict and only the flags that fired.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { summarizeBotResult } from '../../apps/poster-agent/botcheck.mjs';

test('a human verdict keeps every signal and names no flag', () => {
  const r = summarizeBotResult({ isBot: false, details: { isHeadlessChrome: false, hasCDPMouseLeak: false } });
  assert.equal(r.isBot, false);
  assert.deepEqual(r.flags, []);
  assert.deepEqual(r.details, { isHeadlessChrome: false, hasCDPMouseLeak: false });
});

test('a bot verdict lists the flags that were true, sorted', () => {
  const r = summarizeBotResult({ isBot: true, details: { suspiciousClientSideBehavior: true, hasInconsistentTimingResolution: true, isPlaywright: false } });
  assert.equal(r.isBot, true);
  assert.deepEqual(r.flags, ['hasInconsistentTimingResolution', 'suspiciousClientSideBehavior']);
});

test('junk from the page is dropped, not stored', () => {
  const r = summarizeBotResult({ isBot: 'yes', details: { a: true, b: 'x', c: { d: 1 } } });
  assert.equal(r.isBot, false);
  assert.deepEqual(r.details, { a: true });
  assert.deepEqual(summarizeBotResult(null), { isBot: false, flags: [], details: {} });
});

test('the bot lab result keeps its scores and which detectors ran', () => {
  const r = summarizeBotResult({
    isBot: false,
    details: { recaptchaLowScore_comment: false },
    scores: { recaptcha_comment: 0.9, local_moves: 120, junk: 'x' },
    detectors: { recaptcha: { comment: {} }, castle: 'not configured' },
  });
  assert.deepEqual(r.scores, { recaptcha_comment: 0.9, local_moves: 120 });
  assert.deepEqual(r.detectors, { recaptcha: 'ran', castle: 'not configured' });
});
