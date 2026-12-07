'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const trackAudit = require('../engine/track-audit');
const { RAINMAKER_INBOX_FILE } = require('../hooks/ledger');

const ROOT = path.resolve(__dirname, '..');
const TRACK_AUDIT_CLI = path.join(ROOT, 'engine', 'track-audit.js');

// Synthesize test-only fixtures dynamically so static scanners never confuse them with live secrets.
const SYNTHETIC_EMAIL = ['alice.metrics.test', 'example.com'].join('@');
const SYNTHETIC_PAN_DIGITS = ['4532', '0151', '1283', '0366'].join(''); // Luhn-valid Visa test vector
const SYNTHETIC_PAN_GROUPED = ['4532', '0151', '1283', '0366'].join('-');
const SYNTHETIC_API_KEY = ['sk', 'test', 'AbCdEfGh1234567890'].join('_');
const SYNTHETIC_GH_TOKEN = ['ghp', '1234567890abcdefghij1234567890abcdef'].join('_');

function makeTempDir(prefix) {
  return fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
}

function makeIsolatedEnv(tmp, overrides = {}) {
  const home = path.join(tmp, 'home');
  const crewConfigDir = path.join(tmp, 'crew-config');
  const tmpSub = path.join(tmp, 'tmp');
  fs.mkdirSync(home, { recursive: true });
  fs.mkdirSync(crewConfigDir, { recursive: true });
  fs.mkdirSync(tmpSub, { recursive: true });

  const env = {
    HOME: home,
    USERPROFILE: home,
    CREW_CONFIG_DIR: crewConfigDir,
    TMPDIR: tmpSub,
    TEMP: tmpSub,
    TMP: tmpSub,
    PATH: '',
  };
  if (process.platform === 'win32') {
    env.PATHEXT = '.EXE;.CMD;.BAT';
    env.SystemRoot = process.env.SystemRoot || '';
  }
  return { ...env, ...overrides };
}

function runTrackAuditSubprocess(args, { cwd, env }) {
  return spawnSync(process.execPath, [TRACK_AUDIT_CLI, ...args], {
    cwd,
    env,
    encoding: 'utf8',
    shell: false,
    timeout: 20000,
    maxBuffer: 2 * 1024 * 1024,
  });
}

function assertZeroRawLeaks(text, label) {
  for (const secret of [SYNTHETIC_EMAIL, SYNTHETIC_PAN_DIGITS, SYNTHETIC_PAN_GROUPED, SYNTHETIC_API_KEY, SYNTHETIC_GH_TOKEN]) {
    assert.equal(
      text.includes(secret),
      false,
      `raw leaked value must NEVER be echoed into ${label}`
    );
  }
}

// ===========================================================================
// 1. scan-code: Clean pass vs schema/reliability/React useEffect violations
// ===========================================================================

