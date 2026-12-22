'use client';

import { useCallback, useEffect, useState } from 'react';
import { ArrowDown, ArrowUp, CheckSquare, Loader2, Plus, Settings2, Tag, Trash2, X } from 'lucide-react';
import { apiFetch, apiGet, apiPatch, apiPost, ApiError } from '@/lib/api';
import {
  CATEGORY_COLORS,
  CATEGORY_NAME_MAX,
  CATEGORY_SWATCH,
  UNCATEGORISED,
  type AccountCategory,
  type CategoryColor,
} from '@/modules/accounts/categories';

// Account categories on the Accounts page: the filter chips, the bulk-label bar
// for selected accounts, the manage dialog and the per-card badges.

const errText = (e: unknown) => (e instanceof ApiError || e instanceof Error ? e.message : 'Something went wrong.');

export function useAccountCategories() {
  const [categories, setCategories] = useState<AccountCategory[]>([]);
  const [error, setError] = useState<string | null>(null);
  const reload = useCallback(async () => {
    try {
      const r = await apiGet<{ categories: AccountCategory[] }>('/api/accounts/categories');
      setCategories(r.categories);
      setError(null);
    } catch (e) {
      setError(errText(e));
    }
  }, []);
  useEffect(() => {
    let live = true;
    apiGet<{ categories: AccountCategory[] }>('/api/accounts/categories')
      .then((r) => live && setCategories(r.categories))
      .catch((e) => live && setError(errText(e)));
    return () => {
      live = false;
    };
  }, []);
  return { categories, reload, error };
}

function Swatch({ color, size = 9 }: { color: CategoryColor; size?: number }) {
  return (
    <span
      aria-hidden
      style={{ width: size, height: size, borderRadius: 999, background: CATEGORY_SWATCH[color].fg, display: 'inline-block', flex: 'none' }}
    />
  );
}

export function CategoryBadges({ ids, categories }: { ids: string[]; categories: AccountCategory[] }) {
  const mine = categories.filter((c) => ids.includes(c.categoryId));
  if (!mine.length) return null;
  return (
    <div className="row" style={{ flexWrap: 'wrap', gap: 4, marginTop: 6 }}>
      {mine.map((c) => (
        <span
          key={c.categoryId}
          className="small"
          style={{
            color: CATEGORY_SWATCH[c.color].fg,
            background: CATEGORY_SWATCH[c.color].bg,
            borderRadius: 999,
            padding: '1px 8px',
            fontWeight: 500,
            fontSize: 11.5,
          }}
        >
          {c.name}
        </span>
      ))}
    </div>
  );
}

/** Filter chips: pick any number; an account shows if it is in ANY picked category. */
export function CategoryFilterBar({
  categories,
  counts,
  uncategorised,
  filter,
  onFilter,
  canManage,
  onManage,
  selecting,
  onToggleSelect,
}: {
  categories: AccountCategory[];
  counts: Map<string, number>;
  uncategorised: number;
  filter: string[];
  onFilter: (f: string[]) => void;
  canManage: boolean;
  onManage: () => void;
  selecting: boolean;
  onToggleSelect: () => void;
}) {
  const toggle = (id: string) => onFilter(filter.includes(id) ? filter.filter((f) => f !== id) : [...filter, id]);
  return (
    <div className="row" style={{ flexWrap: 'wrap', gap: 6, alignItems: 'center' }}>
      <span className="text-dim small" style={{ display: 'inline-flex', alignItems: 'center', gap: 4 }}>
        <Tag size={13} /> Categories:
      </span>
      <button className={`chip-tab ${filter.length === 0 ? 'active' : ''}`} onClick={() => onFilter([])}>
        All
      </button>
      {categories.map((c) => (
        <button
          key={c.categoryId}
          className={`chip-tab ${filter.includes(c.categoryId) ? 'active' : ''}`}
          onClick={() => toggle(c.categoryId)}
        >
          <Swatch color={c.color} />
          {c.name}
          <span className="chip-count">{counts.get(c.categoryId) ?? 0}</span>
        </button>
      ))}
      <button className={`chip-tab ${filter.includes(UNCATEGORISED) ? 'active' : ''}`} onClick={() => toggle(UNCATEGORISED)}>
        No category
        <span className="chip-count">{uncategorised}</span>
      </button>
      {canManage && (
        <>
          <button className="btn btn-ghost btn-sm" onClick={onManage}>
            <Settings2 size={13} /> Manage categories
          </button>
          <button className={`btn btn-sm ${selecting ? 'btn-primary' : 'btn-secondary'}`} onClick={onToggleSelect}>
            <CheckSquare size={13} /> {selecting ? 'Done selecting' : 'Select accounts'}
          </button>
        </>
      )}
    </div>
  );
}

