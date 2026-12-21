'use client';

import { useEffect, useMemo, useState } from 'react';
import Link from 'next/link';
import { KeyRound, Eye, EyeOff, Copy, Check, Loader2, ArrowLeft } from 'lucide-react';
import PageHeader from '@/components/PageHeader';
import { apiGet, ApiError } from '@/lib/api';
import { subscribe, q } from '@/lib/data';
import { useAuth } from '@/lib/context/AuthContext';
import { handleOf, accountPlatform, type AccountPlatform } from '@/modules/accounts/platform';
import { CRED_FIELDS, CRED_LABELS, type CredentialField, type CredentialRow } from '@/modules/accounts/credentials';

// The central credentials vault: every account's logins on one page. Owner only
// — the GET route enforces it again and audits the reveal as a single entry.
//
// The table renders at once from the account docs (non-secret: which fields are
// filled, the 2FA authenticator, the username). Nothing secret is fetched until
// "Reveal all", which pulls the decrypted values into the browser.

type Row = { accountId: string; label: string; username: string; platform: AccountPlatform; authenticatorAccountId: string; filled: CredentialField[] };

function CopyCell({ value }: { value: string }) {
  const [done, setDone] = useState(false);
  if (!value) return <span className="text-dim">—</span>;
  return (
    <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6, maxWidth: 240 }}>
      <code style={{ whiteSpace: 'pre-wrap', wordBreak: 'break-all', fontSize: 12 }}>{value}</code>
      <button
        className="btn btn-ghost btn-sm btn-icon"
        title="Copy"
        onClick={() => {
          navigator.clipboard?.writeText(value).then(() => {
            setDone(true);
            setTimeout(() => setDone(false), 1200);
          });
        }}
      >
        {done ? <Check size={12} /> : <Copy size={12} />}
      </button>
    </span>
  );
}

export default function CredentialsVaultPage() {
  const { profile } = useAuth();
  const isOwner = profile?.role === 'owner';

  const [rows, setRows] = useState<Row[]>([]);
  const [revealed, setRevealed] = useState<Record<string, CredentialRow> | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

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
              authenticatorAccountId: String(d.authenticatorAccountId ?? ''),
              filled: (Array.isArray(d.credentialFields) ? (d.credentialFields as unknown[]) : [])
                .map(String)
                .filter((f): f is CredentialField => (CRED_FIELDS as readonly string[]).includes(f)),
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
      setRevealed(Object.fromEntries(r.rows.map((x) => [x.accountId, x])));
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Could not reveal the vault.');
    } finally {
      setBusy(false);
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

  const authName = (id: string) => (id ? labelOf.get(id) ?? '(unknown)' : '');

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
              {CRED_FIELDS.map((f) => (
                <th key={f} style={{ textAlign: 'left' }}>
                  {CRED_LABELS[f]}
                </th>
              ))}
              <th style={{ textAlign: 'left' }}>2FA authenticator under</th>
              <th></th>
            </tr>
          </thead>
          <tbody>
            {rows.map((r) => {
              const rv = revealed?.[r.accountId];
              return (
                <tr key={r.accountId} style={{ borderTop: '1px solid var(--border, #eee)' }}>
                  <td style={{ verticalAlign: 'top', paddingRight: 10 }}>
                    <Link href={`/accounts/${r.accountId}`} className="strong-link">
                      {r.label}
                    </Link>
                  </td>
                  <td style={{ verticalAlign: 'top', paddingRight: 10 }}>
                    {r.username ? <code style={{ fontSize: 12 }}>{handleOf(r.platform, r.username)}</code> : <span className="text-dim">—</span>}
                  </td>
                  {CRED_FIELDS.map((f) => (
                    <td key={f} style={{ verticalAlign: 'top', paddingRight: 10, paddingBlock: 6 }}>
                      {rv ? (
                        <CopyCell value={rv.fields[f] ?? ''} />
                      ) : r.filled.includes(f) ? (
                        <span title="stored — reveal to see">●●●●</span>
                      ) : (
                        <span className="text-dim">—</span>
                      )}
                    </td>
                  ))}
                  <td style={{ verticalAlign: 'top', paddingRight: 10 }}>
                    {authName(r.authenticatorAccountId) ? (
                      <span className="chip">{authName(r.authenticatorAccountId)}</span>
                    ) : (
                      <span className="text-dim">—</span>
                    )}
                  </td>
                  <td style={{ verticalAlign: 'top' }}>
                    <Link href={`/accounts/${r.accountId}`} className="btn btn-ghost btn-sm">
                      Edit
                    </Link>
                  </td>
                </tr>
              );
            })}
            {!rows.length && (
              <tr>
                <td colSpan={CRED_FIELDS.length + 4} className="text-dim small" style={{ padding: 16 }}>
                  No accounts yet.
                </td>
              </tr>
            )}
          </tbody>
        </table>
      </div>

      <p className="text-dim small" style={{ marginTop: 10 }}>
        <KeyRound size={12} style={{ verticalAlign: '-1px', marginRight: 4 }} />
        Edit a login, or import logins from notes, on each account’s Settings tab. ●●●● means a value is stored but hidden.
      </p>
    </>
  );
}
