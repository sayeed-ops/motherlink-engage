'use client';

import { useCallback, useEffect, useMemo, useState } from 'react';
import Link from 'next/link';
import { apiGet, ApiError } from '@/lib/api';
import ApproachPlanView from '@/components/ApproachPlanView';
import WarmupLoopView from '@/components/WarmupLoopView';
import PostReader from '@/components/PostReader';
import { HoldsDueNotice, RemovedByModsForm } from '@/components/CommentHolds';
import { CloseButton, useDismissed } from '@/components/Dismissable';
import { HOLD_REASON_LABEL, type HoldReason } from '@/modules/reddit/commentHolds';
import type { AccountPostContext } from '@/server/accountPosts';
import type { ActivityRow, ActivityType, ActivityStatus, OpenCheck } from '@/server/activityFeed';
import type { WarmupLoopPlan, WarmupTrace } from '@/modules/reddit/warmupWalk';
import { JOIN_REASON_LABEL } from '@/modules/reddit/joinIssues';

// Everything the tool did with the accounts, in one filterable list — the only
// history view (server/activityFeed.ts). Used on Accounts → Activity (all
// accounts) and on each account's Dashboard (one account, `accountId` given).

const TYPE_LABEL: Record<ActivityType, string> = {
  browse: 'Browse',
  follow: 'Browse + join',
  'warmup-comment': 'Warm-up comment',
  'project-comment': 'Project comment',
  'shopify-reply': 'Shopify reply',
};
const STATUS_LABEL: Record<ActivityStatus, string> = {
  planned: 'planned',
  queued: 'queued',
  running: 'running',
  done: 'done',
  failed: 'failed',
  cancelled: 'cancelled',
  nothing: 'nothing found',
  rejected: 'rejected',
};
const STATUS_BADGE: Record<ActivityStatus, string> = {
  planned: 'badge',
  queued: 'badge-warning',
  running: 'badge-warning',
  done: 'badge-success',
  failed: 'badge-error',
  cancelled: 'badge',
  nothing: 'badge',
  rejected: 'badge',
};
type JoinFilter = '' | 'failed' | 'open';

/** A short code for a row, to point at it in a message ("look at J-FEBK0V").
 *  A job's code is the start of its job id, so it can be looked up directly;
 *  a comment scan (C) or an autopilot slot (S) gets a short hash of its key. */
export function activityCode(key: string): string {
  if (key.startsWith('job:')) return `J-${key.slice(4, 10)}`;
  let h = 0;
  for (let i = 0; i < key.length; i++) h = (Math.imul(h, 31) + key.charCodeAt(i)) >>> 0;
  return `${key.startsWith('scan:') ? 'C' : 'S'}-${h.toString(36).toUpperCase().padStart(6, '0').slice(-6)}`;
}
const openJoins = (r: ActivityRow) => (r.joinIssues ?? []).filter((x) => !x.resolved);

type Range = 'today' | 'yesterday' | '7' | '30' | 'all';
const RANGE_LABEL: Record<Range, string> = { today: 'Today', yesterday: 'Yesterday', '7': 'Last 7 days', '30': 'Last 30 days', all: 'Everything loaded' };

interface Feed {
  rows: ActivityRow[];
  oldestMs: number;
  truncated: boolean;
  /** Accounts the agent stopped (signed out, human check). Absent in an old cache. */
  openChecks?: OpenCheck[];
}

const startOfDay = (ms: number) => {
  const d = new Date(ms);
  d.setHours(0, 0, 0, 0);
  return d.getTime();
};
const when = (ms: number) =>
  ms
    ? new Date(ms).toLocaleString('en-GB', { day: '2-digit', month: 'short', hour: '2-digit', minute: '2-digit', timeZoneName: 'shortOffset' })
    : '—';
const dur = (a: number, b: number) => {
  if (!a || !b || b < a) return '';
  const s = Math.round((b - a) / 1000);
  return s < 60 ? `${s}s` : `${Math.floor(s / 60)}m ${s % 60}s`;
};

