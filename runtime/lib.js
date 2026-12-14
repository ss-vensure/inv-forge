'use strict';
// inv-forge runtime library. Copied into a project at .claude/forge/lib.js.
// No dependencies: it must run on a bare Node install, inside a hook, in well under a second.

const fs = require('fs');
const path = require('path');
const cp = require('child_process');
const crypto = require('crypto');

// This file lives at <project>/.claude/forge/lib.js, so the project root is two levels up.
// Resolving from __dirname (not cwd) keeps hooks correct when the shell has changed directory.
// A hook that finds the work in another git worktree of the project runs again there (see routeToTree),
// with FORGE_ROOT naming that worktree and FORGE_DIR / FORGE_STATE_DIR saying where its settings and its
// own facts are kept.
const ROOT = process.env.FORGE_ROOT || path.resolve(__dirname, '..', '..');
const FORGE_DIR = process.env.FORGE_DIR || path.join(ROOT, '.claude', 'forge');
const STATE_DIR = process.env.FORGE_STATE_DIR || path.join(ROOT, '.claude', 'forge', '.state');

// ---- git worktrees ---------------------------------------------------------
// Read from the files git keeps, without starting git: every hook pays for this.

// The checkout holding `start` (a file or folder, which need not exist yet): { top, gitDir, common }.
function checkoutOf(start) {
  let dir = path.resolve(String(start));
  for (;;) {
    const dotGit = path.join(dir, '.git');
    let stat = null;
    try { stat = fs.statSync(dotGit); } catch (_) { /* not here */ }
    if (stat && stat.isDirectory()) return { top: dir, gitDir: dotGit, common: dotGit };
    if (stat && stat.isFile()) {
      const m = /^gitdir:\s*(.+)$/m.exec(fs.readFileSync(dotGit, 'utf8'));
      if (!m) return null;
      const gitDir = path.resolve(dir, m[1].trim());
      let common = path.resolve(gitDir, '..', '..');
      try { common = path.resolve(gitDir, fs.readFileSync(path.join(gitDir, 'commondir'), 'utf8').trim()); } catch (_) { /* default */ }
      return { top: dir, gitDir, common };
    }
    const up = path.dirname(dir);
    if (up === dir) return null;
    dir = up;
  }
}

// Windows gives the same folder more than one name (a short 8.3 name and the long one).
function realPath(p) {
  try { return fs.realpathSync.native(p); } catch (_) { return path.resolve(p); }
}
const samePath = (a, b) => !!a && !!b && realPath(a).toLowerCase() === realPath(b).toLowerCase();
const OWN = checkoutOf(ROOT);

// The worktree of this same repository that holds `p`, or null (another repository, or none).
function treeOf(p) {
  if (!p || !OWN) return null;
  const c = checkoutOf(p);
  return c && samePath(c.common, OWN.common) ? c.top : null;
}

// What a conversation has done (skills loaded, agents finished, stops) is one record whichever worktree it
// edits in, kept in the main checkout. Facts about code (what passed, who builds what) stay per worktree.
const MAIN_ROOT = OWN && path.basename(OWN.common) === '.git' ? path.dirname(OWN.common) : ROOT;
// A main checkout without inv-forge (it lives only on a branch) gets nothing new in its tree: the record goes
// where git keeps its own files.
const SESSION_DIR = fs.existsSync(path.join(MAIN_ROOT, '.claude', 'forge'))
  ? path.join(MAIN_ROOT, '.claude', 'forge', '.state')
  : (OWN ? path.join(OWN.common, 'inv-forge') : STATE_DIR);

const MODES = ['off', 'warn', 'block'];

