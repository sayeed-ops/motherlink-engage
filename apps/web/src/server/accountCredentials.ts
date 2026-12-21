import 'server-only';

import { FieldPath, FieldValue, type DocumentReference } from 'firebase-admin/firestore';
import { adminDb } from './admin';
import { encryptionConfigured, openSecret, sealSecret, type SecretEnvelope } from './crypto';
import {
  CRED_COMBOBOX_FIELDS,
  CRED_SECRET_FIELDS,
  type CredentialReveal,
  type CredentialRow,
  type CredentialValues,
} from '@/modules/accounts/credentials';

// The account credentials vault store. Symmetric Gmail/Reddit fields (see
// modules/accounts/credentials.ts), each sealed on its own with the envelope
// scheme from server/crypto.ts, so a Firestore backup or console view shows
// ciphertext and a value cannot be shuffled from one slot to another (the slot
// name is in the envelope's AAD).
//
// THE INVARIANT from crypto.ts holds with ONE deliberate exception: these are
// the operator's OWN credentials, so reveal may return plaintext — ONLY to the
// owner, through a route that calls requireOwner and audits every reveal.
//
// The Reddit username is NOT sealed: it lives in plaintext on the account
// (`account.username`), read by the agent before every comment. The form writes
// it there; the rest go to `accountSecrets/{accountId}.credentials`.

const ctxFor = (accountId: string, field: string) => ({
  credentialId: accountId,
  provider: 'account-credentials',
  scope: `cred:${field}`,
});

// Apply a flat list of (FieldPath | 'field', value) pairs to a doc with update(),
// which — unlike set({merge:true}) — addresses NESTED map fields and honours
// FieldValue.delete(). set({merge}) with a dotted string key instead stores a
// LITERAL field named "credentials.x" (this cost an hour on 2026-12-21; see
// docs/CREDENTIALS.md). update() needs the doc to exist, so callers ensure it.
async function applyNestedOps(ref: DocumentReference, ops: unknown[]): Promise<void> {
  await (ref.update as (...a: unknown[]) => Promise<unknown>)(...ops);
}

export function canStoreCredentials(): boolean {
  return encryptionConfigured();
}

/**
 * Replace the whole vault for one account (the form sends every field): a
 * non-empty value is sealed, an empty or missing one is cleared. The Reddit
 * username is written to the account itself; the rest are sealed.
 */
export async function saveCredentials(accountId: string, values: CredentialValues): Promise<void> {
  const secretsRef = adminDb().collection('accountSecrets').doc(accountId);
  const filled: string[] = [];
  // Per-field ops: seal a non-empty field, DELETE a cleared one so no stale
  // ciphertext lingers in the map (a whole-map set+merge would keep it).
  const ops: unknown[] = [];
  for (const field of CRED_SECRET_FIELDS) {
    const text = String(values[field] ?? '').trim();
    if (text) {
      ops.push(new FieldPath('credentials', field), sealSecret(text, ctxFor(accountId, field)));
      filled.push(field);
    } else {
      ops.push(new FieldPath('credentials', field), FieldValue.delete());
    }
  }
  ops.push('credentialsUpdatedAt', FieldValue.serverTimestamp());
  // Ensure the doc exists (first save may create it) without disturbing `comment`,
  // then apply the nested ops via update().
  await secretsRef.set({ credentialsUpdatedAt: FieldValue.serverTimestamp() }, { merge: true });
  await applyNestedOps(secretsRef, ops);

  const accountPatch: Record<string, unknown> = {
    credentialFields: filled,
    hasCredentials: filled.length > 0,
    updatedAt: FieldValue.serverTimestamp(),
  };
  if (values.redditUsername !== undefined) accountPatch.username = String(values.redditUsername).trim();
  await adminDb().collection('accounts').doc(accountId).set(accountPatch, { merge: true });
}

/** Decrypt an account's sealed fields. A field that cannot be decrypted (key
 *  rotated out, edited doc) is reported as '' rather than failing the reveal. */
