// Show what a failed posting job left behind: its last log lines, where the page
// was, any dialog in front of it, and the screenshot (written to a file).
//
//   node tools/job-evidence.mjs <jobId> [outDir]
//
// The agent saves this to jobs/{id}/evidence/failure when a comment or reply job
// fails (apps/poster-agent/failure-evidence.mjs). Read-only.
//
// Credential: ~/.config/motherlink-engage/admin.json (motherlink-engage project).

import { initializeApp, cert } from 'firebase-admin/app';
import { getFirestore } from 'firebase-admin/firestore';
import { readFileSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';

const [jobId, outDir = tmpdir()] = process.argv.slice(2);
if (!jobId) {
  console.error('usage: node tools/job-evidence.mjs <jobId> [outDir]');
  process.exit(1);
}
const sa = JSON.parse(readFileSync(join(homedir(), '.config', 'motherlink-engage', 'admin.json'), 'utf8'));
initializeApp({ credential: cert(sa) });
const db = getFirestore();

const job = (await db.collection('jobs').doc(jobId).get()).data();
const ev = (await db.collection('jobs').doc(jobId).collection('evidence').doc('failure').get()).data();
if (job) console.log(`job ${jobId}: ${job.kind || 'reply'} ${job.status} u/${job.expectedUsername || '?'} r/${job.subreddit || '?'}\n  error: ${job.error || '—'}`);
if (!ev) {
  console.log('No evidence saved for this job (it failed before the agent saved evidence, or did not fail).');
  process.exit(0);
}
console.log(`saved: ${ev.at?.toDate?.().toISOString() ?? '?'}  (deleted automatically after ${ev.expireAt?.toDate?.().toISOString().slice(0, 10) ?? '?'})`);
console.log(`page:  ${ev.url || '?'}  —  ${ev.title || ''}`);
if (ev.readError) console.log(`page read failed: ${ev.readError}`);
console.log(`dialogs: ${ev.dialogs?.length ? '\n  - ' + ev.dialogs.join('\n  - ') : 'none'}`);
if (ev.screenshot) {
  const file = join(outDir, `job-${jobId}.jpg`);
  writeFileSync(file, ev.screenshot);
  console.log(`screenshot: ${file}`);
} else {
  console.log(`screenshot: none${ev.screenshotSkipped ? ` (${ev.screenshotSkipped})` : ''}`);
}
console.log(`\nlast ${ev.logTail?.length || 0} log line(s):`);
for (const l of ev.logTail || []) console.log('  ' + l);