/** A posted comment that can be marked "Removed by mods" (server/commentHolds.ts). */
const canMarkRemoved = (r: ActivityRow) =>
  r.key.startsWith('job:') && r.status === 'done' && (r.type === 'warmup-comment' || r.type === 'project-comment') && !!r.subreddit;

type Evidence = { screenshot: string | null; url: string; dialogs: string[]; logTail: string[]; atMs: number | null };

/** A failed comment/reply: what was on screen when it broke (kept 14 days). */
function FailureEvidence({ evidence }: { evidence: Evidence }) {
  return (
    <div className="stack" style={{ gap: 6 }}>
      {evidence.screenshot ? (
        <a href={evidence.screenshot} target="_blank" rel="noopener noreferrer" title="Open full size">
          {/* eslint-disable-next-line @next/next/no-img-element -- a data URL, not an optimisable asset */}
          <img
            src={evidence.screenshot}
            alt="What the browser showed when it failed"
            style={{ maxWidth: '100%', maxHeight: 420, border: '1px solid var(--border, #ddd)', borderRadius: 6, display: 'block' }}
          />
        </a>
      ) : (
        <p className="text-faint small" style={{ margin: 0 }}>No screenshot was saved for this failure.</p>
      )}
      <p className="text-faint small" style={{ margin: 0, wordBreak: 'break-all' }}>
        Screen when it failed{evidence.url ? `: ${evidence.url}` : ''} · kept 14 days
      </p>
      {evidence.dialogs.length > 0 && (
        <p className="small text-warning" style={{ margin: 0 }}>
          Pop-up on screen: {evidence.dialogs.join(' · ')}
        </p>
      )}
      {evidence.logTail.length > 0 && (
        <details className="small">
          <summary className="text-dim" style={{ cursor: 'pointer' }}>
            Agent log ({evidence.logTail.length} lines)
          </summary>
          <pre className="text-faint" style={{ whiteSpace: 'pre-wrap', margin: '6px 0 0' }}>
            {evidence.logTail.join('\n')}
          </pre>
        </details>
      )}
    </div>
  );
}

type BotCheckRecord = { phase: string; ok: boolean; isBot?: boolean; flags?: string[]; details?: Record<string, boolean>; scores?: Record<string, number>; error?: string; tookMs?: number };

/** The bot self-check run with this job (account switch, Autopilot tab). */
type BotChecks = { before: BotCheckRecord | null; after: BotCheckRecord | null; lab?: BotCheckRecord | null };
function BotCheckView({ check }: { check: BotChecks }) {
  const line = (label: string, r: BotCheckRecord | null) => {
    if (!r) return null;
    const verdict = !r.ok ? (
      <span className="text-warning">could not run{r.error ? ` — ${r.error}` : ''}</span>
    ) : r.isBot ? (
      <span className="text-error">flagged as a bot{r.flags && r.flags.length ? ` — ${r.flags.join(', ')}` : ''}</span>
    ) : (
      <span className="text-success">passed (looks human)</span>
    );
    return (
      <div className="stack" style={{ gap: 2 }}>
        <p className="small" style={{ margin: 0 }}>
          <strong>{label}:</strong> {verdict}
          {r.tookMs ? <span className="text-faint"> · {Math.round(r.tookMs / 1000)}s</span> : null}
        </p>
        {r.scores && Object.keys(r.scores).some((k) => k.startsWith('recaptcha_') || k.startsWith('castle_')) && (
          <p className="small text-dim" style={{ margin: 0 }}>
            {Object.entries(r.scores)
              .filter(([k]) => k.startsWith('recaptcha_') || k.startsWith('castle_'))
              .map(([k, v]) => `${k.replace('recaptcha_', 'reCAPTCHA ').replace('castle_', 'Castle ')}: ${v}`)
              .join(' · ')}
          </p>
        )}
        {r.details && Object.keys(r.details).length > 0 && (
          <details className="small">
            <summary className="text-dim" style={{ cursor: 'pointer' }}>
              All {Object.keys(r.details).length} signals
            </summary>
            <pre className="text-faint" style={{ whiteSpace: 'pre-wrap', margin: '6px 0 0' }}>
              {Object.entries(r.details)
                .map(([k, v]) => `${v ? '✗' : '·'} ${k}: ${v}`)
                .join('\n')}
            </pre>
          </details>
        )}
      </div>
    );
  };
  return (
    <div className="stack" style={{ gap: 6, padding: '8px 10px', border: '1px solid var(--border, #ddd)', borderRadius: 6 }}>
      <p className="small text-dim" style={{ margin: 0 }}>
        Bot self-check (deviceandbrowserinfo.com, in a separate tab of the same profile)
      </p>
      {line('Before — browser fingerprint and timing', check.before)}
      {line('After — mouse and typing on a test form', check.after)}
      {line('Lab — scroll, Join and comment on a Reddit-like page (reCAPTCHA v3 / Castle; 1.0 = human)', check.lab ?? null)}
    </div>
  );
}

