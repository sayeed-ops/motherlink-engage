'use client';

import { useEffect, useMemo, useState } from 'react';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { Plus, Users, Trash2, X, Flame, ArrowRight, Globe, TriangleAlert, Package, KeyRound } from 'lucide-react';
import PageHeader from '@/components/PageHeader';
import AgentControls from '@/components/AgentControls';
import ActivityList from '@/components/ActivityList';
import AccountForm, { EMPTY_ACCOUNT_FORM } from '@/components/AccountForm';
import DeleteAccountDialog from '@/components/DeleteAccountDialog';
import CredentialDialog from '@/components/CredentialDialog';
import CommunityPackDialog from '@/components/CommunityPackDialog';
import AccountProfileStatus, { readProvisioning, type Provisioning } from '@/components/AccountProfileStatus';
import { subscribe, q } from '@/lib/data';
import { accountPostGate } from '@/modules/reddit/accountGate';
import { useAuth } from '@/lib/context/AuthContext';
import type { AccountStats, RedditAccountStatus } from '@/modules/reddit/types';
import { humanCheckHeadline, humanCheckOf } from '@/modules/accounts/humanCheck';
import { accountPlatform, handleOf, PLATFORM_LABEL, type AccountPlatform } from '@/modules/accounts/platform';
import { TRUST_LEVEL_LABEL } from '@/modules/shopify/forumUser';
import { READY_AFTER_DAYS, READY_WARMUP_DAYS, warmupReadiness } from '@/modules/reddit/warmupReadiness';
import { flagOf, placeOf, type AccountProxyIp } from '@/modules/accounts/proxyPool';
import { normalizeCommunityList } from '@/modules/reddit/subreddits';
import { joinedCommunities } from '@/modules/reddit/joined';
import { autopilotTabHref, useHoldsReport } from '@/components/CommentHolds';
import {
  BulkCategoryBar,
  CategoryBadges,
  CategoryFilterBar,
  ManageCategoriesDialog,
  useAccountCategories,
} from '@/components/AccountCategories';
import { categoriesOf, matchesCategoryFilter } from '@/modules/accounts/categories';
import { healthFlagsOf, type HealthFlag } from '@/modules/accounts/health';
import { apiPost } from '@/lib/api';

// Posting identities — the Reddit accounts the tool can post FROM.
//
// This page is the roster + create surface. Each card links into the account's
// own page (/accounts/:id) where its Dashboard (karma/subs/activity) and Settings
// live. No credentials are stored here — the login lives in the account's AdsPower
// profile; `username` is only the wrong-account safeguard. Reads go straight to
// Firestore; every write goes through a server route gated on accounts.manage.

const STATUS_BADGE: Record<RedditAccountStatus, string> = {
  active: 'badge-success',
  warming: 'badge-warning',
  flagged: 'badge-warning',
  banned: 'badge',
};

interface Account {
  accountId: string;
  platform: AccountPlatform;
  trustLevel: number | null;
  label: string;
  username: string;
  adsPowerProfileId: string;
  status: RedditAccountStatus;
  dailyCap: number;
  minIntervalMinutes: number;
  karma: number;
  capturedKarma: number | null;
  notes: string;
  postCountToday: number;
  postCountResetAtMs: number;
  lastPostAtMs: number;
  warmupDays: number;
  /** Reddit asked it to prove it is human and nobody has marked it solved. */
  humanCheckOpen: boolean;
  humanCheckLine: string;
  /** Its AdsPower profile being created from Engage, or why that failed. */
  provisioning: Provisioning;
  /** Communities on its warm-up list, and whether comments are allowed there. */
  communities: { name: string; comment: boolean }[];
  /** Communities it has joined. */
  joined: string[];
  /** An encrypted comment is stored (only the owner can read it). */
  hasComment: boolean;
  createdAtMs: number;
  warmupDaysDone: number;
  proxyIp: AccountProxyIp | null;
  /** Ids of the categories it is in (modules/accounts/categories). */
  categories: string[];
  /** Health flags the agent raised (modules/accounts/health). */
  health: HealthFlag[];
}

const ms = (v: unknown): number =>
  v && typeof v === 'object' && 'toMillis' in v ? (v as { toMillis(): number }).toMillis() : 0;

