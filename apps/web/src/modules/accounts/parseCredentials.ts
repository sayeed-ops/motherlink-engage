import { CRED_FIELDS, type CredentialValues } from '@/modules/accounts/credentials';

// Best-effort reader for the free text where logins live today (an account's
// `notes`, and the `comment` that becomes the AdsPower remark). It turns
// labelled lines into the vault's fields. Conservative: a value it is not
// reasonably sure about is left out rather than guessed into the wrong slot —
// the import never overwrites a filled field, so a miss is a one-line manual
// fix while a wrong guess is a silent login failure.
//
// Pure and side-effect free, so it can be unit-tested against sample formats.

const EMAIL_RE = /[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,}/i;

function splitLabelled(line: string): { label: string; value: string } | null {
  const m = line.match(/^\s*([^:=\t]{1,40}?)\s*[:=\t]\s*(.+?)\s*$/);
  if (m) return { label: m[1].toLowerCase(), value: m[2].trim() };
  const d = line.match(/^\s*(.{1,40}?)\s+-\s+(.+?)\s*$/);
  if (d) return { label: d[1].toLowerCase(), value: d[2].trim() };
  return null;
}

const has = (s: string, ...n: string[]) => n.some((x) => s.includes(x));

export function parseCredentials(...blocks: (string | null | undefined)[]): CredentialValues {
  const out: CredentialValues = {};
  const set = (k: string, v: string) => {
    if (v && !out[k]) out[k] = v;
  };
  for (const block of blocks) {
    for (const rawLine of String(block ?? '').split(/\r?\n/)) {
      const line = rawLine.trim();
      if (!line) continue;
      const kv = splitLabelled(line);
      if (!kv) {
        // A bare line that is just an email becomes the Gmail address.
        if (EMAIL_RE.test(line) && line.replace(EMAIL_RE, '').trim().length <= 2) set('gmailEmail', (line.match(EMAIL_RE) as RegExpMatchArray)[0]);
        continue;
      }
      const { label, value } = kv;
      if (!value) continue;
      const side: 'reddit' | 'gmail' = has(label, 'reddit') ? 'reddit' : 'gmail';
      if (has(label, 'provider', 'source', 'vendor')) {
        set(side === 'reddit' ? 'redditProvider' : 'gmailProvider', value);
      } else if (has(label, '2fa', '2-fa', 'two factor', 'two-factor', 'authenticator', 'totp', 'mfa', 'otp')) {
        // "email" by word boundary, so the "mail" inside "gmail" never counts.
        const wantsEmail = /\be-?mail\b|recovery|under|stored/.test(label);
        if (wantsEmail) set(side === 'reddit' ? 'reddit2faEmail' : 'gmail2faEmail', value);
        else set(side === 'reddit' ? 'reddit2faKey' : 'gmail2faKey', value);
      } else if (has(label, 'user')) {
        set('redditUsername', value);
      } else if (has(label, 'pass', 'pwd', 'pw')) {
        set(side === 'reddit' ? 'redditPassword' : 'gmailPassword', value);
      } else if (EMAIL_RE.test(value) && side === 'gmail') {
        set('gmailEmail', value);
      }
    }
  }
  return out;
}

/** Which fields a parse produced, in vault order — for a preview that names
 *  what would be filled without exposing any value. */
export function parsedFields(values: CredentialValues): string[] {
  return CRED_FIELDS.filter((f) => !!String(values[f] ?? '').trim());
}
