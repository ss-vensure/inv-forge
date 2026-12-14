# Changelog

## 0.9.2

Verification that does not hang, and a model that knows when it was let go. Found with real agents in a test
project, where the frontend tests took about seven minutes per run and every stop repeated them.

- **The Edge relaunch.** Shells of the Claude desktop app start with the Windows variable `__COMPAT_LAYER`.
  Edge, used by Karma where Chrome is not installed, then starts a second copy of itself and exits: Karma takes
  it for a browser that could not start, waits about seven minutes, and leaves the copy running. Verify commands
  now run without that variable. Measured with the same `npm test` in the test project:

  | | Until `npm test` ends | "Cannot start" | Browsers left running |
  |---|---|---|---|
  | before (3 runs) | 433, 433, 429 s | 2-3 per run | +9 to +10 per run (28 after three) |
  | after (2 runs) | 9, 11 s | 0 | 0 |

  The tests themselves took under a second in every run. (The Workforce Insights session found the variable
  first; its own `tools/run-tests.js` can stay or go.)
- **Nothing left running.** Verify commands run through `runner.js`: cut at `verifyTimeoutSec` or after
  `verifyStallSec` (new, 180) without output; the whole process tree is killed while its root is alive (on
  Windows, killing the shell used to leave its children running); a run ends when the command exits even if a
  leftover holds its output; after a cut, Karma browsers the run started are closed.
- **An environment problem is not a code failure.** A command that was cut is reported as `ENVIRONMENT PROBLEM`:
  the code was not judged, changing it will not help, tell the user and retry with `--fresh` once fixed. It is
  remembered for that state of the code, so the next stop answers at once instead of waiting as long again
  (before, a timeout was never remembered and every stop repeated it). It still does not count as a pass.
- **Claude hears when a turn was let go.** When the loop limit lets a turn or an agent go with checks failing,
  the next user message tells Claude first, once, that the work is not done.
- **One build at a time, really.** Claiming a zone's build is atomic, a build that lost the claim looks for the
  winner's result before building, and the zone is let go only once its result is recorded. Under load, two
  builds started together both ran.

Not verified: a full flow with a real agent in a worktree since these changes (B6 and C9 of the 0.9.0 test run).

## 0.9.1

Two problems found by running 0.9.0 with real agents in a test project.

- **An abandoned agent worktree no longer slows every stop.** 0.9.0 held the session to every worktree its
  agents had edited in. An agent that was killed while its tests hung left its worktree with uncommitted work,
  and from then on each stop of the session rebuilt it until the build timed out (11 and 22 minutes). The
  session is now held only to the worktrees it edited in itself. An agent that finishes with its checks passing
  is forgotten; work an agent left unchecked is reported to the session once ("never checked", with the
  worktree), not rebuilt.
- **The test reviewer counts while the tests fail.** It is read-only, yet its stop was held to the build and
  tests of every zone. While they failed, for any reason, its review never counted and the session could not
  finish. A read-only agent is now held to its skills only.
- `.gitattributes` keeps LF on checkout: with `core.autocrlf` on, a checkout wrote CRLF and setup copied it
  into projects.

Also found, not changed: a skill loaded at the same moment as other hooks wrote the session record was once
not recorded; when the loop limit releases a turn, the "still failing" message reaches the user but not the
model; the shell guard refuses some read-only commands on `.claude/forge` (a `cat` inside a longer command,
`check.js` with its output redirected); the suppressions rule also reads Markdown.

## 0.9.0

Two holes closed, both there before any parallel work: a worktree escaped the rules, and a review covered a
whole session instead of a slice.

- **Work in a worktree is held to the same rules.** Hooks run from the checkout a session started in, also
  while it or one of its agents edits in another worktree. Judged from there, an edit in a worktree matched no
  zone and passed without the zone rules (test-first, skills, structure); only path-independent checks such
  as suppressions still applied. Each hook now runs again where the edited file is. A worktree without
  inv-forge of its own uses this checkout's settings, and a check that cannot run there blocks. Size, build
  results and stops are counted per worktree, so two slices in two trees no longer add up.