// Ways of making a check pass without fixing anything. Adding one is what gets blocked;
// lines that already exist are left alone so legacy files stay editable.
const SUPPRESSION_PATTERNS = [
  { name: '#pragma warning disable', re: /#pragma\s+warning\s+disable/g },
  { name: '<NoWarn>', re: /<NoWarn>/g },
  { name: 'SuppressMessage attribute', re: /\bSuppressMessage\s*\(/g },
  { name: 'skipped .NET test', re: /\bSkip\s*=\s*"/g },
  { name: 'eslint-disable', re: /eslint-disable/g },
  { name: '@ts-ignore / @ts-nocheck', re: /@ts-(ignore|nocheck)/g },
  { name: 'skipped or focused spec', re: /\b(xit|xdescribe|fit|fdescribe)\s*\(/g },
  { name: 'style override (::ng-deep)', re: /::ng-deep/g },
];

let stdinRaw = '';

function readStdinJson() {
  try {
    const raw = fs.readFileSync(0, 'utf8');
    stdinRaw = raw;
    return raw.trim() ? JSON.parse(raw) : {};
  } catch (_) {
    return {};
  }
}

function readJson(file, fallback) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (_) {
    return fallback;
  }
}

function writeJson(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(value, null, 2) + '\n');
}

function loadConfig() {
  return readJson(path.join(FORGE_DIR, 'config.json'), null);
}

function mode(config, control) {
  const m = config && config.controls && config.controls[control];
  return MODES.includes(m) ? m : 'block';
}

// ---- paths and globs -------------------------------------------------------

function toPosix(p) {
  return String(p).replace(/\\/g, '/');
}

// Project-relative posix path, or null when the file is outside the project.
function absPath(file) {
  let abs = String(file);
  const msys = /^\/([a-zA-Z])\/(.*)$/.exec(abs); // /c/Users/... from Git Bash
  if (msys) abs = msys[1] + ':/' + msys[2];
  return path.resolve(ROOT, abs);
}

function relPath(file) {
  if (!file) return null;
  const abs = absPath(file);
  let rel = path.relative(ROOT, abs);
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) return null;
  return toPosix(rel);
}

function globToRegex(glob) {
  let re = '';
  const g = toPosix(glob);
  for (let i = 0; i < g.length; i++) {
    const c = g[i];
    if (c === '*') {
      if (g[i + 1] === '*') {
        if (g[i + 2] === '/') { re += '(?:.*/)?'; i += 2; } else { re += '.*'; i += 1; }
      } else {
        re += '[^/]*';
      }
    } else if (c === '?') {
      re += '[^/]';
    } else if ('\\^$+.()|{}[]'.includes(c)) {
      re += '\\' + c;
    } else {
      re += c;
    }
  }
  return new RegExp('^' + re + '$', process.platform === 'win32' ? 'i' : '');
}

function matchAny(rel, globs) {
  return (globs || []).some((g) => globToRegex(g).test(rel));
}

function zoneOf(config, rel) {
  if (matchAny(rel, config && config.ignore)) return null;
  for (const [name, zone] of Object.entries((config && config.zones) || {})) {
    if (matchAny(rel, zone.paths)) return Object.assign({ name }, zone);
  }
  return null;
}

// Every skill that must be loaded before `rel` changes: all the rules whose paths match it.
function skillsFor(config, rel) {
  const out = [];
  for (const rule of (config && config.skillRules) || []) {
    if (!matchAny(rel, rule.paths)) continue;
    for (const s of rule.skills || []) if (!out.includes(s)) out.push(s);
  }
  return out;
}

function isTest(zone, rel) {
  return matchAny(rel, zone.tests);
}

// A file where behaviour lives: a test must exist before it changes.
function isTddProtected(zone, rel) {
  const tdd = zone.tdd || {};
  return matchAny(rel, tdd.protected) && !matchAny(rel, tdd.exempt) && !isTest(zone, rel);
}

// ---- git -------------------------------------------------------------------

function git(args) {
  try {
    return cp.execFileSync('git', args, { cwd: ROOT, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], maxBuffer: 64 * 1024 * 1024 });
  } catch (_) {
    return null;
  }
}

function isGitRepo() {
  return git(['rev-parse', '--is-inside-work-tree']) !== null;
}

// Uncommitted work: [{ status, path }], deletions excluded.
function changedFiles() {
  const out = git(['status', '--porcelain', '-z', '-uall']);
  if (!out) return [];
  const entries = out.split('\0').filter(Boolean);
  const files = [];
  for (let i = 0; i < entries.length; i++) {
    const status = entries[i].slice(0, 2);
    const file = toPosix(entries[i].slice(3));
    if (/[RC]/.test(status)) i++; // the next entry is the rename source
    if (status.includes('D')) continue;
    if (file.endsWith('/')) continue; // a nested checkout (another worktree): its work is judged there
    files.push({ status, path: file });
  }
  return files;
}

