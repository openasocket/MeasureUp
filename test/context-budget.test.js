'use strict';

// MeasureUp & Crew Universe Context-Cost, Standby-Zero & Tooling Safety Guardrails.
// Automatically enforced on `npm test` to prevent context bloat, standby leaks,
// path traversal in persona tooling discovery, unsafe shell execution, unhardened
// Chrome/CDP launches, and hardcoded local home directory prefixes.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync, spawnSync } = require('node:child_process');

const ROOT = path.resolve(__dirname, '..');
const ROOT_REAL = fs.realpathSync(ROOT);

const MAX_SKILL_DESCRIPTION_BYTES = 140;
const MAX_CONTEXT_FILE_BYTES = 24 * 1024; // 24576 bytes (24 KiB)
const MAX_INLINE_DATA_FENCE_BYTES = 2048;
const MAX_SINGLE_LINE_BYTES = 2048;

const EMBEDDED_DATASET_BLOB_RE =
  /(?:"input_cost_per_token"|"output_cost_per_token"|"litellm_provider"|"max_input_tokens"|"pricePerUnit"|"beginRange"|"endRange"|"offerTermCode"|data:application\/(?:json|octet-stream);base64,)/i;

const CHROME_CDP_LAUNCHER_RE =
  /(?:--remote-debugging-port\b|\bgoogle-chrome\b|\bchromium(?:-browser)?\b|Google Chrome\.app|\bchrome\.exe\b|puppeteer\.launch\s*\(|chromium\.launch\s*\(|\bcdp\b)/i;

function listFilesRecursive(dir) {
  if (!fs.existsSync(dir)) return [];
  const results = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      results.push(...listFilesRecursive(full));
    } else {
      results.push(full);
    }
  }
  return results.sort();
}

function parseFrontmatter(markdown, relPath) {
  const match = markdown.match(/^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/);
  assert.ok(match, `${relPath} is missing YAML frontmatter`);
  return match[1];
}

function extractSingleLineDescription(frontmatter, relPath) {
  const lines = frontmatter.split(/\r?\n/);
  const idx = lines.findIndex((line) => /^description\s*:/.test(line));
  assert.ok(idx >= 0, `${relPath} frontmatter missing description field`);

  const rawValue = lines[idx].replace(/^description\s*:\s*/, '');
  assert.ok(
    rawValue.length > 0 && !/^[|>][+-]?$/.test(rawValue.trim()),
    `${relPath} description must be single-line (no YAML block scalar)`
  );

  // Guard against folded/indented multi-line YAML continuation on the next line
  if (idx + 1 < lines.length) {
    assert.equal(
      /^[ \t]+\S/.test(lines[idx + 1]),
      false,
      `${relPath} description must not span multiple lines`
    );
  }

  let value = rawValue.trim();
  if (
    (value.startsWith('"') && value.endsWith('"') && value.length >= 2) ||
    (value.startsWith("'") && value.endsWith("'") && value.length >= 2)
  ) {
    value = value.slice(1, -1);
  }
  assert.ok(value.length > 0, `${relPath} description must not be empty`);
  return value;
}

function assertNoSymlinkSegments(baseDir, relPath) {
  const segments = relPath.split('/').filter(Boolean);
  let cursor = baseDir;
  for (const seg of segments) {
    cursor = path.join(cursor, seg);
    const stat = fs.lstatSync(cursor);
    assert.equal(
      stat.isSymbolicLink(),
      false,
      `Symlink forbidden in repo path segment: ${path.relative(baseDir, cursor)}`
    );
  }
  return cursor;
}

