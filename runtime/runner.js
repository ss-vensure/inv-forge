#!/usr/bin/env node
'use strict';
// Runs one verify command for lib.run and leaves nothing behind.
// Input (stdin, JSON): { command, cwd, timeoutSec, stallSec }. Output (stdout, JSON): { status, output,
// timedOut, stalled }.
// - A command is cut when it runs past timeoutSec, or writes nothing for stallSec: a runner that hangs is
//   cut in minutes, not left to the full timeout.
// - Cutting kills the whole process tree while its root is still alive (on Windows, killing the shell
//   leaves its children running: a test browser survived every cut and slowed every run after it).
// - After a cut on Windows, test browsers that this run started with a Karma profile and that are still
//   alive are closed too: a browser that relaunched itself is no longer in the tree.

const cp = require('child_process');
const fs = require('fs');

const { command, cwd, timeoutSec, stallSec } = JSON.parse(fs.readFileSync(0, 'utf8'));
const WIN = process.platform === 'win32';
const started = new Date();
const chunks = [];
let size = 0;
const MAX = 64 * 1024 * 1024;

const child = cp.spawn(command, { cwd, shell: true, detached: !WIN, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
let cut = null;

function killTree() {
  try {
    if (WIN) cp.execFileSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], { stdio: 'ignore' });
    else process.kill(-child.pid, 'SIGKILL');
  } catch (_) { /* already gone */ }
}

function closeKarmaBrowsers() {
  if (!WIN) return;
  const since = started.toISOString();
  const ps = "$since=[datetime]'" + since + "'; Get-CimInstance Win32_Process | Where-Object { " +
    "($_.Name -eq 'msedge.exe' -or $_.Name -eq 'chrome.exe') -and $_.CommandLine -match 'karma-' -and " +
    "$_.CreationDate.ToUniversalTime() -ge $since.ToUniversalTime() } | ForEach-Object { " +
    'Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }';
  try { cp.execFileSync('powershell', ['-NoProfile', '-Command', ps], { stdio: 'ignore', timeout: 30000 }); } catch (_) { /* best effort */ }
}

function stop(reason) {
  if (cut) return;
  cut = reason;
  killTree();
}

const timeout = setTimeout(() => stop('timeout'), (timeoutSec || 600) * 1000);
let stall = null;
const armStall = () => {
  if (!stallSec) return;
  clearTimeout(stall);
  stall = setTimeout(() => stop('stalled'), stallSec * 1000);
};
armStall();

for (const stream of [child.stdout, child.stderr]) {
  stream.on('data', (d) => {
    armStall();
    if (size < MAX) { chunks.push(d); size += d.length; }
  });
}

// Done when the command exits, not when its output closes: a process it left behind can hold the output
// open for ever. What is still buffered gets a moment to arrive.
let done = false;
function finish(code) {
  if (done) return;
  done = true;
  clearTimeout(timeout);
  clearTimeout(stall);
  if (cut) closeKarmaBrowsers();
  process.stdout.write(JSON.stringify({
    status: cut ? null : code,
    output: Buffer.concat(chunks).toString('utf8'),
    timedOut: cut === 'timeout',
    stalled: cut === 'stalled',
  }), () => process.exit(0));
}
child.on('error', (e) => { chunks.push(Buffer.from(String(e && e.message))); finish(1); });
child.on('exit', (code) => setTimeout(() => finish(code), 300));
