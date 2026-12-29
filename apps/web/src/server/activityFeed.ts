import 'server-only';
import { humanCheckHeadline, humanCheckOf } from '@/modules/accounts/humanCheck';

import { FieldPath } from 'firebase-admin/firestore';
import { adminDb } from './admin';
import { SLOT_LOGGED } from './autopilot';
import { isPlatformAdmin, projectPermissions, type Caller } from './auth';
import { normalizeApproachPlan, normalizeApproachTrace, normalizeRouteShape } from '@/modules/reddit/approach';
import { normalizeBrowsePlan, normalizeLeadSkip } from '@/modules/reddit/browseLead';
import { normalizeWarmupTrace, type WarmupLoopPlan } from '@/modules/reddit/warmupWalk';
import { normalizeDraft } from '@/modules/forum/reply/drafts';
import { joinIssuesOf, type JoinIssue } from '@/modules/reddit/joinIssues';

// Account activity — everything the tool did with the accounts, in one list.
//
// One row per job (browsing session, warm-up comment, project reply, Shopify
// reply) plus the warm-up comment scans that never became a job (nothing found,
// rejected). This is the ONLY history view: the lists that used to be scattered
// across Browsing loop, the account Dashboard and Comment karma were removed in
// its favour (operator, 2026-10-27). What still waits for a person — comments to
// approve — stays on Comment karma; today's plan stays on Autopilot.
//
// Read on the server: jobs carry reply bodies and belong to projects, and the
// rules scope those per project. Owners/admins see everything; anyone else with
// accounts.manage sees warm-up work and replies from projects they belong to.

export type ActivityType = 'browse' | 'follow' | 'warmup-comment' | 'project-comment' | 'shopify-reply';
export type ActivityOrigin = 'autopilot' | 'manual' | 'project';
export type ActivityStatus = 'planned' | 'queued' | 'running' | 'done' | 'failed' | 'cancelled' | 'nothing' | 'rejected';

export interface ActivityRow {
  /** "job:<id>", "scan:<accountId>:<draftId>" or "slot:<accountId>:<atMs>". */
  key: string;
  accountId: string;
  accountLabel: string;
  type: ActivityType;
  origin: ActivityOrigin;
  projectId: string;
  projectName: string;
  subreddit: string;
  status: ActivityStatus;
  /** Why it failed, was cancelled, or found nothing. */
  reason: string;
  /** When it was planned to run (a scheduled job), else when it was created. */
  atMs: number;
  startedAtMs: number;
  finishedAtMs: number;
  steps: { planned: number; ran: number; failed: number } | null;
  upvotes: number | null;
  /** The posted comment or reply on Reddit / the forum. */
  permalink: string;
  threadUrl: string;
  threadTitle: string;
  /** The comment or reply text, when there is one. */
  text: string;
  /** Marked "Removed by mods" in Activity (server/commentHolds.ts). */
  modRemoved?: { reason: string; atMs: number } | null;
  /** Joins this session tried and did not get. Absent on non-session rows. */
  joinIssues?: JoinIssue[];
  /** A failure from before the account's human check was marked solved: the
   *  cause has been dealt with, so it no longer counts as a fresh failure. */
  solvedAfter?: boolean;
}

const DAY_MS = 86_400_000;

const SLOT_LABEL: Record<string, string> = {
  error: 'Autopilot comment failed',
  refused: 'Autopilot comment not posted',
  missed: 'Autopilot comment missed',
  cancelled: 'Autopilot comment cancelled',
  nothing: 'Autopilot comment: nothing to post',
};

/** Comment slots still ahead or in progress: listed from today's plan only,
 *  never logged (they are not outcomes yet). A slot that queued a job is
 *  listed by the job itself. */
const SLOT_AHEAD = new Set(['planned', 'running']);
const MAX_ROWS = 600;

const toMs = (v: unknown): number =>
  typeof v === 'number' ? v : v && typeof v === 'object' && 'toMillis' in v ? (v as { toMillis(): number }).toMillis() : 0;

function typeOfJob(j: Record<string, unknown>): ActivityType {
  if (j.kind === 'warmup') return j.warmupKind === 'follow' ? 'follow' : 'browse';
  if (j.kind === 'comment') return 'warmup-comment';
  return j.platform === 'shopify' ? 'shopify-reply' : 'project-comment';
}

