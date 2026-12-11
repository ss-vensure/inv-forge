#!/usr/bin/env node
'use strict';
// PostToolUse (AskUserQuestion). When Claude asked the user to approve a plan, naming its file, and the
// user chose to approve, the approval is written into the plan here. The user does not open the file,
// and Claude does not write it: the answer to a question is something only the user can give.

const lib = require('../lib');
const approval = require('../approval');

const input = lib.readStdinJson();
lib.routeToTree('plan-approval.js', input, false);
const config = lib.loadConfig();
if (!config || lib.mode(config, 'plan') === 'off') process.exit(0);

const approved = approval.fromAnswer(config, input);
if (!approved.length) process.exit(0);

process.stdout.write(JSON.stringify({
  hookSpecificOutput: {
    hookEventName: 'PostToolUse',
    additionalContext: `inv-forge: the user approved ${approved.join(', ')}. The plan now says "Status: approved" ` +
      '(written by a hook from their answer). Do not ask again and do not edit that line; go on with the plan.',
  },
}) + '\n');
process.exit(0);
