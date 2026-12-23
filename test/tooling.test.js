'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const installer = require('../scripts/install-all');
const lib = require('../hooks/lib');
const tooling = require('../hooks/tooling');

const ROOT = path.resolve(__dirname, '..');
const INSTALL_SCRIPT = path.join(ROOT, 'scripts', 'install-all.js');
const TOOLING_MODULE_PATH = path.join(ROOT, 'hooks', 'tooling.js');
const SESSION_START_SCRIPT = path.join(ROOT, 'hooks', 'session-start.js');
const SUBAGENT_START_SCRIPT = path.join(ROOT, 'hooks', 'subagent-start.js');
const PROMPT_SCRIPT = path.join(ROOT, 'hooks', 'prompt.js');

function makeTempDir(prefix) {
  return fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
}

function makeFakeExecutable(binDir, name) {
  fs.mkdirSync(binDir, { recursive: true });
  const filePath =
    process.platform === 'win32' ? path.join(binDir, `${name}.cmd`) : path.join(binDir, name);
  const body =
    process.platform === 'win32'
      ? '@ECHO off\r\necho ok\r\n'
      : '#!/bin/sh\necho ok\n';
  fs.writeFileSync(filePath, body, { encoding: 'utf8', mode: 0o755 });
  if (process.platform !== 'win32') {
    fs.chmodSync(filePath, 0o755);
  }
  return filePath;
}

function makeIsolatedEnv(tmp, overrides = {}) {
  const home = path.join(tmp, 'home');
  const xdg = path.join(tmp, 'xdg');
  const crewDir = path.join(tmp, 'crew');
  const stateDir = path.join(tmp, 'state');
  fs.mkdirSync(home, { recursive: true });
  const env = {
    HOME: home,
    USERPROFILE: home,
    XDG_CONFIG_HOME: xdg,
    CREW_CONFIG_DIR: crewDir,
    MEASUREUP_STATE_DIR: stateDir,
    PATH: '',
  };
  if (process.platform === 'win32') {
    env.PATHEXT = '.EXE;.CMD;.BAT';
    env.SystemRoot = process.env.SystemRoot || '';
  }
  return { ...env, ...overrides };
}

// ---------------------------------------------------------------------------
// (a) CLI flag parsing & invalid-value rejection
// ---------------------------------------------------------------------------