function Detail({ row, onRemoved }: { row: ActivityRow; onRemoved: (reason: HoldReason) => void }) {
  const [marking, setMarking] = useState(false);
  const [detail, setDetail] = useState<Record<string, unknown> | null>(null);
  const [error, setError] = useState<string | null>(null);
  // A posted project reply: the original post and the analysis behind it.
  const isReply = row.type === 'project-comment' && row.key.startsWith('job:');
  const [context, setContext] = useState<AccountPostContext | null>(null);
  const [contextLoading, setContextLoading] = useState(isReply);
  useEffect(() => {
    apiGet<Record<string, unknown>>(`/api/activity/detail?key=${encodeURIComponent(row.key)}`)
      .then(setDetail)
      .catch((e) => setError(e instanceof ApiError ? e.message : 'Could not load the details.'));
    if (isReply) {
      apiGet<AccountPostContext>(`/api/accounts/${row.accountId}/posts/${row.key.slice(4)}`)
        .then(setContext)
        .catch(() => setContext(null))
        .finally(() => setContextLoading(false));
    }
  }, [row.key, row.accountId, isReply]);

  return (
    <div className="stack" style={{ gap: 10, marginTop: 8 }}>
      {row.threadTitle && (
        <p className="small" style={{ margin: 0 }}>
          <span className="text-faint">Thread: </span>
          {row.threadUrl ? (
            <a href={row.threadUrl} target="_blank" rel="noopener noreferrer">
              {row.threadTitle}
            </a>
          ) : (
            row.threadTitle
          )}
        </p>
      )}
      {isReply ? (
        <PostReader loading={contextLoading} context={context} />
      ) : (
        row.text && (
          <div className="bordered small" style={{ whiteSpace: 'pre-wrap' }}>
            {row.text}
          </div>
        )
      )}
      {row.reason && <p className={`small ${row.status === 'failed' ? 'text-error' : 'text-dim'}`} style={{ margin: 0 }}>{row.reason}</p>}
      {row.modRemoved ? (
        <p className="small text-warning" style={{ margin: 0 }}>
          Removed by mods — {HOLD_REASON_LABEL[row.modRemoved.reason as HoldReason] ?? row.modRemoved.reason}. Comments there are on hold; see the account&apos;s Autopilot tab.
        </p>
      ) : (
        canMarkRemoved(row) &&
        (marking ? (
          <RemovedByModsForm
            jobId={row.key.slice(4)}
            accountId={row.accountId}
            subreddit={row.subreddit}
            accountLabel={row.accountLabel}
            onCancel={() => setMarking(false)}
            onSaved={(reason) => {
              setMarking(false);
              onRemoved(reason);
            }}
          />
        ) : (
          <div>
            <button className="btn btn-ghost btn-sm" onClick={() => setMarking(true)} title="The subreddit's moderators (or AutoModerator) removed this comment">
              Removed by mods…
            </button>
          </div>
        ))
      )}
      {error && <p className="text-error small">{error}</p>}
      {!detail && !error && <p className="text-dim small">Loading the steps…</p>}
      {(detail?.kind === 'warmup' || detail?.kind === 'approach') && !!detail.botCheck && (
        <BotCheckView check={detail.botCheck as BotChecks} />
      )}
      {detail?.kind === 'warmup' && (
        <WarmupLoopView plan={detail.plan as WarmupLoopPlan} trace={detail.trace as WarmupTrace} day={(detail.day as number) ?? undefined} compact />
      )}
      {detail?.kind === 'approach' && !!detail.evidence && <FailureEvidence evidence={detail.evidence as Evidence} />}
      {detail?.kind === 'approach' && (
        <ApproachPlanView
          plan={detail.approachPlan as never}
          trace={detail.approachTrace as never}
          browse={detail.browse as never}
          firstVisit={detail.firstVisit as never}
          compact
        />
      )}
      {detail?.kind === 'scan' && (
        <div className="small stack" style={{ gap: 6 }}>
          {(detail.gap as { angle?: string; posterWant?: string } | null)?.angle && (
            <p className="text-dim" style={{ margin: 0 }}>
              Wanted: {(detail.gap as { posterWant?: string }).posterWant} · angle: {(detail.gap as { angle?: string }).angle}
            </p>
          )}
          {!!detail.criticReason && <p className="text-dim" style={{ margin: 0 }}>Reviewer: {String(detail.criticReason)}</p>}
          {(detail.rejected as { text: string; failures: { code: string }[] }[] | undefined)?.map((r, i) => (
            <p key={i} className="text-faint" style={{ margin: 0, textDecoration: 'line-through' }}>
              {r.failures.map((f) => f.code).join(', ')}: {r.text}
            </p>
          ))}
          {(detail.trace as string[] | undefined)?.length ? (
            <pre className="small text-faint" style={{ whiteSpace: 'pre-wrap', margin: 0 }}>
              {(detail.trace as string[]).join('\n')}
            </pre>
          ) : null}
        </div>
      )}
    </div>
  );
}

