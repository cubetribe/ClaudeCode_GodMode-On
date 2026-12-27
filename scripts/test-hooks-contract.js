#!/usr/bin/env node

/**
 * CC_GodMode - Copyright (c) 2025-2026 Dennis Westermann (www.dennis-westermann.de)
 * Proprietary - not open source. See LICENSE. Redistribution/re-hosting prohibited.
 */

/**
 * test-hooks-contract.js (v8.6.0 sprint-01 hook-repair; v8.7.0 sprint-02
 * adds probes for scripts/verify-changes.js, the deterministic
 * SubagentStop hook that replaces @validator's typecheck/lint/test/build
 * checks, plus in-process probes for the checks/tester/security gate
 * semantics in pre-push-check.js and workflow-state.js: a gate at `null`
 * never blocks a push, only a gate that actually ran and did not approve)
 *
 * Contract test for Claude Code hook wiring in config/claude-settings.json.
 *
 * Background: Claude Code hooks (PostToolUse, SubagentStop, etc.) invoke the
 * configured command with NO argv and deliver a JSON payload on stdin — there
 * are no $CLAUDE_* environment variables. v8.0.0 shipped hooks wired with
 * "$CLAUDE_FILE_PATH" etc.; the scripts read empty argv and silently no-op.
 * This broke Core Rule 4's automatic @api-guardian trigger for months,
 * undetected, because nothing asserted the wiring shape.
 *
 * This script makes that class of breakage impossible to miss:
 *  1. Hard-asserts no hook command references a $CLAUDE_* variable.
 *  2. Resolves every wired hook's target script to its REPO copy (CI has no
 *     ~/.claude install) and asserts it exists.
 *  3. Spawns each resolvable repo script exactly as wired, from a disposable
 *     temp fixture cwd, feeding realistic stdin payloads, and asserts
 *     behavior (exit codes + expected output markers).
 *  4. Asserts no probed script ever prints a "Usage:" string when invoked
 *     the way the hook wiring invokes it (that means wrong-args wiring).
 *
 * Plain Node, no dependencies. Exit 0 = all checks passed. Exit 1 = failure.
 */

'use strict';

const fs = require('fs');
const path = require('path');
const os = require('os');
const { spawnSync } = require('child_process');

const REPO_ROOT = path.resolve(__dirname, '..');
const SETTINGS_PATH = path.join(REPO_ROOT, 'config', 'claude-settings.json');
const PLUGIN_JSON_PATH = path.join(REPO_ROOT, '.claude-plugin', 'plugin.json');
const SETTINGS_TEMPLATE_PATH = path.join(REPO_ROOT, 'templates', 'settings.local.json.template');

// v8.6.0 addendum: forbid never-populated Claude Code hook input vars
// ($CLAUDE_FILE_PATH, $CLAUDE_USER_PROMPT, $CLAUDE_SUBAGENT_TYPE,
// $CLAUDE_SUBAGENT_OUTPUT, etc.) — these are NOT set by the hook runtime and
// wiring them in is the exact v8.0.0 regression class. ${CLAUDE_PLUGIN_ROOT}
// IS a legitimate, runtime-populated Claude Code plugin path variable and
// must remain allowed.
const FORBIDDEN_CLAUDE_VAR_RE = /\$CLAUDE_(?!PLUGIN_ROOT\b)/;

const results = []; // { name, pass, detail }

function check(name, pass, detail) {
  results.push({ name, pass, detail: detail || '' });
  const icon = pass ? 'PASS' : 'FAIL';
  const line = `[${icon}] ${name}`;
  console.log(detail ? `${line}\n       ${detail}` : line);
}

function collectHookCommands(settings) {
  // settings.hooks = { EventName: [ { matcher?, hooks: [ { type, command, timeout } ] } ] }
  const out = [];
  const hooks = settings.hooks || {};
  for (const [eventName, entries] of Object.entries(hooks)) {
    if (!Array.isArray(entries)) continue;
    for (const entry of entries) {
      const hookList = entry && entry.hooks;
      if (!Array.isArray(hookList)) continue;
      for (const h of hookList) {
        if (h && typeof h.command === 'string') {
          out.push({ event: eventName, command: h.command, timeout: h.timeout });
        }
      }
    }
  }
  return out;
}

/**
 * Resolve a wired command's script path to the REPO copy.
 * e.g. "node ~/.claude/scripts/session-start.js" -> "scripts/session-start.js"
 * e.g. "node scripts/check-api-impact.js \"$CLAUDE_FILE_PATH\"" -> "scripts/check-api-impact.js"
 * Returns { scriptArgBasename, repoPath, argsAfterScript }
 */
function resolveRepoScript(command) {
  // Tokenize respecting simple double-quoted segments.
  const tokens = command.match(/(?:[^\s"]+|"[^"]*")+/g) || [];
  // Find first token ending in .js
  let scriptToken = null;
  let scriptIdx = -1;
  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i].replace(/^"|"$/g, '');
    if (t.endsWith('.js')) {
      scriptToken = t;
      scriptIdx = i;
      break;
    }
  }
  if (!scriptToken) return null;

  const basename = path.basename(scriptToken);
  const repoPath = path.join(REPO_ROOT, 'scripts', basename);
  const argsAfterScript = tokens.slice(scriptIdx + 1).map(t => t.replace(/^"|"$/g, ''));

  return { scriptToken, basename, repoPath, argsAfterScript };
}

function makeFixtureCwd() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'ccgm-hooks-contract-'));
}