test('tooling CLI flags: parseCliArgs accepts all valid tri-state forms & rejects invalid values/unknown flags', () => {
  assert.deepStrictEqual(installer.parseCliArgs([]), {
    help: false,
    dryRun: false,
    json: false,
    pull: false,
    noPull: false,
    noHooks: false,
    mirrorSkills: false,
    harnesses: undefined,
    sloptimizeMode: undefined,
    graphNavigationMode: undefined,
    antigravityMode: undefined,
  });

  assert.equal(installer.parseCliArgs(['--pull']).pull, true);
  assert.equal(installer.parseCliArgs(['--pull']).noPull, false);
  assert.equal(installer.parseCliArgs(['--pull', '--no-pull']).pull, false);
  assert.equal(installer.parseCliArgs(['--pull', '--no-pull']).noPull, true);
  assert.equal(installer.parseCliArgs(['--mirror-skills']).mirrorSkills, true);
  assert.equal(installer.parseCliArgs(['--no-hooks']).noHooks, true);

  assert.equal(installer.parseCliArgs(['--sloptimize']).sloptimizeMode, 'enabled');
  assert.equal(installer.parseCliArgs(['--no-sloptimize']).sloptimizeMode, 'disabled');
  assert.equal(installer.parseCliArgs(['--sloptimize=auto']).sloptimizeMode, 'auto');
  assert.equal(installer.parseCliArgs(['--sloptimize=enabled']).sloptimizeMode, 'enabled');
  assert.equal(installer.parseCliArgs(['--sloptimize=disabled']).sloptimizeMode, 'disabled');

  assert.equal(installer.parseCliArgs(['--graph-nav']).graphNavigationMode, 'enabled');
  assert.equal(installer.parseCliArgs(['--no-graph-nav']).graphNavigationMode, 'disabled');
  assert.equal(installer.parseCliArgs(['--graph-nav=auto']).graphNavigationMode, 'auto');
  assert.equal(installer.parseCliArgs(['--graph-nav=enabled']).graphNavigationMode, 'enabled');
  assert.equal(installer.parseCliArgs(['--graph-nav=disabled']).graphNavigationMode, 'disabled');

  for (const bad of [
    ['--sloptimize=bogus'],
    ['--sloptimize='],
    ['--sloptimize=maybe'],
    ['--graph-nav=invalid'],
    ['--graph-nav='],
    ['--graph-nav=always'],
    ['--unknown-tooling-flag'],
  ]) {
    assert.throws(
      () => installer.parseCliArgs(bad),
      /Invalid --(?:sloptimize|graph-nav)|Unknown installer option/,
      `expected parseCliArgs(${JSON.stringify(bad)}) to throw`
    );
  }

  // Hermetic CLI subprocess checks: invalid flags exit non-zero & write zero files
  const tmp = makeTempDir('mu-cli-invalid-');
  try {
    const env = makeIsolatedEnv(tmp);
    for (const args of [['--sloptimize=bogus'], ['--graph-nav=nope'], ['--sloptimize=']]) {
      const res = spawnSync(process.execPath, [INSTALL_SCRIPT, ...args], {
        cwd: ROOT,
        env,
        encoding: 'utf8',
      });
      assert.notEqual(res.status, 0, `${args.join(' ')} must exit non-zero`);
      assert.match(res.stderr, /Invalid --(?:sloptimize|graph-nav)/);
      assert.equal(fs.existsSync(env.XDG_CONFIG_HOME), false, 'invalid CLI call must not write config');
      assert.equal(fs.existsSync(env.CREW_CONFIG_DIR), false, 'invalid CLI call must not write registry');
    }

    // Valid --dry-run --json reports resolved modes without mutating disk
    const dryRes = spawnSync(
      process.execPath,
      [INSTALL_SCRIPT, '--dry-run', '--json', '--sloptimize=enabled', '--no-graph-nav'],
      { cwd: ROOT, env, encoding: 'utf8' }
    );
    assert.equal(dryRes.status, 0, `dry-run failed: ${dryRes.stderr}`);
    const parsed = JSON.parse(dryRes.stdout);
    assert.equal(parsed.tooling.sloptimize, 'enabled');
    assert.equal(parsed.tooling.graphNavigation, 'disabled');
    assert.equal(parsed.tooling.persisted, false);
    assert.equal(parsed.tooling.dryRun, true);
    assert.equal(fs.existsSync(env.XDG_CONFIG_HOME), false, '--dry-run must not create config dir');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// (b) CREW_SLOPTIMIZE_MODE / CREW_GRAPH_NAVIGATION_MODE env & Crew registry inheritance
// ---------------------------------------------------------------------------

test('tooling inheritance: CREW_SLOPTIMIZE_MODE / CREW_GRAPH_NAVIGATION_MODE env vars, Crew registry fallback & CLI override persistence', () => {
  const tmp = makeTempDir('mu-cli-inherit-');
  try {
    const fakePrompts = path.join(tmp, 'crew-prompts');
    fs.mkdirSync(fakePrompts, { recursive: true });
    const slopPrompt = path.join(fakePrompts, 'sloptimize.md');
    const graphPrompt = path.join(fakePrompts, 'graph-navigation.md');
    fs.writeFileSync(slopPrompt, '# sloptimize\n', 'utf8');
    fs.writeFileSync(graphPrompt, '# graph-nav\n', 'utf8');

    // Seed existing MeasureUp config to ensure installer preserves sibling keys (defaultLevel/defaultPersona)
    const baseEnv = makeIsolatedEnv(tmp);
    const cfgPath = installer.resolveMeasureUpConfigPath(baseEnv, baseEnv.HOME);
    fs.mkdirSync(path.dirname(cfgPath), { recursive: true });
    fs.writeFileSync(
      cfgPath,
      JSON.stringify({ defaultLevel: 'paranoid', defaultPersona: 'dave' }, null, 2) + '\n',
      'utf8'
    );

    // 1. Env inheritance from Crew installer
    const crewEnv = {
      ...baseEnv,
      CREW_SLOPTIMIZE_MODE: 'enabled',
      CREW_GRAPH_NAVIGATION_MODE: 'disabled',
      CREW_SLOPTIMIZE_PROMPT: slopPrompt,
      CREW_GRAPH_NAVIGATION_PROMPT: graphPrompt,
    };
    const resInherit = spawnSync(process.execPath, [INSTALL_SCRIPT, '--no-pull', '--json'], {
      cwd: ROOT,
      env: crewEnv,
      encoding: 'utf8',
    });
    assert.equal(resInherit.status, 0, resInherit.stderr);
    const reportInherit = JSON.parse(resInherit.stdout);
    assert.equal(reportInherit.tooling.sloptimize, 'enabled');
    assert.equal(reportInherit.tooling.graphNavigation, 'disabled');
    assert.equal(reportInherit.tooling.sloptimizePromptPath, slopPrompt);
    assert.equal(reportInherit.tooling.graphNavigationPromptPath, null);
    assert.equal(reportInherit.tooling.persisted, true);

    const savedCfg = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
    assert.equal(savedCfg.defaultLevel, 'paranoid', 'existing defaultLevel must be preserved');
    assert.equal(savedCfg.defaultPersona, 'dave', 'existing defaultPersona must be preserved');
    assert.equal(savedCfg.tooling.sloptimize, 'enabled');
    assert.equal(savedCfg.tooling.graphNavigation, 'disabled');
    assert.equal(savedCfg.tooling.sloptimizePromptPath, slopPrompt);
    assert.equal(savedCfg.tooling.graphNavigationPromptPath, null);

    // 2. Explicit CLI flags override env vars
    const resOverride = spawnSync(
      process.execPath,
      [INSTALL_SCRIPT, '--no-pull', '--json', '--no-sloptimize', '--graph-nav=enabled'],
      { cwd: ROOT, env: crewEnv, encoding: 'utf8' }
    );
    assert.equal(resOverride.status, 0, resOverride.stderr);
    const reportOverride = JSON.parse(resOverride.stdout);
    assert.equal(reportOverride.tooling.sloptimize, 'disabled');
    assert.equal(reportOverride.tooling.graphNavigation, 'enabled');
    assert.equal(reportOverride.tooling.sloptimizePromptPath, null);
    assert.equal(reportOverride.tooling.graphNavigationPromptPath, graphPrompt);

    // 3. Crew $CREW_CONFIG_DIR/registry.json fallback when CLI flags & env vars are absent
    const tmpReg = makeTempDir('mu-reg-fallback-');
    try {
      const regEnv = makeIsolatedEnv(tmpReg);
      fs.mkdirSync(regEnv.CREW_CONFIG_DIR, { recursive: true });
      fs.writeFileSync(
        path.join(regEnv.CREW_CONFIG_DIR, 'registry.json'),
        JSON.stringify({
          schemaVersion: '1.1.0',
          executiveModel: {
            sloptimizePromptPath: slopPrompt,
            graphNavigationPromptPath: graphPrompt,
            toolingIntegration: {
              sloptimize: 'enabled',
              graphNavigation: 'auto',
              sloptimizePromptPath: slopPrompt,
              graphNavigationPromptPath: graphPrompt,
            },
          },
        }),
        'utf8'
      );
      const resolved = installer.resolveToolingOptions({ env: regEnv, home: regEnv.HOME });
      assert.equal(resolved.sloptimize, 'enabled');
      assert.equal(resolved.graphNavigation, 'auto');
      assert.equal(resolved.sloptimizePromptPath, slopPrompt);
      assert.equal(resolved.graphNavigationPromptPath, graphPrompt);
    } finally {
      fs.rmSync(tmpReg, { recursive: true, force: true });
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// (c) Environment-validated lazy-load for both sloptimize & graph-navigation
// ---------------------------------------------------------------------------

test('runtime lazy-load: validates PATH binaries and repo graph artifacts before enabling sloptimize or graph-navigation', () => {
  const tmp = makeTempDir('mu-runtime-tooling-');
  try {
    const binDir = path.join(tmp, 'bin');
    makeFakeExecutable(binDir, 'st');
    makeFakeExecutable(binDir, 'crew-graph');

    const promptDir = path.join(tmp, 'prompts');
    fs.mkdirSync(promptDir, { recursive: true });
    const slopPrompt = path.join(promptDir, 'sloptimize.md');
    const graphPrompt = path.join(promptDir, 'graph-navigation.md');
    fs.writeFileSync(slopPrompt, '# sloptimize\n', 'utf8');
    fs.writeFileSync(graphPrompt, '# graph-nav\n', 'utf8');

    const emptyRepo = path.join(tmp, 'repo-plain');
    fs.mkdirSync(emptyRepo, { recursive: true });

    const graphRepo = path.join(tmp, 'repo-graphed');
    fs.mkdirSync(path.join(graphRepo, '.crew'), { recursive: true });
    fs.writeFileSync(
      path.join(graphRepo, '.crew', 'graph.json'),
      JSON.stringify({ schema: 'crew.code-graph.v1', owner: 'measureup', nodes: [], edges: [] }) + '\n',
      'utf8'
    );

    // Case 1: st on PATH, plain repo (no graph.json) -> sloptimize active, graph-nav inactive
    const envWithBins = makeIsolatedEnv(tmp, {
      PATH: binDir,
      MEASUREUP_LEVEL: 'full',
      CREW_SLOPTIMIZE_PROMPT: slopPrompt,
      CREW_GRAPH_NAVIGATION_PROMPT: graphPrompt,
    });
    const plainState = lib.resolveToolingState(emptyRepo, envWithBins);
    assert.equal(plainState.sloptimizeMode, 'auto');
    assert.equal(plainState.sloptimizeActive, true);
    assert.equal(plainState.sloptimizePromptPath, slopPrompt);
    assert.equal(plainState.graphNavigationActive, false);
    assert.equal(plainState.graphNavigationReason, 'repo-unconfigured');
    assert.equal(plainState.graphNavigationPromptPath, null);

    // Case 2: st + crew-graph on PATH AND local .crew/graph.json -> BOTH active
    const graphState = lib.resolveToolingState(graphRepo, envWithBins);
    assert.equal(graphState.sloptimizeActive, true);
    assert.equal(graphState.sloptimizePromptPath, slopPrompt);
    assert.equal(graphState.graphNavigationActive, true);
    assert.equal(graphState.graphNavigationReason, 'graph-local');
    assert.equal(graphState.crewGraphDetected, true);
    assert.equal(graphState.localGraphPath, '.crew/graph.json');
    assert.equal(graphState.localGraphSource, 'crew-graph');
    assert.equal(graphState.graphOwnedByFlashmob, false);
    assert.equal(graphState.graphCanWrite, true);
    assert.equal(graphState.graphNavigationPromptPath, graphPrompt);

    // Verify hooks/session-start.js surfaces active lazy-load directive within <= 1,100 token budget
    const ssRes = spawnSync(process.execPath, [SESSION_START_SCRIPT], {
      cwd: ROOT,
      input: JSON.stringify({ session_id: 'tooling-active', cwd: graphRepo }),
      env: envWithBins,
      encoding: 'utf8',
    });
    assert.equal(ssRes.status, 0, ssRes.stderr);
    const ssBytes = Buffer.byteLength(ssRes.stdout, 'utf8');
    assert.ok(ssBytes / 4 <= 1100, `session-start stdout exceeded 1100 tok (${(ssBytes / 4).toFixed(1)})`);
    const ssCtx = JSON.parse(ssRes.stdout).hookSpecificOutput.additionalContext;
    assert.ok(ssCtx.includes('st=on'));
    assert.ok(ssCtx.includes('$CREW_SLOPTIMIZE_PROMPT'));
    assert.ok(ssCtx.includes('graph-nav=on'));
    assert.ok(ssCtx.includes('$CREW_GRAPH_NAVIGATION_PROMPT'));
    // Must not leak raw temp host paths into prompt context (INV-13 hygiene)
    assert.equal(ssCtx.includes(slopPrompt), false);
    assert.equal(ssCtx.includes(graphPrompt), false);

    // Case 3: st absent from PATH (even with CREW_SLOPTIMIZE_MODE=enabled) -> ordinary commands, zero st prefixing
    const envNoBins = makeIsolatedEnv(tmp, {
      PATH: '',
      MEASUREUP_LEVEL: 'full',
      CREW_SLOPTIMIZE_MODE: 'enabled',
      CREW_SLOPTIMIZE_PROMPT: slopPrompt,
      CREW_GRAPH_NAVIGATION_PROMPT: graphPrompt,
    });
    const absentState = lib.resolveToolingState(graphRepo, envNoBins);
    assert.equal(absentState.sloptimizeActive, false);
    assert.equal(absentState.sloptimizeReason, 'st-absent');
    assert.equal(absentState.sloptimizePromptPath, null);
    assert.equal(absentState.graphNavigationActive, false);
    assert.equal(absentState.graphNavigationReason, 'tools-absent');
    assert.equal(absentState.graphNavigationPromptPath, null);
    assert.match(lib.formatToolingDirective(absentState), /zero st prefixing/);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// (d) Clean opt-out (disabled / --no-sloptimize / --no-graph-nav / ST_DISABLED=1)
// ---------------------------------------------------------------------------

test('clean opt-out: persisted disabled modes and ST_DISABLED=1 suppress st prefixing & graph-nav even when tools exist', () => {
  const tmp = makeTempDir('mu-opt-out-');
  try {
    const binDir = path.join(tmp, 'bin');
    makeFakeExecutable(binDir, 'st');
    makeFakeExecutable(binDir, 'crew-graph');

    const graphRepo = path.join(tmp, 'repo-graphed');
    fs.mkdirSync(path.join(graphRepo, '.crew'), { recursive: true });
    fs.writeFileSync(
      path.join(graphRepo, '.crew', 'graph.json'),
      JSON.stringify({ schema: 'crew.code-graph.v1', nodes: [], edges: [] }) + '\n',
      'utf8'
    );

    const env = makeIsolatedEnv(tmp, { PATH: binDir, MEASUREUP_LEVEL: 'full' });

    // 1. Persist --no-sloptimize --no-graph-nav via installer and verify runtime respects persisted opt-out
    const installRes = spawnSync(
      process.execPath,
      [INSTALL_SCRIPT, '--no-pull', '--no-sloptimize', '--no-graph-nav'],
      { cwd: ROOT, env, encoding: 'utf8' }
    );
    assert.equal(installRes.status, 0, installRes.stderr);

    const persistedOff = lib.resolveToolingState(graphRepo, env);
    assert.equal(persistedOff.sloptimizeMode, 'disabled');
    assert.equal(persistedOff.sloptimizeActive, false);
    assert.equal(persistedOff.sloptimizeReason, 'disabled');
    assert.equal(persistedOff.sloptimizePromptPath, null);
    assert.equal(persistedOff.graphNavigationMode, 'disabled');
    assert.equal(persistedOff.graphNavigationActive, false);
    assert.equal(persistedOff.graphNavigationReason, 'disabled');
    assert.equal(persistedOff.graphNavigationPromptPath, null);

    // 2. ST_DISABLED=1 hard opt-out overrides CREW_SLOPTIMIZE_MODE=enabled even with st present on PATH
    const stDisabledEnv = {
      ...env,
      CREW_SLOPTIMIZE_MODE: 'enabled',
      ST_DISABLED: '1',
      CREW_SLOPTIMIZE_PROMPT: path.join(tmp, 'sloptimize.md'),
    };
    const stDisabledState = lib.resolveToolingState(graphRepo, stDisabledEnv);
    assert.equal(stDisabledState.sloptimizeActive, false);
    assert.equal(stDisabledState.sloptimizeReason, 'ST_DISABLED=1');
    assert.equal(stDisabledState.sloptimizePromptPath, null);

    const ssRes = spawnSync(process.execPath, [SESSION_START_SCRIPT], {
      cwd: ROOT,
      input: JSON.stringify({ session_id: 'opt-out', cwd: graphRepo }),
      env: stDisabledEnv,
      encoding: 'utf8',
    });
    assert.equal(ssRes.status, 0, ssRes.stderr);
    const ssCtx = JSON.parse(ssRes.stdout).hookSpecificOutput.additionalContext;
    assert.ok(ssCtx.includes('st=off (ST_DISABLED=1; ordinary cmds, zero st prefixing)'));
    assert.ok(ssCtx.includes('graph-nav=off (disabled; ordinary search)'));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// (e) Zero hardcoded local home paths across installer, hooks, prompts & tests
// ---------------------------------------------------------------------------

test('zero hardcoded local home paths across tooling installer, hooks, docs, skills & tests', () => {
  const localPathRe = new RegExp('/Us' + 'ers/|/ho' + 'me/|[a-z]:[\\\\/]Us' + 'ers[\\\\/]', 'i');
  const filesToCheck = [
    'AGENTS.md',
    'lib/fs-safe.js',
    'scripts/install-all.js',
    'scripts/install-tools.js',
    'scripts/antigravity-mode.js',
    'scripts/cursor-sync.js',
    'scripts/codex-config.js',
    'hooks/tooling.js',
    'hooks/lib.js',
    'hooks/session-start.js',
    'hooks/subagent-start.js',
    'hooks/prompt.js',
    'skills/measureup/SKILL.md',
    'skills/measureup-track/SKILL.md',
    'test/hardening.test.js',
    'test/install-tools.test.js',
    'test/tooling.test.js',
    'test/portable.test.js',
  ];
  for (const rel of filesToCheck) {
    const content = fs.readFileSync(path.join(ROOT, rel), 'utf8');
    assert.equal(
      localPathRe.test(content),
      false,
      `Hardcoded local home path detected in ${rel}`
    );
  }
});

// ---------------------------------------------------------------------------
// (f) hooks/tooling.js Crew parity module exports, formatShellCommand & lazyLoadToolingPrompt
// ---------------------------------------------------------------------------

test('hooks/tooling.js parity: module exists, exports full parity API, formats shell commands, and lazy-loads prompts safely', () => {
  assert.equal(fs.existsSync(TOOLING_MODULE_PATH), true, 'hooks/tooling.js MUST exist');

  // Verify required Crew parity exports on hooks/tooling.js
  assert.ok(tooling.VALID_TOOLING_MODES instanceof Set);
  for (const fnName of [
    'normalizeToolingMode',
    'tryNormalizeToolingMode',
    'validatePromptFilePath',
    'findExecutableOnPath',
    'readPersistedToolingConfig',
    'readCrewRegistryTooling',
    'isStDisabledEnv',
    'resolveToolingState',
    'formatToolingDirective',
    'formatShellCommand',
    'lazyLoadToolingPrompt',
  ]) {
    assert.equal(
      typeof tooling[fnName],
      'function',
      `hooks/tooling.js MUST export function ${fnName}`
    );
  }

  // Backward-compatible hooks/lib.js re-exports point directly to hooks/tooling.js
  assert.strictEqual(lib.VALID_TOOLING_MODES, tooling.VALID_TOOLING_MODES);
  assert.strictEqual(lib.normalizeToolingMode, tooling.normalizeToolingMode);
  assert.strictEqual(lib.findExecutableOnPath, tooling.findExecutableOnPath);
  assert.strictEqual(lib.readCrewRegistryTooling, tooling.readCrewRegistryTooling);
  assert.strictEqual(lib.resolveToolingState, tooling.resolveToolingState);
  assert.strictEqual(lib.formatToolingDirective, tooling.formatToolingDirective);

  // formatShellCommand: inactive leaves command untouched; active prefixes st once; rejects control chars
  assert.equal(tooling.formatShellCommand('git status', { sloptimizeActive: false }), 'git status');
  assert.equal(tooling.formatShellCommand('git status', null), 'git status');
  assert.equal(tooling.formatShellCommand('git status', { sloptimizeActive: true }), 'st git status');
  assert.equal(
    tooling.formatShellCommand('npm test', { sloptimize: { active: true } }),
    'st npm test'
  );
  assert.equal(tooling.formatShellCommand('st git status', { sloptimizeActive: true }), 'st git status');
  assert.equal(
    tooling.formatShellCommand('ST_DISABLED=1 git status', { sloptimizeActive: true }),
    'ST_DISABLED=1 git status'
  );
  assert.equal(tooling.formatShellCommand('   ', { sloptimizeActive: true }), '');
  assert.equal(tooling.formatShellCommand('git status\nwhoami', { sloptimizeActive: true }), '');
  assert.equal(tooling.formatShellCommand('git status\0', { sloptimizeActive: true }), '');

  // lazyLoadToolingPrompt: active loads bounded prompt content; inactive / unknown / symlink fails closed
  const tmp = makeTempDir('mu-tooling-parity-');
  try {
    const binDir = path.join(tmp, 'bin');
    makeFakeExecutable(binDir, 'st');
    makeFakeExecutable(binDir, 'crew-graph');

    const promptDir = path.join(tmp, 'prompts');
    fs.mkdirSync(promptDir, { recursive: true });
    const slopPrompt = path.join(promptDir, 'sloptimize.md');
    const graphPrompt = path.join(promptDir, 'graph-navigation.md');
    fs.writeFileSync(slopPrompt, '# SlopTimize Lazy Prompt\n', 'utf8');
    fs.writeFileSync(graphPrompt, '# Graph Navigation Lazy Prompt\n', 'utf8');

    const graphRepo = path.join(tmp, 'repo');
    fs.mkdirSync(path.join(graphRepo, '.crew'), { recursive: true });
    fs.writeFileSync(
      path.join(graphRepo, '.crew', 'graph.json'),
      JSON.stringify({ schema: 'crew.code-graph.v1', nodes: [], edges: [] }) + '\n',
      'utf8'
    );

    const activeEnv = makeIsolatedEnv(tmp, {
      PATH: binDir,
      CREW_SLOPTIMIZE_PROMPT: slopPrompt,
      CREW_GRAPH_NAVIGATION_PROMPT: graphPrompt,
    });

    const loadedSt = tooling.lazyLoadToolingPrompt('sloptimize', graphRepo, activeEnv);
    assert.equal(loadedSt.loaded, true);
    assert.equal(loadedSt.active, true);
    assert.equal(loadedSt.reason, 'loaded');
    assert.equal(loadedSt.path, slopPrompt);
    assert.equal(loadedSt.content, '# SlopTimize Lazy Prompt\n');

    const loadedGraph = tooling.lazyLoadToolingPrompt('graph-navigation', {
      cwd: graphRepo,
      env: activeEnv,
    });
    assert.equal(loadedGraph.loaded, true);
    assert.equal(loadedGraph.active, true);
    assert.equal(loadedGraph.reason, 'loaded');
    assert.equal(loadedGraph.path, graphPrompt);
    assert.equal(loadedGraph.content, '# Graph Navigation Lazy Prompt\n');

    const inactiveSt = tooling.lazyLoadToolingPrompt('st', graphRepo, {
      ...activeEnv,
      ST_DISABLED: '1',
    });
    assert.equal(inactiveSt.loaded, false);
    assert.equal(inactiveSt.active, false);
    assert.equal(inactiveSt.reason, 'ST_DISABLED=1');
    assert.equal(inactiveSt.content, null);

    const unknownKind = tooling.lazyLoadToolingPrompt('bogus-tool', graphRepo, activeEnv);
    assert.equal(unknownKind.loaded, false);
    assert.equal(unknownKind.active, false);
    assert.equal(unknownKind.content, null);

    if (process.platform !== 'win32') {
      const symlinkPrompt = path.join(promptDir, 'sloptimize-link.md');
      fs.symlinkSync(slopPrompt, symlinkPrompt);
      assert.equal(tooling.validatePromptFilePath(symlinkPrompt), null);
      const symlinkLoad = tooling.lazyLoadToolingPrompt('sloptimize', graphRepo, {
        ...activeEnv,
        CREW_SLOPTIMIZE_PROMPT: symlinkPrompt,
      });
      assert.equal(symlinkLoad.loaded, false);
      assert.equal(symlinkLoad.content, null);
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// (g) Zero-byte standby guarantee for session-start.js and prompt.js
// ---------------------------------------------------------------------------

test('standby zero-byte guarantee: session-start.js and prompt.js emit 0 bytes in standby even when st & graph.json exist', () => {
  const tmp = makeTempDir('mu-tooling-standby-');
  try {
    const binDir = path.join(tmp, 'bin');
    makeFakeExecutable(binDir, 'st');
    makeFakeExecutable(binDir, 'crew-graph');

    const promptDir = path.join(tmp, 'prompts');
    fs.mkdirSync(promptDir, { recursive: true });
    const slopPrompt = path.join(promptDir, 'sloptimize.md');
    const graphPrompt = path.join(promptDir, 'graph-navigation.md');
    fs.writeFileSync(slopPrompt, '# sloptimize\n', 'utf8');
    fs.writeFileSync(graphPrompt, '# graph-nav\n', 'utf8');

    const graphRepo = path.join(tmp, 'repo-graphed');
    fs.mkdirSync(path.join(graphRepo, '.crew'), { recursive: true });
    fs.writeFileSync(
      path.join(graphRepo, '.crew', 'graph.json'),
      JSON.stringify({ schema: 'crew.code-graph.v1', nodes: [], edges: [] }) + '\n',
      'utf8'
    );

    const standbyEnv = makeIsolatedEnv(tmp, {
      PATH: binDir,
      CREW_SLOPTIMIZE_MODE: 'enabled',
      CREW_GRAPH_NAVIGATION_MODE: 'enabled',
      CREW_SLOPTIMIZE_PROMPT: slopPrompt,
      CREW_GRAPH_NAVIGATION_PROMPT: graphPrompt,
    });

    // Sanity check: tooling state itself resolves active, yet standby hooks MUST still emit 0 bytes
    const state = tooling.resolveToolingState(graphRepo, standbyEnv);
    assert.equal(state.sloptimizeActive, true);
    assert.equal(state.graphNavigationActive, true);

    const sid = 'standby-tooling-zero-bytes';
    const ssRes = spawnSync(process.execPath, [SESSION_START_SCRIPT], {
      cwd: ROOT,
      input: JSON.stringify({ session_id: sid, cwd: graphRepo, source: 'startup' }),
      env: standbyEnv,
      encoding: 'utf8',
      shell: false,
    });
    assert.equal(ssRes.status, 0, ssRes.stderr);
    assert.equal(
      Buffer.byteLength(ssRes.stdout, 'utf8'),
      0,
      `session-start.js must emit 0 bytes in standby mode, emitted: ${ssRes.stdout}`
    );

    const promptRes = spawnSync(process.execPath, [PROMPT_SCRIPT], {
      cwd: ROOT,
      input: JSON.stringify({
        session_id: sid,
        cwd: graphRepo,
        prompt: 'summarize daily active users and checkout conversion metrics',
      }),
      env: standbyEnv,
      encoding: 'utf8',
      shell: false,
    });
    assert.equal(promptRes.status, 0, promptRes.stderr);
    assert.equal(
      Buffer.byteLength(promptRes.stdout, 'utf8'),
      0,
      `prompt.js must emit 0 bytes in standby mode, emitted: ${promptRes.stdout}`
    );

    const subagentRes = spawnSync(process.execPath, [SUBAGENT_START_SCRIPT], {
      cwd: ROOT,
      input: JSON.stringify({
        session_id: sid,
        cwd: graphRepo,
        agent_type: 'general-purpose',
      }),
      env: standbyEnv,
      encoding: 'utf8',
      shell: false,
    });
    assert.equal(subagentRes.status, 0, subagentRes.stderr);
    assert.equal(
      Buffer.byteLength(subagentRes.stdout, 'utf8'),
      0,
      `subagent-start.js must emit 0 bytes in standby mode, emitted: ${subagentRes.stdout}`
    );
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// (h) Option A: crew-graph precedence, schema parsing, solo args & CrewFlashMob ownership handoff
// ---------------------------------------------------------------------------

test('Option A crew-graph precedence (.crew -> .propellerhead-graph -> rustygraphify-out), schema parsing & CrewFlashMob deferral', () => {
  const tmp = makeTempDir('mu-crew-graph-opt-a-');
  try {
    const repo = path.join(tmp, 'repo');
    fs.mkdirSync(repo, { recursive: true });

    // Solo build args always enforce --owner measureup --respect-owner
    assert.deepStrictEqual(
      tooling.buildCrewGraphArgs('build', ['--root', '.']),
      ['build', '--json', '--owner', 'measureup', '--respect-owner', '--root', '.']
    );

    // 1. Read-only legacy fallback: rustygraphify-out/graph.json (source/target edges)
    fs.mkdirSync(path.join(repo, 'rustygraphify-out'), { recursive: true });
    fs.writeFileSync(
      path.join(repo, 'rustygraphify-out', 'graph.json'),
      JSON.stringify({
        nodes: [{ id: 'src/a.js', path: 'src/a.js' }, { id: 'src/b.js', path: 'src/b.js' }],
        links: [{ source: 'src/a.js', target: 'src/b.js', relation: 'imports' }],
      }),
      'utf8'
    );
    const legacyRusty = tooling.readVerifiedLocalGraph(repo);
    assert.equal(legacyRusty.source, 'rustygraphify');
    assert.equal(legacyRusty.relativePath, 'rustygraphify-out/graph.json');
    assert.equal(legacyRusty.edges.length, 1);
    assert.equal(legacyRusty.edges[0].from, 'src/a.js');
    assert.equal(legacyRusty.edges[0].to, 'src/b.js');

    // 2. Legacy .propellerhead-graph/graph.json takes priority over rustygraphify-out/graph.json
    fs.mkdirSync(path.join(repo, '.propellerhead-graph'), { recursive: true });
    fs.writeFileSync(
      path.join(repo, '.propellerhead-graph', 'graph.json'),
      JSON.stringify({
        schema: 'propellerhead.code-graph.v1',
        nodes: [
          { id: 'src/checkout.ts', file: 'src/checkout.ts' },
          { id: 'src/track.ts', file: 'src/track.ts' },
        ],
        edges: [{ from: 'src/checkout.ts', to: 'src/track.ts', relation: 'imports' }],
      }),
      'utf8'
    );
    const legacyPropeller = tooling.readVerifiedLocalGraph(repo);
    assert.equal(legacyPropeller.source, 'propeller-graph');
    assert.equal(legacyPropeller.schema, 'propellerhead.code-graph.v1');
    assert.equal(legacyPropeller.relativePath, '.propellerhead-graph/graph.json');
    assert.equal(legacyPropeller.edges[0].from, 'src/checkout.ts');
    assert.equal(legacyPropeller.edges[0].to, 'src/track.ts');

    // 3. Canonical .crew/graph.json (crew.code-graph.v1) takes top priority over both legacy stores
    fs.mkdirSync(path.join(repo, '.crew'), { recursive: true });
    fs.writeFileSync(
      path.join(repo, '.crew', 'graph.json'),
      JSON.stringify({
        schema: 'crew.code-graph.v1',
        owner: 'measureup',
        nodes: [
          { id: 'src/billing.go', file: 'src/billing.go' },
          { id: 'src/metrics.go', file: 'src/metrics.go' },
        ],
        edges: [{ from: 'src/billing.go', to: 'src/metrics.go', relation: 'calls' }],
        summary: { nodeCount: 2, edgeCount: 1 },
      }),
      'utf8'
    );
    const canonical = tooling.readVerifiedLocalGraph(repo);
    assert.equal(canonical.source, 'crew-graph');
    assert.equal(canonical.schema, 'crew.code-graph.v1');
    assert.equal(canonical.owner, 'measureup');
    assert.equal(canonical.relativePath, '.crew/graph.json');
    assert.equal(canonical.nodes[0].file, 'src/billing.go');
    assert.equal(canonical.edges[0].from, 'src/billing.go');
    assert.equal(canonical.edges[0].to, 'src/metrics.go');
    assert.equal(canonical.summary.nodeCount, 2);

    // 4. Solo persona mode: crew-graph in ~/.local/bin (no PATH entry needed) -> active & writable
    const soloEnv = makeIsolatedEnv(tmp);
    const localBinDir = path.join(soloEnv.HOME, '.local', 'bin');
    makeFakeExecutable(localBinDir, 'crew-graph');

    const soloState = tooling.resolveToolingState(repo, soloEnv);
    assert.equal(soloState.crewGraphDetected, true);
    assert.equal(soloState.graphNavigationActive, true);
    assert.equal(soloState.graphOwnedByFlashmob, false);
    assert.equal(soloState.graphCanWrite, true);
    assert.equal(soloState.graphOwner, 'measureup');
    assert.equal(soloState.graphBuildCommand, 'crew-graph build --json --owner measureup --respect-owner');
    assert.match(tooling.formatToolingDirective(soloState), /crew-graph --owner measureup --respect-owner/);

    // 5. CrewFlashMob ownership takeover via $CREW_CONFIG_DIR/graph-owner.json -> read-only deferral
    fs.mkdirSync(soloEnv.CREW_CONFIG_DIR, { recursive: true });
    fs.writeFileSync(
      path.join(soloEnv.CREW_CONFIG_DIR, 'graph-owner.json'),
      JSON.stringify({ schemaVersion: 1, owner: 'crew-flashmob', version: '0.5.0' }) + '\n',
      'utf8'
    );
    const ownedState = tooling.resolveToolingState(repo, soloEnv);
    assert.equal(ownedState.graphNavigationActive, true);
    assert.equal(ownedState.graphOwnedByFlashmob, true);
    assert.equal(ownedState.graphCanWrite, false);
    assert.equal(ownedState.graphOwner, 'crew-flashmob');
    assert.equal(ownedState.graphBuildCommand, 'crew-flashmob graph refresh');
    assert.match(
      tooling.formatToolingDirective(ownedState),
      /owner=crew-flashmob ro; refresh: crew-flashmob graph refresh/
    );

    // 6. CrewFlashMob ownership also detected via .crew/graph.json "owner" field even without global owner file
    const repoOwnedEnv = makeIsolatedEnv(tmp, { CREW_CONFIG_DIR: path.join(tmp, 'crew-no-global') });
    fs.writeFileSync(
      path.join(repo, '.crew', 'graph.json'),
      JSON.stringify({ schema: 'crew.code-graph.v1', owner: 'crew-flashmob', nodes: [], edges: [] }) + '\n',
      'utf8'
    );
    const repoOwnership = tooling.resolveGraphOwnership(repo, repoOwnedEnv);
    assert.equal(repoOwnership.ownedByFlashmob, true);
    assert.equal(repoOwnership.ownerSource, 'repo');
    assert.equal(repoOwnership.canWriteGraph, false);
    assert.equal(repoOwnership.buildCommand, 'crew-flashmob graph refresh');

    // 7. Fail-closed symlink rejection on $CREW_CONFIG_DIR/graph-owner.json and .crew/graph.json
    if (process.platform !== 'win32') {
      const evilCrewDir = path.join(tmp, 'crew-symlink');
      fs.mkdirSync(evilCrewDir, { recursive: true });
      const targetOwner = path.join(tmp, 'target-owner.json');
      fs.writeFileSync(targetOwner, JSON.stringify({ schemaVersion: 1, owner: 'crew-flashmob' }), 'utf8');
      fs.symlinkSync(targetOwner, path.join(evilCrewDir, 'graph-owner.json'));

      const symlinkOwner = tooling.readGraphOwner({ ...soloEnv, CREW_CONFIG_DIR: evilCrewDir });
      assert.equal(symlinkOwner.ownedByFlashmob, false);
      assert.equal(symlinkOwner.symlinkRejected, true);
      assert.throws(
        () => tooling.readGraphOwner({ ...soloEnv, CREW_CONFIG_DIR: evilCrewDir }, { throwOnSymlink: true }),
        /symlink/i
      );

      const symRepo = path.join(tmp, 'repo-symlink');
      fs.mkdirSync(path.join(symRepo, '.crew'), { recursive: true });
      fs.symlinkSync(
        path.join(repo, '.crew', 'graph.json'),
        path.join(symRepo, '.crew', 'graph.json')
      );
      assert.equal(tooling.findVerifiedLocalGraph(symRepo), null);
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