- **A review covers its own slice.** The stop asked for a review only while `forge-review` was not loaded in the
  session, so after the first review no later slice needed one, and loading the skill counted as running it.
  The review packet now records the slice; a commit starts the next one. Fixes to reviewed files stay covered; a
  new production file or a slice that kept growing is asked for again. The test reviewer counts only when it
  finished after this slice's review began. Projects already using inv-forge will see reviews that were being
  skipped.
- **One build of an exclusive zone across worktrees.** Zones marked `exclusive` (setup marks the backend) build
  in one worktree at a time, so two test runs do not share a database. Other zones still build side by side.

Considered and left out: building the next slice of a feature in a worktree while the last one is reviewed.
Slices of one feature build on each other, review is the slow part, and a change it asks for would be paid
twice. Independent work already runs as its own session in a worktree, now under the same rules.

Not verified: a real Claude Code agent with `isolation: "worktree"` (the hooks were driven as Claude Code
drives them, on real `git worktree` checkouts). Not covered: conflicts resolved by git in a rebase do not pass
through the edit hook (the stop, `check.js` and the review still see the result), and two builds started in the
same millisecond can both find the record empty.

## 0.8.1

- One build of a zone at a time. A check that outlasts the tool's foreground limit is sent to the background;
  the agent then ends its turn to wait, and the hook that ends the turn started the same build beside it.
  Both fought for the same database and took longer than one (seen twice in one slice, about three minutes
  each). A build in progress is now on record (`.state/running.json`, with its process): a second one waits
  for it and takes its result when that was about the same state. A build whose process is gone is not
  waited for, and the wait gives up after three times `verifyTimeoutSec`.

## 0.8.0

A failure is read, not run again. Measured after 0.6.0: an agent ran a failing two-minute check three more
times only to see other parts of the same output.

- A failing build or test run names what failed (the failing tests, the compiler errors), even when the last
  lines are a long summary, and the whole output of each zone is kept in `.state/verify-<zone>.log`.
- A zone that failed is not run again while its files are unchanged: the same failure is given back at once,
  by `check.js` and by the stop hook. `check.js --fresh` runs it (a locked file, a service that was down). A
  timeout is never remembered.
- Agents are told to read the log instead of repeating the check, and the debugger to run the whole zone once
  after its last fix, not once per fix.
- Tried on a real project and dropped, so setup suggests neither: Karma's `"builderMode": "application"`
  (663 specs: neither the whole suite nor a single spec got faster), and splitting the backend tests into
  xUnit collections with a database each (535 tests, four collections: about 108 s down to about 92 s, with
  SQL Server as the limit; not worth changing 74 test files).

## 0.7.0

Approving a plan is answering a question, not editing a file.

