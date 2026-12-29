'use client';

import { useCallback, useEffect, useState } from 'react';
import Link from 'next/link';
import { apiGet, apiPost, ApiError } from '@/lib/api';
import { HOLD_REASON_LABEL, holdNeed, ruleLabel, type CommunityRule, type HoldReason } from '@/modules/reddit/commentHolds';
import type { AccountHolds, HoldRow } from '@/server/commentHolds';
import { CloseButton, useDismissed } from '@/components/Dismissable';

// Comment holds in the UI (server/commentHolds.ts): marking a comment "Removed
// by mods", the holds on an account's Autopilot tab, the karma typed in by a
// person, and the reminders when a check is due. Nothing here reads Reddit.

export interface HoldsReport {
  accounts: AccountHolds[];
  rules: Record<string, CommunityRule>;
  every: number;
}

const shortDate = (ms: number) => new Date(ms).toLocaleDateString('en-GB', { day: 'numeric', month: 'short' });
export const autopilotTabHref = (accountId: string) => `/accounts/${accountId}/warmup?tab=autopilot`;

/** The holds of every account (no id) or one. `null` while loading; failures
 *  leave it null — the reminders are a help, never a blocker. */
export function useHoldsReport(accountId?: string): { report: HoldsReport | null; reload: () => Promise<void> } {
  const [report, setReport] = useState<HoldsReport | null>(null);
  const reload = useCallback(async () => {
    try {
      setReport(await apiGet<HoldsReport>(`/api/comment-holds${accountId ? `?accountId=${encodeURIComponent(accountId)}` : ''}`));
    } catch {
      /* not shown */
    }
  }, [accountId]);
  useEffect(() => {
    const t = setTimeout(reload, 0);
    return () => clearTimeout(t);
  }, [reload]);
  return { report, reload };
}

/** Checks due across the accounts: [account, its due holds]. */
export function dueChecks(report: HoldsReport | null): { account: AccountHolds; holds: HoldRow[] }[] {
  return (report?.accounts ?? []).map((account) => ({ account, holds: account.holds.filter((h) => h.due) })).filter((x) => x.holds.length > 0);
}

// ---- Activity: "Removed by mods" on a posted comment ----

interface Candidate {
  accountId: string;
  label: string;
  karma: { comment: number; atMs: number } | null;
  commentsThere: boolean;
  onList: boolean;
}

