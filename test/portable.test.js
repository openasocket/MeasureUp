'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const installer = require('../scripts/install-all');

const ROOT = path.resolve(__dirname, '..');

const SHARED_PITCH =
  'Clean event instrumentation, statistically honest experiments, and margin-positive LLM/cloud unit economics that kill vanity metrics and prove Verified Value.';

function readJson(relPath) {
  return JSON.parse(fs.readFileSync(path.join(ROOT, relPath), 'utf8'));
}

function readText(relPath) {
  return fs.readFileSync(path.join(ROOT, relPath), 'utf8');
}

function listFilesRecursive(dir, base = dir) {
  if (!fs.existsSync(dir)) return [];
  const results = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    const rel = path.relative(base, full);
    if (entry.isDirectory()) {
      results.push(`${rel}/`);
      results.push(...listFilesRecursive(full, base));
    } else {
      results.push(rel);
    }
  }
  return results.sort();
}

// ---------------------------------------------------------------------------
// 1. Hooks file rules & exact 9-harness manifest hooks key parity
// ---------------------------------------------------------------------------

test('9-harness manifests: hooks/hooks.json absent, hooks/claude-hooks.json present & exact hooks key rules', () => {
  assert.equal(
    fs.existsSync(path.join(ROOT, 'hooks', 'hooks.json')),
    false,
    'hooks/hooks.json MUST NOT exist (prevents duplicate-hook harness errors)'
  );
  assert.equal(
    fs.existsSync(path.join(ROOT, 'hooks', 'claude-hooks.json')),
    true,
    'hooks/claude-hooks.json MUST exist'
  );

  const claudeHooks = readJson('hooks/claude-hooks.json');
  assert.ok(claudeHooks && typeof claudeHooks.hooks === 'object');
  for (const eventName of ['SessionStart', 'SubagentStart', 'UserPromptSubmit', 'PreToolUse']) {
    assert.ok(Array.isArray(claudeHooks.hooks[eventName]) && claudeHooks.hooks[eventName].length > 0, `missing ${eventName} hook`);
  }

  // Claude Code manifest MUST declare hooks: ["./hooks/claude-hooks.json"]
  const claudePlugin = readJson('.claude-plugin/plugin.json');
  assert.deepStrictEqual(claudePlugin.hooks, ['./hooks/claude-hooks.json']);

  // OpenAI Codex manifest MUST NOT declare dead hooks (Codex plugin_hooks is removed)
  const codexPlugin = readJson('.codex-plugin/plugin.json');
  assert.equal(Object.prototype.hasOwnProperty.call(codexPlugin, 'hooks'), false);

  // Stray skills/plugin.json MUST NOT exist (use root plugin.json)
  assert.equal(fs.existsSync(path.join(ROOT, 'skills', 'plugin.json')), false);

  // Manifests that MUST NOT contain a hooks key
  for (const rel of [
    'plugin.json',
    '.codex-plugin/plugin.json',
    '.github/plugin/plugin.json',
    '.grok-plugin/marketplace.json',
    'gemini-extension.json',
    '.claude-plugin/marketplace.json',
  ]) {
    const manifest = readJson(rel);
    assert.equal(
      Object.prototype.hasOwnProperty.call(manifest, 'hooks'),
      false,
      `${rel} MUST NOT contain a "hooks" key`
    );
  }

  // Harness-specific bindings
  assert.equal(readJson('gemini-extension.json').contextFileName, 'AGENTS.md');
  assert.equal(readJson('.grok-plugin/marketplace.json').plugins[0].source, './');
  const rootPlugin = readJson('plugin.json');
  assert.equal(rootPlugin.skills, './skills');
  assert.equal(rootPlugin.agents, './agents');

  const pkg = readJson('package.json');
  assert.equal(pkg.name, 'measureup');
  assert.equal(pkg.dependencies, undefined, 'zero runtime dependencies required');
  assert.equal(pkg.devDependencies, undefined, 'zero dev dependencies required');
  assert.deepStrictEqual(pkg.pi && pkg.pi.extensions, ['./pi-extension/index.js']);
  assert.equal(readJson('pi-extension/package.json').type, 'module');

  // Version parity across every versioned manifest
  for (const rel of [
    'plugin.json',
    'crew-persona.json',
    '.claude-plugin/plugin.json',
    '.codex-plugin/plugin.json',
    '.cursor-plugin/plugin.json',
    '.github/plugin/plugin.json',
    'gemini-extension.json',
  ]) {
    assert.equal(readJson(rel).version, pkg.version, `${rel} version must match package.json (${pkg.version})`);
  }
  assert.equal(
    readJson('.cursor-plugin/marketplace.json').metadata.version,
    pkg.version,
    `.cursor-plugin/marketplace.json metadata.version must match package.json (${pkg.version})`
  );
});

// ---------------------------------------------------------------------------
// 2. Complete SPEC.md Repository Layout & Binary/SVG Asset Integrity
// ---------------------------------------------------------------------------

