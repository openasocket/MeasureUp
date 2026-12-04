'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const installer = require('../scripts/install-all');

const ROOT = path.resolve(__dirname, '..');
const INSTALL_SCRIPT = path.join(ROOT, 'scripts', 'install-all.js');

const CANONICAL_HARNESSES = [
  'claude',
  'codex',
  'copilot',
  'grok',
  'antigravity',
  'gemini',
  'pi',
  'opencode',
  'cursor',
];

function makeTempDir(prefix) {
  return fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
}

function makeIsolatedEnv(tmp, overrides = {}) {
  const home = path.join(tmp, 'home');
  const xdg = path.join(tmp, 'xdg');
  const crewDir = path.join(tmp, 'crew');
  fs.mkdirSync(home, { recursive: true });
  return {
    HOME: home,
    USERPROFILE: home,
    XDG_CONFIG_HOME: xdg,
    CREW_CONFIG_DIR: crewDir,
    PATH: '',
    ...overrides,
  };
}

function snapshotTree(dir, base = dir) {
  if (!fs.existsSync(dir)) return [];
  const entries = [];
  for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, ent.name);
    const rel = path.relative(base, full);
    if (ent.isDirectory()) {
      entries.push(`${rel}/`);
      entries.push(...snapshotTree(full, base));
    } else {
      entries.push(`${rel}:${fs.readFileSync(full, 'utf8')}`);
    }
  }
  return entries.sort();
}

test('crew-persona.json declares exact installerTargets for all 9 canonical Crew harnesses', () => {
  const manifest = JSON.parse(fs.readFileSync(path.join(ROOT, 'crew-persona.json'), 'utf8'));
  assert.deepStrictEqual(manifest.installerTargets, {
    schemaVersion: 1,
    flag: '--harness',
    format: 'csv',
    harnesses: CANONICAL_HARNESSES,
  });
});

