'use client';

import { useEffect, useState } from 'react';
import { KeyRound, Eye, EyeOff, Save, X, DownloadCloud, Loader2 } from 'lucide-react';
import { apiGet, apiPut, apiPost, ApiError } from '@/lib/api';
import CredentialForm, { mergeSuggestions, type Suggestions } from '@/components/CredentialForm';
import {
  CRED_FIELD_DEFS,
  credentialFilled,
  type CredentialReveal,
  type CredentialValues,
} from '@/modules/accounts/credentials';

// The account's own logins, encrypted at rest (except the Reddit username, which
// lives plaintext on the account as the agent's wrong-account safeguard). Owner
// only — the parent renders this card for owners and the routes enforce it
// again. Collapsed, it shows only which fields are filled; nothing secret is on
// screen until "Reveal & edit", which fetches the decrypted values and audits
// the reveal.

type ImportRow = { accountId: string; label: string; alreadyFilled: string[]; parsed: string[]; filled: string[] };

export default function CredentialsPanel({ accountId, account }: { accountId: string; account: Record<string, unknown> }) {
  const filled = credentialFilled(account);
  const [editing, setEditing] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [values, setValues] = useState<CredentialValues>({});
  const [reveal, setReveal] = useState(false);
  const [importRows, setImportRows] = useState<ImportRow[] | null>(null);
  const [pooled, setPooled] = useState<Suggestions>({});

  // Pool the provider / 2FA-email pick-lists across every account, so a value
  // typed on another account is offered here too. Fetched when the owner opens
  // the editor (this card renders for owners only).
  useEffect(() => {
    if (!editing) return;
    apiGet<{ suggestions: Suggestions }>('/api/accounts/credentials/suggestions')
      .then((r) => setPooled(r.suggestions ?? {}))
      .catch(() => {});
  }, [editing]);

  async function openEditor() {
    setBusy(true);
    setError(null);
    try {
      const v = await apiGet<CredentialReveal>(`/api/accounts/${accountId}/credentials`);
      setValues(v.fields ?? {});
      setReveal(false);
      setEditing(true);
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Could not load the credentials.');
    } finally {
      setBusy(false);
    }
  }

  async function save() {
    setBusy(true);
    setError(null);
    try {
      await apiPut(`/api/accounts/${accountId}/credentials`, { fields: values });
      setEditing(false);
      setValues({});
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Could not save.');
    } finally {
      setBusy(false);
    }
  }

  async function runImport(commit: boolean) {
    setBusy(true);
    setError(null);
    try {
      const r = await apiPost<{ accounts: ImportRow[] }>('/api/accounts/credentials/import', { commit });
      setImportRows(commit ? r.accounts.filter((x) => x.filled.length) : r.accounts);
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Import failed.');
    } finally {
      setBusy(false);
    }
  }

  return (
    <section className="card">
      <div className="card-head">
        <h3>
          <KeyRound size={15} style={{ verticalAlign: '-2px', marginRight: 6 }} />
          Credentials
        </h3>
        {!editing && (
          <button className="btn btn-secondary btn-sm" onClick={openEditor} disabled={busy}>
            {busy ? <Loader2 size={13} className="spin" /> : <Eye size={13} />} Reveal &amp; edit
          </button>
        )}
      </div>

      {error && <p className="text-error small">{error}</p>}

      {!editing ? (
        <>
          <p className="text-dim small" style={{ marginTop: 0 }}>
            Logins for this account, stored encrypted (the Reddit username is kept in the clear). Only the owner can reveal them, and every
            reveal is logged.
          </p>
          <div className="small" style={{ display: 'flex', flexWrap: 'wrap', gap: 6, marginBottom: 8 }}>
            {CRED_FIELD_DEFS.map((f) => (
              <span key={f.key} className="chip" style={{ opacity: filled.has(f.key) ? 1 : 0.4 }}>
                {filled.has(f.key) ? '●' : '○'} {f.side === 'gmail' ? 'Gmail ' : f.side === 'reddit' ? 'Reddit ' : ''}{f.label}
              </span>
            ))}
          </div>
          <button className="btn btn-ghost btn-sm" onClick={() => runImport(false)} disabled={busy}>
            <DownloadCloud size={13} /> Import logins from notes (all accounts)…
          </button>

          {importRows && (
            <div className="card" style={{ marginTop: 10, background: 'var(--surface-2, rgba(0,0,0,0.03))' }}>
              <p className="small" style={{ marginTop: 0 }}>
                <strong>{importRows.length}</strong> account(s) have logins in their notes/comment. This fills only empty fields and never
                overwrites what is already stored. Field names only are shown — no values.
              </p>
              <div style={{ maxHeight: 220, overflow: 'auto' }}>
                {importRows.map((r) => (
                  <div key={r.accountId} className="small" style={{ padding: '3px 0', borderBottom: '1px solid var(--border, #eee)' }}>
                    <strong>{r.label}</strong>: {r.filled.length ? `would fill ${r.filled.join(', ')}` : 'nothing new'}
                    {r.alreadyFilled.length ? ` · already has ${r.alreadyFilled.join(', ')}` : ''}
                  </div>
                ))}
              </div>
              <div style={{ display: 'flex', gap: 8, marginTop: 10 }}>
                <button className="btn btn-primary btn-sm" onClick={() => runImport(true)} disabled={busy}>
                  {busy ? <Loader2 size={13} className="spin" /> : <Save size={13} />} Apply import
                </button>
                <button className="btn btn-ghost btn-sm" onClick={() => setImportRows(null)} disabled={busy}>
                  Close
                </button>
              </div>
            </div>
          )}
        </>
      ) : (
        <div>
          <div style={{ display: 'flex', justifyContent: 'flex-end', marginBottom: 6 }}>
            <button className="btn btn-ghost btn-sm" onClick={() => setReveal((r) => !r)} type="button">
              {reveal ? <EyeOff size={13} /> : <Eye size={13} />} {reveal ? 'Hide values' : 'Show values'}
            </button>
          </div>
          <CredentialForm
            values={values}
            reveal={reveal}
            suggestions={mergeSuggestions(pooled, [values])}
            onChange={setValues}
            idPrefix={`panel-${accountId}`}
          />
          <div style={{ display: 'flex', gap: 8, marginTop: 4 }}>
            <button className="btn btn-primary btn-sm" onClick={save} disabled={busy}>
              {busy ? <Loader2 size={13} className="spin" /> : <Save size={13} />} Save
            </button>
            <button className="btn btn-ghost btn-sm" onClick={() => { setEditing(false); setValues({}); }} disabled={busy}>
              <X size={13} /> Cancel
            </button>
          </div>
        </div>
      )}
    </section>
  );
}
