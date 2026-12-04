'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const { runCursorEvent, mapCursorToolName } = require('../hooks/cursor-adapter');
const { syncCursorHarness, mergeCursorHooksJson } = require('../scripts/cursor-sync');
const { detectCrewEnsemble } = require('../hooks/ensemble');

function makeTmpDir(prefix = 'cursor-test-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

test('Cursor plugin manifests, .mdc rule, and cursor-hooks.json match package.json and keep hooks/hooks.json absent', () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
  const claudePlugin = JSON.parse(fs.readFileSync(path.join(ROOT, '.claude-plugin', 'plugin.json'), 'utf8'));
  const cursorPlugin = JSON.parse(fs.readFileSync(path.join(ROOT, '.cursor-plugin', 'plugin.json'), 'utf8'));
  const cursorMp = JSON.parse(fs.readFileSync(path.join(ROOT, '.cursor-plugin', 'marketplace.json'), 'utf8'));
  const cursorHooks = JSON.parse(fs.readFileSync(path.join(ROOT, 'hooks', 'cursor-hooks.json'), 'utf8'));
  const mdcRule = fs.readFileSync(path.join(ROOT, 'rules', 'measureup.mdc'), 'utf8');

  assert.strictEqual(fs.existsSync(path.join(ROOT, 'hooks', 'hooks.json')), false, 'hooks/hooks.json must remain absent');
  assert.strictEqual(cursorPlugin.name, 'measureup');
  assert.strictEqual(cursorPlugin.version, pkg.version);
  assert.strictEqual(cursorPlugin.description, claudePlugin.description);
  assert.strictEqual(cursorPlugin.hooks, './hooks/cursor-hooks.json');
  assert.strictEqual(cursorPlugin.rules, './rules');
  assert.strictEqual(cursorPlugin.skills, './skills');
  assert.strictEqual(cursorPlugin.agents, './agents');

  assert.strictEqual(cursorMp.name, 'measureup');
  assert.strictEqual(cursorMp.metadata.version, pkg.version);
  assert.strictEqual(cursorMp.plugins[0].name, 'measureup');
  assert.strictEqual(cursorMp.plugins[0].source, './');

  assert.strictEqual(cursorHooks.version, 1);
  for (const ev of ['sessionStart', 'subagentStart', 'beforeSubmitPrompt', 'preToolUse']) {
    assert.ok(Array.isArray(cursorHooks.hooks[ev]) && cursorHooks.hooks[ev].length >= 1, `missing cursor hook ${ev}`);
    assert.ok(cursorHooks.hooks[ev][0].command.includes('cursor-adapter.js'));
  }

  assert.ok(/^---\r?\n/.test(mdcRule), '.mdc rule must have YAML frontmatter');
  assert.ok(mdcRule.includes('alwaysApply: false'), '.mdc rule must default to lazy alwaysApply: false');
});

