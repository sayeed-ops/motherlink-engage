import { NextResponse } from 'next/server';
import { requireGlobalPermission, type Caller } from '@/server/auth';
import { withAuth, jsonBody, badRequest } from '@/server/route';
import { CategoryError, createCategory, listCategories } from '@/server/accountCategories';

// GET  /api/accounts/categories — the category list (any signed-in user; no secrets).
// POST /api/accounts/categories — add one: { name, color? }. Needs accounts.manage.

export const GET = withAuth(async () => {
  return NextResponse.json({ categories: await listCategories() }, { headers: { 'Cache-Control': 'no-store' } });
});

export const POST = withAuth(async (req: Request, caller: Caller) => {
  requireGlobalPermission(caller, 'accounts.manage');
  const body = await jsonBody<{ name?: unknown; color?: unknown }>(req);
  try {
    return NextResponse.json({ category: await createCategory(body.name, body.color) }, { status: 201 });
  } catch (err) {
    if (err instanceof CategoryError) return badRequest(err.message);
    throw err;
  }
});
