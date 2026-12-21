// The notes/comment → credentials parser. All logins here are invented.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseCredentials, parsedFields } from '../../apps/web/src/modules/accounts/parseCredentials.ts';

test('reads a fully labelled Gmail + Reddit block', () => {
  const v = parseCredentials(
    [
      'Gmail provider: Gmailnator',
      'Gmail: sample.user@gmail.com',
      'Gmail pass: hunter2-xy',
      'Gmail 2FA email: vault1@proton.me',
      'Gmail 2FA key: ABCD2233',
      'Reddit provider: RedditMail',
      'Reddit user: Relative-Buddy4884',
      'Reddit pass: rddt-9900',
    ].join('\n'),
  );
  assert.equal(v.gmailProvider, 'Gmailnator');
  assert.equal(v.gmailEmail, 'sample.user@gmail.com');
  assert.equal(v.gmailPassword, 'hunter2-xy');
  assert.equal(v.gmail2faEmail, 'vault1@proton.me');
  assert.equal(v.gmail2faKey, 'ABCD2233');
  assert.equal(v.redditProvider, 'RedditMail');
  assert.equal(v.redditUsername, 'Relative-Buddy4884');
  assert.equal(v.redditPassword, 'rddt-9900');
  assert.deepEqual(parsedFields(v), [
    'gmailProvider',
    'gmailEmail',
    'gmailPassword',
    'gmail2faEmail',
    'gmail2faKey',
    'redditProvider',
    'redditUsername',
    'redditPassword',
  ]);
});

test('accepts =, - and tab separators', () => {
  const v = parseCredentials('Email = who@gmail.com\nReddit Password - rp12\nGmail pwd\twho-pass');
  assert.equal(v.gmailEmail, 'who@gmail.com');
  assert.equal(v.redditPassword, 'rp12');
  assert.equal(v.gmailPassword, 'who-pass');
});

test('"2FA key" is not mistaken for a 2FA email despite the "mail" inside "gmail"', () => {
  const v = parseCredentials('Gmail 2FA key: KEY-7788\nGmail 2FA email: box@proton.me');
  assert.equal(v.gmail2faKey, 'KEY-7788');
  assert.equal(v.gmail2faEmail, 'box@proton.me');
});

test('reddit 2FA email and key land in their own slots', () => {
  const v = parseCredentials('Reddit 2FA email: redditvault@proton.me\nReddit 2FA: ZZ99-KEY');
  assert.equal(v.reddit2faEmail, 'redditvault@proton.me');
  assert.equal(v.reddit2faKey, 'ZZ99-KEY');
});

test('the reddit username needs an explicit "user" label; a bare "Reddit:" line is left alone', () => {
  assert.equal(parseCredentials('Reddit username: No-Marzipan6899').redditUsername, 'No-Marzipan6899');
  assert.equal(parseCredentials('Reddit: No-Marzipan6899').redditUsername, undefined);
});

test('a lone email line with no label becomes the Gmail address', () => {
  const v = parseCredentials('lonely@gmail.com');
  assert.equal(v.gmailEmail, 'lonely@gmail.com');
});

test('an earlier block wins over a later one', () => {
  const v = parseCredentials('Gmail: first@gmail.com', 'Gmail: second@gmail.com');
  assert.equal(v.gmailEmail, 'first@gmail.com');
});

test('empty and junk input yields nothing', () => {
  assert.deepEqual(parseCredentials('', null, undefined, 'just some prose with no colon'), {});
});
