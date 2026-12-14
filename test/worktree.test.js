'use strict';
// Work in another git worktree of the project (.claude/worktrees/..., or anywhere else) is held to the
// same rules as work in the main checkout, and judged on its own: its size, its build, its stops.

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const cp = require('child_process');
const { FAIL, write, git, makeProject, install, hook, loadZone } = require('./helpers');

const NEW_CODE = { old_string: 'export class PeopleComponent {}', new_string: 'export class PeopleComponent { total(a: number, b: number) { return a + b; } }' };
const editAt = (root, base, rel, change, who) => hook(root, 'pre-edit.js', Object.assign({
  tool_name: 'Edit', tool_input: Object.assign({ file_path: path.join(base, rel) }, change),
}, who));

function withWorktrees(...installArgs) {
  const root = makeProject();
  install(root, ...installArgs);
  const nested = path.join(root, '.claude', 'worktrees', 'w1');
  const outside = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'forge-wt-')), 'w2');
  git(root, 'worktree', 'add', '-q', nested, '-b', 'w1');
  git(root, 'worktree', 'add', '-q', outside, '-b', 'w2');
  return { root, nested, outside };
}

test('an edit in a worktree is held to the zone rules, wherever the worktree is', () => {
  const { root, nested, outside } = withWorktrees();
  const rel = 'src/app/people/people.component.ts';
  assert.strictEqual(editAt(root, root, rel, NEW_CODE).code, 2, 'blocked in the main checkout');
  for (const base of [nested, outside]) {
    const r = editAt(root, base, rel, NEW_CODE);
    assert.strictEqual(r.code, 2, `blocked in ${base}`);
    assert.match(r.err, /\[skills\]/);
  }
});

test('skills loaded by the session count in every worktree it edits in', () => {
  const { root, nested } = withWorktrees();
  loadZone(root, 'frontend');
  const r = editAt(root, nested, 'src/app/people/people.component.spec.ts', { old_string: '', new_string: "it('adds', () => {});" });
  assert.doesNotMatch(r.err, /\[skills\]/, r.err);
});

test('a worktree without inv-forge of its own is checked with this checkout\'s settings', () => {
  const root = makeProject();
  const bare = path.join(root, '.claude', 'worktrees', 'old');
  git(root, 'worktree', 'add', '-q', bare, '-b', 'before-forge'); // branched before inv-forge was installed
  install(root);
  assert.ok(!fs.existsSync(path.join(bare, '.claude', 'forge')));
  const r = editAt(root, bare, 'src/app/core/rules.ts', { old_string: 'export const rule = 1;', new_string: 'export const rule = 1; // eslint-disable-line' });
  assert.strictEqual(r.code, 2);
  assert.match(r.err, /\[suppressions\]/);
  assert.strictEqual(git(bare, 'status', '--porcelain', '-uall').trim(), '', 'nothing of inv-forge is left in that tree');
});

test('a worktree whose settings do not parse is still checked', () => {
  const { root, nested } = withWorktrees();
  fs.writeFileSync(path.join(nested, '.claude', 'forge', 'config.json'), '{ not json');
  assert.strictEqual(editAt(root, nested, 'src/app/people/people.component.ts', NEW_CODE).code, 2);
});

test('each worktree is measured on its own work: sizes do not add up across trees', () => {
  const { root, nested } = withWorktrees('--set', 'changeSize.maxLines=15');
  write(root, 'src/app/people/a.component.ts', 'export const a = 1;\n'.repeat(10));
  write(nested, 'src/app/people/b.component.ts', 'export const b = 1;\n'.repeat(10));
  for (const cwd of [root, nested]) {
    const r = hook(root, 'stop-verify.js', { cwd });
    assert.doesNotMatch(r.err, /the limit is 15/, `${cwd}: ${r.err}`);
  }
  write(nested, 'src/app/people/c.component.ts', 'export const c = 1;\n'.repeat(10));
  assert.match(hook(root, 'stop-verify.js', { cwd: nested }).err, /22 added lines of uncommitted production code; the limit is 15/);
});