function makeCleanStandbyEnv(tmpHome) {
  const env = {
    ...process.env,
    HOME: tmpHome,
    USERPROFILE: tmpHome,
    CREW_CONFIG_DIR: path.join(tmpHome, '.config', 'crew'),
    MEASUREUP_STATE_DIR: path.join(tmpHome, 'state'),
  };
  for (const key of [
    'CREW_ACTIVE_PERSONA',
    'CREW_SOLO_PERSONA',
    'CREW_ENABLED',
    'CREW_EAGER_LOAD',
    'CREW_SESSION_STATE_DIR',
    'MEASUREUP_LEVEL',
    'MEASUREUP_AUTO_ACTIVATE',
    'MEASUREUP_GUARD',
    'MEASUREUP_SUBAGENTS',
  ]) {
    delete env[key];
  }
  return env;
}

function runHookRaw(scriptName, payload, env) {
  const scriptPath = path.join(ROOT, 'hooks', scriptName);
  const res = spawnSync(process.execPath, [scriptPath], {
    input: JSON.stringify(payload),
    encoding: 'utf8',
    env,
    timeout: 8000,
    shell: false,
  });
  assert.equal(res.status, 0, `${scriptName} exited ${res.status}: ${res.stderr}`);
  return res.stdout || '';
}

function checkChromeLauncherGuard(content, relPath) {
  if (!CHROME_CDP_LAUNCHER_RE.test(content)) return { matched: false, ok: true };
  const hasMockKeychain = content.includes('--use-mock-keychain');
  const hasBasicPasswordStore = content.includes('--password-store=basic');
  return {
    matched: true,
    ok: hasMockKeychain && hasBasicPasswordStore,
    missing: [
      ...(hasMockKeychain ? [] : ['--use-mock-keychain']),
      ...(hasBasicPasswordStore ? [] : ['--password-store=basic']),
    ],
    relPath,
  };
}

// ---------------------------------------------------------------------------
// 1. Skill frontmatter budget & explicit-only invocation guardrails
// ---------------------------------------------------------------------------

test('Guardrail 1: every skills/*/SKILL.md has single-line description <= 140B, disable-model-invocation: true, and openai.yaml policy', () => {
  const skillsRoot = path.join(ROOT, 'skills');
  const skillDirs = fs
    .readdirSync(skillsRoot, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)
    .sort();

  assert.ok(skillDirs.length >= 6, `Expected at least 6 skills under skills/, found ${skillDirs.length}`);

  for (const skillName of skillDirs) {
    const skillRel = path.join('skills', skillName, 'SKILL.md');
    const skillPath = path.join(ROOT, skillRel);
    assert.equal(fs.existsSync(skillPath), true, `Missing ${skillRel}`);
    assert.equal(fs.lstatSync(skillPath).isSymbolicLink(), false, `${skillRel} must not be a symlink`);

    const content = fs.readFileSync(skillPath, 'utf8');
    const fm = parseFrontmatter(content, skillRel);
    const description = extractSingleLineDescription(fm, skillRel);
    const descBytes = Buffer.byteLength(description, 'utf8');
    assert.ok(
      descBytes <= MAX_SKILL_DESCRIPTION_BYTES,
      `${skillRel} description is ${descBytes} UTF-8 bytes (limit ${MAX_SKILL_DESCRIPTION_BYTES})`
    );

    assert.match(
      fm,
      /^disable-model-invocation:\s*true\s*$/m,
      `${skillRel} must declare disable-model-invocation: true`
    );

    const openaiYamlRel = path.join('skills', skillName, 'agents', 'openai.yaml');
    const openaiYamlPath = path.join(ROOT, openaiYamlRel);
    assert.equal(fs.existsSync(openaiYamlPath), true, `Missing sibling ${openaiYamlRel}`);
    assert.equal(fs.lstatSync(openaiYamlPath).isSymbolicLink(), false, `${openaiYamlRel} must not be a symlink`);

    const yamlContent = fs.readFileSync(openaiYamlPath, 'utf8');
    assert.match(
      yamlContent,
      /^policy:\s*\r?\n[ \t]+allow_implicit_invocation:\s*false\s*$/m,
      `${openaiYamlRel} must declare policy.allow_implicit_invocation: false`
    );
  }
});

