// The account credentials vault — field definitions, shared by the client form,
// the pure notes parser, and the server store. PURE: no 'server-only', no node
// crypto, so a client component may import it. The sealing/opening lives in
// server/accountCredentials.ts.

export const CRED_FIELDS = ['email', 'emailPassword', 'redditPassword', 'recoveryEmail', 'twoFactor'] as const;
export type CredentialField = (typeof CRED_FIELDS)[number];

/** Human labels for the form; defined once so UI and audit agree. */
export const CRED_LABELS: Record<CredentialField, string> = {
  email: 'Gmail address',
  emailPassword: 'Gmail password',
  redditPassword: 'Reddit password',
  recoveryEmail: 'Recovery email',
  twoFactor: '2FA details (backup codes, notes)',
};

/** A multi-line field is shown as a textarea; the rest as single inputs. */
export const CRED_MULTILINE: Record<CredentialField, boolean> = {
  email: false,
  emailPassword: false,
  redditPassword: false,
  recoveryEmail: false,
  twoFactor: true,
};

export type CredentialValues = Partial<Record<CredentialField, string>>;

export interface CredentialReveal {
  fields: CredentialValues;
  /** The managed account whose Gmail holds this account's 2FA authenticator. */
  authenticatorAccountId: string;
}

/** One account's revealed credentials for the central vault page. */
export interface CredentialRow {
  accountId: string;
  label: string;
  username: string;
  platform: string;
  authenticatorAccountId: string;
  fields: CredentialValues;
}

export const isCredentialField = (k: string): k is CredentialField =>
  (CRED_FIELDS as readonly string[]).includes(k);

/** The non-secret summary a card reads straight off the account doc. */
export function credentialSummary(account: Record<string, unknown> | null | undefined): {
  filled: CredentialField[];
  authenticatorAccountId: string;
} {
  const raw = Array.isArray(account?.credentialFields) ? (account!.credentialFields as unknown[]) : [];
  return {
    filled: raw.map(String).filter(isCredentialField),
    authenticatorAccountId: String(account?.authenticatorAccountId ?? ''),
  };
}
