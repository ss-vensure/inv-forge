'use strict';
// Checks shared by the hooks (only what was touched) and check.js (everything).

const fs = require('fs');
const path = require('path');
const lib = require('./lib');

// The plan this work is being done under: a file in plansDir that a person marked
// "Status: approved" and that belongs to current work (changed in the working tree, or last
// committed within plan.maxAgeDays). Returns its path, or null.
function approvedPlan(config, files) {
  const dir = String(config.plansDir || '').replace(/\/+$/, '');
  if (!dir) return null;
  let names;
  try { names = fs.readdirSync(path.join(lib.ROOT, dir)).filter((n) => n.endsWith('.md')); } catch (_) { return null; }
  const maxAge = ((config.plan && config.plan.maxAgeDays) || 14) * 86400;
  for (const name of names) {
    const rel = dir + '/' + name;
    let text;
    try { text = fs.readFileSync(path.join(lib.ROOT, rel), 'utf8'); } catch (_) { continue; }
    if (!/^\s*Status:\s*approved\b/im.test(text)) continue;
    if ((files || []).some((f) => f.path === rel)) return rel;
    const committed = Number((lib.git(['log', '-1', '--format=%ct', '--', rel]) || '').trim());
    if (committed && Date.now() / 1000 - committed <= maxAge) return rel;
  }
  return null;
}

// Zone names that the given files fall into.
function zonesTouched(config, files) {
  const names = new Set();
  for (const f of files) {
    const z = lib.zoneOf(config, f.path);
    if (z) names.add(z.name);
  }
  return [...names];
}

// Runs each zone's verify commands in order; a zone stops at its first failure.
// `ci` adds each zone's verifyCi commands: the ones that need a database or other service.
// The whole output of each zone is written to a log, so a failure is read from there, not run again.
function verify(config, zoneNames, ci) {
  const results = [];
  for (const name of zoneNames) {
    const zone = config.zones[name] || {};
    const log = [];
    for (const command of (zone.verify || []).concat(ci ? zone.verifyCi || [] : [])) {
      const r = lib.run(command, config.verifyTimeoutSec, config.verifyStallSec);
      const output = r.output;
      delete r.output;
      log.push(`$ ${command}\n(${r.ok ? 'passed' : r.timedOut ? 'TIMED OUT' : r.stalled ? 'STALLED (no output)' : 'FAILED'}, ${r.seconds}s)\n\n${output}\n`);
      results.push(Object.assign({ zone: name }, r, { highlights: r.ok ? [] : highlights(output) }));
      if (!r.ok) break;
    }
    try {
      fs.mkdirSync(lib.STATE_DIR, { recursive: true });
      fs.writeFileSync(lib.verifyLog(name), log.join('\n' + '-'.repeat(72) + '\n'));
    } catch (_) { /* the log is a convenience */ }
  }
  return results;
}

// The lines of an output that name what failed: a failing test, a compiler error. The last lines of a
// long run are often a summary table, and the one line that matters is far above them.
const FAILURE_LINE = /\[FAIL\]|^\s*Failed\s+\S|\berror\s+(CS|TS|NG|MSB|NU)\d+|\bFAILED\b|^\s*(Error|AssertionError|TypeError|ReferenceError)\b|\bERROR in\b/;

function highlights(output) {
  const seen = new Set();
  for (const raw of String(output || '').split(/\r?\n/)) {
    const line = raw.trim().slice(0, 300);
    if (line && FAILURE_LINE.test(line)) seen.add(line);
    if (seen.size >= 25) break;
  }
  return [...seen];
}

// Build and tests of the given zones, once per state of the code: a zone whose exact state already
// passed is not run, and neither is one whose exact state already failed (its failure is given back).
// `files` is the uncommitted work the state is read from. Returns { results, reused: [text] }.
function verifyOnce(config, zoneNames, files, options) {
  const { ci = false, reuse = true } = options || {};
  const stamp = (name) => lib.zoneStamp(config, name, files);
  const out = { results: [], reused: [] };
  for (const name of zoneNames) {
    const before = stamp(name);
    const known = () => {
      if (!reuse) return false;
      const at = lib.passedAt(name, before);
      if (at) out.reused.push(`${name}: unchanged since its build and tests passed at ${at}; not run again (--fresh runs them)`);
      const failed = at ? null : lib.failedAt(name, before);
      if (failed) out.results.push({ zone: name, ok: false, cached: failed });
      return !!(at || failed);
    };
    if (known()) continue;
    // One build of a zone at a time. A second one started meanwhile (a check sent to the background and
    // the hook that ends the turn, two sessions) would fight the first for the same files and the same
    // database, and both would take longer than one. It waits, then takes the first one's result when
    // that was about this same state.
    // Claiming the zone is atomic, so two builds started in the same instant cannot both find it free.
    const maxWait = (config.verifyTimeoutSec || 600) * 3;
    const deadline = Date.now() + maxWait * 1000;
    let waited = 0;
    let reusedResult = false;
    let contended = false; // someone else held the zone: what they built may be this very state
    for (;;) {
      const w = lib.waitForRun(name, Math.max(1, Math.round((deadline - Date.now()) / 1000)));
      waited += w;
      if ((w || contended) && known()) { reusedResult = true; break; }
      if (lib.markRunning(name, before) || Date.now() >= deadline) break;
      contended = true;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 200);
    }
    if (waited) out.reused.push(`${name}: waited ${waited}s for a build of this zone that was already running`);
    if (reusedResult) continue;
    // The zone is let go only after its result is on record, so a build waiting for it finds the result.
    try {
      const results = verify(config, [name], ci);
      out.results.push(...results);
      // Remembered only if the zone is still what was built: an edit during the run means it was not judged.
      if (stamp(name) !== before) continue;
      const bad = results.filter((r) => !r.ok);
      if (!bad.length) lib.recordPassed(name, before);
      else lib.recordFailed(name, before, describeFailures(bad), bad.some((r) => r.timedOut || r.stalled));
    } finally {
      lib.clearRunning(name);
    }
  }
  return out;
}

