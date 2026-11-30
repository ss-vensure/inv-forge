#!/usr/bin/env node
'use strict';
// Every check, on demand. The hooks run the fast ones while Claude works; this runs all of them.
//   node .claude/forge/check.js                 every diff check on uncommitted work; build and tests of
//                                               the zones it touches
//   node .claude/forge/check.js --zone backend  only that zone: its files, its build, its tests (what an
//                                               agent runs; several zones separated by commas)
//   node .claude/forge/check.js --all           build and tests of every zone, touched or not
//   node .claude/forge/check.js --fresh         run build and tests even if this exact tree already passed
//   node .claude/forge/check.js --base main     everything this branch adds to `main`, every zone, always run
//   node .claude/forge/check.js --packet        also write the one-page review packet
//   node .claude/forge/check.js --audit         also look for vulnerable packages (needs the network)
//   node .claude/forge/check.js --ci            also run the commands that need a database or service
//   node .claude/forge/check.js --out r.json    also write the result in a fixed format
//   node .claude/forge/check.js --metrics       print the history of past runs and exit
// Exit code 1 when a control in "block" mode fails. "warn" findings are printed and do not fail.

const fs = require('fs');
const path = require('path');
const lib = require('./lib');
const checks = require('./checks');
const rules = require('./rules');
const risk = require('./risk');
const packet = require('./packet');
const diffchecks = require('./diffchecks');
const metrics = require('./metrics');

const args = process.argv.slice(2);
const opt = (name) => { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : null; };
const has = (name) => args.includes(name);
const packetAt = args.indexOf('--packet');
const packetFile = packetAt < 0 ? null
  : path.resolve(lib.ROOT, args[packetAt + 1] && !args[packetAt + 1].startsWith('--') ? args[packetAt + 1] : '.claude/forge/.state/review-packet.md');
const ci = has('--ci');
const base = opt('--base');
const outFile = opt('--out');

const config = lib.loadConfig();
if (!config) {
  console.error('inv-forge: .claude/forge/config.json not found. Run /forge-setup.');
  process.exit(1);
}
if (has('--metrics')) {
  console.log(metrics.summary(config));
  process.exit(0);
}

const findings = []; // { control, mode, ok, detail }
const notRun = [];   // what this run did not check, for the review packet
function record(control, ok, detail) {
  findings.push({ control, mode: lib.mode(config, control), ok, detail });
}
const on = (control) => lib.mode(config, control) !== 'off';

// Files and added text under review: a branch diff, or uncommitted work.
let files;
let addedText = {};
let counts = {};
if (base) {
  const names = lib.git(['diff', '--name-only', '--diff-filter=d', `${base}...HEAD`]) || '';
  files = names.split('\n').filter(Boolean).map((p) => ({ status: 'M', path: lib.toPosix(p) }));
  const numstat = lib.git(['diff', '--numstat', `${base}...HEAD`]) || '';
  for (const line of numstat.split('\n')) {
    const m = /^(\d+)\t\d+\t(.+)$/.exec(line);
    if (m) counts[lib.toPosix(m[2])] = Number(m[1]);
  }
  addedText = checks.addedTextFromPatch(lib.git(['diff', '--unified=0', `${base}...HEAD`]));
} else {
  files = lib.changedFiles();
  counts = lib.addedLines(files);
  addedText = checks.addedTextFromPatch(lib.git(['diff', '--unified=0', 'HEAD']));
  for (const f of files.filter((x) => x.status === '??')) {
    try { addedText[f.path] = fs.readFileSync(path.join(lib.ROOT, f.path), 'utf8'); } catch (_) { /* unreadable */ }
  }
}

// Scope. `--zone` narrows everything to those zones, so an agent is judged on its own work and two
// agents building different zones at once do not trip over each other's half-written code.
const allZones = Object.keys(config.zones || {});
const asked = args.flatMap((a, i) => (a === '--zone' ? String(args[i + 1] || '').split(',') : [])).map((z) => z.trim()).filter(Boolean);
const unknown = asked.filter((z) => !allZones.includes(z));
if (unknown.length || (has('--zone') && !asked.length)) {
  console.error(`inv-forge: --zone takes ${allZones.join(' or ')}${unknown.length ? `; "${unknown.join('", "')}" is not a zone of this project` : ''}.`);
  process.exit(1);
}
const inScope = (rel) => !asked.length || asked.some((z) => lib.matchAny(rel, config.zones[z].paths));
const allChanged = files;
if (asked.length) {
  files = files.filter((f) => inScope(f.path));
  addedText = Object.fromEntries(Object.entries(addedText).filter(([p]) => inScope(p)));
  notRun.push(`everything outside ${asked.map((z) => '`' + z + '`').join(', ')}: this run was limited with --zone`);
}