// Added lines of uncommitted work per file (tracked edits plus whole untracked files).
function addedLines(files) {
  const counts = {};
  const numstat = git(['diff', '--numstat', 'HEAD']) || git(['diff', '--numstat', '--cached']) || '';
  for (const line of numstat.split('\n')) {
    const m = /^(\d+|-)\t(\d+|-)\t(.+)$/.exec(line);
    if (m && m[1] !== '-') counts[toPosix(m[3])] = Number(m[1]);
  }
  for (const f of files) {
    if (f.status !== '??') continue;
    try {
      counts[f.path] = fs.readFileSync(path.join(ROOT, f.path), 'utf8').split('\n').length;
    } catch (_) { /* binary or unreadable: not counted */ }
  }
  return counts;
}

function fingerprint(files) {
  const h = crypto.createHash('sha1');
  for (const f of files.slice().sort((a, b) => a.path.localeCompare(b.path))) {
    let stamp = 'gone';
    try {
      const s = fs.statSync(path.join(ROOT, f.path));
      stamp = s.size + ':' + Math.floor(s.mtimeMs);
    } catch (_) { /* deleted since status ran */ }
    h.update(f.path + '|' + stamp + '\n');
  }
  return h.digest('hex');
}

// True when the uncommitted work declares at least one new test in the zone's tests.
// An empty test file does not count as "the test came first".
const TEST_DECLARATION = /\b(it|test)\s*\(|\[\s*(Fact|Theory|Test|TestMethod)\b/;

function hasNewTest(zone) {
  const tests = changedFiles().filter((f) => isTest(zone, f.path));
  const tracked = tests.filter((f) => f.status !== '??').map((f) => f.path);
  const patch = tracked.length ? git(['diff', '--unified=0', 'HEAD', '--', ...tracked]) || '' : '';
  const added = patch.split('\n').filter((l) => l.startsWith('+') && !l.startsWith('+++')).join('\n');
  if (TEST_DECLARATION.test(added)) return true;
  return tests.filter((f) => f.status === '??').some((f) => {
    try { return TEST_DECLARATION.test(fs.readFileSync(path.join(ROOT, f.path), 'utf8')); } catch (_) { return false; }
  });
}

// ---- exceptions ------------------------------------------------------------
// The sanctioned way past a rule: granted by the maintainer, for named paths, with a reason and
// an expiry date. Kept in .claude/forge/exceptions.json, which a session cannot edit.
//   [{ id, control, paths, reason, expires: "YYYY-MM-DD", grantedAt }]
// `control` is a control name, or "architecture/<rule>" for a single structure rule.

function loadExceptions() {
  const list = readJson(path.join(FORGE_DIR, 'exceptions.json'), []);
  return Array.isArray(list) ? list : [];
}

const today = () => new Date().toISOString().slice(0, 10);
const isExpired = (e) => !e.expires || String(e.expires) < today();

// The exception that covers this control on this file today, or null.
function activeException(control, rel) {
  const family = String(control).split('/')[0];
  return loadExceptions().find((e) => !isExpired(e) && (e.control === control || e.control === family) && matchAny(rel, e.paths)) || null;
}

// ---- per-session state -----------------------------------------------------

function stateFile(sessionId) {
  return path.join(SESSION_DIR, safeId(sessionId) + '.json');
}

// A stop let go by the loop limit while checks were failing, for prompt-route to tell Claude next time.
function noteReleased(state, who, failures) {
  const summary = failures.join('\n').split('\n').filter((l) => l.trim()).slice(0, 8).join('\n');
  state.released = (state.released || []).concat({ who, tree: toPosix(ROOT), at: new Date().toISOString(), summary }).slice(-5);
}

function takeReleased(sessionId) {
  const state = loadState(sessionId);
  const released = state.released || [];
  if (released.length) { delete state.released; saveState(sessionId, state); }
  return released;
}

function loadState(sessionId) {
  return Object.assign({ skills: [], warnings: [], exceptionsUsed: [], stopBlocks: 0 }, readJson(stateFile(sessionId), {}));
}

function saveState(sessionId, state) {
  writeJson(stateFile(sessionId), state);
}

// ---- what already passed, and who is working where --------------------------
// Both are shared by every session and by check.js, because they are facts about the working tree, not
// about a conversation. Losing either file costs a repeated build, never a skipped one.

const VERIFIED_FILE = path.join(STATE_DIR, 'verified.json');
const ACTIVITY_FILE = path.join(STATE_DIR, 'activity.json');

const inZonePaths = (config, name) => (f) => matchAny(f.path, ((config.zones || {})[name] || {}).paths);

// Identifies the exact state of a zone: the commit it sits on, every uncommitted file in it, and every
// uncommitted file that belongs to no zone (package.json, a shared props file: they can break any build).
// Ignored files (documents) are left out, so writing a plan does not make a zone look changed.
function zoneStamp(config, name, files) {
  const head = (git(['rev-parse', 'HEAD']) || 'no-commit').trim();
  const mine = inZonePaths(config, name);
  const shared = (f) => !zonesHolding(config, f.path).length && !matchAny(f.path, config.ignore);
  return head + ':' + fingerprint(files.filter((f) => mine(f) || shared(f)));
}

// When this exact state of the zone last passed its build and tests (ISO time), or null.
function passedAt(name, stamp) {
  const entry = (readJson(VERIFIED_FILE, {}) || {})[name];
  return entry && entry.stamp === stamp ? entry.at : null;
}

function recordPassed(name, stamp) {
  const all = readJson(VERIFIED_FILE, {}) || {};
  all[name] = { stamp, at: new Date().toISOString() };
  writeJson(VERIFIED_FILE, all);
  forgetFailed(name);
}

// A failure is remembered the same way: the same files fail the same way, so running them again to read
// the output once more is minutes spent on nothing. { at, detail } or null.
const FAILED_FILE = path.join(STATE_DIR, 'failed.json');

function failedAt(name, stamp) {
  const entry = (readJson(FAILED_FILE, {}) || {})[name];
  return entry && entry.stamp === stamp ? { at: entry.at, detail: entry.detail, environment: !!entry.environment } : null;
}

// `environment`: the command was cut (timeout, no output), so the code was not judged. Remembered all the
// same: running it again on the same code only waits as long again, at every stop.
function recordFailed(name, stamp, detail, environment) {
  const all = readJson(FAILED_FILE, {}) || {};
  all[name] = { stamp, at: new Date().toISOString(), detail: String(detail || ''), environment: !!environment };
  writeJson(FAILED_FILE, all);
}

function forgetFailed(name) {
  const all = readJson(FAILED_FILE, {}) || {};
  if (!(name in all)) return;
  delete all[name];
  writeJson(FAILED_FILE, all);
}

// A build in progress, so a second one of the same zone waits for it instead of running beside it.
// The entry names the process: one that is gone (killed, crashed) is not waited for.
const RUNNING_FILE = path.join(STATE_DIR, 'running.json');

function isAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return e.code === 'EPERM'; // it exists, and is someone else's
  }
}

