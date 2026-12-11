#!/usr/bin/env node
'use strict';
// PostToolUse (Edit | Write | MultiEdit). Records who wrote where, and checks the structure rules on
// the file as it now is.
// Exit 2 does not undo the edit: it hands the finding straight back to Claude, which has to fix
// it. Anything left unfixed is caught again when the turn ends.

const lib = require('../lib');
const rules = require('../rules');

const input = lib.readStdinJson();
lib.routeToTree('post-edit.js', input, false);
const config = lib.loadConfig();
const rel = lib.relPath((input.tool_input || {}).file_path);
if (!config || !rel) process.exit(0);

// Who is working where: the stop hook holds a session to the zones it (or its agents) wrote in, and
// leaves alone a zone that another session, or an agent still running, is in the middle of.
const state = lib.loadState(input.session_id);
state.zones = [...new Set((state.zones || []).concat(lib.noteEdit(config, input, rel)))];

const mode = lib.mode(config, 'architecture');
if (mode === 'off') {
  lib.saveState(input.session_id, state);
  process.exit(0);
}

const groups = rules.newViolations(config, [rel]).filter((g) => {
  const exception = lib.activeException('architecture/' + g.rule, rel);
  if (!exception) return true;
  const note = `architecture/${g.rule} on ${rel}: exception "${exception.reason}" until ${exception.expires}`;
  if (!state.exceptionsUsed.includes(note)) state.exceptionsUsed.push(note);
  return false;
});

if (mode === 'warn') {
  for (const g of groups) {
    const note = `[architecture/${g.rule}] ${g.file}: ${g.found - g.allowed} new`;
    if (!state.warnings.includes(note)) state.warnings.push(note);
  }
}
lib.saveState(input.session_id, state);
if (!groups.length || mode === 'warn') process.exit(0);

process.stderr.write(
  'inv-forge: the edit was applied, but it breaks a structure rule (a rule doing its job, not a malfunction).\n' +
  'Fix the code now; do not move the problem elsewhere or silence it.\n\n' + rules.describe(groups) + '\n');
process.exit(2);
