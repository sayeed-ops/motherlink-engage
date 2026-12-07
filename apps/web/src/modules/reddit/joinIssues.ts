// Joins a warm-up session tried and did not get, read from its trace. Shown on
// the session's own row in Activity (server/activityFeed.ts, ActivityList).

export interface JoinIssue {
  subreddit: string;
  reason: string;
  detail: string;
  /** A later session joined it, or found it already joined. Set by the feed. */
  resolved?: boolean;
}

/** Plain words for the agent's join outcomes. */
export const JOIN_REASON_LABEL: Record<string, string> = {
  unconfirmed: 'Clicked Join, but Reddit did not show it as joined',
  'community-rejected': 'Refused by the community check',
  'community-unreadable': 'Community page could not be read',
  'no-button': 'No Join button on the page',
  'wrong-page': 'Was not on the community’s page',
  'click-missed': 'The click did not land',
  'state-unknown': 'Could not tell whether it was already joined, so did not click',
  'no-subreddit': 'No community given',
};

/** Outcomes that are not a problem. */
const OK = new Set(['already-joined', 'dry-run']);

export function joinIssuesOf(trace: unknown): JoinIssue[] {
  if (!Array.isArray(trace)) return [];
  const out: JoinIssue[] = [];
  for (const t of trace as Record<string, unknown>[]) {
    if (t?.type !== 'join_subreddit' || t.joined === true || t.dryRun === true) continue;
    const reason = String(t.reason ?? 'unknown');
    if (OK.has(reason)) continue;
    out.push({
      subreddit: String(t.subreddit ?? '').toLowerCase(),
      reason,
      detail: String(t.detail ?? t.checkReason ?? '').slice(0, 300),
    });
  }
  return out;
}