function statusOfJob(j: Record<string, unknown>, nowMs: number): ActivityStatus {
  const s = String(j.status ?? '');
  if (s === 'queued') return Number(j.notBeforeMs) > nowMs ? 'planned' : 'queued';
  if (s === 'posting') return 'running';
  if (s === 'posted' || s === 'completed') return 'done';
  if (s === 'failed') return 'failed';
  if (s === 'cancelled') return 'cancelled';
  return 'queued';
}

// ---- Step counts, without downloading every session's plan and trace ----
//
// The plan and trace are most of a job's size (1.5 MB for a month of jobs), and
// the list only needs four numbers from them. Those numbers are saved on the job
// as `activitySummary` the first time a finished job is listed, stamped with the
// job's updatedAt. Every write the agent makes to a job bumps updatedAt, so a
// summary whose stamp no longer matches is stale and is worked out again.
// Jobs still queued or running are always worked out from the full job.

const SUMMARY_FIELD = 'activitySummary';
const FINISHED = new Set(['posted', 'completed', 'failed', 'cancelled']);
/** The job fields the list needs: everything except the plans and traces. */
const LIST_FIELDS = [
  'kind', 'warmupKind', 'platform', 'status', 'notBeforeMs', 'createdAt', 'updatedAt', 'accountId', 'projectId',
  'autopilot', 'subreddit', 'error', 'claimedAt', 'completedAt', 'permalink', 'threadUrl', 'postTitle', 'body', 'modRemoved', SUMMARY_FIELD,
];

interface JobSummary {
  planned: number;
  ran: number;
  failed: number;
  /** null when the job has no trace at all. */
  upvotes: number | null;
  /** Joins tried and not got (subreddit, reason, detail). */
  joins: JoinIssue[];
}

/** Bumped when JobSummary gains a field, so saved summaries are worked out again. */
const SUMMARY_VERSION = 2;

function summarize(j: Record<string, unknown>): JobSummary {
  const trace = Array.isArray(j.approachTrace) ? (j.approachTrace as { ok?: boolean; upvoted?: boolean }[]) : [];
  const planned = Array.isArray(j.warmupPlan) ? j.warmupPlan.length : Array.isArray(j.approachPlan) ? j.approachPlan.length : 0;
  return {
    planned,
    ran: trace.length,
    failed: trace.filter((t) => t?.ok === false).length,
    upvotes: Array.isArray(j.approachTrace) ? trace.filter((t) => t?.upvoted === true).length : null,
    joins: j.kind === 'warmup' ? joinIssuesOf(j.approachTrace) : [],
  };
}

function savedSummary(j: Record<string, unknown>): JobSummary | null {
  const s = j[SUMMARY_FIELD] as (JobSummary & { at?: number; v?: number }) | undefined;
  const stamp = toMs(j.updatedAt);
  if (!s || typeof s !== 'object' || s.v !== SUMMARY_VERSION || !FINISHED.has(String(j.status)) || !stamp || s.at !== stamp) return null;
  return {
    planned: Number(s.planned) || 0,
    ran: Number(s.ran) || 0,
    failed: Number(s.failed) || 0,
    upvotes: typeof s.upvotes === 'number' ? s.upvotes : null,
    joins: Array.isArray(s.joins) ? s.joins : [],
  };
}

/** Step counts for these jobs: saved ones as they are, the rest read in full
 *  (and saved, when the job is finished). */
async function summariesFor(docs: FirebaseFirestore.QueryDocumentSnapshot[]): Promise<Map<string, JobSummary>> {
  const out = new Map<string, JobSummary>();
  const missing: FirebaseFirestore.DocumentReference[] = [];
  for (const d of docs) {
    const saved = savedSummary(d.data());
    if (saved) out.set(d.id, saved);
    else missing.push(d.ref);
  }
  if (!missing.length) return out;
  const full = await adminDb().getAll(...missing);
  const toSave: [FirebaseFirestore.DocumentReference, JobSummary & { at: number; v: number }][] = [];
  for (const snap of full) {
    if (!snap.exists) continue;
    const j = snap.data() as Record<string, unknown>;
    const sum = summarize(j);
    out.set(snap.id, sum);
    const stamp = toMs(j.updatedAt);
    if (FINISHED.has(String(j.status)) && stamp) toSave.push([snap.ref, { ...sum, at: stamp, v: SUMMARY_VERSION }]);
  }
  // update() leaves updatedAt as it is, so the stamp stays valid. Saving is a
  // shortcut for next time: if it fails, the list is still right.
  try {
    for (let i = 0; i < toSave.length; i += 400) {
      const batch = adminDb().batch();
      for (const [ref, sum] of toSave.slice(i, i + 400)) batch.update(ref, { [SUMMARY_FIELD]: sum });
      await batch.commit();
    }
  } catch {
    /* recomputed next time */
  }
  return out;
}

