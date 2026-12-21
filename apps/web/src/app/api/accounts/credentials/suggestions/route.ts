import { NextResponse } from 'next/server';
import { requireOwner, type Caller } from '@/server/auth';
import { withAuth } from '@/server/route';
import { credentialSuggestions } from '@/server/accountCredentials';
import { writeActivityLog } from '@/server/activityLog';

// GET /api/accounts/credentials/suggestions — the distinct provider and 2FA-email
// values across ALL accounts, so the vault form can offer a value typed on one
// account as a pick on every other. OWNER ONLY (these fields are sealed, so this
// decrypts them), never cached, audited as one entry. Passwords and 2FA keys are
// never read here.

export const dynamic = 'force-dynamic';

export const GET = withAuth(async (_req: Request, caller: Caller) => {
  requireOwner(caller);
  const suggestions = await credentialSuggestions();
  await writeActivityLog({
    caller,
    action: 'account.credentials_revealed',
    targetType: 'account',
    targetId: 'suggestions',
    targetName: 'login pick-lists (providers, 2FA emails)',
  });
  return NextResponse.json({ suggestions }, { headers: { 'Cache-Control': 'no-store' } });
});