// ---------------------------------------------------------------------------
// 2. Hard 24 KiB file-size cap & zero embedded dataset blobs
// ---------------------------------------------------------------------------

test('Guardrail 2: zero files under skills/, agents/, rules/, or AGENTS.md exceed 24576 bytes or embed raw dataset blobs', () => {
  const targets = [
    ...listFilesRecursive(path.join(ROOT, 'skills')),
    ...listFilesRecursive(path.join(ROOT, 'agents')),
    ...listFilesRecursive(path.join(ROOT, 'rules')),
    path.join(ROOT, 'AGENTS.md'),
  ];

  assert.ok(targets.length > 0, 'Expected context-budget files to exist');

  for (const fullPath of targets) {
    const rel = path.relative(ROOT, fullPath);
    const lstat = fs.lstatSync(fullPath);
    assert.equal(lstat.isSymbolicLink(), false, `${rel} must not be a symlink`);
    assert.ok(
      lstat.size <= MAX_CONTEXT_FILE_BYTES,
      `${rel} is ${lstat.size} bytes, exceeding hard ${MAX_CONTEXT_FILE_BYTES}B (24 KiB) context budget`
    );

    const text = fs.readFileSync(fullPath, 'utf8');
    assert.equal(
      EMBEDDED_DATASET_BLOB_RE.test(text),
      false,
      `${rel} appears to embed a raw pricing/dataset blob (must stay external under $CREW_CONFIG_DIR/datasets/)`
    );

    for (const line of text.split(/\r?\n/)) {
      const lineBytes = Buffer.byteLength(line, 'utf8');
      assert.ok(
        lineBytes <= MAX_SINGLE_LINE_BYTES,
        `${rel} contains an oversized single line (${lineBytes}B > ${MAX_SINGLE_LINE_BYTES}B), indicative of an embedded blob`
      );
    }

    const fenceRe = /```(?:json|csv|tsv|ya?ml)[^\n]*\r?\n([\s\S]*?)```/gi;
    let fenceMatch;
    while ((fenceMatch = fenceRe.exec(text)) !== null) {
      const blockBytes = Buffer.byteLength(fenceMatch[1], 'utf8');
      assert.ok(
        blockBytes <= MAX_INLINE_DATA_FENCE_BYTES,
        `${rel} contains an inline data code fence of ${blockBytes}B (> ${MAX_INLINE_DATA_FENCE_BYTES}B cap)`
      );
    }
  }
});

// ---------------------------------------------------------------------------
// 3. hooks/tooling.js presence & strict 0-byte standby hook emission
// ---------------------------------------------------------------------------