test('track-audit scan-code: clean instrumented JS/TS/React/Python code passes Gate 1', () => {
  const tmp = makeTempDir('mu-track-clean-');
  try {
    const env = makeIsolatedEnv(tmp);
    const srcDir = path.join(tmp, 'src');
    fs.mkdirSync(srcDir, { recursive: true });

    fs.writeFileSync(
      path.join(srcDir, 'checkout.tsx'),
      [
        'import { useEffect, useRef } from "react";',
        'export function Checkout({ orderId, accountId }: { orderId: string; accountId: string }) {',
        '  const trackedRef = useRef(false);',
        '  useEffect(() => {',
        '    if (trackedRef.current) return;',
        '    trackedRef.current = true;',
        '    analytics.track("checkout_viewed", {',
        '      schemaVersion: 2,',
        '      idempotencyKey: `checkout_viewed:${orderId}`,',
        '      account_id: accountId,',
        '      card_last4: "0366",',
        '    });',
        '  }, [orderId, accountId]);',
        '  return null;',
        '}',
      ].join('\n'),
      'utf8'
    );

    fs.writeFileSync(
      path.join(srcDir, 'worker.py'),
      [
        'def emit_done(job_id, account_id):',
        '    posthog.capture(account_id, "job_completed", properties={',
        '        "schema_version": 1,',
        '        "idempotency_key": f"job_completed:{job_id}",',
        '        "plan_tier": "pro",',
        '    })',
      ].join('\n'),
      'utf8'
    );

    const res = runTrackAuditSubprocess(['scan-code', 'src', '--fail-on-gate'], { cwd: tmp, env });
    assert.equal(res.status, 0, res.stderr);
    assert.ok(Buffer.byteLength(res.stdout, 'utf8') <= 8192);
    const out = JSON.parse(res.stdout);

    assert.equal(out.ok, true);
    assert.equal(out.command, 'scan-code');
    assert.equal(out.gate, 'PASS');
    assert.equal(out.passed, true);
    assert.equal(out.safeGateNonOverridable, false);
    assert.equal(out.summary.filesScanned, 2);
    assert.equal(out.summary.emittersFound, 2);
    assert.equal(out.summary.violationCount, 0);
    assert.equal(out.summary.leakCount, 0);
    assert.equal(out.inboxProposal, null);
    assert.ok(out.artifactPath && out.artifactPath.startsWith('.local/'));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('track-audit scan-code: detects non-snake_case names, missing schemaVersion/idempotencyKey, swallowed catch {}, and React useEffect double-fire', () => {
  const tmp = makeTempDir('mu-track-violations-');
  try {
    const env = makeIsolatedEnv(tmp);
    const srcDir = path.join(tmp, 'src');
    fs.mkdirSync(srcDir, { recursive: true });

    fs.writeFileSync(
      path.join(srcDir, 'dirty.tsx'),
      [
        'import { useEffect } from "react";',
        'export function Banner({ userId }: { userId: string }) {',
        '  useEffect(() => {',
        '    try {',
        '      analytics.track("ClickedSignupButton", { plan: "free" });',
        '    } catch (e) {}',
        '  }, [userId]);',
        '  trackEvent("CheckoutStarted", { schemaVersion: 0 }).catch(() => {});',
        '  return null;',
        '}',
      ].join('\n'),
      'utf8'
    );

    fs.writeFileSync(
      path.join(srcDir, 'py_silent.py'),
      [
        'def report(uid):',
        '    try:',
        '        mixpanel.track("badEventName", {"plan": "starter"})',
        '    except Exception:',
        '        pass',
      ].join('\n'),
      'utf8'
    );

    const res = runTrackAuditSubprocess(['scan-code', 'src', '--fail-on-gate'], { cwd: tmp, env });
    assert.equal(res.status, 2, 'PUSHBACK with --fail-on-gate must exit 2');
    assert.ok(Buffer.byteLength(res.stdout, 'utf8') <= 8192);
    const out = JSON.parse(res.stdout);

    assert.equal(out.gate, 'PUSHBACK');
    assert.equal(out.passed, false);
    assert.equal(out.safeGateNonOverridable, false);
    assert.equal(out.summary.emittersFound, 3);
    assert.equal(out.summary.invalidNameCount, 3);
    assert.equal(out.summary.missingSchemaVersionCount, 2);
    assert.equal(out.summary.invalidSchemaVersionCount, 1);
    assert.equal(out.summary.missingIdempotencyKeyCount, 3);
    assert.equal(out.summary.silentDropCatchCount, 3);
    assert.equal(out.summary.reactUseEffectDoubleFireCount, 1);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

// ===========================================================================
// 2. scan-code: PII / PAN / API-key leaks -> HARD_BLOCK, zero echoed values,
//    < 4096B LF-only inbox proposal (no mutation unless --emit-inbox)
// ===========================================================================

test('track-audit scan-code: synthetic email/PAN/API-key leaks trigger HARD_BLOCK with zero raw values echoed and < 4096B inbox proposal', () => {
  const tmp = makeTempDir('mu-track-leaks-code-');
  try {
    const env = makeIsolatedEnv(tmp);
    const srcDir = path.join(tmp, 'src');
    fs.mkdirSync(srcDir, { recursive: true });

    fs.writeFileSync(
      path.join(srcDir, 'leaky.js'),
      [
        'function sendLeaky(orderId) {',
        '  amplitude.track("payment_submitted", {',
        '    schemaVersion: 1,',
        '    idempotencyKey: `pay:${orderId}`,',
        `    email: "${SYNTHETIC_EMAIL}",`,
        `    note: "card ${SYNTHETIC_PAN_GROUPED}",`,
        `    rawCardNum: ${SYNTHETIC_PAN_DIGITS},`,
        `    api_key: "${SYNTHETIC_API_KEY}",`,
        `    ghTok: "${SYNTHETIC_GH_TOKEN}",`,
        '  });',
        '}',
      ].join('\n'),
      'utf8'
    );

    // 2a. Default run MUST NOT create or mutate .rainmaker-inbox.jsonl
    const res = runTrackAuditSubprocess(['scan-code', 'src', '--fail-on-gate'], { cwd: tmp, env });
    assert.equal(res.status, 2);
    assert.ok(Buffer.byteLength(res.stdout, 'utf8') <= 8192);
    assertZeroRawLeaks(res.stdout, 'scan-code stdout');

    const out = JSON.parse(res.stdout);
    assert.equal(out.gate, 'HARD_BLOCK');
    assert.equal(out.passed, false);
    assert.equal(out.safeGateNonOverridable, true);
    assert.ok(out.summary.leakCount >= 4);
    assert.ok(out.summary.leakTypes.includes('email'));
    assert.ok(out.summary.leakTypes.includes('pci-pan'));
    assert.equal(out.inboxEmitted, false);
    assert.equal(fs.existsSync(path.join(tmp, RAINMAKER_INBOX_FILE)), false, 'must not mutate inbox without --emit-inbox');

    // Verify pre-formatted inbox proposal object is redacted, P0-MUST-FIX, < 4096B, LF-only
    assert.ok(out.inboxProposal && out.inboxProposal.priority === 'P0-MUST-FIX');
    assert.equal(out.inboxProposal.gate, 'Safe');
    assert.equal(out.inboxProposal.isSafeGateFailure, true);
    assert.ok(out.inboxProposalBytes > 0 && out.inboxProposalBytes < 4096);
    assert.equal(out.inboxProposalLine.includes('\r'), false);
    assert.equal(out.inboxProposalLine.includes('\n'), false);
    assertZeroRawLeaks(out.inboxProposalLine, 'inboxProposalLine');

    // Artifact written to .local/ must also contain ZERO raw leaked values
    const artifactText = fs.readFileSync(path.join(tmp, out.artifactPath), 'utf8');
    assertZeroRawLeaks(artifactText, 'scan-code artifact');

    // 2b. Explicit --emit-inbox appends a single < 4096B LF-only JSONL record
    const emitRes = runTrackAuditSubprocess(['scan-code', 'src', '--emit-inbox'], { cwd: tmp, env });
    assert.equal(emitRes.status, 0, emitRes.stderr);
    const emitOut = JSON.parse(emitRes.stdout);
    assert.equal(emitOut.inboxEmitted, true);
    assert.equal(emitOut.inboxPath, RAINMAKER_INBOX_FILE);

    const inboxRaw = fs.readFileSync(path.join(tmp, RAINMAKER_INBOX_FILE), 'utf8');
    assert.equal(inboxRaw.includes('\r'), false, 'inbox file must be LF-only');
    assert.ok(inboxRaw.endsWith('\n'));
    assert.ok(Buffer.byteLength(inboxRaw, 'utf8') < 4096);
    assertZeroRawLeaks(inboxRaw, '.rainmaker-inbox.jsonl');
    const inboxParsed = JSON.parse(inboxRaw.trim());
    assert.equal(inboxParsed.priority, 'P0-MUST-FIX');
    assert.equal(inboxParsed.from, 'measureup');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

// ===========================================================================
// 3. audit-events: 6-point Typed Event Contract, duplicate idempotencyKey
//    retries, synthetic email/PAN/API-key leaks, and <= 8192B stdout cap
// ===========================================================================

test('track-audit audit-events: clean JSONL passes and dirty JSONL detects schema, duplicate retries, and HARD_BLOCK leaks', () => {
  const tmp = makeTempDir('mu-track-events-');
  try {
    const env = makeIsolatedEnv(tmp);

    // 3a. Clean JSONL passes
    const cleanPath = path.join(tmp, 'clean-events.jsonl');
    fs.writeFileSync(
      cleanPath,
      [
        JSON.stringify({ name: 'checkout_completed', schemaVersion: 1, idempotencyKey: 'ord_1001', amount_cents: 4900, piiScrubbed: true }),
        JSON.stringify({ name: 'invoice_paid', schemaVersion: 2, idempotencyKey: 'inv_2002', currency: 'USD', piiScrubbed: true }),
      ].join('\n') + '\n',
      'utf8'
    );

    const cleanRes = runTrackAuditSubprocess(['audit-events', cleanPath, '--fail-on-gate'], { cwd: tmp, env });
    assert.equal(cleanRes.status, 0, cleanRes.stderr);
    assert.ok(Buffer.byteLength(cleanRes.stdout, 'utf8') <= 8192);
    const cleanOut = JSON.parse(cleanRes.stdout);
    assert.equal(cleanOut.gate, 'PASS');
    assert.equal(cleanOut.passed, true);
    assert.equal(cleanOut.summary.validEvents, 2);
    assert.equal(cleanOut.summary.duplicateEventCount, 0);
    assert.equal(cleanOut.summary.leakCount, 0);

    // 3b. Dirty JSONL with schema errors + duplicate idempotencyKey retries (no leaks -> PUSHBACK)
    const schemaDirtyPath = path.join(tmp, 'schema-dirty.jsonl');
    fs.writeFileSync(
      schemaDirtyPath,
      [
        JSON.stringify({ name: 'checkout_completed', schemaVersion: 1, idempotencyKey: 'dup_key_1' }),
        JSON.stringify({ name: 'checkout_completed', schemaVersion: 1, idempotencyKey: 'dup_key_1' }), // duplicate retry
        JSON.stringify({ name: 'BadCamelCase', idempotencyKey: '' }), // invalid name, missing schemaVersion, empty idempotencyKey
        JSON.stringify({ name: 'user_invited', schemaVersion: 0 }), // invalid schemaVersion, missing idempotencyKey
        JSON.stringify({ name: 'report_exported', schemaVersion: 1, idempotencyKey: 'exp_1', piiScrubbed: false }),
      ].join('\n') + '\n',
      'utf8'
    );

    const dirtyRes = runTrackAuditSubprocess(
      ['audit-events', schemaDirtyPath, '--artifact-format', 'csv', '--fail-on-gate'],
      { cwd: tmp, env }
    );
    assert.equal(dirtyRes.status, 2);
    const dirtyOut = JSON.parse(dirtyRes.stdout);
    assert.equal(dirtyOut.gate, 'PUSHBACK');
    assert.equal(dirtyOut.passed, false);
    assert.equal(dirtyOut.safeGateNonOverridable, false);
    assert.equal(dirtyOut.summary.invalidNameCount, 1);
    assert.equal(dirtyOut.summary.missingSchemaVersionCount, 1);
    assert.equal(dirtyOut.summary.invalidSchemaVersionCount, 1);
    assert.equal(dirtyOut.summary.missingIdempotencyKeyCount, 1);
    assert.equal(dirtyOut.summary.invalidIdempotencyKeyCount, 1);
    assert.equal(dirtyOut.summary.duplicateEventCount, 1);
    assert.equal(dirtyOut.summary.duplicateRatePct, 20);
    assert.equal(dirtyOut.byCode.pii_scrubbed_false, 1);
    assert.ok(dirtyOut.artifactPath.endsWith('.csv'));
    assert.ok(fs.existsSync(path.join(tmp, dirtyOut.artifactPath)));

    // 3c. JSONL with synthetic email, Luhn-valid PAN, and API-key leaks (including inside malformed JSON line) -> HARD_BLOCK
    const leakEventsPath = path.join(tmp, 'leak-events.jsonl');
    fs.writeFileSync(
      leakEventsPath,
      [
        JSON.stringify({
          name: 'signup_completed',
          schemaVersion: 1,
          idempotencyKey: 'sig_1',
          properties: { contact: SYNTHETIC_EMAIL },
        }),
        JSON.stringify({
          name: 'card_charged',
          schemaVersion: 1,
          idempotencyKey: 'chg_2',
          properties: { memo: `PAN ${SYNTHETIC_PAN_DIGITS}` },
        }),
        JSON.stringify({
          name: 'webhook_called',
          schemaVersion: 1,
          idempotencyKey: 'wh_3',
          properties: { header: SYNTHETIC_API_KEY },
        }),
        `{malformed_json token="${SYNTHETIC_GH_TOKEN}"`,
      ].join('\n') + '\n',
      'utf8'
    );

    const leakRes = runTrackAuditSubprocess(['audit-events', leakEventsPath, '--fail-on-gate'], { cwd: tmp, env });
    assert.equal(leakRes.status, 2);
    assert.ok(Buffer.byteLength(leakRes.stdout, 'utf8') <= 8192);
    assertZeroRawLeaks(leakRes.stdout, 'audit-events stdout');

    const leakOut = JSON.parse(leakRes.stdout);
    assert.equal(leakOut.gate, 'HARD_BLOCK');
    assert.equal(leakOut.passed, false);
    assert.equal(leakOut.safeGateNonOverridable, true);
    assert.ok(leakOut.summary.leakCount >= 4);
    assert.equal(leakOut.summary.invalidJsonLines, 1);
    assert.ok(leakOut.summary.leakTypes.includes('email'));
    assert.ok(leakOut.summary.leakTypes.includes('pci-pan'));
    assert.ok(leakOut.inboxProposal && leakOut.inboxProposal.priority === 'P0-MUST-FIX');
    assert.ok(leakOut.inboxProposalBytes < 4096);
    assertZeroRawLeaks(leakOut.inboxProposalLine, 'audit-events inboxProposalLine');

    const leakArtifact = fs.readFileSync(path.join(tmp, leakOut.artifactPath), 'utf8');
    assertZeroRawLeaks(leakArtifact, 'audit-events artifact');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

// ===========================================================================
// 4. Adversarial bounds: <= 8192B stdout cap under heavy finding volume,
//    symlink/traversal rejection, protected output path rejection
// ===========================================================================

test('track-audit: caps stdout strictly <= 8192 bytes on 600 dirty events while writing full redacted artifact to .local/', () => {
  const tmp = makeTempDir('mu-track-cap-');
  try {
    const env = makeIsolatedEnv(tmp);
    const bigEventsPath = path.join(tmp, 'many-dirty-events.jsonl');
    const lines = [];
    for (let i = 0; i < 600; i += 1) {
      lines.push(
        JSON.stringify({
          name: i % 2 === 0 ? `BadEventName${i}` : 'payment_failed',
          idempotencyKey: i % 5 === 0 ? 'repeated_retry_key' : `key_${i}`,
          properties: i === 0 ? { contact: SYNTHETIC_EMAIL, token: SYNTHETIC_API_KEY } : { idx: i },
        })
      );
    }
    fs.writeFileSync(bigEventsPath, `${lines.join('\n')}\n`, 'utf8');

    const res = runTrackAuditSubprocess(['audit-events', bigEventsPath], { cwd: tmp, env });
    assert.equal(res.status, 0, res.stderr);
    const stdoutBytes = Buffer.byteLength(res.stdout, 'utf8');
    assert.ok(stdoutBytes <= 8192, `stdout (${stdoutBytes} bytes) exceeded 8192-byte hard cap`);
    assertZeroRawLeaks(res.stdout, 'truncated audit-events stdout');

    const out = JSON.parse(res.stdout);
    assert.equal(out.gate, 'HARD_BLOCK');
    assert.equal(out.safeGateNonOverridable, true);
    assert.equal(out.truncated, true, '600 dirty events must trigger clean truncation under 8 KiB');
    assert.equal(out.summary.linesEvaluated, 600);
    assert.ok(out.artifactPath && out.artifactPath.startsWith('.local/'));

    const fullArtifactRaw = fs.readFileSync(path.join(tmp, out.artifactPath), 'utf8');
    assertZeroRawLeaks(fullArtifactRaw, 'full truncated-run artifact');
    const fullArtifact = JSON.parse(fullArtifactRaw);
    assert.ok(fullArtifact.findings.length >= 900, 'full artifact must retain all findings even when stdout truncates');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('track-audit: fails closed on symlinked inputs, path traversal, and protected output destinations', () => {
  const tmp = makeTempDir('mu-track-security-');
  try {
    const env = makeIsolatedEnv(tmp);
    const cleanJsonl = path.join(tmp, 'ok.jsonl');
    fs.writeFileSync(
      cleanJsonl,
      `${JSON.stringify({ name: 'session_started', schemaVersion: 1, idempotencyKey: 's1' })}\n`,
      'utf8'
    );

    // 4a. Relative path traversal outside cwd refused
    const travIn = runTrackAuditSubprocess(['audit-events', '../../etc/passwd'], { cwd: tmp, env });
    assert.equal(travIn.status, 1);
    assert.equal(JSON.parse(travIn.stderr).code, 'E_PATH_ESCAPE');

    // 4b. Output path traversal refused
    const travOut = runTrackAuditSubprocess(['audit-events', cleanJsonl, '--out', '../escape.json'], { cwd: tmp, env });
    assert.equal(travOut.status, 1);
    assert.equal(JSON.parse(travOut.stderr).code, 'E_PATH_ESCAPE');

    // 4c. Protected workspace destinations (.ai-audit/, .measureup.json, .rainmaker-inbox.jsonl, sibling Crew stores) refused for --out
    for (const protectedTarget of ['.ai-audit/pwn.json', '.measureup.json', '.headhoncho.json', RAINMAKER_INBOX_FILE]) {
      const protRes = runTrackAuditSubprocess(
        ['audit-events', cleanJsonl, '--out', protectedTarget],
        { cwd: tmp, env }
      );
      assert.equal(protRes.status, 1, `expected failure for --out ${protectedTarget}`);
      assert.equal(JSON.parse(protRes.stderr).code, 'E_PROTECTED_PATH');
    }

    // 4d. Symlinked JSONL input fails closed (POSIX)
    if (process.platform !== 'win32') {
      const symJsonl = path.join(tmp, 'linked-events.jsonl');
      fs.symlinkSync(cleanJsonl, symJsonl);
      const symRes = runTrackAuditSubprocess(['audit-events', symJsonl], { cwd: tmp, env });
      assert.equal(symRes.status, 1);
      assert.match(symRes.stderr, /symlink/i);
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('track-audit hardening: non-object JSONL leaks HARD_BLOCK, EXTRA_SECRET key redacted in CSV, and UTF-8 <= 8192B valid JSON', () => {
  const tmp = makeTempDir('mu-track-hardening-');
  try {
    const env = makeIsolatedEnv(tmp);
    const syntheticGitlab = ['glpat', '99887766554433221100'].join('-');

    // 1. Non-object JSONL lines containing email / token must trigger HARD_BLOCK with zero raw leaks
    const nonObjPath = path.join(tmp, 'non-obj.jsonl');
    fs.writeFileSync(
      nonObjPath,
      [
        JSON.stringify([SYNTHETIC_EMAIL]),
        JSON.stringify(syntheticGitlab),
        JSON.stringify({
          name: 'checkout_completed',
          schemaVersion: 1,
          idempotencyKey: 'k-extra-key',
          properties: { [syntheticGitlab]: 'ok' },
        }),
      ].join('\n') + '\n',
      'utf8'
    );

    const csvOutRel = '.local/hardening-findings.csv';
    const res = runTrackAuditSubprocess(
      ['audit-events', nonObjPath, '--out', csvOutRel, '--fail-on-gate'],
      { cwd: tmp, env }
    );
    assert.equal(res.status, 2, 'non-object PII/secret leaks must trigger HARD_BLOCK exit 2');
    assert.ok(Buffer.byteLength(res.stdout, 'utf8') <= 8192);
    assertZeroRawLeaks(res.stdout, 'non-object stdout');
    assert.equal(res.stdout.includes(syntheticGitlab), false, 'stdout must never echo glpat key/token');

    const out = JSON.parse(res.stdout);
    assert.equal(out.gate, 'HARD_BLOCK');
    assert.equal(out.safeGateNonOverridable, true);
    assert.ok(out.summary.leakCount >= 3);

    const csvText = fs.readFileSync(path.join(tmp, csvOutRel), 'utf8');
    assertZeroRawLeaks(csvText, 'hardening CSV artifact');
    assert.equal(csvText.includes(syntheticGitlab), false, 'CSV artifact must redact EXTRA_SECRET_PATTERNS in field/key');

    // 2. Multi-byte UTF-8 extreme payload must stay valid JSON and strictly <= 8192 bytes incl. LF
    const hugeUtf8 = '🔒'.repeat(4000);
    const bounded = trackAudit.formatBoundedJson(
      { ok: false, command: hugeUtf8, artifactPath: hugeUtf8, blob: hugeUtf8 },
      trackAudit.MAX_STDOUT_JSON_BYTES - 1
    );
    assert.ok(Buffer.byteLength(bounded, 'utf8') <= trackAudit.MAX_STDOUT_JSON_BYTES - 1);
    assert.equal(JSON.parse(bounded).truncated, true);

    const cliErr = runTrackAuditSubprocess([hugeUtf8], { cwd: tmp, env });
    assert.equal(cliErr.status, 1);
    assert.ok(Buffer.byteLength(cliErr.stderr, 'utf8') <= 8192);
    assert.equal(JSON.parse(cliErr.stderr).ok, false);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

// ===========================================================================
// 5. Tier 1 Edge Cases: React useRef guard detection (guarded vs unguarded)
// ===========================================================================

test('track-audit Tier 1: React useRef guard detection accepts conditional ref guards and flags bare DOM refs & missing deps', () => {
  const tmp = makeTempDir('mu-track-useref-');
  try {
    const srcDir = path.join(tmp, 'src');
    fs.mkdirSync(srcDir, { recursive: true });

    // 1. Guarded with `if (trackedRef.current) return;`
    fs.writeFileSync(
      path.join(srcDir, 'guarded_early_return.tsx'),
      [
        'import { useEffect, useRef } from "react";',
        'export function GuardedEarly({ id }: { id: string }) {',
        '  const trackedRef = useRef(false);',
        '  useEffect(() => {',
        '    if (trackedRef.current) return;',
        '    trackedRef.current = true;',
        '    analytics.track("page_viewed", { schemaVersion: 1, idempotencyKey: `pv:${id}` });',
        '  }, [id]);',
        '  return null;',
        '}',
      ].join('\n'),
      'utf8'
    );

    // 2. Guarded with non-*Ref variable name `if (!hasFired.current) { ... }`
    fs.writeFileSync(
      path.join(srcDir, 'guarded_custom_name.tsx'),
      [
        'import { useEffect, useRef } from "react";',
        'export function GuardedCustom({ id }: { id: string }) {',
        '  const hasFired = useRef(false);',
        '  useEffect(() => {',
        '    if (!hasFired.current) {',
        '      hasFired.current = true;',
        '      analytics.track("modal_opened", { schemaVersion: 1, idempotencyKey: `mo:${id}` });',
        '    }',
        '  }, [id]);',
        '  return null;',
        '}',
      ].join('\n'),
      'utf8'
    );

    // 3. Guarded with compound condition `if (ready && lastSent.current !== id)`
    fs.writeFileSync(
      path.join(srcDir, 'guarded_compound.tsx'),
      [
        'import React, { useRef } from "react";',
        'export function GuardedCompound({ id, ready }: { id: string; ready: boolean }) {',
        '  const lastSent = useRef<string | null>(null);',
        '  React.useEffect(() => {',
        '    if (ready && lastSent.current !== id) {',
        '      lastSent.current = id;',
        '      analytics.track("checkout_loaded", { schemaVersion: 2, idempotencyKey: `cl:${id}` });',
        '    }',
        '  }, [id, ready]);',
        '  return null;',
        '}',
      ].join('\n'),
      'utf8'
    );

    // 4. UNGUARDED: bare DOM ref `inputRef.current?.focus()` is NOT a single-fire guard!
    fs.writeFileSync(
      path.join(srcDir, 'unguarded_dom_ref.tsx'),
      [
        'import { useEffect, useRef } from "react";',
        'export function UnguardedDomRef({ id }: { id: string }) {',
        '  const inputRef = useRef<HTMLInputElement>(null);',
        '  useEffect(() => {',
        '    inputRef.current?.focus();',
        '    analytics.track("search_opened", { schemaVersion: 1, idempotencyKey: `so:${id}` });',
        '  }, [id]);',
        '  return null;',
        '}',
      ].join('\n'),
      'utf8'
    );

    // 5. UNGUARDED: missing dependency array (`useEffect(() => { ... })`)
    fs.writeFileSync(
      path.join(srcDir, 'unguarded_no_deps.jsx'),
      [
        'import React from "react";',
        'export function UnguardedNoDeps({ id }) {',
        '  React.useEffect(() => {',
        '    analytics.track("banner_shown", { schemaVersion: 1, idempotencyKey: `bs:${id}` });',
        '  });',
        '  return null;',
        '}',
      ].join('\n'),
      'utf8'
    );

    const out = trackAudit.runScanCode({ targetPath: 'src' }, { cwd: tmp });
    assert.equal(out.summary.filesScanned, 5);
    assert.equal(out.summary.emittersFound, 5);
    assert.equal(out.summary.reactUseEffectDoubleFireCount, 2, 'exactly the 2 unguarded components must be flagged');

    const doubleFireFindings = out.findings.filter((f) => f.code === 'react_useeffect_double_fire');
    const flaggedFiles = doubleFireFindings.map((f) => path.basename(f.file)).sort();
    assert.deepEqual(flaggedFiles, ['unguarded_dom_ref.tsx', 'unguarded_no_deps.jsx']);

    const noDepsFinding = doubleFireFindings.find((f) => f.file.endsWith('unguarded_no_deps.jsx'));
    assert.match(noDepsFinding.message, /without dependency array/i);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