test('hooks/cursor-adapter.js translates Cursor lifecycle events and fails closed with exit 2 on secret write', () => {
  assert.strictEqual(mapCursorToolName('Shell'), 'Bash');
  assert.strictEqual(mapCursorToolName('StrReplace'), 'Edit');

  const tmpHome = makeTmpDir('cursor-home-');
  const tmpCwd = makeTmpDir('cursor-cwd-');
  const env = {
    ...process.env,
    HOME: tmpHome,
    USERPROFILE: tmpHome,
    XDG_CONFIG_HOME: path.join(tmpHome, '.config'),
    CREW_SOLO_PERSONA: 'measureup',
  };
  delete env.CLAUDE_CONFIG_DIR;
  delete env.CODEX_HOME;

  // 1. sessionStart returns additional_context
  const startRes = runCursorEvent('sessionStart', { conversation_id: 'cur-1', workspace_roots: [tmpCwd] }, env);
  assert.strictEqual(startRes.exitCode, 0);
  assert.ok(typeof startRes.output.additional_context === 'string' && startRes.output.additional_context.length > 50);

  // 2. beforeSubmitPrompt returns continue: true
  const promptRes = runCursorEvent('beforeSubmitPrompt', { conversation_id: 'cur-1', workspace_roots: [tmpCwd], prompt: 'hello world' }, env);
  assert.strictEqual(promptRes.exitCode, 0);
  assert.strictEqual(promptRes.output.continue, true);

  // 3. subagentStart returns permission: allow
  const subRes = runCursorEvent('subagentStart', { conversation_id: 'cur-1', workspace_roots: [tmpCwd], subagent_type: 'measureup' }, env);
  assert.strictEqual(subRes.exitCode, 0);
  assert.strictEqual(subRes.output.permission, 'allow');

  // 4. preToolUse blocks hardcoded AWS secret with exitCode 2 and permission: deny
  const secretPayload = 'AKIA' + '1234567890ABCDEF';
  const denyRes = runCursorEvent(
    'preToolUse',
    {
      conversation_id: 'cur-1',
      workspace_roots: [tmpCwd],
      tool_name: 'Write',
      tool_input: { file_path: 'src/config.js', content: `const key = "${secretPayload}";` },
    },
    env
  );
  assert.strictEqual(denyRes.exitCode, 2);
  assert.strictEqual(denyRes.output.permission, 'deny');
  assert.ok(typeof denyRes.output.agentMessage === 'string' && denyRes.output.agentMessage.length > 0);

  // 5. preToolUse allows clean edits
  const allowRes = runCursorEvent(
    'preToolUse',
    {
      conversation_id: 'cur-1',
      workspace_roots: [tmpCwd],
      tool_name: 'Write',
      tool_input: { file_path: 'src/ok.js', content: 'export const ok = true;\n' },
    },
    env
  );
  assert.strictEqual(allowRes.exitCode, 0);
  assert.strictEqual(allowRes.output.permission, 'allow');

  fs.rmSync(tmpHome, { recursive: true, force: true });
  fs.rmSync(tmpCwd, { recursive: true, force: true });
});

