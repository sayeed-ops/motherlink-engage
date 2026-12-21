import 'server-only';

import { FieldValue } from 'firebase-admin/firestore';
import { adminDb } from './admin';
import { encryptionConfigured, openSecret, sealSecret, type SecretEnvelope } from './crypto';
import {
  CRED_FIELDS,
  type CredentialField,
  type CredentialReveal,
  type CredentialRow,
  type CredentialValues,
} from '@/modules/accounts/credentials';

// The account credentials vault — the account's own logins, kept encrypted.
//
// Where the comment (server/profileTasks.ts) is one free-text blob copied into
// AdsPower's remark, this is the structured set an operator actually needs to
// sign in by hand or hand to the agent: the Gmail address and password, the
// Reddit password, a recovery email, and whatever 2FA notes (backup codes,
// which app) the account uses. Each field is sealed on its own with the same
// envelope scheme as a provider key (server/crypto.ts), so a Firestore backup
// or console view shows ciphertext, and a value cannot be shuffled from one
// slot to another (the slot name is in the envelope's AAD).
//
// THE INVARIANT from crypto.ts still holds with ONE deliberate exception: unlike
// a shared LLM key (billed to someone else), these are the operator's OWN
// credentials, so revealCredentials() may return plaintext to the owner — and
// ONLY to the owner, through a route that calls requireOwner and audits every
// reveal. It still never goes to a log, an error, or a non-owner response.
//
// The Reddit username is NOT here: it lives in plaintext on the account
// (`account.username`) because it is an identifier, not a secret.
//
// Stored at `accountSecrets/{accountId}` beside `comment`, under `credentials`:
//   credentials: { email: <envelope>, emailPassword: <envelope>, … }
// Two non-secret facts live on the account doc so a card can show status without
// decrypting anything: `credentialFields` (which slots are filled) and
// `authenticatorAccountId` (which managed account's Gmail holds this account's
// 2FA authenticator app, or '' for none/external).

/** Binds each sealed value to its account AND its slot: moving the Reddit
 *  password envelope into the Gmail-password slot breaks authentication. */
const ctxFor = (accountId: string, field: CredentialField) => ({
  credentialId: accountId,
  provider: 'account-credentials',
  scope: `cred:${field}`,
});

export function canStoreCredentials(): boolean {
  return encryptionConfigured();
}

/**
 * Replace the whole vault for one account (the form sends every field): a
 * non-empty value is sealed, an empty or missing one is cleared. Mirrors the
 * comment PUT, which also replaces rather than patches.
 */
export async function saveCredentials(
  accountId: string,
  values: CredentialValues,
  authenticatorAccountId: string,
): Promise<void> {
  const secretsRef = adminDb().collection('accountSecrets').doc(accountId);
  const credentials: Record<string, SecretEnvelope> = {};
  const filled: CredentialField[] = [];
  for (const field of CRED_FIELDS) {
    const text = String(values[field] ?? '').trim();
    if (!text) continue;
    credentials[field] = sealSecret(text, ctxFor(accountId, field));
    filled.push(field);
  }
  // Overwrite the credentials map wholesale so a cleared field disappears from
  // storage, not just from the summary. `comment`, if present, is untouched.
  await secretsRef.set({ credentials, credentialsUpdatedAt: FieldValue.serverTimestamp() }, { merge: true });
  await adminDb()
    .collection('accounts')
    .doc(accountId)
    .set(
      {
        credentialFields: filled,
        hasCredentials: filled.length > 0,
        authenticatorAccountId: authenticatorAccountId.trim(),
        updatedAt: FieldValue.serverTimestamp(),
      },
      { merge: true },
    );
}

/**
 * Fill only the fields that are empty today, from a parse of existing free text;
 * never touches a field already stored. Returns the field names it added (for a
 * summary that names nothing secret). Used by the one-time notes import.
 */
export async function fillMissingCredentials(accountId: string, parsed: CredentialValues): Promise<CredentialField[]> {
  const secretsRef = adminDb().collection('accountSecrets').doc(accountId);
  const snap = await secretsRef.get();
  const existing = (snap.exists ? snap.get('credentials') : null) as Record<string, SecretEnvelope> | null | undefined;
  const added: CredentialField[] = [];
  const patch: Record<string, SecretEnvelope> = {};
  for (const field of CRED_FIELDS) {
    if (existing?.[field]) continue;
    const text = String(parsed[field] ?? '').trim();
    if (!text) continue;
    patch[`credentials.${field}`] = sealSecret(text, ctxFor(accountId, field));
    added.push(field);
  }
  if (!added.length) return [];
  await secretsRef.set({ ...patch, credentialsUpdatedAt: FieldValue.serverTimestamp() }, { merge: true });
  const filled = [...new Set([...Object.keys(existing ?? {}).filter((k) => (CRED_FIELDS as readonly string[]).includes(k)), ...added])];
  await adminDb()
    .collection('accounts')
    .doc(accountId)
    .set({ credentialFields: filled, hasCredentials: filled.length > 0, updatedAt: FieldValue.serverTimestamp() }, { merge: true });
  return added;
}

/** Decrypt an account's stored fields. A field that cannot be decrypted (key
 *  rotated out, edited doc) is reported as '' rather than failing the reveal. */
async function openStoredFields(accountId: string): Promise<CredentialValues> {
  const snap = await adminDb().collection('accountSecrets').doc(accountId).get();
  const stored = (snap.exists ? snap.get('credentials') : null) as Record<string, SecretEnvelope> | null | undefined;
  const fields: CredentialValues = {};
  if (stored) {
    for (const field of CRED_FIELDS) {
      const env = stored[field];
      if (!env) continue;
      try {
        fields[field] = openSecret(env, ctxFor(accountId, field));
      } catch {
        fields[field] = '';
      }
    }
  }
  return fields;
}

/** Owner only — the route enforces it and audits the reveal. Returns '' for any
 *  field that is not stored. */
export async function revealCredentials(accountId: string): Promise<CredentialReveal> {
  const fields = await openStoredFields(accountId);
  const acc = await adminDb().collection('accounts').doc(accountId).get();
  return { fields, authenticatorAccountId: String(acc.exists ? acc.get('authenticatorAccountId') ?? '' : '') };
}

/**
 * Every account's credentials in one shot, for the central vault page. OWNER
 * ONLY — the route enforces it and writes ONE audit entry for the whole reveal.
 * Returns a row per account (empty fields included) so the page is a complete
 * roster, not only the accounts that happen to have a login stored.
 */
export async function revealAllCredentials(): Promise<CredentialRow[]> {
  const accs = await adminDb().collection('accounts').get();
  const rows: CredentialRow[] = [];
  for (const a of accs.docs) {
    rows.push({
      accountId: a.id,
      label: String(a.get('label') ?? a.id),
      username: String(a.get('username') ?? ''),
      platform: String(a.get('platform') ?? 'reddit'),
      authenticatorAccountId: String(a.get('authenticatorAccountId') ?? ''),
      fields: await openStoredFields(a.id),
    });
  }
  return rows.sort((x, y) => x.label.localeCompare(y.label));
}
