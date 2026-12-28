'use client';

import { useEffect, useMemo, useState } from 'react';
import Link from 'next/link';
import { KeyRound, Eye, EyeOff, Loader2, ArrowLeft, Pencil } from 'lucide-react';
import PageHeader from '@/components/PageHeader';
import CredentialDialog from '@/components/CredentialDialog';
import { apiGet, ApiError } from '@/lib/api';
import { subscribe, q } from '@/lib/data';
import { useAuth } from '@/lib/context/AuthContext';
import { handleOf, accountPlatform, type AccountPlatform } from '@/modules/accounts/platform';
import { credentialFilled, type CredentialRow, type CredentialValues } from '@/modules/accounts/credentials';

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
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  // The account whose logins are open in the popup.
  const [editId, setEditId] = useState<string | null>(null);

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

  const openEdit = (accountId: string) => setEditId(accountId);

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
        <CredentialDialog
          key={editId}
          accountId={editId}
          label={labelOf.get(editId) ?? editId}
          initial={revealed?.[editId]}
          extraSuggestions={revealed ? Object.values(revealed) : []}
          onClose={() => setEditId(null)}
          onSaved={(v) => setRevealed((prev) => (prev ? { ...prev, [editId]: v } : prev))}
        />
      )}
    </>
  );
}