test('scripts/install-all.js parses --harness / --harnesses (CSV + repeatable), documents --help, and fails closed with exit 1 on invalid/empty values', () => {
  assert.deepStrictEqual(installer.parseCliArgs(['--harness', 'claude']).harnesses, ['claude']);
  assert.deepStrictEqual(installer.parseCliArgs(['--harness=claude,codex']).harnesses, ['claude', 'codex']);
  assert.deepStrictEqual(
    installer.parseCliArgs(['--harnesses', 'claude,codex', '--harness', 'opencode', '--harnesses=claude,cursor'])
      .harnesses,
    ['claude', 'codex', 'opencode', 'cursor']
  );

  // All 9 supported harnesses have explicit non-undefined display labels
  for (const id of CANONICAL_HARNESSES) {
    const label = installer.HARNESS_DISPLAY_LABELS[id];
    assert.ok(typeof label === 'string' && label.length > 0 && !label.includes('undefined'), `invalid label for ${id}`);
  }

  // --help documents --harness <id[,id...]>
  const helpRes = spawnSync(process.execPath, [INSTALL_SCRIPT, '--help'], {
    cwd: ROOT,
    encoding: 'utf8',
  });
  assert.equal(helpRes.status, 0);
  assert.ok(helpRes.stdout.includes('--harness <id[,id...]>'), '--help must document --harness <id[,id...]>');

  // Invalid or empty --harness / --harnesses fail closed with exit 1 and zero writes
  const tmp = makeTempDir('mu-harness-invalid-');
  try {
    const env = makeIsolatedEnv(tmp);
    const badCases = [
      ['--harness', 'bogus'],
      ['--harness=bogus'],
      ['--harnesses', 'claude,bogus'],
      ['--harnesses=bogus'],
      ['--harness'],
      ['--harnesses'],
      ['--harness', '--dry-run'],
      ['--harness='],
      ['--harnesses='],
      ['--harness', ''],
      ['--harness', 'claude,'],
      ['--harness', ',claude'],
      ['--harness', 'claude,,codex'],
    ];

    for (const args of badCases) {
      assert.throws(() => installer.parseCliArgs(args), /Invalid --harness/);
      const res = spawnSync(process.execPath, [INSTALL_SCRIPT, ...args], {
        cwd: ROOT,
        env,
        encoding: 'utf8',
      });
      assert.equal(res.status, 1, `expected exit 1 for ${JSON.stringify(args)}, got ${res.status}`);
      assert.match(res.stderr, /Invalid --harness/);
      assert.equal(fs.existsSync(env.CREW_CONFIG_DIR), false, 'failed CLI run must not write CREW_CONFIG_DIR');
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('scripts/install-all.js --harness claude targets ONLY claude, leaves all other harness dirs untouched, and strips installerTargets from drop-in registry descriptor', () => {
  const tmp = makeTempDir('mu-harness-claude-only-');
  try {
    const env = makeIsolatedEnv(tmp);
    const home = env.HOME;

    // Seed ALL 9 harness directories plus stale Codex/Grok cache entries to prove zero cross-harness mutation
    const claudeDir = path.join(home, '.claude');
    const codexDir = path.join(home, '.codex');
    const grokDir = path.join(home, '.grok');
    const geminiDir = path.join(home, '.gemini');
    const copilotDir = path.join(home, '.copilot');
    const piDir = path.join(home, '.pi');
    const opencodeDir = path.join(home, '.config', 'opencode');
    const cursorDir = path.join(home, '.cursor');

    fs.mkdirSync(claudeDir, { recursive: true });
    fs.mkdirSync(path.join(codexDir, 'plugins', 'cache', 'measureup', 'measureup', '0.0.1'), { recursive: true });
    fs.mkdirSync(path.join(codexDir, 'plugins', 'cache', 'measureup', 'plugin-install-keepme'), { recursive: true });
    fs.writeFileSync(path.join(codexDir, 'config.toml'), 'model = "o3"\n', 'utf8');
    fs.mkdirSync(path.join(grokDir, 'installed-plugins', 'measureup-local'), { recursive: true });
    fs.mkdirSync(path.join(grokDir, 'installed-plugins', 'measureup-older'), { recursive: true });
    fs.writeFileSync(path.join(grokDir, 'config.toml'), '[plugins]\nenabled = ["rainmaker"]\n', 'utf8');
    fs.mkdirSync(path.join(geminiDir, 'config', 'plugins'), { recursive: true });
    fs.mkdirSync(path.join(geminiDir, 'extensions'), { recursive: true });
    fs.mkdirSync(copilotDir, { recursive: true });
    fs.mkdirSync(path.join(piDir, 'agent', 'extensions'), { recursive: true });
    fs.mkdirSync(opencodeDir, { recursive: true });
    fs.mkdirSync(cursorDir, { recursive: true });
    fs.writeFileSync(path.join(cursorDir, 'hooks.json'), '{"version":1,"hooks":{}}\n', 'utf8');

    const beforeUnselected = {
      codex: snapshotTree(codexDir),
      grok: snapshotTree(grokDir),
      gemini: snapshotTree(geminiDir),
      copilot: snapshotTree(copilotDir),
      pi: snapshotTree(piDir),
      opencode: snapshotTree(opencodeDir),
      cursor: snapshotTree(cursorDir),
    };

    const res = spawnSync(process.execPath, [INSTALL_SCRIPT, '--no-pull', '--json', '--harness', 'claude'], {
      cwd: ROOT,
      env,
      encoding: 'utf8',
    });
    assert.equal(res.status, 0, `install-all --harness claude failed: ${res.stderr}`);
    const report = JSON.parse(res.stdout);

    assert.deepStrictEqual(report.selectedHarnesses, ['claude']);
    assert.equal(report.results.length, 1);
    assert.equal(report.results[0].id, 'claude');
    assert.equal(report.results[0].harness, 'Claude Code');
    assert.equal(report.results[0].detected, true);

    // Claude Code was synced
    assert.equal(fs.existsSync(path.join(claudeDir, 'settings.json')), true);
    assert.equal(
      fs.existsSync(path.join(claudeDir, 'plugins', 'cache', 'measureup', 'measureup', report.version, 'package.json')),
      true
    );

    // Every unselected harness directory & file is 100% untouched (zero config/cache/settings/marker mutations)
    assert.deepStrictEqual(snapshotTree(codexDir), beforeUnselected.codex, 'codex dir must remain untouched');
    assert.deepStrictEqual(snapshotTree(grokDir), beforeUnselected.grok, 'grok dir must remain untouched');
    assert.deepStrictEqual(snapshotTree(geminiDir), beforeUnselected.gemini, 'gemini/antigravity dir must remain untouched');
    assert.deepStrictEqual(snapshotTree(copilotDir), beforeUnselected.copilot, 'copilot dir must remain untouched');
    assert.deepStrictEqual(snapshotTree(piDir), beforeUnselected.pi, 'pi dir must remain untouched');
    assert.deepStrictEqual(snapshotTree(opencodeDir), beforeUnselected.opencode, 'opencode dir must remain untouched');
    assert.deepStrictEqual(snapshotTree(cursorDir), beforeUnselected.cursor, 'cursor dir must remain untouched');

    // Drop-in descriptor strips installerTargets while repo crew-persona.json preserves it
    const descPath = path.join(env.CREW_CONFIG_DIR, 'registry', 'personas', 'measureup.json');
    assert.equal(fs.existsSync(descPath), true);
    const writtenDesc = JSON.parse(fs.readFileSync(descPath, 'utf8'));
    assert.equal(Object.prototype.hasOwnProperty.call(writtenDesc, 'installerTargets'), false);

    const repoManifest = JSON.parse(fs.readFileSync(path.join(ROOT, 'crew-persona.json'), 'utf8'));
    assert.ok(repoManifest.installerTargets && repoManifest.installerTargets.schemaVersion === 1);

    // Multi-harness repeatable + CSV selection with cursor never prints "undefined"
    const multiRes = spawnSync(
      process.execPath,
      [INSTALL_SCRIPT, '--no-pull', '--harness', 'gemini,cursor', '--harnesses=copilot'],
      { cwd: ROOT, env, encoding: 'utf8' }
    );
    assert.equal(multiRes.status, 0, multiRes.stderr);
    assert.equal(multiRes.stdout.includes('undefined'), false, `report printed undefined:\n${multiRes.stdout}`);
    assert.ok(multiRes.stdout.includes('Gemini CLI'));
    assert.ok(multiRes.stdout.includes('GitHub Copilot CLI'));
    assert.ok(multiRes.stdout.includes('Cursor'));
    assert.equal(fs.existsSync(path.join(geminiDir, 'extensions', 'measureup', 'gemini-extension.json')), true);
    assert.equal(fs.existsSync(path.join(copilotDir, 'plugins', 'measureup', 'package.json')), true);
    assert.equal(fs.existsSync(path.join(cursorDir, 'plugins', 'measureup', '.cursor-plugin', 'plugin.json')), true);
    // Still untouched: codex, grok, pi, opencode, and antigravity plugins dir
    assert.deepStrictEqual(snapshotTree(codexDir), beforeUnselected.codex);
    assert.deepStrictEqual(snapshotTree(grokDir), beforeUnselected.grok);
    assert.deepStrictEqual(snapshotTree(piDir), beforeUnselected.pi);
    assert.deepStrictEqual(snapshotTree(opencodeDir), beforeUnselected.opencode);
    assert.equal(fs.existsSync(path.join(geminiDir, 'config', 'plugins', 'measureup')), false);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
