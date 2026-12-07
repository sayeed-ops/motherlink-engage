import { NextResponse } from 'next/server';
import { requireProjectPermission, type Caller } from '@/server/auth';
import { withAuth, jsonBody } from '@/server/route';
import { archivePreviousBatch } from '@/modules/reddit/store';

// POST /api/projects/:projectId/reddit/items/archive
//
// Called after a fetch that brought new posts (since 2026-12-07; it used to be
// at the start of every Analyse run, which archived half a batch whenever an
// interrupted run was resumed): everything analysed before moves to the
// Archived tab. The client names the fetch's own posts in exceptItemIds;
// favourites and posts with an unposted draft are kept server-side regardless.
//
// Gated on items.analyze — it is part of the Analyse run, and it only ever
// changes processingStatus, which the same permission can already do per post.

interface Body {
  exceptItemIds?: unknown;
}

const strings = (v: unknown): string[] =>
  Array.isArray(v) ? v.filter((s): s is string => typeof s === 'string') : [];

type Ctx = { params: Promise<{ projectId: string }> };

export const POST = withAuth<Ctx>(async (req: Request, caller: Caller, ctx: Ctx) => {
  const { projectId } = await ctx.params;
  await requireProjectPermission(caller, projectId, 'items.analyze');

  const body = await jsonBody<Body>(req);
  const result = await archivePreviousBatch(projectId, strings(body.exceptItemIds));

  return NextResponse.json(result);
});