// Windows keeps a short-lived handle on a directory a child process just
// touched, so a plain rmSync throws EPERM - which took the whole suite down
// before it could report anything. maxRetries makes Node back off and retry
// (it only honours maxRetries/retryDelay when recursive is set), and a
// failure to clean up a temp fixture must never decide the suite outcome.
function rmrf(target) {
  try {
    fs.rmSync(target, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  } catch (e) {
    /* best effort - the OS will clear the temp dir */
  }
}

function runScript(repoPath, { args = [], stdin = '', cwd, timeoutMs = 15000 } = {}) {
  const res = spawnSync(process.execPath, [repoPath, ...args], {
    input: stdin,
    cwd,
    encoding: 'utf8',
    timeout: timeoutMs,
  });
  return {
    status: res.status,
    stdout: res.stdout || '',
    stderr: res.stderr || '',
    error: res.error,
    signal: res.signal,
  };
}

function assertNoUsageError(name, res) {
  const combined = `${res.stdout}\n${res.stderr}`;
  const hasUsage = /Usage:/.test(combined);
  check(
    `${name}: no "Usage:" output (wiring passes correct args)`,
    !hasUsage,
    hasUsage ? `Found "Usage:" in output — script fell back to its error/help path.\n       stdout: ${truncate(res.stdout)}\n       stderr: ${truncate(res.stderr)}` : ''
  );
}

function truncate(s, n = 300) {
  if (!s) return '(empty)';
  return s.length > n ? s.slice(0, n) + '…' : s;
}

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------

let overallOk = true;

console.log('='.repeat(70));
console.log('Hook Contract Test — CC_GodMode v8.6.0 (sprint-01 hook-repair)');
console.log('='.repeat(70));
console.log('');

// 1. Parse settings + hard assert no $CLAUDE_* substrings.
let settings;
try {
  settings = JSON.parse(fs.readFileSync(SETTINGS_PATH, 'utf8'));
  check('config/claude-settings.json parses as JSON', true);
} catch (e) {
  check('config/claude-settings.json parses as JSON', false, e.message);
  console.log('');
  console.log('FATAL: cannot continue without valid settings JSON.');
  process.exit(1);
}

const hookCommands = collectHookCommands(settings);
check(
  'at least one hook is wired',
  hookCommands.length > 0,
  `found ${hookCommands.length} hook command(s)`
);

const offendingCommands = hookCommands.filter(h => FORBIDDEN_CLAUDE_VAR_RE.test(h.command));
check(
  'config/claude-settings.json: no hook command references a forbidden $CLAUDE_* var (the v8.0.0 regression)',
  offendingCommands.length === 0,
  offendingCommands.length > 0
    ? `offending: ${offendingCommands.map(h => `[${h.event}] ${h.command}`).join(' | ')}`
    : ''
);
if (offendingCommands.length > 0) overallOk = false;

// 1b. Same regression class, additional wiring surfaces found by @builder-A:
// .claude-plugin/plugin.json ("hooks" object, same shape as claude-settings.json)
// and templates/settings.local.json.template (a template a user copies into
// their own project — must not ship the same env-var bug to new adopters).
// Missing file = soft skip (template may not exist in every checkout).
function checkExtraHookFile(label, filePath) {
  if (!fs.existsSync(filePath)) {
    check(`${label}: present (soft-skip if missing)`, true, `not found at ${filePath} — skipped`);
    return;
  }
  let json;
  try {
    json = JSON.parse(fs.readFileSync(filePath, 'utf8'));
  } catch (e) {
    check(`${label}: parses as JSON`, false, e.message);
    overallOk = false;
    return;
  }
  check(`${label}: parses as JSON`, true);

  const commands = collectHookCommands(json);
  const offending = commands.filter(h => FORBIDDEN_CLAUDE_VAR_RE.test(h.command));
  check(
    `${label}: no hook command references a forbidden $CLAUDE_* var (\${CLAUDE_PLUGIN_ROOT} allowed)`,
    offending.length === 0,
    offending.length > 0
      ? `offending: ${offending.map(h => `[${h.event}] ${h.command}`).join(' | ')}`
      : `checked ${commands.length} hook command(s)`
  );
  if (offending.length > 0) overallOk = false;
}

checkExtraHookFile('.claude-plugin/plugin.json', PLUGIN_JSON_PATH);
checkExtraHookFile('templates/settings.local.json.template', SETTINGS_TEMPLATE_PATH);

// 2. Resolve every wired hook's script to the repo copy; assert existence.
const resolved = [];
for (const h of hookCommands) {
  const r = resolveRepoScript(h.command);
  if (!r) {
    check(`${h.event}: hook command resolves to a *.js script`, false, `command: ${h.command}`);
    overallOk = false;
    continue;
  }
  const exists = fs.existsSync(r.repoPath);
  check(
    `${h.event}: repo script exists for ${r.basename}`,
    exists,
    exists ? r.repoPath : `expected at ${r.repoPath} (resolved from wired command: ${h.command})`
  );
  if (!exists) {
    overallOk = false;
    continue;
  }
  resolved.push({ event: h.event, ...r });
}

console.log('');
console.log('-'.repeat(70));
console.log('Behavioral probes');
console.log('-'.repeat(70));

// Dedup by basename — same script may be wired to multiple events.
const byBasename = new Map();
for (const r of resolved) {
  if (!byBasename.has(r.basename)) byBasename.set(r.basename, r);
}

// --- session-start.js -------------------------------------------------------
if (byBasename.has('session-start.js')) {
  const r = byBasename.get('session-start.js');
  const fixture = makeFixtureCwd();
  try {
    const res = runScript(r.repoPath, { args: r.argsAfterScript, stdin: '', cwd: fixture });
    check(
      'session-start.js: exits 0 with no stdin',
      res.status === 0,
      res.status !== 0 ? `exit ${res.status}, stderr: ${truncate(res.stderr)}` : ''
    );
    if (res.status !== 0) overallOk = false;
    assertNoUsageError('session-start.js', res);
  } finally {
    rmrf(fixture);
  }
} else {
  check('session-start.js: wired and probed', false, 'not found among wired hooks — skipped');
}

// --- check-api-impact.js ----------------------------------------------------
if (byBasename.has('check-api-impact.js')) {
  const r = byBasename.get('check-api-impact.js');

  // Probe (a): API file payload -> expect exit 0 AND stdout mentions the file
  // or an API-impact marker. This assertion depends on builder-A's stdin port
  // landing; if check-api-impact.js still only reads argv, this will FAIL
  // and that failure is EXPECTED mid-sprint (see report "open items").
  {
    const fixture = makeFixtureCwd();
    try {
      const apiFileRel = 'src/api/users.ts';
      const apiFileAbs = path.join(fixture, apiFileRel);
      fs.mkdirSync(path.dirname(apiFileAbs), { recursive: true });
      fs.writeFileSync(
        apiFileAbs,
        `export interface User {\n  id: string;\n  email: string;\n}\n`
      );
      const payload = JSON.stringify({
        tool_input: { file_path: apiFileRel },
        cwd: fixture,
      });
      const res = runScript(r.repoPath, { args: r.argsAfterScript, stdin: payload, cwd: fixture });
      const mentionsImpact =
        res.stdout.includes(apiFileRel) ||
        /API[\/ ]?TYPE FILE CHANGE DETECTED|API-IMPACT|api-guardian/i.test(res.stdout);
      check(
        'check-api-impact.js: API-file stdin payload -> exit 0',
        res.status === 0,
        res.status !== 0 ? `exit ${res.status}, stderr: ${truncate(res.stderr)}` : ''
      );
      check(
        'check-api-impact.js: API-file stdin payload -> stdout mentions file or API-impact marker',
        mentionsImpact,
        mentionsImpact ? '' : `stdout did not reference "${apiFileRel}" or an impact marker — likely still argv-only (stdin port not yet landed): ${truncate(res.stdout)}`
      );
      if (res.status !== 0 || !mentionsImpact) overallOk = false;
      assertNoUsageError('check-api-impact.js (API payload)', res);
    } finally {
      rmrf(fixture);
    }
  }

  // Probe (b): non-API file payload -> exit 0, no impact warning.
  {
    const fixture = makeFixtureCwd();
    try {
      const docFileRel = 'docs/x.md';
      const payload = JSON.stringify({
        tool_input: { file_path: docFileRel },
        cwd: fixture,
      });
      const res = runScript(r.repoPath, { args: r.argsAfterScript, stdin: payload, cwd: fixture });
      const noImpactWarning = !/API[\/ ]?TYPE FILE CHANGE DETECTED|BREAKING CHANGE ANALYSIS/i.test(res.stdout);
      check(
        'check-api-impact.js: non-API stdin payload -> exit 0',
        res.status === 0,
        res.status !== 0 ? `exit ${res.status}, stderr: ${truncate(res.stderr)}` : ''
      );
      check(
        'check-api-impact.js: non-API stdin payload -> no impact warning printed',
        noImpactWarning,
        noImpactWarning ? '' : `unexpected impact output for non-API file: ${truncate(res.stdout)}`
      );
      if (res.status !== 0 || !noImpactWarning) overallOk = false;
      assertNoUsageError('check-api-impact.js (non-API payload)', res);
    } finally {
      rmrf(fixture);
    }
  }

  // Probe (c): garbage stdin -> exit 0 (tolerant parsing, never breaks unrelated work).
  {
    const fixture = makeFixtureCwd();
    try {
      const res = runScript(r.repoPath, { args: r.argsAfterScript, stdin: 'not valid json {{{', cwd: fixture });
      check(
        'check-api-impact.js: garbage stdin -> exit 0 (never breaks unrelated work)',
        res.status === 0,
        res.status !== 0 ? `exit ${res.status}, stderr: ${truncate(res.stderr)}` : ''
      );
      if (res.status !== 0) overallOk = false;
      assertNoUsageError('check-api-impact.js (garbage stdin)', res);
    } finally {
      rmrf(fixture);
    }
  }
} else {
  check('check-api-impact.js: wired and probed', false, 'not found among wired hooks — skipped');
}

// --- validate-agent-output.js ------------------------------------------------
if (byBasename.has('validate-agent-output.js')) {
  const r = byBasename.get('validate-agent-output.js');

  // A minimal, self-contained "passing builder report" body that satisfies
  // VALIDATION_RULES_CORE.builder (requiredSections + requiredPatterns +
  // minLength 500) without depending on this repo's own reports.
  const passingBuilderReport = `---
agent: builder
version: v0.0.0
date: 2026-01-01
status: complete
task: fixture report for hooks contract test
---

# Builder Report (fixture)

## Design Decisions
This is a synthetic fixture report used only by scripts/test-hooks-contract.js
to exercise validate-agent-output.js in hook mode. It intentionally satisfies
all of the core @builder validation rules: required sections, required
patterns, and the minimum length threshold, so that the hook probe can assert
a clean exit 0 for a well-formed report.

### Files Created
- fixture/only.ts - not a real file, fixture content only

### Files Modified
- fixture/only.ts:1 - not a real change, fixture content only

### Quality Gates
- [x] typecheck passes (fixture)
- [x] tests pass (fixture)

### Tests
- fixture.test.ts - fixture assertions only

This paragraph exists purely to push the fixture body comfortably past the
500-character minimum length required by the @builder validation rule set,
without adding any real signal beyond what is already declared above.
`;

  const incompleteReport = `# oops\n\ntoo short`;

  // Sub-probe 1: passing report -> exit 0.
  {
    const fixture = makeFixtureCwd();
    try {
      const reportDir = path.join(fixture, 'reports', 'v0.0.0', 'sprint-99');
      fs.mkdirSync(reportDir, { recursive: true });
      fs.writeFileSync(path.join(reportDir, '03-builder-report.md'), passingBuilderReport);

      const payload = JSON.stringify({ cwd: fixture });
      const res = runScript(r.repoPath, { args: r.argsAfterScript, stdin: payload, cwd: fixture });
      check(
        'validate-agent-output.js: fresh PASSING builder report -> exit 0',
        res.status === 0,
        res.status !== 0 ? `exit ${res.status}, stdout: ${truncate(res.stdout)}, stderr: ${truncate(res.stderr)}` : ''
      );
      if (res.status !== 0) overallOk = false;
      assertNoUsageError('validate-agent-output.js (passing report)', res);
    } finally {
      rmrf(fixture);
    }
  }

  // Sub-probe 2: critically incomplete report -> exit 2.
  {
    const fixture = makeFixtureCwd();
    try {
      const reportDir = path.join(fixture, 'reports', 'v0.0.0', 'sprint-99');
      fs.mkdirSync(reportDir, { recursive: true });
      fs.writeFileSync(path.join(reportDir, '03-builder-report.md'), incompleteReport);

      const payload = JSON.stringify({ cwd: fixture });
      const res = runScript(r.repoPath, { args: r.argsAfterScript, stdin: payload, cwd: fixture });
      check(
        'validate-agent-output.js: critically incomplete report -> exit 2 (blocking)',
        res.status === 2,
        res.status !== 2 ? `exit ${res.status} (expected 2), stdout: ${truncate(res.stdout)}, stderr: ${truncate(res.stderr)}` : ''
      );
      if (res.status !== 2) overallOk = false;
      assertNoUsageError('validate-agent-output.js (incomplete report)', res);
    } finally {
      rmrf(fixture);
    }
  }

  // Sub-probe 3: no recent report at all -> exit 0.
  {
    const fixture = makeFixtureCwd();
    try {
      const payload = JSON.stringify({ cwd: fixture });
      const res = runScript(r.repoPath, { args: r.argsAfterScript, stdin: payload, cwd: fixture });
      check(
        'validate-agent-output.js: no recent report -> exit 0 (never breaks unrelated work)',
        res.status === 0,
        res.status !== 0 ? `exit ${res.status}, stdout: ${truncate(res.stdout)}, stderr: ${truncate(res.stderr)}` : ''
      );
      if (res.status !== 0) overallOk = false;
      assertNoUsageError('validate-agent-output.js (no report)', res);
    } finally {
      rmrf(fixture);
    }
  }
} else {
  check('validate-agent-output.js: wired and probed', false, 'not found among wired hooks — skipped');
}

// --- verify-changes.js (v8.7.0 - Sprint 02: Gate-Umbau) ---------------------
// This hook is deliberately NOT wired via config/claude-settings.json (that
// file is outside this sprint's write scope - only ~/.claude/settings.json
// is, and that's a local install file, not something CI can read). Probe it
// directly by its known repo path instead of via hookCommands discovery.
{
  const VERIFY_CHANGES_PATH = path.join(REPO_ROOT, 'scripts', 'verify-changes.js');
  const exists = fs.existsSync(VERIFY_CHANGES_PATH);
  check('verify-changes.js: exists in scripts/', exists, exists ? VERIFY_CHANGES_PATH : `expected at ${VERIFY_CHANGES_PATH}`);

  if (exists) {
    // Probe (a): a real git repo with a staged change but no recognized
    // project type (no package.json / pubspec.yaml / xcodeproj) -> exit 0,
    // zero bytes of output ("unknown means pass through, never block").
    {
      const fixture = makeFixtureCwd();
      try {
        const git = spawnSync('git', ['init', '-q'], { cwd: fixture, encoding: 'utf8' });
        spawnSync('git', ['config', 'user.email', 'test@example.com'], { cwd: fixture, encoding: 'utf8' });
        spawnSync('git', ['config', 'user.name', 'Test'], { cwd: fixture, encoding: 'utf8' });
        fs.writeFileSync(path.join(fixture, 'README.md'), 'hello\n');
        spawnSync('git', ['add', 'README.md'], { cwd: fixture, encoding: 'utf8' });

        const gitAvailable = !git.error;
        if (!gitAvailable) {
          check('verify-changes.js: no recognized project -> exit 0, zero output (soft-skip, git unavailable)', true, 'git not available - probe skipped');
        } else {
          const payload = JSON.stringify({ cwd: fixture });
          const res = runScript(VERIFY_CHANGES_PATH, { stdin: payload, cwd: fixture });
          const zeroOutput = res.stdout === '' && res.stderr === '';
          check(
            'verify-changes.js: no recognized project type -> exit 0',
            res.status === 0,
            res.status !== 0 ? `exit ${res.status}, stdout: ${truncate(res.stdout)}, stderr: ${truncate(res.stderr)}` : ''
          );
          check(
            'verify-changes.js: no recognized project type -> zero-byte output',
            zeroOutput,
            zeroOutput ? '' : `expected empty stdout/stderr, got stdout: ${truncate(res.stdout)}, stderr: ${truncate(res.stderr)}`
          );
          if (res.status !== 0 || !zeroOutput) overallOk = false;
          assertNoUsageError('verify-changes.js (no recognized project)', res);
        }
      } finally {
        rmrf(fixture);
      }
    }

    // Probe (b): no changes at all (clean git repo, or no repo) -> exit 0,
    // zero-byte output.
    {
      const fixture = makeFixtureCwd();
      try {
        spawnSync('git', ['init', '-q'], { cwd: fixture, encoding: 'utf8' });
        const payload = JSON.stringify({ cwd: fixture });
        const res = runScript(VERIFY_CHANGES_PATH, { stdin: payload, cwd: fixture });
        const zeroOutput = res.stdout === '' && res.stderr === '';
        check(
          'verify-changes.js: no changes -> exit 0',
          res.status === 0,
          res.status !== 0 ? `exit ${res.status}, stdout: ${truncate(res.stdout)}, stderr: ${truncate(res.stderr)}` : ''
        );
        check(
          'verify-changes.js: no changes -> zero-byte output',
          zeroOutput,
          zeroOutput ? '' : `expected empty stdout/stderr, got stdout: ${truncate(res.stdout)}, stderr: ${truncate(res.stderr)}`
        );
        if (res.status !== 0 || !zeroOutput) overallOk = false;
        assertNoUsageError('verify-changes.js (no changes)', res);
      } finally {
        rmrf(fixture);
      }
    }

    // Probe (c): garbage stdin -> exit 0, never breaks unrelated work.
    {
      const fixture = makeFixtureCwd();
      try {
        const res = runScript(VERIFY_CHANGES_PATH, { stdin: 'not valid json {{{', cwd: fixture });
        check(
          'verify-changes.js: garbage stdin -> exit 0 (never breaks unrelated work)',
          res.status === 0,
          res.status !== 0 ? `exit ${res.status}, stdout: ${truncate(res.stdout)}, stderr: ${truncate(res.stderr)}` : ''
        );
        if (res.status !== 0) overallOk = false;
        assertNoUsageError('verify-changes.js (garbage stdin)', res);
      } finally {
        rmrf(fixture);
      }
    }

    // Probe (d): package.json project with staged change runs npm scripts cleanly
    // on Windows and POSIX (guards against Windows `spawnSync npm.cmd EINVAL`).
    {
      const fixture = makeFixtureCwd();
      try {
        const git = spawnSync('git', ['init', '-q'], { cwd: fixture, encoding: 'utf8' });
        if (!git.error) {
          spawnSync('git', ['config', 'user.email', 'test@example.com'], { cwd: fixture, encoding: 'utf8' });
          spawnSync('git', ['config', 'user.name', 'Test'], { cwd: fixture, encoding: 'utf8' });
          fs.writeFileSync(
            path.join(fixture, 'package.json'),
            JSON.stringify({ name: 'ccgm-probe', version: '0.0.0', scripts: { test: 'node -e "process.exit(0)"' } })
          );
          spawnSync('git', ['add', 'package.json'], { cwd: fixture, encoding: 'utf8' });
          const payload = JSON.stringify({ cwd: fixture });
          const passRes = runScript(VERIFY_CHANGES_PATH, { stdin: payload, cwd: fixture });
          const passZero = passRes.stdout === '' && passRes.stderr === '';
          check(
            'verify-changes.js: passing package.json npm script -> exit 0, zero output',
            passRes.status === 0 && passZero,
            passRes.status === 0 && passZero ? '' : `exit ${passRes.status}, stderr: ${truncate(passRes.stderr)}`
          );
          if (passRes.status !== 0 || !passZero) overallOk = false;

          fs.writeFileSync(
            path.join(fixture, 'package.json'),
            JSON.stringify({ name: 'ccgm-probe', version: '0.0.0', scripts: { test: 'node -e "console.error(\'probe-fail\');process.exit(1)"' } })
          );
          spawnSync('git', ['add', 'package.json'], { cwd: fixture, encoding: 'utf8' });
          const failRes = runScript(VERIFY_CHANGES_PATH, { stdin: payload, cwd: fixture });
          const mentionsFailure = /npm run test/i.test(failRes.stderr) && !/EINVAL/i.test(failRes.stderr);
          check(
            'verify-changes.js: failing package.json npm script -> exit 2 without EINVAL',
            failRes.status === 2 && mentionsFailure,
            failRes.status === 2 && mentionsFailure ? '' : `exit ${failRes.status}, stderr: ${truncate(failRes.stderr)}`
          );
          if (failRes.status !== 2 || !mentionsFailure) overallOk = false;
        }
      } finally {
        rmrf(fixture);
      }
    }

    // Probe (e): pubspec.yaml project resolves dart (.bat/.cmd on Windows or binary on POSIX).
    {
      const fixture = makeFixtureCwd();
      const fakeBin = makeFixtureCwd();
      try {
        const git = spawnSync('git', ['init', '-q'], { cwd: fixture, encoding: 'utf8' });
        if (!git.error) {
          spawnSync('git', ['config', 'user.email', 'test@example.com'], { cwd: fixture, encoding: 'utf8' });
          spawnSync('git', ['config', 'user.name', 'Test'], { cwd: fixture, encoding: 'utf8' });
          fs.writeFileSync(path.join(fixture, 'pubspec.yaml'), 'name: ccgm_dart_probe\n');
          spawnSync('git', ['add', 'pubspec.yaml'], { cwd: fixture, encoding: 'utf8' });

          if (process.platform === 'win32') {
            fs.writeFileSync(
              path.join(fakeBin, 'dart.bat'),
              '@echo off\r\necho dart-probe-error 1>&2\r\nexit /b 1\r\n'
            );
          } else {
            const dartShim = path.join(fakeBin, 'dart');
            fs.writeFileSync(dartShim, '#!/bin/sh\necho dart-probe-error >&2\nexit 1\n');
            fs.chmodSync(dartShim, 0o755);
          }

          const envWithFakeDart = {
            ...process.env,
            PATH: `${fakeBin}${path.delimiter}${process.env.PATH || ''}`,
          };
          const payload = JSON.stringify({ cwd: fixture });
          const dartRes = spawnSync(process.execPath, [VERIFY_CHANGES_PATH], {
            cwd: fixture,
            input: payload,
            env: envWithFakeDart,
            encoding: 'utf8',
            timeout: 15000,
          });
          const caughtDartFailure = dartRes.status === 2 && /dart-probe-error/.test(dartRes.stderr || '');
          check(
            'verify-changes.js: failing pubspec.yaml dart analyze shim -> exit 2 (resolves dart.bat on Windows)',
            caughtDartFailure,
            caughtDartFailure ? '' : `exit ${dartRes.status}, stderr: ${truncate(dartRes.stderr || '')}`
          );
          if (!caughtDartFailure) overallOk = false;
        }
      } finally {
        rmrf(fakeBin);
        rmrf(fixture);
      }
    }
  } else {
    overallOk = false;
  }
}

// --- gate semantics (v8.7.0 sprint-02: @validator dissolved, checks/tester/
// security model) -------------------------------------------------------
// Not a hook-wiring probe like the ones above — this asserts the *contract*
// that made this sprint necessary: a gate at `null` (never required for this
// sprint) must never block a push, while a gate that actually ran and did
// not approve must block it. Exercised in-process against real fixture cwds,
// not spawned, since these are plain requires with no argv/stdin surface.
{
  const PRE_PUSH_PATH = path.join(REPO_ROOT, 'scripts', 'pre-push-check.js');
  const WORKFLOW_STATE_PATH = path.join(REPO_ROOT, 'scripts', 'workflow-state.js');

  function withFixtureState(state, fn) {
    const fixture = makeFixtureCwd();
    const prevCwd = process.cwd();
    try {
      fs.writeFileSync(path.join(fixture, '.ccgm-state.json'), JSON.stringify(state));
      process.chdir(fixture);
      return fn();
    } finally {
      process.chdir(prevCwd);
      rmrf(fixture);
    }
  }

  if (fs.existsSync(PRE_PUSH_PATH)) {
    delete require.cache[require.resolve(PRE_PUSH_PATH)];
    const { checkWorkflowState } = require(PRE_PUSH_PATH);

    // (a) checks APPROVED, tester/security never ran (null) -> push-eligible.
    {
      const result = withFixtureState(
        { workflowComplete: true, qualityGates: { checks: 'APPROVED', tester: null, security: null } },
        checkWorkflowState
      );
      check(
        'pre-push-check.js: checks=APPROVED, tester/security=null -> passed (never-run gate does not block)',
        result.passed === true,
        result.passed ? '' : `expected passed:true, got: ${JSON.stringify(result)}`
      );
      if (result.passed !== true) overallOk = false;
    }

    // (b) tester actually ran and is BLOCKED -> not push-eligible.
    {
      const result = withFixtureState(
        { workflowComplete: true, qualityGates: { checks: 'APPROVED', tester: 'BLOCKED', security: null } },
        checkWorkflowState
      );
      check(
        'pre-push-check.js: tester=BLOCKED -> not passed',
        result.passed === false,
        result.passed === false ? '' : `expected passed:false, got: ${JSON.stringify(result)}`
      );
      if (result.passed !== false) overallOk = false;
    }

    // (c) checks itself missing/null -> not push-eligible (mandatory gate).
    {
      const result = withFixtureState(
        { workflowComplete: true, qualityGates: { checks: null, tester: null, security: null } },
        checkWorkflowState
      );
      check(
        'pre-push-check.js: checks=null -> not passed (mandatory gate missing)',
        result.passed === false,
        result.passed === false ? '' : `expected passed:false, got: ${JSON.stringify(result)}`
      );
      if (result.passed !== false) overallOk = false;
    }
  } else {
    check('pre-push-check.js: exists for gate-semantics probe', false, `expected at ${PRE_PUSH_PATH}`);
    overallOk = false;
  }

  if (fs.existsSync(WORKFLOW_STATE_PATH)) {
    delete require.cache[require.resolve(WORKFLOW_STATE_PATH)];
    const ws = require(WORKFLOW_STATE_PATH);

    withFixtureState(null, () => {
      // No state file yet at this fixture cwd -> initWorkflow starts fresh.
      const state = ws.initWorkflow('bug', '0.0.0', 'gate-semantics fixture');
      const gatesOk =
        state.qualityGates.checks === null &&
        state.qualityGates.tester === null &&
        state.qualityGates.security === null;
      check(
        'workflow-state.js: initWorkflow() qualityGates shape is {checks,tester,security}, all null',
        gatesOk,
        gatesOk ? '' : `got: ${JSON.stringify(state.qualityGates)}`
      );
      if (!gatesOk) overallOk = false;

      const rejectedOldGate = ws.setGateResult('validator', 'APPROVED') === null;
      check(
        'workflow-state.js: setGateResult("validator", ...) is rejected (agent no longer exists)',
        rejectedOldGate,
        rejectedOldGate ? '' : 'setGateResult accepted a "validator" gate name'
      );
      if (!rejectedOldGate) overallOk = false;

      ws.setGateResult('security', 'APPROVED');
      const afterSecurity = ws.getResumeInfo();
      const securityTracked = afterSecurity.qualityGates.security === 'APPROVED';
      check(
        'workflow-state.js: setGateResult("security", "APPROVED") is tracked in getResumeInfo()',
        securityTracked,
        securityTracked ? '' : `got: ${JSON.stringify(afterSecurity.qualityGates)}`
      );
      if (!securityTracked) overallOk = false;
    });
  } else {
    check('workflow-state.js: exists for gate-semantics probe', false, `expected at ${WORKFLOW_STATE_PATH}`);
    overallOk = false;
  }
}

// --- sync-version.js manifest drift detection (v8.7.0 sprint-03: coherence
// sweep) -----------------------------------------------------------------
// This sprint added docs/orchestrator/VERSIONING.md and skills/release/SKILL.md
// to sync-version.js's MANIFEST after both drifted silently for a full
// release (stuck at "v8.5" header text while VERSION read 8.6.0). Prove the
// mechanism actually catches that class of drift: apply the manifest's own
// pattern for docs/orchestrator/VERSIONING.md to a synthetic header that
// matches VERSION (must report "ok") and to one that has drifted (must NOT
// report "ok" — i.e. --check would exit non-zero on it). Requires the real
// module in-process rather than spawning against a partial fixture repo,
// since spawning --check needs every OTHER manifest touchpoint to exist too.
{
  const SYNC_VERSION_PATH = path.join(REPO_ROOT, 'scripts', 'sync-version.js');
  const exists = fs.existsSync(SYNC_VERSION_PATH);
  check('sync-version.js: exists in scripts/', exists, exists ? SYNC_VERSION_PATH : `expected at ${SYNC_VERSION_PATH}`);

  if (exists) {
    delete require.cache[require.resolve(SYNC_VERSION_PATH)];
    const { MANIFEST } = require(SYNC_VERSION_PATH);
    const versioningEntry = MANIFEST.find(e => e.file === 'docs/orchestrator/VERSIONING.md');

    check(
      'sync-version.js: MANIFEST includes docs/orchestrator/VERSIONING.md',
      !!versioningEntry,
      versioningEntry ? '' : 'entry not found in MANIFEST'
    );

    if (versioningEntry) {
      const pattern = versioningEntry.patterns[0];
      const version = '8.6.0';

      // (a) consistent header -> pattern matches AND make(v) === matched text ("ok").
      const consistentContent = '# CC_GodMode Versioning & Release Law (v8.6.0, ADR-004)\n\nBody.\n';
      const mConsistent = consistentContent.match(pattern.find);
      const consistentOk = !!mConsistent && pattern.make(version, mConsistent) === mConsistent[0];
      check(
        'sync-version.js MANIFEST: consistent VERSIONING.md header (v8.6.0) matches VERSION -> "ok" (would exit 0)',
        consistentOk,
        consistentOk ? '' : `match: ${mConsistent ? mConsistent[0] : 'none'}`
      );
      if (!consistentOk) overallOk = false;

      // (b) artificially drifted header (v8.5, two-digit, VERSION=8.6.0) -> pattern
      // must either fail to match (missing -> --check exit 1) or match with a
      // replacement that differs from the current text (updated -> drift ->
      // --check exit 1). Either way, NOT "ok".
      const driftedContent = '# CC_GodMode Versioning & Release Law (v8.5, ADR-004)\n\nBody.\n';
      const mDrifted = driftedContent.match(pattern.find);
      const driftedIsOk = !!mDrifted && pattern.make(version, mDrifted) === mDrifted[0];
      check(
        'sync-version.js MANIFEST: drifted VERSIONING.md header (v8.5 vs VERSION=8.6.0) is NOT "ok" (would exit 1)',
        !driftedIsOk,
        driftedIsOk ? `unexpectedly matched as ok: ${mDrifted[0]}` : ''
      );
      if (driftedIsOk) overallOk = false;
    } else {
      overallOk = false;
    }
  } else {
    overallOk = false;
  }
}

// --- installer hook-merge contract + verify-install.js (v8.7.0 sprint-04:
// install/update path) --------------------------------------------------
// Everything here runs against a disposable temp directory used as
// CLAUDE_HOME — the maintainer's real ~/.claude/settings.json is never
// touched. The installer's single most dangerous property is that a merge
// must never destroy a user's own settings.json keys; that is asserted here,
// not assumed.
{
  const INSTALLER_PATH = path.join(REPO_ROOT, 'scripts', 'apply-global-claude-setup.sh');
  const INSTALLER_PS1_PATH = path.join(REPO_ROOT, 'scripts', 'apply-global-claude-setup.ps1');
  const VERIFY_INSTALL_PATH = path.join(REPO_ROOT, 'scripts', 'verify-install.js');
  const installerExists = fs.existsSync(INSTALLER_PATH);
  check('apply-global-claude-setup.sh: exists in scripts/', installerExists, installerExists ? INSTALLER_PATH : `expected at ${INSTALLER_PATH}`);
  check('verify-install.js: exists in scripts/', fs.existsSync(VERIFY_INSTALL_PATH), fs.existsSync(VERIFY_INSTALL_PATH) ? VERIFY_INSTALL_PATH : `expected at ${VERIFY_INSTALL_PATH}`);

  // Probe the installer this platform's users actually run. The bash
  // installer rejects a Windows-style CLAUDE_HOME outright ("must be an
  // absolute path"), so on Windows every case below used to fail for a
  // reason unrelated to what it asserts - while the PowerShell installer,
  // the only one a Windows user can run, was never exercised at all. That
  // gap is how a .ps1 that did not even parse shipped in v9.0.0 (#46).
  function runInstaller(claudeHome, extraArgs = []) {
    if (process.platform === 'win32') {
      const flagMap = { '--check': '-Check', '--fix-hooks': '-FixHooks', '--no-hooks': '-NoHooks' };
      const psArgs = extraArgs.map(a => flagMap[a] || a);
      return spawnSync(
        'powershell.exe',
        [
          '-ExecutionPolicy', 'Bypass', '-NoProfile',
          '-File', INSTALLER_PS1_PATH,
          '-ClaudeHome', claudeHome,
          ...psArgs,
        ],
        { cwd: REPO_ROOT, env: { ...process.env }, encoding: 'utf8', timeout: 60000 }
      );
    }
    return spawnSync('bash', [INSTALLER_PATH, ...extraArgs], {
      cwd: REPO_ROOT,
      env: { ...process.env, CLAUDE_HOME: claudeHome },
      encoding: 'utf8',
      timeout: 30000,
    });
  }

  function runVerifyInstall(claudeHome, { fromInstalledCopy = false } = {}) {
    const scriptPath = fromInstalledCopy ? path.join(claudeHome, 'scripts', 'verify-install.js') : VERIFY_INSTALL_PATH;
    return spawnSync(process.execPath, [scriptPath], {
      cwd: fromInstalledCopy ? claudeHome : REPO_ROOT,
      env: { ...process.env, CLAUDE_HOME: claudeHome },
      encoding: 'utf8',
      timeout: 15000,
    });
  }

  if (installerExists) {
    // Case 1: merge into a settings.json with foreign keys (model,
    // effortLevel, permissions, a foreign hook) -> all four survive
    // unchanged, GodMode hooks are added.
    {
      const claudeHome = makeFixtureCwd();
      try {
        const settingsPath = path.join(claudeHome, 'settings.json');
        const foreignSettings = {
          model: 'my-custom-model',
          effortLevel: 'max',
          permissions: { allowedTools: ['MyOwnTool'] },
          hooks: {
            SessionStart: [
              { hooks: [{ type: 'command', command: 'echo foreign-hook', timeout: 5 }] },
            ],
          },
        };
        fs.writeFileSync(settingsPath, JSON.stringify(foreignSettings, null, 2));

        const res = runInstaller(claudeHome);
        check(
          'installer: merge run against foreign settings.json exits 0',
          res.status === 0,
          res.status !== 0 ? `exit ${res.status}, stderr: ${truncate(res.stderr)}` : ''
        );
        if (res.status !== 0) overallOk = false;

        let merged = null;
        try { merged = JSON.parse(fs.readFileSync(settingsPath, 'utf8')); } catch (e) { merged = null; }

        const foreignKeysSurvived = !!merged &&
          merged.model === 'my-custom-model' &&
          merged.effortLevel === 'max' &&
          JSON.stringify(merged.permissions) === JSON.stringify({ allowedTools: ['MyOwnTool'] });
        check(
          'installer merge: foreign top-level keys (model, effortLevel, permissions) survive unchanged',
          foreignKeysSurvived,
          foreignKeysSurvived ? '' : `got: ${truncate(JSON.stringify(merged))}`
        );
        if (!foreignKeysSurvived) overallOk = false;

        const sessionStartEntries = merged && merged.hooks && merged.hooks.SessionStart;
        const foreignHookSurvived = Array.isArray(sessionStartEntries) &&
          sessionStartEntries.some(e => Array.isArray(e.hooks) && e.hooks.some(h => h.command === 'echo foreign-hook'));
        check(
          'installer merge: foreign SessionStart hook entry ("echo foreign-hook") survives',
          foreignHookSurvived,
          foreignHookSurvived ? '' : `SessionStart entries: ${truncate(JSON.stringify(sessionStartEntries))}`
        );
        if (!foreignHookSurvived) overallOk = false;

        const godmodeHooksAdded = Array.isArray(sessionStartEntries) &&
          sessionStartEntries.some(e => Array.isArray(e.hooks) && e.hooks.some(h => /session-start\.js/.test(h.command || '')));
        check(
          'installer merge: GodMode SessionStart hook (session-start.js) is added alongside the foreign one',
          godmodeHooksAdded,
          godmodeHooksAdded ? '' : `SessionStart entries: ${truncate(JSON.stringify(sessionStartEntries))}`
        );
        if (!godmodeHooksAdded) overallOk = false;
      } finally {
        rmrf(claudeHome);
      }
    }

    // Case 2: second run in a row -> no duplicate hook entries.
    {
      const claudeHome = makeFixtureCwd();
      try {
        const res1 = runInstaller(claudeHome);
        const res2 = runInstaller(claudeHome);
        check(
          'installer: two consecutive runs both exit 0',
          res1.status === 0 && res2.status === 0,
          (res1.status !== 0 || res2.status !== 0) ? `run1 exit ${res1.status}, run2 exit ${res2.status}` : ''
        );
        if (res1.status !== 0 || res2.status !== 0) overallOk = false;

        const settingsPath = path.join(claudeHome, 'settings.json');
        let merged = null;
        try { merged = JSON.parse(fs.readFileSync(settingsPath, 'utf8')); } catch (e) { merged = null; }
        const sessionStartEntries = (merged && merged.hooks && merged.hooks.SessionStart) || [];
        let sessionStartHookCount = 0;
        for (const entry of sessionStartEntries) {
          if (Array.isArray(entry.hooks)) {
            sessionStartHookCount += entry.hooks.filter(h => /session-start\.js/.test(h.command || '')).length;
          }
        }
        const noDuplicates = sessionStartHookCount === 1;
        check(
          'installer: second consecutive run does not duplicate the SessionStart hook entry',
          noDuplicates,
          noDuplicates ? '' : `found ${sessionStartHookCount} session-start.js entries after 2 runs (expected 1)`
        );
        if (!noDuplicates) overallOk = false;
      } finally {
        rmrf(claudeHome);
      }
    }

    // Case 3: no settings.json present -> installer creates one with all
    // hooks from config/claude-settings.json.
    {
      const claudeHome = makeFixtureCwd();
      try {
        const settingsPath = path.join(claudeHome, 'settings.json');
        const res = runInstaller(claudeHome);
        check(
          'installer: fresh install (no settings.json) exits 0',
          res.status === 0,
          res.status !== 0 ? `exit ${res.status}, stderr: ${truncate(res.stderr)}` : ''
        );
        if (res.status !== 0) overallOk = false;

        const created = fs.existsSync(settingsPath);
        check('installer: settings.json is created from scratch', created, created ? '' : `expected at ${settingsPath}`);
        if (!created) overallOk = false;

        if (created) {
          let merged = null;
          try { merged = JSON.parse(fs.readFileSync(settingsPath, 'utf8')); } catch (e) { merged = null; }
          const canonicalEvents = Object.keys((settings && settings.hooks) || {});
          const allEventsPresent = !!merged && canonicalEvents.every(ev => merged.hooks && Array.isArray(merged.hooks[ev]) && merged.hooks[ev].length > 0);
          check(
            'installer: freshly created settings.json contains all hook events from config/claude-settings.json',
            allEventsPresent,
            allEventsPresent ? '' : `expected events ${canonicalEvents.join(', ')}, got: ${truncate(JSON.stringify(merged && merged.hooks))}`
          );
          if (!allEventsPresent) overallOk = false;
        }
      } finally {
        rmrf(claudeHome);
      }
    }

    // Case 4: verify-install.js against a complete installation -> exit 0.
    {
      const claudeHome = makeFixtureCwd();
      try {
        const installRes = runInstaller(claudeHome);
        check(
          'installer: setup run for verify-install fixture exits 0',
          installRes.status === 0,
          installRes.status !== 0 ? `exit ${installRes.status}, stderr: ${truncate(installRes.stderr)}` : ''
        );
        if (installRes.status !== 0) overallOk = false;

        const verifyRes = runVerifyInstall(claudeHome);
        check(
          'verify-install.js: complete installation -> exit 0',
          verifyRes.status === 0,
          verifyRes.status !== 0 ? `exit ${verifyRes.status}, stdout: ${truncate(verifyRes.stdout)}, stderr: ${truncate(verifyRes.stderr)}` : ''
        );
        if (verifyRes.status !== 0) overallOk = false;
        assertNoUsageError('verify-install.js (complete install)', verifyRes);

        // Case 5: remove one agent -> exit 1, its name is in the output.
        const removedAgentPath = path.join(claudeHome, 'agents', 'builder.md');
        fs.rmSync(removedAgentPath, { force: true });
        const verifyResMissing = runVerifyInstall(claudeHome);
        check(
          'verify-install.js: installation with a removed agent -> exit 1',
          verifyResMissing.status === 1,
          verifyResMissing.status !== 1 ? `exit ${verifyResMissing.status}, stdout: ${truncate(verifyResMissing.stdout)}` : ''
        );
        if (verifyResMissing.status !== 1) overallOk = false;

        const namesMissingAgent = /builder\.md/.test(verifyResMissing.stdout);
        check(
          'verify-install.js: missing-agent output names "builder.md" concretely',
          namesMissingAgent,
          namesMissingAgent ? '' : `stdout: ${truncate(verifyResMissing.stdout)}`
        );
        if (!namesMissingAgent) overallOk = false;
      } finally {
        rmrf(claudeHome);
      }
    }

    // Case 6: standalone --fix-hooks / -FixHooks with explicit target home only
    // wires settings.json and does NOT mirror agents/skills.
    {
      const claudeHome = makeFixtureCwd();
      try {
        const fixRes = runInstaller(claudeHome, ['--fix-hooks']);
        const settingsOnly =
          fixRes.status === 0 &&
          fs.existsSync(path.join(claudeHome, 'settings.json')) &&
          !fs.existsSync(path.join(claudeHome, 'agents'));
        check(
          'installer: standalone --fix-hooks / -FixHooks wires settings.json without full file install',
          settingsOnly,
          settingsOnly
            ? ''
            : `exit ${fixRes.status}, settings=${fs.existsSync(path.join(claudeHome, 'settings.json'))}, agents=${fs.existsSync(path.join(claudeHome, 'agents'))}`
        );
        if (!settingsOnly) overallOk = false;
      } finally {
        rmrf(claudeHome);
      }
    }
  } else {
    check('installer hook-merge contract: skipped (installer script not found)', false, `expected at ${INSTALLER_PATH}`);
    overallOk = false;
  }
}

// ---------------------------------------------------------------------------
// Summary
// ---------------------------------------------------------------------------

console.log('');
console.log('='.repeat(70));
const passCount = results.filter(r => r.pass).length;
console.log(`Summary: ${passCount}/${results.length} checks passed`);
console.log('='.repeat(70));

if (!overallOk) {
  console.log('');
  console.log('FAILED checks:');
  results.filter(r => !r.pass).forEach(r => console.log(`  - ${r.name}`));
  console.log('');
  process.exit(1);
}

console.log('');
console.log('All hook contract checks passed.');
process.exit(0);