// A zone marked `exclusive` (its tests share a database or another service) builds one at a time across
// every worktree of the project, so its record is kept where all of them see it. Other zones only wait
// for a build of the same tree: two builds in different folders do not get in each other's way.
function runningFile(name) {
  const zone = ((loadConfig() || {}).zones || {})[name];
  return zone && zone.exclusive && OWN ? path.join(OWN.common, 'inv-forge', 'running.json') : RUNNING_FILE;
}

function runInProgress(name) {
  const entry = (readJson(runningFile(name), {}) || {})[name];
  return entry && entry.pid !== process.pid && isAlive(entry.pid) ? entry : null;
}

// Claims the zone, or returns false while another living process holds it. The claim is a folder, created
// in one step by the file system, so two builds started together cannot both get it.
function markRunning(name, stamp) {
  const file = runningFile(name);
  const lock = `${file}.${String(name).replace(/[^a-zA-Z0-9_-]/g, '_')}.lock`;
  fs.mkdirSync(path.dirname(file), { recursive: true });
  try {
    fs.mkdirSync(lock);
  } catch (_) {
    const owner = Number((readJson(path.join(lock, 'owner.json'), {}) || {}).pid);
    if (owner && owner !== process.pid && isAlive(owner)) return false;
    // Just claimed, its owner not written yet: still held.
    if (!owner) { try { if (Date.now() - fs.statSync(lock).mtimeMs < 10000) return false; } catch (_) { return false; } }
    try { fs.rmSync(lock, { recursive: true, force: true }); fs.mkdirSync(lock); } catch (e) { return false; }
  }
  writeJson(path.join(lock, 'owner.json'), { pid: process.pid });
  const all = readJson(file, {}) || {};
  all[name] = { stamp, pid: process.pid, tree: toPosix(ROOT), at: new Date().toISOString() };
  writeJson(file, all);
  return true;
}

