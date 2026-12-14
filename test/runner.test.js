'use strict';
// Verify commands run through runtime/runner.js: cut on timeout or silence, and nothing of them survives.

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const lib = require('../runtime/lib');

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'forge-run-')).replace(/\\/g, '/');
const alive = (pid) => { try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; } };
const node = (code) => `node -e "${code.replace(/"/g, '\\"')}"`;
// A command whose own child writes its pid to `file` and then sleeps.
const withGrandchild = (file, parentSleepMs, inherit) => node(
  `const cp=require('child_process');` +
  `const c=cp.spawn(process.execPath,['-e','setTimeout(()=>{},30000)'],{stdio:${inherit ? "'inherit'" : "'ignore'"}});` +
  `require('fs').writeFileSync('${file}',String(c.pid));` +
  `${inherit ? 'c.unref();' : ''}setTimeout(()=>{},${parentSleepMs});`);

test('a command cut at its timeout leaves no process of it running', () => {
  const file = tmp() + '/pid';
  const r = lib.run(withGrandchild(file, 30000, false), 3, 0);
  assert.strictEqual(r.ok, false);
  assert.strictEqual(r.timedOut, true);
  const pid = Number(fs.readFileSync(file, 'utf8'));
  assert.ok(!alive(pid), `grandchild ${pid} is still running`);
});

test('a command that goes silent is cut long before its timeout', () => {
  const r = lib.run(node("console.log('started');setTimeout(()=>{},20000)"), 60, 2);
  assert.strictEqual(r.ok, false);
  assert.strictEqual(r.stalled, true);
  assert.ok(r.seconds < 10, `took ${r.seconds}s`);
  assert.match(r.output, /started/);
});

test('a long command that keeps talking is not cut', () => {
  const r = lib.run(node("let n=0;const t=setInterval(()=>{console.log(n++);if(n>6){clearInterval(t)}},500)"), 60, 2);
  assert.strictEqual(r.ok, true, r.output);
  assert.strictEqual(r.stalled, false);
});

test('a process the command leaves behind does not keep the run waiting', () => {
  const file = tmp() + '/pid';
  const r = lib.run(withGrandchild(file, 0, true), 60, 0);
  const pid = Number(fs.readFileSync(file, 'utf8'));
  try {
    assert.strictEqual(r.ok, true, r.output);
    assert.ok(r.seconds < 10, `took ${r.seconds}s`);
  } finally {
    try { process.kill(pid); } catch (_) { /* gone */ }
  }
});

test('the Windows __COMPAT_LAYER variable does not reach the command (it makes Edge relaunch itself)', () => {
  process.env.__COMPAT_LAYER = 'DetectorsAppHealth';
  try {
    const r = lib.run(node('process.exit(process.env.__COMPAT_LAYER ? 1 : 0)'), 30, 0);
    assert.strictEqual(r.ok, true);
  } finally {
    delete process.env.__COMPAT_LAYER;
  }
});

// ---- environment problems at the end of a turn --------------------------------

const cp = require('child_process');
const { write, makeProject, install, hook } = require('./helpers');

test('a command that cannot finish is an environment problem, said once per state of the code', () => {
  const marker = tmp() + '/runs.txt';
  const silent = `node -e "require('fs').appendFileSync('${marker}','x');setTimeout(()=>{},60000)"`;
  const root = makeProject();
  install(root, '--set', `zones.frontend.verify=${JSON.stringify([silent])}`, '--set', 'verifyStallSec=2');
  write(root, 'src/app/people/people.component.ts', 'export class PeopleComponent { n = 1; }\n');
  const runs = () => fs.readFileSync(marker, 'utf8').length;

  const first = hook(root, 'stop-verify.js', {});
  assert.strictEqual(first.code, 2, 'not a pass');
  assert.match(first.err, /ENVIRONMENT PROBLEM \(frontend, \d+s\)[^\n]*wrote nothing for too long/);
  assert.match(first.err, /changing it will not fix this/);
  assert.doesNotMatch(first.err, /^FAILED/m);

  const started = Date.now();
  const second = hook(root, 'stop-verify.js', {});
  assert.strictEqual(second.code, 2);
  assert.match(second.err, /ENVIRONMENT PROBLEM \(frontend, not run again\)/);
  assert.ok(Date.now() - started < 5000, 'answered at once');
  assert.strictEqual(runs(), 1, 'not run again on the same code');

  cp.spawnSync('node', [path.join(root, '.claude', 'forge', 'check.js'), '--zone', 'frontend', '--fresh'], { encoding: 'utf8' });
  assert.strictEqual(runs(), 2, '--fresh tries again');
});
