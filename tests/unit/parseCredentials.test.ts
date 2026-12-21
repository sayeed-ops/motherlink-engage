// The notes/comment → credentials parser. All logins here are invented.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseCredentials, parsedFields } from '../../apps/web/src/modules/accounts/parseCredentials.ts';

test('reads a fully labelled block', () => {
  const v = parseCredentials(
    [
      'Gmail: sample.user@gmail.com',
      'Gmail pass: hunter2-xy',
      'Reddit pass: rddt-9900',
      'Recovery email: backup.me@proton.me',
      '2FA: app on phone, codes 11112222 33334444',
    ].join('\n'),
  );
  assert.equal(v.email, 'sample.user@gmail.com');
  assert.equal(v.emailPassword, 'hunter2-xy');
  assert.equal(v.redditPassword, 'rddt-9900');
  assert.equal(v.recoveryEmail, 'backup.me@proton.me');
  assert.match(v.twoFactor ?? '', /codes 11112222/);
  assert.deepEqual(parsedFields(v), ['email', 'emailPassword', 'redditPassword', 'recoveryEmail', 'twoFactor']);
});

test('accepts =, - and tab separators', () => {
  const v = parseCredentials('Email = who@gmail.com\nReddit Password - rp12\nGoogle pwd\twho-pass');
  assert.equal(v.email, 'who@gmail.com');
  assert.equal(v.redditPassword, 'rp12');
  assert.equal(v.emailPassword, 'who-pass');
});

test('a service-less password only lands once the Gmail address is known', () => {
  const after = parseCredentials('Gmail: a@gmail.com\nPassword: pw-known');
  assert.equal(after.emailPassword, 'pw-known');
  const before = parseCredentials('Password: pw-floating\nReddit: someuser');
  assert.equal(before.emailPassword, undefined, 'no email yet → not placed');
});

test('a bare reddit username line is ignored (username is not a secret)', () => {
  const v = parseCredentials('Reddit: Relative-Buddy4884');
  assert.equal(v.redditPassword, undefined);
  assert.equal(parsedFields(v).length, 0);
});

test('a lone email line with no label becomes the email', () => {
  const v = parseCredentials('lonely@gmail.com');
  assert.equal(v.email, 'lonely@gmail.com');
});

test('multiple 2FA lines are joined, other fields are not overwritten', () => {
  const v = parseCredentials('2FA: primary note\nBackup codes: 55556666\nAuthenticator: Google Authenticator');
  assert.match(v.twoFactor ?? '', /primary note/);
  assert.match(v.twoFactor ?? '', /55556666/);
  assert.match(v.twoFactor ?? '', /Google Authenticator/);
});

test('an earlier block wins over a later one', () => {
  const v = parseCredentials('Gmail: first@gmail.com', 'Gmail: second@gmail.com');
  assert.equal(v.email, 'first@gmail.com');
});

test('recovery is distinguished from the primary email', () => {
  const v = parseCredentials('Email: main@gmail.com\nRecovery: fallback@gmail.com');
  assert.equal(v.email, 'main@gmail.com');
  assert.equal(v.recoveryEmail, 'fallback@gmail.com');
});

test('empty and junk input yields nothing', () => {
  assert.deepEqual(parseCredentials('', null, undefined, 'just some prose with no colon'), {});
});
