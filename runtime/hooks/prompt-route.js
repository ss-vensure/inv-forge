#!/usr/bin/env node
'use strict';
// UserPromptSubmit. Runs on every message the user sends, before Claude reads it. What it prints
// becomes context: the routes, so the kind of work decides the method without the user choosing one.
// It classifies nothing itself: Claude declares the route, in the open, where the user can correct it.

const lib = require('../lib');
const approval = require('../approval');

const input = lib.readStdinJson();
lib.routeToTree('prompt-route.js', input, false);
const config = lib.loadConfig();
const prompt = String(input.prompt || '').trim();
// Slash commands carry their own instructions; a subagent already has its job.
if (!config || !prompt || prompt.startsWith('/') || input.agent_id) process.exit(0);

// A turn the loop limit let go with checks failing: the message about it went to the user only. Claude
// hears it here, with the next message, once.
const released = lib.takeReleased(input.session_id);
if (released.length) {
  process.stdout.write('inv-forge: before anything else - a previous stop was let go after ' +
    `${config.maxStopBlocks} attempts with checks still FAILING, so that work is NOT done:\n` +
    released.map((r) => `- ${r.who} (${r.tree}, ${r.at}):\n${r.summary.split('\n').map((l) => '    ' + l).join('\n')}`).join('\n') +
    '\nSay so to the user in your first lines, and fix it (or ask the user) before starting anything new.\n\n');
}

const agents = Object.entries(lib.AGENTS)
  .filter(([, a]) => !a.zone || (config.zones && config.zones[a.zone]))
  .map(([name]) => name);
const zoneAgents = agents.filter((a) => lib.AGENTS[a].zone);
const limit = (config.plan && config.plan.requiredFromLines) || 150;
const slice = (config.changeSize && config.changeSize.maxLines) || 400;

// The user's own words approve a plan: "apruebo", or "sí" to the question that asked for it.
const said = lib.mode(config, 'plan') === 'off' ? { approved: [], unclear: [] } : approval.fromPrompt(config, input);
if (said.approved.length) {
  process.stdout.write(`inv-forge: the user approved ${said.approved.join(', ')} with this message. The plan now says ` +
    '"Status: approved" (written by a hook from their words). Do not ask again and do not edit that line; go on with the plan.\n');
  process.exit(0);
}
const unclear = said.unclear.length
  ? [`inv-forge: the user approved, but ${said.unclear.length} plans are waiting (${said.unclear.join(', ')}) and the message ` +
    'does not say which. Nothing was approved. Ask which one, with AskUserQuestion, one question per plan naming its file.']
  : [];

const out = [
  ...unclear,
  'inv-forge: route this request before doing anything else. Start your reply with one line, ' +
    '"Route: <name> - <reason in a few words>", so the user can correct it. If it continues work already routed, ' +
    'write "Route: continuing <name>". Between two routes, take the heavier one.',
  '- question: explain or investigate; no file changes. Just answer.',
  `- small: one zone, a few files, well under ${limit} added lines. Do it yourself: test first, change, verify.`,
  '- feature: superpowers:brainstorming with the user, then superpowers:writing-plans; save the plan as "Status: proposed" ' +
    'and ask the user to approve it with AskUserQuestion: name the plan file in the question and make the first option ' +
    '"Approve". Their answer is the approval (so is typing "apruebo" or "approved"); a hook writes it into the plan, the user ' +
    `never has to open the file, and you never write it. The plan cuts the work into slices of at most ${slice} added lines of production ` +
    'code, each one reviewed and committed before the next starts, with a high-risk change (a migration, authorization) in a ' +
    'slice of its own; a slice twice the size takes more than twice as long to review and fix. Each slice states its API ' +
    `contract (routes, request and response shapes). Then delegate each zone to its agent (${zoneAgents.join(', ') || 'none installed'}), ` +
    'giving it the plan path and the slice to build. When a slice has more than one zone and its contract is written, launch ' +
    'the agents in the same message so they build at the same time: each stays in its zone and is checked on its zone alone. ' +
    'While they work, do not run the build or the tests yourself. When they are done, run forge-review and report.',
  agents.includes('forge-debugger')
    ? '- bug: delegate to the forge-debugger agent with the symptom and how to reproduce it. It finds the root cause, ' +
      'writes the failing test, then fixes. Do not patch a symptom yourself.'
    : '- bug: superpowers:systematic-debugging. Root cause, failing test, then the fix.',
  agents.includes('forge-refactorer')
    ? '- refactor: no behaviour change. Delegate to the forge-refactorer agent with what to restructure and why. ' +
      'Tests green before and after.'
    : '- refactor: no behaviour change. Tests green before and after.',
  'Each step has its agent, and a hook holds each agent to the skills of its step: building (zone agents), ' +
    'fixing (forge-debugger), restructuring (forge-refactorer), reviewing tests (forge-test-reviewer, inside forge-review).',
  'The agents are born with their skills; you still check their work (the diff, the test output) before telling the user it is done.',
];
process.stdout.write(out.join('\n') + '\n');
process.exit(0);
