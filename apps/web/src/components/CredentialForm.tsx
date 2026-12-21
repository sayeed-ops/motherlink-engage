'use client';

import { useState } from 'react';
import { Copy } from 'lucide-react';
import {
  CRED_FIELD_DEFS,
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

const SIDE_LABEL: Record<CredSide, string> = { gmail: 'Gmail', reddit: 'Reddit' };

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
        const listId = f.combobox ? `${idPrefix}-${f.key}-list` : undefined;
        const opts = f.combobox ? suggestions[f.key] ?? [] : [];
        return (
          <label key={f.key} className="field" style={{ display: 'block', marginBottom: 10 }}>
            <span className="small text-dim">
              {f.label}
              {!f.secret && <span style={{ marginLeft: 6, opacity: 0.6 }}>(stored in the clear)</span>}
            </span>
            <input
              type={f.secret && !reveal ? 'password' : 'text'}
              autoComplete="off"
              list={listId}
              value={values[f.key] ?? ''}
              onChange={(e) => onChange(f.key, e.target.value)}
              style={{ width: '100%' }}
            />
            {listId && (
              <datalist id={listId}>
                {opts.map((o) => (
                  <option key={o} value={o} />
                ))}
              </datalist>
            )}
          </label>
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