async function openStoredFields(accountId: string): Promise<CredentialValues> {
  const snap = await adminDb().collection('accountSecrets').doc(accountId).get();
  const stored = (snap.exists ? snap.get('credentials') : null) as Record<string, SecretEnvelope> | null | undefined;
  const fields: CredentialValues = {};
  if (stored) {
    for (const field of CRED_SECRET_FIELDS) {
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

/**
 * Fill only the fields that are empty today, from a parse of existing free text;
 * never touches a field already stored. Returns the field names it added. Used
 * by the one-time notes import. The username, if parsed and absent, is written
 * to the account.
 */
export async function fillMissingCredentials(accountId: string, parsed: CredentialValues): Promise<string[]> {
  const secretsRef = adminDb().collection('accountSecrets').doc(accountId);
  const snap = await secretsRef.get();
  const existing = (snap.exists ? snap.get('credentials') : null) as Record<string, SecretEnvelope> | null | undefined;
  const added: string[] = [];
  const ops: unknown[] = [];
  for (const field of CRED_SECRET_FIELDS) {
    if (existing?.[field]) continue;
    const text = String(parsed[field] ?? '').trim();
    if (!text) continue;
    ops.push(new FieldPath('credentials', field), sealSecret(text, ctxFor(accountId, field)));
    added.push(field);
  }
  if (added.length) {
    ops.push('credentialsUpdatedAt', FieldValue.serverTimestamp());
    await secretsRef.set({ credentialsUpdatedAt: FieldValue.serverTimestamp() }, { merge: true });
    await applyNestedOps(secretsRef, ops);
    const filled = [...new Set([...Object.keys(existing ?? {}).filter((k) => CRED_SECRET_FIELDS.includes(k)), ...added])];
    await adminDb()
      .collection('accounts')
      .doc(accountId)
      .set({ credentialFields: filled, hasCredentials: filled.length > 0, updatedAt: FieldValue.serverTimestamp() }, { merge: true });
  }
  return added;
}

/** Owner only — the route enforces it and audits the reveal. Includes the
 *  plaintext Reddit username. */
export async function revealCredentials(accountId: string): Promise<CredentialReveal> {
  const fields = await openStoredFields(accountId);
  const acc = await adminDb().collection('accounts').doc(accountId).get();
  if (acc.exists) fields.redditUsername = String(acc.get('username') ?? '');
  return { fields };
}

/**
 * Every account's credentials in one shot, for the central vault page. OWNER
 * ONLY — the route enforces it and writes ONE audit entry. A row per account
 * (empty fields included) so the page is a complete roster.
 */
export async function revealAllCredentials(): Promise<CredentialRow[]> {
  const accs = await adminDb().collection('accounts').get();
  const rows: CredentialRow[] = [];
  for (const a of accs.docs) {
    const fields = await openStoredFields(a.id);
    fields.redditUsername = String(a.get('username') ?? '');
    rows.push({ accountId: a.id, label: String(a.get('label') ?? a.id), platform: String(a.get('platform') ?? 'reddit'), fields });
  }
  return rows.sort((x, y) => x.label.localeCompare(y.label));
}

/**
 * Distinct values of the combobox fields (providers, 2FA emails) pooled across
 * EVERY account, so a value typed once on one account is offered as a pick on
 * all the others. OWNER ONLY — these fields are sealed, so this decrypts them;
 * the route enforces the owner and audits the call. Only the combobox fields are
 * opened — passwords and 2FA keys are never touched here.
 */
export async function credentialSuggestions(): Promise<Record<string, string[]>> {
  const docs = await adminDb().collection('accountSecrets').get();
  const sets: Record<string, Set<string>> = {};
  for (const f of CRED_COMBOBOX_FIELDS) sets[f] = new Set();
  for (const doc of docs.docs) {
    const stored = doc.get('credentials') as Record<string, SecretEnvelope> | null | undefined;
    if (!stored) continue;
    for (const f of CRED_COMBOBOX_FIELDS) {
      const env = stored[f];
      if (!env) continue;
      try {
        const v = openSecret(env, ctxFor(doc.id, f)).trim();
        if (v) sets[f].add(v);
      } catch {
        // Undecryptable (key rotated out, edited doc) — skip, never fail.
      }
    }
  }
  const out: Record<string, string[]> = {};
  for (const f of CRED_COMBOBOX_FIELDS) out[f] = [...sets[f]].sort();
  return out;
}