function clearRunning(name) {
  const file = runningFile(name);
  const all = readJson(file, {}) || {};
  const lock = `${file}.${String(name).replace(/[^a-zA-Z0-9_-]/g, '_')}.lock`;
  if (Number((readJson(path.join(lock, 'owner.json'), {}) || {}).pid) === process.pid) {
    try { fs.rmSync(lock, { recursive: true, force: true }); } catch (_) { /* gone */ }
  }
  if (!all[name] || all[name].pid !== process.pid) return;
  delete all[name];
  writeJson(file, all);
}

// Blocks while another process builds this zone. Returns the seconds waited (0: nothing was running).
// Gives up after maxSeconds, so a build that hangs cannot hold everyone else for ever.
function waitForRun(name, maxSeconds) {
  const started = Date.now();
  const pause = new Int32Array(new SharedArrayBuffer(4));
  let waited = false;
  while (runInProgress(name) && Date.now() - started < maxSeconds * 1000) {
    waited = true;
    Atomics.wait(pause, 0, 0, 1000);
  }
  return waited ? Math.max(1, Math.round((Date.now() - started) / 1000)) : 0;
}

// Where the whole output of a zone's last build and tests is kept, for reading instead of re-running.
const verifyLog = (name) => path.join(STATE_DIR, `verify-${String(name).replace(/[^a-zA-Z0-9_-]/g, '_')}.log`);

// The zones whose paths hold this file (the ignore list does not apply: a migration is still backend work).
function zonesHolding(config, rel) {
  return Object.keys((config && config.zones) || {}).filter((name) => inZonePaths(config, name)({ path: rel }));
}

// Called after every edit: who last wrote in each zone, and whether an agent is still at it.
function noteEdit(config, input, rel) {
  const zones = zonesHolding(config, rel);
  if (!zones.length) return zones;
  const all = readJson(ACTIVITY_FILE, {}) || {};
  for (const name of zones) {
    all[name] = {
      session: String(input.session_id || 'no-session'),
      agent: input.agent_id || null,
      agentType: input.agent_id ? input.agent_type || 'sub' : null,
      at: Date.now(),
    };
  }
  writeJson(ACTIVITY_FILE, all);
  return zones;
}

// An agent that finished is no longer at it.
function agentStopped(agentId) {
  const all = readJson(ACTIVITY_FILE, {}) || {};
  let changed = false;
  for (const a of Object.values(all)) if (a && a.agent === agentId) { a.agent = null; changed = true; }
  if (changed) writeJson(ACTIVITY_FILE, all);
}

// Why a zone is someone else's work in progress right now, or null when the caller answers for it.
// - an agent of this session (other than the caller) is still writing there: it is held to the zone
//   when it finishes, and the session is held again at its next stop;
// - another session is writing there and this one never edited it.
// Activity goes stale, so an agent that was killed cannot hide a zone for long.
function busyReason(config, input, state, name) {
  const a = (readJson(ACTIVITY_FILE, {}) || {})[name];
  const staleMs = ((config.activity && config.activity.staleMinutes) || 15) * 60000;
  if (!a || Date.now() - a.at > staleMs) return null;
  if (a.session === String(input.session_id || 'no-session')) {
    return a.agent && a.agent !== (input.agent_id || null) ? `the ${a.agentType} agent is still working there` : null;
  }
  return (state.zones || []).includes(name) ? null : 'another session is working there';
}

// ---- agents ----------------------------------------------------------------

