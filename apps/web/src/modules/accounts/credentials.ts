// The account credentials vault — field definitions, shared by the client form,
// the pure notes parser, and the server store. PURE: no 'server-only', no node
// crypto, so a client component may import it. The sealing/opening lives in
// server/accountCredentials.ts.
//
// The vault is symmetric: a Gmail side and a Reddit side, each with a provider,
// an identity (Gmail = email address, Reddit = username), a password, the email
// the 2FA authenticator key is stored under, and the 2FA key itself.
//
// Everything is encrypted EXCEPT the Reddit username: it lives in plaintext on
// the account (`account.username`) because the posting agent reads it as the
// wrong-account safeguard before every comment. The vault form edits it there.
//
// Below the two sides sits a free-text comment (side 'general'), sealed like the
// rest. It is the vault's own note and is NOT the account comment that is copied
// into the AdsPower remark (server/profileTasks.ts).

export type CredSide = 'gmail' | 'reddit' | 'general';
export type CredRole = 'provider' | 'identity' | 'password' | 'twofaEmail' | 'twofaKey' | 'comment';

export interface CredFieldDef {
  key: string;
  side: CredSide;
  role: CredRole;
  label: string;
  /** Sealed in accountSecrets; false means it lives plaintext on the account. */
  secret: boolean;
  /** A pick-or-type field whose past values are offered as suggestions. */
  combobox: boolean;
  /** The matching field on the other side, for the "same as" copy helper. */
  parallel?: string;
  /** Edited in a multi-line box. */
  multiline?: boolean;
}

/** Longest value any vault field accepts. */
export const CRED_VALUE_MAX = 4000;

export const CRED_FIELD_DEFS: CredFieldDef[] = [
  { key: 'gmailProvider', side: 'gmail', role: 'provider', label: 'Provider', secret: true, combobox: true, parallel: 'redditProvider' },
  { key: 'gmailEmail', side: 'gmail', role: 'identity', label: 'Email address', secret: true, combobox: false },
  { key: 'gmailPassword', side: 'gmail', role: 'password', label: 'Password', secret: true, combobox: false, parallel: 'redditPassword' },
  { key: 'gmail2faEmail', side: 'gmail', role: 'twofaEmail', label: '2FA email (authenticator key stored under)', secret: true, combobox: true, parallel: 'reddit2faEmail' },
  { key: 'gmail2faKey', side: 'gmail', role: 'twofaKey', label: '2FA key', secret: true, combobox: false, parallel: 'reddit2faKey' },
  { key: 'redditProvider', side: 'reddit', role: 'provider', label: 'Provider', secret: true, combobox: true, parallel: 'gmailProvider' },
  { key: 'redditUsername', side: 'reddit', role: 'identity', label: 'Username', secret: false, combobox: false },
  { key: 'redditPassword', side: 'reddit', role: 'password', label: 'Password', secret: true, combobox: false, parallel: 'gmailPassword' },
  { key: 'reddit2faEmail', side: 'reddit', role: 'twofaEmail', label: '2FA email (authenticator key stored under)', secret: true, combobox: true, parallel: 'gmail2faEmail' },
  { key: 'reddit2faKey', side: 'reddit', role: 'twofaKey', label: '2FA key', secret: true, combobox: false, parallel: 'gmail2faKey' },
  { key: 'vaultComment', side: 'general', role: 'comment', label: 'Comment', secret: true, combobox: false, multiline: true },
];

export const CRED_FIELDS = CRED_FIELD_DEFS.map((f) => f.key);
export type CredentialField = string;

/** The sealed fields (everything but the Reddit username). */
export const CRED_SECRET_FIELDS = CRED_FIELD_DEFS.filter((f) => f.secret).map((f) => f.key);
/** The fields whose values seed the pick-list suggestions. */
export const CRED_COMBOBOX_FIELDS = CRED_FIELD_DEFS.filter((f) => f.combobox).map((f) => f.key);

export const defOf = (key: string): CredFieldDef | undefined => CRED_FIELD_DEFS.find((f) => f.key === key);
export const fieldsOfSide = (side: CredSide): CredFieldDef[] => CRED_FIELD_DEFS.filter((f) => f.side === side);
export const isCredentialField = (k: string): boolean => CRED_FIELDS.includes(k);

export type CredentialValues = Record<string, string>;

export interface CredentialReveal {
  fields: CredentialValues;
}

/** One account's revealed credentials for the central vault page. */
export interface CredentialRow {
  accountId: string;
  label: string;
  platform: string;
  fields: CredentialValues;
}

/** Which fields hold a value, from the account doc's non-secret summary (the
 *  filled secret keys) plus the plaintext username — no decryption needed. */
export function credentialFilled(account: Record<string, unknown> | null | undefined): Set<string> {
  const raw = Array.isArray(account?.credentialFields) ? (account!.credentialFields as unknown[]) : [];
  const set = new Set(raw.map(String).filter(isCredentialField));
  if (String(account?.username ?? '').trim()) set.add('redditUsername');
  return set;
}
