'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const installer = require('../scripts/install-all');
const hooksLib = require('../hooks/lib');
const ensemble = require('../hooks/ensemble');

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

function snapshotTree(dir, base = dir) {
  if (!fs.existsSync(dir)) return [];
  const entries = [];
  for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, ent.name);
    const rel = path.relative(base, full);
    if (ent.isSymbolicLink()) {
      entries.push(`${rel}@symlink`);
    } else if (ent.isDirectory()) {
      entries.push(`${rel}/`);
      entries.push(...snapshotTree(full, base));
    } else {
      entries.push(`${rel}:${fs.readFileSync(full, 'utf8')}`);
    }
  }
  return entries.sort();
}

test('1. Multi-profile ~/.claude-* discovery and sync when CLAUDE_CONFIG_DIR is unset', () => {
  const tmp = makeTempDir('mu-claude-multi-');
  try {
    const env = makeIsolatedEnv(tmp);
    const home = env.HOME;

    // Seed primary ~/.claude + two valid sibling profiles + one markerless dir + one symlinked sibling
    const defaultRoot = path.join(home, '.claude');
    const fycRoot = path.join(home, '.claude-fyc');
    const iquintRoot = path.join(home, '.claude-iquint');
    const emptySibling = path.join(home, '.claude-empty');
    const outsideTarget = path.join(tmp, 'outside-profile');

    fs.mkdirSync(path.join(defaultRoot, 'plugins', 'cache', 'measureup', 'measureup', '0.0.1'), { recursive: true });
    fs.writeFileSync(path.join(defaultRoot, 'settings.json'), '{}\n', 'utf8');
    fs.mkdirSync(path.join(defaultRoot, 'skills', 'measureup'), { recursive: true });
    fs.mkdirSync(path.join(defaultRoot, 'skills', 'keep-sibling'), { recursive: true });

    fs.mkdirSync(path.join(fycRoot, 'plugins', 'cache', 'measureup', 'measureup', '0.0.2'), { recursive: true });
    fs.writeFileSync(path.join(fycRoot, 'settings.json'), '{}\n', 'utf8');
    fs.mkdirSync(path.join(fycRoot, 'skills', 'measureup'), { recursive: true });

    fs.mkdirSync(path.join(iquintRoot, 'projects'), { recursive: true });
    fs.mkdirSync(emptySibling, { recursive: true });
    fs.mkdirSync(outsideTarget, { recursive: true });
    fs.writeFileSync(path.join(outsideTarget, 'settings.json'), '{"sentinel":true}\n', 'utf8');
    fs.symlinkSync(outsideTarget, path.join(home, '.claude-symlink'));

    const discovered = installer.discoverClaudeConfigRoots(home, env, null);
    assert.deepStrictEqual(discovered, [defaultRoot, fycRoot, iquintRoot]);

    // Dry-run reports all 3 profiles without mutating disk
    const dryReport = installer.syncAllHarnesses({
      home,
      env,
      dryRun: true,
      noPull: true,
      harnesses: ['claude'],
    });
    const dryClaude = dryReport.results.find((r) => r.id === 'claude');
    assert.equal(dryClaude.detected, true);
    assert.deepStrictEqual(dryClaude.profiles, [defaultRoot, fycRoot, iquintRoot]);
    assert.ok(dryClaude.action.includes('across 3 profiles'));

    // Full sync updates all 3 valid profiles, prunes stale caches & standalone skills, and ignores empty/symlink dirs
    const report = installer.syncAllHarnesses({
      home,
      env,
      noPull: true,
      harnesses: ['claude'],
    });
    assert.equal(report.hasErrors, false);
    const claudeRes = report.results.find((r) => r.id === 'claude');
    assert.deepStrictEqual(claudeRes.profiles, [defaultRoot, fycRoot, iquintRoot]);
    assert.ok(claudeRes.action.includes('synced 3 profiles'));

    for (const root of [defaultRoot, fycRoot, iquintRoot]) {
      const settings = JSON.parse(fs.readFileSync(path.join(root, 'settings.json'), 'utf8'));
      assert.equal(settings.enabledPlugins['measureup@measureup'], true);
      assert.equal(
        fs.existsSync(path.join(root, 'plugins', 'cache', 'measureup', 'measureup', report.version, 'package.json')),
        true,
        `expected versioned cache in ${root}`
      );
      assert.equal(
        fs.existsSync(path.join(root, 'plugins', 'marketplaces', 'measureup', '.claude-plugin', 'plugin.json')),
        true
      );
      // Primary CLAUDE.md absent -> zero CLAUDE.md files created anywhere (0-byte bloat)
      assert.equal(fs.existsSync(path.join(root, 'CLAUDE.md')), false);
    }

    // Superseded cache versions & standalone measureup skills pruned across profiles
    assert.equal(fs.existsSync(path.join(defaultRoot, 'plugins', 'cache', 'measureup', 'measureup', '0.0.1')), false);
    assert.equal(fs.existsSync(path.join(fycRoot, 'plugins', 'cache', 'measureup', 'measureup', '0.0.2')), false);
    assert.equal(fs.existsSync(path.join(defaultRoot, 'skills', 'measureup')), false);
    assert.equal(fs.existsSync(path.join(fycRoot, 'skills', 'measureup')), false);
    assert.equal(fs.existsSync(path.join(defaultRoot, 'skills', 'keep-sibling')), true);

    // Markerless sibling & symlink target completely untouched
    assert.deepStrictEqual(fs.readdirSync(emptySibling), []);
    assert.equal(fs.readFileSync(path.join(outsideTarget, 'settings.json'), 'utf8'), '{"sentinel":true}\n');
    assert.equal(fs.existsSync(path.join(outsideTarget, 'plugins')), false);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('2. Explicit CLAUDE_CONFIG_DIR targets ONLY that profile and leaves ~/.claude and sibling profiles untouched', () => {
  const tmp = makeTempDir('mu-claude-explicit-');
  try {
    const env = makeIsolatedEnv(tmp);
    const home = env.HOME;

    const defaultRoot = path.join(home, '.claude');
    const fycRoot = path.join(home, '.claude-fyc');
    const iquintRoot = path.join(home, '.claude-iquint');

    fs.mkdirSync(path.join(defaultRoot, 'plugins', 'cache', 'measureup', 'measureup', '0.0.1'), { recursive: true });
    fs.mkdirSync(path.join(defaultRoot, 'plugins', 'cache', 'measureup', 'measureup', '0.2.5'), { recursive: true });
    fs.writeFileSync(path.join(defaultRoot, 'settings.json'), '{"keep":"default"}\n', 'utf8');

    fs.mkdirSync(path.join(fycRoot, 'plugins', 'cache', 'measureup', 'measureup', '0.0.2'), { recursive: true });
    fs.writeFileSync(path.join(fycRoot, 'settings.json'), '{"keep":"fyc"}\n', 'utf8');

    fs.mkdirSync(path.join(iquintRoot, 'plugins', 'cache', 'measureup', 'measureup', '0.0.3'), { recursive: true });
    fs.writeFileSync(path.join(iquintRoot, 'settings.json'), '{"keep":"iquint"}\n', 'utf8');

    const beforeDefault = snapshotTree(defaultRoot);
    const beforeIquint = snapshotTree(iquintRoot);

    const targetedEnv = { ...env, CLAUDE_CONFIG_DIR: fycRoot };
    assert.deepStrictEqual(installer.discoverClaudeConfigRoots(home, targetedEnv, null), [fycRoot]);

    const report = installer.syncAllHarnesses({
      home,
      env: targetedEnv,
      noPull: true,
      harnesses: ['claude'],
    });
    assert.equal(report.hasErrors, false);
    const claudeRes = report.results.find((r) => r.id === 'claude');
    assert.deepStrictEqual(claudeRes.profiles, [fycRoot]);

    // Targeted profile synced & pruned
    const fycSettings = JSON.parse(fs.readFileSync(path.join(fycRoot, 'settings.json'), 'utf8'));
    assert.equal(fycSettings.keep, 'fyc');
    assert.equal(fycSettings.enabledPlugins['measureup@measureup'], true);
    assert.equal(fs.existsSync(path.join(fycRoot, 'plugins', 'cache', 'measureup', 'measureup', '0.0.2')), false);
    assert.equal(
      fs.existsSync(path.join(fycRoot, 'plugins', 'cache', 'measureup', 'measureup', report.version, 'package.json')),
      true
    );

    // Primary ~/.claude and sibling ~/.claude-iquint remain 100% untouched
    assert.deepStrictEqual(snapshotTree(defaultRoot), beforeDefault);
    assert.deepStrictEqual(snapshotTree(iquintRoot), beforeIquint);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('3. Fail-closed symlink rejection on explicit CLAUDE_CONFIG_DIR, secondary CLAUDE.md, and secondary settings.json', () => {
  const tmp = makeTempDir('mu-claude-symlinks-');
  try {
    const outsideDir = path.join(tmp, 'outside-secret');
    fs.mkdirSync(outsideDir, { recursive: true });
    const sentinelFile = path.join(outsideDir, 'sentinel.txt');
    fs.writeFileSync(sentinelFile, 'untouched\n', 'utf8');

    // (a) Explicit CLAUDE_CONFIG_DIR pointing directly to a symlink -> fails closed
    const envA = makeIsolatedEnv(path.join(tmp, 'case-a'));
    const symConfigDir = path.join(envA.HOME, '.claude-linked');
    fs.symlinkSync(outsideDir, symConfigDir);
    const resA = installer.syncAllHarnesses({
      home: envA.HOME,
      env: { ...envA, CLAUDE_CONFIG_DIR: symConfigDir },
      noPull: true,
      harnesses: ['claude'],
    });
    assert.equal(resA.hasErrors, true);
    assert.match(resA.errors[0].error, /Refused symlink/);
    assert.equal(fs.existsSync(path.join(outsideDir, 'settings.json')), false);

    // (b) Secondary profile with symlinked CLAUDE.md -> fails closed BEFORE writing cache/settings
    const envB = makeIsolatedEnv(path.join(tmp, 'case-b'));
    const defB = path.join(envB.HOME, '.claude');
    const secB = path.join(envB.HOME, '.claude-fyc');
    fs.mkdirSync(defB, { recursive: true });
    fs.mkdirSync(secB, { recursive: true });
    fs.writeFileSync(path.join(defB, 'CLAUDE.md'), '# Global rules\n', 'utf8');
    fs.writeFileSync(path.join(secB, 'settings.json'), '{}\n', 'utf8');
    fs.symlinkSync(sentinelFile, path.join(secB, 'CLAUDE.md'));

    const resB = installer.syncAllHarnesses({
      home: envB.HOME,
      env: { ...envB, CLAUDE_CONFIG_DIR: secB },
      noPull: true,
      harnesses: ['claude'],
    });
    assert.equal(resB.hasErrors, true);
    assert.match(resB.errors[0].error, /Refused symlink/);
    assert.equal(fs.readFileSync(sentinelFile, 'utf8'), 'untouched\n');
    assert.equal(fs.existsSync(path.join(secB, 'plugins')), false, 'must fail closed before mutating plugins dir');

    // (c) Secondary profile with symlinked settings.json -> fails closed
    const envC = makeIsolatedEnv(path.join(tmp, 'case-c'));
    const secC = path.join(envC.HOME, '.claude-iquint');
    fs.mkdirSync(secC, { recursive: true });
    fs.symlinkSync(sentinelFile, path.join(secC, 'settings.json'));
    const resC = installer.syncAllHarnesses({
      home: envC.HOME,
      env: envC,
      noPull: true,
      harnesses: ['claude'],
    });
    assert.equal(resC.hasErrors, true);
    assert.match(resC.errors[0].error, /Refused symlink/);
    assert.equal(fs.readFileSync(sentinelFile, 'utf8'), 'untouched\n');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('4. Zero-bloat CLAUDE.md hygiene links @~/.claude/CLAUDE.md, strips duplicate managed blocks, and honors CREW_CLAUDE_NO_IMPORT=1', () => {
  const tmp = makeTempDir('mu-claude-md-hygiene-');
  try {
    const env = makeIsolatedEnv(tmp);
    const home = env.HOME;
    const defaultRoot = path.join(home, '.claude');
    const fycRoot = path.join(home, '.claude-fyc');
    const isoRoot = path.join(home, '.claude-iso');
    fs.mkdirSync(defaultRoot, { recursive: true });
    fs.mkdirSync(fycRoot, { recursive: true });
    fs.mkdirSync(isoRoot, { recursive: true });
    fs.writeFileSync(path.join(defaultRoot, 'settings.json'), '{}\n', 'utf8');
    fs.writeFileSync(path.join(fycRoot, 'settings.json'), '{}\n', 'utf8');
    fs.writeFileSync(path.join(isoRoot, 'settings.json'), '{}\n', 'utf8');

    const primaryMdContent = [
      '## Global User Rule',
      'Keep diffs tight.',
      '',
      installer.CLAUDE_BRIDGE_START,
      '# Crew Standby Personas',
      installer.CLAUDE_BRIDGE_END,
      '',
    ].join('\n');
    fs.writeFileSync(path.join(defaultRoot, 'CLAUDE.md'), primaryMdContent, 'utf8');

    // Secondary profile has profile-specific note + stale duplicate Crew bridge block
    fs.writeFileSync(
      path.join(fycRoot, 'CLAUDE.md'),
      [
        'Profile-specific note for FYC.',
        '',
        installer.CLAUDE_BRIDGE_START,
        '# Duplicate bridge wasting tokens',
        installer.CLAUDE_BRIDGE_END,
        '',
      ].join('\n'),
      'utf8'
    );

    // Sync default + fyc via multi-profile discovery (excluding isoRoot via direct test below)
    const report = installer.syncAllHarnesses({
      home,
      env: { ...env, CLAUDE_CONFIG_DIR: fycRoot },
      noPull: true,
      harnesses: ['claude'],
    });
    assert.equal(report.hasErrors, false);

    // Primary CLAUDE.md untouched (0 bytes added by MeasureUp)
    assert.equal(fs.readFileSync(path.join(defaultRoot, 'CLAUDE.md'), 'utf8'), primaryMdContent);

    // Secondary CLAUDE.md starts with @~/.claude/CLAUDE.md, preserves user note, strips duplicate bridge
    const fycMd = fs.readFileSync(path.join(fycRoot, 'CLAUDE.md'), 'utf8');
    assert.ok(fycMd.startsWith(`${installer.CLAUDE_DEFAULT_IMPORT_LINE}\n`));
    assert.ok(fycMd.includes('Profile-specific note for FYC.'));
    assert.equal(fycMd.includes(installer.CLAUDE_BRIDGE_START), false, 'duplicate bridge must be stripped');

    // Second pass is strictly idempotent
    const secondPass = installer.syncSecondaryClaudeMdHygiene(fycRoot, home, {
      defaultClaudeRoot: defaultRoot,
      env,
    });
    assert.equal(secondPass.changed, false);
    assert.equal(secondPass.inheritedDefaultClaudeMd, true);
    assert.equal(secondPass.deduplicatedBlocks, 0);

    // Explicit opt-out via CREW_CLAUDE_NO_IMPORT=1 leaves secondary profile without @import
    const isoOriginal = 'Isolated profile instructions.\n';
    fs.writeFileSync(path.join(isoRoot, 'CLAUDE.md'), isoOriginal, 'utf8');
    const isoRes = installer.syncAllHarnesses({
      home,
      env: { ...env, CLAUDE_CONFIG_DIR: isoRoot, CREW_CLAUDE_NO_IMPORT: '1' },
      noPull: true,
      harnesses: ['claude'],
    });
    assert.equal(isoRes.hasErrors, false);
    const isoAfter = fs.readFileSync(path.join(isoRoot, 'CLAUDE.md'), 'utf8');
    assert.equal(isoAfter, isoOriginal);
    assert.equal(isoAfter.includes(installer.CLAUDE_DEFAULT_IMPORT_LINE), false);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('5. --no-hooks and CREW_MANAGED_INSTALL=1 keep plugin cache synced without eager per-persona hooks', () => {
  const tmp = makeTempDir('mu-claude-nohooks-');
  try {
    // CLI flag parsing + --help documentation
    assert.equal(installer.parseCliArgs(['--no-hooks']).noHooks, true);
    const helpRes = spawnSync(process.execPath, [INSTALL_SCRIPT, '--help'], {
      cwd: ROOT,
      encoding: 'utf8',
    });
    assert.equal(helpRes.status, 0);
    assert.ok(helpRes.stdout.includes('--no-hooks'));

    const env = makeIsolatedEnv(tmp);
    const home = env.HOME;
    const claudeRoot = path.join(home, '.claude');
    const cursorRoot = path.join(home, '.cursor');
    fs.mkdirSync(claudeRoot, { recursive: true });
    fs.mkdirSync(cursorRoot, { recursive: true });
    // Seed Cursor hooks.json with one sibling hook and one stale MeasureUp hook
    fs.writeFileSync(
      path.join(cursorRoot, 'hooks.json'),
      JSON.stringify(
        {
          version: 1,
          hooks: {
            sessionStart: [
              { command: 'node "/opt/other/hooks/cursor-adapter.js" sessionStart', timeout: 10 },
              { command: 'node "/old/measureup/hooks/cursor-adapter.js" sessionStart', timeout: 10 },
            ],
          },
        },
        null,
        2
      ) + '\n',
      'utf8'
    );

    // Run via CREW_MANAGED_INSTALL=1
    const report = installer.syncAllHarnesses({
      home,
      env: { ...env, CREW_MANAGED_INSTALL: '1' },
      noPull: true,
      harnesses: ['claude', 'cursor'],
    });
    assert.equal(report.hasErrors, false);
    assert.equal(report.noHooks, true);

    // Claude cached + marketplace registered, enabledPlugins["measureup@measureup"] === false
    const claudeSettings = JSON.parse(fs.readFileSync(path.join(claudeRoot, 'settings.json'), 'utf8'));
    assert.equal(claudeSettings.enabledPlugins['measureup@measureup'], false);
    assert.equal(
      fs.existsSync(path.join(claudeRoot, 'plugins', 'cache', 'measureup', 'measureup', report.version, 'skills', 'measureup', 'SKILL.md')),
      true
    );
    const cachedSkill = fs.readFileSync(
      path.join(claudeRoot, 'plugins', 'cache', 'measureup', 'measureup', report.version, 'skills', 'measureup', 'SKILL.md'),
      'utf8'
    );
    assert.match(cachedSkill, /^disable-model-invocation:\s*true$/m);

    // Cursor synced bundle, preserved sibling hook, stripped stale MeasureUp hook
    const cursorHooks = JSON.parse(fs.readFileSync(path.join(cursorRoot, 'hooks.json'), 'utf8'));
    assert.equal(cursorHooks.hooks.sessionStart.length, 1);
    assert.ok(cursorHooks.hooks.sessionStart[0].command.includes('/opt/other/'));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('6. Hooks resolve CLAUDE_CONFIG_DIR first with safe read-only fallback to ~/.claude (rejecting symlinks)', () => {
  const tmp = makeTempDir('mu-claude-hook-fallback-');
  try {
    const env = makeIsolatedEnv(tmp);
    const home = env.HOME;
    const ws = path.join(tmp, 'ws');
    fs.mkdirSync(ws, { recursive: true });

    const defaultRoot = path.join(home, '.claude');
    const secondaryRoot = path.join(home, '.claude-iquint');
    const outsideDir = path.join(tmp, 'outside-peer');
    fs.mkdirSync(path.join(defaultRoot, 'plugins', 'cache', 'neckbeard'), { recursive: true });
    fs.mkdirSync(path.join(defaultRoot, 'plugins', 'cache', 'edgelord'), { recursive: true });
    fs.mkdirSync(path.join(secondaryRoot, 'plugins', 'marketplaces', 'rainmaker'), { recursive: true });
    fs.mkdirSync(outsideDir, { recursive: true });
    // Symlinked peer in fallback cache must NEVER be followed
    fs.symlinkSync(outsideDir, path.join(defaultRoot, 'plugins', 'cache', 'hipster'));

    // Secondary profile explicitly disables edgelord while inheriting neckbeard from ~/.claude
    fs.writeFileSync(
      path.join(secondaryRoot, 'settings.json'),
      JSON.stringify({ enabledPlugins: { 'edgelord@edgelord': false } }, null, 2) + '\n',
      'utf8'
    );

    const claudeEnv = { ...env, CLAUDE_CONFIG_DIR: secondaryRoot, CLAUDECODE: '1' };
    assert.equal(hooksLib.claudeDir(claudeEnv), secondaryRoot);
    assert.deepStrictEqual(hooksLib.resolveClaudeConfigDirs(claudeEnv), [secondaryRoot, defaultRoot]);
    assert.deepStrictEqual(ensemble.resolveClaudeSearchRoots(claudeEnv, home), [secondaryRoot, defaultRoot]);

    const detected = ensemble.detectCrewEnsemble('measureup', ws, claudeEnv);
    assert.ok(detected.installedPeers.includes('rainmaker'), 'primary CLAUDE_CONFIG_DIR peer detected');
    assert.ok(detected.installedPeers.includes('neckbeard'), 'fallback ~/.claude peer detected read-only');
    assert.equal(detected.installedPeers.includes('edgelord'), false, 'explicit false in CLAUDE_CONFIG_DIR overrides fallback');
    assert.equal(detected.installedPeers.includes('hipster'), false, 'symlinked peer in fallback must be ignored');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('7. CI workflow targets Node 24 LTS as primary cross-OS runtime with [20, 22, 24] matrix', () => {
  const ciYaml = fs.readFileSync(path.join(ROOT, '.github', 'workflows', 'ci.yml'), 'utf8');
  assert.match(ciYaml, /os:\s*ubuntu-latest\s*\n\s*node-version:\s*'24'/);
  assert.match(ciYaml, /os:\s*macos-latest\s*\n\s*node-version:\s*'24'/);
  assert.match(ciYaml, /os:\s*windows-latest\s*\n\s*node-version:\s*'24'/);
  assert.match(ciYaml, /node-version:\s*'20'/);
  assert.match(ciYaml, /node-version:\s*'22'/);
  assert.equal(/node-version:\s*'18'/.test(ciYaml), false, 'EOL Node 18 should be retired from CI matrix');
});