// The agents setup installs in .claude/agents/. `zone` is the only one an agent builds in (null: any).
// `skills` are the ones its definition preloads: they are in its context from the first turn, without
// passing through the Skill tool, so the skill log never sees them.
// A step of the work is done by one kind of agent, and a hook knows which agent is acting. So the skills
// of a step are tied to its agent: `needs` before it edits (optionally only some files), `beforeDone`
// before it may finish. `ifZone` skips a requirement in a project without that zone (its plugin is not
// installed there). `readOnly` agents review; they never edit.
const AGENTS = {
  'forge-backend-dev': { zone: 'backend', skills: ['forge-backend'] },
  'forge-frontend-dev': { zone: 'frontend', skills: ['forge-frontend', 'angular-developer'] },
  'forge-debugger': { zone: null, skills: [], needs: [{ skills: ['systematic-debugging'] }] },
  'forge-refactorer': { zone: null, skills: [], needs: [{ ifZone: 'backend', paths: ['**/*.cs'], skills: ['csharp-refactoring'] }] },
  'forge-test-reviewer': { zone: null, skills: [], readOnly: true,
    beforeDone: [{ ifZone: 'backend', skills: ['assertion-quality', 'test-anti-patterns'] }] },
};

function agentRequires(config, agentType, key, rel) {
  const out = [];
  for (const r of (AGENTS[agentType] || {})[key] || []) {
    if (r.ifZone && !(config.zones && config.zones[r.ifZone])) continue;
    if (r.paths && !(rel && matchAny(rel, r.paths))) continue;
    for (const s of r.skills) if (!out.includes(s)) out.push(s);
  }
  return out;
}

// A subagent has a context of its own: what the main conversation loaded is not in it, and the other
// way round. So the skills a hook counts as loaded are kept per agent.
const agentSkillsFile = (input) => stateFile(`${input.session_id || 'no-session'}_agent_${input.agent_id}`);

function loadedSkills(input, state) {
  if (!input.agent_id) return state.skills;
  const preloaded = (AGENTS[input.agent_type] || {}).skills || [];
  return preloaded.concat(readJson(agentSkillsFile(input), []) || []);
}

function recordSkills(input, names) {
  if (input.agent_id) {
    const own = readJson(agentSkillsFile(input), []) || [];
    writeJson(agentSkillsFile(input), [...new Set(own.concat(names))]);
    return;
  }
  const state = loadState(input.session_id);
  for (const n of names) if (!state.skills.includes(n)) state.skills.push(n);
  saveState(input.session_id, state);
}

// ---- suppressions ----------------------------------------------------------

function countSuppressions(text) {
  const found = {};
  for (const p of SUPPRESSION_PATTERNS) {
    const n = (String(text || '').match(p.re) || []).length;
    if (n) found[p.name] = n;
  }
  return found;
}

// Names of suppressions that `after` has more of than `before`.
function newSuppressions(before, after) {
  const a = countSuppressions(before);
  const b = countSuppressions(after);
  return Object.keys(b).filter((k) => b[k] > (a[k] || 0));
}

// ---- running commands ------------------------------------------------------

// Karma looks for Chrome. On a Windows machine that only has Edge (also Chromium), point it there,
// otherwise `npm test` fails for a reason that has nothing to do with the code.
// Some shells (the Claude desktop app's among them) start with the Windows variable __COMPAT_LAYER set.
// Edge then starts a second copy of itself and exits: Karma takes it for a browser that could not start,
// waits about seven minutes before it gives up, and leaves the copy running. Measured: 430 s and ten
// leftover processes per run with it, 9 s and none without it.
function browserEnv(env) {
  const out = Object.assign({}, env);
  for (const name of Object.keys(out)) if (name.toUpperCase() === '__COMPAT_LAYER') delete out[name];
  if (out.CHROME_BIN || process.platform !== 'win32') return out;
  const roots = [out.LOCALAPPDATA, out.PROGRAMFILES, out['PROGRAMFILES(X86)']].filter(Boolean);
  const find = (suffix) => roots.map((r) => path.join(r, suffix)).find((p) => fs.existsSync(p));
  if (find('Google\\Chrome\\Application\\chrome.exe')) return out;
  const edge = find('Microsoft\\Edge\\Application\\msedge.exe');
  if (edge) out.CHROME_BIN = edge;
  return out;
}

