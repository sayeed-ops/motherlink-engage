// ============================================================
// Self-update — the agent keeps its own code current with `main`.
//
// Only where AUTO_UPDATE=1 (set in the server's .env by UPDATE.bat). The Mac
// copy never updates itself.
//
// The rules (operator, 28 Dec 2026): automatic, never kill anything, keep the
// earlier version to fall back to.
//
//   1. Every ~10 min, ask GitHub which commit `main` is on and what the
//      apps/poster-agent folder looks like there (its tree hash). Same tree as
//      installed → nothing to do (most commits touch only the web app).
//   2. Different → `pending`. The main loop stops claiming new jobs and lets the
//      running ones finish. Nothing is stopped; there is no time limit — with no
//      new claims, the slots empty on their own.
//   3. Idle → download that exact commit, check every .mjs with `node --check`,
//      install packages in the STAGING copy if package files changed, copy the
//      current code (and node_modules) aside to ../poster-agent-prev, put the new
//      files in place, and exit. The supervisor restarts the agent on the new code.
//   4. Fallback (supervisor.mjs): if the new agent exits within 3 minutes of its
//      first start, the supervisor puts poster-agent-prev back, marks that commit
//      "skip", and restarts on the old code. The skip lasts until `main` moves on.
//
// Never touched: .env, the server's own extra files (keep-alive.ps1 …), anything
// not in the repo. Files removed from the repo are left in place (harmless).
//
// Node built-ins only; runs on the Windows server (tar.exe ships with Windows
// Server 2019+ / Windows 10), with a PowerShell zip fallback.
// ============================================================

import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { existsSync, readFileSync, writeFileSync, mkdirSync, rmSync, copyFileSync, readdirSync, statSync, renameSync, unlinkSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { tmpdir } from 'node:os';

const run = promisify(execFile);

const AGENT_DIR = dirname(fileURLToPath(import.meta.url));
const PARENT = dirname(AGENT_DIR);
export const PREV_DIR = join(PARENT, 'poster-agent-prev');
const STAGE_DIR = join(PARENT, 'poster-agent-update');
export const VERSION_FILE = join(AGENT_DIR, '.version.json');
export const VERIFY_FILE = join(AGENT_DIR, '.update-verify.json');
export const SKIP_FILE = join(AGENT_DIR, '.update-skip.json');
// Written before an install starts and removed when it ends either way. Found at
// startup, it means the agent died part-way through an install (the 28 Dec loop:
// a native crash that no try/catch sees) — put the earlier version back if
// anything was copied, and never try that commit again.
export const ATTEMPT_FILE = join(AGENT_DIR, '.update-attempt.json');

const REPO = process.env.AUTO_UPDATE_REPO || 'sayeed-ops/motherlink-engage';
const BRANCH = process.env.AUTO_UPDATE_BRANCH || 'main';
const SUBDIR = 'apps/poster-agent';
const CHECK_EVERY_MS = 10 * 60_000;
// Never copied over, never copied aside: secrets and per-machine state.
const KEEP_LOCAL = new Set(['.env', 'node_modules', '.version.json', '.update-verify.json', '.update-skip.json', '.update-attempt.json']);

// ONE FILE AT A TIME, never fs.cpSync. On the server's Node 24 (Windows),
// cpSync of a folder kills the whole process with 0xC0000409 (3221225505) —
// a native crash, so no try/catch sees it. Proven on the server 28 Dec: cpSync
// crashed, the same copy file by file worked. Exported for the supervisor.
export function copyFile(src, dst) {
  mkdirSync(dirname(dst), { recursive: true });
  copyFileSync(src, dst);
}
/** Copy every file under `src` into `dst`, skipping top-level names in `skipTop`
 *  and any node_modules folder. */
export function copyTree(src, dst, skipTop = new Set()) {
  for (const f of listFiles(src)) {
    if (skipTop.has(f.split(/[\\/]/)[0])) continue;
    copyFile(join(src, f), join(dst, f));
  }
}

export const enabled = () => String(process.env.AUTO_UPDATE || '').trim() === '1';

const readJson = (p) => {
  try {
    return JSON.parse(readFileSync(p, 'utf8'));
  } catch {
    return null;
  }
};

export function installedVersion() {
  return readJson(VERSION_FILE);
}

async function gh(path) {
  const r = await fetch(`https://api.github.com/repos/${REPO}${path}`, {
    headers: { 'User-Agent': 'agent-updater', Accept: 'application/vnd.github+json' },
    signal: AbortSignal.timeout(20_000),
  });
  if (!r.ok) throw new Error(`GitHub ${r.status} on ${path}`);
  return r.json();
}

/** { sha, tree } of the agent folder on `main` right now. */
async function latest() {
  const c = await gh(`/commits/${BRANCH}`);
  const sha = c.sha;
  const apps = await gh(`/contents/apps?ref=${sha}`);
  const entry = Array.isArray(apps) ? apps.find((e) => e.name === 'poster-agent' && e.type === 'dir') : null;
  if (!entry) throw new Error('apps/poster-agent not found on ' + sha.slice(0, 7));
  return { sha, tree: entry.sha };
}

function listFiles(dir, base = dir, out = []) {
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) {
      if (name === 'node_modules') continue;
      listFiles(p, base, out);
    } else out.push(relative(base, p));
  }
  return out;
}

