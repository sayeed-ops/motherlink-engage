import { NextResponse } from 'next/server';
import { requireOwner, type Caller } from '@/server/auth';
import { withAuth } from '@/server/route';
import { revealAllCredentials } from '@/server/accountCredentials';
import { writeActivityLog } from '@/server/activityLog';

// GET /api/accounts/credentials — reveal EVERY account's logins for the central
// vault page. OWNER ONLY, decrypted on request, never cached, and the whole
// reveal is a single audit entry. (The one-time importer lives at
// /api/accounts/credentials/import; a single account's reveal/save lives at
// /api/accounts/[accountId]/credentials.)

export const dynamic = 'force-dynamic';

export const GET = withAuth(async (_req: Request, caller: Caller) => {
  requireOwner(caller);
  const rows = await revealAllCredentials();
  await writeActivityLog({
    caller,
    action: 'account.credentials_revealed',
    targetType: 'account',
    targetId: 'all',
    targetName: `all accounts (${rows.length})`,
    metadata: { accounts: rows.length },
  });
  return NextResponse.json({ rows }, { headers: { 'Cache-Control': 'no-store' } });
});
