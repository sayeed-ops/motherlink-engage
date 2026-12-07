'use client';

import { useCallback, useEffect, useState } from 'react';
import { RefreshCw, TriangleAlert } from 'lucide-react';
import { apiGet } from '@/lib/api';
import type { JoinProblem } from '@/app/api/join-problems/route';

/** Plain words for the agent's join outcomes. */
const REASON: Record<string, string> = {
  unconfirmed: 'Clicked Join, but Reddit did not show it as joined',
  'community-rejected': 'Refused by the community check',
  'community-unreadable': 'Community page could not be read',
  'no-button': 'No Join button on the page',
  'wrong-page': 'Was not on the community’s page',
  'click-missed': 'The click did not land',
  'state-unknown': 'Could not tell whether it was already joined, so did not click',
  'no-subreddit': 'No community given',
};

/** Every failed join across all accounts, newest first. */
export default function JoinProblems() {
  const [problems, setProblems] = useState<JoinProblem[] | null>(null);
  const [showResolved, setShowResolved] = useState(false);
  const load = useCallback(async () => {
    try {
      setProblems((await apiGet<{ problems: JoinProblem[] }>('/api/join-problems?days=7')).problems);
    } catch {
      setProblems([]);
    }
  }, []);
  useEffect(() => {
    const t = setTimeout(load, 0);
    return () => clearTimeout(t);
  }, [load]);

  if (!problems) return null;
  const open = problems.filter((p) => !p.resolved);
  const shown = showResolved ? problems : open;
  return (
    <section className="card">
      <div className="card-head">
        <h3 style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
          <TriangleAlert size={14} /> Joins that did not happen — last 7 days ({open.length} still not joined)
        </h3>
        <div style={{ display: 'flex', gap: 6 }}>
          {problems.length > open.length && (
            <button className="btn btn-ghost btn-sm" onClick={() => setShowResolved((v) => !v)}>
              {showResolved ? 'Hide' : 'Show'} {problems.length - open.length} joined later
            </button>
          )}
          <button className="btn btn-ghost btn-sm btn-icon" onClick={load} aria-label="Refresh">
            <RefreshCw size={14} />
          </button>
        </div>
      </div>
      {shown.length === 0 ? (
        <p className="text-dim small" style={{ margin: 0 }}>None. Every join attempt worked.</p>
      ) : (
        <table className="table small" style={{ width: '100%' }}>
          <thead>
            <tr>
              <th align="left">When</th>
              <th align="left">Account</th>
              <th align="left">Community</th>
              <th align="left">What happened</th>
            </tr>
          </thead>
          <tbody>
            {shown.map((p, i) => (
              <tr key={`${p.accountId}-${p.atMs}-${i}`} style={p.resolved ? { opacity: 0.55 } : undefined}>
                <td>{new Date(p.atMs).toLocaleString(undefined, { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' })}</td>
                <td>
                  <a href={`/accounts/${p.accountId}/warmup`}>{p.label || p.username}</a>
                </td>
                <td>{p.subreddit ? `r/${p.subreddit}` : '—'}</td>
                <td>
                  {REASON[p.reason] ?? p.reason}
                  {p.detail && <span className="text-dim"> — {p.detail}</span>}
                  {p.resolved && <span className="text-dim"> (joined since)</span>}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </section>
  );
}