const stepsOf = (s: JobSummary | undefined): ActivityRow['steps'] =>
  !s || (!s.planned && !s.ran) ? null : { planned: s.planned, ran: s.ran, failed: s.failed };

export interface ActivityQuery {
  /** One account only (the account Dashboard). */
  accountId?: string;
  /** Rows from this many days back (default 7). */
  days?: number;
  /** For "Load older": rows before this instant. */
  beforeMs?: number;
}

/** An account stopped by the agent: a human check, or signed out of Reddit. */
export interface OpenCheck {
  accountId: string;
  label: string;
  headline: string;
  detectedAtMs: number;
}

export async function listActivity(
  caller: Caller,
  query: ActivityQuery,
): Promise<{ rows: ActivityRow[]; oldestMs: number; truncated: boolean; openChecks: OpenCheck[] }> {
  const nowMs = Date.now();
  const untilMs = query.beforeMs ?? nowMs + 2 * DAY_MS; // planned sessions run ahead of now
  const sinceMs = (query.beforeMs ?? nowMs) - Math.max(1, Math.min(365, query.days ?? 7)) * DAY_MS;

  // Everything below is read in parallel: one after another, the per-account
  // reads alone took 6-9 seconds with 13 accounts.
  const jobsCol = adminDb().collection('jobs');
  const inRange = (q: FirebaseFirestore.Query) =>
    q.where('createdAt', '>=', new Date(sinceMs)).where('createdAt', '<=', new Date(untilMs)).orderBy('createdAt', 'desc').limit(MAX_ROWS * 2).select(...LIST_FIELDS);
  const [accountsSnap, jobDocs] = await Promise.all([
    // Only the name and today's comment slots: the full account docs are ~10 KB each.
    query.accountId
      ? adminDb().collection('accounts').where(FieldPath.documentId(), '==', query.accountId).select('label', 'autopilot.lastPlan.comments', 'humanCheck', 'joinedConfirmed').get().then((s) => s.docs)
      : adminDb().collection('accounts').select('label', 'autopilot.lastPlan.comments', 'humanCheck', 'joinedConfirmed').get().then((s) => s.docs),
    // Jobs in the date range, without their plans and traces. One account uses
    // the accountId + createdAt index (firestore.indexes.json); until that index
    // exists, it falls back to all of the account's jobs, filtered here.
    query.accountId
      ? inRange(jobsCol.where('accountId', '==', query.accountId))
          .get()
          .then((s) => s.docs)
          .catch((err: { code?: number }) => {
            if (err?.code !== 9) throw err; // 9 = FAILED_PRECONDITION: index not built yet
            return jobsCol.where('accountId', '==', query.accountId).select(...LIST_FIELDS).get().then((s) => s.docs);
          })
      : inRange(jobsCol).get().then((s) => s.docs),
  ]);
  const labels = new Map(accountsSnap.map((d) => [d.id, String(d.get('label') ?? d.id)]));
  // Communities each account is now known to be in: a failed join it got later.
  const joinedNow = new Map(
    accountsSnap.map((d) => [d.id, new Set(((d.get('joinedConfirmed') as string[] | undefined) ?? []).map((n) => String(n).toLowerCase()))]),
  );
  const perAccount = await Promise.all(
    accountsSnap.map((acc) =>
      Promise.all([
        acc.ref.collection('commentDrafts').where('createdAtMs', '>=', sinceMs).get(),
        acc.ref.collection('autopilotLog').where('atMs', '>=', sinceMs).get(),
      ]),
    ),
  );

  const atOf = (j: Record<string, unknown>) => (Number(j.notBeforeMs) > 0 ? Number(j.notBeforeMs) : toMs(j.createdAt));
  const listedJobs = jobDocs.filter((d) => {
    const at = atOf(d.data());
    return at >= sinceMs && at <= untilMs;
  });
  const summaries = await summariesFor(listedJobs);

  const rows: ActivityRow[] = [];
  const projectIds = new Set<string>();
  for (const d of listedJobs) {
    const j = d.data();
    const at = atOf(j);
    const summary = summaries.get(d.id);
    const accountId = String(j.accountId ?? '');
    const type = typeOfJob(j);
    const projectId = String(j.projectId ?? '');
    if (projectId) projectIds.add(projectId);
    rows.push({
      key: `job:${d.id}`,
      accountId,
      accountLabel: labels.get(accountId) ?? accountId,
      type,
      origin: j.autopilot === true ? 'autopilot' : type === 'project-comment' || type === 'shopify-reply' ? 'project' : 'manual',
      projectId,
      projectName: '',
      subreddit: String(j.subreddit ?? ''),
      status: statusOfJob(j, nowMs),
      reason: String(j.error ?? '').slice(0, 300),
      atMs: at,
      startedAtMs: toMs(j.claimedAt),
      finishedAtMs: toMs(j.completedAt),
      steps: stepsOf(summary),
      upvotes: summary?.upvotes ?? null,
      permalink: String(j.permalink ?? ''),
      threadUrl: String(j.threadUrl ?? ''),
      threadTitle: String(j.postTitle ?? ''),
      text: type === 'browse' || type === 'follow' ? '' : String(j.body ?? ''),
      modRemoved: j.modRemoved && typeof j.modRemoved === 'object' ? { reason: String((j.modRemoved as { reason?: unknown }).reason ?? ''), atMs: Number((j.modRemoved as { atMs?: unknown }).atMs) || 0 } : null,
      joinIssues: (summary?.joins ?? []).map((x) => ({ ...x, resolved: !!x.subreddit && !!joinedNow.get(accountId)?.has(x.subreddit) })),
    });
  }

  // Warm-up comment scans that never became a job — the job row stands for the
  // ones that did. Pending ones still wait for a person on Comment karma.
  accountsSnap.forEach((acc, i) => {
    const drafts = perAccount[i][0];
    for (const d of drafts.docs) {
      const r = normalizeDraft(d.id, d.data());
      if (!r || r.createdAtMs > untilMs) continue;
      if (r.status !== 'skipped' && r.status !== 'rejected') continue;
      const autopilot = r.reviewedBy === 'autopilot' || (r.trace ?? []).some((t) => String(t).startsWith('autopilot'));
      rows.push({
        key: `scan:${acc.id}:${d.id}`,
        accountId: acc.id,
        accountLabel: labels.get(acc.id) ?? acc.id,
        type: 'warmup-comment',
        origin: autopilot ? 'autopilot' : 'manual',
        projectId: '',
        projectName: '',
        subreddit: r.thread?.subreddit ?? '',
        status: r.status === 'rejected' ? 'rejected' : 'nothing',
        reason: (r.status === 'rejected' ? r.reviewNote || 'Rejected on review.' : r.skipReason) ?? '',
        atMs: r.createdAtMs,
        startedAtMs: 0,
        finishedAtMs: 0,
        steps: null,
        upvotes: null,
        permalink: '',
        threadUrl: r.thread?.threadUrl ?? '',
        threadTitle: r.thread?.title ?? '',
        text: r.text ?? '',
      });
    }
  });

  // Autopilot comment slots that ended with no comment record and no job:
  // failed, refused, missed, cancelled or found nothing before anything was written (a missing
  // key, the scan cut off, the account paused). Kept in autopilotLog; today's
  // plan is read as well so a slot from before that log existed still shows.
  accountsSnap.forEach((acc, i) => {
    const seen = new Set<number>();
    const add = (atMs: number, status: string, detail: string) => {
      if (!atMs || seen.has(atMs) || atMs < sinceMs || atMs > untilMs || !(SLOT_LOGGED.has(status) || SLOT_AHEAD.has(status))) return;
      seen.add(atMs);
      rows.push({
        key: `slot:${acc.id}:${atMs}`,
        accountId: acc.id,
        accountLabel: labels.get(acc.id) ?? acc.id,
        type: 'warmup-comment',
        origin: 'autopilot',
        projectId: '',
        projectName: '',
        subreddit: '',
        status:
          status === 'error' || status === 'refused'
            ? 'failed'
            : status === 'nothing'
              ? 'nothing'
              : status === 'planned'
                ? atMs > nowMs
                  ? 'planned'
                  : 'queued'
                : status === 'running'
                  ? 'running'
                  : 'cancelled',
        reason: SLOT_AHEAD.has(status) ? detail.slice(0, 300) : `${SLOT_LABEL[status] ?? status}${detail ? ` — ${detail}` : ''}`.slice(0, 300),
        atMs,
        startedAtMs: 0,
        finishedAtMs: 0,
        steps: null,
        upvotes: null,
        permalink: '',
        threadUrl: '',
        threadTitle: '',
        text: '',
      });
    };
    const logged = perAccount[i][1];
    for (const d of logged.docs) add(Number(d.get('atMs')) || 0, String(d.get('status') ?? ''), String(d.get('detail') ?? ''));
    const slots = (acc.get('autopilot.lastPlan.comments') as { atMs?: number; status?: string; detail?: string; draftId?: string; jobId?: string }[] | undefined) ?? [];
    for (const c of slots) if (!c.draftId && !c.jobId) add(Number(c.atMs) || 0, String(c.status ?? ''), String(c.detail ?? ''));
  });

  // Project replies: only for people in that project (owners/admins see all).
  const allowed = new Map<string, boolean>();
  const names = new Map<string, string>();
  await Promise.all(
    [...projectIds].map(async (pid) => {
      const ok = isPlatformAdmin(caller) || !!(await projectPermissions(caller, pid));
      allowed.set(pid, ok);
      if (ok) names.set(pid, String((await adminDb().collection('projects').doc(pid).get()).get('name') ?? pid));
    }),
  );
  // When each account's last human check was marked solved.
  const solvedAt = new Map<string, number>();
  for (const acc of accountsSnap) {
    const check = humanCheckOf(acc.data());
    if (check && check.status !== 'open' && check.resolvedAtMs) solvedAt.set(acc.id, check.resolvedAtMs);
  }
  const visible = rows
    .filter((r) => !r.projectId || allowed.get(r.projectId))
    .map((r) => (r.projectId ? { ...r, projectName: names.get(r.projectId) ?? r.projectId } : r))
    .map((r) => (r.status === 'failed' && (solvedAt.get(r.accountId) ?? 0) > (r.finishedAtMs || r.atMs) ? { ...r, solvedAfter: true } : r))
    .sort((a, b) => b.atMs - a.atMs);
  const truncated = visible.length > MAX_ROWS;
  const page = visible.slice(0, MAX_ROWS);
  // Accounts the agent stopped, whatever the dates: shown at the top of Activity.
  const openChecks: OpenCheck[] = accountsSnap.flatMap((acc) => {
    const check = humanCheckOf(acc.data());
    return check?.status === 'open'
      ? [{ accountId: acc.id, label: labels.get(acc.id) ?? acc.id, headline: humanCheckHeadline(check), detectedAtMs: check.detectedAtMs }]
      : [];
  });
  return { rows: page, oldestMs: page.length ? page[page.length - 1].atMs : sinceMs, truncated, openChecks };
}

