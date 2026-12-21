'use client';

import { useEffect, useMemo, useState } from 'react';
import Link from 'next/link';
import { KeyRound, Eye, EyeOff, Save, X, Loader2, ArrowLeft, Pencil } from 'lucide-react';
import PageHeader from '@/components/PageHeader';
import CredentialForm, { mergeSuggestions, type Suggestions } from '@/components/CredentialForm';
import { apiGet, apiPut, ApiError } from '@/lib/api';
import { subscribe, q } from '@/lib/data';
import { useAuth } from '@/lib/context/AuthContext';
import { handleOf, accountPlatform, type AccountPlatform } from '@/modules/accounts/platform';
import {
  credentialFilled,
  type CredentialReveal,
  type CredentialRow,
  type CredentialValues,
} from '@/modules/accounts/credentials';

// The central credentials vault: every account's logins on one page. Owner only
// — the GET route enforces it again and audits the reveal as a single entry.
//
// The roster renders at once from the account docs (non-secret: which fields are
// filled, the plaintext Reddit username). Nothing secret is fetched until
// "Reveal all", which pulls every account's decrypted values. Editing happens in
// a popup on THIS page — clicking a row never leaves for the profile page.

type Row = { accountId: string; label: string; username: string; platform: AccountPlatform; filledCount: number };