// Runs a verify command through runner.js, which cuts it at timeoutSec, or after stallSec without output,
// and never leaves a process of it running. `stalled` and `timedOut` say why it was cut.
function run(command, timeoutSec, stallSec) {
  const started = Date.now();
  const limit = (timeoutSec || 600) + 60; // the runner cuts first; this only guards against the runner itself
  const r = cp.spawnSync(process.execPath, [path.join(__dirname, 'runner.js')], {
    input: JSON.stringify({ command, cwd: ROOT, timeoutSec: timeoutSec || 600, stallSec: stallSec || 0 }),
    encoding: 'utf8', timeout: limit * 1000, maxBuffer: 128 * 1024 * 1024, env: browserEnv(process.env), windowsHide: true,
  });
  let res = null;
  try { res = JSON.parse(r.stdout); } catch (_) { /* the runner itself failed */ }
  if (!res) res = { status: null, output: String(r.stderr || (r.error && r.error.message) || ''), timedOut: true, stalled: false };
  // Terminal colour codes are noise once the output is quoted in a message or a file.
  const colour = new RegExp(String.fromCharCode(27) + '\\[[0-9;]*[A-Za-z]', 'g');
  const output = String(res.output || '').replace(colour, '').trim();
  return {
    command,
    ok: res.status === 0,
    timedOut: !!res.timedOut,
    stalled: !!res.stalled,
    seconds: Math.round((Date.now() - started) / 1000),
    output,
    tail: output.split(/\r?\n/).slice(-40).join('\n'),
  };
}

// ---- running where the work is ---------------------------------------------
// Claude Code runs the hooks of the checkout a session started in (CLAUDE_PROJECT_DIR), also while the
// session or one of its agents edits in another worktree of the project (.claude/worktrees/...). Judged from
// here, such an edit matched no zone and passed unchecked. So a hook whose work is in another worktree runs
// again with that worktree as its root, and answers with what that run said. The worktree's own settings
// are used when it has them; otherwise this checkout's (a local install, or a branch without inv-forge).

const safeId = (id) => String(id || 'no-session').replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 120);
const treesFile = (sessionId) => path.join(SESSION_DIR, `trees-${safeId(sessionId)}.json`);

// Which worktrees a session (key "main") and each of its agents have edited in.
function rememberTree(input, tree) {
  const all = readJson(treesFile(input.session_id), {}) || {};
  const key = input.agent_id || 'main';
  if ((all[key] || []).some((t) => samePath(t, tree))) return;
  all[key] = (all[key] || []).concat(tree);
  writeJson(treesFile(input.session_id), all);
}

function rememberedTrees(input) {
  const all = readJson(treesFile(input.session_id), {}) || {};
  return (all[input.agent_id || 'main'] || []).filter((t) => fs.existsSync(t));
}

// An agent that finished with its checks passing answers for its worktree: nobody needs to watch it.
function forgetTree(input, tree) {
  const all = readJson(treesFile(input.session_id), {}) || {};
  const key = input.agent_id || 'main';
  if (!(all[key] || []).some((t) => samePath(t, tree))) return;
  all[key] = all[key].filter((t) => !samePath(t, tree));
  writeJson(treesFile(input.session_id), all);
}