/** Shown while selecting: label the picked accounts in one go. */
export function BulkCategoryBar({
  categories,
  selected,
  shownIds,
  onSelect,
  onCreated,
}: {
  categories: AccountCategory[];
  selected: Set<string>;
  shownIds: string[];
  onSelect: (s: Set<string>) => void;
  onCreated: () => Promise<void>;
}) {
  const NEW = '__new';
  const [target, setTarget] = useState('');
  const [newName, setNewName] = useState('');
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);
  const allShown = shownIds.length > 0 && shownIds.every((id) => selected.has(id));

  async function run(action: 'add' | 'remove') {
    setMsg(null);
    if (!selected.size) return setMsg({ ok: false, text: 'Tick at least one account first.' });
    setBusy(true);
    try {
      let id = target;
      let name = categories.find((c) => c.categoryId === id)?.name ?? '';
      if (target === NEW) {
        if (!newName.trim()) throw new Error('Type a name for the new category.');
        const r = await apiPost<{ category: AccountCategory }>('/api/accounts/categories', { name: newName });
        id = r.category.categoryId;
        name = r.category.name;
        await onCreated();
        setTarget(id);
        setNewName('');
      }
      if (!id) throw new Error('Pick a category.');
      const r = await apiPost<{ updated: number }>(`/api/accounts/categories/${id}/members`, {
        accountIds: [...selected],
        action,
      });
      setMsg({ ok: true, text: `${r.updated} account(s) ${action === 'add' ? 'added to' : 'removed from'} “${name}”.` });
    } catch (e) {
      setMsg({ ok: false, text: errText(e) });
    } finally {
      setBusy(false);
    }
  }

  return (
    <section className="card" style={{ padding: '10px 14px' }}>
      <div className="row" style={{ flexWrap: 'wrap', gap: 8, alignItems: 'center' }}>
        <strong className="small">{selected.size} selected</strong>
        <button
          className="btn btn-ghost btn-sm"
          onClick={() => onSelect(allShown ? new Set([...selected].filter((id) => !shownIds.includes(id))) : new Set([...selected, ...shownIds]))}
        >
          {allShown ? 'Unselect shown' : `Select all shown (${shownIds.length})`}
        </button>
        {selected.size > 0 && (
          <button className="btn btn-ghost btn-sm" onClick={() => onSelect(new Set())}>
            Clear
          </button>
        )}
        <span style={{ flex: 1 }} />
        <select className="input" style={{ width: 'auto', minWidth: 170 }} value={target} onChange={(e) => setTarget(e.target.value)}>
          <option value="">Pick a category…</option>
          {categories.map((c) => (
            <option key={c.categoryId} value={c.categoryId}>
              {c.name}
            </option>
          ))}
          <option value={NEW}>+ New category…</option>
        </select>
        {target === NEW && (
          <input
            className="input"
            style={{ width: 170 }}
            placeholder="New category name"
            maxLength={CATEGORY_NAME_MAX}
            value={newName}
            onChange={(e) => setNewName(e.target.value)}
          />
        )}
        <button className="btn btn-primary btn-sm" disabled={busy} onClick={() => run('add')}>
          {busy ? <Loader2 size={13} className="spin" /> : <Plus size={13} />} Add to category
        </button>
        <button className="btn btn-secondary btn-sm" disabled={busy || target === NEW} onClick={() => run('remove')}>
          <X size={13} /> Remove from category
        </button>
      </div>
      {msg && <p className={`small ${msg.ok ? 'text-success' : 'text-error'}`} style={{ margin: '8px 0 0' }}>{msg.text}</p>}
    </section>
  );
}

