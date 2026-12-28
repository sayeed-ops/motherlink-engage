// Reading the posting agent's heartbeat doc (agents/agent) into something a chip
// can render. Shared by AgentControls (Accounts page) and SidebarAgentControl so
// the two can never drift apart.
//
// WHY THIS EXISTS — the "1 queued and nothing happens" bug:
//
// The agent's loop is single-threaded. It claims the oldest queued job, then
// BLOCKS inside processJob() while the browser automation runs. With the
// humanized approach plan (browse → find the post → read → skim → type) that is
// legitimately 4-7 minutes. Two things went wrong during that window:
//
//   1. `queued` was counted BEFORE the claim, so it still included the job being
//      worked on. Clicking Post showed "1 queued" and it stayed at 1 for minutes.
//   2. Nothing wrote a heartbeat while the job ran, so lastSeenAt went stale and
//      the chip flipped to OFFLINE mid-post — while the agent was working fine.
//
// The agent now excludes the running job from `queued`, publishes a `current`
// map describing it, and beats on a timer inside the job (see the heartbeat
// ticker in apps/poster-agent/index.mjs). This module just renders that.
//
// SEVERAL AT ONCE (poster-agent-concurrency). The agent can run more than one
// job, and publishes all of them as `running[]` plus its slot count. `current`
// is still written as the first running job, so this reads either shape — an
// agent from before the change keeps rendering, and so does this app against a
// newer agent.

/** What the agent is doing right now. Absent on the heartbeat doc when idle —
 *  the agent deletes the field rather than leaving a stale one. */
export interface AgentCurrentJob {
  jobId: string;
  /** 'post' | 'comment' | 'warmup'. Empty from an agent too old to say. */
  kind: string;
  subreddit: string;
  expectedUsername: string;
  startedAtMs: number;
  /** Coarse phase: 'starting' | 'opening profile' | 'posting…' | 'reading account stats'. */
  stage: string;
}

export interface AgentStatus {
  online: boolean;
  /** Not online because the cloud server shut itself down with nothing to do.
   *  Queued work wakes it, so this is not a fault. */
  asleep: boolean;
  /** Not online yet, but Engage started the server within the last few minutes. */
  waking: boolean;
  /** True when the agent is mid-job. Distinct from queued > 0, which is work
   *  nobody has picked up yet. */
  busy: boolean;
  /** Jobs still WAITING — the in-flight one is not counted. Saturates at 19
   *  (the agent reads a limit(20) page), so treat a large value as "many". */
  queued: number;
  /** The first running job — kept for callers that show one. */
  current: AgentCurrentJob | null;
  /** Every job running right now. */
  running: AgentCurrentJob[];
  /** How many jobs this agent may run at once. 1 for an older agent. */
  slots: number;
  /** One short phrase for a status chip. */
  activity: string;
  /** The agent's own code version (short commit), '' from an agent too old to say. */
  version: string;
  /** Self-update (apps/poster-agent/updater.mjs): what it last did. */
  update: AgentUpdate | null;
  /** Free space on the server's profile drive (GB), null from an agent too old to say. */
  diskFreeGb: number | null;
}

export interface AgentUpdate {
  /** 'waiting' (for running jobs) | 'installing' | 'restarting' | 'installed' | 'failed' | 'rolled-back' */
  state: string;
  /** Short commit it is about. */
  target: string;
  message: string;
  atMs: number;
}

/** The agent stamps agents/agent every ~5s (including while posting). Older than
 *  this and we call it offline. */
export const ONLINE_WINDOW_MS = 20_000;

/** How long after Engage starts the sleeping server we still say "waking up"
 *  rather than "offline": a boot plus the agent coming up is 3–5 minutes. */
export const WAKING_WINDOW_MS = 8 * 60_000;

const toMs = (v: unknown): number =>
  v && typeof v === 'object' && 'toMillis' in v ? (v as { toMillis(): number }).toMillis() : 0;

const num = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v) ? v : 0);
const str = (v: unknown): string => (typeof v === 'string' ? v : '');

/** "45s" / "6m" — how long the current job has been running. */
function elapsed(startedAtMs: number, nowMs: number): string {
  const secs = Math.max(0, Math.round((nowMs - startedAtMs) / 1000));
  return secs < 60 ? `${secs}s` : `${Math.round(secs / 60)}m`;
}

