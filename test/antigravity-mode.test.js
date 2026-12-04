'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const installer = require('../scripts/install-all');
const agyMode = require('../scripts/antigravity-mode');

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
  const env = {
    HOME: home,
    USERPROFILE: home,
    XDG_CONFIG_HOME: xdg,
    CREW_CONFIG_DIR: crewDir,
    MEASUREUP_STATE_DIR: stateDir,
    PATH: '',
  };
  return { ...env, ...overrides };
}

test('antigravity-mode: CLI parsing, aliases, default skills, env override & help docs', () => {
  assert.equal(agyMode.normalizeAntigravityMode(undefined), 'skills');
  assert.equal(agyMode.normalizeAntigravityMode(''), 'skills');
  for (const alias of ['skills', 'skill', '1x', 'off', 'disabled', 'false', '0']) {
    assert.equal(agyMode.normalizeAntigravityMode(alias), 'skills');
  }
  for (const alias of ['agents', 'agent', 'custom', '4x', 'on', 'enabled', 'true', '1']) {
    assert.equal(agyMode.normalizeAntigravityMode(alias), 'agents');
  }

  assert.throws(
    () => agyMode.normalizeAntigravityMode('', '--antigravity-mode', { requireValue: true }),
    /Invalid --antigravity-mode: expected skills or agents/
  );
  assert.throws(
    () => agyMode.normalizeAntigravityMode('bogus', '--antigravity-mode'),
    /Invalid --antigravity-mode: expected skills or agents/
  );

  assert.equal(installer.parseCliArgs([]).antigravityMode, undefined);
  assert.equal(installer.parseCliArgs(['--antigravity-skills']).antigravityMode, 'skills');
  assert.equal(installer.parseCliArgs(['--antigravity-agents']).antigravityMode, 'agents');
  assert.equal(installer.parseCliArgs(['--antigravity-mode=skills']).antigravityMode, 'skills');
  assert.equal(installer.parseCliArgs(['--antigravity-mode=agents']).antigravityMode, 'agents');
  assert.equal(installer.parseCliArgs(['--antigravity-mode=1x']).antigravityMode, 'skills');
  assert.equal(installer.parseCliArgs(['--antigravity-mode=4x']).antigravityMode, 'agents');

  for (const badArgs of [['--antigravity-mode='], ['--antigravity-mode=invalid'], ['--antigravity-mode']]) {
    assert.throws(
      () => installer.parseCliArgs(badArgs),
      /Invalid --antigravity-mode: expected skills or agents/
    );
  }

  // Resolution precedence: CLI > CREW_ANTIGRAVITY_MODE > 'skills'
  assert.equal(installer.resolveAntigravityMode({}, {}), 'skills');
  assert.equal(
    installer.resolveAntigravityMode({}, { CREW_ANTIGRAVITY_MODE: 'agents' }),
    'agents'
  );
  assert.equal(
    installer.resolveAntigravityMode(
      { antigravityMode: 'skills' },
      { CREW_ANTIGRAVITY_MODE: 'agents' }
    ),
    'skills'
  );

  // Exports parity from install-all.js
  assert.equal(installer.normalizeAntigravityMode, agyMode.normalizeAntigravityMode);
  assert.equal(installer.resolveAntigravityMode, agyMode.resolveAntigravityMode);
  assert.equal(installer.applyAntigravityPluginMode, agyMode.applyAntigravityPluginMode);
  assert.equal(installer.syncAntigravityGlobalRule, agyMode.syncAntigravityGlobalRule);

  const helpRes = spawnSync(process.execPath, [INSTALL_SCRIPT, '--help'], {
    cwd: ROOT,
    encoding: 'utf8',
  });
  assert.equal(helpRes.status, 0);
  assert.ok(helpRes.stdout.includes('--antigravity-mode=<skills|agents>'));
  assert.ok(helpRes.stdout.includes('--antigravity-skills'));
  assert.ok(helpRes.stdout.includes('--antigravity-agents'));
});