// ---- One row's detail, fetched when it is opened ----

/** What the agent saved when a comment or reply job failed (jobs/{id}/evidence/
 *  failure, written by apps/poster-agent/failure-evidence.mjs, deleted by a TTL
 *  policy 14 days on): the screenshot as a data URL, where the page was, any
 *  dialog text and the last log lines. Only read when a row's Details opens, so
 *  the list itself never pulls screenshots. */
async function failureEvidence(jobRef: FirebaseFirestore.DocumentReference): Promise<Record<string, unknown> | null> {
  const ev = await jobRef.collection('evidence').doc('failure').get().catch(() => null);
  if (!ev?.exists) return null;
  const e = ev.data() as Record<string, unknown>;
  const shot = e.screenshot as { toString?: (enc: string) => string } | undefined;
  const at = e.at as { toMillis?: () => number } | undefined;
  return {
    screenshot: shot && typeof shot.toString === 'function' ? `data:image/jpeg;base64,${shot.toString('base64')}` : null,
    url: typeof e.url === 'string' ? e.url : '',
    dialogs: Array.isArray(e.dialogs) ? e.dialogs.map(String) : [],
    logTail: Array.isArray(e.logTail) ? e.logTail.map(String) : [],
    atMs: at?.toMillis?.() ?? null,
  };
}

