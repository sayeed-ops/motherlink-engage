'use client';

import { useEffect, useMemo, useState } from 'react';
import { KeyRound, Eye, EyeOff, Save, X, Loader2 } from 'lucide-react';
import CredentialForm, { mergeSuggestions, type Suggestions } from '@/components/CredentialForm';
import { apiGet, apiPut, ApiError } from '@/lib/api';
import type { CredentialReveal, CredentialValues } from '@/modules/accounts/credentials';

// One account's logins in a popup. Owner only — the parent shows the trigger to
// owners and the routes enforce it again (each reveal is audited). Used by the
// credentials vault and by the key icon on each Accounts card.

export default function CredentialDialog({
  accountId,
  label,
  initial,
  extraSuggestions = [],
  onClose,
  onSaved,
}: {
  accountId: string;
  label: string;
  /** Values already revealed by the caller; skips the fetch when given. */
  initial?: CredentialValues;
  /** Other revealed accounts, so their providers / emails are offered too. */
  extraSuggestions?: CredentialValues[];
  onClose: () => void;
  onSaved?: (values: CredentialValues) => void;
}) {
  const [values, setValues] = useState<CredentialValues>(initial ? { ...initial } : {});
  const [loaded, setLoaded] = useState(!!initial);
  const [reveal, setReveal] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [pooled, setPooled] = useState<Suggestions>({});

  useEffect(() => {
    apiGet<{ suggestions: Suggestions }>('/api/accounts/credentials/suggestions')
      .then((r) => setPooled(r.suggestions ?? {}))
      .catch(() => {});
  }, []);

  useEffect(() => {
    if (initial) return;
    let live = true;
    apiGet<CredentialReveal>(`/api/accounts/${accountId}/credentials`)
      .then((v) => live && setValues(v.fields ?? {}))
      .catch((err) => live && setError(err instanceof ApiError ? err.message : 'Could not load this account’s credentials.'))
      .finally(() => live && setLoaded(true));
    return () => {
      live = false;
    };
    // `initial` is read once, when the popup opens.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [accountId]);

  const suggestions = useMemo(() => mergeSuggestions(pooled, [values, ...extraSuggestions]), [pooled, values, extraSuggestions]);

  async function save() {
    setBusy(true);
    setError(null);
    try {
      await apiPut(`/api/accounts/${accountId}/credentials`, { fields: values });
      onSaved?.({ ...values });
      onClose();
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Could not save.');
    } finally {
      setBusy(false);
    }
  }

  return (
    <>
      <div className="scrim" onClick={onClose} style={{ zIndex: 60 }} />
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
            {label}
          </h3>
          <div className="row">
            <button className="btn btn-ghost btn-sm" type="button" onClick={() => setReveal((v) => !v)}>
              {reveal ? <EyeOff size={13} /> : <Eye size={13} />} {reveal ? 'Hide' : 'Show'} values
            </button>
            <button className="btn btn-ghost btn-sm btn-icon" type="button" onClick={onClose} title="Close">
              <X size={15} />
            </button>
          </div>
        </div>

        {error && <p className="text-error small">{error}</p>}

        {!loaded ? (
          <p className="text-dim small">
            <Loader2 size={13} className="spin" style={{ verticalAlign: '-2px', marginRight: 6 }} /> Loading…
          </p>
        ) : (
          <>
            <CredentialForm values={values} reveal={reveal} suggestions={suggestions} onChange={setValues} idPrefix={`cred-${accountId}`} />
            <div style={{ display: 'flex', gap: 8, marginTop: 4 }}>
              <button className="btn btn-primary btn-sm" onClick={save} disabled={busy}>
                {busy ? <Loader2 size={13} className="spin" /> : <Save size={13} />} Save
              </button>
              <button className="btn btn-ghost btn-sm" onClick={onClose} disabled={busy}>
                <X size={13} /> Cancel
              </button>
            </div>
          </>
        )}
      </div>
    </>
  );
}