test('antigravity-mode: syncAllHarnesses round-trip (skills -> agents), dry-run & unconfigured skip', () => {
  const tmp = makeTempDir('mu-agy-roundtrip-');
  try {
    // 1. When Antigravity is NOT installed (no binary, no plugins dir), syncAntigravity must skip and NOT create ~/.gemini/GEMINI.md
    const noAgyEnv = makeIsolatedEnv(path.join(tmp, 'no-agy'));
    fs.mkdirSync(path.join(tmp, 'no-agy'), { recursive: true });
    const noAgyEntry = installer.syncAntigravity(null, noAgyEnv.HOME, '0.1.4', {
      env: noAgyEnv,
      dryRun: false,
      noPull: true,
      antigravityMode: 'skills',
    });
    assert.equal(noAgyEntry.detected, false);
    assert.equal(noAgyEntry.action, 'skipped (not installed)');
    assert.equal(fs.existsSync(path.join(noAgyEnv.HOME, '.gemini', 'GEMINI.md')), false);

    // 2. Dry-run with Antigravity + Cursor present writes zero files and reports mode=skills
    const env = makeIsolatedEnv(tmp);
    const agyPluginsRoot = path.join(env.HOME, '.gemini', 'config', 'plugins');
    const cursorDir = path.join(env.HOME, '.cursor');
    fs.mkdirSync(agyPluginsRoot, { recursive: true });
    fs.mkdirSync(cursorDir, { recursive: true });

    const dryReport = installer.syncAllHarnesses({
      dryRun: true,
      home: env.HOME,
      env,
    });
    assert.equal(dryReport.antigravityMode, 'skills');
    const dryAgy = dryReport.results.find((r) => r.harness === 'Antigravity CLI');
    assert.equal(dryAgy.detected, true);
    assert.ok(dryAgy.action.includes('mode=skills'));
    assert.ok(installer.formatSyncReport(dryReport).includes('Antigravity mode : skills'));
    assert.equal(fs.existsSync(path.join(agyPluginsRoot, 'measureup')), false);
    assert.equal(fs.existsSync(path.join(env.HOME, '.gemini', 'GEMINI.md')), false);

    // 3. Seed user GEMINI.md and run default ('skills') sync
    const geminiMdPath = path.join(env.HOME, '.gemini', 'GEMINI.md');
    const userRules = '# Personal Rules\n\n- Keep diffs minimal.\n';
    fs.writeFileSync(geminiMdPath, userRules, 'utf8');

    const skillsReport = installer.syncAllHarnesses({
      home: env.HOME,
      env,
      noPull: true,
    });
    assert.equal(skillsReport.antigravityMode, 'skills');
    const agyPluginDir = path.join(agyPluginsRoot, 'measureup');
    assert.equal(fs.existsSync(path.join(agyPluginDir, 'agents')), false, 'agents/ must be moved in skills mode');
    assert.equal(fs.existsSync(path.join(agyPluginDir, 'agents.disabled', 'measureup.md')), true);
    assert.equal(fs.existsSync(path.join(agyPluginDir, 'agents.disabled', 'measureup-auditor.md')), true);
    assert.equal(fs.existsSync(path.join(agyPluginDir, 'skills', 'measureup', 'SKILL.md')), true);

    // Both plugin.json and .cursor-plugin/plugin.json must strip dangling "agents" in skills mode
    const rootManifestSkills = JSON.parse(fs.readFileSync(path.join(agyPluginDir, 'plugin.json'), 'utf8'));
    const cursorManifestSkills = JSON.parse(
      fs.readFileSync(path.join(agyPluginDir, '.cursor-plugin', 'plugin.json'), 'utf8')
    );
    assert.equal(Object.prototype.hasOwnProperty.call(rootManifestSkills, 'agents'), false);
    assert.equal(Object.prototype.hasOwnProperty.call(cursorManifestSkills, 'agents'), false);

    // Idempotent repair: re-introducing stale dangling "agents" while agents/ is absent gets stripped
    rootManifestSkills.agents = './agents';
    cursorManifestSkills.agents = './agents';
    fs.writeFileSync(path.join(agyPluginDir, 'plugin.json'), JSON.stringify(rootManifestSkills, null, 2) + '\n');
    fs.writeFileSync(
      path.join(agyPluginDir, '.cursor-plugin', 'plugin.json'),
      JSON.stringify(cursorManifestSkills, null, 2) + '\n'
    );
    const repairRes = agyMode.applyAntigravityPluginMode(agyPluginDir, 'skills');
    assert.equal(repairRes.changed, true);
    assert.equal(
      Object.prototype.hasOwnProperty.call(
        JSON.parse(fs.readFileSync(path.join(agyPluginDir, 'plugin.json'), 'utf8')),
        'agents'
      ),
      false
    );
    assert.equal(
      Object.prototype.hasOwnProperty.call(
        JSON.parse(fs.readFileSync(path.join(agyPluginDir, '.cursor-plugin', 'plugin.json'), 'utf8')),
        'agents'
      ),
      false
    );

    // Other harnesses (e.g. Cursor) must keep agents/ untouched
    assert.equal(fs.existsSync(path.join(cursorDir, 'agents', 'measureup.md')), true);
    // Repo agents/ must remain untouched
    assert.equal(fs.existsSync(path.join(ROOT, 'agents', 'measureup.md')), true);
    assert.equal(fs.existsSync(path.join(ROOT, 'agents', 'measureup-auditor.md')), true);

    const geminiSkillsText = fs.readFileSync(geminiMdPath, 'utf8');
    assert.ok(geminiSkillsText.includes('# Personal Rules'));
    assert.ok(geminiSkillsText.includes('- Keep diffs minimal.'));
    assert.ok(geminiSkillsText.includes(agyMode.FENCE_START));
    assert.ok(geminiSkillsText.includes(agyMode.FENCE_END));
    assert.ok(geminiSkillsText.includes('define_subagent'));
    assert.ok(geminiSkillsText.includes('agents.disabled'));
    assert.ok(geminiSkillsText.includes('--antigravity-mode=agents'));

    // Re-running in skills mode is idempotent (no duplicate fenced blocks)
    installer.syncAllHarnesses({ home: env.HOME, env, noPull: true });
    const geminiIdempotent = fs.readFileSync(geminiMdPath, 'utf8');
    assert.equal(geminiIdempotent.split(agyMode.FENCE_START).length - 1, 1);

    // 4. Switch to 'agents' mode (CLI override or CREW_ANTIGRAVITY_MODE=agents)
    const agentsReport = installer.syncAllHarnesses({
      home: env.HOME,
      env: { ...env, CREW_ANTIGRAVITY_MODE: 'agents' },
      noPull: true,
    });
    assert.equal(agentsReport.antigravityMode, 'agents');
    assert.equal(fs.existsSync(path.join(agyPluginDir, 'agents.disabled')), false);
    assert.equal(fs.existsSync(path.join(agyPluginDir, 'agents', 'measureup.md')), true);
    assert.equal(fs.existsSync(path.join(agyPluginDir, 'agents', 'measureup-auditor.md')), true);

    // Both plugin.json and .cursor-plugin/plugin.json must restore "agents": "./agents" in agents mode
    const rootManifestAgents = JSON.parse(fs.readFileSync(path.join(agyPluginDir, 'plugin.json'), 'utf8'));
    const cursorManifestAgents = JSON.parse(
      fs.readFileSync(path.join(agyPluginDir, '.cursor-plugin', 'plugin.json'), 'utf8')
    );
    assert.equal(rootManifestAgents.agents, './agents');
    assert.equal(cursorManifestAgents.agents, './agents');

    const geminiAgentsText = fs.readFileSync(geminiMdPath, 'utf8');
    assert.equal(geminiAgentsText.includes(agyMode.FENCE_START), false);
    assert.equal(geminiAgentsText.includes(agyMode.FENCE_END), false);
    assert.equal(geminiAgentsText, userRules);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('antigravity-mode: rejects symlinks on pluginDir, agents, agents.disabled, .gemini, and GEMINI.md', () => {
  const tmp = makeTempDir('mu-agy-symlink-');
  try {
    const decoyDir = path.join(tmp, 'decoy');
    const decoyFile = path.join(tmp, 'decoy.md');
    fs.mkdirSync(decoyDir, { recursive: true });
    fs.writeFileSync(decoyFile, '# decoy\n', 'utf8');

    // 1. Symlinked agents dir
    const pluginWithSymAgents = path.join(tmp, 'plugin-sym-agents');
    fs.mkdirSync(pluginWithSymAgents, { recursive: true });
    fs.symlinkSync(decoyDir, path.join(pluginWithSymAgents, 'agents'));
    assert.throws(
      () => agyMode.applyAntigravityPluginMode(pluginWithSymAgents, 'skills'),
      /Refused symlink/
    );

    // 2. Symlinked agents.disabled dir
    const pluginWithSymDisabled = path.join(tmp, 'plugin-sym-disabled');
    fs.mkdirSync(pluginWithSymDisabled, { recursive: true });
    fs.symlinkSync(decoyDir, path.join(pluginWithSymDisabled, 'agents.disabled'));
    assert.throws(
      () => agyMode.applyAntigravityPluginMode(pluginWithSymDisabled, 'agents'),
      /Refused symlink/
    );

    // 3. Symlinked pluginDir
    const symPluginDir = path.join(tmp, 'plugin-sym-root');
    fs.symlinkSync(decoyDir, symPluginDir);
    assert.throws(
      () => agyMode.applyAntigravityPluginMode(symPluginDir, 'skills'),
      /Refused symlink/
    );

    // 4. Symlinked GEMINI.md
    const homeSymFile = path.join(tmp, 'home-sym-file');
    fs.mkdirSync(path.join(homeSymFile, '.gemini'), { recursive: true });
    fs.symlinkSync(decoyFile, path.join(homeSymFile, '.gemini', 'GEMINI.md'));
    assert.throws(
      () => agyMode.syncAntigravityGlobalRule(homeSymFile, 'skills'),
      /Refused symlink/
    );

    // 5. Symlinked .gemini directory
    const homeSymDir = path.join(tmp, 'home-sym-dir');
    fs.mkdirSync(homeSymDir, { recursive: true });
    fs.symlinkSync(decoyDir, path.join(homeSymDir, '.gemini'));
    assert.throws(
      () => agyMode.syncAntigravityGlobalRule(homeSymDir, 'skills'),
      /Refused symlink/
    );
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('antigravity-mode: fresh agents/ beats stale agents.disabled/, skills cleans stale disabled files, and absent agents/ never injects dangling manifest.agents', () => {
  const tmp = makeTempDir('mu-agy-regress-');
  try {
    // 1. skills -> agents after fresh agents/ sync: keep fresh agents/, drop stale agents.disabled/
    const pluginFresh = path.join(tmp, 'plugin-fresh');
    fs.mkdirSync(path.join(pluginFresh, 'agents'), { recursive: true });
    fs.mkdirSync(path.join(pluginFresh, 'agents.disabled'), { recursive: true });
    fs.mkdirSync(path.join(pluginFresh, '.cursor-plugin'), { recursive: true });
    fs.writeFileSync(path.join(pluginFresh, 'agents', 'measureup.md'), '# fresh v2\n', 'utf8');
    fs.writeFileSync(path.join(pluginFresh, 'agents.disabled', 'measureup.md'), '# stale v1\n', 'utf8');
    fs.writeFileSync(path.join(pluginFresh, 'agents.disabled', 'obsolete.md'), '# obsolete\n', 'utf8');
    fs.writeFileSync(path.join(pluginFresh, 'plugin.json'), JSON.stringify({ name: 'measureup' }, null, 2) + '\n');
    fs.writeFileSync(
      path.join(pluginFresh, '.cursor-plugin', 'plugin.json'),
      JSON.stringify({ name: 'measureup' }, null, 2) + '\n'
    );

    const agentsRes = agyMode.applyAntigravityPluginMode(pluginFresh, 'agents');
    assert.equal(agentsRes.changed, true);
    assert.equal(fs.existsSync(path.join(pluginFresh, 'agents.disabled')), false);
    assert.equal(
      fs.readFileSync(path.join(pluginFresh, 'agents', 'measureup.md'), 'utf8'),
      '# fresh v2\n',
      'fresh agents/ must NOT be overwritten by stale agents.disabled/'
    );
    assert.equal(
      fs.existsSync(path.join(pluginFresh, 'agents', 'obsolete.md')),
      false,
      'stale files from agents.disabled/ must not leak into fresh agents/'
    );
    assert.equal(JSON.parse(fs.readFileSync(path.join(pluginFresh, 'plugin.json'), 'utf8')).agents, './agents');
    assert.equal(
      JSON.parse(fs.readFileSync(path.join(pluginFresh, '.cursor-plugin', 'plugin.json'), 'utf8')).agents,
      './agents'
    );

    // 2. skills mode when both fresh agents/ and stale agents.disabled/ exist: stale disabled files removed before copy
    const pluginSkillsClean = path.join(tmp, 'plugin-skills-clean');
    fs.mkdirSync(path.join(pluginSkillsClean, 'agents'), { recursive: true });
    fs.mkdirSync(path.join(pluginSkillsClean, 'agents.disabled'), { recursive: true });
    fs.writeFileSync(path.join(pluginSkillsClean, 'agents', 'measureup.md'), '# fresh v3\n', 'utf8');
    fs.writeFileSync(path.join(pluginSkillsClean, 'agents.disabled', 'deleted-agent.md'), '# deleted\n', 'utf8');

    const skillsRes = agyMode.applyAntigravityPluginMode(pluginSkillsClean, 'skills');
    assert.equal(skillsRes.changed, true);
    assert.equal(fs.existsSync(path.join(pluginSkillsClean, 'agents')), false);
    assert.equal(
      fs.readFileSync(path.join(pluginSkillsClean, 'agents.disabled', 'measureup.md'), 'utf8'),
      '# fresh v3\n'
    );
    assert.equal(
      fs.existsSync(path.join(pluginSkillsClean, 'agents.disabled', 'deleted-agent.md')),
      false,
      'stale agents.disabled/ files must not linger after fresh skills-mode sync'
    );

    // 3. agents mode with neither agents/ nor agents.disabled/ must NOT inject dangling manifest.agents
    const pluginNoAgents = path.join(tmp, 'plugin-no-agents');
    fs.mkdirSync(path.join(pluginNoAgents, '.cursor-plugin'), { recursive: true });
    fs.writeFileSync(
      path.join(pluginNoAgents, 'plugin.json'),
      JSON.stringify({ name: 'measureup', version: '0.1.0' }, null, 2) + '\n'
    );
    fs.writeFileSync(
      path.join(pluginNoAgents, '.cursor-plugin', 'plugin.json'),
      JSON.stringify({ name: 'measureup', version: '0.1.0', agents: './agents' }, null, 2) + '\n'
    );

    const noAgentsRes = agyMode.applyAntigravityPluginMode(pluginNoAgents, 'agents');
    assert.equal(noAgentsRes.changed, true);
    const rootManifest = JSON.parse(fs.readFileSync(path.join(pluginNoAgents, 'plugin.json'), 'utf8'));
    const cursorManifest = JSON.parse(
      fs.readFileSync(path.join(pluginNoAgents, '.cursor-plugin', 'plugin.json'), 'utf8')
    );
    assert.equal(Object.prototype.hasOwnProperty.call(rootManifest, 'agents'), false);
    assert.equal(Object.prototype.hasOwnProperty.call(cursorManifest, 'agents'), false);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
