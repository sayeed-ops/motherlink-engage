import { NextResponse } from 'next/server';
import { requireOwner, type Caller } from '@/server/auth';
import { adminDb } from '@/server/admin';
import { jsonBody, withAuth, badRequest } from '@/server/route';
import { canStoreCredentials, fillMissingCredentials } from '@/server/accountCredentials';
import { openAccountComment } from '@/server/profileTasks';
import { parseCredentials, parsedFields } from '@/modules/accounts/parseCredentials';
import { credentialSummary } from '@/modules/accounts/credentials';
import { writeActivityLog } from '@/server/activityLog';

// POST /api/accounts/credentials/import  { commit?: boolean }
//
// One-time migration: read where logins live today — the plaintext `notes` and
// the encrypted `comment` — parse them, and fill any EMPTY vault field. Owner
// only. It never overwrites a field already stored, and the plaintext stays on
// the server: the response names only WHICH fields were (or would be) filled per
// account, never a value. commit:false (default) is a dry run.

export const dynamic = 'force-dynamic';

export const POST = withAuth(async (req: Request, caller: Caller) => {
  requireOwner(caller);
  if (!canStoreCredentials()) return badRequest('Encryption is not set up on this server, so credentials cannot be stored.');
  const body = await jsonBody<{ commit?: unknown }>(req).catch(() => ({ commit: false }));
  const commit = body.commit === true;

  const accounts = await adminDb().collection('accounts').get();
  const results: { accountId: string; label: string; alreadyFilled: string[]; parsed: string[]; filled: string[] }[] = [];

  for (const doc of accounts.docs) {
    const notes = String(doc.get('notes') ?? '');
    const comment = await openAccountComment(doc.id).catch(() => '');
    if (!notes.trim() && !comment.trim()) continue;

    // Comment first — it is the maintained remark; notes is older scratch.
    const parsed = parseCredentials(comment, notes);
    const parsedList = parsedFields(parsed);
    if (!parsedList.length) continue;

    const already = credentialSummary(doc.data()).filled;
    const filled = commit ? await fillMissingCredentials(doc.id, parsed) : parsedList.filter((f) => !already.includes(f));
    results.push({ accountId: doc.id, label: String(doc.get('label') ?? doc.id), alreadyFilled: already, parsed: parsedList, filled });
  }

  if (commit) {
    const touched = results.filter((r) => r.filled.length);
    await writeActivityLog({
      caller,
      action: 'account.credentials_imported',
      targetType: 'account',
      targetId: 'bulk',
      targetName: `${touched.length} account(s)`,
      metadata: { accounts: touched.length, fields: touched.reduce((n, r) => n + r.filled.length, 0) },
    });
  }

  return NextResponse.json({ commit, accounts: results }, { headers: { 'Cache-Control': 'no-store' } });
});
