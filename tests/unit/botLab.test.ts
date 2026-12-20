// The bot lab's verdict: a low reCAPTCHA score, a Castle deny or the page's own
// signs of automation each make it a bot; nothing configured is not a bot.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { labVerdict } from '../../apps/web/src/server/botLab.ts';

const human = { moves: 200, clicks: 3, centreClicks: 0, clicksWithoutMove: 0, untrusted: 0, shiftedChars: 2, shiftedWithoutShift: 0, scrollPx: 2000, wheel: 40 };

test('a human-looking visit with good scores passes', () => {
  const v = labVerdict({ recaptcha: { join: { ok: true, score: 0.9 }, comment: { ok: true, score: 0.7 } }, castle: { ok: true, action: 'allow', botScore: 0.1 }, local: human });
  assert.equal(v.isBot, false);
  assert.equal(v.scores.recaptcha_comment, 0.7);
});

test('a reCAPTCHA score under 0.5 is a bot', () => {
  const v = labVerdict({ recaptcha: { comment: { ok: true, score: 0.3 } }, castle: null, local: human });
  assert.equal(v.isBot, true);
  assert.equal(v.details.recaptchaLowScore_comment, true);
});

test('Castle deny or a high bot score is a bot', () => {
  assert.equal(labVerdict({ recaptcha: null, castle: { ok: true, action: 'deny' }, local: human }).details.castleDenied, true);
  assert.equal(labVerdict({ recaptcha: null, castle: { ok: true, action: 'allow', botScore: 0.8 }, local: human }).isBot, true);
});

test('the page’s own signs: untrusted events, centre clicks, missing Shift, jump scrolls', () => {
  const v = labVerdict({ recaptcha: null, castle: null, local: { ...human, untrusted: 1, centreClicks: 3, shiftedWithoutShift: 1, wheel: 0 } });
  assert.deepEqual(
    ['untrustedEvents', 'exactCentreClicks', 'shiftMissing', 'noScrollWheel'].map((k) => v.details[k]),
    [true, true, true, true],
  );
});

test('no detectors configured and a clean page is not a bot', () => {
  assert.equal(labVerdict({ recaptcha: null, castle: null, local: human }).isBot, false);
});