export default function ActivityList({ accountId }: { accountId?: string }) {
  const [feed, setFeed] = useState<Feed | null>(null);
  const [loadingOlder, setLoadingOlder] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [now, setNow] = useState(0);
  const [open, setOpen] = useState<string | null>(null);

  const [account, setAccount] = useState('');
  const [types, setTypes] = useState<ActivityType[]>([]);
  const [origin, setOrigin] = useState('');
  const [status, setStatus] = useState('');
  const [project, setProject] = useState('');
  const [range, setRange] = useState<Range>('7');
  const [upcoming, setUpcoming] = useState(false);
  const [joins, setJoins] = useState<JoinFilter>('');
  const [code, setCode] = useState('');
  const failuresClosed = useDismissed('activity:closed-failures');
  const checksClosed = useDismissed('activity:closed-checks');

  // Fetch only what the date filter needs: a week unless 30 days is chosen.
  // "Load older" still pages back in steps of the same size.
  const fetchDays = range === '30' ? 30 : 7;
  const base = `/api/activity?days=${fetchDays}${accountId ? `&accountId=${encodeURIComponent(accountId)}` : ''}`;
  // The last list loaded is shown at once (kept for this browser tab), then
  // replaced when the fresh one arrives.
  const [refreshing, setRefreshing] = useState(false);
  const load = useCallback(async () => {
    const cacheKey = `activity:${base}`;
    try {
      const cached = sessionStorage.getItem(cacheKey);
      if (cached) {
        setFeed(JSON.parse(cached) as Feed);
        setNow(Date.now());
      }
    } catch {
      /* no cache */
    }
    setRefreshing(true);
    try {
      const fresh = await apiGet<Feed>(base);
      setFeed(fresh);
      setNow(Date.now());
      setError(null);
      try {
        sessionStorage.setItem(cacheKey, JSON.stringify(fresh));
      } catch {
        /* storage full: just no cache */
      }
    } catch (e) {
      setError(e instanceof ApiError ? e.message : 'Could not load the activity.');
    } finally {
      setRefreshing(false);
    }
  }, [base]);
  useEffect(() => {
    const first = setTimeout(load, 0);
    return () => clearTimeout(first);
  }, [load]);

  async function loadOlder() {
    if (!feed) return;
    setLoadingOlder(true);
    try {
      const older = await apiGet<Feed>(`${base}&before=${feed.oldestMs}`);
      const seen = new Set(feed.rows.map((r) => r.key));
      setFeed({ ...feed, rows: [...feed.rows, ...older.rows.filter((r) => !seen.has(r.key))], oldestMs: older.oldestMs, truncated: older.truncated });
    } catch (e) {
      setError(e instanceof ApiError ? e.message : 'Could not load older activity.');
    } finally {
      setLoadingOlder(false);
    }
  }

  const rows = useMemo(() => feed?.rows ?? [], [feed]);
  const accounts = useMemo(() => [...new Map(rows.map((r) => [r.accountId, r.accountLabel])).entries()].sort((a, b) => a[1].localeCompare(b[1])), [rows]);
  const projects = useMemo(() => [...new Map(rows.filter((r) => r.projectId).map((r) => [r.projectId, r.projectName])).entries()], [rows]);

  const matching = useMemo(() => {
    const today = now ? startOfDay(now) : 0;
    const from = range === 'today' ? today : range === 'yesterday' ? today - 86_400_000 : range === '7' ? now - 7 * 86_400_000 : range === '30' ? now - 30 * 86_400_000 : 0;
    const to = range === 'yesterday' ? today : Infinity;
    const wanted = code.trim().toUpperCase().replace(/^([JCS])(?=[^-])/, '$1-');
    // A code finds its row whatever the other filters say.
    if (wanted) return rows.filter((r) => activityCode(r.key).toUpperCase().startsWith(wanted));
    return rows.filter(
      (r) =>
        (upcoming || r.status !== 'planned') &&
        (!account || r.accountId === account) &&
        (!types.length || types.includes(r.type)) &&
        (!origin || r.origin === origin) &&
        (!project || r.projectId === project) &&
        (!joins || (joins === 'open' ? openJoins(r).length > 0 : (r.joinIssues ?? []).length > 0)) &&
        (r.status === 'planned' || (r.atMs >= from && r.atMs < to)),
    );
  }, [rows, now, range, upcoming, account, types, origin, project, joins, code]);

  // Cancelled items (autopilot replans, switched-off accounts) are noise in the
  // everyday view: hidden unless the status filter asks for them by name. A
  // typed code still finds one.
  const shown = useMemo(
    () => (code.trim() ? matching : matching.filter((r) => (status ? r.status === status : r.status !== 'cancelled'))),
    [matching, status, code],
  );
  const hiddenCancelled = useMemo(
    () => (status || code.trim() ? 0 : matching.filter((r) => r.status === 'cancelled').length),
    [matching, status, code],
  );

  const summary = useMemo(() => {
    const by = (f: (r: ActivityRow) => boolean) => shown.filter(f).length;
    return {
      total: shown.length,
      done: by((r) => r.status === 'done'),
      failed: by((r) => r.status === 'failed'),
      cancelled: by((r) => r.status === 'cancelled'),
      warmupComments: by((r) => r.type === 'warmup-comment' && r.status === 'done'),
      projectComments: by((r) => (r.type === 'project-comment' || r.type === 'shopify-reply') && r.status === 'done'),
      sessions: by((r) => (r.type === 'browse' || r.type === 'follow') && r.status === 'done'),
      failedJoins: shown.reduce((n, r) => n + (r.joinIssues?.length ?? 0), 0),
      openJoins: shown.reduce((n, r) => n + openJoins(r).length, 0),
    };
  }, [shown]);

  // Anything that failed in the last day, whatever the filters, so a failure is
  // never found only by opening the right account's Autopilot tab.
  const { isDismissed: failureClosed } = failuresClosed;
  const recentFailures = useMemo(
    () => (now ? rows.filter((r) => r.status === 'failed' && !r.solvedAfter && !failureClosed(r.key) && r.atMs >= now - 86_400_000) : []),
    [rows, now, failureClosed],
  );

  // Marked "Removed by mods": shown at once, and the cached list dropped so a
  // reload does not bring back the unmarked row.
  const markRemoved = (key: string, reason: HoldReason) => {
    setFeed((f) => (f ? { ...f, rows: f.rows.map((r) => (r.key === key ? { ...r, modRemoved: { reason, atMs: Date.now() } } : r)) } : f));
    try {
      sessionStorage.removeItem(`activity:${base}`);
    } catch {
      /* no cache */
    }
  };

  const toggleType = (t: ActivityType) => setTypes(types.includes(t) ? types.filter((x) => x !== t) : [...types, t]);

  return (
    <div className="stack" style={{ gap: 12 }}>
      <div className="row" style={{ gap: 8, flexWrap: 'wrap', alignItems: 'center' }}>
        {!accountId && (
          <select value={account} onChange={(e) => setAccount(e.target.value)} aria-label="Account">
            <option value="">All accounts</option>
            {accounts.map(([id, label]) => (
              <option key={id} value={id}>
                {label}
              </option>
            ))}
          </select>
        )}
        <select value={range} onChange={(e) => setRange(e.target.value as Range)} aria-label="Dates">
          {(Object.keys(RANGE_LABEL) as Range[]).map((r) => (
            <option key={r} value={r}>
              {RANGE_LABEL[r]}
            </option>
          ))}
        </select>
        <select value={origin} onChange={(e) => setOrigin(e.target.value)} aria-label="Started by">
          <option value="">Started by anyone</option>
          <option value="autopilot">Autopilot</option>
          <option value="manual">By hand</option>
          <option value="project">Project</option>
        </select>
        <select value={status} onChange={(e) => setStatus(e.target.value)} aria-label="Status">
          <option value="">All except cancelled</option>
          {(Object.keys(STATUS_LABEL) as ActivityStatus[]).map((s) => (
            <option key={s} value={s}>
              {STATUS_LABEL[s]}
            </option>
          ))}
        </select>
        {projects.length > 0 && (
          <select value={project} onChange={(e) => setProject(e.target.value)} aria-label="Project">
            <option value="">All projects</option>
            {projects.map(([id, name]) => (
              <option key={id} value={id}>
                {name}
              </option>
            ))}
          </select>
        )}
        <select value={joins} onChange={(e) => setJoins(e.target.value as JoinFilter)} aria-label="Joins">
          <option value="">Any joins</option>
          <option value="failed">Sessions with a failed join</option>
          <option value="open">Failed joins still not joined</option>
        </select>
        <input
          type="search"
          value={code}
          onChange={(e) => setCode(e.target.value)}
          placeholder="Find code, e.g. J-FEBK0V"
          aria-label="Find by code"
          style={{ width: 190 }}
        />
        <label className="row small" style={{ gap: 6, cursor: 'pointer' }}>
          <input type="checkbox" checked={upcoming} onChange={(e) => setUpcoming(e.target.checked)} /> Show upcoming
        </label>
      </div>
      <div className="row" style={{ gap: 6, flexWrap: 'wrap' }}>
        {(Object.keys(TYPE_LABEL) as ActivityType[]).map((t) => (
          <button key={t} type="button" className={`chip-tab ${types.includes(t) ? 'active' : ''}`} onClick={() => toggleType(t)}>
            {TYPE_LABEL[t]}
          </button>
        ))}
        {types.length > 0 && (
          <button type="button" className="btn btn-ghost btn-sm" onClick={() => setTypes([])}>
            All types
          </button>
        )}
      </div>

      <p className="text-faint small" style={{ margin: 0 }}>
        Links open Reddit in your own browser — fine for reading. To vote or reply, use the account&apos;s own AdsPower
        profile, never your browser.
      </p>
      {error && <p className="text-error small">{error}</p>}
      {!feed && !error && <p className="text-dim small">Loading activity…</p>}
      {feed && refreshing && <p className="text-faint small">Updating…</p>}

      {(feed?.openChecks ?? [])
        .filter((c) => !checksClosed.isDismissed(`${c.accountId}:${c.detectedAtMs}`))
        .map((c) => (
          <div key={c.accountId} className="alert alert-error small row" style={{ gap: 8, alignItems: 'center' }}>
            <Link href={`/accounts/${c.accountId}`} style={{ textDecoration: 'none', color: 'inherit' }}>
              <strong>{c.label}:</strong> {c.headline}
              {c.detectedAtMs ? ` Since ${when(c.detectedAtMs)}.` : ''} Open the account to fix it.
            </Link>
            <CloseButton onClick={() => checksClosed.dismiss([`${c.accountId}:${c.detectedAtMs}`])} />
          </div>
        ))}
      <HoldsDueNotice accountId={accountId} />
      {feed && (
        <>
          {recentFailures.length > 0 && status !== 'failed' && (
            <div className="bordered small row" style={{ gap: 10, alignItems: 'center', borderColor: 'var(--error, #dc2626)', flexWrap: 'wrap' }}>
              <span className="text-error">
                <strong>
                  {recentFailures.length} failed in the last 24 hours
                </strong>
                {' — '}
                {recentFailures[0].accountLabel}: {recentFailures[0].reason || 'no reason recorded'}
              </span>
              <button
                type="button"
                className="btn btn-secondary btn-sm"
                onClick={() => {
                  setStatus('failed');
                  setRange('7');
                }}
              >
                Show failures
              </button>
              <CloseButton onClick={() => failuresClosed.dismiss(recentFailures.map((r) => r.key))} />
            </div>
          )}
          <p className="small text-dim" style={{ margin: 0 }}>
            {summary.total} item{summary.total === 1 ? '' : 's'} · {summary.done} done · {summary.failed} failed ·{' '}
            {status === 'cancelled' ? `${summary.cancelled} cancelled · ` : ''}
            {summary.sessions} browsing sessions · {summary.warmupComments} warm-up comments · {summary.projectComments} project comments posted
            {hiddenCancelled > 0 && (
              <>
                {' · '}
                <button type="button" className="btn btn-ghost btn-sm" style={{ padding: '0 4px' }} onClick={() => setStatus('cancelled')}>
                  {hiddenCancelled} cancelled hidden — show
                </button>
              </>
            )}
            {summary.failedJoins > 0 && (
              <>
                {' · '}
                <button type="button" className="btn btn-ghost btn-sm" style={{ padding: '0 4px' }} onClick={() => setJoins('open')}>
                  {summary.failedJoins} failed join{summary.failedJoins === 1 ? '' : 's'} ({summary.openJoins} still not joined)
                </button>
              </>
            )}
          </p>
          {shown.length === 0 ? (
            <p className="text-dim small">Nothing matches these filters.</p>
          ) : (
            <table className="table small">
              <thead>
                <tr>
                  <th>Code</th>
                  <th>When (yours)</th>
                  {!accountId && <th>Account</th>}
                  <th>What</th>
                  <th>Where</th>
                  <th>Status</th>
                  <th>Steps</th>
                  <th>Links</th>
                  <th />
                </tr>
              </thead>
              <tbody>
                {shown.map((r) => (
                  <ActivityTableRow
                    key={r.key}
                    row={r}
                    showAccount={!accountId}
                    open={open === r.key}
                    onToggle={() => setOpen(open === r.key ? null : r.key)}
                    onRemoved={(reason) => markRemoved(r.key, reason)}
                  />
                ))}
              </tbody>
            </table>
          )}
          <div className="row" style={{ gap: 8 }}>
            <button className="btn btn-secondary btn-sm" onClick={loadOlder} disabled={loadingOlder}>
              {loadingOlder ? 'Loading…' : 'Load older'}
            </button>
            <span className="text-faint small">Showing back to {new Date(feed.oldestMs).toLocaleDateString('en-GB', { day: '2-digit', month: 'short' })}</span>
          </div>
        </>
      )}
    </div>
  );
}