export function RemovedByModsForm({
  jobId,
  accountId,
  subreddit,
  accountLabel,
  onSaved,
  onCancel,
}: {
  jobId: string;
  accountId: string;
  subreddit: string;
  accountLabel: string;
  onSaved: (reason: HoldReason) => void;
  onCancel: () => void;
}) {
  const [reason, setReason] = useState<HoldReason>('karma');
  const [karma, setKarma] = useState('1');
  const [age, setAge] = useState('30');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // The other accounts: ticked = hold too; unticked = already meets the rule.
  const [others, setOthers] = useState<Candidate[] | null>(null);
  const [ticked, setTicked] = useState<Set<string>>(new Set());
  useEffect(() => {
    let live = true;
    apiGet<{ candidates: Candidate[] }>(`/api/comment-holds?candidates=${encodeURIComponent(subreddit)}&exclude=${encodeURIComponent(accountId)}`)
      .then(({ candidates }) => {
        if (!live) return;
        setOthers(candidates);
        // Ticked unless karma typed in already meets the usual 1.
        setTicked(new Set(candidates.filter((c) => !(c.karma && c.karma.comment >= 1)).map((c) => c.accountId)));
      })
      .catch(() => live && setOthers([]));
    return () => {
      live = false;
    };
  }, [subreddit, accountId]);
  const toggle = (id: string) =>
    setTicked((t) => {
      const next = new Set(t);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });

  async function save() {
    setBusy(true);
    setError(null);
    try {
      await apiPost('/api/comment-holds', {
        action: 'removed',
        jobId,
        reason,
        minCommentKarma: Number(karma),
        minAgeDays: Number(age),
        holdAccountIds: (others ?? []).filter((c) => ticked.has(c.accountId)).map((c) => c.accountId),
        clearAccountIds: (others ?? []).filter((c) => !ticked.has(c.accountId)).map((c) => c.accountId),
      });
      onSaved(reason);
    } catch (e) {
      setError(e instanceof ApiError ? e.message : 'Could not save.');
    } finally {
      setBusy(false);
    }
  }

  const num = (value: string, set: (v: string) => void) => (
    <input type="number" min={1} value={value} onChange={(e) => set(e.target.value)} style={{ width: 70, margin: '0 4px' }} />
  );

  return (
    <div className="bordered small stack" style={{ gap: 8 }}>
      <strong>
        Comment removed in r/{subreddit} — what was the reason?
      </strong>
      <label className="row" style={{ gap: 6 }}>
        <input type="radio" checked={reason === 'karma'} onChange={() => setReason('karma')} />
        {HOLD_REASON_LABEL.karma} — needs at least {num(karma, setKarma)} comment karma
      </label>
      <label className="row" style={{ gap: 6 }}>
        <input type="radio" checked={reason === 'age'} onChange={() => setReason('age')} />
        {HOLD_REASON_LABEL.age} — needs an account older than {num(age, setAge)} days
      </label>
      <label className="row" style={{ gap: 6 }}>
        <input type="radio" checked={reason === 'other'} onChange={() => setReason('other')} />
        {HOLD_REASON_LABEL.other}
      </label>
      <div className="stack" style={{ gap: 4 }}>
        <div className="row" style={{ gap: 8, alignItems: 'center', flexWrap: 'wrap' }}>
          <strong>Which other accounts should stop commenting in r/{subreddit} too?</strong>
          {others && others.length > 0 && (
            <>
              <button type="button" className="btn btn-ghost btn-sm" onClick={() => setTicked(new Set(others.map((c) => c.accountId)))}>
                All
              </button>
              <button type="button" className="btn btn-ghost btn-sm" onClick={() => setTicked(new Set())}>
                None
              </button>
            </>
          )}
        </div>
        <span className="text-dim">
          {accountLabel} is always held.{' '}
          {reason === 'other'
            ? 'Unticked accounts carry on as before.'
            : `Unticked accounts are marked as already having enough, and keep commenting there. Accounts added later are held by the rule until their karma is entered.`}
        </span>
        {!others ? (
          <span className="text-faint">Loading the accounts…</span>
        ) : (
          <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(260px, 1fr))', gap: 4 }}>
            {others.map((c) => (
              <label key={c.accountId} className="row" style={{ gap: 6, cursor: 'pointer' }}>
                <input type="checkbox" checked={ticked.has(c.accountId)} onChange={() => toggle(c.accountId)} />
                <span>
                  {c.label}
                  <span className="text-faint">
                    {' · '}
                    {c.commentsThere ? 'comments there' : c.onList ? 'browses there' : 'not on its list'}
                    {c.karma ? ` · karma ${c.karma.comment} (${shortDate(c.karma.atMs)})` : ''}
                  </span>
                </span>
              </label>
            ))}
          </div>
        )}
      </div>
      <p className="text-faint" style={{ margin: 0 }}>
        The account keeps browsing and upvoting r/{subreddit}; only comments there stop, from the autopilot, “Look for a
        comment” and project replies.
      </p>
      {error && <p className="text-error">{error}</p>}
      <div className="row" style={{ gap: 8 }}>
        <button className="btn btn-primary btn-sm" disabled={busy || !others} onClick={save}>
          {busy ? 'Saving…' : 'Save'}
        </button>
        <button className="btn btn-ghost btn-sm" disabled={busy} onClick={onCancel}>
          Cancel
        </button>
      </div>
    </div>
  );
}

// ---- Karma typed in by a person ----