const exceptionsUsed = [];
const noteExceptions = (control, list) => list.forEach((x) =>
  exceptionsUsed.push(`${control} on ${x.file}: "${x.exception.reason}" until ${x.exception.expires}`));

// suppressions: nothing in the change may silence a check.
if (on('suppressions')) {
  const hits = [];
  for (const [file, text] of Object.entries(addedText)) {
    if (!lib.zoneOf(config, file)) continue;
    const found = Object.keys(lib.countSuppressions(text));
    if (!found.length) continue;
    const exception = lib.activeException('suppressions', file);
    if (exception) noteExceptions('suppressions', [{ file, exception }]);
    else hits.push(`${file}: ${found.join(', ')}`);
  }
  record('suppressions', hits.length === 0, hits.join('\n'));
}

// protected: the forge and vendor packages do not change in a normal branch.
if (on('protected') && base) {
  const touched = files.map((f) => f.path).filter((p) => lib.matchAny(p, config.protected));
  record('protected', touched.length === 0, touched.length
    ? 'Changed protected files (needs the maintainer\'s explicit review):\n' + touched.join('\n') : '');
}

// security: secrets, and real personal data in tests.
if (on('security')) {
  const r = diffchecks.security(config, addedText);
  noteExceptions('security', r.excepted);
  record('security', r.hits.length === 0, diffchecks.describe(r.hits));
}

// tdd: behaviour changed without a new test in the same zone.
if (on('tdd')) {
  const missing = [];
  for (const [name, zone] of Object.entries(config.zones)) {
    if (asked.length && !asked.includes(name)) continue;
    const z = Object.assign({ name }, zone);
    const inZone = files.filter((f) => lib.matchAny(f.path, z.paths));
    const behaviour = inZone.filter((f) => lib.isTddProtected(z, f.path)).filter((f) => {
      const exception = lib.activeException('tdd', f.path);
      if (exception) noteExceptions('tdd', [{ file: f.path, exception }]);
      return !exception;
    });
    const declaresTest = inZone.some((f) => lib.isTest(z, f.path) && lib.TEST_DECLARATION.test(addedText[f.path] || ''));
    if (behaviour.length && !declaresTest) {
      missing.push(`${name}: ${behaviour.length} behaviour file(s) changed and no test was added (${behaviour[0].path}...)`);
    }
  }
  record('tdd', missing.length === 0, missing.join('\n'));
}

// plan: a change past the size threshold was approved before it was written.
const production = checks.productionAdded(config, files, counts);
if (on('plan') && config.plan) {
  const needed = production >= config.plan.requiredFromLines;
  const plan = needed ? checks.approvedPlan(config, files) : null;
  record('plan', !needed || !!plan, needed && !plan
    ? `${production} added lines of production code and no approved plan under ${config.plansDir}/`
    : plan ? `approved plan: ${plan}` : 'below the size that needs a plan');
}

// architecture: the whole project against its baseline, not only the change.
if (on('architecture')) {
  const groups = rules.newViolations(config, rules.allFiles()).filter((g) => {
    if (!inScope(g.file)) return false;
    const exception = lib.activeException('architecture/' + g.rule, g.file);
    if (exception) noteExceptions('architecture/' + g.rule, [{ file: g.file, exception }]);
    return !exception;
  });
  record('architecture', groups.length === 0, rules.describe(groups));
}

// deadCode: leftovers in the change, plus the project's unused-code tools.
if (on('deadCode')) {
  const r = diffchecks.deadCode(config, addedText);
  noteExceptions('deadCode', r.excepted);
  // A tool can be tied to a zone ({ command, zone }); it is then left out of a run limited to another one.
  const tools = ((config.deadCode && config.deadCode.commands) || []).filter((c) => !asked.length || !c.zone || asked.includes(c.zone));
  const runs = diffchecks.runCommands(config, tools);
  const detail = [diffchecks.describe(r.hits), diffchecks.describeRuns(runs)].filter(Boolean).join('\n\n');
  record('deadCode', r.hits.length === 0 && runs.every((x) => x.ok), detail);
  if (!(config.deadCode && config.deadCode.commands || []).length) notRun.push('unused files, exports and dependencies: no unused-code tool is configured (`deadCode.commands`)');
}

