'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const fsSafe = require('../lib/fs-safe');
const installer = require('../scripts/install-all');
const agyMode = require('../scripts/antigravity-mode');
const cursorSync = require('../scripts/cursor-sync');
const codexConfig = require('../scripts/codex-config');
const hooksLib = require('../hooks/lib');

const ROOT = path.resolve(__dirname, '..');
const INSTALL_SCRIPT = path.join(ROOT, 'scripts', 'install-all.js');

function makeTempDir(prefix) {
  return fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
}

function makeIsolatedEnv(tmp, overrides = {}) {
  const home = path.join(tmp, 'home');
  const xdg = path.join(tmp, 'xdg');
  const crewDir = path.join(tmp, 'crew');
  const stateDir = path.join(tmp, 'state');
  fs.mkdirSync(home, { recursive: true });
  return {
    HOME: home,
    USERPROFILE: home,
    XDG_CONFIG_HOME: xdg,
    CREW_CONFIG_DIR: crewDir,
    MEASUREUP_STATE_DIR: stateDir,
    PATH: '',
    ...overrides,
  };
}

function makeScriptBinary(binDir, name, exitCode = 0) {
  fs.mkdirSync(binDir, { recursive: true });
  const isWin = process.platform === 'win32';
  const filePath = isWin ? path.join(binDir, `${name}.cmd`) : path.join(binDir, name);
  const body = isWin
    ? `@ECHO off\r\nexit /b ${exitCode}\r\n`
    : `#!/bin/sh\nexit ${exitCode}\n`;
  fs.writeFileSync(filePath, body, { encoding: 'utf8', mode: 0o755 });
  if (!isWin) {
    fs.chmodSync(filePath, 0o755);
  }
  return filePath;
}

// ---------------------------------------------------------------------------
// 1. Class 1: Nested destination symlink rejection & bounded O_NOFOLLOW reads
// ---------------------------------------------------------------------------