function readCurrent(raw: unknown): AgentCurrentJob | null {
  if (!raw || typeof raw !== 'object') return null;
  const c = raw as Record<string, unknown>;
  if (!str(c.jobId)) return null;
  return {
    jobId: str(c.jobId),
    kind: str(c.kind),
    subreddit: str(c.subreddit),
    expectedUsername: str(c.expectedUsername),
    startedAtMs: num(c.startedAtMs),
    stage: str(c.stage) || 'working',
  };
}

export function readAgentStatus(
  agent: Record<string, unknown> | null | undefined,
  nowMs: number,
): AgentStatus {
  const seen = toMs(agent?.lastSeenAt);
  // nowMs is 0 on the very first render, before the caller's clock effect has
  // ticked. Treat that as "don't know yet" — i.e. offline — rather than letting
  // 0 - seen sail under the window and claim the agent is up.
  const online = nowMs > 0 && seen > 0 && nowMs - seen < ONLINE_WINDOW_MS;
  const queued = num(agent?.queued);
  const slots = Math.max(1, num(agent?.slots) || 1);
  // Only trust running jobs from a live agent — a stale doc describes jobs whose
  // process is gone (the agent clears both fields on its next start).
  const running = !online
    ? []
    : Array.isArray(agent?.running)
      ? (agent.running as unknown[]).map(readCurrent).filter((j): j is AgentCurrentJob => j !== null)
      : [readCurrent(agent?.current)].filter((j): j is AgentCurrentJob => j !== null);
  const current = running[0] ?? null;

  const describe = (job: AgentCurrentJob) => {
    const where = job.subreddit ? ` r/${job.subreddit}` : '';
    const stage = job.stage === 'posting' ? `posting${where}` : job.stage;
    return `${stage}${job.startedAtMs ? ` · ${elapsed(job.startedAtMs, nowMs)}` : ''}`;
  };

  const wokenAt = toMs(agent?.wakeRequestedAt);
  // A wake newer than the last heartbeat, and recent: the server is booting.
  const waking = !online && nowMs > 0 && wokenAt > seen && nowMs - wokenAt < WAKING_WINDOW_MS;
  // What AWS last said about the server (Engage's 5-minute check), trusted only
  // when newer than the last heartbeat: an agent that came back since has moved on.
  const serverState = toMs(agent?.serverStateAt) > seen ? str(agent?.serverState) : '';
  const serverOff = serverState === 'stopped' || serverState === 'stopping';
  const asleep = !online && !waking && (agent?.asleep === true || serverOff);

  let activity: string;
  if (waking) {
    activity = `waking up${queued > 0 ? ` · ${queued} waiting` : ''}`;
  } else if (asleep) {
    activity = 'asleep — wakes on the next task';
  } else if (!online) {
    activity = 'offline';
  } else if (running.length > 1) {
    // Too long to list every stage in a chip; the count and the slots say the
    // thing that matters, and the Accounts page lists each job.
    activity = `${running.length} of ${slots} running${queued > 0 ? ` · ${queued} waiting` : ''}`;
  } else if (current) {
    activity = `${describe(current)}${queued > 0 ? ` · ${queued} waiting` : ''}`;
  } else if (queued > 0) {
    activity = `${queued} queued`;
  } else {
    activity = 'idle';
  }

  const version = str((agent?.version as Record<string, unknown> | undefined)?.sha).slice(0, 7);
  const u = agent?.update as Record<string, unknown> | undefined;
  const update: AgentUpdate | null = u && str(u.state)
    ? { state: str(u.state), target: str(u.target).slice(0, 7), message: str(u.message), atMs: num(u.atMs) }
    : null;
  // Waiting to update is worth saying in the chip: it is why nothing new starts.
  if (online && update && (update.state === 'waiting' || update.state === 'installing')) {
    activity += update.state === 'waiting' ? ' · updating once these finish (no new jobs meanwhile)' : ' · installing an update';
  }

  const diskFree = Number((agent?.disk as Record<string, unknown> | undefined)?.freeGb);
  const diskFreeGb = Number.isFinite(diskFree) ? diskFree : null;
  return { online, asleep, waking, busy: running.length > 0, queued, current, running, slots, activity, version, update, diskFreeGb };
}
