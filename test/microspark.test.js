'use strict';

// Dedicated regression test suite for MeasureUp's standalone zero-bloat Micro-Spark hook.
// Guards:
//   (a) Gate & zero-bloat skip conditions (CREW_MICROSPARK, CREW_MICROSPARK_STANDALONE, microspark.json)
//   (b) MeasureUp standalone triggers (WHEN to use)
//   (c) SPARK_HYPOTHESIS | wire format, 1 zero-tool assumption check & toggle command (HOW to use)
//   (d) Wave 1 & 2 eligibility (W1/2)
//   (e) SKILL.md byte budget, disable-model-invocation: true, description <= 140 B & standby 0-byte emission

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const ROOT = path.resolve(__dirname, '..');

const MAX_MICROSPARK_BULLET_BYTES = 480;
const MAX_SKILL_DESCRIPTION_BYTES = 140;
const MAX_MEASUREUP_SKILL_BYTES = 4608;
const MAX_CONTEXT_FILE_BYTES = 24 * 1024;
const MAX_SESSION_START_TOKENS = 1100;

function readText(relPath) {
  return fs.readFileSync(path.join(ROOT, relPath), 'utf8').replace(/\r\n/g, '\n');
}

function parseFrontmatter(markdown, relPath) {
  const match = markdown.match(/^---\n([\s\S]*?)\n---(?:\n|$)/);
  assert.ok(match, `${relPath} is missing YAML frontmatter`);
  return match[1];
}

function extractSingleLineDescription(frontmatter, relPath) {
  const lines = frontmatter.split('\n');
  const idx = lines.findIndex((line) => /^description\s*:/.test(line));
  assert.ok(idx >= 0, `${relPath} frontmatter missing description field`);
  const raw = lines[idx].replace(/^description\s*:\s*/, '');
  assert.ok(
    raw.length > 0 && !/^[|>][+-]?$/.test(raw.trim()),
    `${relPath} description must be single-line`
  );
  if (idx + 1 < lines.length) {
    assert.equal(
      /^[ \t]+\S/.test(lines[idx + 1]),
      false,
      `${relPath} description must not wrap onto subsequent lines`
    );
  }
  let value = raw.trim();
  if (
    (value.startsWith('"') && value.endsWith('"') && value.length >= 2) ||
    (value.startsWith("'") && value.endsWith("'") && value.length >= 2)
  ) {
    value = value.slice(1, -1);
  }
  assert.ok(value.length > 0, `${relPath} description must not be empty`);
  return value;
}

function extractMicroSparkBullet(markdown) {
  return markdown.split('\n').find((line) => line.startsWith('- **Micro-Spark:**')) || null;
}

function validateMicroSparkBullet(bulletLine) {
  const errors = [];
  if (typeof bulletLine !== 'string' || !bulletLine.startsWith('- **Micro-Spark:**')) {
    return { ok: false, errors: ['Missing - **Micro-Spark:** bullet line'] };
  }

  const bytes = Buffer.byteLength(bulletLine, 'utf8');
  if (bytes > MAX_MICROSPARK_BULLET_BYTES) {
    errors.push(`Micro-Spark bullet is ${bytes} UTF-8 bytes (> ${MAX_MICROSPARK_BULLET_BYTES} B cap)`);
  }

  // (a) Gate & zero-bloat skip conditions
  const gateAndSkipChecks = [
    ['CREW_MICROSPARK!=off/0/false', 'missing CREW_MICROSPARK gate'],
    ['CREW_MICROSPARK_STANDALONE!=0/false', 'missing CREW_MICROSPARK_STANDALONE gate'],
    ['$CREW_CONFIG_DIR/microspark.json', 'missing microspark.json config gate'],
    ['skip 0-tok off/trivial/absent', 'missing 0-token zero-bloat skip rule (off/trivial/absent)'],
  ];

  // (b) MeasureUp standalone triggers (WHEN to use)
  const triggerChecks = [
    ['When:', 'missing When: trigger clause'],
    ['experiment design', 'missing trigger: experiment design'],
    ['telemetry/KPI framing', 'missing trigger: telemetry/KPI framing'],
    ['A/B hypothesis testing', 'missing trigger: A/B hypothesis testing'],
  ];

  // (c) SPARK_HYPOTHESIS | wire format & toggle command (HOW to use)
  const howAndFormatChecks = [
    ['How:', 'missing How: execution clause'],
    ['1 zero-tool check', 'missing 1 zero-tool assumption check'],
    ['1-day falsifiable experiment/leading metric?', 'missing MeasureUp domain assumption question'],
    ['1-3 `SPARK_HYPOTHESIS | id=SPK-## | breaks=A#|none | target= | hypothesis= | check=` on gap', 'missing exact SPARK_HYPOTHESIS | wire format & bounded 1-3 gap emission'],
    ['crew-flashmob microspark persona-contract|toggle --persona measureup', 'missing persona-contract|toggle CLI command'],
  ];

  // (d) Wave 1 & 2 eligibility
  const waveChecks = [
    ['(W1/2)', 'missing Wave 1 & 2 eligibility marker (W1/2)'],
  ];

  for (const [token, message] of [
    ...gateAndSkipChecks,
    ...triggerChecks,
    ...howAndFormatChecks,
    ...waveChecks,
  ]) {
    if (!bulletLine.includes(token)) {
      errors.push(message);
    }
  }

  if (/\bW[3-9]\b|Wave\s*[3-9]/i.test(bulletLine)) {
    errors.push('Micro-Spark must remain scoped to Wave 1 & 2 (no Wave 3+ scope)');
  }

  return { ok: errors.length === 0, bytes, errors };
}