export default function AccountsPage() {
  const { profile } = useAuth();
  const router = useRouter();
  const canManage =
    profile?.role === 'owner' ||
    profile?.role === 'admin' ||
    !!profile?.globalPermissions?.includes('accounts.manage');

  const [raw, setRaw] = useState<Record<string, unknown>[] | null>(null);
  const [showForm, setShowForm] = useState(false);
  // Accounts (the roster) or Activity (everything every account did).
  const [view, setView] = useState<'accounts' | 'activity'>('accounts');
  // Reddit and Shopify identities share one collection; the tab keeps each
  // platform's roster — and its platform-specific links — apart.
  const [platform, setPlatform] = useState<AccountPlatform>('reddit');
  const [error, setError] = useState<string | null>(null);
  // Tick so the gate's time-based states (interval, rolling window) re-evaluate.
  //
  // Advanced only from callbacks — the tick, or a snapshot — never from the
  // effect body and never during render, both of which the react-hooks rules
  // forbid (setState-in-effect cascades a render; Date.now() in render is
  // impure). Stamping it in the snapshot callback also means `now` is non-zero
  // by the time there is anything to render, since the cards only appear once
  // `raw` is set by that same callback. So the gate below never sees 0 — which
  // matters, because 0 would make every account that has posted read as
  // "too soon".
  const [now, setNow] = useState(0);

  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), 10000);
    const unsub = subscribe<Record<string, unknown>>(
      q.accounts(),
      (rows) => {
        setRaw(rows);
        setNow(Date.now());
      },
      (e) => setError(e.message),
    );
    return () => {
      clearInterval(t);
      unsub();
    };
  }, []);

  const accounts = useMemo<Account[] | null>(() => {
    if (raw === null) return null;
    return raw
      .map((a) => {
        const stats = a.stats as AccountStats | undefined;
        return {
          accountId: a.id as string,
          platform: accountPlatform(a),
          trustLevel: ((a.forumStats as { trustLevel?: number | null } | undefined)?.trustLevel ?? null) as number | null,
          label: (a.label as string) ?? '',
          username: (a.username as string) ?? '',
          adsPowerProfileId: (a.adsPowerProfileId as string) ?? '',
          status: (a.status as RedditAccountStatus) ?? 'warming',
          dailyCap: (a.dailyCap as number) ?? 0,
          minIntervalMinutes: (a.minIntervalMinutes as number) ?? 0,
          karma: (a.karma as number) ?? 0,
          capturedKarma: stats ? stats.totalKarma : null,
          notes: (a.notes as string) ?? '',
          postCountToday: (a.postCountToday as number) ?? 0,
          postCountResetAtMs: ms(a.postCountResetAt),
          lastPostAtMs: ms(a.lastPostAt),
          warmupDays: ((a.warmupPlan as { days?: unknown[] } | undefined)?.days?.length as number) ?? 0,
          humanCheckOpen: humanCheckOf(a)?.status === 'open',
          humanCheckLine: humanCheckOf(a)?.status === 'open' ? humanCheckHeadline(humanCheckOf(a)!) : '',
          createdAtMs: ms(a.createdAt),
          proxyIp: (a.proxyIp as AccountProxyIp | undefined) ?? null,
          warmupDaysDone: Number((a.warmupProgress as { days?: number } | undefined)?.days ?? 0),
          provisioning: readProvisioning(a.provisioning),
          hasComment: a.hasComment === true,
          communities: normalizeCommunityList(a.warmupCommunities).map((c) => ({ name: c.name, comment: c.roles.includes('comment') })),
          joined: joinedCommunities(a),
          categories: categoriesOf(a),
          health: healthFlagsOf(a),
        };
      })
      .sort((x, y) => x.label.localeCompare(y.label));
  }, [raw]);

  // Categories: the catalogue, the filter, and the bulk-label selection.
  const { categories, reload: reloadCategories } = useAccountCategories();
  const [catFilter, setCatFilter] = useState<string[]>([]);
  const [manageCats, setManageCats] = useState(false);
  const [selecting, setSelecting] = useState(false);
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const knownCats = new Set(categories.map((c) => c.categoryId));
  const onPlatform = (accounts ?? []).filter((a) => a.platform === platform);
  const catCounts = new Map<string, number>();
  for (const a of onPlatform) for (const c of a.categories) catCounts.set(c, (catCounts.get(c) ?? 0) + 1);
  const uncategorised = onPlatform.filter((a) => !a.categories.some((c) => knownCats.has(c))).length;
  const shown = onPlatform.filter((a) => matchesCategoryFilter(a.categories, catFilter, knownCats));
  // Counts across both platforms, for the manage dialog.
  const allCatCounts = new Map<string, number>();
  for (const a of accounts ?? []) for (const c of a.categories) allCatCounts.set(c, (allCatCounts.get(c) ?? 0) + 1);
  const toggleSelected = (id: string) =>
    setSelected((s) => {
      const n = new Set(s);
      if (n.has(id)) n.delete(id);
      else n.add(id);
      return n;
    });
  // The account being deleted, by id; the dialog reads its raw document.
  const [deleting, setDeleting] = useState<string | null>(null);
  const deletingRaw = deleting ? (raw ?? []).find((r) => r.id === deleting) : undefined;
  const [showPacks, setShowPacks] = useState(false);
  // The account whose logins are open in the credentials popup (owner only).
  const [credsFor, setCredsFor] = useState<string | null>(null);
  const credsLabel = credsFor ? (accounts ?? []).find((a) => a.accountId === credsFor)?.label ?? 'Account' : '';
  // Comment holds and karma checks due (server/commentHolds.ts), by account.
  const { report: holdsReport } = useHoldsReport();
  const holdsOf = new Map((holdsReport?.accounts ?? []).map((h) => [h.accountId, h.holds]));


  return (
    <>
      <PageHeader
        title="Accounts"
        description="The Reddit and Shopify Community identities the tool can post from. Each posts through an AdsPower profile on a sticky IP. Logins live in the profile; a comment, if added, is stored encrypted and only the owner can read it."
        action={
          canManage && !showForm ? (
            <div className="row">
              <button className="btn btn-secondary btn-sm" onClick={() => setShowPacks(true)}>
                <Package size={14} /> Community packs
              </button>
              <Link href="/accounts/proxies" className="btn btn-secondary btn-sm">
                <Globe size={14} /> Proxies
              </Link>
              {profile?.role === 'owner' && (
                <Link href="/accounts/credentials" className="btn btn-secondary btn-sm">
                  <KeyRound size={14} /> Credentials
                </Link>
              )}
              <button className="btn btn-primary btn-sm" onClick={() => setShowForm(true)}>
                <Plus size={14} /> Add account
              </button>
            </div>
          ) : undefined
        }
      />

      {deleting && deletingRaw && (
        <DeleteAccountDialog
          accountId={deleting}
          label={String(deletingRaw.label ?? 'Account')}
          account={deletingRaw}
          onClose={() => setDeleting(null)}
          onDeleted={() => setDeleting(null)}
        />
      )}

      {manageCats && (
        <ManageCategoriesDialog
          categories={categories}
          counts={allCatCounts}
          onChanged={reloadCategories}
          onClose={() => setManageCats(false)}
        />
      )}

      {credsFor && profile?.role === 'owner' && (
        <CredentialDialog key={credsFor} accountId={credsFor} label={credsLabel} onClose={() => setCredsFor(null)} />
      )}

      {showPacks && (
        <CommunityPackDialog
          accounts={(accounts ?? [])
            .filter((a) => a.platform === 'reddit')
            .map((a) => ({ accountId: a.accountId, label: a.label, username: a.username, status: a.status, communities: a.communities, joined: a.joined }))}
          onClose={() => setShowPacks(false)}
        />
      )}

      <div className="sections">
        <AgentControls />

        <div className="tabs" style={{ marginBottom: 0 }}>
          {(
            [
              ['accounts', 'Accounts'],
              ['activity', 'Activity'],
            ] as const
          ).map(([id, label]) => (
            <button
              key={id}
              className={`tab ${view === id ? 'active' : ''}`}
              onClick={() => setView(id)}
              style={{ background: 'none', border: 'none', cursor: 'pointer' }}
            >
              {label}
            </button>
          ))}
        </div>

        {view === 'activity' && <ActivityList />}

        {view === 'accounts' && (
          <>
        {error && !showForm && <p className="text-error small">{error}</p>}

        {showForm && (
          <section className="card">
            <div className="card-head">
              <h3>New account</h3>
              <button className="btn btn-ghost btn-sm btn-icon" onClick={() => setShowForm(false)} aria-label="Close">
                <X size={14} />
              </button>
            </div>
            <AccountForm
              mode="create"
              initial={{ ...EMPTY_ACCOUNT_FORM, platform }}
              onDone={() => setShowForm(false)}
              onCancel={() => setShowForm(false)}
            />
          </section>
        )}

        <div className="tabs-inline">
          {(['reddit', 'shopify'] as const).map((p) => (
            <button key={p} className={`chip-tab ${platform === p ? 'active' : ''}`} onClick={() => setPlatform(p)}>
              {PLATFORM_LABEL[p]}
              <span className="chip-count">{accounts?.filter((a) => a.platform === p).length ?? 0}</span>
            </button>
          ))}
        </div>


        {accounts !== null && (categories.length > 0 || canManage) && (
          <CategoryFilterBar
            categories={categories}
            counts={catCounts}
            uncategorised={uncategorised}
            filter={catFilter}
            onFilter={setCatFilter}
            canManage={canManage}
            onManage={() => setManageCats(true)}
            selecting={selecting}
            onToggleSelect={() => {
              setSelecting((v) => !v);
              setSelected(new Set());
            }}
          />
        )}

        {selecting && canManage && (
          <BulkCategoryBar
            categories={categories}
            selected={selected}
            shownIds={shown.map((a) => a.accountId)}
            onSelect={setSelected}
            onCreated={reloadCategories}
          />
        )}

        {accounts === null && <p className="text-dim small">Loading…</p>}

        {accounts && onPlatform.length > 0 && shown.length === 0 && (
          <p className="text-dim small">No accounts in the picked categories.</p>
        )}

        {accounts && onPlatform.length === 0 && !showForm && (
          <div className="card">
            <div className="empty">
              <Users size={20} className="text-faint" />
              <p>No {PLATFORM_LABEL[platform]} accounts yet.</p>
              <p className="text-dim small">
                {canManage
                  ? `Add the ${PLATFORM_LABEL[platform]} accounts you'll post replies from.`
                  : 'No posting identities have been added.'}
              </p>
            </div>
          </div>
        )}

        {shown.length > 0 && (
          <div className="account-grid">
            {shown.map((a) => {
              const gate = accountPostGate(a, now);
              return (
                <article
                  key={a.accountId}
                  className="card acct-card"
                  onClick={(e) => {
                    // The whole card opens the account (or toggles it while selecting);
                    // its own links, buttons and fields keep their own clicks.
                    const t = e.target as HTMLElement;
                    if (t.closest('a, button, input, textarea, select, label, pre')) return;
                    if (window.getSelection()?.toString()) return;
                    if (selecting) toggleSelected(a.accountId);
                    else router.push(`/accounts/${a.accountId}`);
                  }}
                  style={selecting && selected.has(a.accountId) ? { outline: '2px solid var(--primary)', outlineOffset: -1 } : undefined}
                >
                  <div className="acct-head">
                    {selecting && (
                      <input
                        type="checkbox"
                        aria-label={`Select ${a.label}`}
                        checked={selected.has(a.accountId)}
                        onChange={() => toggleSelected(a.accountId)}
                        style={{ width: 16, height: 16, margin: '2px 0 0', flex: 'none' }}
                      />
                    )}
                    <div className="acct-id">
                      <Link href={`/accounts/${a.accountId}`} className="strong-link acct-name">
                        {a.label}
                      </Link>
                    </div>
                    <span className={`badge ${STATUS_BADGE[a.status]}`}>{a.status}</span>
                  </div>
                  {(() => {
                    // Two layers in one grid cell: handle/IP + tags normally, the
                    // stats while hovered. The cell is as tall as the taller layer,
                    // so hovering never changes the card's size.
                    const holds = holdsOf.get(a.accountId) ?? [];
                    const ready = warmupReadiness(a.createdAtMs, a.warmupDaysDone, now);
                    const warming = a.platform === 'reddit' && a.status === 'warming';
                    const shortDate = (t: number) => new Date(t).toLocaleDateString(undefined, { day: 'numeric', month: 'short' });
                    const cells: { label: string; value: string; title?: string; tone?: 'warning' }[] = [
                      {
                        label: 'Replies left',
                        value: `${gate.remainingToday} / ${a.dailyCap}`,
                        title: `Project replies it may still post in the rolling 24 hours (warm-ups and autopilot comments are not counted).${gate.ok ? '' : ` ${gate.reason}`}`,
                        tone: gate.ok ? undefined : 'warning',
                      },
                      { label: 'Reply gap', value: `${a.minIntervalMinutes}m`, title: 'Minimum time between two project replies' },
                      a.platform === 'reddit'
                        ? a.capturedKarma !== null
                          ? { label: 'Karma', value: a.capturedKarma.toLocaleString() }
                          : { label: 'Karma', value: `${a.karma}*`, title: 'Not read from Reddit yet' }
                        : {
                            label: 'Trust',
                            value: a.trustLevel !== null ? String(a.trustLevel) : '?',
                            title: a.trustLevel !== null ? TRUST_LEVEL_LABEL[a.trustLevel] : 'Trust level not read',
                          },
                      warming
                        ? {
                            label: 'Warm-up',
                            value: `${Math.min(a.warmupDaysDone, READY_WARMUP_DAYS)} / ${READY_WARMUP_DAYS}`,
                            title: `Day ${Math.min(ready.ageDays, READY_AFTER_DAYS)} of ${READY_AFTER_DAYS}`,
                          }
                        : holds.length
                          ? { label: 'Karma hold', value: String(holds.length), title: `Comments waiting for enough karma: ${holds.map((h) => `r/${h.subreddit}`).join(', ')}` }
                          : { label: 'Last post', value: a.lastPostAtMs ? shortDate(a.lastPostAtMs) : '—', title: a.lastPostAtMs ? new Date(a.lastPostAtMs).toLocaleString() : undefined },
                      {
                        label: 'AdsPower',
                        value: a.adsPowerProfileId || (a.provisioning.state === 'creating' ? 'creating…' : '—'),
                      },
                      warming && holds.length
                        ? { label: 'Karma hold', value: String(holds.length), title: `Comments waiting for enough karma: ${holds.map((h) => `r/${h.subreddit}`).join(', ')}` }
                        : warming
                          ? { label: 'Last post', value: a.lastPostAtMs ? shortDate(a.lastPostAtMs) : '—', title: a.lastPostAtMs ? new Date(a.lastPostAtMs).toLocaleString() : undefined }
                          : { label: 'Day', value: `${ready.ageDays}`, title: 'Days since the account was added' },
                    ];
                    return (
                      <div className="acct-body">
                        <div className="acct-layer acct-layer-meta">
                          <div className="acct-meta small">
                            {a.username ? handleOf(a.platform, a.username) : 'no username'}
                            {a.proxyIp && (
                              <>
                                {' · '}
                                <span title={`${placeOf(a.proxyIp)} · ${a.proxyIp.org}`}>
                                  {flagOf(a.proxyIp.country)} <code>{a.proxyIp.ip}</code>
                                </span>
                                {a.proxyIp.changed && (
                                  <TriangleAlert size={12} className="text-warning" style={{ marginLeft: 4, verticalAlign: '-2px' }} />
                                )}
                              </>
                            )}
                          </div>
                          {a.notes && <div className="acct-note small">{a.notes}</div>}
                          <CategoryBadges ids={a.categories} categories={categories} />
                        </div>
                        <div className="acct-layer acct-layer-stats">
                          {cells.map((c) => (
                            <div key={c.label} className="acct-cell" title={c.title}>
                              <span className="acct-cell-label">{c.label}</span>
                              <span className={`acct-cell-value ${c.tone === 'warning' ? 'text-warning' : ''}`}>{c.value}</span>
                            </div>
                          ))}
                        </div>
                      </div>
                    );
                  })()}
                  {a.health.length > 0 && <HealthFlags accountId={a.accountId} flags={a.health} canManage={canManage} />}
                  {a.humanCheckOpen && (
                    <Link href={`/accounts/${a.accountId}`} className="alert alert-error small" style={{ margin: '8px 0 0', textDecoration: 'none' }}>
                      {a.humanCheckLine}
                    </Link>
                  )}
                  {(() => {
                    const due = (holdsOf.get(a.accountId) ?? []).filter((h) => h.due).length;
                    return due ? (
                      <Link href={autopilotTabHref(a.accountId)} className="badge badge-warning" style={{ marginTop: 8, textDecoration: 'none' }}>
                        karma check due ({due})
                      </Link>
                    ) : null;
                  })()}

                  <AccountProfileStatus
                    accountId={a.accountId}
                    label={a.label}
                    hasProfile={!!a.adsPowerProfileId}
                    hasComment={a.hasComment}
                    provisioning={a.provisioning}
                  >
                    {a.platform === 'reddit' && (
                      <Link
                        href={`/accounts/${a.accountId}/warmup`}
                        className="btn btn-ghost btn-sm btn-icon acct-icon"
                        title={a.warmupDays > 0 ? `Warm-up (${a.warmupDays}-day plan)` : 'Warm-up'}
                        aria-label="Warm-up"
                      >
                        <Flame size={14} />
                      </Link>
                    )}
                    {profile?.role === 'owner' && (
                      <button
                        className="btn btn-ghost btn-sm btn-icon acct-icon"
                        onClick={() => setCredsFor(a.accountId)}
                        title="Credentials"
                        aria-label="Credentials"
                      >
                        <KeyRound size={14} />
                      </button>
                    )}
                    {canManage && (
                      <button
                        className="btn btn-ghost btn-sm btn-icon acct-icon acct-icon-danger"
                        onClick={() => setDeleting(a.accountId)}
                        title="Delete account"
                        aria-label="Delete account"
                      >
                        <Trash2 size={14} />
                      </button>
                    )}
                    <Link href={`/accounts/${a.accountId}`} className="btn btn-ghost btn-sm btn-icon acct-icon" title="Open" aria-label="Open">
                      <ArrowRight size={14} />
                    </Link>
                  </AccountProfileStatus>
                </article>
              );
            })}
          </div>
        )}
          </>
        )}
      </div>
    </>
  );
}

