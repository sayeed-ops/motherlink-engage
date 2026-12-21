import { NextResponse } from 'next/server';
import { requireOwner, type Caller } from '@/server/auth';
import { adminDb } from '@/server/admin';
import { badRequest, jsonBody, withAuth } from '@/server/route';
import { canStoreCredentials, revealCredentials, saveCredentials } from '@/server/accountCredentials';
import { CRED_FIELDS, type CredentialValues } from '@/modules/accounts/credentials';
import { writeActivityLog } from '@/server/activityLog';

// GET /api/accounts/[accountId]/credentials — reveal the account's logins
// (Gmail + passwords, recovery, 2FA notes). OWNER ONLY, decrypted on request,
// never cached, and every reveal is audited.
//
// PUT { fields, authenticatorAccountId } — the owner saves the vault. Each field
// is stored encrypted; an empty field is cleared. → { ok: true }

type Ctx = { params: Promise<{ accountId: string }> };

export const dynamic = 'force-dynamic';

export const GET = withAuth<Ctx>(async (_req: Request, caller: Caller, ctx: Ctx) => {
  requireOwner(caller);
  const { accountId } = await ctx.params;
  const account = await adminDb().collection('accounts').doc(accountId).get();
  if (!account.exists) return NextResponse.json({ error: 'No such account.' }, { status: 404 });
  const vault = await revealCredentials(accountId);
  await writeActivityLog({
    caller,
    action: 'account.credentials_revealed',
    targetType: 'account',
    targetId: accountId,
    targetName: String(account.get('label') ?? accountId),
  });
  return NextResponse.json(vault, { headers: { 'Cache-Control': 'no-store' } });
});

export const PUT = withAuth<Ctx>(async (req: Request, caller: Caller, ctx: Ctx) => {
  requireOwner(caller);
  const { accountId } = await ctx.params;
  if (!canStoreCredentials()) return badRequest('Credentials cannot be stored: encryption is not set up on this server.');
  const account = await adminDb().collection('accounts').doc(accountId).get();
  if (!account.exists) return NextResponse.json({ error: 'No such account.' }, { status: 404 });

  const body = await jsonBody<{ fields?: unknown; authenticatorAccountId?: unknown }>(req);
  const rawFields = (body.fields && typeof body.fields === 'object' ? body.fields : {}) as Record<string, unknown>;
  const fields: CredentialValues = {};
  for (const f of CRED_FIELDS) {
    const v = rawFields[f];
    if (typeof v === 'string') fields[f] = v;
    else if (v !== undefined) return badRequest(`\`${f}\` must be text.`);
  }
  const authRaw = body.authenticatorAccountId;
  if (authRaw !== undefined && typeof authRaw !== 'string') return badRequest('`authenticatorAccountId` must be text.');
  const authenticatorAccountId = String(authRaw ?? '').trim();
  // When it names a managed account, that account must exist (an id typo would
  // otherwise point the 2FA note at nothing).
  if (authenticatorAccountId) {
    const ref = await adminDb().collection('accounts').doc(authenticatorAccountId).get();
    if (!ref.exists) return badRequest('The chosen 2FA authenticator account does not exist.');
  }

  await saveCredentials(accountId, fields, authenticatorAccountId);
  await writeActivityLog({
    caller,
    action: 'account.credentials_edited',
    targetType: 'account',
    targetId: accountId,
    targetName: String(account.get('label') ?? accountId),
  });
  return NextResponse.json({ ok: true });
});