test('an agent that edited in a worktree is judged there when it stops, and the session too', () => {
  const { root, nested } = withWorktrees('--set', `zones.frontend.verify=${JSON.stringify([FAIL])}`);
  const who = { agent_id: 'a1', agent_type: 'forge-frontend-dev' };
  write(nested, 'src/app/people/people.component.ts', 'export class PeopleComponent { n = 1; }\n');
  editAt(root, nested, 'src/app/people/people.component.ts', { old_string: 'x', new_string: 'y' }, who); // where a1 works
  // Claude Code may report the main checkout as the cwd of an agent's stop: what it edited decides.
  const agentStop = hook(root, 'stop-verify.js', Object.assign({ hook_event_name: 'SubagentStop', cwd: root }, who));
  assert.strictEqual(agentStop.code, 2, agentStop.err);
  assert.match(agentStop.err, /boom/);
  // The agent dies there. The session is told once, and is not held to rebuild that tree at every stop.
  const sessionStop = hook(root, 'stop-verify.js', { cwd: root });
  assert.strictEqual(sessionStop.code, 2, sessionStop.err);
  assert.match(sessionStop.err, /was never checked[\s\S]*worktrees\/w1/);
  assert.doesNotMatch(sessionStop.err, /boom/, 'the stalled build is not run again from here');
  assert.strictEqual(hook(root, 'stop-verify.js', { cwd: root }).code, 0, 'said once, not at every stop');
});

test('an agent that finished with its checks passing leaves nothing for the session to watch', () => {
  const { root, nested } = withWorktrees();
  const who = { agent_id: 'a2', agent_type: 'forge-frontend-dev' };
  write(nested, 'src/app/people/people.component.ts', 'export class PeopleComponent { n = 1; }\n');
  editAt(root, nested, 'src/app/people/people.component.ts', { old_string: 'x', new_string: 'y' }, who);
  hook(root, 'stop-verify.js', Object.assign({ hook_event_name: 'SubagentStop', cwd: root }, who));
  const sessionStop = hook(root, 'stop-verify.js', { cwd: root });
  assert.doesNotMatch(sessionStop.err, /never checked/, sessionStop.err);
});

test('the test reviewer counts even while the tests fail: it only read them', () => {
  const root = makeProject();
  install(root, '--set', `zones.frontend.verify=${JSON.stringify([FAIL])}`);
  write(root, 'src/app/people/people.service.spec.ts', 'it("counts", () => { expect(1).toBe(1); });\n');
  const rev = { agent_id: 't1', agent_type: 'forge-test-reviewer', hook_event_name: 'SubagentStop' };
  for (const skill of ['dotnet-test:assertion-quality', 'dotnet-test:test-anti-patterns']) {
    hook(root, 'skill-log.js', Object.assign({ tool_name: 'Skill', tool_input: { skill } }, rev));
  }
  const r = hook(root, 'stop-verify.js', rev);
  assert.strictEqual(r.code, 0, r.err);
  assert.doesNotMatch(r.err, /boom|NOT done/);
});

test('the main checkout does not count a nested worktree as its own changes', () => {
  const { root, nested } = withWorktrees('--set', 'changeSize.maxLines=5');
  write(nested, 'src/app/people/big.component.ts', 'export const a = 1;\n'.repeat(20));
  assert.match(git(root, 'status', '--porcelain', '-uall'), /\.claude\/worktrees\/w1\//);
  const r = hook(root, 'stop-verify.js', { cwd: root });
  assert.strictEqual(r.code, 0, r.err);
});

// Two builds of one zone started together from two worktrees: 'SESE' when one waited for the other.
async function buildTogether(zone, ...installArgs) {
  const marker = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'forge-order-')), 'order.txt').replace(/\\/g, '/');
  const slow = marker.replace(/order\.txt$/, 'slow.js');
  fs.writeFileSync(slow, `const fs = require('fs'); fs.appendFileSync('${marker}', 'S');\n` +
    `Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 2500); fs.appendFileSync('${marker}', 'E');\n`);
  const { root, nested } = withWorktrees('--set', `zones.${zone}.verify=${JSON.stringify([`node "${slow}"`])}`, ...installArgs);
  const file = zone === 'backend' ? 'api/src/Demo.Domain/Price.cs' : 'src/app/people/people.component.ts';
  for (const tree of [root, nested]) write(tree, file, `// ${tree.length}\n` + fs.readFileSync(path.join(tree, file), 'utf8'));
  const runs = [root, nested].map((tree) => new Promise((resolve) => {
    cp.spawn('node', [path.join(tree, '.claude', 'forge', 'check.js'), '--zone', zone], { stdio: 'ignore' }).on('exit', resolve);
  }));
  await Promise.all(runs);
  return fs.readFileSync(marker, 'utf8');
}

test('an exclusive zone builds in one worktree at a time', async () => {
  assert.strictEqual(await buildTogether('backend'), 'SESE');
});

test('a zone that is not exclusive builds in several worktrees at once', async () => {
  assert.strictEqual(await buildTogether('frontend'), 'SSEE');
});