function validateSkillFrontmatterBudget(markdown, relPath) {
  const errors = [];
  const totalBytes = Buffer.byteLength(markdown, 'utf8');
  if (totalBytes > MAX_MEASUREUP_SKILL_BYTES) {
    errors.push(`${relPath} is ${totalBytes} B (> ${MAX_MEASUREUP_SKILL_BYTES} B tight SKILL.md budget)`);
  }
  if (totalBytes > MAX_CONTEXT_FILE_BYTES) {
    errors.push(`${relPath} is ${totalBytes} B (> ${MAX_CONTEXT_FILE_BYTES} B 24 KiB cap)`);
  }
  const fmMatch = markdown.match(/^---\n([\s\S]*?)\n---(?:\n|$)/);
  if (!fmMatch) {
    errors.push(`${relPath} missing YAML frontmatter`);
    return { ok: false, errors };
  }
  const fm = fmMatch[1];
  if (!/^disable-model-invocation:\s*true\s*$/m.test(fm)) {
    errors.push(`${relPath} missing disable-model-invocation: true`);
  }
  const descLine = fm.split('\n').find((line) => /^description\s*:/.test(line));
  if (!descLine) {
    errors.push(`${relPath} missing description`);
  } else {
    let val = descLine.replace(/^description\s*:\s*/, '').trim();
    if (
      (val.startsWith('"') && val.endsWith('"') && val.length >= 2) ||
      (val.startsWith("'") && val.endsWith("'") && val.length >= 2)
    ) {
      val = val.slice(1, -1);
    }
    const descBytes = Buffer.byteLength(val, 'utf8');
    if (descBytes === 0 || descBytes > MAX_SKILL_DESCRIPTION_BYTES) {
      errors.push(`${relPath} description is ${descBytes} B (must be 1..${MAX_SKILL_DESCRIPTION_BYTES} B)`);
    }
  }
  return { ok: errors.length === 0, totalBytes, errors };
}

function makeCleanEnv(tmpHome, extra = {}) {
  const env = {
    ...process.env,
    HOME: tmpHome,
    USERPROFILE: tmpHome,
    XDG_CONFIG_HOME: path.join(tmpHome, '.config'),
    CREW_CONFIG_DIR: path.join(tmpHome, '.config', 'crew'),
    MEASUREUP_STATE_DIR: path.join(tmpHome, 'state'),
    ...extra,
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
    if (!(key in extra)) delete env[key];
  }
  return env;
}

// ---------------------------------------------------------------------------
// (a) Gate & zero-bloat skip conditions
// ---------------------------------------------------------------------------

