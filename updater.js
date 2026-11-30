import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import childProcess from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const execFile = promisify(childProcess.execFile);
const __dirname = path.dirname(fileURLToPath(import.meta.url));

// npm.cmd and npx.cmd are Windows command shims. Calling either one creates a
// cmd.exe process, even when the child is configured with windowsHide: true.
// Run npm's JavaScript entrypoints with Node directly so the updater never
// needs a command interpreter.
const npmBinDir = path.join(path.dirname(process.execPath), 'node_modules', 'npm', 'bin');
const npmCli = path.join(npmBinDir, 'npm-cli.js');
const npxCli = path.join(npmBinDir, 'npx-cli.js');

function runNodeScript(script, args) {
  return execFile(process.execPath, [script, ...args], {
    cwd: __dirname,
    windowsHide: true,
  });
}

const REPO = 'Cyberkingcr7/chek';
const BRANCH = process.env.CLIPKEY_UPDATE_BRANCH || 'main';
const INTERVAL_MS = Number(process.env.CLIPKEY_UPDATE_INTERVAL_MS || 5 * 60 * 1000);
const STATE_FILE = path.join(__dirname, '.github-update-state.json');

let busy = false;

function readState() {
  try {
    return JSON.parse(fs.readFileSync(STATE_FILE, 'utf8'));
  } catch {
    return {};
  }
}

function writeState(state) {
  fs.writeFileSync(STATE_FILE, JSON.stringify(state, null, 2), 'utf8');
}

async function fetchJson(url) {
  const res = await fetch(url, {
    headers: {
      'User-Agent': 'clipkey-updater',
      Accept: 'application/vnd.github+json',
    },
  });
  if (!res.ok) throw new Error(`${url} -> ${res.status}`);
  return res.json();
}

async function latestCommitSha() {
  const data = await fetchJson(`https://api.github.com/repos/${REPO}/commits/${BRANCH}`);
  if (!data || !data.sha) throw new Error('GitHub response did not include a commit SHA.');
  return data.sha;
}

async function downloadZip(zipPath) {
  const res = await fetch(`https://github.com/${REPO}/archive/refs/heads/${BRANCH}.zip`, {
    headers: { 'User-Agent': 'clipkey-updater' },
  });
  if (!res.ok) throw new Error(`GitHub ZIP download failed: ${res.status}`);
  const bytes = Buffer.from(await res.arrayBuffer());
  fs.writeFileSync(zipPath, bytes);
}

async function expandAndCopy(zipPath, tempDir) {
  await execFile('powershell.exe', [
    '-NoProfile',
    '-ExecutionPolicy',
    'Bypass',
    '-Command',
    [
      "$ErrorActionPreference='Stop'",
      `$zip=${JSON.stringify(zipPath)}`,
      `$tmp=${JSON.stringify(tempDir)}`,
      `$dest=${JSON.stringify(__dirname)}`,
      'Expand-Archive -LiteralPath $zip -DestinationPath $tmp -Force',
      '$src=(Get-ChildItem -LiteralPath $tmp -Directory | Select-Object -First 1).FullName',
      "Copy-Item -Path (Join-Path $src '*') -Destination $dest -Recurse -Force",
    ].join('; '),
  ], { cwd: __dirname, windowsHide: true });
}

async function npmInstall() {
  await runNodeScript(npmCli, ['install']);
}

async function restartMainApp() {
  await runNodeScript(npxCli, ['--yes', 'pm2@latest', 'restart', 'clipkey-flag']);
}

async function applyUpdate(sha) {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'clipkey-update-'));
  const zipPath = path.join(tempRoot, 'chek.zip');
  try {
    console.log(`[updater] downloading ${REPO}@${BRANCH} ${sha.slice(0, 7)}`);
    await downloadZip(zipPath);
    await expandAndCopy(zipPath, path.join(tempRoot, 'extract'));
    await npmInstall();
    writeState({ lastSeenSha: sha, updatedAt: new Date().toISOString() });
    await restartMainApp();
    console.log('[updater] update applied and clipkey-flag restarted');
  } finally {
    fs.rmSync(tempRoot, { recursive: true, force: true });
  }
}

async function checkOnce() {
  if (busy) return;
  busy = true;
  try {
    const sha = await latestCommitSha();
    const state = readState();
    if (!state.lastSeenSha) {
      writeState({ lastSeenSha: sha, updatedAt: new Date().toISOString() });
      console.log(`[updater] tracking ${REPO}@${BRANCH} ${sha.slice(0, 7)}`);
      return;
    }
    if (state.lastSeenSha === sha) {
      console.log(`[updater] no update (${sha.slice(0, 7)})`);
      return;
    }
    await applyUpdate(sha);
  } catch (e) {
    console.warn('[updater] check failed:', e && e.message ? e.message : e);
  } finally {
    busy = false;
  }
}

console.log(`[updater] watching ${REPO}@${BRANCH} every ${Math.round(INTERVAL_MS / 1000)}s`);
await checkOnce();
setInterval(checkOnce, INTERVAL_MS);
