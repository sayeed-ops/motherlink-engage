import { NextResponse } from 'next/server';
import { requireGlobalPermission, type Caller } from '@/server/auth';
import { withAuth, jsonBody, badRequest } from '@/server/route';
import { CategoryError, deleteCategory, updateCategory } from '@/server/accountCategories';

// PATCH  /api/accounts/categories/:categoryId — { name?, color?, move?: 'up' | 'down' }
// DELETE /api/accounts/categories/:categoryId — removes it from every account too.

type Ctx = { params: Promise<{ categoryId: string }> };

export const PATCH = withAuth<Ctx>(async (req: Request, caller: Caller, ctx: Ctx) => {
  requireGlobalPermission(caller, 'accounts.manage');
  const { categoryId } = await ctx.params;
  const body = await jsonBody<{ name?: unknown; color?: unknown; move?: unknown }>(req);
  try {
    await updateCategory(categoryId, body);
    return NextResponse.json({ ok: true });
  } catch (err) {
    if (err instanceof CategoryError) return badRequest(err.message);
    throw err;
  }
});

export const DELETE = withAuth<Ctx>(async (_req: Request, caller: Caller, ctx: Ctx) => {
  requireGlobalPermission(caller, 'accounts.manage');
  const { categoryId } = await ctx.params;
  return NextResponse.json({ deleted: true, accountsUpdated: await deleteCategory(categoryId) });
});