/** The bot self-check the agent ran on this job, if the account had it on
 *  (apps/poster-agent/botcheck.mjs): one record per phase, as stored. */
type BotCheckRecord = {
  phase: string;
  ok: boolean;
  isBot?: boolean;
  flags?: string[];
  details?: Record<string, boolean>;
  scores?: Record<string, number>;
  error?: string;
  atMs?: number;
  tookMs?: number;
};
function botCheckOf(j: Record<string, unknown>): { before: BotCheckRecord | null; after: BotCheckRecord | null; lab: BotCheckRecord | null } | null {
  const bc = j.botCheck as Record<string, unknown> | undefined;
  if (!bc || typeof bc !== 'object') return null;
  const one = (v: unknown): BotCheckRecord | null => {
    if (!v || typeof v !== 'object') return null;
    const r = v as Record<string, unknown>;
    const details: Record<string, boolean> = {};
    if (r.details && typeof r.details === 'object') for (const [k, x] of Object.entries(r.details as Record<string, unknown>)) if (typeof x === 'boolean') details[k] = x;
    const scores: Record<string, number> = {};
    if (r.scores && typeof r.scores === 'object') for (const [k, x] of Object.entries(r.scores as Record<string, unknown>)) if (typeof x === 'number') scores[k] = x;
    return {
      phase: String(r.phase ?? ''),
      ok: r.ok === true,
      scores: Object.keys(scores).length ? scores : undefined,
      isBot: r.isBot === true,
      flags: Array.isArray(r.flags) ? r.flags.map(String) : [],
      details,
      error: typeof r.error === 'string' ? r.error : undefined,
      atMs: typeof r.atMs === 'number' ? r.atMs : undefined,
      tookMs: typeof r.tookMs === 'number' ? r.tookMs : undefined,
    };
  };
  const before = one(bc.before);
  const after = one(bc.after);
  const lab = one(bc.lab);
  return before || after || lab ? { before, after, lab } : null;
}

