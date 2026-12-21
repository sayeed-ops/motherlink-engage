'use client';

import { useEffect, useMemo, useState } from 'react';
import { KeyRound, Eye, EyeOff, Save, X, DownloadCloud, Loader2 } from 'lucide-react';
import { apiGet, apiPut, apiPost, ApiError } from '@/lib/api';
import { subscribe, q } from '@/lib/data';
import {
  CRED_FIELDS,
  CRED_LABELS,
  CRED_MULTILINE,
  credentialSummary,
  type CredentialField,
  type CredentialReveal,
  type CredentialValues,
} from '@/modules/accounts/credentials';

// The account's own logins, encrypted at rest. Owner only — the parent renders
// this card for owners, and the routes enforce it again. Collapsed, it shows
// only which fields are filled and which Gmail holds the 2FA authenticator;
// nothing secret is on screen until "Reveal & edit", which fetches the
// decrypted values and audits the reveal.

type AccountRef = { id: string; label: string };

type ImportRow = { accountId: string; label: string; alreadyFilled: string[]; parsed: string[]; filled: string[] };

export default function CredentialsPanel({ accountId, account }: { accountId: string; account: Record<string, unknown> }) {
  const summary = credentialSummary(account);
  const [accounts, setAccounts] = useState<AccountRef[]>([]);
  const [editing, setEditing] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [values, setValues] = useState<CredentialValues>({});
  const [authId, setAuthId] = useState('');
  const [reveal, setReveal] = useState(false);
  const [importRows, setImportRows] = useState<ImportRow[] | null>(null);

  useEffect(() => {
    return subscribe<Record<string, unknown>>(
      q.accounts(),
      (docs) => setAccounts(docs.map((d) => ({ id: String(d.id), label: String(d.label ?? d.id) }))),
      () => setAccounts([]),
    );
  }, []);

  const authLabel = useMemo(
    () => accounts.find((a) => a.id === summary.authenticatorAccountId)?.label ?? (summary.authenticatorAccountId ? '(unknown account)' : ''),
    [accounts, summary.authenticatorAccountId],
  );

  async function openEditor() {
    setBusy(true);
    setError(null);
    try {
      const v = await apiGet<CredentialReveal>(`/api/accounts/${accountId}/credentials`);
      setValues(v.fields ?? {});
      setAuthId(v.authenticatorAccountId ?? '');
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
      await apiPut(`/api/accounts/${accountId}/credentials`, { fields: values, authenticatorAccountId: authId });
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
      setImportRows(r.accounts);
      if (commit) setImportRows(r.accounts.filter((x) => x.filled.length));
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
            Logins for this account, stored encrypted. Only the owner can reveal them, and every reveal is logged.
          </p>
          <div className="small" style={{ display: 'flex', flexWrap: 'wrap', gap: 6, marginBottom: 8 }}>
            {CRED_FIELDS.map((f) => (
              <span key={f} className="chip" style={{ opacity: summary.filled.includes(f) ? 1 : 0.4 }}>
                {summary.filled.includes(f) ? '●' : '○'} {CRED_LABELS[f]}
              </span>
            ))}
          </div>
          <p className="small text-dim" style={{ marginBottom: 8 }}>
            2FA authenticator kept under: <strong>{authLabel || 'not set'}</strong>
          </p>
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
          {CRED_FIELDS.map((f) => (
            <label key={f} className="field" style={{ display: 'block', marginBottom: 10 }}>
              <span className="small text-dim">{CRED_LABELS[f]}</span>
              {CRED_MULTILINE[f] ? (
                <textarea
                  value={values[f] ?? ''}
                  onChange={(e) => setValues((v) => ({ ...v, [f]: e.target.value }))}
                  rows={3}
                  style={{ width: '100%', fontFamily: reveal ? 'inherit' : 'monospace', WebkitTextSecurity: reveal ? 'none' : 'disc' } as React.CSSProperties}
                />
              ) : (
                <input
                  type={reveal ? 'text' : 'password'}
                  autoComplete="off"
                  value={values[f] ?? ''}
                  onChange={(e) => setValues((v) => ({ ...v, [f]: e.target.value }))}
                  style={{ width: '100%' }}
                />
              )}
            </label>
          ))}
          <label className="field" style={{ display: 'block', marginBottom: 12 }}>
            <span className="small text-dim">2FA authenticator kept under which Gmail account</span>
            <select value={authId} onChange={(e) => setAuthId(e.target.value)} style={{ width: '100%' }}>
              <option value="">— none / external —</option>
              {accounts.map((a) => (
                <option key={a.id} value={a.id}>
                  {a.label}
                  {a.id === accountId ? ' (this account)' : ''}
                </option>
              ))}
            </select>
          </label>
          <div style={{ display: 'flex', gap: 8 }}>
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