// changeSize
if (on('changeSize')) {
  record('changeSize', production <= config.changeSize.maxLines,
    production > config.changeSize.maxLines ? `${production} added lines of production code; limit ${config.changeSize.maxLines}` : `${production} lines`);
}

// verify: build and tests. For a branch (--base), with --ci or with --all, every zone. For uncommitted
// work, the zones it touches: an untouched zone is the last commit, and building it again says nothing
// about this change. A zone whose exact state already passed is not built twice, and a pass is recorded
// so the hook that ends the turn does not build it a third time.
const reused = [];
if (on('verify')) {
  const everyZone = !!base || ci || has('--all');
  const wanted = asked.length ? asked : everyZone ? allZones : checks.zonesTouched(config, files);
  const stamp = (name) => lib.zoneStamp(config, name, allChanged);
  const reuse = !base && !ci && !has('--fresh');
  const toRun = [];
  for (const name of wanted) {
    const at = reuse ? lib.passedAt(name, stamp(name)) : null;
    if (at) reused.push(`${name}: unchanged since its build and tests passed at ${at}; not run again (--fresh runs them)`);
    else toRun.push(name);
  }
  const before = Object.fromEntries(toRun.map((name) => [name, stamp(name)]));
  const results = checks.verify(config, toRun, ci);
  for (const name of toRun) {
    if (results.every((r) => r.zone !== name || r.ok) && stamp(name) === before[name]) lib.recordPassed(name, before[name]);
  }
  record('verify', results.every((r) => r.ok), checks.describeFailures(results));
  for (const name of allZones.filter((z) => !wanted.includes(z))) {
    if (!asked.length) notRun.push(`build and tests of \`${name}\`: nothing uncommitted there (--all runs them)`);
  }
  if (!ci) for (const name of wanted) for (const c of config.zones[name].verifyCi || []) notRun.push(`\`${c}\` (${name}; runs only with --ci)`);
}

// audit: known-vulnerable packages. Needs the network, so only on request.
if (on('audit')) {
  const commands = ((config.audit && config.audit.commands) || []).filter((c) => !asked.length || !c.zone || asked.includes(c.zone));
  if (has('--audit')) {
    const runs = diffchecks.runCommands(config, commands);
    record('audit', runs.every((x) => x.ok), diffchecks.describeRuns(runs));
  } else if (commands.length) {
    notRun.push('vulnerable packages (run with --audit)');
  }
}

let failed = false;
for (const f of findings) {
  const status = f.ok ? 'pass' : (f.mode === 'block' ? 'FAIL' : 'warn');
  if (!f.ok && f.mode === 'block') failed = true;
  console.log(`[${status}] ${f.control}${!f.ok && f.detail ? '\n' + f.detail.replace(/^/gm, '    ') : ''}`);
}
for (const line of reused) console.log(`[verify] ${line}`);
if (asked.length) console.log(`[scope] only ${asked.join(', ')}: the rest of the working tree was not checked`);

const riskReport = risk.classify(config, files, addedText, counts);
console.log(`[risk] ${riskReport.tier.toUpperCase()}` + riskReport.files.filter((f) => f.tier !== 'low').slice(0, 15)
  .map((f) => `\n    ${f.tier}: ${f.path} (${f.reasons.join('; ')})`).join(''));
for (const e of exceptionsUsed) console.log(`[exception] ${e}`);

if (packetFile) {
  fs.mkdirSync(path.dirname(packetFile), { recursive: true });
  fs.writeFileSync(packetFile, packet.render({ config, base, files, counts, addedText, findings, risk: riskReport, notRun, exceptionsUsed }));
  console.log(`Review packet written to ${lib.toPosix(path.relative(lib.ROOT, packetFile))}`);
}

const result = {
  schema: 2,
  forgeVersion: lib.readJson(path.join(lib.FORGE_DIR, 'forge.json'), {}).version || null,
  ranAt: new Date().toISOString(),
  base: base || null,
  zones: asked.length ? asked : null,
  passed: !failed,
  productionLines: production,
  risk: { tier: riskReport.tier, files: riskReport.files.filter((f) => f.tier !== 'low').map((f) => ({ path: f.path, tier: f.tier, reasons: f.reasons })) },
  exceptionsUsed,
  findings: findings.map((f) => ({ control: f.control, mode: f.mode, ok: f.ok, detail: f.detail || '' })),
};
metrics.append(result);
if (outFile) lib.writeJson(outFile, result);

process.exit(failed ? 1 : 0);