test('Cursor sync installs plugin/skills/agents/rules, preserves sibling hooks in hooks.json, and detectCrewEnsemble detects Cursor peers', () => {
  const tmpHome = makeTmpDir('cursor-sync-home-');
  const tmpCwd = makeTmpDir('cursor-sync-cwd-');
  const cursorDir = path.join(tmpHome, '.cursor');
  fs.mkdirSync(cursorDir, { recursive: true });
  fs.writeFileSync(
    path.join(cursorDir, 'hooks.json'),
    JSON.stringify({
      version: 1,
      hooks: {
        sessionStart: [{ command: 'node "/other/custom-hook.js"' }],
      },
    })
  );

  const env = {
    ...process.env,
    HOME: tmpHome,
    USERPROFILE: tmpHome,
    XDG_CONFIG_HOME: path.join(tmpHome, '.config'),
    PATH: '',
  };
  delete env.CURSOR_CONFIG_DIR;
  delete env.CLAUDE_CONFIG_DIR;
  delete env.CODEX_HOME;
  delete env.CREW_SOLO_PERSONA;

  // Seed stale standalone MeasureUp skill + sibling non-MeasureUp skill to verify default pruning
  fs.mkdirSync(path.join(cursorDir, 'skills', 'measureup'), { recursive: true });
  fs.writeFileSync(path.join(cursorDir, 'skills', 'measureup', 'SKILL.md'), '# stale\n');
  fs.mkdirSync(path.join(cursorDir, 'skills', 'other-skill'), { recursive: true });
  fs.writeFileSync(path.join(cursorDir, 'skills', 'other-skill', 'SKILL.md'), '# keep\n');

  // Skipped when Cursor is absent returns consistent mirroredSkills: [] shape
  const emptyHome = makeTmpDir('cursor-empty-home-');
  const skipped = syncCursorHarness({
    rootDir: ROOT,
    pluginId: 'measureup',
    version: '0.1.1',
    env: { ...env, HOME: emptyHome, USERPROFILE: emptyHome },
    home: emptyHome,
    dryRun: false,
  });
  assert.strictEqual(skipped.status, 'skipped');
  assert.deepStrictEqual(skipped.mirroredSkills, []);
  fs.rmSync(emptyHome, { recursive: true, force: true });

  // Dry run leaves disk untouched and returns consistent mirroredSkills: [] shape
  const dry = syncCursorHarness({ rootDir: ROOT, pluginId: 'measureup', version: '0.1.1', env, home: tmpHome, dryRun: true });
  assert.strictEqual(dry.detected, true);
  assert.strictEqual(dry.status, 'would-sync');
  assert.deepStrictEqual(dry.mirroredSkills, []);
  assert.strictEqual(fs.existsSync(path.join(cursorDir, 'plugins', 'measureup')), false);
  assert.strictEqual(fs.existsSync(path.join(cursorDir, 'skills', 'measureup', 'SKILL.md')), true);

  // Live default sync (mirrorSkills=false): writes plugin (incl. lib/fs-safe.js), rule, agents, merges hooks.json,
  // and prunes stale standalone ~/.cursor/skills/measureup while keeping sibling skills intact
  const live = syncCursorHarness({ rootDir: ROOT, pluginId: 'measureup', version: '0.1.1', env, home: tmpHome, dryRun: false });
  assert.strictEqual(live.detected, true);
  assert.strictEqual(live.status, 'synced');
  assert.strictEqual(fs.existsSync(path.join(cursorDir, 'plugins', 'measureup', '.cursor-plugin', 'plugin.json')), true);
  assert.strictEqual(fs.existsSync(path.join(cursorDir, 'plugins', 'measureup', 'lib', 'fs-safe.js')), true);
  assert.strictEqual(fs.existsSync(path.join(cursorDir, 'plugins', 'measureup', 'skills', 'measureup', 'SKILL.md')), true);
  assert.strictEqual(fs.existsSync(path.join(cursorDir, 'rules', 'measureup.mdc')), true);
  assert.strictEqual(fs.existsSync(path.join(cursorDir, 'agents', 'measureup.md')), true);
  assert.strictEqual(fs.existsSync(path.join(cursorDir, 'skills', 'measureup')), false, 'stale standalone MeasureUp skill should be pruned by default');
  assert.strictEqual(fs.existsSync(path.join(cursorDir, 'skills', 'other-skill', 'SKILL.md')), true, 'non-MeasureUp standalone skill must be preserved');
  assert.ok(live.pruned.some((p) => p.endsWith(path.join('skills', 'measureup'))));

  // Opt-in mirrorSkills: true mirrors MeasureUp skills into ~/.cursor/skills/<slug>
  const mirrored = syncCursorHarness({
    rootDir: ROOT,
    pluginId: 'measureup',
    version: '0.1.1',
    env,
    home: tmpHome,
    dryRun: false,
    mirrorSkills: true,
  });
  assert.strictEqual(mirrored.status, 'synced');
  assert.strictEqual(fs.existsSync(path.join(cursorDir, 'skills', 'measureup', 'SKILL.md')), true);
  assert.strictEqual(fs.existsSync(path.join(cursorDir, 'skills', 'measureup-track', 'SKILL.md')), true);
  assert.strictEqual(fs.existsSync(path.join(cursorDir, 'skills', 'other-skill', 'SKILL.md')), true);

  const hooksAfter = JSON.parse(fs.readFileSync(path.join(cursorDir, 'hooks.json'), 'utf8'));
  assert.strictEqual(hooksAfter.hooks.sessionStart.length, 2);
  assert.ok(hooksAfter.hooks.sessionStart.some((h) => h.command.includes('custom-hook.js')));
  assert.ok(hooksAfter.hooks.sessionStart.some((h) => h.command.replace(/\\/g, '/').includes('measureup/hooks/cursor-adapter.js')));

  // Second merge is idempotent (no duplicate entries)
  const mergedAgain = mergeCursorHooksJson(hooksAfter, 'measureup', path.join(cursorDir, 'plugins', 'measureup'));
  assert.strictEqual(mergedAgain.hooks.sessionStart.length, 2);

  // detectCrewEnsemble detects sibling Cursor plugins in ~/.cursor/plugins/<peer>
  const siblingPeer = 'measureup' === 'neckbeard' ? 'hipster' : 'neckbeard';
  fs.mkdirSync(path.join(cursorDir, 'plugins', siblingPeer), { recursive: true });
  const ens = detectCrewEnsemble('measureup', tmpCwd, env);
  assert.strictEqual(ens.isEnsemble, true);
  assert.ok(ens.installedPeers.includes(siblingPeer), `expected detectCrewEnsemble to detect Cursor peer ${siblingPeer}`);

  fs.rmSync(tmpHome, { recursive: true, force: true });
  fs.rmSync(tmpCwd, { recursive: true, force: true });
});