async function download(sha) {
  rmSync(STAGE_DIR, { recursive: true, force: true });
  mkdirSync(STAGE_DIR, { recursive: true });
  const tgz = join(tmpdir(), `agent-${sha}.tar.gz`);
  const r = await fetch(`https://codeload.github.com/${REPO}/tar.gz/${sha}`, {
    headers: { 'User-Agent': 'agent-updater' },
    signal: AbortSignal.timeout(120_000),
  });
  if (!r.ok) throw new Error(`download ${r.status}`);
  writeFileSync(tgz, Buffer.from(await r.arrayBuffer()));
  const raw = join(STAGE_DIR, 'raw');
  mkdirSync(raw);
  try {
    await run('tar', ['-xzf', tgz, '-C', raw], { windowsHide: true, timeout: 120_000 });
  } catch (e) {
    // Fallback: the zip and PowerShell's Expand-Archive.
    const zip = join(tmpdir(), `agent-${sha}.zip`);
    const z = await fetch(`https://codeload.github.com/${REPO}/zip/${sha}`, { headers: { 'User-Agent': 'agent-updater' }, signal: AbortSignal.timeout(120_000) });
    if (!z.ok) throw new Error(`tar failed (${e.message}) and zip download ${z.status}`);
    writeFileSync(zip, Buffer.from(await z.arrayBuffer()));
    await run('powershell', ['-NoProfile', '-Command', `Expand-Archive -LiteralPath '${zip}' -DestinationPath '${raw}' -Force`], { windowsHide: true, timeout: 180_000 });
  }
  const top = readdirSync(raw).find((n) => statSync(join(raw, n)).isDirectory());
  const src = top && join(raw, top, ...SUBDIR.split('/'));
  if (!src || !existsSync(join(src, 'index.mjs'))) throw new Error('the download has no apps/poster-agent/index.mjs');
  const code = join(STAGE_DIR, 'code');
  renameSync(src, code);
  rmSync(raw, { recursive: true, force: true });
  return code;
}

/** Put a kept copy back over the live folder (code, .version.json, and
 *  node_modules when the copy holds one). Used by the supervisor too. */
export function restoreFrom(prev, live) {
  for (const f of listFiles(prev)) copyFile(join(prev, f), join(live, f));
  if (existsSync(join(prev, 'node_modules'))) {
    const aside = join(dirname(live), 'poster-agent-bad-modules');
    rmSync(aside, { recursive: true, force: true });
    if (existsSync(join(live, 'node_modules'))) renameSync(join(live, 'node_modules'), aside);
    renameSync(join(prev, 'node_modules'), join(live, 'node_modules'));
    rmSync(aside, { recursive: true, force: true });
  }
}

const sameFile = (a, b) => {
  try {
    return readFileSync(a).equals(readFileSync(b));
  } catch {
    return false;
  }
};

/**
 * Watches `main` and installs new agent code when the agent is idle.
 * `log` writes to the agent log; `report` saves state onto agents/agent.
 */