// Worktrees this session's agents left with uncommitted work and no passing stop: an agent that was
// killed, or released by the loop limit. The session is told, not held: their work is not in this tree,
// and re-running a stalled build at every stop only made every stop as slow as the stall.
function leftoverAgentTrees(input) {
  const all = readJson(treesFile(input.session_id), {}) || {};
  const trees = [].concat(...Object.keys(all).filter((k) => k !== 'main').map((k) => all[k] || []));
  return trees.filter((t, i) => trees.findIndex((o) => samePath(o, t)) === i && fs.existsSync(t)).filter((t) => {
    try {
      const out = cp.execFileSync('git', ['status', '--porcelain', '-uall'], { cwd: t, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
      return out.split('\n').some((l) => l.trim() && !l.endsWith('/'));
    } catch (_) { return false; }
  });
}

function treesToJudge(input, hookName) {
  const ti = input.tool_input || {};
  if (ti.file_path) {
    const tree = treeOf(path.dirname(absPath(ti.file_path)));
    return tree ? [tree] : [];
  }
  const here = input.cwd ? treeOf(input.cwd) : null;
  if (hookName !== 'stop-verify.js') return here ? [here] : [];
  // An agent is held to the worktree it edited in, the session to the ones it edited in itself. What an
  // agent left unfinished elsewhere is reported to the session (leftoverAgentTrees), not rebuilt by it.
  const agentStop = input.hook_event_name === 'SubagentStop';
  const remembered = rememberedTrees(input);
  const list = agentStop && remembered.length ? remembered : [here, ...remembered];
  return list.filter((t, i) => t && list.findIndex((o) => samePath(o, t)) === i);
}

function runIn(tree, hookName) {
  const own = path.join(tree, '.claude', 'forge');
  // Settings that do not parse would switch every check off there: this checkout's are used instead.
  const hasOwn = readJson(path.join(own, 'config.json'), null) !== null;
  const checkout = checkoutOf(tree);
  const env = Object.assign({}, process.env, {
    FORGE_ROUTED: '1',
    FORGE_ROOT: tree,
    FORGE_DIR: hasOwn ? own : FORGE_DIR,
    FORGE_STATE_DIR: hasOwn ? path.join(own, '.state') : path.join(checkout.gitDir, 'inv-forge'),
  });
  return cp.spawnSync(process.execPath, [path.join(__dirname, 'hooks', hookName)],
    { input: stdinRaw, env, cwd: tree, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
}

// Returns when the work is in this checkout. Otherwise runs the hook where the work is and exits.
// `blocking`: a run that crashed blocks instead of letting the action through unchecked.
function routeToTree(hookName, input, blocking) {
  if (process.env.FORGE_ROUTED) return;
  const trees = treesToJudge(input, hookName);
  if (!trees.length || (trees.length === 1 && samePath(trees[0], ROOT))) return;
  if ((input.tool_input || {}).file_path) rememberTree(input, trees[0]);
  const runs = trees.map((tree) => ({ tree, r: runIn(tree, hookName) }));
  const blocked = runs.filter(({ r }) => r.status === 2);
  const crashed = runs.filter(({ r }) => r.status !== 0 && r.status !== 2);
  if (blocked.length || (blocking && crashed.length)) {
    const parts = blocked.map(({ r }) => r.stderr.trim()).concat(crashed.map(({ tree, r }) =>
      `inv-forge could not check the work in ${toPosix(tree)}, so it is not let through unchecked:\n` +
      String(r.stderr || (r.error && r.error.message) || '').trim().split('\n').slice(-15).join('\n')));
    process.stderr.write(parts.filter(Boolean).join('\n\n') + '\n');
    process.exit(2);
  }
  const outs = runs.map(({ r }) => (r.stdout || '').trim()).filter(Boolean);
  const messages = outs.map((o) => { try { return JSON.parse(o).systemMessage; } catch (_) { return undefined; } });
  if (outs.length > 1 && messages.every(Boolean)) process.stdout.write(JSON.stringify({ systemMessage: messages.join('\n') }) + '\n');
  else if (outs.length) process.stdout.write(outs.join('\n') + '\n');
  process.exit(0);
}

module.exports = {
  ROOT, FORGE_DIR, STATE_DIR, SESSION_DIR, checkoutOf, treeOf, samePath, routeToTree, forgetTree, leftoverAgentTrees, MODES, SUPPRESSION_PATTERNS,
  readStdinJson, readJson, writeJson, loadConfig, mode,
  toPosix, relPath, globToRegex, matchAny, zoneOf, skillsFor, isTest, isTddProtected,
  git, isGitRepo, changedFiles, addedLines, fingerprint, hasNewTest, TEST_DECLARATION,
  loadExceptions, isExpired, activeException,
  zoneStamp, passedAt, recordPassed, failedAt, recordFailed, verifyLog,
  runInProgress, markRunning, clearRunning, waitForRun, zonesHolding, noteEdit, agentStopped, busyReason,
  AGENTS, agentRequires, loadedSkills, recordSkills,
  loadState, saveState, noteReleased, takeReleased, countSuppressions, newSuppressions, run,
};
