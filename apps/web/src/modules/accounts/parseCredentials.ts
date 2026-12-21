import { CRED_FIELDS, type CredentialField, type CredentialValues } from '@/modules/accounts/credentials';

// Best-effort reader for the free text where logins live today (an account's
// `notes`, and the `comment` that becomes the AdsPower remark). It turns labelled
// lines into the vault's fields. It is deliberately conservative: a value it is
// not reasonably sure about is left out rather than guessed into the wrong slot,
// because the import never overwrites a field that is already filled, and a
// missed field is a one-line manual fix while a wrong one is a silent login
// failure later.
//
// Pure and side-effect free so it can be unit-tested against sample formats
// without touching Firestore or any real credential.

const EMAIL_RE = /[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,}/i;

/** Split a line into a lower-cased label and its value, for `label: value`,
 *  `label - value`, `label = value` or a tab. Returns null when there is no
 *  separator (a bare line). */
function splitLabelled(line: string): { label: string; value: string } | null {
  const m = line.match(/^\s*([^:=\t]{1,40}?)\s*[:=\t]\s*(.+?)\s*$/);
  if (m) return { label: m[1].toLowerCase(), value: m[2].trim() };
  // A spaced hyphen ("Reddit pass - rp12") also separates, but only with spaces
  // on both sides, so a hyphen inside an address or password is never a split.
  const d = line.match(/^\s*(.{1,40}?)\s+-\s+(.+?)\s*$/);
  if (d) return { label: d[1].toLowerCase(), value: d[2].trim() };
  return null;
}

const has = (s: string, ...needles: string[]) => needles.some((n) => s.includes(n));
const isPasswordLabel = (s: string) => has(s, 'pass', 'pwd', 'pw');
const isTwoFactorLabel = (s: string) => has(s, '2fa', '2-fa', 'two factor', 'two-factor', 'authenticator', 'totp', 'backup', 'otp', 'mfa');
const isRecoveryLabel = (s: string) => has(s, 'recovery', 'backup email', 'alt email', 'secondary email');

/**
 * Parse one or more blocks of free text into vault fields. Later blocks do not
 * overwrite a field an earlier block already set, so pass the most trustworthy
 * source first. Values are returned verbatim (trimmed); the caller seals them.
 */
export function parseCredentials(...blocks: (string | null | undefined)[]): CredentialValues {
  const out: CredentialValues = {};
  const twoFactorParts: string[] = [];
  const set = (field: CredentialField, value: string) => {
    if (field === 'twoFactor') {
      if (value) twoFactorParts.push(value);
      return;
    }
    if (!out[field] && value) out[field] = value;
  };

  for (const block of blocks) {
    for (const rawLine of String(block ?? '').split(/\r?\n/)) {
      const line = rawLine.trim();
      if (!line) continue;
      const kv = splitLabelled(line);

      if (kv) {
        const { label, value } = kv;
        if (!value) continue;
        if (isRecoveryLabel(label)) {
          set('recoveryEmail', value);
          continue;
        }
        if (isTwoFactorLabel(label)) {
          set('twoFactor', value);
          continue;
        }
        if (has(label, 'reddit')) {
          if (isPasswordLabel(label)) set('redditPassword', value);
          // a bare "reddit: <user>" is the known username — skip it.
          continue;
        }
        if (has(label, 'gmail', 'email', 'mail', 'google')) {
          if (isPasswordLabel(label)) set('emailPassword', value);
          else if (EMAIL_RE.test(value)) set('email', value);
          continue;
        }
        if (isPasswordLabel(label)) {
          // A service-less password: only safe to place once we already know the
          // Gmail address (so this is likely its password) and Gmail has none.
          if (out.email && !out.emailPassword) set('emailPassword', value);
          continue;
        }
        // An unlabelled-looking value that is itself an email.
        if (EMAIL_RE.test(value) && !out.email) set('email', value);
        continue;
      }

      // A bare line with no separator: only a lone email address is unambiguous.
      if (EMAIL_RE.test(line) && line.replace(EMAIL_RE, '').trim().length <= 2 && !out.email) {
        set('email', (line.match(EMAIL_RE) as RegExpMatchArray)[0]);
      }
    }
  }

  if (twoFactorParts.length) out.twoFactor = twoFactorParts.join('\n');
  return out;
}

/** Which fields a parse produced, in vault order — for a preview that names
 *  what would be filled without exposing any value. */
export function parsedFields(values: CredentialValues): CredentialField[] {
  return CRED_FIELDS.filter((f) => !!String(values[f] ?? '').trim());
}