test('Guardrail 3: hooks/tooling.js exists and session-start/subagent-start/prompt emit literally 0 bytes on standby', () => {
  const toolingPath = path.join(ROOT, 'hooks', 'tooling.js');
  assert.equal(fs.existsSync(toolingPath), true, 'hooks/tooling.js must exist');
  assert.equal(fs.lstatSync(toolingPath).isSymbolicLink(), false, 'hooks/tooling.js must not be a symlink');

  const toolingMod = require('../hooks/tooling');
  assert.equal(typeof toolingMod.resolveToolingState, 'function');
  assert.equal(typeof toolingMod.formatToolingDirective, 'function');

  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'mu-ctx-standby-'));
  try {
    const env = makeCleanStandbyEnv(tmpHome);
    const sid = 'ctx-budget-standby-1';

    const sessionOut = runHookRaw('session-start.js', { session_id: sid, cwd: tmpHome, source: 'startup' }, env);
    assert.equal(
      Buffer.byteLength(sessionOut, 'utf8'),
      0,
      `hooks/session-start.js must emit 0 bytes on standby, got ${Buffer.byteLength(sessionOut, 'utf8')} bytes`
    );

    const subagentGenericOut = runHookRaw('subagent-start.js', { session_id: sid, cwd: tmpHome }, env);
    assert.equal(
      Buffer.byteLength(subagentGenericOut, 'utf8'),
      0,
      `hooks/subagent-start.js (generic) must emit 0 bytes on standby, got ${Buffer.byteLength(subagentGenericOut, 'utf8')} bytes`
    );

    const subagentExploreOut = runHookRaw(
      'subagent-start.js',
      { session_id: sid, cwd: tmpHome, agent_type: 'Explore' },
      env
    );
    assert.equal(
      Buffer.byteLength(subagentExploreOut, 'utf8'),
      0,
      `hooks/subagent-start.js (Explore) must emit 0 bytes on standby, got ${Buffer.byteLength(subagentExploreOut, 'utf8')} bytes`
    );

    const promptOrdinaryOut = runHookRaw(
      'prompt.js',
      { session_id: sid, cwd: tmpHome, prompt: 'check funnel conversion metrics and compute experiment power' },
      env
    );
    assert.equal(
      Buffer.byteLength(promptOrdinaryOut, 'utf8'),
      0,
      `hooks/prompt.js must emit 0 bytes on standby ordinary prompt, got ${Buffer.byteLength(promptOrdinaryOut, 'utf8')} bytes`
    );
  } finally {
    fs.rmSync(tmpHome, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// 4. crew-persona.json "tooling" repo-relative non-symlink path validation
// ---------------------------------------------------------------------------

test('Guardrail 4: crew-persona.json "tooling" paths are repo-relative, resolve inside repo without symlinks or .., and exist', () => {
  const personaPath = path.join(ROOT, 'crew-persona.json');
  const manifest = JSON.parse(fs.readFileSync(personaPath, 'utf8'));
  assert.ok(manifest && typeof manifest.tooling === 'object' && !Array.isArray(manifest.tooling));
  assert.equal(manifest.tooling.schemaVersion, 1);

  const fileFields = ['engine', 'trackAuditor', 'toolInstaller'];
  const dirFields = ['connectorsDir'];

  for (const field of [...fileFields, ...dirFields]) {
    const val = manifest.tooling[field];
    assert.equal(typeof val, 'string', `tooling.${field} must be a string`);
    assert.ok(val.length > 0, `tooling.${field} must be non-empty`);
    assert.equal(/[\r\n\0]/.test(val), false, `tooling.${field} must not contain control characters`);
    assert.equal(val.includes('://'), false, `tooling.${field} must not be a URL`);
    assert.equal(path.isAbsolute(val), false, `tooling.${field} must be relative (got "${val}")`);
    assert.equal(/^[\\/]/.test(val), false, `tooling.${field} must not have a leading slash`);
    assert.equal(/^[A-Za-z]:/.test(val), false, `tooling.${field} must not contain a Windows drive prefix`);
    assert.equal(val.includes('\\'), false, `tooling.${field} must use POSIX forward slashes`);

    const segments = val.split('/');
    assert.equal(
      segments.some((seg) => seg === '' || seg === '.' || seg === '..'),
      false,
      `tooling.${field} must not contain traversal or empty segments (got "${val}")`
    );

    const resolved = path.resolve(ROOT, val);
    const relFromRoot = path.relative(ROOT, resolved);
    assert.ok(
      relFromRoot && !relFromRoot.startsWith('..') && !path.isAbsolute(relFromRoot),
      `tooling.${field} escapes repository root`
    );

    const checkedPath = assertNoSymlinkSegments(ROOT, val);
    const realTarget = fs.realpathSync(checkedPath);
    const relFromRealRoot = path.relative(ROOT_REAL, realTarget);
    assert.ok(
      relFromRealRoot && !relFromRealRoot.startsWith('..') && !path.isAbsolute(relFromRealRoot),
      `tooling.${field} realpath escapes repository root`
    );

    const stat = fs.statSync(checkedPath);
    if (fileFields.includes(field)) {
      assert.equal(stat.isFile(), true, `tooling.${field} ("${val}") must exist as a regular file`);
    } else {
      assert.equal(stat.isDirectory(), true, `tooling.${field} ("${val}") must exist as a directory`);
    }
  }

  for (const listField of ['datasets', 'foundryBuiltins']) {
    const list = manifest.tooling[listField];
    assert.ok(Array.isArray(list) && list.length > 0, `tooling.${listField} must be a non-empty array`);
    for (const item of list) {
      assert.equal(typeof item, 'string', `tooling.${listField} entries must be strings`);
      assert.match(item, /^[A-Za-z0-9][A-Za-z0-9._-]*$/, `tooling.${listField} entry "${item}" must be a clean identifier`);
    }
  }
});

// ---------------------------------------------------------------------------
// 5. scripts/install-tools.js shell:false enforcement & env var scrubbing
// ---------------------------------------------------------------------------

test('Guardrail 5: scripts/install-tools.js enforces shell:false (zero shell:true or remote pipe-to-shell) and scrubs dangerous env vars', () => {
  const installerPath = path.join(ROOT, 'scripts', 'install-tools.js');
  const source = fs.readFileSync(installerPath, 'utf8');

  // Zero shell: true or string shell options
  assert.equal(/\bshell\s*:\s*(?:true|['"`])/.test(source), false, 'scripts/install-tools.js must never set shell: true or a shell binary');

  // Zero exec / execSync string shell runners
  assert.equal(/\bexec(?:Sync)?\s*\(/.test(source), false, 'scripts/install-tools.js must not invoke exec()/execSync()');

  // Zero curl|sh, wget|sh, irm|iex remote pipe patterns
  assert.equal(
    /\b(?:curl|wget)\b[^;\n]*\|\s*(?:ba|z|da|k|a)?sh\b/i.test(source),
    false,
    'scripts/install-tools.js must never contain curl|sh or wget|sh remote pipes'
  );
  assert.equal(
    /\b(?:irm|iwr|Invoke-RestMethod|Invoke-WebRequest)\b[^;\n]*\|\s*(?:iex|Invoke-Expression)\b/i.test(source),
    false,
    'scripts/install-tools.js must never contain PowerShell remote pipe-to-iex'
  );

  // Every spawn call must explicitly specify shell: false
  const spawnMatches = [...source.matchAll(/\b(?:spawnSync|spawnFn)\s*\([\s\S]{0,400}?\)/g)];
  assert.ok(spawnMatches.length >= 2, 'Expected spawn invocations in scripts/install-tools.js');
  for (const m of spawnMatches) {
    assert.match(m[0], /\bshell\s*:\s*false\b/, `Spawn call missing explicit shell: false:\n${m[0]}`);
  }

  // Runtime verification of exported scrubbing and spawn validation
  const installTools = require('../scripts/install-tools');
  const requiredScrubKeys = [
    'NODE_OPTIONS',
    'LD_PRELOAD',
    'LD_LIBRARY_PATH',
    'DYLD_INSERT_LIBRARIES',
    'DYLD_LIBRARY_PATH',
    'BASH_ENV',
    'ENV',
    'PROMPT_COMMAND',
    'GIT_SSH_COMMAND',
    'GIT_EXEC_PATH',
  ];
  for (const key of requiredScrubKeys) {
    assert.equal(
      installTools.SCRUBBED_ENV_KEYS.has(key),
      true,
      `SCRUBBED_ENV_KEYS must include ${key}`
    );
  }

  const poisonedEnv = {
    PATH: '/usr/bin:/bin',
    HOME: '/tmp/measureup-safe-home',
    NODE_OPTIONS: '--require /tmp/evil.js',
    node_options: '--inspect',
    LD_PRELOAD: '/tmp/evil.so',
    ld_library_path: '/tmp/evil-lib',
    DYLD_INSERT_LIBRARIES: '/tmp/evil.dylib',
    DYLD_LIBRARY_PATH: '/tmp/evil-dyld',
    BASH_ENV: '/tmp/evil.sh',
    ENV: '/tmp/evil-sh.sh',
    PROMPT_COMMAND: 'id',
    GIT_SSH_COMMAND: 'evil',
    GIT_EXEC_PATH: '/tmp/evil-git',
  };
  const scrubbed = installTools.scrubChildEnv(poisonedEnv);
  assert.equal(scrubbed.PATH, '/usr/bin:/bin');
  assert.equal(scrubbed.HOME, '/tmp/measureup-safe-home');
  for (const key of Object.keys(scrubbed)) {
    assert.equal(
      installTools.SCRUBBED_ENV_KEYS.has(key.toUpperCase()),
      false,
      `scrubChildEnv leaked dangerous env key: ${key}`
    );
  }

  const validSpec = installTools.validateSafeSpawnSpec(process.execPath, ['--version']);
  assert.equal(validSpec.ok, true);
  assert.equal(validSpec.shell, false);

  const unsafeControlSpec = installTools.validateSafeSpawnSpec('brew\nrm -rf /', ['install', 'jq']);
  assert.equal(unsafeControlSpec.ok, false);

  const unsafePs1Spec = installTools.validateSafeSpawnSpec('C:\\tools\\duckdb.ps1', ['--version']);
  assert.equal(unsafePs1Spec.ok, false);

  const unsafeCmdSpec = installTools.validateSafeSpawnSpec('C:\\tools\\uv.cmd', ['pip', 'install', 'scipy&calc']);
  assert.equal(unsafeCmdSpec.ok, false);
});

// ---------------------------------------------------------------------------
// 6. Chrome/CDP launcher hardening guardrail across runtime directories
// ---------------------------------------------------------------------------

test('Guardrail 6: any Chrome/CDP launcher reference in scripts/, engine/, hooks/, or connectors/ includes --use-mock-keychain and --password-store=basic', () => {
  const dirs = ['scripts', 'engine', 'hooks', 'connectors'];
  const scanned = [];

  for (const dirName of dirs) {
    const fullDir = path.join(ROOT, dirName);
    for (const filePath of listFilesRecursive(fullDir)) {
      if (!/\.(?:c?js|mjs|sh|json)$/i.test(filePath)) continue;
      const rel = path.relative(ROOT, filePath);
      const content = fs.readFileSync(filePath, 'utf8');
      scanned.push(rel);
      const check = checkChromeLauncherGuard(content, rel);
      if (check.matched) {
        assert.equal(
          check.ok,
          true,
          `${rel} references Chrome/CDP launcher without required keychain hardening flags: ${check.missing.join(', ')}`
        );
      }
    }
  }

  assert.ok(scanned.length > 0, 'Expected runtime files to be scanned across scripts/, engine/, hooks/, connectors/');

  // Prove the detector is non-vacuous against synthetic positive and negative fixtures
  const badLauncher = checkChromeLauncherGuard(
    'spawn("google-chrome", ["--headless", "--remote-debugging-port=9222"])',
    'synthetic-bad.js'
  );
  assert.equal(badLauncher.matched, true);
  assert.equal(badLauncher.ok, false);
  assert.deepEqual(badLauncher.missing, ['--use-mock-keychain', '--password-store=basic']);

  const goodLauncher = checkChromeLauncherGuard(
    'spawn("chromium", ["--headless", "--remote-debugging-port=9222", "--use-mock-keychain", "--password-store=basic"])',
    'synthetic-good.js'
  );
  assert.equal(goodLauncher.matched, true);
  assert.equal(goodLauncher.ok, true);
});

// ---------------------------------------------------------------------------
// 7. Zero hardcoded local home directory prefixes across tracked files
// ---------------------------------------------------------------------------

test('Guardrail 7: zero hardcoded local home directory prefixes across tracked .js, .md, .json, .yaml, and .mdc files', () => {
  const tracked = execFileSync('git', ['ls-files'], { cwd: ROOT, encoding: 'utf8' })
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean);

  assert.ok(tracked.length > 0, 'git ls-files returned no tracked files');

  // Build home-prefix patterns dynamically so this guardrail file itself never embeds a literal prefix.
  const macPrefix = '/' + 'Us' + 'ers/';
  const linuxPrefix = '/' + 'ho' + 'me/';
  const rootPrefix = '/' + 'ro' + 'ot/';
  const winPrefix = '[A-Za-z]:[\\\\/]' + 'Us' + 'ers[\\\\/]';
  const workspaceLeak = 'dev-' + 'shit';

  // Concrete local home path (blocks any real username segment; allows ellipsis "..." placeholders in playbooks)
  const concreteHomeRe = new RegExp(
    `(?:${macPrefix}|${linuxPrefix}|${rootPrefix}|${winPrefix})(?!\\.\\.\\.)[A-Za-z0-9._-]+|${workspaceLeak}`,
    'i'
  );
  // Strict prefix pattern for non-playbook product, doc, config, and test files
  const strictHomeRe = new RegExp(
    `${macPrefix}|${linuxPrefix}|${winPrefix}|${workspaceLeak}`,
    'i'
  );

  let scannedCount = 0;
  for (const rel of tracked) {
    if (!/\.(?:c?js|mjs|md|json|ya?ml|mdc)$/i.test(rel)) continue;
    const fullPath = path.join(ROOT, rel);
    if (!fs.existsSync(fullPath)) continue;

    scannedCount += 1;
    const text = fs.readFileSync(fullPath, 'utf8');
    assert.equal(
      concreteHomeRe.test(text),
      false,
      `Hardcoded local home directory path found in tracked file: ${rel}`
    );
    if (!rel.startsWith('.maestro/playbooks/')) {
      assert.equal(
        strictHomeRe.test(text),
        false,
        `Local home directory prefix pattern found in tracked file: ${rel}`
      );
    }
  }

  assert.ok(scannedCount > 20, `Expected >20 tracked files scanned, got ${scannedCount}`);
});

// ---------------------------------------------------------------------------
// 8. CrewFlashMob v0.8.8 turn-cap floor & zero soft tool-call caps guardrail
// ---------------------------------------------------------------------------

const CREWFLASHMOB_PRIMARY_TURN_FLOOR = 500;
const CREWFLASHMOB_READONLY_TURN_FLOOR = 350;

const SOFT_TOOL_CALL_CAP_RE =
  /(?:at\s+most|no\s+more\s+than|maximum\s+of|cap(?:ped)?\s+at|limit(?:ed)?\s+to)\s+\d+\s+(?:tool[\s-]*calls?|agent[\s-]*turns?|turns?)\b/i;

function checkAgentTurnCap(markdown, relPath) {
  const fm = parseFrontmatter(markdown, relPath);
  const matches = [...fm.matchAll(/^[ \t]*(maxTurns|max_turns)\s*:\s*([^\r\n#]+)/gm)];
  if (matches.length === 0) {
    return {
      ok: false,
      relPath,
      reason: `${relPath} frontmatter missing maxTurns / max_turns`,
    };
  }

  const isReadOnlyAgent = /^permissionMode\s*:\s*plan\s*$/m.test(fm);
  const requiredFloor = isReadOnlyAgent
    ? CREWFLASHMOB_READONLY_TURN_FLOOR
    : CREWFLASHMOB_PRIMARY_TURN_FLOOR;

  const parsedValues = [];
  for (const match of matches) {
    const raw = match[2].trim();
    if (!/^\d+$/.test(raw)) {
      return {
        ok: false,
        relPath,
        reason: `${relPath} has non-integer ${match[1]} value: "${raw}"`,
      };
    }
    const value = Number.parseInt(raw, 10);
    parsedValues.push({ key: match[1], value });
    if (value < requiredFloor) {
      return {
        ok: false,
        relPath,
        value,
        requiredFloor,
        reason: `${relPath} ${match[1]}=${value} is below CrewFlashMob v0.8.8 floor (${requiredFloor})`,
      };
    }
  }

  return {
    ok: true,
    relPath,
    requiredFloor,
    values: parsedValues,
  };
}

test('Guardrail 8: agents/*.md turn caps meet CrewFlashMob v0.8.8 floors (>= 500 primary/worker, >= 350 read-only auditor/verifier/reviewer) and zero soft tool-call caps exist', () => {
  const agentFiles = listFilesRecursive(path.join(ROOT, 'agents')).filter((f) => f.endsWith('.md'));
  assert.ok(agentFiles.length >= 2, `Expected at least 2 agent definitions under agents/, found ${agentFiles.length}`);

  for (const fullPath of agentFiles) {
    const rel = path.relative(ROOT, fullPath);
    assert.equal(fs.lstatSync(fullPath).isSymbolicLink(), false, `${rel} must not be a symlink`);
    const content = fs.readFileSync(fullPath, 'utf8');
    const result = checkAgentTurnCap(content, rel);
    assert.equal(result.ok, true, result.reason);
  }

  const briefTargets = [
    ...agentFiles,
    ...listFilesRecursive(path.join(ROOT, 'skills')).filter((f) => f.endsWith('.md')),
    ...listFilesRecursive(path.join(ROOT, 'rules')).filter((f) => /\.(?:md|mdc)$/i.test(f)),
    path.join(ROOT, 'AGENTS.md'),
  ];
  for (const fullPath of briefTargets) {
    const rel = path.relative(ROOT, fullPath);
    const content = fs.readFileSync(fullPath, 'utf8');
    const softCapMatch = content.match(SOFT_TOOL_CALL_CAP_RE);
    assert.equal(
      softCapMatch,
      null,
      `${rel} contains a forbidden soft tool-call/turn cap: "${softCapMatch ? softCapMatch[0] : ''}"`
    );
  }

  // Prove detectors are non-vacuous against synthetic fixtures
  const lowPrimary = checkAgentTurnCap('---\nname: measureup\nmaxTurns: 350\n---\n', 'agents/measureup.md');
  assert.equal(lowPrimary.ok, false);
  assert.equal(lowPrimary.requiredFloor, CREWFLASHMOB_PRIMARY_TURN_FLOOR);

  const okPrimary = checkAgentTurnCap('---\nname: measureup\nmaxTurns: 500\n---\n', 'agents/measureup.md');
  assert.equal(okPrimary.ok, true);
  assert.equal(okPrimary.requiredFloor, CREWFLASHMOB_PRIMARY_TURN_FLOOR);

  const lowAuditor = checkAgentTurnCap(
    '---\nname: measureup-auditor\npermissionMode: plan\nmax_turns: 250\n---\n',
    'agents/measureup-auditor.md'
  );
  assert.equal(lowAuditor.ok, false);
  assert.equal(lowAuditor.requiredFloor, CREWFLASHMOB_READONLY_TURN_FLOOR);

  const lowVerifier = checkAgentTurnCap(
    '---\nname: measureup-verifier\npermissionMode: plan\nmaxTurns: 349\n---\n',
    'agents/measureup-verifier.md'
  );
  assert.equal(lowVerifier.ok, false);
  assert.equal(lowVerifier.requiredFloor, CREWFLASHMOB_READONLY_TURN_FLOOR);

  const okVerifier = checkAgentTurnCap(
    '---\nname: measureup-verifier\npermissionMode: plan\nmaxTurns: 350\n---\n',
    'agents/measureup-verifier.md'
  );
  assert.equal(okVerifier.ok, true);

  const okAuditorHardMax = checkAgentTurnCap(
    '---\nname: measureup-auditor\npermissionMode: plan\nmaxTurns: 500\n---\n',
    'agents/measureup-auditor.md'
  );
  assert.equal(okAuditorHardMax.ok, true);

  assert.equal(SOFT_TOOL_CALL_CAP_RE.test('Keep audits fast: use at most 20 tool calls.'), true);
});