export function createUpdater({ log, report }) {
  let pending = null; // { sha, tree }
  let nextCheckAt = Date.now() + 60_000; // first look a minute after start
  let busy = false;
  let lastWaitLog = 0;

  /** Called once at start: what happened since last time (installed / rolled back). */
  async function startup() {
    if (!enabled()) return;
    const attempt = readJson(ATTEMPT_FILE);
    if (attempt) {
      // The last install never finished: the process died inside it.
      const why = `the agent stopped during the install (${attempt.stage || 'unknown step'})`;
      if (attempt.stage === 'copying' && existsSync(PREV_DIR)) {
        try {
          restoreFrom(PREV_DIR, AGENT_DIR);
          log(`update: ⚠ ${String(attempt.sha).slice(0, 7)}: ${why} — the earlier version was put back.`);
        } catch (e) {
          log(`update: ⚠ ${String(attempt.sha).slice(0, 7)}: ${why}, and putting the earlier version back failed (${e.message}).`);
        }
      } else {
        log(`update: ⚠ ${String(attempt.sha).slice(0, 7)}: ${why} — nothing live had been replaced.`);
      }
      writeFileSync(SKIP_FILE, JSON.stringify({ sha: attempt.sha, reason: why, atMs: Date.now(), reportedAtMs: Date.now() }, null, 1));
      try {
        unlinkSync(ATTEMPT_FILE);
      } catch {}
      await report({ update: { state: 'failed', target: attempt.sha || '', message: why, atMs: Date.now() } }).catch(() => {});
      if (attempt.stage === 'copying') {
        // This process may be running a half-copied mix: restart on the restored code.
        log('update: restarting on the restored version.');
        process.exit(1);
      }
    }
    const v = installedVersion();
    const skip = readJson(SKIP_FILE);
    if (skip && skip.reportedAtMs == null) {
      log(`update: ⚠ ${skip.sha?.slice(0, 7)} would not stay up — the supervisor put the earlier version back. It will not be tried again; the next commit to main will.`);
      await report({ update: { state: 'rolled-back', target: skip.sha || '', message: skip.reason || 'exited soon after starting', atMs: skip.atMs || Date.now() } });
      skip.reportedAtMs = Date.now();
      writeFileSync(SKIP_FILE, JSON.stringify(skip, null, 1));
    } else if (existsSync(VERIFY_FILE)) {
      log(`update: running ${v?.sha?.slice(0, 7) || '?'} — the supervisor keeps the earlier version ready for 3 minutes.`);
      await report({ update: { state: 'installed', target: v?.sha || '', message: '', atMs: Date.now() } });
    }
    if (v) await report({ version: { sha: v.sha, tree: v.tree, installedAtMs: v.installedAtMs || 0 } });
    else log('update: no .version.json yet — the first check installs main to establish a known version.');
  }

  /** Should the main loop stop claiming? (Checks GitHub on its own schedule.) */
  async function holdClaims() {
    if (!enabled()) return false;
    if (pending) return true;
    if (Date.now() < nextCheckAt) return false;
    nextCheckAt = Date.now() + CHECK_EVERY_MS + Math.floor(Math.random() * 60_000);
    try {
      const want = await latest();
      const have = installedVersion();
      if (have && have.tree === want.tree) {
        // Web-only commits: note the newer sha without touching anything.
        if (have.sha !== want.sha) writeFileSync(VERSION_FILE, JSON.stringify({ ...have, sha: want.sha, seenAtMs: Date.now() }, null, 1));
        return false;
      }
      const skip = readJson(SKIP_FILE);
      if (skip && skip.sha === want.sha) return false; // rolled back once; wait for a newer commit
      pending = want;
      log(`update: new agent code on main (${want.sha.slice(0, 7)}) — taking no new jobs; will install as soon as the running ones finish.`);
      await report({ update: { state: 'waiting', target: want.sha, message: 'waiting for running jobs to finish', atMs: Date.now() } });
      return true;
    } catch (e) {
      log(`update: check failed (${e.message}) — will try again later.`);
      return false;
    }
  }

  /** Install `pending` (only call with nothing running). Exits the process on success. */
  async function installIfIdle(runningCount) {
    if (!pending || busy) return;
    if (runningCount > 0) {
      if (Date.now() - lastWaitLog > 5 * 60_000) {
        log(`update: waiting for ${runningCount} running job(s) to finish before installing ${pending.sha.slice(0, 7)}.`);
        lastWaitLog = Date.now();
      }
      return;
    }
    busy = true;
    const target = pending;
    let replaced = false;
    try {
      const mark = (stage) => writeFileSync(ATTEMPT_FILE, JSON.stringify({ sha: target.sha, stage, atMs: Date.now() }, null, 1));
      mark('downloading');
      await report({ update: { state: 'installing', target: target.sha, message: '', atMs: Date.now() } });
      log(`update: downloading ${target.sha.slice(0, 7)}…`);
      const code = await download(target.sha);

      // Every module must at least parse before anything is replaced.
      const files = listFiles(code);
      for (const f of files.filter((x) => x.endsWith('.mjs'))) {
        try {
          await run(process.execPath, ['--check', join(code, f)], { windowsHide: true, timeout: 30_000 });
        } catch (e) {
          throw new Error(`${f} does not parse: ${String(e.stderr || e.message).split('\n').slice(0, 3).join(' ')}`);
        }
      }

      // Packages: install into the staging copy, never into the live folder.
      const pkgChanged = !sameFile(join(code, 'package.json'), join(AGENT_DIR, 'package.json')) || !sameFile(join(code, 'package-lock.json'), join(AGENT_DIR, 'package-lock.json'));
      if (pkgChanged) {
        log('update: package files changed — installing packages in the staging copy…');
        const npmCli = join(dirname(process.execPath), 'node_modules', 'npm', 'bin', 'npm-cli.js');
        await run(process.execPath, [npmCli, 'ci', '--omit=dev', '--no-audit', '--no-fund'], { cwd: code, windowsHide: true, timeout: 600_000 });
      }

      // The earlier version, kept whole for the fallback.
      mark('keeping the earlier version');
      rmSync(PREV_DIR, { recursive: true, force: true });
      mkdirSync(PREV_DIR, { recursive: true });
      copyTree(AGENT_DIR, PREV_DIR, KEEP_LOCAL);
      const prevVersion = installedVersion();
      if (prevVersion) writeFileSync(join(PREV_DIR, '.version.json'), JSON.stringify(prevVersion, null, 1));

      // In place: the new files over the old (nothing else is deleted).
      mark('copying');
      replaced = true;
      for (const f of files) {
        const top = f.split(/[\\/]/)[0];
        if (KEEP_LOCAL.has(top)) continue;
        copyFile(join(code, f), join(AGENT_DIR, f));
      }
      if (pkgChanged) {
        // Swap node_modules by renaming (same drive: instant). The old one goes
        // with the earlier version, so the fallback can put it back.
        if (existsSync(join(AGENT_DIR, 'node_modules'))) renameSync(join(AGENT_DIR, 'node_modules'), join(PREV_DIR, 'node_modules'));
        renameSync(join(code, 'node_modules'), join(AGENT_DIR, 'node_modules'));
      }

      const supervisorChanged = !sameFile(join(PREV_DIR, 'supervisor.mjs'), join(AGENT_DIR, 'supervisor.mjs'));
      writeFileSync(VERSION_FILE, JSON.stringify({ sha: target.sha, tree: target.tree, installedAtMs: Date.now() }, null, 1));
      writeFileSync(VERIFY_FILE, JSON.stringify({ sha: target.sha, prevSha: prevVersion?.sha || '', atMs: Date.now(), pkgChanged }, null, 1));
      rmSync(STAGE_DIR, { recursive: true, force: true });
      try {
        unlinkSync(ATTEMPT_FILE);
      } catch {}
      await report({ version: { sha: target.sha, tree: target.tree, installedAtMs: Date.now() }, update: { state: 'restarting', target: target.sha, message: '', atMs: Date.now() } });
      log(`update: installed ${target.sha.slice(0, 7)} (${files.length} files${pkgChanged ? ', new packages' : ''}) — restarting on it now.${supervisorChanged ? ' The panel itself changed too; it restarts with the agent.' : ''}`);
      // 75: the supervisor reloads itself as well when its own file changed.
      process.exit(supervisorChanged ? 75 : 0);
    } catch (e) {
      if (replaced) {
        // Half-copied: put the earlier version back whole before carrying on.
        try {
          restoreFrom(PREV_DIR, AGENT_DIR);
          log('update: the copy broke part-way — the earlier version was put back.');
        } catch (r) {
          log(`update: ⚠ the copy broke part-way AND putting the earlier version back failed (${r.message}). Restarting so the supervisor can fall back.`);
          writeFileSync(VERIFY_FILE, JSON.stringify({ sha: target.sha, prevSha: '', atMs: Date.now(), broken: true }, null, 1));
          process.exit(1);
        }
      }
      log(`update: could not install ${target.sha.slice(0, 7)} — ${e.message}. Staying on the current version and taking jobs again.`);
      await report({ update: { state: 'failed', target: target.sha, message: String(e.message).slice(0, 300), atMs: Date.now() } }).catch(() => {});
      writeFileSync(SKIP_FILE, JSON.stringify({ sha: target.sha, reason: String(e.message).slice(0, 300), atMs: Date.now(), reportedAtMs: Date.now() }, null, 1));
      try {
        unlinkSync(ATTEMPT_FILE);
      } catch {}
      rmSync(STAGE_DIR, { recursive: true, force: true });
      pending = null;
      busy = false;
    }
  }

  return { startup, holdClaims, installIfIdle, get pending() { return pending; } };
}