test('Micro-Spark (a): gate & zero-bloat skip conditions (CREW_MICROSPARK, CREW_MICROSPARK_STANDALONE, microspark.json) across AGENTS.md & SKILL.md', () => {
  const agents = readText('AGENTS.md');
  const skill = readText('skills/measureup/SKILL.md');
  const skillBody = skill.replace(/^---[\s\S]*?---\s*/, '').trim();
  assert.equal(skillBody, agents.trim(), 'skills/measureup/SKILL.md body must match AGENTS.md verbatim');

  for (const [rel, text] of [
    ['AGENTS.md', agents],
    ['skills/measureup/SKILL.md', skill],
  ]) {
    const sectionMatch = text.match(/## Tooling & Graph Navigation \(Lazy-Load\)\n([\s\S]*?)(?=\n## |\n*$)/);
    assert.ok(sectionMatch, `${rel} missing ## Tooling & Graph Navigation (Lazy-Load) section`);
    const sectionLines = sectionMatch[0].trim().split('\n');
    assert.ok(
      sectionLines.length <= 4,
      `${rel} Tooling & Graph Navigation section has ${sectionLines.length} lines (> 4-line zero-bloat cap)`
    );

    const bullet = extractMicroSparkBullet(sectionMatch[0]);
    assert.ok(bullet, `${rel} missing - **Micro-Spark:** bullet inside Tooling & Graph Navigation section`);

    assert.ok(bullet.includes('CREW_MICROSPARK!=off/0/false'), `${rel} missing CREW_MICROSPARK env gate`);
    assert.ok(
      bullet.includes('CREW_MICROSPARK_STANDALONE!=0/false'),
      `${rel} missing CREW_MICROSPARK_STANDALONE env gate`
    );
    assert.ok(
      bullet.includes('$CREW_CONFIG_DIR/microspark.json'),
      `${rel} missing $CREW_CONFIG_DIR/microspark.json config gate`
    );
    assert.ok(
      bullet.includes('skip 0-tok off/trivial/absent'),
      `${rel} missing explicit 0-token skip rule for off/trivial/absent`
    );
  }
});

// ---------------------------------------------------------------------------
// (b) MeasureUp standalone triggers (WHEN to use) & (d) Wave 1 & 2 eligibility
// ---------------------------------------------------------------------------

test('Micro-Spark (b) & (d): MeasureUp standalone triggers (WHEN to use) and Wave 1 & 2 eligibility', () => {
  for (const rel of ['AGENTS.md', 'skills/measureup/SKILL.md']) {
    const bullet = extractMicroSparkBullet(readText(rel));
    assert.ok(bullet, `${rel} missing - **Micro-Spark:** bullet`);

    const whenMatch = bullet.match(/When:\s*([^.]+)\./);
    assert.ok(whenMatch, `${rel} Micro-Spark bullet missing When: clause`);
    const whenClause = whenMatch[1];

    for (const trigger of ['experiment design', 'telemetry/KPI framing', 'A/B hypothesis testing']) {
      assert.ok(whenClause.includes(trigger), `${rel} Micro-Spark When: clause missing trigger "${trigger}"`);
    }

    assert.ok(whenClause.includes('(W1/2)'), `${rel} Micro-Spark When: clause missing Wave 1 & 2 eligibility (W1/2)`);
    assert.equal(/\bW[3-9]\b|Wave\s*[3-9]/i.test(bullet), false, `${rel} Micro-Spark must not claim Wave 3+`);
  }
});

// ---------------------------------------------------------------------------
// (c) SPARK_HYPOTHESIS | wire format & toggle command (HOW to use)
// ---------------------------------------------------------------------------

test('Micro-Spark (c): SPARK_HYPOTHESIS | wire format, 1 zero-tool check & toggle command (HOW to use)', () => {
  for (const rel of ['AGENTS.md', 'skills/measureup/SKILL.md']) {
    const bullet = extractMicroSparkBullet(readText(rel));
    assert.ok(bullet, `${rel} missing - **Micro-Spark:** bullet`);

    const howMatch = bullet.match(/How:\s*(.+)$/);
    assert.ok(howMatch, `${rel} Micro-Spark bullet missing How: clause`);
    const howClause = howMatch[1];

    assert.ok(howClause.includes('1 zero-tool check'), `${rel} How: clause missing 1 zero-tool check`);
    assert.ok(
      howClause.includes('1-day falsifiable experiment/leading metric?'),
      `${rel} How: clause missing MeasureUp falsifiable experiment / leading metric check`
    );
    assert.ok(howClause.includes('1-3 '), `${rel} How: clause must bound output to 1-3 hypotheses`);
    assert.ok(howClause.includes('on gap'), `${rel} How: clause must gate emission on gap`);

    const expectedWire = 'SPARK_HYPOTHESIS | id=SPK-## | breaks=A#|none | target= | hypothesis= | check=';
    assert.ok(howClause.includes(expectedWire), `${rel} How: clause missing exact wire format: ${expectedWire}`);
    for (const field of ['SPARK_HYPOTHESIS |', 'id=SPK-##', 'breaks=A#|none', 'target=', 'hypothesis=', 'check=']) {
      assert.ok(howClause.includes(field), `${rel} wire format missing field: ${field}`);
    }

    assert.ok(
      bullet.includes('crew-flashmob microspark persona-contract|toggle --persona measureup'),
      `${rel} missing persona-contract|toggle --persona measureup command`
    );
  }
});

// ---------------------------------------------------------------------------
// (e) SKILL.md byte budget, disable-model-invocation: true, description <= 140 B & runtime zero-bloat
// ---------------------------------------------------------------------------

test('Micro-Spark (e): SKILL.md byte budget, disable-model-invocation: true, description <= 140 B, openai.yaml policy & runtime session-start budget', () => {
  const skillRel = 'skills/measureup/SKILL.md';
  const skillContent = readText(skillRel);
  const agentsContent = readText('AGENTS.md');

  // Bullet <= 480 B in both files
  for (const [rel, content] of [
    ['AGENTS.md', agentsContent],
    [skillRel, skillContent],
  ]) {
    const bullet = extractMicroSparkBullet(content);
    const check = validateMicroSparkBullet(bullet);
    assert.equal(check.ok, true, `${rel} failed Micro-Spark contract validation: ${check.errors.join('; ')}`);
    assert.ok(
      check.bytes <= MAX_MICROSPARK_BULLET_BYTES,
      `${rel} Micro-Spark bullet is ${check.bytes} B (> ${MAX_MICROSPARK_BULLET_BYTES} B cap)`
    );
  }

  // SKILL.md tight byte budget + YAML frontmatter guardrails
  const fmCheck = validateSkillFrontmatterBudget(skillContent, skillRel);
  assert.equal(fmCheck.ok, true, `${skillRel} failed budget/frontmatter check: ${fmCheck.errors.join('; ')}`);

  const fm = parseFrontmatter(skillContent, skillRel);
  assert.match(fm, /^disable-model-invocation:\s*true\s*$/m, `${skillRel} must set disable-model-invocation: true`);
  const desc = extractSingleLineDescription(fm, skillRel);
  const descBytes = Buffer.byteLength(desc, 'utf8');
  assert.ok(
    descBytes <= MAX_SKILL_DESCRIPTION_BYTES,
    `${skillRel} description is ${descBytes} UTF-8 bytes (> ${MAX_SKILL_DESCRIPTION_BYTES} B cap)`
  );

  // Sibling openai.yaml explicit-invocation lock
  const openaiYaml = readText('skills/measureup/agents/openai.yaml');
  assert.match(
    openaiYaml,
    /^policy:\n[ \t]+allow_implicit_invocation:\s*false\s*$/m,
    'skills/measureup/agents/openai.yaml must set policy.allow_implicit_invocation: false'
  );

  // Runtime zero-bloat check on hooks/session-start.js:
  // 1) Standby emits literally 0 bytes even when CREW_MICROSPARK env vars are set
  // 2) Active full-level emission stays strictly <= 1,100 estimated tokens
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'mu-microspark-hook-'));
  try {
    const hookPath = path.join(ROOT, 'hooks', 'session-start.js');
    const standbyEnv = makeCleanEnv(tmpHome, {
      CREW_MICROSPARK: 'on',
      CREW_MICROSPARK_STANDALONE: '1',
    });
    const standbyRes = spawnSync(process.execPath, [hookPath], {
      input: JSON.stringify({ session_id: 'ms-standby-1', cwd: tmpHome, source: 'startup' }),
      encoding: 'utf8',
      env: standbyEnv,
      timeout: 8000,
      shell: false,
    });
    assert.equal(standbyRes.status, 0, `standby session-start failed: ${standbyRes.stderr}`);
    assert.equal(
      Buffer.byteLength(standbyRes.stdout || '', 'utf8'),
      0,
      'hooks/session-start.js must emit 0 bytes on standby even with CREW_MICROSPARK env vars set'
    );

    const activeEnv = makeCleanEnv(tmpHome, {
      CREW_ACTIVE_PERSONA: 'measureup',
      MEASUREUP_LEVEL: 'full',
      CREW_MICROSPARK: 'on',
      CREW_MICROSPARK_STANDALONE: '1',
    });
    const activeRes = spawnSync(process.execPath, [hookPath], {
      input: JSON.stringify({ session_id: 'ms-active-1', cwd: tmpHome, source: 'startup' }),
      encoding: 'utf8',
      env: activeEnv,
      timeout: 8000,
      shell: false,
    });
    assert.equal(activeRes.status, 0, `active session-start failed: ${activeRes.stderr}`);
    const activeBytes = Buffer.byteLength(activeRes.stdout || '', 'utf8');
    const approxTokens = Math.ceil(activeBytes / 4);
    assert.ok(activeBytes > 0, 'active session-start should emit context');
    assert.ok(
      approxTokens <= MAX_SESSION_START_TOKENS,
      `active session-start emitted ~${approxTokens} tokens (${activeBytes} B), exceeding ${MAX_SESSION_START_TOKENS}-token cap`
    );
  } finally {
    fs.rmSync(tmpHome, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// Non-vacuous negative fixture checks for validator helpers
// ---------------------------------------------------------------------------

test('Micro-Spark validators reject missing gates, triggers, wire fields, wave scope, toggle CLI, byte bloat, or frontmatter regressions', () => {
  const validBullet = extractMicroSparkBullet(readText('skills/measureup/SKILL.md'));
  assert.equal(validateMicroSparkBullet(validBullet).ok, true);

  // Missing CREW_MICROSPARK_STANDALONE gate
  assert.equal(
    validateMicroSparkBullet(validBullet.replace('CREW_MICROSPARK_STANDALONE!=0/false', 'OTHER!=0')).ok,
    false
  );
  // Missing microspark.json config gate
  assert.equal(
    validateMicroSparkBullet(validBullet.replace('$CREW_CONFIG_DIR/microspark.json', '$CREW_CONFIG_DIR/other.json')).ok,
    false
  );
  // Missing trigger
  assert.equal(
    validateMicroSparkBullet(validBullet.replace('telemetry/KPI framing', 'misc tasks')).ok,
    false
  );
  // Missing W1/2 or claiming W3
  assert.equal(validateMicroSparkBullet(validBullet.replace('(W1/2)', '')).ok, false);
  assert.equal(validateMicroSparkBullet(validBullet.replace('(W1/2)', '(W1/2) W3')).ok, false);
  // Missing SPARK_HYPOTHESIS wire format
  assert.equal(
    validateMicroSparkBullet(validBullet.replace('SPARK_HYPOTHESIS |', 'IDEA |')).ok,
    false
  );
  // Missing toggle CLI
  assert.equal(
    validateMicroSparkBullet(validBullet.replace('--persona measureup', '--persona other')).ok,
    false
  );
  // Exceeds 480 B cap
  assert.equal(validateMicroSparkBullet(`${validBullet} ${'x'.repeat(20)}`).ok, false);

  // Frontmatter regressions: missing disable-model-invocation: true or description > 140 B
  const validSkill = readText('skills/measureup/SKILL.md');
  assert.equal(validateSkillFrontmatterBudget(validSkill, 'skills/measureup/SKILL.md').ok, true);
  assert.equal(
    validateSkillFrontmatterBudget(
      validSkill.replace('disable-model-invocation: true', 'disable-model-invocation: false'),
      'skills/measureup/SKILL.md'
    ).ok,
    false
  );
  assert.equal(
    validateSkillFrontmatterBudget(
      validSkill.replace(/^description:.*$/m, `description: "${'a'.repeat(141)}"`),
      'skills/measureup/SKILL.md'
    ).ok,
    false
  );
});