test('Class 1: nested destination symlink rejected in safeCopyTree, copyTreeFiltered, antigravity-mode & cursor-sync', () => {
  const tmp = makeTempDir('mu-hard-sym-');
  try {
    const outsideTarget = path.join(tmp, 'outside-secret');
    fs.mkdirSync(outsideTarget, { recursive: true });
    const sentinelFile = path.join(outsideTarget, 'sentinel.txt');
    fs.writeFileSync(sentinelFile, 'untouched\n', 'utf8');

    // (a) safeCopyTree rejects nested symlink inside destination tree
    const srcTree = path.join(tmp, 'src-tree');
    fs.mkdirSync(path.join(srcTree, 'sub'), { recursive: true });
    fs.writeFileSync(path.join(srcTree, 'sub', 'a.txt'), 'hello\n', 'utf8');

    const destTree = path.join(tmp, 'dest-tree');
    fs.mkdirSync(destTree, { recursive: true });
    fs.symlinkSync(outsideTarget, path.join(destTree, 'sub'));

    assert.throws(
      () => fsSafe.safeCopyTree(srcTree, destTree, 'test tree'),
      /Refused nested symlink/
    );
    assert.equal(fs.existsSync(path.join(outsideTarget, 'a.txt')), false);

    // (b) copyTreeFiltered rejects nested symlink inside destination plugin dir
    const pluginDest = path.join(tmp, 'plugin-dest');
    fs.mkdirSync(path.join(pluginDest, 'skills'), { recursive: true });
    fs.symlinkSync(outsideTarget, path.join(pluginDest, 'skills', 'measureup'));
    assert.throws(
      () => installer.copyTreeFiltered(ROOT, pluginDest),
      /Refused nested symlink/
    );
    assert.equal(fs.existsSync(path.join(outsideTarget, 'SKILL.md')), false);

    // (c) SYNC_ITEMS excludes .crew/flashmob and .github/workflows, includes lib
    assert.ok(installer.SYNC_ITEMS.includes('lib'));
    assert.ok(installer.SYNC_ITEMS.includes('.crew/sparks.example.yaml'));
    assert.ok(installer.SYNC_ITEMS.includes('.github/copilot-instructions.md'));
    assert.ok(installer.SYNC_ITEMS.includes('.github/plugin'));
    assert.equal(installer.SYNC_ITEMS.includes('.crew'), false);
    assert.equal(installer.SYNC_ITEMS.includes('.github'), false);

    const cleanDest = path.join(tmp, 'clean-dest');
    installer.copyTreeFiltered(ROOT, cleanDest);
    assert.equal(fs.existsSync(path.join(cleanDest, 'lib', 'fs-safe.js')), true);
    assert.equal(fs.existsSync(path.join(cleanDest, '.crew', 'sparks.example.yaml')), true);
    assert.equal(fs.existsSync(path.join(cleanDest, '.crew', 'flashmob')), false);
    assert.equal(fs.existsSync(path.join(cleanDest, '.github', 'workflows')), false);

    // (d) antigravity-mode rejects nested symlink inside agents/ and agents.disabled/
    const agyPlugin = path.join(tmp, 'agy-plugin');
    fs.mkdirSync(path.join(agyPlugin, 'agents'), { recursive: true });
    fs.symlinkSync(sentinelFile, path.join(agyPlugin, 'agents', 'evil.md'));
    assert.throws(
      () => agyMode.applyAntigravityPluginMode(agyPlugin, 'skills'),
      /Refused nested symlink/
    );

    // (e) cursor-sync rejects nested symlink inside ~/.cursor/plugins/measureup
    const cursorHome = path.join(tmp, 'cursor-home');
    const cursorPluginDir = path.join(cursorHome, '.cursor', 'plugins', 'measureup');
    fs.mkdirSync(path.join(cursorPluginDir, 'hooks'), { recursive: true });
    fs.symlinkSync(sentinelFile, path.join(cursorPluginDir, 'hooks', 'evil.js'));
    const env = makeIsolatedEnv(path.join(tmp, 'cursor-env'), {
      HOME: cursorHome,
      USERPROFILE: cursorHome,
    });
    assert.throws(
      () =>
        cursorSync.syncCursorHarness({
          rootDir: ROOT,
          pluginId: 'measureup',
          version: '0.1.0',
          env,
          home: cursorHome,
          dryRun: false,
        }),
      /Refused nested symlink/
    );
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('Class 1 & 6: readRegularFileBounded, readJsonObjectBounded, writeAtomicNoFollow & appendNoFollow', () => {
  const tmp = makeTempDir('mu-hard-fs-');
  try {
    const regularFile = path.join(tmp, 'regular.json');
    fs.writeFileSync(regularFile, '{"ok":true}\n', 'utf8');

    // Bounded read succeeds within cap, rejects overflow
    assert.equal(fsSafe.readRegularFileBounded(regularFile, 64, 'test').trim(), '{"ok":true}');
    assert.throws(
      () => fsSafe.readRegularFileBounded(regularFile, 5, 'test'),
      /exceeds 5 byte limit/
    );

    // Symlink rejected by readRegularFileBounded
    const symFile = path.join(tmp, 'sym.json');
    fs.symlinkSync(regularFile, symFile);
    assert.throws(
      () => fsSafe.readRegularFileBounded(symFile, 1024, 'symlink test'),
      /Refused symlink/
    );

    // readJsonObjectBounded rejects arrays, strings, numbers, null, malformed JSON
    for (const [name, payload] of [
      ['arr.json', '[1,2,3]\n'],
      ['str.json', '"hello"\n'],
      ['num.json', '42\n'],
      ['null.json', 'null\n'],
      ['bad.json', '{not-json\n'],
    ]) {
      const p = path.join(tmp, name);
      fs.writeFileSync(p, payload, 'utf8');
      assert.throws(() => fsSafe.readJsonObjectBounded(p, 1024, name));
    }

    // writeAtomicNoFollow writes atomically, refuses symlink target, and cleans up .tmp on failure
    const targetFile = path.join(tmp, 'atomic.json');
    fsSafe.writeAtomicNoFollow(targetFile, '{"v":1}\n', 'atomic test', 0o600);
    assert.equal(fs.readFileSync(targetFile, 'utf8'), '{"v":1}\n');
    const leftoverAfterOk = fs.readdirSync(tmp).filter((f) => f.endsWith('.tmp'));
    assert.deepStrictEqual(leftoverAfterOk, []);

    // Target is a symlink -> refused, zero leftover .tmp
    assert.throws(
      () => fsSafe.writeAtomicNoFollow(symFile, '{"v":2}\n', 'sym write'),
      /Refused symlink/
    );
    assert.deepStrictEqual(
      fs.readdirSync(tmp).filter((f) => f.endsWith('.tmp')),
      []
    );

    // Rename failure (destination is a directory) -> throws & cleans up .tmp
    const dirTarget = path.join(tmp, 'dir-as-target');
    fs.mkdirSync(dirTarget);
    assert.throws(() => fsSafe.writeAtomicNoFollow(dirTarget, 'data', 'dir target'));
    assert.deepStrictEqual(
      fs.readdirSync(tmp).filter((f) => f.endsWith('.tmp')),
      [],
      '.tmp file must be cleaned up after failed rename'
    );

    // appendNoFollow appends to regular file and refuses symlink
    const logFile = path.join(tmp, 'append.jsonl');
    fsSafe.appendNoFollow(logFile, '{"a":1}\n', 'log', 0o600);
    fsSafe.appendNoFollow(logFile, '{"a":2}\n', 'log', 0o600);
    assert.equal(fs.readFileSync(logFile, 'utf8'), '{"a":1}\n{"a":2}\n');
    assert.throws(
      () => fsSafe.appendNoFollow(symFile, '{"a":3}\n', 'sym log'),
      /Refused symlink/
    );
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// 2. Class 2: Strict multiline TOML parser (Grok + Codex)
// ---------------------------------------------------------------------------

test('Class 2: mergeGrokEnabledPluginsToml parses valid multiline arrays & fails closed on malformed/unclosed/non-array TOML', () => {
  // Valid multiline array with single/double quotes, comments (including brackets inside comment), trailing comma
  const validMultiline = [
    'model = "grok-code"',
    '',
    '[plugins]',
    'enabled = [',
    "  'rainmaker', # comment with ] inside",
    '  "neckbeard",',
    '] # trailing comment ok',
    '',
    '[other]',
    'enabled = false',
    '',
  ].join('\n');
  const merged = installer.mergeGrokEnabledPluginsToml(validMultiline, 'measureup');
  assert.ok(merged.includes('enabled = ["rainmaker", "neckbeard", "measureup"]'));
  assert.ok(merged.includes('[other]\nenabled = false'));

  // Triple-quoted multiline string containing fake [plugins] header must NOT be mistaken for real section
  const tripleQuoteTrap = [
    'prompt = """',
    '[plugins]',
    'enabled = "not-an-array-inside-string"',
    '"""',
    '',
    "notes = '''",
    '[plugins]',
    'enabled = 123',
    "'''",
    '',
  ].join('\n');
  const mergedTrap = installer.mergeGrokEnabledPluginsToml(tripleQuoteTrap, 'measureup');
  assert.ok(mergedTrap.includes('enabled = "not-an-array-inside-string"'), 'triple-quoted string must remain verbatim');
  assert.ok(mergedTrap.includes('enabled = 123'), 'literal triple-quoted string must remain verbatim');
  assert.ok(mergedTrap.trimEnd().endsWith('[plugins]\nenabled = ["measureup"]'));

  // Fail closed on unclosed array before EOF
  assert.throws(
    () => installer.mergeGrokEnabledPluginsToml('[plugins]\nenabled = [\n  "rainmaker",\n', 'measureup'),
    /Unclosed \[plugins\]\.enabled/
  );

  // Fail closed on unclosed array before next [section]
  assert.throws(
    () =>
      installer.mergeGrokEnabledPluginsToml(
        '[plugins]\nenabled = [\n  "rainmaker",\n[telemetry]\nenabled = false\n',
        'measureup'
      ),
    /Unclosed \[plugins\]\.enabled/
  );

  // Fail closed on non-array enabled value in [plugins]
  for (const badVal of ['"foo"', '123', 'true', '{ a = 1 }']) {
    assert.throws(
      () => installer.mergeGrokEnabledPluginsToml(`[plugins]\nenabled = ${badVal}\n`, 'measureup'),
      /Invalid \[plugins\]\.enabled/
    );
  }

  // Fail closed on invalid plugin IDs (must NOT silently drop them!)
  assert.throws(
    () => installer.mergeGrokEnabledPluginsToml('[plugins]\nenabled = ["rainmaker", "../evil"]\n', 'measureup'),
    /Invalid plugin ID/
  );
  assert.throws(
    () => installer.mergeGrokEnabledPluginsToml('[plugins]\nenabled = ["rainmaker", "UPPER_BAD"]\n', 'measureup'),
    /Invalid plugin ID/
  );

  // Fail closed on invalid/unparseable tokens or missing comma inside array
  for (const badArr of [
    '[plugins]\nenabled = ["rainmaker", 123]\n',
    '[plugins]\nenabled = ["rainmaker" "neckbeard"]\n',
    '[plugins]\nenabled = [, "rainmaker"]\n',
    '[plugins]\nenabled = ["rainmaker"] unexpected_garbage\n',
  ]) {
    assert.throws(() => installer.mergeGrokEnabledPluginsToml(badArr, 'measureup'));
  }
});

test('Class 2: mergeCodexConfigToml ignores commented headers and flips enabled=false after intervening keys/comments', () => {
  const commentedOnly = [
    '# [marketplaces.measureup]',
    '# [plugins."measureup@measureup"]',
    '# enabled = true',
    'model = "o3"',
    '',
  ].join('\n');
  const res1 = installer.mergeCodexConfigToml(commentedOnly, 'measureup');
  assert.equal(res1.changed, true);
  assert.ok(res1.content.includes('\n[marketplaces.measureup]\n'));
  assert.ok(res1.content.includes('\n[plugins."measureup@measureup"]\nenabled = true\n'));

  const interveningDisabled = [
    '[marketplaces.measureup]',
    'source_type = "git"',
    'source = "https://github.com/openasocket/MeasureUp.git"',
    '',
    '[plugins."measureup@measureup"]',
    '# temporarily paused',
    'priority = 120',
    'enabled = false # disabled',
    '',
    '[telemetry]',
    'enabled = false',
    '',
  ].join('\n');
  const res2 = installer.mergeCodexConfigToml(interveningDisabled, 'measureup');
  assert.equal(res2.changed, true);
  assert.ok(res2.content.includes('priority = 120\nenabled = true # disabled'));
  assert.ok(res2.content.includes('[telemetry]\nenabled = false'), 'sibling section must remain untouched');
});

// ---------------------------------------------------------------------------
// 3. Class 4: Windows .cmd shim quoting, .ps1 rejection & Cursor adapterPath validation
// ---------------------------------------------------------------------------

test('Class 4: Windows .cmd shim quoting, .ps1 rejection across installer/codex/hooks, and Cursor adapterPath validation', () => {
  // validateShimTargetPath & formatWindowsCmdShim
  const safeShim = installer.formatWindowsCmdShim('C:\\Program Files\\MeasureUp\\cli.js', ['--version']);
  assert.ok(safeShim.includes('node "C:\\Program Files\\MeasureUp\\cli.js" "--version" %*'));

  for (const badPath of [
    'C:\\bad"quote\\cli.js',
    'C:\\bad\r\nnewline\\cli.js',
    'C:\\bad\0null\\cli.js',
    'C:\\bad%COMSPEC%\\cli.js',
    'C:\\bad!DELAYED!\\cli.js',
    'C:\\trailing\\backslash\\',
    '',
  ]) {
    assert.throws(() => installer.validateShimTargetPath(badPath));
    assert.throws(() => installer.formatWindowsCmdShim(badPath));
  }

  // buildSafeSpawnSpec rejects .ps1 and unsafe binary paths
  assert.equal(installer.buildSafeSpawnSpec('C:\\bin\\claude.ps1', ['--version']).ok, false);
  assert.equal(installer.buildSafeSpawnSpec('/usr/local/bin/tool.ps1', []).ok, false);
  assert.equal(installer.buildSafeSpawnSpec('/usr/local/bin/bad"quote', []).ok, false);
  assert.equal(installer.buildSafeSpawnSpec('/usr/local/bin/bad%var', []).ok, false);
  assert.equal(installer.buildSafeSpawnSpec('C:\\dir\\trailing\\', []).ok, false);

  // codex-config validateCodexBinaryPath rejects .ps1, trailing spaces/dots/backslashes & control chars
  assert.throws(() => codexConfig.validateCodexBinaryPath('C:\\bin\\codex.ps1'), /\.ps1/);
  assert.throws(() => codexConfig.validateCodexBinaryPath('C:\\bin\\codex.cmd '));
  assert.throws(() => codexConfig.validateCodexBinaryPath('C:\\bin\\codex.cmd.'));
  assert.throws(() => codexConfig.validateCodexBinaryPath('C:\\bin\\codex\\'));
  assert.throws(() => codexConfig.validateCodexBinaryPath('/usr/bin/codex\nwhoami'));

  // hooks/lib.js findExecutableOnPath filters PATHEXT to SAFE_WIN_PATHEXT (.exe/.cmd/.bat), dropping .ps1/.vbs/.js
  const tmp = makeTempDir('mu-hard-pathext-');
  try {
    fs.writeFileSync(path.join(tmp, 'onlyps1.ps1'), 'Write-Host hi\n', 'utf8');
    fs.writeFileSync(path.join(tmp, 'onlyvbs.vbs'), 'WScript.Echo 1\n', 'utf8');
    fs.writeFileSync(path.join(tmp, 'safecli.cmd'), '@ECHO off\r\n', 'utf8');

    const winEnv = {
      PATH: tmp,
      PATHEXT: '.PS1;.VBS;.JS;.CMD;.EXE',
    };
    assert.equal(hooksLib.findExecutableOnPath('onlyps1', winEnv, { platform: 'win32' }), null);
    assert.equal(hooksLib.findExecutableOnPath('onlyvbs', winEnv, { platform: 'win32' }), null);
    assert.equal(
      hooksLib.findExecutableOnPath('safecli', winEnv, { platform: 'win32' }),
      path.join(tmp, 'safecli.cmd')
    );
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }

  // cursor-sync mergeCursorHooksJson rejects unsafe adapterPath metachars
  for (const badDir of [
    '/tmp/bad"dir',
    '/tmp/bad`tick',
    '/tmp/bad$var',
    '/tmp/bad%pct',
    '/tmp/bad\nline',
  ]) {
    assert.throws(
      () => cursorSync.mergeCursorHooksJson({}, 'measureup', badDir),
      /Unsafe Cursor adapter path/
    );
  }
});

// ---------------------------------------------------------------------------
// 4. Class 5: Fresh-install activation & per-harness corrupted-JSON isolation
// ---------------------------------------------------------------------------

test('Class 5: fresh-install Claude/Copilot/Pi activation creates settings & plugin files even when config dirs are absent', () => {
  const tmp = makeTempDir('mu-hard-fresh-');
  try {
    const binDir = path.join(tmp, 'bin');
    makeScriptBinary(binDir, 'claude', 1);
    makeScriptBinary(binDir, 'copilot', 1);
    makeScriptBinary(binDir, 'pi', 1);

    const env = makeIsolatedEnv(tmp, { PATH: binDir });
    // None of ~/.claude, ~/.copilot, ~/.pi exist yet!
    assert.equal(fs.existsSync(path.join(env.HOME, '.claude')), false);
    assert.equal(fs.existsSync(path.join(env.HOME, '.copilot')), false);
    assert.equal(fs.existsSync(path.join(env.HOME, '.pi')), false);

    const report = installer.syncAllHarnesses({
      home: env.HOME,
      env,
      noPull: true,
      harnesses: ['claude', 'copilot', 'pi'],
    });
    assert.equal(report.hasErrors, false);

    // Claude activated with settings.json, known_marketplaces.json, installed_plugins.json, cache
    const claudeSettings = JSON.parse(
      fs.readFileSync(path.join(env.HOME, '.claude', 'settings.json'), 'utf8')
    );
    assert.equal(claudeSettings.enabledPlugins['measureup@measureup'], true);
    assert.equal(
      fs.existsSync(path.join(env.HOME, '.claude', 'plugins', 'cache', 'measureup', 'measureup', report.version, 'lib', 'fs-safe.js')),
      true
    );

    // Copilot created ~/.copilot/plugins/measureup
    assert.equal(
      fs.existsSync(path.join(env.HOME, '.copilot', 'plugins', 'measureup', 'package.json')),
      true
    );

    // Pi created ~/.pi/agent/extensions/measureup
    assert.equal(
      fs.existsSync(path.join(env.HOME, '.pi', 'agent', 'extensions', 'measureup', 'pi-extension', 'index.js')),
      true
    );
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('Class 5: corrupted/non-object JSON or bad TOML in one harness is isolated without blocking sibling harnesses or Crew registry', () => {
  const tmp = makeTempDir('mu-hard-iso-');
  try {
    const env = makeIsolatedEnv(tmp);
    const home = env.HOME;

    // Corrupt Claude settings.json (JSON array instead of object)
    fs.mkdirSync(path.join(home, '.claude'), { recursive: true });
    const badClaudeSettings = '["not-an-object"]\n';
    fs.writeFileSync(path.join(home, '.claude', 'settings.json'), badClaudeSettings, 'utf8');

    // Corrupt Cursor hooks.json (malformed JSON — must fail closed and NOT overwrite user file!)
    fs.mkdirSync(path.join(home, '.cursor'), { recursive: true });
    const badCursorHooks = '{ broken-user-hooks\n';
    fs.writeFileSync(path.join(home, '.cursor', 'hooks.json'), badCursorHooks, 'utf8');

    // Corrupt Grok config.toml (unclosed [plugins].enabled array)
    fs.mkdirSync(path.join(home, '.grok'), { recursive: true });
    const badGrokToml = '[plugins]\nenabled = [\n  "rainmaker",\n';
    fs.writeFileSync(path.join(home, '.grok', 'config.toml'), badGrokToml, 'utf8');

    // Healthy Gemini CLI & OpenCode harnesses
    fs.mkdirSync(path.join(home, '.gemini', 'extensions'), { recursive: true });
    fs.mkdirSync(path.join(home, '.config', 'opencode'), { recursive: true });

    const report = installer.syncAllHarnesses({
      home,
      env,
      noPull: true,
      harnesses: ['claude', 'cursor', 'grok', 'gemini', 'opencode'],
    });

    assert.equal(report.hasErrors, true);
    assert.deepStrictEqual(report.errors.map((e) => e.id).sort(), ['claude', 'cursor', 'grok']);

    const claudeRes = report.results.find((r) => r.id === 'claude');
    const cursorRes = report.results.find((r) => r.id === 'cursor');
    const grokRes = report.results.find((r) => r.id === 'grok');
    const geminiRes = report.results.find((r) => r.id === 'gemini');
    const opencodeRes = report.results.find((r) => r.id === 'opencode');

    assert.ok(claudeRes.error && claudeRes.action.startsWith('error: '));
    assert.ok(cursorRes.error && cursorRes.action.startsWith('error: '));
    assert.ok(grokRes.error && grokRes.action.startsWith('error: '));
    assert.equal(geminiRes.error, undefined);
    assert.equal(opencodeRes.error, undefined);

    // Corrupted user files preserved untouched (fail-closed!)
    assert.equal(fs.readFileSync(path.join(home, '.claude', 'settings.json'), 'utf8'), badClaudeSettings);
    assert.equal(fs.readFileSync(path.join(home, '.cursor', 'hooks.json'), 'utf8'), badCursorHooks);
    assert.equal(fs.readFileSync(path.join(home, '.grok', 'config.toml'), 'utf8'), badGrokToml);

    // Healthy harnesses & Crew registry still completed!
    assert.equal(fs.existsSync(path.join(home, '.gemini', 'extensions', 'measureup', 'package.json')), true);
    assert.equal(fs.existsSync(path.join(home, '.config', 'opencode', 'plugins', 'measureup.mjs')), true);
    assert.equal(report.registry.registered, true);
    assert.equal(
      fs.existsSync(path.join(env.CREW_CONFIG_DIR, 'registry', 'personas', 'measureup.json')),
      true
    );
    assert.ok(installer.formatSyncReport(report).includes('Harness errors'));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// 5. Class 7: maybePullLatest guards, CLI pull default, & POSIX X_OK check
// ---------------------------------------------------------------------------

test('Class 7: maybePullLatest refuses non-main branch & missing origin remote; CLI defaults pull=false', () => {
  // CLI default pull is false; --pull enables it
  assert.equal(installer.parseCliArgs([]).pull, false);
  assert.equal(installer.parseCliArgs(['--pull']).pull, true);
  assert.equal(installer.parseCliArgs(['--pull', '--no-pull']).pull, false);

  const helpRes = spawnSync(process.execPath, [INSTALL_SCRIPT, '--help'], {
    cwd: ROOT,
    encoding: 'utf8',
  });
  assert.equal(helpRes.status, 0);
  assert.ok(helpRes.stdout.includes('9-Harness Installer'));
  assert.ok(helpRes.stdout.includes('--pull'));
  assert.ok(helpRes.stdout.includes('--mirror-skills'));

  const gitBin = installer.findBinaryOnPath('git', process.env);
  if (!gitBin) return;

  const tmp = makeTempDir('mu-hard-git-');
  try {
    const repo = path.join(tmp, 'repo');
    fs.mkdirSync(repo, { recursive: true });
    const runGit = (args) =>
      spawnSync(gitBin, ['-c', 'commit.gpgsign=false', '-c', 'tag.gpgsign=false', ...args], {
        cwd: repo,
        env: {
          ...process.env,
          GIT_AUTHOR_NAME: 'Test',
          GIT_AUTHOR_EMAIL: 'test@example.invalid',
          GIT_COMMITTER_NAME: 'Test',
          GIT_COMMITTER_EMAIL: 'test@example.invalid',
          // Regression guard: ensure ephemeral test commits never invoke GPG/SSH signing
          // or hang under global commit.gpgsign=true even with an unavailable signer.
          GIT_CONFIG_COUNT: '3',
          GIT_CONFIG_KEY_0: 'commit.gpgsign',
          GIT_CONFIG_VALUE_0: 'true',
          GIT_CONFIG_KEY_1: 'gpg.format',
          GIT_CONFIG_VALUE_1: 'ssh',
          GIT_CONFIG_KEY_2: 'gpg.ssh.program',
          GIT_CONFIG_VALUE_2: 'nonexistent-signer-binary',
        },
        encoding: 'utf8',
      });

    assert.equal(runGit(['init', '-b', 'feature-branch']).status, 0);
    fs.writeFileSync(path.join(repo, 'README.md'), 'hi\n', 'utf8');
    assert.equal(runGit(['add', 'README.md']).status, 0);
    assert.equal(runGit(['commit', '-m', 'init']).status, 0);

    // Clean non-main branch -> refused
    const nonMain = installer.maybePullLatest(process.env, repo);
    assert.equal(nonMain.pulled, false);
    assert.equal(nonMain.reason, 'non-main-branch');
    assert.equal(nonMain.branch, 'feature-branch');

    // Clean main branch with no origin remote -> refused
    assert.equal(runGit(['checkout', '-b', 'main']).status, 0);
    const noOrigin = installer.maybePullLatest(process.env, repo);
    assert.equal(noOrigin.pulled, false);
    assert.equal(noOrigin.reason, 'no-origin-remote');
    assert.equal(noOrigin.branch, 'main');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('Class 7: findBinaryOnPath & findCursorBinary enforce POSIX X_OK', { skip: process.platform === 'win32' }, () => {
  const tmp = makeTempDir('mu-hard-xok-');
  try {
    const nonExecBin = path.join(tmp, 'nonexec-dir');
    const execBin = path.join(tmp, 'exec-dir');
    fs.mkdirSync(nonExecBin, { recursive: true });
    fs.mkdirSync(execBin, { recursive: true });

    const nonExecTool = path.join(nonExecBin, 'demo-tool');
    fs.writeFileSync(nonExecTool, '#!/bin/sh\necho no\n', { mode: 0o644 });
    fs.chmodSync(nonExecTool, 0o644);

    const nonExecCursor = path.join(nonExecBin, 'cursor');
    fs.writeFileSync(nonExecCursor, '#!/bin/sh\necho no\n', { mode: 0o644 });
    fs.chmodSync(nonExecCursor, 0o644);

    // Non-executable (0o644) must be rejected
    assert.equal(
      installer.findBinaryOnPath('demo-tool', { HOME: tmp, PATH: nonExecBin }),
      null
    );
    assert.equal(
      cursorSync.findCursorBinary({ HOME: tmp, PATH: nonExecBin }),
      null
    );

    // Executable (0o755) must be accepted
    const execTool = path.join(execBin, 'demo-tool');
    fs.writeFileSync(execTool, '#!/bin/sh\necho yes\n', { mode: 0o755 });
    fs.chmodSync(execTool, 0o755);

    const execCursor = path.join(execBin, 'cursor');
    fs.writeFileSync(execCursor, '#!/bin/sh\necho yes\n', { mode: 0o755 });
    fs.chmodSync(execCursor, 0o755);

    assert.equal(
      installer.findBinaryOnPath('demo-tool', { HOME: tmp, PATH: `${nonExecBin}:${execBin}` }),
      execTool
    );
    assert.equal(
      cursorSync.findCursorBinary({ HOME: tmp, PATH: `${nonExecBin}:${execBin}` }),
      execCursor
    );
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// 6. Section 8: --mirror-skills default pruning vs opt-in mirroring
// ---------------------------------------------------------------------------

test('Section 8: default sync prunes stale standalone skills across Claude/Codex/Grok/Antigravity, --mirror-skills opts in', () => {
  const tmp = makeTempDir('mu-hard-mirror-');
  try {
    const env = makeIsolatedEnv(tmp);
    const home = env.HOME;

    const harnessSkillRoots = [
      { dir: path.join(home, '.claude'), skills: path.join(home, '.claude', 'skills') },
      { dir: path.join(home, '.codex'), skills: path.join(home, '.codex', 'skills') },
      { dir: path.join(home, '.grok'), skills: path.join(home, '.grok', 'skills') },
      { dir: path.join(home, '.gemini', 'config', 'plugins'), skills: path.join(home, '.gemini', 'skills') },
    ];

    for (const h of harnessSkillRoots) {
      fs.mkdirSync(h.dir, { recursive: true });
      fs.mkdirSync(path.join(h.skills, 'measureup'), { recursive: true });
      fs.writeFileSync(path.join(h.skills, 'measureup', 'SKILL.md'), '# stale\n');
      fs.mkdirSync(path.join(h.skills, 'keep-sibling'), { recursive: true });
      fs.writeFileSync(path.join(h.skills, 'keep-sibling', 'SKILL.md'), '# keep\n');
    }

    // Default (mirrorSkills=false): prunes stale standalone measureup skill, keeps sibling
    const defaultReport = installer.syncAllHarnesses({
      home,
      env,
      noPull: true,
      harnesses: ['claude', 'codex', 'grok', 'antigravity'],
    });
    assert.equal(defaultReport.hasErrors, false);
    assert.equal(defaultReport.mirrorSkills, false);
    for (const h of harnessSkillRoots) {
      assert.equal(fs.existsSync(path.join(h.skills, 'measureup')), false);
      assert.equal(fs.existsSync(path.join(h.skills, 'keep-sibling', 'SKILL.md')), true);
    }

    // Opt-in (mirrorSkills=true): mirrors all MeasureUp skills safely
    const mirrorReport = installer.syncAllHarnesses({
      home,
      env,
      noPull: true,
      mirrorSkills: true,
      harnesses: ['claude', 'codex', 'grok', 'antigravity'],
    });
    assert.equal(mirrorReport.hasErrors, false);
    assert.equal(mirrorReport.mirrorSkills, true);
    for (const h of harnessSkillRoots) {
      assert.equal(fs.existsSync(path.join(h.skills, 'measureup', 'SKILL.md')), true);
      assert.equal(fs.existsSync(path.join(h.skills, 'measureup-track', 'SKILL.md')), true);
      assert.equal(fs.existsSync(path.join(h.skills, 'keep-sibling', 'SKILL.md')), true);
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// 7. Round 2 Hardening Regressions (hooks readInput, pruneSupersededCacheVersions, TOML)
// ---------------------------------------------------------------------------

test('Round 2: hooks/session-start.js handles non-object JSON stdin (null, [], string, number) cleanly without TypeError', () => {
  const tmp = makeTempDir('mu-hard-stdin-');
  try {
    const env = makeIsolatedEnv(tmp);
    const sessionStartScript = path.join(ROOT, 'hooks', 'session-start.js');
    for (const payload of ['null', '[]', '"str"', '123', 'true']) {
      const res = spawnSync(process.execPath, [sessionStartScript], {
        cwd: ROOT,
        env: { ...process.env, ...env },
        input: payload,
        encoding: 'utf8',
      });
      assert.equal(
        res.status,
        0,
        `session-start.js must exit 0 for stdin=${payload}, got status=${res.status}, stderr=${res.stderr}`
      );
      assert.equal(res.stderr.includes('TypeError'), false, `unexpected TypeError for stdin=${payload}`);
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('Round 2: pruneSupersededCacheVersions refuses symlinked cache dirs and symlinked targets without deleting target contents', () => {
  const tmp = makeTempDir('mu-hard-prune-sym-');
  try {
    const victimDir = path.join(tmp, 'victim');
    fs.mkdirSync(victimDir, { recursive: true });
    const victimFile = path.join(victimDir, 'keep.txt');
    fs.writeFileSync(victimFile, 'important-data\n', 'utf8');

    // (a) Clean missing parent directories (ENOENT) must not throw
    const emptyHome = path.join(tmp, 'empty-home');
    fs.mkdirSync(emptyHome, { recursive: true });
    const emptyRes = installer.pruneSupersededCacheVersions(emptyHome, '0.1.0', {
      env: { HOME: emptyHome, USERPROFILE: emptyHome },
      dryRun: false,
    });
    assert.deepStrictEqual(emptyRes.claudePruned, []);
    assert.deepStrictEqual(emptyRes.codexPruned, []);
    assert.deepStrictEqual(emptyRes.grokPruned, []);

    // (b) Symlinked Claude cache parent directory -> throws & leaves victim untouched
    const claudeHome1 = path.join(tmp, 'claude-home-1');
    const claudeCacheGrandparent = path.join(claudeHome1, '.claude', 'plugins', 'cache', 'measureup');
    fs.mkdirSync(claudeCacheGrandparent, { recursive: true });
    fs.symlinkSync(victimDir, path.join(claudeCacheGrandparent, 'measureup'));
    assert.throws(
      () =>
        installer.pruneSupersededCacheVersions(claudeHome1, '0.1.0', {
          env: { HOME: claudeHome1, USERPROFILE: claudeHome1 },
          harnesses: ['claude'],
        }),
      /Refused symlink/
    );
    assert.equal(fs.readFileSync(victimFile, 'utf8'), 'important-data\n');

    // (c) Symlinked Claude superseded version target -> throws & leaves victim untouched
    const claudeHome2 = path.join(tmp, 'claude-home-2');
    const claudeCacheParent = path.join(claudeHome2, '.claude', 'plugins', 'cache', 'measureup', 'measureup');
    fs.mkdirSync(path.join(claudeCacheParent, '0.1.0'), { recursive: true });
    fs.symlinkSync(victimDir, path.join(claudeCacheParent, '0.0.1'));
    assert.throws(
      () =>
        installer.pruneSupersededCacheVersions(claudeHome2, '0.1.0', {
          env: { HOME: claudeHome2, USERPROFILE: claudeHome2 },
          harnesses: ['claude'],
        }),
      /Refused symlink/
    );
    assert.equal(fs.readFileSync(victimFile, 'utf8'), 'important-data\n');

    // (d) Symlinked Codex temp install dir -> throws & leaves victim untouched
    const codexHome = path.join(tmp, 'codex-home');
    const codexPersonaRoot = path.join(codexHome, '.codex', 'plugins', 'cache', 'measureup');
    fs.mkdirSync(codexPersonaRoot, { recursive: true });
    fs.symlinkSync(victimDir, path.join(codexPersonaRoot, 'plugin-install-evil'));
    assert.throws(
      () =>
        installer.pruneSupersededCacheVersions(codexHome, '0.1.0', {
          env: { HOME: codexHome, USERPROFILE: codexHome },
          harnesses: ['codex'],
        }),
      /Refused symlink/
    );
    assert.equal(fs.readFileSync(victimFile, 'utf8'), 'important-data\n');

    // (e) Symlinked Grok installed-plugins dir & symlinked duplicate plugin dir -> throws & leaves victim untouched
    const grokHome1 = path.join(tmp, 'grok-home-1');
    fs.mkdirSync(path.join(grokHome1, '.grok'), { recursive: true });
    fs.symlinkSync(victimDir, path.join(grokHome1, '.grok', 'installed-plugins'));
    assert.throws(
      () =>
        installer.pruneSupersededCacheVersions(grokHome1, '0.1.0', {
          env: { HOME: grokHome1, USERPROFILE: grokHome1 },
          harnesses: ['grok'],
        }),
      /Refused symlink/
    );
    assert.equal(fs.readFileSync(victimFile, 'utf8'), 'important-data\n');

    const grokHome2 = path.join(tmp, 'grok-home-2');
    const grokInstalled = path.join(grokHome2, '.grok', 'installed-plugins');
    fs.mkdirSync(path.join(grokInstalled, 'measureup-abc123'), { recursive: true });
    fs.symlinkSync(victimDir, path.join(grokInstalled, 'measureup-local'));
    assert.throws(
      () =>
        installer.pruneSupersededCacheVersions(grokHome2, '0.1.0', {
          env: { HOME: grokHome2, USERPROFILE: grokHome2 },
          harnesses: ['grok'],
        }),
      /Refused symlink/
    );
    assert.equal(fs.readFileSync(victimFile, 'utf8'), 'important-data\n');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('Round 2: TOML mergers throw on unclosed strings/brackets/braces and normalize spaced/quoted table headers without duplicating tables', () => {
  // 1. Fail closed on unclosed triple-quoted strings, single/double quotes, arrays, or inline tables before [plugins]
  const unclosedGrokInputs = [
    'prompt = """\nunterminated\n[plugins]\nenabled = ["rainmaker"]\n',
    "notes = '''\nunterminated\n[plugins]\nenabled = [\"rainmaker\"]\n",
    'title = "unclosed\n[plugins]\nenabled = ["rainmaker"]\n',
    "title = 'unclosed\n[plugins]\nenabled = [\"rainmaker\"]\n",
    'items = [\n  "a",\n[plugins]\nenabled = ["rainmaker"]\n',
    'meta = { a = 1\n[plugins]\nenabled = ["rainmaker"]\n',
    '[plugins\nenabled = ["rainmaker"]\n',
  ];
  for (const bad of unclosedGrokInputs) {
    assert.throws(
      () => installer.mergeGrokEnabledPluginsToml(bad, 'measureup'),
      /Invalid/
    );
    assert.throws(
      () => installer.mergeCodexConfigToml(bad, 'measureup'),
      /Invalid/
    );
  }

  // 2. Grok header normalization: [ plugins ], ["plugins"], ['plugins'] updated in place with zero duplicate [plugins] tables
  for (const header of ['[ plugins ]', '["plugins"]', "['plugins']"]) {
    const src = `${header}\nenabled = ["rainmaker"]\n`;
    const merged = installer.mergeGrokEnabledPluginsToml(src, 'measureup');
    assert.ok(merged.includes('enabled = ["rainmaker", "measureup"]'));
    assert.equal(merged.includes('[plugins]\n'), false, `must not append duplicate [plugins] for ${header}`);
    assert.equal(merged.split(header).length - 1, 1);
  }

  // 3. Codex header normalization: [ marketplaces . measureup ] & [ plugins . "measureup@measureup" ]
  const spacedCodex = [
    '[ marketplaces . measureup ]',
    'source_type = "git"',
    'source = "https://github.com/openasocket/MeasureUp.git"',
    '',
    '[ plugins . "measureup@measureup" ]',
    'enabled = false',
    '',
  ].join('\n');
  const codexMerged = installer.mergeCodexConfigToml(spacedCodex, 'measureup');
  assert.equal(codexMerged.changed, true);
  assert.ok(codexMerged.content.includes('[ plugins . "measureup@measureup" ]\nenabled = true'));
  assert.equal(codexMerged.content.includes('[marketplaces.measureup]'), false);
  assert.equal(codexMerged.content.includes('[plugins."measureup@measureup"]'), false);
});