export default function CredentialsVaultPage() {
  const { profile } = useAuth();
  const isOwner = profile?.role === 'owner';

  const [rows, setRows] = useState<Row[]>([]);
  const [revealed, setRevealed] = useState<Record<string, CredentialValues> | null>(null);
  const [pooled, setPooled] = useState<Suggestions>({});
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  // Popup editor state.
  const [editId, setEditId] = useState<string | null>(null);
  const [editValues, setEditValues] = useState<CredentialValues>({});
  const [editReveal, setEditReveal] = useState(false);
  const [editBusy, setEditBusy] = useState(false);
  const [editError, setEditError] = useState<string | null>(null);

  useEffect(() => {
    if (!isOwner) return;
    return subscribe<Record<string, unknown>>(
      q.accounts(),
      (docs) =>
        setRows(
          docs
            .map((d) => ({
              accountId: String(d.id),
              label: String(d.label ?? d.id),
              username: String(d.username ?? ''),
              platform: accountPlatform(d),
              filledCount: credentialFilled(d).size,
            }))
            .sort((a, b) => a.label.localeCompare(b.label)),
        ),
      () => setRows([]),
    );
  }, [isOwner]);

  const labelOf = useMemo(() => new Map(rows.map((r) => [r.accountId, r.label])), [rows]);
  const suggestions = useMemo(
    () => mergeSuggestions(pooled, [editValues, ...(revealed ? Object.values(revealed) : [])]),
    [pooled, revealed, editValues],
  );

  // Pool the provider / 2FA-email pick-lists across all accounts up front, so a
  // value typed on one account is offered on every other.
  useEffect(() => {
    if (!isOwner) return;
    apiGet<{ suggestions: Suggestions }>('/api/accounts/credentials/suggestions')
      .then((r) => setPooled(r.suggestions ?? {}))
      .catch(() => {});
  }, [isOwner]);

  async function revealAll() {
    setBusy(true);
    setError(null);
    try {
      const r = await apiGet<{ rows: CredentialRow[] }>('/api/accounts/credentials');
      setRevealed(Object.fromEntries(r.rows.map((x) => [x.accountId, x.fields])));
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Could not reveal the vault.');
    } finally {
      setBusy(false);
    }
  }

  async function openEdit(accountId: string) {
    setEditId(accountId);
    setEditError(null);
    setEditReveal(false);
    if (revealed?.[accountId]) {
      setEditValues({ ...revealed[accountId] });
      return;
    }
    setEditBusy(true);
    setEditValues({});
    try {
      const v = await apiGet<CredentialReveal>(`/api/accounts/${accountId}/credentials`);
      setEditValues(v.fields ?? {});
    } catch (err) {
      setEditError(err instanceof ApiError ? err.message : 'Could not load this account’s credentials.');
    } finally {
      setEditBusy(false);
    }
  }

  function closeEdit() {
    setEditId(null);
    setEditValues({});
    setEditError(null);
  }

  async function saveEdit() {
    if (!editId) return;
    setEditBusy(true);
    setEditError(null);
    try {
      await apiPut(`/api/accounts/${editId}/credentials`, { fields: editValues });
      // Keep the revealed map in step so the row reflects the save without a refetch.
      setRevealed((prev) => (prev ? { ...prev, [editId]: { ...editValues } } : prev));
      closeEdit();
    } catch (err) {
      setEditError(err instanceof ApiError ? err.message : 'Could not save.');
    } finally {
      setEditBusy(false);
    }
  }

  if (!isOwner) {
    return (
      <>
        <PageHeader title="Credentials" crumbs={[{ label: 'Accounts', href: '/accounts' }, { label: 'Credentials' }]} />
        <div className="card">
          <p className="text-dim small" style={{ marginBottom: 0 }}>
            Only the account owner can view stored credentials.
          </p>
        </div>
      </>
    );
  }

  return (
    <>
      <PageHeader
        title="Credentials"
        description="Every account's logins in one place, stored encrypted. Only the owner can reveal them, and each reveal is logged."
        crumbs={[{ label: 'Accounts', href: '/accounts' }, { label: 'Credentials' }]}
        action={
          <div className="row">
            <Link href="/accounts" className="btn btn-ghost btn-sm">
              <ArrowLeft size={14} /> Accounts
            </Link>
            {revealed ? (
              <button className="btn btn-secondary btn-sm" onClick={() => setRevealed(null)}>
                <EyeOff size={14} /> Hide values
              </button>
            ) : (
              <button className="btn btn-primary btn-sm" onClick={revealAll} disabled={busy}>
                {busy ? <Loader2 size={14} className="spin" /> : <Eye size={14} />} Reveal all
              </button>
            )}
          </div>
        }
      />

      {error && <p className="text-error small">{error}</p>}

      <div className="card" style={{ overflowX: 'auto' }}>
        <table className="table small" style={{ width: '100%', borderCollapse: 'collapse' }}>
          <thead>
            <tr>
              <th style={{ textAlign: 'left' }}>Account</th>
              <th style={{ textAlign: 'left' }}>Reddit user</th>
              <th style={{ textAlign: 'left' }}>Gmail</th>
              <th style={{ textAlign: 'left' }}>Stored</th>
              <th></th>
            </tr>
          </thead>
          <tbody>
            {rows.map((r) => {
              const rv = revealed?.[r.accountId];
              return (
                <tr key={r.accountId} style={{ borderTop: '1px solid var(--border, #eee)' }}>
                  <td style={{ verticalAlign: 'top', paddingRight: 10, paddingBlock: 8 }}>
                    <button className="strong-link" style={{ background: 'none', border: 0, padding: 0, cursor: 'pointer' }} onClick={() => openEdit(r.accountId)}>
                      {r.label}
                    </button>
                  </td>
                  <td style={{ verticalAlign: 'top', paddingRight: 10 }}>
                    {r.username ? <code style={{ fontSize: 12 }}>{handleOf(r.platform, r.username)}</code> : <span className="text-dim">—</span>}
                  </td>
                  <td style={{ verticalAlign: 'top', paddingRight: 10 }}>
                    {rv ? (
                      rv.gmailEmail ? <code style={{ fontSize: 12 }}>{rv.gmailEmail}</code> : <span className="text-dim">—</span>
                    ) : r.filledCount ? (
                      <span className="text-dim" title="reveal to see">●●●●</span>
                    ) : (
                      <span className="text-dim">—</span>
                    )}
                  </td>
                  <td style={{ verticalAlign: 'top', paddingRight: 10 }}>
                    <span className="chip">{r.filledCount} field{r.filledCount === 1 ? '' : 's'}</span>
                  </td>
                  <td style={{ verticalAlign: 'top' }}>
                    <button className="btn btn-ghost btn-sm" onClick={() => openEdit(r.accountId)}>
                      <Pencil size={13} /> Edit
                    </button>
                  </td>
                </tr>
              );
            })}
            {!rows.length && (
              <tr>
                <td colSpan={5} className="text-dim small" style={{ padding: 16 }}>
                  No accounts yet.
                </td>
              </tr>
            )}
          </tbody>
        </table>
      </div>

      <p className="text-dim small" style={{ marginTop: 10 }}>
        <KeyRound size={12} style={{ verticalAlign: '-1px', marginRight: 4 }} />
        Click an account to edit its logins here. ●●●● means a value is stored but hidden; “Reveal all” decrypts every account at once.
      </p>

      {editId && (
        <>
          <div className="scrim" onClick={closeEdit} style={{ zIndex: 60 }} />
          <div
            role="dialog"
            aria-modal="true"
            className="card"
            style={{
              position: 'fixed',
              zIndex: 61,
              top: '50%',
              left: '50%',
              transform: 'translate(-50%, -50%)',
              width: 'min(760px, 94vw)',
              maxHeight: '88vh',
              overflow: 'auto',
            }}
          >
            <div className="card-head">
              <h3 style={{ margin: 0 }}>
                <KeyRound size={15} style={{ verticalAlign: '-2px', marginRight: 6 }} />
                {labelOf.get(editId) ?? editId}
              </h3>
              <div className="row">
                <button className="btn btn-ghost btn-sm" type="button" onClick={() => setEditReveal((v) => !v)}>
                  {editReveal ? <EyeOff size={13} /> : <Eye size={13} />} {editReveal ? 'Hide' : 'Show'} values
                </button>
                <button className="btn btn-ghost btn-sm btn-icon" type="button" onClick={closeEdit} title="Close">
                  <X size={15} />
                </button>
              </div>
            </div>

            {editError && <p className="text-error small">{editError}</p>}

            {editBusy && !Object.keys(editValues).length ? (
              <p className="text-dim small">
                <Loader2 size={13} className="spin" style={{ verticalAlign: '-2px', marginRight: 6 }} /> Loading…
              </p>
            ) : (
              <>
                <CredentialForm values={editValues} reveal={editReveal} suggestions={suggestions} onChange={setEditValues} idPrefix={`vault-${editId}`} />
                <div style={{ display: 'flex', gap: 8, marginTop: 4 }}>
                  <button className="btn btn-primary btn-sm" onClick={saveEdit} disabled={editBusy}>
                    {editBusy ? <Loader2 size={13} className="spin" /> : <Save size={13} />} Save
                  </button>
                  <button className="btn btn-ghost btn-sm" onClick={closeEdit} disabled={editBusy}>
                    <X size={13} /> Cancel
                  </button>
                </div>
              </>
            )}
          </div>
        </>
      )}
    </>
  );
}