export function KarmaForm({ accountId, label, onSaved }: { accountId: string; label: string; onSaved: (note: string) => void }) {
  const [value, setValue] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function save() {
    setBusy(true);
    setError(null);
    try {
      const r = await apiPost<{ lifted: string[]; still: { subreddit: string; minCommentKarma: number }[] }>('/api/comment-holds', {
        action: 'karma',
        accountId,
        comment: value.trim() === '' ? '' : Number(value),
      });
      const still = r.still.filter((h) => h.minCommentKarma > 0);
      const parts = [
        r.lifted.length ? `✅ Comments allowed again in ${r.lifted.map((n) => `r/${n}`).join(', ')}.` : '',
        still.length ? `Still ${value}, ${still.map((h) => `r/${h.subreddit} needs ${h.minCommentKarma}`).join(', ')} — checking again after more comments elsewhere.` : '',
      ].filter(Boolean);
      onSaved(parts.join(' ') || 'Karma saved.');
      setValue('');
    } catch (e) {
      setError(e instanceof ApiError ? e.message : 'Could not save.');
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="bordered small stack" style={{ gap: 6 }}>
      <strong>{label} — what is its comment karma now?</strong>
      <span className="text-dim">Open its profile in AdsPower, go to its Reddit profile, and hover the karma total (or the About tab).</span>
      <div className="row" style={{ gap: 8, alignItems: 'center' }}>
        <label className="row" style={{ gap: 6 }}>
          Comment karma
          <input type="number" value={value} onChange={(e) => setValue(e.target.value)} style={{ width: 90 }} autoFocus />
        </label>
        <button className="btn btn-primary btn-sm" disabled={busy || value.trim() === ''} onClick={save}>
          {busy ? 'Saving…' : 'Save'}
        </button>
      </div>
      {error && <p className="text-error" style={{ margin: 0 }}>{error}</p>}
    </div>
  );
}

// ---- The account's Autopilot tab ----

function Progress({ posted, every }: { posted: number; every: number }) {
  const n = Math.min(posted, every);
  return (
    <span title={`${posted} comment(s) posted in other subreddits since the hold started or was last checked`}>
      <span style={{ letterSpacing: 1 }}>{'▓'.repeat(n)}{'░'.repeat(Math.max(0, every - n))}</span> {n} of {every} comments elsewhere
    </span>
  );
}

export function CommentHoldsCard({ accountId, label, canManage }: { accountId: string; label: string; canManage: boolean }) {
  const { report, reload } = useHoldsReport(accountId);
  const [checking, setChecking] = useState(false);
  const [note, setNote] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  if (!report) return null;
  const mine = report.accounts.find((a) => a.accountId === accountId);
  const holds = mine?.holds ?? [];
  const karma = mine?.karma ?? null;

  async function decide(subreddit: string, action: 'allow' | 'wait' | 'clear') {
    setBusy(true);
    setError(null);
    try {
      await apiPost('/api/comment-holds', { action, accountId, subreddit });
      setNote(action !== 'wait' ? `Comments allowed again in r/${subreddit}.` : `r/${subreddit} stays on hold — asking again after ${report!.every} more comments elsewhere.`);
      await reload();
    } catch (e) {
      setError(e instanceof ApiError ? e.message : 'Could not save.');
    } finally {
      setBusy(false);
    }
  }

  return (
    <section className="card">
      <div className="card-head">
        <div>
          <h3>Comment holds</h3>
          <p className="text-dim small" style={{ margin: '4px 0 0' }}>
            Subreddits this account must not comment in yet, after a comment was removed by the moderators. It still
            browses and upvotes there. Karma is only what someone typed in here — Engage never reads the profile for it.
          </p>
        </div>
        {canManage && !checking && (
          <button className="btn btn-secondary btn-sm" onClick={() => setChecking(true)}>
            Enter karma
          </button>
        )}
      </div>
      <p className="small" style={{ margin: '0 0 8px' }}>
        Comment karma (typed in): {karma ? <strong>{karma.comment}</strong> : <span className="text-dim">never entered</span>}
        {karma && <span className="text-faint"> · on {shortDate(karma.atMs)}</span>}
      </p>
      {holds.length === 0 ? (
        <p className="text-dim small" style={{ margin: 0 }}>
          No holds. Mark a comment &ldquo;Removed by mods&rdquo; in Activity to start one.
        </p>
      ) : (
        <table className="table small">
          <tbody>
            {holds.map((h) => (
              <tr key={h.subreddit}>
                <td>
                  <strong>r/{h.subreddit}</strong>
                  {!h.removedHere && <div className="text-faint">rule for all accounts</div>}
                </td>
                <td>{holdNeed(h)}</td>
                <td>
                  {h.checkable ? (
                    <Progress posted={h.posted} every={h.every} />
                  ) : h.liftsAtMs ? (
                    <span className="text-dim">lifts by itself on {shortDate(h.liftsAtMs)}</span>
                  ) : null}
                </td>
                <td style={{ textAlign: 'right', whiteSpace: 'nowrap' }}>
                  {h.due && <span className="badge badge-warning" style={{ marginRight: 6 }}>check due</span>}
                  {canManage && h.other && (
                    <>
                      <button className="btn btn-secondary btn-sm" disabled={busy} onClick={() => decide(h.subreddit, 'allow')}>
                        Allow again
                      </button>{' '}
                      <button className="btn btn-ghost btn-sm" disabled={busy} onClick={() => decide(h.subreddit, 'wait')}>
                        Not yet
                      </button>
                    </>
                  )}
                  {canManage && h.minCommentKarma > 0 && !checking && (
                    <button className="btn btn-ghost btn-sm" onClick={() => setChecking(true)}>
                      Check now
                    </button>
                  )}
                  {canManage && !h.other && (h.minCommentKarma > 0 || h.minAgeDays > 0) && (
                    <button
                      className="btn btn-ghost btn-sm"
                      disabled={busy}
                      onClick={() => decide(h.subreddit, 'clear')}
                      title="You know it already meets this without typing a number"
                    >
                      Has enough
                    </button>
                  )}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
      {checking && (
        <div style={{ marginTop: 8 }}>
          <KarmaForm
            accountId={accountId}
            label={label}
            onSaved={(n) => {
              setNote(n);
              setChecking(false);
              void reload();
            }}
          />
          <button className="btn btn-ghost btn-sm" style={{ marginTop: 4 }} onClick={() => setChecking(false)}>
            Cancel
          </button>
        </div>
      )}
      {note && <p className="text-dim small" style={{ margin: '8px 0 0' }}>{note}</p>}
      {error && <p className="text-error small">{error}</p>}
    </section>
  );
}

// ---- Reminders ----

/** The line at the top of Activity: checks due, each linking to its tab. */
export function HoldsDueNotice({ accountId }: { accountId?: string }) {
  const { report } = useHoldsReport(accountId);
  const closed = useDismissed('activity:closed-holds');
  const due = dueChecks(report)
    .map((d) => ({ ...d, holds: d.holds.filter((h) => !closed.isDismissed(`${d.account.accountId}:${h.subreddit}`)) }))
    .filter((d) => d.holds.length);
  if (!due.length) return null;
  const n = due.reduce((s, d) => s + d.holds.length, 0);
  return (
    <div className="bordered small row" style={{ gap: 6, alignItems: 'center', borderColor: 'var(--warning, #d97706)', flexWrap: 'wrap' }}>
      <strong className="text-warning">
        {n} karma check{n === 1 ? '' : 's'} due:
      </strong>
      {due.map(({ account, holds }, i) => (
        <span key={account.accountId}>
          <Link href={autopilotTabHref(account.accountId)}>{account.label}</Link> ({holds.map((h) => `r/${h.subreddit}`).join(', ')})
          {i < due.length - 1 ? ',' : ''}
        </span>
      ))}
      <CloseButton onClick={() => closed.dismiss(due.flatMap((d) => d.holds.map((h) => `${d.account.accountId}:${h.subreddit}`)))} />
    </div>
  );
}

/** The rule badge beside a subreddit in lists, e.g. "🔒 needs 1 comment karma". */
export function RuleBadge({ rule }: { rule: CommunityRule | undefined }) {
  if (!rule) return null;
  return (
    <span className="badge badge-warning" style={{ marginLeft: 6 }} title={`Recorded by ${rule.setBy || 'someone'} on ${shortDate(rule.setAtMs)} after a removal by the moderators. Accounts below it do not comment here.`}>
      🔒 {ruleLabel(rule)}
    </span>
  );
}

/** Rules for every account, on Settings → Autopilot, with a way to take one away. */
export function CommunityRulesList({ canEdit }: { canEdit: boolean }) {
  const { report, reload } = useHoldsReport();
  const [error, setError] = useState<string | null>(null);
  if (!report) return null;
  const rules = Object.entries(report.rules).sort((a, b) => a[0].localeCompare(b[0]));
  async function remove(name: string) {
    if (!confirm(`Take the rule for r/${name} away? Accounts held only by it may comment there again. Accounts removed there keep their own hold.`)) return;
    try {
      await apiPost('/api/comment-holds', { action: 'deleteRule', subreddit: name });
      await reload();
    } catch (e) {
      setError(e instanceof ApiError ? e.message : 'Could not remove it.');
    }
  }
  return (
    <div className="stack small" style={{ gap: 4 }}>
      <strong>Subreddit rules for every account</strong>
      {rules.length === 0 ? (
        <span className="text-dim">None yet. They are added from Activity → a posted comment → Removed by mods.</span>
      ) : (
        rules.map(([name, rule]) => (
          <div key={name} className="row" style={{ gap: 8, alignItems: 'center' }}>
            <span>r/{name}</span>
            <RuleBadge rule={rule} />
            {canEdit && (
              <button className="btn btn-ghost btn-sm" onClick={() => remove(name)}>
                Remove
              </button>
            )}
          </div>
        ))
      )}
      {error && <span className="text-error">{error}</span>}
    </div>
  );
}
