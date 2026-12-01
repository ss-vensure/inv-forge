'use strict';
// A plan is approved by a person, and saying so is enough: nobody should have to open the file.
// The approval is taken from the two places where only the user can speak - the answer to a question
// Claude asked (AskUserQuestion) and the message the user types - and written into the plan by a hook.
// Claude still cannot write it: pre-edit.js refuses that edit.

const fs = require('fs');
const path = require('path');
const lib = require('./lib');

const PROPOSED = /^([ \t]*Status:[ \t]*)proposed\b[^\r\n]*/im;

// An answer picked in a question: the label says it.
const APPROVE_LABEL = /^(yes,?\s+|s[ií],?\s+)?(approve|approved|i approve|aprobar|apruebo|aprobado)\b/i;
// A typed message that is an approval and nothing else. "no apruebo" and "approve after fixing X" are not.
const PLAN_WORDS = '(\\s+(it|this|the\\s+plan|this\\s+plan|lo|esto|el\\s+plan|este\\s+plan))?';
const APPROVE_TYPED = new RegExp('^(yes,?\\s+|s[ií],?\\s+|ok,?\\s+)?(i\\s+approve|approved?|lgtm|apruebo|lo\\s+apruebo|aprobado|aprobar|se\\s+aprueba)' + PLAN_WORDS + '$', 'i');
// A bare yes. It only counts as an answer to "do you approve <plan>?", which is read from the transcript.
const YES_TYPED = /^(s[ií]|yes|yep|ok|okay|dale|claro|de acuerdo|adelante|procede|hazlo|go ahead)$/i;

const plansDir = (config) => String((config && config.plansDir) || '').replace(/\/+$/, '');

// Plans waiting for the user: project-relative paths of the files marked "Status: proposed".
function proposedPlans(config) {
  const dir = plansDir(config);
  if (!dir) return [];
  let names;
  try { names = fs.readdirSync(path.join(lib.ROOT, dir)).filter((n) => n.endsWith('.md')); } catch (_) { return []; }
  return names.map((n) => dir + '/' + n).filter((rel) => {
    try { return PROPOSED.test(fs.readFileSync(path.join(lib.ROOT, rel), 'utf8')); } catch (_) { return false; }
  });
}

// The proposed plans a piece of text names, by path or by file name.
function namedIn(plans, text) {
  const t = lib.toPosix(String(text || '')).toLowerCase();
  return plans.filter((rel) => t.includes(rel.toLowerCase()) || t.includes(path.posix.basename(rel).toLowerCase()));
}

// Writes the approval and where it came from. Returns false when the plan is no longer "proposed".
function approve(rel, how) {
  const file = path.join(lib.ROOT, rel);
  let text;
  try { text = fs.readFileSync(file, 'utf8'); } catch (_) { return false; }
  if (!PROPOSED.test(text)) return false;
  const eol = text.includes('\r\n') ? '\r\n' : '\n';
  const note = `Approved: ${new Date().toISOString().slice(0, 10)}, by the user (${how})`;
  fs.writeFileSync(file, text.replace(PROPOSED, (_, lead) => `${lead}approved${eol}${note}`));
  return true;
}

const clean = (s) => String(s || '').trim().replace(/[.!¡\s]+$/g, '').replace(/^¡/, '').trim();

// What Claude last said, from the end of the transcript. Empty when it cannot be read: no approval then.
function lastAssistantText(transcriptPath) {
  try {
    const size = fs.statSync(transcriptPath).size;
    const length = Math.min(size, 400 * 1024);
    const buffer = Buffer.alloc(length);
    const fd = fs.openSync(transcriptPath, 'r');
    fs.readSync(fd, buffer, 0, length, size - length);
    fs.closeSync(fd);
    const texts = [];
    const lines = buffer.toString('utf8').split('\n').filter(Boolean).reverse();
    for (const line of lines) {
      let record;
      try { record = JSON.parse(line); } catch (_) { continue; }
      const content = record && record.message && record.message.content;
      if (record.type === 'user' && !record.isMeta && (typeof content === 'string' ||
          (Array.isArray(content) && content.some((b) => b.type === 'text')))) {
        if (texts.length) break; // the user's previous message: everything before it is an older turn
        continue;
      }
      if (record.type !== 'assistant' || !Array.isArray(content)) continue;
      for (const b of content) {
        if (b.type === 'text') texts.push(b.text);
        if (b.type === 'tool_use' && b.name === 'AskUserQuestion') texts.push(JSON.stringify(b.input || {}));
      }
    }
    return texts.join('\n');
  } catch (_) {
    return '';
  }
}

// UserPromptSubmit. Returns { approved: [rel], unclear: [rel] }.
//   "apruebo" / "approved"   approves the plan it names, or the only one waiting.
//   "sí" / "ok"              approves only when Claude's last message asked to approve exactly one plan.
function fromPrompt(config, input) {
  const none = { approved: [], unclear: [] };
  const raw = String(input.prompt || '');
  if (raw.length > 200) return none;
  const plans = proposedPlans(config);
  if (!plans.length) return none;
  const named = namedIn(plans, raw);
  // The words left once the plan's own name is taken out of the message.
  let words = lib.toPosix(raw);
  for (const rel of named) {
    for (const name of [rel, path.posix.basename(rel)]) words = words.split(new RegExp(name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i')).join(' ');
  }
  words = clean(words.replace(/\s+/g, ' '));
  if (APPROVE_TYPED.test(words)) {
    const target = named.length === 1 ? named : !named.length && plans.length === 1 ? plans : [];
    if (!target.length) return { approved: [], unclear: named.length ? named : plans };
    return { approved: target.filter((rel) => approve(rel, `typed "${clean(raw)}"`)), unclear: [] };
  }
  if (YES_TYPED.test(words) && !named.length) {
    const asked = lastAssistantText(input.transcript_path);
    if (!/approv|aprob|aprueb/i.test(asked)) return none;
    const about = namedIn(plans, asked);
    if (about.length !== 1) return none;
    return { approved: about.filter((rel) => approve(rel, `answered "${clean(raw)}" when asked to approve it`)), unclear: [] };
  }
  return none;
}

// PostToolUse (AskUserQuestion). A question that names a proposed plan, answered with an approval.
function fromAnswer(config, input) {
  const plans = proposedPlans(config);
  if (!plans.length) return [];
  const approved = [];
  for (const [question, answer] of answers(input)) {
    const picked = (Array.isArray(answer) ? answer : [answer]).map(clean);
    if (!picked.length || !picked.every((a) => APPROVE_LABEL.test(a))) continue;
    for (const rel of namedIn(plans, question)) {
      if (approve(rel, `chose "${picked[0]}" when asked`)) approved.push(rel);
    }
  }
  return approved;
}

// [[question, answer]] from whatever shape the tool result arrives in.
function answers(input) {
  const response = input.tool_response;
  const map = (response && response.answers) || (input.tool_input && input.tool_input.answers);
  if (map && typeof map === 'object') return Object.entries(map);
  const text = typeof response === 'string' ? response : JSON.stringify(response || '');
  return [...text.matchAll(/\\?"((?:[^"\\]|\\.)*?)\\?"=\\?"((?:[^"\\]|\\.)*?)\\?"/g)].map((m) => [m[1], m[2]]);
}

module.exports = { proposedPlans, fromPrompt, fromAnswer, approve };
