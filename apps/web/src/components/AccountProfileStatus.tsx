'use client';

import { useEffect, useState, type ReactNode } from 'react';
import { StickyNote, Pencil, EyeOff } from 'lucide-react';
import { apiGet, apiPost, apiPut, ApiError } from '@/lib/api';
import { useAuth } from '@/lib/context/AuthContext';
import ProfileFields, { EMPTY_PROFILE_FIELDS, type ProfileFieldValues } from './ProfileFields';

// On an account card: how its AdsPower profile is coming along, a way to set one
// up when it has none (after a refusal, or an older account), and — for the
// owner — the stored comment, which they can edit: the edit is saved in Engage
// and copied into the AdsPower profile's remark by the agent.

export interface Provisioning {
  state: 'creating' | 'failed' | 'done' | '';
  error: string;
}

export function readProvisioning(raw: unknown): Provisioning {
  const p = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>;
  const state = p.state === 'creating' || p.state === 'failed' || p.state === 'done' ? p.state : '';
  return { state, error: typeof p.error === 'string' ? p.error : '' };
}

export default function AccountProfileStatus({
  accountId,
  label,
  hasProfile,
  hasComment,
  provisioning,
  children,
}: {
  accountId: string;
  label: string;
  hasProfile: boolean;
  hasComment: boolean;
  provisioning: Provisioning;
  /** Extra icon actions, shown after the comment icon in the card's footer row. */
  children?: ReactNode;
}) {
  const { profile } = useAuth();
  const isOwner = profile?.role === 'owner';
  const canProvision = isOwner || profile?.role === 'admin';
  const [setup, setSetup] = useState(false);
  const [fields, setFields] = useState<ProfileFieldValues>(EMPTY_PROFILE_FIELDS);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [comment, setComment] = useState<string | null>(null);
  const [draft, setDraft] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [sync, setSync] = useState<{ taskId: string; state: 'waiting' | 'done' | 'failed'; error: string } | null>(null);
  const [note, setNote] = useState<string | null>(null);

  // Follow the AdsPower update until the agent has done it (it may have to wake
  // the server first, so allow a few minutes).
  useEffect(() => {
    if (!sync || sync.state !== 'waiting') return;
    let tries = 0;
    const timer = setInterval(async () => {
      tries += 1;
      try {
        const t = await apiGet<{ status: string; error: string }>(`/api/accounts/profile-tasks/${sync.taskId}`);
        if (t.status === 'done') setSync({ ...sync, state: 'done' });
        else if (t.status === 'failed') setSync({ ...sync, state: 'failed', error: t.error });
      } catch {
        /* keep trying */
      }
      if (tries > 100) clearInterval(timer);
    }, 3000);
    return () => clearInterval(timer);
  }, [sync]);

  async function startEdit() {
    setError(null);
    try {
      const current = comment ?? (hasComment ? (await apiGet<{ comment: string }>(`/api/accounts/${accountId}/comment`)).comment : '');
      setComment(current || null);
      setDraft(current);
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Could not open the comment.');
    }
  }

  async function saveEdit() {
    if (draft === null) return;
    setSaving(true);
    setError(null);
    try {
      const r = await apiPut<{ taskId: string | null }>(`/api/accounts/${accountId}/comment`, { comment: draft });
      setComment(draft.trim() || '(empty)');
      setDraft(null);
      if (r.taskId) {
        setSync({ taskId: r.taskId, state: 'waiting', error: '' });
        setNote(null);
      } else {
        setSync(null);
        setNote('Saved in Engage. This account has no AdsPower profile, so nothing to update there.');
      }
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Could not save the comment.');
    } finally {
      setSaving(false);
    }
  }

  async function create() {
    setBusy(true);
    setError(null);
    try {
      await apiPost(`/api/accounts/${accountId}/profile`, { profile: { ...fields, name: fields.name.trim() || label } });
      setSetup(false);
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Could not queue the profile.');
    } finally {
      setBusy(false);
    }
  }

  async function reveal() {
    setError(null);
    try {
      const r = await apiGet<{ comment: string }>(`/api/accounts/${accountId}/comment`);
      setComment(r.comment || '(empty)');
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Could not open the comment.');
    }
  }

  const needsProfile = !hasProfile && provisioning.state !== 'creating';

  return (
    <div className="stack" style={{ gap: 6, marginTop: 8 }}>
      {provisioning.state === 'creating' && (
        <p className="text-warning small" style={{ margin: 0 }}>
          Creating the AdsPower profile on the server — this wakes it if it is asleep (a few minutes).
        </p>
      )}
      {provisioning.state === 'failed' && !hasProfile && (
        <p className="text-error small" style={{ margin: 0 }}>{provisioning.error || 'Creating the AdsPower profile failed.'}</p>
      )}

      <div className="acct-foot">
        {canProvision && needsProfile && !setup && (
          <button className="btn btn-secondary btn-sm" onClick={() => setSetup(true)}>
            {provisioning.state === 'failed' ? 'Try again' : 'Set up AdsPower profile'}
          </button>
        )}
        <span style={{ flex: 1 }} />
        {isOwner && comment === null && draft === null && (
          <button
            className={`btn btn-ghost btn-sm btn-icon acct-icon ${hasComment ? 'acct-icon-on' : ''}`}
            onClick={hasComment ? reveal : startEdit}
            title={hasComment ? 'Show comment' : 'Add comment'}
            aria-label={hasComment ? 'Show comment' : 'Add comment'}
          >
            <StickyNote size={14} />
          </button>
        )}
        {comment !== null && draft === null && (
          <>
            <button className="btn btn-ghost btn-sm btn-icon acct-icon" onClick={startEdit} title="Edit comment" aria-label="Edit comment">
              <Pencil size={14} />
            </button>
            <button className="btn btn-ghost btn-sm btn-icon acct-icon" onClick={() => setComment(null)} title="Hide comment" aria-label="Hide comment">
              <EyeOff size={14} />
            </button>
          </>
        )}
        {children}
      </div>

      {comment !== null && draft === null && (
        <pre className="bordered small" style={{ whiteSpace: 'pre-wrap', margin: 0 }}>
          {comment}
        </pre>
      )}

      {draft !== null && (
        <div className="stack" style={{ gap: 6 }}>
          <textarea
            className="input small"
            rows={6}
            value={draft}
            onChange={(e) => setDraft(e.target.value)}
            maxLength={1500}
            autoFocus
          />
          <p className="text-dim small" style={{ margin: 0 }}>
            {hasProfile
              ? 'Saved in Engage (encrypted), then copied into the AdsPower profile’s remark by the server.'
              : 'Saved in Engage (encrypted). This account has no AdsPower profile yet.'}{' '}
            {draft.length}/1500
          </p>
          <div className="row" style={{ gap: 8 }}>
            <button className="btn btn-primary btn-sm" onClick={saveEdit} disabled={saving}>
              {saving ? 'Saving…' : 'Save'}
            </button>
            <button className="btn btn-ghost btn-sm" onClick={() => setDraft(null)} disabled={saving}>
              Cancel
            </button>
          </div>
        </div>
      )}

      {sync?.state === 'waiting' && (
        <p className="text-warning small" style={{ margin: 0 }}>
          Saved. Updating AdsPower — this wakes the server if it is asleep (a few minutes).
        </p>
      )}
      {sync?.state === 'done' && <p className="text-success small" style={{ margin: 0 }}>Saved and updated in AdsPower.</p>}
      {sync?.state === 'failed' && (
        <p className="text-error small" style={{ margin: 0 }}>
          Saved in Engage, but AdsPower was not updated: {sync.error || 'unknown error'}
        </p>
      )}
      {note && <p className="text-dim small" style={{ margin: 0 }}>{note}</p>}

      {setup && (
        <div className="bordered stack" style={{ gap: 10 }}>
          <ProfileFields value={fields} onChange={setFields} namePlaceholder={label} />
          <p className="text-dim small" style={{ margin: 0 }}>
            The account&apos;s stored comment, if any, goes into the AdsPower remark.
          </p>
          <div className="row" style={{ gap: 8 }}>
            <button className="btn btn-primary btn-sm" onClick={create} disabled={busy || !fields.proxy.trim()}>
              {busy ? 'Queueing…' : 'Create profile'}
            </button>
            <button className="btn btn-ghost btn-sm" onClick={() => setSetup(false)} disabled={busy}>
              Cancel
            </button>
          </div>
        </div>
      )}

      {error && <p className="text-error small" style={{ margin: 0 }}>{error}</p>}
    </div>
  );
}