export async function activityDetail(caller: Caller, key: string): Promise<Record<string, unknown> | null> {
  if (key.startsWith('job:')) {
    const snap = await adminDb().collection('jobs').doc(key.slice(4)).get();
    if (!snap.exists) return null;
    const j = snap.data() as Record<string, unknown>;
    if (j.projectId && !isPlatformAdmin(caller) && !(await projectPermissions(caller, String(j.projectId)))) return null;
    if (j.kind === 'warmup') {
      return {
        kind: 'warmup',
        plan: (Array.isArray(j.warmupPlan) ? j.warmupPlan : []) as WarmupLoopPlan,
        trace: normalizeWarmupTrace(j.approachTrace),
        day: Number(j.warmupDay) || null,
        botCheck: botCheckOf(j),
      };
    }
    return {
      kind: 'approach',
      evidence: j.status === 'failed' ? await failureEvidence(snap.ref) : null,
      botCheck: botCheckOf(j),
      approachPlan: normalizeApproachPlan(j.approachPlan),
      approachTrace: normalizeApproachTrace(j.approachTrace),
      browse: { plan: normalizeBrowsePlan(j.browsePlan), trace: normalizeWarmupTrace(j.browseTrace), skipped: normalizeLeadSkip(j.browseMeta) },
      firstVisit: { plan: normalizeApproachPlan(j.firstVisitPlan), trace: normalizeApproachTrace(j.firstVisitTrace), shape: normalizeRouteShape(j.routeShape) },
    };
  }
  // A failed autopilot slot has no steps; its reason is on the row.
  if (key.startsWith('slot:')) return { kind: 'slot' };
  if (key.startsWith('scan:')) {
    const [, accountId, draftId] = key.split(':');
    const snap = await adminDb().collection('accounts').doc(accountId).collection('commentDrafts').doc(draftId).get();
    const r = snap.exists ? normalizeDraft(snap.id, snap.data()) : null;
    if (!r) return null;
    return { kind: 'scan', gap: r.gap, criticReason: r.criticReason, rejected: r.rejected, trace: r.trace };
  }
  return null;
}