- Claude asks with `AskUserQuestion`, naming the plan file, with "Approve" as the first option. A new hook
  (`plan-approval.js`, on that tool's result) writes `Status: approved` into the plan when the user chooses
  it, with a line saying when and how it was approved.
- Typing it works too: "apruebo", "approved", "sí, apruebo el plan", "LGTM", optionally with the plan's file
  name. A bare "sí" / "yes" / "ok" counts only when Claude's last message asked to approve exactly one plan.
  With several plans waiting, an approval that names none approves none, and Claude is told to ask which.
- What is not an approval: "no apruebo", an approval with a condition attached, a comment typed as the
  answer, a yes to a question that does not name the plan.
- Claude still cannot write the approval; the hooks read only what the user answered or typed. Editing the
  line by hand still works.

## 0.6.0

Build and tests run once per state of the code, by whoever owns the work. Nothing is checked less; it is
checked once. Measured on a six-slice feature of a real project: 46% of the builder agents' time went to
builds, tests and `check.js`, most of it the same run repeated (the agent by hand, then `check.js`, then the
hook), and `check.js` built both zones about 64 times at two to three minutes each.

- **A pass is shared.** `check.js`, the stop hook, the agents and every session record and reuse the same
  result per zone (`.state/verified.json`): the commit, the uncommitted files of the zone and the uncommitted
  files of no zone (`package.json`). Any change is a new state and is built. `check.js --fresh` builds anyway;
  `--base` and `--ci` always build.
- **`check.js` builds the zones the uncommitted work touches**, not all of them. `--all` builds every zone;
  `--base` and `--ci` still do.
- **`check.js --zone <name>`** judges one zone alone: its files, its build, its tests. It is what an agent
  runs, and what lets a backend agent and a frontend agent build the same slice at the same time. A
  `deadCode` or `audit` command can carry a `zone` (`{ "command": ..., "zone": "frontend" }`); setup ties knip
  to the frontend.
- **The stop hook holds a session to its own work.** A zone that an agent of the session is still building is
  left to the agent (held when it finishes; the session is held at the stop that follows, and is told what was
  left out). A zone that another session is writing in, and this one never edited, is that session's. Before,
  a coordinating session and the session doing the work both ran the build against half-written code, at the
  same time. Activity older than 15 minutes (`activity.staleMinutes`) no longer counts, so an agent that was
  killed cannot hide a zone.
- **Agents** run only the tests of what they are changing while they work, then the whole zone once with
  `check.js --zone`, and are told not to repeat it by hand.
- **Routing.** The plan cuts the work into slices under the size limit, high-risk changes in a slice of their
  own, each with its API contract; zone agents of one slice are launched together.
- Fix: setup takes a language-server plugin out of the settings once its program is no longer on the machine.
  It was only ever added, so the plugin stayed enabled pointing at nothing.
- The result file gains `zones` (the `--zone` scope, or null). Schema stays 2.

Not verified by a machine: the size of a slice is still advisory in an existing project (`changeSize: warn`).

## 0.5.0

Tools that answer instead of Claude guessing.

- **Language servers.** Setup enables the official `csharp-lsp` and `typescript-lsp` plugins when `csharp-ls` /
  `typescript-language-server` are on the machine, and says how to install them when they are not. The
  skills tell Claude to find references before renaming, deleting or writing a duplicate.
- **Angular MCP server** (`ng mcp --read-only`), for projects on Angular 20+: in `.mcp.json` for a shared
  install, registered for the developer (`claude mcp add --scope local`) for a local one.
- **Skills by step, not only by file.** Each step has an agent and a hook holds the agent to the skills of
  its step: `forge-debugger` to `systematic-debugging`; the new `forge-refactorer` to `csharp-refactoring`
  before it touches C#; the new `forge-test-reviewer` (read-only) to `assertion-quality` and
  `test-anti-patterns` before it may report.
- A turn that changed tests on a medium- or high-risk change cannot end until the test reviewer has run.

## 0.4.2

- `forge-frontend` states that importing Syncfusion directly is allowed in a forge project and that it wins over
  the starter's "never import @syncfusion" rule, which exists for tools without a licence.

## 0.4.1

- `setup.js --local`: installs for one developer only, for a project where inv-forge is optional. Hooks and
  plugins go to `.claude/settings.local.json`; `.claude/settings.json`, `CLAUDE.md` and `.gitignore` are not
  touched; inv-forge's own files are ignored through `.git/info/exclude`. The choice is remembered, so later
  updates and `--check` need no flag. `--shared` moves back. Moving either way takes the wiring out of the
  other file.
- The session-start warning and `--check` look at the wiring where it was installed; a local install was
  reported as "partly uninstalled".

## 0.4.0

The official skills are now required, not recommended.

- `skillRules` in `config.json`: which skills must be loaded before which files change. A file can need
  several: ours (`forge-backend`, `forge-frontend`), Superpowers (`test-driven-development`; `brainstorming`
  and `writing-plans` to write a plan), .NET (`dotnet-webapi` for the Api layer, `code-testing` for tests,
  `optimizing-ef-core-queries` for data access) and Angular (`angular-developer`).
- `method.beforeDone`: a turn that changed production code cannot end before
  `verification-before-completion` was loaded.
- Replaces `requiredSkill` and `alsoUse` in each zone; updating a project converts its config.
- **Routing, with no command to remember.** A hook on every user message makes Claude declare the kind of
  request (question, small, feature, bug, refactor) and follow its route.
- **Agents** installed in `.claude/agents/`: `forge-backend-dev`, `forge-frontend-dev`, `forge-debugger`. They
  start with our skill for their zone in context. Skills are tracked per agent, an agent cannot edit outside
  its zone, and it cannot finish while the checks of its zone fail (`SubagentStop`).
- Build and tests are remembered per zone, so work an agent already verified is not run again when the turn
  ends.

## 0.3.1

- Removed the `mutation` control, `check.js --mutation` and the Stryker detection: a run takes too long on a
  real project to be used. Updating a project drops `mutation` from its `config.json`.

## 0.3.0

Continuous quality, and a decision: the checks run locally only.

- **Local by design.** Setup no longer writes a CI example or asks for a CI step; `--ci-example` writes one on
  request.
- **Exceptions.** `setup.js --except <control> --paths ... --reason ... [--days N]`, `--exceptions`, `--revoke`.
  For named files, with a reason, at most 90 days, never for `protected`. Only the maintainer grants them;
  every use is reported at the end of the turn, at session start and in the review packet.
- New controls:
  - `security`: secrets in any file, real personal data in tests and fixtures (on edit and at end of turn).
  - `deadCode`: commented-out code and ownerless TODOs in a change; unused-code tools when configured.
  - `plan`: past a size threshold, edits need a plan the user approved. Claude cannot write the approval.
  - `review`: from medium risk up, the turn cannot end before the `forge-review` skill has run.
  - `audit` (`check.js --audit`) and `mutation` (`check.js --mutation`), on request.
- New skill `forge-review`: one reviewer per lens, then an attempt to refute each finding.
- Metrics: every `check.js` run is recorded locally; `check.js --metrics` shows the history and the backlog.
- Scaffold wires the dev loop: `npm run api`, `npm run test:api` and the Angular dev-server proxy.
- Setup detects knip and Stryker, records the installed version of each plugin, and fills in tool commands for
  a project that gains a tool after it was installed.
- Result file schema is now 2 (adds `productionLines` and `exceptionsUsed`).

## 0.2.1

Refinements from the live test of the structure rules (every hook fired with the right rule).

- Test-first needs a test to be declared in the change: an empty test file no longer unlocks behaviour code.
- When a turn is refused, the structure rules are listed before the build output.
- Files in the Api layer are at least medium risk.
- Terminal colour codes are stripped from reported command output.
- The shell guard accepts `echo` next to a read-only command.

## 0.2.0

Structure and directed review.

- New control `architecture`: structure rules checked after every edit, when a turn ends and in CI.
  Backend: `layer-references`, `api-data-access`, `domain-purity`, `application-purity`, `query-in-loop`,
  `dto-record`, `anonymous-response`. Frontend: `component-http`, `library-style-override`, `library-patched`,
  `no-any`. Both: `file-size`.
- Baseline (`arch-baseline.json`): existing violations are tolerated, new ones are refused, so the control
  runs in `block` on legacy projects. `setup.js --baseline` re-records it; sessions are blocked from running it.
- Risk classification of every change (high / medium / low), reported when a turn ends and in `check.js`.
- Review packet: `check.js --packet`.
- Backend scaffold: `setup.js --scaffold-backend <Name> [--efcore]`. Four layers, zero warnings, dead-code and
  complexity analyzers; with `--efcore`, SQLite-backed endpoint tests and a query counter for N+1 tests.
- Setup fills in verify commands for a zone that was configured before its code existed.

## 0.1.2

Fixes from the first live session in a real project.

- Setup now installs the plugins through the Claude CLI; listing them in settings was not enough, so sessions started without Superpowers.
- `--check` reports plugins that are not installed on the machine.
- The shell guard allows read-only commands on .claude/forge and settings.json; it used to block any mention of them.
- Block messages say they are a rule working, not a hook malfunction.
- The session-start text tells Claude to report a missing skill instead of assuming it is there.

## 0.1.1

- Verify commands fall back to Edge when a Windows machine has no Chrome, so Karma tests can run.

## 0.1.0

First version: the base.

- `/forge-setup` skill and installer (`setup/setup.js`): idempotent, with `--check`, `--preset` and `--set`.
- Controls with `off` / `warn` / `block` modes: `skills`, `tdd`, `suppressions`, `protected`, `verify`, `changeSize`.
- Hooks: session start (method and rules), pre-edit, pre-bash, skill log, stop (verification).
- `check.js` for CI and manual runs, with a fixed-format result file.
- Skills `forge-backend` and `forge-frontend`.
- Installs Superpowers and the official .NET plugins; vendors the official Angular skill at a pinned commit.