test('SPEC.md repository layout & binary/SVG integrity across all 44 vendored brand assets', () => {
  const requiredFiles = [
    'AGENTS.md',
    'CREW_PROTOCOL.md',
    'INSTALL.md',
    'SPEC.md',
    'README.md',
    'LICENSE',
    'crew-persona.json',
    'package.json',
    'plugin.json',
    'gemini-extension.json',
    'favicon.ico',
    '.measureup.json',
    '.claude-plugin/plugin.json',
    '.claude-plugin/marketplace.json',
    '.codex-plugin/plugin.json',
    '.crew/sparks.example.yaml',
    '.github/copilot-instructions.md',
    '.github/plugin/plugin.json',
    '.github/workflows/ci.yml',
    '.grok-plugin/marketplace.json',
    '.opencode/plugins/measureup.mjs',
    'lib/auto-update.js',
    'lib/fs-safe.js',
    'pi-extension/package.json',
    'pi-extension/index.js',
    'agents/measureup.md',
    'agents/measureup-auditor.md',
    'skills/measureup/SKILL.md',
    'skills/measureup/agents/openai.yaml',
    'skills/measureup-track/SKILL.md',
    'skills/measureup-track/agents/openai.yaml',
    'skills/measureup-experiment/SKILL.md',
    'skills/measureup-experiment/agents/openai.yaml',
    'skills/measureup-economics/SKILL.md',
    'skills/measureup-economics/agents/openai.yaml',
    'skills/measureup-report/SKILL.md',
    'skills/measureup-report/agents/openai.yaml',
    'skills/measureup-memory/SKILL.md',
    'skills/measureup-memory/agents/openai.yaml',
    'hooks/lib.js',
    'hooks/ensemble.js',
    'hooks/ledger.js',
    'hooks/memory.js',
    'hooks/guard.js',
    'hooks/prompt.js',
    'hooks/session-start.js',
    'hooks/subagent-start.js',
    'hooks/claude-hooks.json',
    'scripts/build-assets.js',
    'scripts/install-all.js',
    'sparks/measureup-sparks.example.yaml',
    'test/hooks.test.js',
    'test/memory.test.js',
    'test/portable.test.js',
  ];

  const svgAssets = [
    'assets/logo.svg',
    'assets/logo-dark.svg',
    'assets/hero.svg',
    'assets/hero-dark.svg',
    'assets/dana.svg',
    'assets/dana-dark.svg',
    'assets/dave.svg',
    'assets/dave-dark.svg',
    'assets/badge.svg',
    'assets/badge-dark.svg',
    'assets/badge-dave.svg',
    'assets/badge-dave-dark.svg',
    'assets/seal.svg',
    'assets/seal-light.svg',
    'assets/seal-dark.svg',
    'assets/seal-dana.svg',
    'assets/seal-dana-light.svg',
    'assets/seal-dana-dark.svg',
    'assets/seal-dave.svg',
    'assets/seal-dave-light.svg',
    'assets/seal-dave-dark.svg',
  ];

  const pngAssets = [
    'assets/logo.png',
    'assets/logo-dark.png',
    'assets/hero.png',
    'assets/hero-dark.png',
    'assets/dana.png',
    'assets/dana-dark.png',
    'assets/dave.png',
    'assets/dave-dark.png',
    'assets/badge.png',
    'assets/badge-dark.png',
    'assets/badge-dave.png',
    'assets/badge-dave-dark.png',
    'assets/seal.png',
    'assets/seal-light.png',
    'assets/seal-dark.png',
    'assets/seal-dana.png',
    'assets/seal-dana-light.png',
    'assets/seal-dana-dark.png',
    'assets/seal-dave.png',
    'assets/seal-dave-light.png',
    'assets/seal-dave-dark.png',
    'assets/icons/apple-touch-icon.png',
    'assets/icons/favicon-16x16.png',
    'assets/icons/favicon-32x32.png',
    'assets/icons/favicon-48x48.png',
    'assets/icons/icon-192.png',
    'assets/icons/icon-512.png',
    'assets/icons/icon-1024.png',
    'assets/icons/dave-icon-512.png',
  ];

  const icoAssets = ['favicon.ico', 'assets/favicon.ico', 'assets/icons/dave-favicon.ico'];
  const icnsAssets = ['assets/icons/measureup.icns'];

  for (const rel of [...requiredFiles, ...svgAssets, ...pngAssets, ...icoAssets, ...icnsAssets]) {
    assert.equal(fs.existsSync(path.join(ROOT, rel)), true, `missing required file: ${rel}`);
  }

  assert.equal(
    readText('.crew/sparks.example.yaml'),
    readText('sparks/measureup-sparks.example.yaml'),
    '.crew/sparks.example.yaml must mirror sparks/measureup-sparks.example.yaml verbatim'
  );

  // Verify PNG magic signature \x89PNG\r\n\x1a\n
  for (const rel of pngAssets) {
    const buf = fs.readFileSync(path.join(ROOT, rel));
    assert.equal(
      buf.subarray(0, 8).toString('hex'),
      '89504e470d0a1a0a',
      `invalid PNG header in ${rel}`
    );
  }

  // Verify ICO header 00 00 01 00
  for (const rel of icoAssets) {
    const buf = fs.readFileSync(path.join(ROOT, rel));
    assert.equal(buf.readUInt16LE(0), 0, `invalid ICO reserved field in ${rel}`);
    assert.equal(buf.readUInt16LE(2), 1, `invalid ICO type field in ${rel}`);
  }

  // Verify ICNS magic header 'icns'
  for (const rel of icnsAssets) {
    const buf = fs.readFileSync(path.join(ROOT, rel));
    assert.equal(buf.subarray(0, 4).toString('ascii'), 'icns', `invalid ICNS magic header in ${rel}`);
  }

  // Verify SVGs start with <svg, contain zero <script tags, and zero external http(s) fetches
  for (const rel of svgAssets) {
    const raw = readText(rel).trim();
    assert.ok(raw.startsWith('<svg'), `SVG must start with <svg: ${rel}`);
    assert.ok(raw.endsWith('</svg>'), `SVG must end with </svg>: ${rel}`);
    assert.equal(/<script\b/i.test(raw), false, `SVG must not contain <script>: ${rel}`);
    // Strip standard W3C XML namespace URIs before asserting zero external http(s) fetches
    const stripped = raw
      .replace(/xmlns="http:\/\/www\.w3\.org\/2000\/svg"/g, '')
      .replace(/xmlns:xlink="http:\/\/www\.w3\.org\/1999\/xlink"/g, '');
    assert.equal(/https?:\/\//i.test(stripped), false, `SVG must not contain external URL fetches: ${rel}`);
  }
});

// ---------------------------------------------------------------------------
// 3. AGENTS.md Parity, Shared Pitch, README Showcase, Wire/Memory Docs & Hygiene
// ---------------------------------------------------------------------------

test('AGENTS.md <= 110 lines, SKILL.md verbatim parity, shared pitch, README <picture> & protocol docs', () => {
  const agentsText = readText('AGENTS.md').replace(/\r\n/g, '\n').trim();
  const agentsLines = agentsText.split('\n');
  assert.ok(agentsLines.length <= 110, `AGENTS.md has ${agentsLines.length} lines (> 110 cap)`);

  const coreSkillRaw = readText('skills/measureup/SKILL.md').replace(/\r\n/g, '\n');
  const coreSkillBody = coreSkillRaw.replace(/^---[\s\S]*?---\s*/, '').trim();
  assert.equal(coreSkillBody, agentsText, 'skills/measureup/SKILL.md body must match AGENTS.md verbatim');

  // Shared pitch parity across all manifests and README.md
  assert.equal(readJson('package.json').description, SHARED_PITCH);
  assert.equal(readJson('plugin.json').description, SHARED_PITCH);
  assert.equal(readJson('gemini-extension.json').description, SHARED_PITCH);
  assert.equal(readJson('.claude-plugin/plugin.json').description, SHARED_PITCH);
  assert.equal(readJson('.claude-plugin/marketplace.json').description, SHARED_PITCH);
  assert.equal(readJson('.claude-plugin/marketplace.json').plugins[0].description, SHARED_PITCH);
  assert.equal(readJson('.codex-plugin/plugin.json').description, SHARED_PITCH);
  assert.equal(readJson('.github/plugin/plugin.json').description, SHARED_PITCH);
  assert.equal(readJson('.grok-plugin/marketplace.json').plugins[0].description, SHARED_PITCH);

  const readme = readText('README.md');
  assert.ok(readme.includes(SHARED_PITCH), 'README.md must contain the exact shared pitch');
  assert.ok(readme.includes('<picture>'), 'README.md must embed <picture> visual tags');
  for (const assetRef of ['assets/logo-dark.png', 'assets/logo.png', 'assets/dana.png', 'assets/dave.png']) {
    assert.ok(readme.includes(assetRef), `README.md must reference ${assetRef}`);
  }

  // Canonical wire envelopes, local control-plane economics, 4-Part Morning Brief & $CREW_CONFIG_DIR docs
  const crewProto = readText('CREW_PROTOCOL.md');
  const econSkill = readText('skills/measureup-economics/SKILL.md');
  const reportSkill = readText('skills/measureup-report/SKILL.md');
  const memorySkill = readText('skills/measureup-memory/SKILL.md');

  for (const token of [
    '[CREW-PUSHBACK',
    '[CREW-SYNC',
    '[MEASUREUP-METRIC',
    '[MEASUREUP-BRIEF',
    'Done · Waiting on You · Failed · Cost/Margin',
    '$CREW_CONFIG_DIR',
  ]) {
    assert.ok(crewProto.includes(token), `CREW_PROTOCOL.md missing ${token}`);
    assert.ok(reportSkill.includes(token), `skills/measureup-report/SKILL.md missing ${token}`);
  }
  for (const metricToken of [
    'localControlPlaneTokens ($0.00)',
    'estimatedHarnessTokensSaved',
    'crossFamilyDefectCatchRate',
    'INV-LLM-07',
  ]) {
    assert.ok(agentsText.includes(metricToken), `AGENTS.md missing ${metricToken}`);
    assert.ok(econSkill.includes(metricToken), `skills/measureup-economics/SKILL.md missing ${metricToken}`);
    assert.ok(reportSkill.includes(metricToken), `skills/measureup-report/SKILL.md missing ${metricToken}`);
  }
  assert.ok(
    agentsText.includes('Done · Waiting on You · Failed · Cost/Margin'),
    'AGENTS.md missing 4-Part Morning Metric Brief format'
  );
  for (const candorToken of [
    'Grounded Candor (Anti-Sycophancy)',
    'no filler praise or validation openers',
    'verifiable evidence',
    '3 Gates',
    'social pressure',
  ]) {
    assert.ok(agentsText.includes(candorToken), `AGENTS.md missing Grounded Candor clause: ${candorToken}`);
  }
  assert.ok(memorySkill.includes('$CREW_CONFIG_DIR'), 'skills/measureup-memory/SKILL.md missing $CREW_CONFIG_DIR');
  assert.ok(memorySkill.includes('[CREW-SYNC'), 'skills/measureup-memory/SKILL.md missing [CREW-SYNC');

  // Fleet-wide commit trailer, structured commit body & explicit release notes policy
  for (const rel of [
    'AGENTS.md',
    'skills/measureup/SKILL.md',
    'agents/measureup.md',
    '.github/copilot-instructions.md',
    'rules/measureup.mdc',
    'CREW_PROTOCOL.md',
    'SPEC.md',
  ]) {
    const doc = readText(rel);
    for (const token of [
      'Crew: MeasureUp',
      'https://thecrewis.here/measureup',
      'CREW_GIT_TRAILERS=0',
      '"gitTrailers": false',
      'plan.gitTrailer',
      'bulleted body',
      '--notes',
      "## What's Changed",
      '**Full Changelog**',
      '--generate-notes',
    ]) {
      assert.ok(doc.includes(token), `${rel} missing commit/release policy token: ${token}`);
    }
  }

  // Every skills/*/SKILL.md description <= 140 UTF-8 bytes
  for (const ent of fs.readdirSync(path.join(ROOT, 'skills'), { withFileTypes: true })) {
    if (!ent.isDirectory()) continue;
    const raw = readText(path.join('skills', ent.name, 'SKILL.md'));
    const m = raw.match(/^description:\s*"?(.*?)"?\s*$/m);
    assert.ok(m, `skills/${ent.name}/SKILL.md missing description`);
    const bytes = Buffer.byteLength(m[1], 'utf8');
    assert.ok(bytes <= 140, `skills/${ent.name}/SKILL.md description is ${bytes} UTF-8 bytes (> 140 cap)`);
  }
});

test('Forbidden internal/legacy terms & zero local home/workspace paths across tracked files', () => {
  // Forbidden internal/legacy terms in docs, agents, and skills
  const forbiddenTerms = [
    'CLAUDE_' + 'PLUGIN_ROOT',
    'hook' + 'SpecificOutput',
    'Crew ' + 'Cue',
  ];
  const docAndSkillFiles = [
    'AGENTS.md',
    'INSTALL.md',
    'README.md',
    'CREW_PROTOCOL.md',
    'SPEC.md',
    'agents/measureup.md',
    'agents/measureup-auditor.md',
    'skills/measureup/SKILL.md',
    'skills/measureup-track/SKILL.md',
    'skills/measureup-experiment/SKILL.md',
    'skills/measureup-economics/SKILL.md',
    'skills/measureup-report/SKILL.md',
    'skills/measureup-memory/SKILL.md',
  ];
  for (const rel of docAndSkillFiles) {
    const content = readText(rel);
    for (const term of forbiddenTerms) {
      assert.equal(
        content.includes(term),
        false,
        `Forbidden internal/legacy term "${term}" found in ${rel}`
      );
    }
  }

  // Zero local home/workspace paths across tracked Markdown, JSON, YAML, JS, MJS files
  const tracked = execFileSync('git', ['ls-files'], { cwd: ROOT, encoding: 'utf8' })
    .split('\n')
    .map((s) => s.trim())
    .filter(Boolean);

  // Strict check (zero local home/workspace path patterns) on all product & test files
  const strictLocalPathRe = new RegExp('/Us' + 'ers/|/ho' + 'me/|dev-' + 'shit', 'i');
  // Concrete user-path check (blocks any real path, allowing only ellipsis placeholders in .maestro/playbooks/)
  const concreteLocalPathRe = new RegExp('(?:/Us' + 'ers/|/ho' + 'me/)(?!\\.\\.\\.)[^\\s"\'`<>),]+|dev-' + 'shit', 'i');

  for (const rel of tracked) {
    if (!/\.(md|json|ya?ml|c?js|mjs)$/i.test(rel)) continue;
    if (!fs.existsSync(path.join(ROOT, rel))) continue;
    const text = readText(rel);
    assert.equal(
      concreteLocalPathRe.test(text),
      false,
      `Concrete local home/workspace path leaked in tracked file ${rel}`
    );
    if (!rel.startsWith('.maestro/playbooks/')) {
      assert.equal(
        strictLocalPathRe.test(text),
        false,
        `Local home/workspace path pattern leaked in tracked file ${rel}`
      );
    }
  }
});

// ---------------------------------------------------------------------------
// 4. scripts/install-all.js Hardening (RT-GATE-10, Grok TOML, Cache Pruning, Dry-Run)
// ---------------------------------------------------------------------------

test('scripts/install-all.js: RT-GATE-10 buildSafeSpawnSpec, strict Grok TOML merge, cache pruning & dry-run', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mu-install-'));
  try {
    // 4a. buildSafeSpawnSpec: shell:false always, control-char & metacharacter rejection, .cmd shim verification
    const normalSpec = installer.buildSafeSpawnSpec('/usr/bin/env', ['--version']);
    assert.equal(normalSpec.ok, true);
    assert.equal(normalSpec.shell, false);
    assert.equal(normalSpec.command, '/usr/bin/env');
    assert.deepStrictEqual(normalSpec.args, ['--version']);

    // Control characters rejected in binary path and args
    assert.equal(installer.buildSafeSpawnSpec('/usr/bin/git\nwhoami', ['status']).ok, false);
    assert.equal(installer.buildSafeSpawnSpec('/usr/bin/git', ['status\r\nevil']).ok, false);
    assert.equal(installer.buildSafeSpawnSpec('/usr/bin/git', ['arg\0null']).ok, false);

    // Trailing dot/space and shell metacharacters rejected on .cmd shims
    const shimDir = path.join(tmp, 'npm-bin');
    const pkgBinDir = path.join(shimDir, 'node_modules', 'demo-cli', 'bin');
    fs.mkdirSync(pkgBinDir, { recursive: true });
    const realEntry = path.join(pkgBinDir, 'cli.js');
    fs.writeFileSync(realEntry, 'console.log("ok");\n', 'utf8');

    const validShim = path.join(shimDir, 'demo-cli.cmd');
    fs.writeFileSync(
      validShim,
      '@ECHO off\r\n"%_prog%" "%dp0%\\node_modules\\demo-cli\\bin\\cli.js" %*\r\n',
      'utf8'
    );

    assert.equal(installer.buildSafeSpawnSpec(`${validShim}.`, ['--help']).ok, false);
    assert.equal(installer.buildSafeSpawnSpec(`${validShim} `, ['--help']).ok, false);
    assert.equal(installer.buildSafeSpawnSpec(validShim, ['--flag&calc']).ok, false);
    assert.equal(installer.buildSafeSpawnSpec(validShim, ['arg|sh']).ok, false);

    // Unresolvable .cmd shim fails closed
    const badShim = path.join(shimDir, 'opaque.cmd');
    fs.writeFileSync(badShim, '@ECHO off\r\ncalc.exe %*\r\n', 'utf8');
    const badSpec = installer.buildSafeSpawnSpec(badShim, ['--version']);
    assert.equal(badSpec.ok, false);
    assert.ok(badSpec.error.includes('RT-GATE-10'));

    // Escaping .cmd shim (../ traversal) fails closed
    const outsideJs = path.join(tmp, 'escaped.js');
    fs.writeFileSync(outsideJs, 'console.log("escaped");\n', 'utf8');
    const escapeShim = path.join(shimDir, 'escape.cmd');
    fs.writeFileSync(escapeShim, '@ECHO off\r\nnode "%dp0%\\..\\escaped.js" %*\r\n', 'utf8');
    assert.equal(installer.buildSafeSpawnSpec(escapeShim, []).ok, false);

    // Valid synthetic npm .cmd shim resolves safely to process.execPath with shell: false
    const resolvedSpec = installer.buildSafeSpawnSpec(validShim, ['plugin', 'install']);
    assert.equal(resolvedSpec.ok, true);
    assert.equal(resolvedSpec.shell, false);
    assert.equal(resolvedSpec.resolvedFromShim, true);
    assert.equal(resolvedSpec.command, process.execPath);
    assert.equal(resolvedSpec.args[0], fs.realpathSync(realEntry));
    assert.deepStrictEqual(resolvedSpec.args.slice(1), ['plugin', 'install']);

    // 4b. mergeGrokEnabledPluginsToml: strict ^[a-z0-9-]+$, duplicate/multi-line collapse, sibling preservation
    for (const badId of ['../evil', 'UPPERCASE', 'bad_id', 'a;rm -rf /', '-leading', 'trailing-', '']) {
      assert.throws(() => installer.mergeGrokEnabledPluginsToml('', badId), /Invalid pluginId/);
    }

    const messyToml = [
      'model = "grok-code"',
      '',
      '[plugins]',
      '# First multi-line enabled array',
      'enabled = [',
      '  "headhoncho", # governance',
      '  "rainmaker",',
      '  "neckbeard"',
      ']',
      '# Duplicate enabled block to collapse',
      'enabled = ["hipster", "rainmaker"]',
      '',
      '[telemetry]',
      'enabled = false',
      '',
    ].join('\n');

    const mergedToml = installer.mergeGrokEnabledPluginsToml(messyToml, 'measureup');
    const enabledLines = mergedToml
      .split('\n')
      .filter((l) => /^enabled\s*=\s*\[/.test(l.trim()));
    assert.equal(enabledLines.length, 1, 'duplicate/multi-line enabled arrays must collapse into one line');
    for (const expected of ['"headhoncho"', '"rainmaker"', '"neckbeard"', '"hipster"', '"measureup"']) {
      assert.ok(enabledLines[0].includes(expected), `expected ${expected} preserved in ${enabledLines[0]}`);
    }
    assert.ok(mergedToml.includes('[telemetry]\nenabled = false'));

    // 4c. pruneSupersededCacheVersions across Claude Code, Codex, and Grok while leaving sibling Crew untouched
    const fakeHome = path.join(tmp, 'home');
    const claudeCache = path.join(fakeHome, '.claude', 'plugins', 'cache', 'measureup', 'measureup');
    const claudeSibling = path.join(fakeHome, '.claude', 'plugins', 'cache', 'rainmaker', 'rainmaker', '0.9.0');
    fs.mkdirSync(path.join(claudeCache, '0.0.9'), { recursive: true });
    fs.mkdirSync(path.join(claudeCache, '0.1.0'), { recursive: true });
    fs.mkdirSync(claudeSibling, { recursive: true });

    const codexPersona = path.join(fakeHome, '.codex', 'plugins', 'cache', 'measureup');
    const codexCache = path.join(codexPersona, 'measureup');
    const codexTemp = path.join(codexPersona, 'plugin-install-temp99');
    const codexSibling = path.join(fakeHome, '.codex', 'plugins', 'cache', 'neckbeard', 'neckbeard', '0.5.0');
    fs.mkdirSync(path.join(codexCache, '0.0.8'), { recursive: true });
    fs.mkdirSync(path.join(codexCache, '0.1.0'), { recursive: true });
    fs.mkdirSync(codexTemp, { recursive: true });
    fs.mkdirSync(codexSibling, { recursive: true });

    const grokInstalled = path.join(fakeHome, '.grok', 'installed-plugins');
    const grokCanonical = path.join(grokInstalled, 'measureup-abc123');
    const grokStaleLocal = path.join(grokInstalled, 'measureup-local');
    const grokSibling = path.join(grokInstalled, 'rainmaker-xyz789');
    fs.mkdirSync(grokCanonical, { recursive: true });
    fs.mkdirSync(grokStaleLocal, { recursive: true });
    fs.mkdirSync(grokSibling, { recursive: true });
    const regFile = path.join(grokInstalled, 'registry.json');
    fs.writeFileSync(
      regFile,
      JSON.stringify(
        {
          version: 1,
          repos: {
            'measureup-abc123': { path: grokCanonical },
            'measureup-local': { path: grokStaleLocal },
            'rainmaker-xyz789': { path: grokSibling },
          },
        },
        null,
        2
      ),
      'utf8'
    );

    const pruneEnv = { HOME: fakeHome, USERPROFILE: fakeHome };
    const pruneRes = installer.pruneSupersededCacheVersions(fakeHome, '0.1.0', { env: pruneEnv, dryRun: false });

    // Claude pruned 0.0.9, kept 0.1.0 & rainmaker sibling
    assert.equal(pruneRes.claudePruned.length, 1);
    assert.equal(fs.existsSync(path.join(claudeCache, '0.0.9')), false);
    assert.equal(fs.existsSync(path.join(claudeCache, '0.1.0')), true);
    assert.equal(fs.existsSync(claudeSibling), true);

    // Codex pruned 0.0.8 & plugin-install-temp99, kept 0.1.0 & neckbeard sibling
    assert.equal(pruneRes.codexPruned.length, 2);
    assert.equal(fs.existsSync(path.join(codexCache, '0.0.8')), false);
    assert.equal(fs.existsSync(codexTemp), false);
    assert.equal(fs.existsSync(path.join(codexCache, '0.1.0')), true);
    assert.equal(fs.existsSync(codexSibling), true);

    // Grok pruned duplicate measureup-local & obsolete registry key, kept canonical & rainmaker sibling
    assert.equal(pruneRes.grokPruned.length, 1);
    assert.deepStrictEqual(pruneRes.grokRegistryKeysPruned, ['measureup-local']);
    assert.equal(fs.existsSync(grokStaleLocal), false);
    assert.equal(fs.existsSync(grokCanonical), true);
    assert.equal(fs.existsSync(grokSibling), true);
    const updatedReg = JSON.parse(fs.readFileSync(regFile, 'utf8'));
    assert.deepStrictEqual(Object.keys(updatedReg.repos).sort(), ['measureup-abc123', 'rainmaker-xyz789']);

    // 4d. syncAllHarnesses({ dryRun: true }) returns all 9 harness entries without mutating disk
    const dryHome = path.join(tmp, 'dry-home');
    fs.mkdirSync(path.join(dryHome, '.claude'), { recursive: true });
    fs.mkdirSync(path.join(dryHome, '.codex'), { recursive: true });
    fs.mkdirSync(path.join(dryHome, '.grok'), { recursive: true });
    fs.mkdirSync(path.join(dryHome, '.gemini', 'config', 'plugins'), { recursive: true });
    fs.mkdirSync(path.join(dryHome, '.gemini', 'extensions'), { recursive: true });
    fs.mkdirSync(path.join(dryHome, '.copilot'), { recursive: true });
    fs.mkdirSync(path.join(dryHome, '.pi', 'agent', 'extensions'), { recursive: true });
    fs.mkdirSync(path.join(dryHome, '.config', 'opencode'), { recursive: true });
    fs.mkdirSync(path.join(dryHome, '.cursor'), { recursive: true });

    const beforeTree = listFilesRecursive(dryHome);
    const report = installer.syncAllHarnesses({
      dryRun: true,
      home: dryHome,
      env: { HOME: dryHome, USERPROFILE: dryHome, PATH: '' },
    });
    const afterTree = listFilesRecursive(dryHome);

    assert.equal(report.dryRun, true);
    assert.equal(report.results.length, 9);
    assert.deepStrictEqual(
      report.results.map((r) => r.harness),
      [
        'Claude Code',
        'OpenAI Codex',
        'Grok CLI',
        'Antigravity CLI',
        'Gemini CLI',
        'GitHub Copilot CLI',
        'Pi / Oh My Pi',
        'OpenCode / Kilo Code',
        'Cursor',
      ]
    );
    assert.equal(
      report.results.every((r) => r.detected === true),
      true,
      'all 9 synthetic harness directories should be detected in dry-run'
    );
    assert.deepStrictEqual(afterTree, beforeTree, 'dryRun: true must not mutate disk');
    assert.ok(report.registry && report.registry.dryRun === true);
    assert.equal(report.registry.registered, false);
    assert.ok(report.registry.descriptorPath.endsWith(path.join('registry', 'personas', 'measureup.json')));
    assert.ok(installer.formatSyncReport(report).includes(report.registry.descriptorPath));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// 5. Locked Canon §4.5 — crew-persona.json Schema & Atomic Drop-In Registration
// ---------------------------------------------------------------------------

test('§4.5: crew-persona.json exact schema & scripts/install-all.js atomic registry presence (+ --dry-run no-op)', () => {
  const pkg = readJson('package.json');
  const manifest = readJson('crew-persona.json');

  // (a) Verify exact locked §4.5 schema & field values
  assert.equal(manifest.schemaVersion, 1);
  assert.equal(manifest.id, 'measureup');
  assert.equal(manifest.handle, 'MeasureUp');
  assert.equal(manifest.version, pkg.version);
  assert.equal(manifest.kind, 'universal');
  assert.equal(manifest.squad, 'growth');
  assert.equal(manifest.pipelinePriority, 120);
  assert.equal(manifest.storeFile, '.measureup.json');
  assert.equal(manifest.wireEnvelope, '[MEASUREUP-SCORECARD]');
  assert.deepStrictEqual(manifest.alterEgos, [
    { id: 'dave', name: 'Delta Dave' },
    { id: 'dana', name: 'Delta Dana' },
  ]);
  assert.equal(manifest.themePosture, 'dual-adaptive');
  assert.deepStrictEqual(manifest.gates, [
    'Instrumented-Clean',
    'Statistically-Honest',
    'Margin-Positive',
  ]);
  assert.equal(
    manifest.pushbackDomain,
    'Vanity metrics, underpowered A/B calls, unmeasured LLM/API COGS erosion, missing event instrumentation'
  );
  assert.equal(manifest.memoryNamespace, 'memory/agents/measureup');
  assert.equal(manifest.enclaveAware, true);
  assert.equal(manifest.installerScript, 'scripts/install-all.js');
  assert.deepStrictEqual(manifest.installerTargets, {
    schemaVersion: 1,
    flag: '--harness',
    format: 'csv',
    harnesses: ['claude', 'codex', 'copilot', 'grok', 'antigravity', 'gemini', 'pi', 'opencode', 'cursor'],
  });
  assert.deepStrictEqual(manifest.tooling, {
    schemaVersion: 1,
    engine: 'engine/stats-margin.js',
    trackAuditor: 'engine/track-audit.js',
    toolInstaller: 'scripts/install-tools.js',
    connectorsDir: 'connectors/templates',
    datasets: ['litellm-model-pricing', 'cloud-pricing'],
    foundryBuiltins: ['ab_power_srm_calc'],
  });

  // Verify every declared tooling path is strictly repo-relative and exists inside ROOT
  for (const [key, expectedKind] of [
    ['engine', 'file'],
    ['trackAuditor', 'file'],
    ['toolInstaller', 'file'],
    ['connectorsDir', 'dir'],
  ]) {
    const rel = manifest.tooling[key];
    assert.equal(typeof rel, 'string', `tooling.${key} must be a string`);
    assert.equal(rel.startsWith('/'), false, `tooling.${key} must not start with /`);
    assert.equal(rel.includes('..'), false, `tooling.${key} must not contain ..`);
    assert.equal(rel.includes('://'), false, `tooling.${key} must not contain a URL`);
    const absTarget = path.resolve(ROOT, rel);
    const relFromRoot = path.relative(ROOT, absTarget);
    assert.ok(relFromRoot && !relFromRoot.startsWith('..') && !path.isAbsolute(relFromRoot));
    const st = fs.lstatSync(absTarget);
    assert.equal(st.isSymbolicLink(), false, `tooling.${key} must not be a symlink`);
    if (expectedKind === 'file') {
      assert.equal(st.isFile(), true, `tooling.${key} must exist as a regular file (${rel})`);
    } else {
      assert.equal(st.isDirectory(), true, `tooling.${key} must exist as a directory (${rel})`);
    }
  }

  const actualSkillDirs = fs
    .readdirSync(path.join(ROOT, 'skills'), { withFileTypes: true })
    .filter((ent) => ent.isDirectory())
    .map((ent) => ent.name)
    .sort();
  assert.deepStrictEqual([...manifest.skills].sort(), actualSkillDirs);
  assert.ok(installer.SYNC_ITEMS.includes('crew-persona.json'));
  assert.ok(installer.SYNC_ITEMS.includes('engine'));
  assert.ok(installer.SYNC_ITEMS.includes('connectors'));
  assert.ok(installer.SYNC_ITEMS.includes('hooks'));
  assert.equal(fs.existsSync(path.join(ROOT, 'hooks', 'tooling.js')), true);

  const validated = installer.readAndValidatePersonaManifest(ROOT);
  assert.deepStrictEqual(validated, manifest);

  // (b) Verify scripts/install-all.js atomic drop-in registration & --dry-run zero writes
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mu-reg-45-'));
  try {
    const fakeHome = path.join(tmp, 'home');
    const crewDir = path.join(tmp, 'crew-cfg');
    fs.mkdirSync(fakeHome, { recursive: true });

    const installScript = path.join(ROOT, 'scripts', 'install-all.js');
    const isolatedEnv = {
      ...process.env,
      HOME: fakeHome,
      USERPROFILE: fakeHome,
      CREW_CONFIG_DIR: crewDir,
      PATH: '',
    };

    // --dry-run logs target path cleanly and creates/writes NOTHING
    const dryStdout = execFileSync(process.execPath, [installScript, '--dry-run'], {
      cwd: ROOT,
      env: isolatedEnv,
      encoding: 'utf8',
    });
    const expectedDescPath = path.join(crewDir, 'registry', 'personas', 'measureup.json');
    const expectedPresencePath = path.join(crewDir, 'registry', 'presence.jsonl');
    assert.ok(dryStdout.includes(expectedDescPath), 'dry-run output must log descriptor target path');
    assert.equal(fs.existsSync(crewDir), false, '--dry-run must not create CREW_CONFIG_DIR or registry files');

    // Live --no-pull run writes ONLY measureup.json atomically and appends one <4096B LF-only presence event
    const siblingPath = path.join(crewDir, 'registry', 'personas', 'rainmaker.json');
    fs.mkdirSync(path.dirname(siblingPath), { recursive: true });
    const siblingSeed = '{"schemaVersion":1,"id":"rainmaker","pipelinePriority":20,"storeFile":".rainmaker.json"}\n';
    fs.writeFileSync(siblingPath, siblingSeed, 'utf8');

    const liveStdout = execFileSync(process.execPath, [installScript, '--no-pull'], {
      cwd: ROOT,
      env: isolatedEnv,
      encoding: 'utf8',
    });
    assert.ok(liveStdout.includes(expectedDescPath));
    assert.equal(fs.existsSync(expectedDescPath), true);
    assert.equal(fs.existsSync(expectedPresencePath), true);

    // Sibling descriptor left completely untouched
    assert.equal(fs.readFileSync(siblingPath, 'utf8'), siblingSeed);

    // Drop-in descriptor matches crew-persona.json with installerTargets & tooling stripped (Rust deny_unknown_fields compatibility)
    const writtenDesc = JSON.parse(fs.readFileSync(expectedDescPath, 'utf8'));
    assert.equal(
      Object.prototype.hasOwnProperty.call(writtenDesc, 'installerTargets'),
      false,
      'drop-in registry descriptor must strip installerTargets for Rust #[serde(deny_unknown_fields)]'
    );
    assert.equal(
      Object.prototype.hasOwnProperty.call(writtenDesc, 'tooling'),
      false,
      'drop-in registry descriptor must strip tooling for Rust #[serde(deny_unknown_fields)]'
    );
    const expectedDesc = { ...manifest };
    delete expectedDesc.installerTargets;
    delete expectedDesc.tooling;
    assert.deepStrictEqual(writtenDesc, expectedDesc);

    // readAndValidatePersonaManifest rejects unsafe or missing manifest.tooling entries
    const badRoot = path.join(tmp, 'bad-manifest-root');
    fs.mkdirSync(path.join(badRoot, 'engine'), { recursive: true });
    fs.mkdirSync(path.join(badRoot, 'scripts'), { recursive: true });
    fs.mkdirSync(path.join(badRoot, 'connectors', 'templates'), { recursive: true });
    fs.writeFileSync(path.join(badRoot, 'engine', 'stats-margin.js'), '// ok\n', 'utf8');
    fs.writeFileSync(path.join(badRoot, 'engine', 'track-audit.js'), '// ok\n', 'utf8');
    fs.writeFileSync(path.join(badRoot, 'scripts', 'install-tools.js'), '// ok\n', 'utf8');

    const writeBadManifest = (toolingOverride) => {
      const copy = { ...manifest, tooling: toolingOverride };
      fs.writeFileSync(path.join(badRoot, 'crew-persona.json'), JSON.stringify(copy, null, 2), 'utf8');
    };

    // Valid baseline passes
    writeBadManifest(manifest.tooling);
    assert.deepStrictEqual(installer.readAndValidatePersonaManifest(badRoot).tooling, manifest.tooling);

    // Absolute path rejected
    writeBadManifest({ ...manifest.tooling, engine: '/etc/passwd' });
    assert.throws(() => installer.readAndValidatePersonaManifest(badRoot), /Invalid crew-persona\.json/);

    // Parent traversal (..) rejected
    writeBadManifest({ ...manifest.tooling, trackAuditor: '../engine/track-audit.js' });
    assert.throws(() => installer.readAndValidatePersonaManifest(badRoot), /Invalid crew-persona\.json/);

    // Missing repo file rejected
    writeBadManifest({ ...manifest.tooling, toolInstaller: 'scripts/does-not-exist.js' });
    assert.throws(() => installer.readAndValidatePersonaManifest(badRoot), /missing repo path/);

    // Non-string entries rejected (path field & identifier array entries)
    writeBadManifest({ ...manifest.tooling, engine: 42 });
    assert.throws(() => installer.readAndValidatePersonaManifest(badRoot), /Invalid crew-persona\.json/);
    writeBadManifest({ ...manifest.tooling, datasets: ['litellm-model-pricing', 99] });
    assert.throws(() => installer.readAndValidatePersonaManifest(badRoot), /Invalid crew-persona\.json/);
    writeBadManifest({ ...manifest.tooling, foundryBuiltins: [null] });
    assert.throws(() => installer.readAndValidatePersonaManifest(badRoot), /Invalid crew-persona\.json/);

    // Presence JSONL is LF-only, < 4096 bytes, valid JSON with all required §4.5 fields
    const presenceRaw = fs.readFileSync(expectedPresencePath, 'utf8');
    assert.equal(presenceRaw.includes('\r'), false, 'presence.jsonl must be LF-only');
    assert.ok(presenceRaw.endsWith('\n'));
    const lines = presenceRaw.trimEnd().split('\n');
    assert.equal(lines.length, 1);
    assert.ok(Buffer.byteLength(`${lines[0]}\n`, 'utf8') < 4096);
    const evt = JSON.parse(lines[0]);
    assert.equal(evt.event, 'installed');
    assert.equal(evt.id, 'measureup');
    assert.equal(evt.handle, 'MeasureUp');
    assert.equal(evt.version, pkg.version);
    assert.equal(evt.pipelinePriority, 120);
    assert.equal(evt.storeFile, '.measureup.json');
    assert.ok(typeof evt.tsIso === 'string' && !Number.isNaN(Date.parse(evt.tsIso)));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// 6. Crew Canon Sync — Environment-Gated SlopTimize & Graph Navigation Lazy-Load + .gitignore
// ---------------------------------------------------------------------------

test('SlopTimize & Graph navigation standalone lazy-load contract: env validation, skip/opt-out, zero bloat/local paths & .gitignore protection', () => {
  // (a) Standalone instructions include compact (<= 4-line) validate-env-first lazy-load contract & opt-out/skip rules
  const requiredTokens = [
    'CREW_SLOPTIMIZE_MODE=disabled',
    'ST_DISABLED=1',
    'command -v st',
    'sloptimize.md',
    '$CREW_SLOPTIMIZE_PROMPT',
    'executiveModel.sloptimizePromptPath',
    'ordinary commands',
    'zero `st` prefixing',
    'CREW_GRAPH_NAVIGATION_MODE=disabled',
    'command -v crew-graph',
    '.crew/graph.json',
    'crew-flashmob graph build',
    'crew-graph build --json --owner measureup --respect-owner',
    '$CREW_CONFIG_DIR/graph-owner.json',
    'graph-navigation.md',
    '$CREW_GRAPH_NAVIGATION_PROMPT',
    'executiveModel.graphNavigationPromptPath',
    '$CREW_CONFIG_DIR/registry.json',
    'GRAPH-ABSENT: reason=<...>',
  ];

  for (const rel of ['AGENTS.md', 'skills/measureup/SKILL.md', 'skills/measureup-track/SKILL.md']) {
    const text = readText(rel).replace(/\r\n/g, '\n');
    for (const token of requiredTokens) {
      assert.ok(text.includes(token), `${rel} missing tooling/graph-nav lazy-load token: ${token}`);
    }
    assert.match(
      text,
      /skip\s+non-code\/single-file\/literal-grep/i,
      `${rel} missing explicit skip-on-non-code/single-file/literal-grep rule`
    );
    assert.match(
      text,
      /only\s+(?:if|when)\s+active/i,
      `${rel} missing conditional active-only lazy-load gate`
    );
    // Regression guard: never AND `command -v crew-graph` with `test -f .crew/graph.json`
    // or treat missing `.crew/graph.json` as an unconfigured repo that skips bootstrapping.
    assert.equal(
      /test\s+-f\s+\.crew\/graph\.json/i.test(text),
      false,
      `${rel} must not gate crew-graph bootstrap behind self-defeating "test -f .crew/graph.json"`
    );
    assert.equal(
      /unconfigured\s+repos/i.test(text),
      false,
      `${rel} must not skip missing .crew/graph.json as "unconfigured repos"`
    );
  }

  // Verify the AGENTS.md Tooling & Graph Navigation section itself stays strictly <= 4 lines (zero prompt bloat)
  const agentsText = readText('AGENTS.md').replace(/\r\n/g, '\n');
  const sectionMatch = agentsText.match(
    /## Tooling & Graph Navigation \(Lazy-Load\)\n([\s\S]*?)(?=\n## |\n*$)/
  );
  assert.ok(sectionMatch, 'AGENTS.md missing ## Tooling & Graph Navigation (Lazy-Load) section');
  const sectionLines = sectionMatch[0].trim().split('\n');
  assert.ok(
    sectionLines.length <= 4,
    `AGENTS.md Tooling & Graph Navigation section has ${sectionLines.length} lines (> 4-line cap)`
  );

  // Verify standalone Micro-Spark hook (<= 480 B) in both skills/measureup/SKILL.md and AGENTS.md
  const microSparkTokens = [
    'CREW_MICROSPARK!=off/0/false',
    'CREW_MICROSPARK_STANDALONE!=0/false',
    '$CREW_CONFIG_DIR/microspark.json',
    'crew-flashmob microspark persona-contract|toggle --persona measureup',
    '0-tok',
    'experiment design',
    'telemetry/KPI framing',
    'A/B hypothesis testing',
    'W1/2',
    'zero-tool',
    '1-day falsifiable experiment/leading metric?',
    'SPARK_HYPOTHESIS | id=SPK-## | breaks=A#|none | target= | hypothesis= | check=',
  ];
  for (const rel of ['AGENTS.md', 'skills/measureup/SKILL.md']) {
    const text = readText(rel).replace(/\r\n/g, '\n');
    const bulletLine = text.split('\n').find((line) => line.startsWith('- **Micro-Spark:**'));
    assert.ok(bulletLine, `${rel} missing standalone - **Micro-Spark:** bullet`);
    const bulletBytes = Buffer.byteLength(bulletLine, 'utf8');
    assert.ok(
      bulletBytes <= 480,
      `${rel} Micro-Spark bullet is ${bulletBytes} UTF-8 bytes (> 480 B cap)`
    );
    for (const token of microSparkTokens) {
      assert.ok(bulletLine.includes(token), `${rel} Micro-Spark bullet missing required token: ${token}`);
    }
  }

  // (b) Zero eager full-guide prompt bloat & zero hardcoded local home paths across committed instruction files
  const eagerBloatPatterns = [
    'Crew Graph Navigation (On-Demand Tool Guide)',
    'On-Demand Token-Savings Tool Guide',
    'st rustygraphify query',
    'st rustygraphify explain',
    'st rustygraphify scan --update --no-llm',
    'st graph query SYMBOL',
    'st search --no-graph',
    'st tee --key',
    'st gain --history',
  ];
  const localPathRe = new RegExp('/Us' + 'ers/|/ho' + 'me/', 'i');
  const instructionFiles = [
    'AGENTS.md',
    'agents/measureup.md',
    'agents/measureup-auditor.md',
    'rules/measureup.mdc',
    '.github/copilot-instructions.md',
    'skills/measureup/SKILL.md',
    'skills/measureup-track/SKILL.md',
    'skills/measureup-experiment/SKILL.md',
    'skills/measureup-economics/SKILL.md',
    'skills/measureup-report/SKILL.md',
    'skills/measureup-memory/SKILL.md',
  ];
  for (const rel of instructionFiles) {
    const content = readText(rel);
    for (const bloat of eagerBloatPatterns) {
      assert.equal(
        content.includes(bloat),
        false,
        `Eager full-guide graph-navigation bloat "${bloat}" found in ${rel}`
      );
    }
    assert.equal(
      localPathRe.test(content),
      false,
      `Hardcoded local home path found in ${rel}`
    );
    assert.equal(
      /openasocket\/rustygraphify/i.test(content),
      false,
      `Private openasocket/rustygraphify URL found in ${rel}`
    );
  }

  // (c) .gitignore protects /.crew/graph.json, /.propellerhead-graph/, /rustygraphify-out/, /.sloptimize/, .ai-audit/, and .crew/flashmob/
  const gitignoreText = readText('.gitignore').replace(/\r\n/g, '\n');
  const gitignoreLines = gitignoreText
    .split('\n')
    .map((l) => l.trim())
    .filter((l) => l && !l.startsWith('#'));
  assert.ok(
    gitignoreLines.includes('/.crew/graph.json'),
    '.gitignore must explicitly include /.crew/graph.json'
  );
  assert.ok(
    gitignoreLines.includes('/.propellerhead-graph/'),
    '.gitignore must explicitly include /.propellerhead-graph/'
  );
  assert.ok(
    gitignoreLines.includes('/rustygraphify-out/'),
    '.gitignore must explicitly include /rustygraphify-out/'
  );
  assert.ok(
    gitignoreLines.includes('/.sloptimize/'),
    '.gitignore must explicitly include /.sloptimize/'
  );
  assert.ok(
    gitignoreLines.includes('.ai-audit/'),
    '.gitignore must explicitly include .ai-audit/'
  );
  assert.ok(
    gitignoreLines.includes('.crew/flashmob/'),
    '.gitignore must explicitly include .crew/flashmob/'
  );

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mu-gitignore-graph-'));
  try {
    execFileSync('git', ['init', '-q'], { cwd: tmp });
    fs.writeFileSync(path.join(tmp, '.gitignore'), gitignoreText, 'utf8');
    fs.mkdirSync(path.join(tmp, '.crew'), { recursive: true });
    fs.writeFileSync(path.join(tmp, '.crew', 'graph.json'), '{"nodes":[]}\n', 'utf8');
    fs.mkdirSync(path.join(tmp, '.propellerhead-graph'), { recursive: true });
    fs.writeFileSync(path.join(tmp, '.propellerhead-graph', 'graph.json'), '{"nodes":[]}\n', 'utf8');
    fs.mkdirSync(path.join(tmp, 'rustygraphify-out'), { recursive: true });
    fs.writeFileSync(path.join(tmp, 'rustygraphify-out', 'graph.json'), '{"nodes":[]}\n', 'utf8');
    fs.mkdirSync(path.join(tmp, '.sloptimize'), { recursive: true });
    fs.writeFileSync(path.join(tmp, '.sloptimize', 'state.json'), '{}\n', 'utf8');
    fs.mkdirSync(path.join(tmp, '.ai-audit'), { recursive: true });
    fs.writeFileSync(path.join(tmp, '.ai-audit', 'manifest.json'), '{}\n', 'utf8');
    fs.mkdirSync(path.join(tmp, '.crew', 'flashmob', 'audit'), { recursive: true });
    fs.writeFileSync(path.join(tmp, '.crew', 'flashmob', 'audit', 'board.md'), '# board\n', 'utf8');

    // git check-ignore exits 0 when the paths are ignored
    execFileSync('git', ['check-ignore', '-q', '.crew/graph.json'], { cwd: tmp });
    execFileSync('git', ['check-ignore', '-q', '.propellerhead-graph/graph.json'], { cwd: tmp });
    execFileSync('git', ['check-ignore', '-q', 'rustygraphify-out/graph.json'], { cwd: tmp });
    execFileSync('git', ['check-ignore', '-q', '.sloptimize/state.json'], { cwd: tmp });
    execFileSync('git', ['check-ignore', '-q', '.ai-audit/manifest.json'], { cwd: tmp });
    execFileSync('git', ['check-ignore', '-q', '.crew/flashmob/audit/board.md'], { cwd: tmp });
    const status = execFileSync(
      'git',
      [
        'status',
        '--porcelain',
        '--',
        '.crew/graph.json',
        '.propellerhead-graph',
        'rustygraphify-out',
        '.sloptimize',
        '.ai-audit',
        '.crew/flashmob',
      ],
      {
        cwd: tmp,
        encoding: 'utf8',
      }
    ).trim();
    assert.equal(status, '', 'local tool artifacts must remain ignored by git');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// 7. Package Allowlist Tightness & Least-Privilege GitHub Actions CI
// ---------------------------------------------------------------------------

test('package.json declares tight "files" allowlist and .github/workflows/ci.yml uses least-privilege read-only permissions', () => {
  const pkg = readJson('package.json');
  assert.ok(Array.isArray(pkg.files) && pkg.files.length > 0, 'package.json must declare a non-empty "files" allowlist');

  for (const requiredEntry of [
    'INSTALL.md',
    'crew-persona.json',
    'lib/',
    'scripts/install-all.js',
    'assets/*.svg',
    'hooks/',
    'skills/',
    'agents/',
  ]) {
    assert.ok(pkg.files.includes(requiredEntry), `package.json "files" missing required entry: ${requiredEntry}`);
  }

  // Ensure forbidden/bloat paths are NOT present or broadly matched by package.json "files"
  const forbiddenEntries = [
    'test/',
    'test',
    '.maestro/',
    '.maestro',
    '.measureup.json',
    '.neckbeard.json',
    '.github/workflows/',
    '.github/',
    '.crew/',
    '.crew/flashmob/',
    'assets/',
    'assets/*.png',
    'assets/icons/',
    'favicon.ico',
    'SPEC.md',
    'CLAUDE.md',
    'scripts/',
    'scripts/build-assets.js',
    '.crew/graph.json',
    '.propellerhead-graph/',
    'rustygraphify-out/',
    '.sloptimize/',
  ];
  for (const forbidden of forbiddenEntries) {
    assert.equal(
      pkg.files.includes(forbidden),
      false,
      `package.json "files" must omit forbidden/bloat entry: ${forbidden}`
    );
  }
  assert.equal(
    pkg.files.some((entry) => /\.png$/i.test(entry) || entry.includes('assets/icons')),
    false,
    'package.json "files" must not include raw PNGs or assets/icons/'
  );

  // Verify .github/workflows/ci.yml declares top-level contents: read and zero write permissions
  const ciYaml = readText('.github/workflows/ci.yml').replace(/\r\n/g, '\n');
  assert.match(
    ciYaml,
    /^permissions:\n\s+contents:\s*read\b/m,
    '.github/workflows/ci.yml must declare top-level permissions: contents: read'
  );
  assert.equal(
    /:\s*write\b|\bwrite-all\b/i.test(ciYaml),
    false,
    '.github/workflows/ci.yml must not request any write permissions'
  );
  assert.ok(ciYaml.includes('persist-credentials: false'), '.github/workflows/ci.yml must set persist-credentials: false');
  assert.ok(ciYaml.includes('npm test'), '.github/workflows/ci.yml must run npm test');
  assert.ok(ciYaml.includes('npm pack --dry-run --json'), '.github/workflows/ci.yml must verify npm pack --dry-run --json');
});
