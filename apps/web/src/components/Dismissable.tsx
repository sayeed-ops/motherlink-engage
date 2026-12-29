'use client';

import { useCallback, useEffect, useState } from 'react';
import { X } from 'lucide-react';

// Banners a person can close. What was closed is remembered in this browser by
// the ids of the items the banner was about, so a banner comes back on its own
// when something NEW appears, and stays away for what was already seen.

const KEEP = 300;

export function useDismissed(storageKey: string) {
  const [ids, setIds] = useState<Set<string>>(() => new Set());
  useEffect(() => {
    try {
      setIds(new Set(JSON.parse(localStorage.getItem(storageKey) || '[]') as string[]));
    } catch {
      /* nothing remembered */
    }
  }, [storageKey]);
  const dismiss = useCallback(
    (more: string[]) => {
      setIds((prev) => {
        const next = new Set(prev);
        for (const id of more) next.add(id);
        try {
          localStorage.setItem(storageKey, JSON.stringify([...next].slice(-KEEP)));
        } catch {
          /* storage full or blocked: closed for this visit only */
        }
        return next;
      });
    },
    [storageKey],
  );
  const isDismissed = useCallback((id: string) => ids.has(id), [ids]);
  return { isDismissed, dismiss };
}

export function CloseButton({ onClick, label = 'Close' }: { onClick: () => void; label?: string }) {
  return (
    <button
      type="button"
      aria-label={label}
      title={label}
      onClick={(e) => {
        e.preventDefault();
        e.stopPropagation();
        onClick();
      }}
      style={{
        marginLeft: 'auto',
        background: 'none',
        border: 'none',
        padding: 2,
        cursor: 'pointer',
        color: 'inherit',
        opacity: 0.7,
        display: 'inline-flex',
        alignItems: 'center',
        flexShrink: 0,
      }}
    >
      <X size={14} />
    </button>
  );
}