/** Add, rename, recolour, reorder and delete categories. */
export function ManageCategoriesDialog({
  categories,
  counts,
  onChanged,
  onClose,
}: {
  categories: AccountCategory[];
  counts: Map<string, number>;
  onChanged: () => Promise<void>;
  onClose: () => void;
}) {
  const [newName, setNewName] = useState('');
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [names, setNames] = useState<Record<string, string>>({});

  async function act(key: string, fn: () => Promise<unknown>) {
    setBusy(key);
    setError(null);
    try {
      await fn();
      await onChanged();
    } catch (e) {
      setError(errText(e));
    } finally {
      setBusy(null);
    }
  }

  const add = () =>
    act('new', async () => {
      await apiPost('/api/accounts/categories', { name: newName });
      setNewName('');
    });

  return (
    <>
      <div onClick={onClose} style={{ position: 'fixed', inset: 0, background: 'rgba(0,0,0,0.45)', zIndex: 60 }} />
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
          width: 'min(620px, 94vw)',
          maxHeight: '88vh',
          overflowY: 'auto',
        }}
      >
        <div className="card-head">
          <h3>Account categories</h3>
          <button className="btn btn-ghost btn-sm btn-icon" onClick={onClose} aria-label="Close">
            <X size={14} />
          </button>
        </div>
        <p className="text-dim small" style={{ marginTop: 0 }}>
          Use categories for levels or any grouping. An account can be in more than one. The order here is the order of the
          filter chips.
        </p>

        <div className="row" style={{ gap: 8, marginBottom: 14 }}>
          <input
            className="input"
            placeholder="New category, e.g. Level 1"
            maxLength={CATEGORY_NAME_MAX}
            value={newName}
            onChange={(e) => setNewName(e.target.value)}
            onKeyDown={(e) => e.key === 'Enter' && newName.trim() && add()}
          />
          <button className="btn btn-primary btn-sm" disabled={!newName.trim() || busy !== null} onClick={add}>
            {busy === 'new' ? <Loader2 size={13} className="spin" /> : <Plus size={13} />} Add
          </button>
        </div>

        {categories.length === 0 && <p className="text-dim small">No categories yet.</p>}

        <div style={{ display: 'grid', gap: 8 }}>
          {categories.map((c, i) => {
            const name = names[c.categoryId] ?? c.name;
            const dirty = name.trim() !== c.name;
            const n = counts.get(c.categoryId) ?? 0;
            return (
              <div key={c.categoryId} className="row" style={{ gap: 6, alignItems: 'center', flexWrap: 'wrap' }}>
                <div style={{ display: 'flex', flexDirection: 'column' }}>
                  <button
                    className="btn btn-ghost btn-sm btn-icon"
                    disabled={i === 0 || busy !== null}
                    aria-label="Move up"
                    onClick={() => act(c.categoryId, () => apiPatch(`/api/accounts/categories/${c.categoryId}`, { move: 'up' }))}
                    style={{ padding: 1, height: 16 }}
                  >
                    <ArrowUp size={12} />
                  </button>
                  <button
                    className="btn btn-ghost btn-sm btn-icon"
                    disabled={i === categories.length - 1 || busy !== null}
                    aria-label="Move down"
                    onClick={() => act(c.categoryId, () => apiPatch(`/api/accounts/categories/${c.categoryId}`, { move: 'down' }))}
                    style={{ padding: 1, height: 16 }}
                  >
                    <ArrowDown size={12} />
                  </button>
                </div>
                <input
                  className="input"
                  style={{ flex: 1, minWidth: 140 }}
                  value={name}
                  maxLength={CATEGORY_NAME_MAX}
                  onChange={(e) => setNames({ ...names, [c.categoryId]: e.target.value })}
                />
                {dirty && (
                  <button
                    className="btn btn-secondary btn-sm"
                    disabled={busy !== null}
                    onClick={() =>
                      act(c.categoryId, async () => {
                        await apiPatch(`/api/accounts/categories/${c.categoryId}`, { name });
                        setNames((m) => {
                          const { [c.categoryId]: _drop, ...rest } = m;
                          void _drop;
                          return rest;
                        });
                      })
                    }
                  >
                    Rename
                  </button>
                )}
                <div className="row" style={{ gap: 3 }}>
                  {CATEGORY_COLORS.map((col) => (
                    <button
                      key={col}
                      aria-label={col}
                      title={col}
                      disabled={busy !== null}
                      onClick={() => col !== c.color && act(c.categoryId, () => apiPatch(`/api/accounts/categories/${c.categoryId}`, { color: col }))}
                      style={{
                        width: 16,
                        height: 16,
                        borderRadius: 999,
                        border: col === c.color ? '2px solid var(--text-main)' : '2px solid transparent',
                        background: CATEGORY_SWATCH[col].fg,
                        cursor: 'pointer',
                        padding: 0,
                      }}
                    />
                  ))}
                </div>
                <span className="text-dim small" style={{ minWidth: 70, textAlign: 'right' }}>
                  {n} account{n === 1 ? '' : 's'}
                </span>
                <button
                  className="btn btn-ghost btn-sm btn-icon"
                  aria-label={`Delete ${c.name}`}
                  disabled={busy !== null}
                  onClick={() => {
                    if (!window.confirm(`Delete “${c.name}”? ${n ? `It comes off ${n} account(s); the accounts themselves stay.` : ''}`)) return;
                    act(c.categoryId, () => apiFetch(`/api/accounts/categories/${c.categoryId}`, { method: 'DELETE' }));
                  }}
                >
                  {busy === c.categoryId ? <Loader2 size={13} className="spin" /> : <Trash2 size={13} />}
                </button>
              </div>
            );
          })}
        </div>
        {error && <p className="text-error small" style={{ marginTop: 10 }}>{error}</p>}
      </div>
    </>
  );
}
