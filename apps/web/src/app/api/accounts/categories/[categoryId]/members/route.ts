import { NextResponse } from 'next/server';
import { requireGlobalPermission, type Caller } from '@/server/auth';
import { withAuth, jsonBody, badRequest } from '@/server/route';
import { CategoryError, setMembers } from '@/server/accountCategories';

// POST /api/accounts/categories/:categoryId/members — { accountIds: string[], action: 'add' | 'remove' }
// Labels (or un-labels) many accounts at once.

type Ctx = { params: Promise<{ categoryId: string }> };

export const POST = withAuth<Ctx>(async (req: Request, caller: Caller, ctx: Ctx) => {
  requireGlobalPermission(caller, 'accounts.manage');
  const { categoryId } = await ctx.params;
  const body = await jsonBody<{ accountIds?: unknown; action?: unknown }>(req);
  try {
    return NextResponse.json({ updated: await setMembers(categoryId, body.accountIds, body.action) });
  } catch (err) {
    if (err instanceof CategoryError) return badRequest(err.message);
    throw err;
  }
});
