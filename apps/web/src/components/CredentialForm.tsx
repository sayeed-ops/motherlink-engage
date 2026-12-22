'use client';

import { useState } from 'react';
import { Copy } from 'lucide-react';
import {
  CRED_FIELD_DEFS,
  CRED_VALUE_MAX,
  fieldsOfSide,
  type CredentialValues,
  type CredSide,
} from '@/modules/accounts/credentials';

// The symmetric Gmail / Reddit credential editor, shared by the per-account
// card and the central vault's popup. Two columns, each in the fixed order
// provider → identity → password → 2FA email → 2FA key. The combobox fields
// (providers, 2FA emails) pick-or-type from `suggestions`. Each side carries a
// "Same as …" copy helper: tick the parallel fields and copy them across in one
// click, so a Reddit login that reuses the Gmail provider/password/2FA is a few
// ticks rather than retyping.

export type Suggestions = Record<string, string[]>;

const SIDE_LABEL: Record<CredSide, string> = { gmail: 'Gmail', reddit: 'Reddit', general: 'General' };

function CopyHelper({
  side,
  values,
  onApply,
}: {
  side: CredSide;
  values: CredentialValues;
  onApply: (pairs: [string, string][]) => void;
}) {
  const other: CredSide = side === 'gmail' ? 'reddit' : 'gmail';
  // Parallel fields on THIS side whose counterpart on the other side has a value.
  const options = fieldsOfSide(side)
    .filter((f) => f.parallel && String(values[f.parallel] ?? '').trim())
    .map((f) => ({ key: f.key, parallel: f.parallel as string, label: f.label }));
  const [picked, setPicked] = useState<Set<string>>(new Set());
  if (!options.length) return null;

  const toggle = (k: string) =>
    setPicked((p) => {
      const n = new Set(p);
      n.has(k) ? n.delete(k) : n.add(k);
      return n;
    });
  const apply = () => {
    const pairs = options.filter((o) => picked.has(o.key)).map((o) => [o.key, values[o.parallel]] as [string, string]);
    if (pairs.length) onApply(pairs);
    setPicked(new Set());
  };

  return (
    <div className="small" style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 6, marginBottom: 8 }}>
      <span className="text-dim">Same as {SIDE_LABEL[other]}:</span>
      {options.map((o) => (
        <label key={o.key} className="chip" style={{ cursor: 'pointer', opacity: picked.has(o.key) ? 1 : 0.6 }}>
          <input type="checkbox" checked={picked.has(o.key)} onChange={() => toggle(o.key)} style={{ marginRight: 4 }} />
          {o.label}
        </label>
      ))}
      <button type="button" className="btn btn-ghost btn-sm" onClick={apply} disabled={!picked.size}>
        <Copy size={12} /> Copy
      </button>
    </div>
  );
}

/** Pick-or-type box with our own dropdown (a <datalist> loses to Chrome's
 *  saved-password popup and hides entries that don't match the current text).
 *  Opens on focus with every past value; typing narrows it. */