// Added lines of production code (tests and files outside the zones do not count).
function productionAdded(config, files, counts) {
  let total = 0;
  for (const f of files) {
    const z = lib.zoneOf(config, f.path);
    if (z && !lib.isTest(z, f.path)) total += counts[f.path] || 0;
  }
  return total;
}

function describeFailures(results) {
  return results.filter((r) => !r.ok).map((r) => {
    const retry = `node .claude/forge/check.js --zone ${r.zone} --fresh`;
    if (r.cached && r.cached.environment) {
      return `ENVIRONMENT PROBLEM (${r.zone}, not run again): on these same files the command could not finish at ` +
        `${r.cached.at}, so running it now would only wait as long again. It is not a failure of the code: do not ` +
        `change the code to fix it. Tell the user, and once the cause is fixed run \`${retry}\`.\n\n${r.cached.detail}`;
    }
    if (r.timedOut || r.stalled) {
      const why = r.stalled ? 'it wrote nothing for too long and was stopped' : `it ran past the time limit (${r.seconds}s) and was stopped`;
      return `ENVIRONMENT PROBLEM (${r.zone}, ${r.seconds}s): ${r.command}: ${why}. The code was not judged, and changing ` +
        'it will not fix this. Usual causes: a test browser or service that does not start, a process left over from an ' +
        `earlier run, a machine under load. Tell the user; once the cause is fixed run \`${retry}\`.\n\nLast lines:\n${r.tail}`;
    }
    if (r.cached) {
      return `FAILED (${r.zone}, not run again): the files are exactly as they were when this failed at ${r.cached.at}, ` +
        'so the result is the same. Fix the code. If the cause was outside the code (a locked file, a service that was ' +
        `down), run \`node .claude/forge/check.js --zone ${r.zone} --fresh\`.\n\n${r.cached.detail}`;
    }
    const log = lib.toPosix(path.relative(lib.ROOT, lib.verifyLog(r.zone)));
    return `FAILED (${r.zone}, ${r.seconds}s): ${r.command}\n` +
      ((r.highlights || []).length ? `What failed:\n${r.highlights.map((l) => '  ' + l).join('\n')}\n\nLast lines:\n` : '') +
      `${r.tail}\n\nThe whole output is in ${log}: read it there. Running the check again shows nothing new.`;
  }).join('\n\n');
}

// Text of the added lines per file, from a unified diff.
function addedTextFromPatch(patch) {
  const added = {};
  let current = null;
  for (const line of String(patch || '').split('\n')) {
    const h = /^\+\+\+ b\/(.+)$/.exec(line);
    if (h) { current = lib.toPosix(h[1]); continue; }
    if (current && line.startsWith('+') && !line.startsWith('+++')) added[current] = (added[current] || '') + line.slice(1) + '\n';
  }
  return added;
}

// ---- review of a slice ------------------------------------------------------
// A slice is reviewed when forge-review ran on it: its first step writes the review packet, and that run is
// recorded here with the commit the slice sits on and the production files it covered. A commit starts a new
// slice, so the next one needs its own review. Fixes after the review stay covered (the same files, growing
// by at most half again, or 30 lines); a new production file, or a slice that kept growing, is not.
// The machine sees that the packet was written for this slice, and that the test reviewer finished after it;
// it cannot see the other lenses run. That part stays the forge-review skill's.
const REVIEWED_FILE = path.join(lib.STATE_DIR, 'reviewed.json');
const head = () => (lib.git(['rev-parse', 'HEAD']) || 'no-commit').trim();

function productionFiles(config, files) {
  return files.filter((f) => { const z = lib.zoneOf(config, f.path); return z && !lib.isTest(z, f.path); }).map((f) => f.path);
}

function recordReviewed(config, files, counts) {
  const before = lib.readJson(REVIEWED_FILE, null);
  const now = head();
  lib.writeJson(REVIEWED_FILE, {
    head: now,
    at: before && before.head === now ? before.at : new Date().toISOString(), // when this slice's review began
    files: productionFiles(config, files),
    production: productionAdded(config, files, counts),
  });
}

// { ok, at, why }: whether the uncommitted work is the slice that was reviewed.
function reviewOf(config, files, counts) {
  const r = lib.readJson(REVIEWED_FILE, null);
  if (!r || r.head !== head()) return { ok: false, why: 'no review of this slice yet' };
  const added = productionFiles(config, files).filter((p) => !r.files.includes(p));
  if (added.length) return { ok: false, why: `written after the review: ${added.slice(0, 5).join(', ')}` };
  const now = productionAdded(config, files, counts);
  if (now > r.production + Math.max(30, Math.ceil(r.production / 2))) {
    return { ok: false, why: `it grew from ${r.production} to ${now} added lines after the review` };
  }
  return { ok: true, at: r.at };
}

module.exports = { recordReviewed, reviewOf, approvedPlan, addedTextFromPatch, zonesTouched, verify, verifyOnce, highlights, productionAdded, describeFailures };