function ActivityTableRow({
  row: r,
  showAccount,
  open,
  onToggle,
  onRemoved,
}: {
  row: ActivityRow;
  showAccount: boolean;
  open: boolean;
  onToggle: () => void;
  onRemoved: (reason: HoldReason) => void;
}) {
  const commentLink = r.permalink && r.permalink !== r.threadUrl ? r.permalink : '';
  const ref = activityCode(r.key);
  const [copied, setCopied] = useState(false);
  return (
    <>
      <tr>
        <td>
          <button
            type="button"
            className="btn btn-ghost btn-sm"
            style={{ padding: '0 4px', fontFamily: 'var(--font-mono, ui-monospace, monospace)' }}
            title="Click to copy this code"
            onClick={() => {
              navigator.clipboard?.writeText(ref).then(() => {
                setCopied(true);
                setTimeout(() => setCopied(false), 1200);
              }).catch(() => {});
            }}
          >
            {copied ? 'copied' : ref}
          </button>
        </td>
        <td title={r.startedAtMs ? `started ${when(r.startedAtMs)}` : undefined}>
          {when(r.atMs)}
          {r.startedAtMs && r.finishedAtMs ? <span className="text-faint"> · {dur(r.startedAtMs, r.finishedAtMs)}</span> : null}
        </td>
        {showAccount && <td>{r.accountLabel}</td>}
        <td>
          {TYPE_LABEL[r.type]}
          <span className="text-faint"> · {r.origin === 'project' ? r.projectName || 'project' : r.origin === 'autopilot' ? 'autopilot' : 'by hand'}</span>
        </td>
        <td>
          {r.subreddit ? `r/${r.subreddit}` : r.joinIssues?.length ? null : '—'}
          {(r.joinIssues ?? []).map((x, i) => (
            <div key={i} className={x.resolved ? 'text-faint' : 'text-error'} title={x.detail || undefined}>
              Not joined{x.subreddit ? ` r/${x.subreddit}` : ''}: {JOIN_REASON_LABEL[x.reason] ?? x.reason}
              {x.detail && <span className="text-dim"> — {x.detail}</span>}
              {x.resolved && ' (joined since)'}
            </div>
          ))}
        </td>
        <td>
          <span className={`badge badge-no-dot ${STATUS_BADGE[r.status]}`}>{STATUS_LABEL[r.status]}</span>
          {openJoins(r).length > 0 && (
            <span className="badge badge-no-dot badge-error" style={{ marginLeft: 4 }}>
              join failed
            </span>
          )}
          {r.modRemoved && (
            <span className="badge badge-no-dot badge-warning" style={{ marginLeft: 4 }}>
              removed by mods
            </span>
          )}
        </td>
        <td>
          {r.steps ? `${r.steps.ran}/${r.steps.planned}${r.steps.failed ? ` · ${r.steps.failed} failed` : ''}` : '—'}
          {r.upvotes ? <span className="text-faint"> · {r.upvotes}▲</span> : null}
        </td>
        <td>
          {commentLink && (
            <a href={commentLink} target="_blank" rel="noopener noreferrer">
              Comment ↗
            </a>
          )}
          {commentLink && r.threadUrl ? ' · ' : ''}
          {r.threadUrl && (
            <a href={r.threadUrl} target="_blank" rel="noopener noreferrer" title={commentLink ? undefined : 'The agent could not capture the comment’s own link for this one'}>
              Thread ↗
            </a>
          )}
        </td>
        <td>
          <button className="btn btn-ghost btn-sm" onClick={onToggle}>
            {open ? 'Hide' : 'Details'}
          </button>
        </td>
      </tr>
      {open && (
        <tr>
          <td colSpan={showAccount ? 9 : 8}>
            <Detail row={r} onRemoved={onRemoved} />
          </td>
        </tr>
      )}
    </>
  );
}