/**
 * Health flags on an account card. A flag nobody has acknowledged is a red
 * alert with a "Seen" button; once seen it is a quiet badge (its category stays
 * for filtering). The account keeps working either way — the operator decides.
 */
function HealthFlags({ accountId, flags, canManage }: { accountId: string; flags: HealthFlag[]; canManage: boolean }) {
  const [busy, setBusy] = useState('');
  const seen = async (key: string) => {
    setBusy(key);
    try {
      await apiPost(`/api/accounts/${accountId}/health/seen`, { key });
    } catch {
      // the snapshot shows the result; a failure just leaves the alert up
    } finally {
      setBusy('');
    }
  };
  const when = (t: number) => (t ? new Date(t).toLocaleDateString(undefined, { day: 'numeric', month: 'short' }) : '');
  return (
    <div style={{ marginTop: 8, display: 'flex', flexWrap: 'wrap', gap: 6 }}>
      {flags.map((f) =>
        f.seen ? (
          <span key={f.key} className="badge badge-no-dot" title={`${f.message || f.text}${f.lastSeenAtMs ? ` · last seen ${when(f.lastSeenAtMs)}` : ''}`}>
            <TriangleAlert size={11} style={{ marginRight: 3, verticalAlign: '-1px' }} />
            {f.label}
          </span>
        ) : (
          <div key={f.key} className="alert alert-error small" style={{ margin: 0, width: '100%', display: 'flex', alignItems: 'center', gap: 8 }}>
            <span style={{ flex: 1 }}>
              <strong>{f.label}</strong>
              {f.firstSeenAtMs ? ` · since ${when(f.firstSeenAtMs)}` : ''}
              {f.text && <span className="text-dim"> — {f.text}</span>}
              {f.message && <span style={{ display: 'block', marginTop: 4 }}>Reddit’s message: {f.message}</span>}
            </span>
            {canManage && (
              <button type="button" className="btn btn-sm" disabled={busy === f.key} onClick={() => seen(f.key)}>
                Seen
              </button>
            )}
          </div>
        ),
      )}
    </div>
  );
}