function ComboInput({
  id,
  value,
  options,
  onChange,
}: {
  id: string;
  value: string;
  options: string[];
  onChange: (v: string) => void;
}) {
  const [open, setOpen] = useState(false);
  const [typed, setTyped] = useState(false);
  const q = value.trim().toLowerCase();
  const shown = typed && q ? options.filter((o) => o.toLowerCase().includes(q)) : options;
  return (
    <div style={{ position: 'relative' }}>
      <input
        id={id}
        name={id}
        type="text"
        autoComplete={`off-${id}`}
        data-1p-ignore
        data-lpignore="true"
        role="combobox"
        aria-expanded={open}
        aria-controls={`${id}-list`}
        value={value}
        onFocus={() => {
          setTyped(false);
          setOpen(true);
        }}
        onBlur={() => setOpen(false)}
        onChange={(e) => {
          setTyped(true);
          setOpen(true);
          onChange(e.target.value);
        }}
        onKeyDown={(e) => e.key === 'Escape' && setOpen(false)}
        style={{ width: '100%' }}
      />
      {open && shown.length > 0 && (
        <ul
          id={`${id}-list`}
          role="listbox"
          style={{
            position: 'absolute', zIndex: 70, left: 0, right: 0, top: 'calc(100% + 4px)', margin: 0, padding: 4,
            listStyle: 'none', background: 'var(--bg-elevated)', border: '1px solid var(--border)',
            borderRadius: 'var(--radius-sm)', boxShadow: 'var(--shadow-card-hover)', maxHeight: 220, overflowY: 'auto',
          }}
        >
          {shown.map((o) => (
            <li
              key={o}
              role="option"
              aria-selected={o === value}
              // mousedown, not click: it fires before the input's blur closes the list
              onMouseDown={(e) => {
                e.preventDefault();
                onChange(o);
                setOpen(false);
              }}
              style={{
                padding: '6px 10px', borderRadius: 'var(--radius-sm)', cursor: 'pointer',
                fontWeight: o === value ? 600 : 400,
              }}
              onMouseEnter={(e) => (e.currentTarget.style.background = 'var(--row-hover)')}
              onMouseLeave={(e) => (e.currentTarget.style.background = '')}
            >
              {o}
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

function SideColumn({
  side,
  values,
  reveal,
  suggestions,
  onChange,
  onApplyCopy,
  idPrefix,
}: {
  side: CredSide;
  values: CredentialValues;
  reveal: boolean;
  suggestions: Suggestions;
  onChange: (key: string, value: string) => void;
  onApplyCopy: (pairs: [string, string][]) => void;
  idPrefix: string;
}) {
  return (
    <div style={{ flex: '1 1 260px', minWidth: 240 }}>
      <h4 style={{ margin: '0 0 8px' }}>{SIDE_LABEL[side]}</h4>
      <CopyHelper side={side} values={values} onApply={onApplyCopy} />
      {fieldsOfSide(side).map((f) => {
        const opts = f.combobox ? suggestions[f.key] ?? [] : [];
        // Chrome's password manager ignores autocomplete="off" and pops saved
        // Reddit logins over any text box near a password box. Unknown tokens
        // ("off-<key>") and "new-password" stop it; the pick-list is our own.
        const ac = f.role === 'password' || f.role === 'twofaKey' ? 'new-password' : `off-${f.key}`;
        return (
          <div key={f.key} className="field" style={{ display: 'block', marginBottom: 10 }}>
            <label htmlFor={`${idPrefix}-${f.key}`} className="small text-dim">
              {f.label}
              {!f.secret && <span style={{ marginLeft: 6, opacity: 0.6 }}>(stored in the clear)</span>}
            </label>
            {f.combobox ? (
              <ComboInput
                id={`${idPrefix}-${f.key}`}
                value={String(values[f.key] ?? '')}
                options={opts}
                onChange={(v) => onChange(f.key, v)}
              />
            ) : (
              <input
                id={`${idPrefix}-${f.key}`}
                name={`${idPrefix}-${f.key}`}
                type={f.secret && !reveal ? 'password' : 'text'}
                autoComplete={ac}
                data-1p-ignore
                data-lpignore="true"
                value={values[f.key] ?? ''}
                onChange={(e) => onChange(f.key, e.target.value)}
                style={{ width: '100%' }}
              />
            )}
          </div>
        );
      })}
    </div>
  );
}

export default function CredentialForm({
  values,
  reveal,
  suggestions = {},
  onChange,
  idPrefix = 'cred',
}: {
  values: CredentialValues;
  reveal: boolean;
  suggestions?: Suggestions;
  onChange: (next: CredentialValues) => void;
  idPrefix?: string;
}) {
  const set = (key: string, value: string) => onChange({ ...values, [key]: value });
  const applyCopy = (pairs: [string, string][]) => {
    const next = { ...values };
    for (const [k, v] of pairs) next[k] = v;
    onChange(next);
  };
  return (
    <div>
      <div style={{ display: 'flex', flexWrap: 'wrap', gap: 20 }}>
        {(['gmail', 'reddit'] as CredSide[]).map((side) => (
          <SideColumn
            key={side}
            side={side}
            values={values}
            reveal={reveal}
            suggestions={suggestions}
            onChange={set}
            onApplyCopy={applyCopy}
            idPrefix={idPrefix}
          />
        ))}
      </div>
      {fieldsOfSide('general').map((f) => (
        <label key={f.key} className="field" style={{ display: 'block', marginTop: 4 }}>
          <span className="small text-dim">{f.label} (encrypted, only you can read it)</span>
          {f.secret && !reveal && String(values[f.key] ?? '') ? (
            <div
              className="text-dim small"
              style={{ border: '1px solid var(--border)', borderRadius: 'var(--radius-sm)', padding: '8px 12px' }}
            >
              ●●●●●● hidden. Click “Show values” to read or edit it.
            </div>
          ) : (
            <textarea
              rows={4}
              maxLength={CRED_VALUE_MAX}
              placeholder="Anything worth remembering about this account"
              value={values[f.key] ?? ''}
              onChange={(e) => set(f.key, e.target.value)}
              style={{ width: '100%', height: 'auto', minHeight: 90, padding: '8px 12px', resize: 'vertical' }}
            />
          )}
        </label>
      ))}
    </div>
  );
}

/** Build combobox suggestions (providers, 2FA emails) from a set of revealed
 *  field maps — distinct non-empty values per combobox field. */
export function buildSuggestions(rows: CredentialValues[]): Suggestions {
  const out: Suggestions = {};
  for (const f of CRED_FIELD_DEFS) {
    if (!f.combobox) continue;
    const seen = new Set<string>();
    for (const r of rows) {
      const v = String(r[f.key] ?? '').trim();
      if (v) seen.add(v);
    }
    out[f.key] = [...seen].sort();
  }
  return out;
}

/** Union a server-provided suggestion set (pooled across all accounts) with the
 *  values present in `rows` (e.g. what is being typed right now), so a just-typed
 *  value shows in its own list immediately. */
export function mergeSuggestions(base: Suggestions, rows: CredentialValues[]): Suggestions {
  const extra = buildSuggestions(rows);
  const out: Suggestions = {};
  for (const f of CRED_FIELD_DEFS) {
    if (!f.combobox) continue;
    out[f.key] = [...new Set([...(base[f.key] ?? []), ...(extra[f.key] ?? [])])].sort();
  }
  return out;
}
