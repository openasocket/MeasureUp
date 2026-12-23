'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { performance } = require('node:perf_hooks');

const toon = require('../engine/toon-format');
const trackAudit = require('../engine/track-audit');
const statsMargin = require('../engine/stats-margin');
const pricingStore = require('../engine/pricing-store');

const ROOT = path.resolve(__dirname, '..');
const TRACK_AUDIT_CLI = path.join(ROOT, 'engine', 'track-audit.js');
const STATS_MARGIN_CLI = path.join(ROOT, 'engine', 'stats-margin.js');
const PRICING_STORE_CLI = path.join(ROOT, 'engine', 'pricing-store.js');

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

function runCliSubprocess(cliPath, args, { cwd, env }) {
  return spawnSync(process.execPath, [cliPath, ...args], {
    cwd,
    env,
    encoding: 'utf8',
    shell: false,
    timeout: 20000,
    maxBuffer: 2 * 1024 * 1024,
  });
}

// ===========================================================================
// 1. Core TOON Encoder Contract Parity (engine/toon-format.js)
// ===========================================================================

test('toon-format: value domain normalization, uniform tabular collapse & lossless YAML list fallback', () => {
  // Primitives, -0, non-finite numbers, BigInt safe vs unsafe, Date.toJSON, forbidden proto keys
  assert.equal(toon.encodeToon(null), 'null');
  assert.equal(toon.encodeToon(undefined), 'null');
  assert.equal(toon.encodeToon(-0), '0');
  assert.equal(toon.encodeToon(NaN), 'null');
  assert.equal(toon.encodeToon(Infinity), 'null');
  assert.equal(toon.encodeToon(42n), '42');
  assert.equal(toon.encodeToon(9007199254740993n), '"9007199254740993"');
  assert.equal(toon.encodeToon({}), '');
  assert.equal(toon.encodeToon([]), '[0]:');

  const withProto = Object.create(null);
  withProto.ok = true;
  withProto.ts = new Date('2026-12-23T00:00:00.000Z');
  withProto.skipUndef = undefined;
  withProto.skipFn = () => {};
  withProto.constructor = 'polluted';
  withProto.prototype = 'polluted';
  const encodedProto = toon.encodeToon(withProto);
  assert.equal(encodedProto, 'ok: true\nts: "2026-12-23T00:00:00.000Z"');

  // Uniform tabular array collapses with column order from arr[0] even when row[1] key order differs
  const tabularPayload = {
    tags: ['security', 'graph', 'toon'],
    emptyList: [],
    items: [
      { id: 'F-01', file: 'src/auth.js', line: 42, sev: 'high' },
      { sev: 'med', line: 108, file: 'src/db.js', id: 'F-02' },
    ],
  };
  assert.deepEqual(toon.isUniformPrimitiveObjectArray(tabularPayload.items), {
    uniform: true,
    columns: ['id', 'file', 'line', 'sev'],
  });
  const encodedTab = toon.encodeToon(tabularPayload);
  assert.equal(
    encodedTab,
    [
      'tags[3]: security,graph,toon',
      'emptyList[0]:',
      'items[2]{id,file,line,sev}:',
      '  F-01,src/auth.js,42,high',
      '  F-02,src/db.js,108,med',
    ].join('\n')
  );

  // Non-uniform / nested / single-row arrays fall back losslessly to YAML-style list
  const mixedPayload = {
    single: [{ id: 'S-1', ok: true }],
    events: [
      { id: 'E-01', kind: 'pushback', paths: ['lib/a.js', 'lib/b.js'] },
      { id: 'E-02', kind: 'note', detail: { round: 2 } },
      {},
    ],
  };
  const encodedMixed = toon.encodeToon(mixedPayload);
  assert.match(encodedMixed, /^single\[1\]:\n  - id: S-1\n    ok: true/m);
  assert.match(encodedMixed, /events\[3\]:\n  - id: E-01\n    kind: pushback\n    paths\[2\]: lib\/a\.js,lib\/b\.js/);
  assert.match(encodedMixed, /\n  - id: E-02\n    kind: note\n    detail:\n      round: 2\n  -$/);

  // Alternate delimiters (tab and pipe) declare delimiter in bracket header
  const pipeOut = toon.encodeToon(tabularPayload.items, { delimiter: '|' });
  assert.equal(pipeOut, '[2|]{id|file|line|sev}:\n  F-01|src/auth.js|42|high\n  F-02|src/db.js|108|med');
  assert.throws(() => toon.encodeToon({}, { delimiter: ';' }), (err) => err.code === 'INVALID_DELIMITER');
});

test('toon-format: O(N) quoting (isNumericLikeStringLinear), control-byte stripping, two-pass HTML comment neutralization, cycles & depth', () => {
  // Numeric-like strings quoted; identifiers/paths unquoted
  for (const numLike of ['0', '42', '01', '0x1f', '0x10', '0o755', '0b1010', '3.14', '-3.14', '+1', '.5', '1e-6', '100_000', '2026-12-23']) {
    assert.equal(toon.isNumericLikeStringLinear(numLike), true, `expected numeric-like: ${numLike}`);
    assert.equal(toon.encodeToon(numLike), `"${numLike}"`);
  }
  for (const plain of ['F-01', 'src/auth.js', 'v1.2.0', 'claude-sonnet-4-6']) {
    assert.equal(toon.isNumericLikeStringLinear(plain), false, `expected non-numeric: ${plain}`);
    assert.equal(toon.encodeToon(plain), plain);
  }
  // Reserved literals, leading/trailing spaces, leading -/#, special chars & escapes
  assert.equal(toon.encodeToon('true'), '"true"');
  assert.equal(toon.encodeToon('null'), '"null"');
  assert.equal(toon.encodeToon(''), '""');
  assert.equal(toon.encodeToon(' padded '), '" padded "');
  assert.equal(toon.encodeToon('#comment'), '"#comment"');
  assert.equal(toon.encodeToon('-dash'), '"-dash"');
  assert.equal(toon.encodeToon('a,b:c\n"d"\\e\tf'), '"a,b:c\\n\\"d\\"\\\\e\\tf"');

  // Control bytes stripped, lone surrogates replaced with U+FFFD, two-pass HTML comment neutralization on BOTH keys and values
  const openTag = '<!' + '--';
  const closeTag = '--' + '>';
  const tricky = {
    [`k${openTag}x${closeTag}`]: `a\x00b\x07c${openTag}---${closeTag}d${closeTag}${openTag}e\uD800f`,
    rows: [
      { [`col${openTag}1`]: `${openTag}--${closeTag}` },
      { [`col${openTag}1`]: `---${closeTag}` },
    ],
  };
  const safeOut = toon.encodeToon(tricky);
  assert.equal(safeOut.includes(openTag), false, 'zero raw HTML comment open markers permitted');
  assert.equal(safeOut.includes(closeTag), false, 'zero raw HTML comment close markers permitted');
  assert.equal(safeOut.includes('\x00'), false, 'zero NUL bytes permitted');
  assert.equal(safeOut.includes('\x07'), false, 'zero C0 control bytes permitted');
  assert.ok(safeOut.includes('\uFFFD'), 'lone surrogate replaced with U+FFFD');
  assert.ok(safeOut.includes('<!- -') && safeOut.includes('- ->'));

  // Shared non-cyclic DAG allowed; true circular reference rejected fail-closed
  const shared = { tier: 'frontier', usd: 3 };
  assert.match(toon.encodeToon({ a: shared, b: shared }), /a:\n  tier: frontier/);
  const cyc = { name: 'loop' };
  cyc.self = cyc;
  assert.throws(() => toon.encodeToon(cyc), (err) => err.code === 'CIRCULAR_REFERENCE');

  // Depth guard: MAX_TOON_DEPTH = 16 fail-closed
  let deep = { leaf: 1 };
  for (let i = 0; i < 17; i += 1) deep = { nested: deep };
  assert.throws(() => toon.encodeToon(deep), (err) => err.code === 'MAX_DEPTH_EXCEEDED');
  assert.throws(() => toon.encodeToon({}, { maxDepth: 17 }), (err) => err.code === 'MAX_DEPTH_EXCEEDED');

  // Linear O(N) performance on N=25000 adversarial strings
  const t0 = performance.now();
  const adv = '<!' + '-'.repeat(25000) + '>';
  const advOut = toon.encodeToon({ s: adv });
  const dt = performance.now() - t0;
  assert.equal(advOut.includes(openTag), false);
  assert.equal(advOut.includes(closeTag), false);
  assert.ok(dt < 500, `adversarial O(N) encode took ${dt.toFixed(2)}ms`);
});

test('toon-format: capToonPayload 3-stage capping, no stale [N], no mutation, UTF-8 clean slicing & flag parsing', () => {
  // Invalid maxBytes fails closed
  assert.throws(() => toon.capToonPayload({ ok: true }, 32), (err) => err.code === 'INVALID_MAX_BYTES');
  assert.throws(() => toon.capToonPayload({ ok: true }, NaN), (err) => err.code === 'INVALID_MAX_BYTES');

  // Stage A: large tabular array capped cleanly with exact [N] matching emitted rows and zero input mutation
  const bigRows = Array.from({ length: 120 }, (_, i) => ({
    id: `ROW-${String(i + 1).padStart(3, '0')}`,
    metric: 'checkout_completed',
    status: 'ok',
    costUsd: Number((i * 0.125).toFixed(3)),
  }));
  const original = { ok: true, command: 'audit', rows: bigRows };
  const capped = toon.capToonPayload(original, 1024);
  assert.equal(original.rows.length, 120, 'capToonPayload must never mutate caller input');
  assert.ok(Buffer.byteLength(capped, 'utf8') <= 1024);
  assert.match(capped, /^truncated: true$/m);
  const headerMatch = capped.match(/^rows\[(\d+)\]\{id,metric,status,costUsd\}:$/m);
  assert.ok(headerMatch, 'capped output keeps tabular header');
  const declaredN = Number(headerMatch[1]);
  const dataLines = capped.split('\n').filter((line) => /^  ROW-\d{3},/.test(line));
  assert.equal(dataLines.length, declaredN, 'declared [N] must match exact emitted row count');
  const omittedMatch = capped.match(/^omittedRows: (\d+)$/m);
  assert.ok(omittedMatch && Number(omittedMatch[1]) === 120 - declaredN);

  // Stage B: oversized multi-byte UTF-8 scalar clamped cleanly without broken surrogates
  const emojiPayload = { ok: true, command: 'note', detail: '🚀'.repeat(400) };
  const emojiCapped = toon.capToonPayload(emojiPayload, 256);
  assert.ok(Buffer.byteLength(emojiCapped, 'utf8') <= 256);
  assert.equal(emojiCapped.includes('\uFFFD'), false, 'UTF-8 clamp must never split surrogate pairs');
  assert.ok(emojiCapped.includes('...'));

  // Stage C: extreme small cap falls back to minimal valid TOON envelope
  const manyKeys = { ok: true, command: 'cogs', gate: 'PASS' };
  for (let i = 0; i < 40; i += 1) manyKeys[`metricField_${i}`] = i * 10;
  const tinyCapped = toon.capToonPayload(manyKeys, 64);
  assert.ok(Buffer.byteLength(tinyCapped, 'utf8') <= 64);
  assert.match(tinyCapped, /truncated: true/);

  // Fail-closed format flag parsing & conflict rejection
  assert.equal(toon.parseOutputFormatFlag(undefined, 'json'), 'json');
  assert.equal(toon.parseOutputFormatFlag('TOON'), 'toon');
  assert.equal(toon.parseOutputFormatFlag(' json '), 'json');
  for (const bad of ['', 'yaml', 'csv', 'bogus', true, 123]) {
    assert.throws(() => toon.parseOutputFormatFlag(bad), (err) => err.code === 'INVALID_OUTPUT_FORMAT');
  }
  assert.equal(toon.resolveCliOutputFormat({}), 'json');
  assert.equal(toon.resolveCliOutputFormat({ toon: true }), 'toon');
  assert.equal(toon.resolveCliOutputFormat({ format: 'toon' }), 'toon');
  assert.equal(toon.resolveCliOutputFormat({ json: true }), 'json');
  assert.throws(() => toon.resolveCliOutputFormat({ json: true, toon: true }), (err) => err.code === 'CONFLICTING_FORMAT_FLAGS');
  assert.throws(() => toon.resolveCliOutputFormat({ json: true, format: 'toon' }), (err) => err.code === 'CONFLICTING_FORMAT_FLAGS');
  assert.throws(() => toon.resolveCliOutputFormat({ toon: true, format: 'json' }), (err) => err.code === 'CONFLICTING_FORMAT_FLAGS');
});

// ===========================================================================
// 2. End-to-End CLI Tests: track-audit.js, stats-margin.js, pricing-store.js
// ===========================================================================

test('CLI parity & fail-closed flags: engine/track-audit.js supports --format toon, --toon, scrubs PII, and keeps disk JSON intact', () => {
  const tmp = makeTempDir('mu-toon-track-');
  try {
    const env = makeIsolatedEnv(tmp);
    const synthEmail = ['leak.check', 'example.com'].join('@');
    const evFile = path.join(tmp, 'events.jsonl');
    const lines = [];
    for (let i = 0; i < 25; i += 1) {
      lines.push(JSON.stringify({ name: `BadEvent${i}`, schemaVersion: 1, idempotencyKey: `k-${i}`, ...(i === 0 ? { email: synthEmail } : {}) }));
    }
    fs.writeFileSync(evFile, `${lines.join('\n')}\n`, 'utf8');

    // Default JSON unchanged
    const jsonRes = runCliSubprocess(TRACK_AUDIT_CLI, ['audit-events', 'events.jsonl'], { cwd: tmp, env });
    assert.equal(jsonRes.status, 0, jsonRes.stderr);
    const parsedJson = JSON.parse(jsonRes.stdout);
    assert.equal(parsedJson.gate, 'HARD_BLOCK');
    assert.ok(parsedJson.artifactPath && parsedJson.artifactPath.endsWith('.json'));

    // --format toon and --toon emit tabular TOON <= 8192B and zero raw PII leaks
    for (const flagArgs of [['--format', 'toon'], ['--format=toon'], ['--toon']]) {
      const toonRes = runCliSubprocess(TRACK_AUDIT_CLI, ['audit-events', 'events.jsonl', ...flagArgs], { cwd: tmp, env });
      assert.equal(toonRes.status, 0, toonRes.stderr);
      assert.ok(Buffer.byteLength(toonRes.stdout, 'utf8') <= 8192);
      assert.match(toonRes.stdout, /^ok: true$/m);
      assert.match(toonRes.stdout, /^gate: HARD_BLOCK$/m);
      assert.match(toonRes.stdout, /^findings\[\d+\]\{line,eventName,code,severity,category,hardBlock,leakType,field,message\}:$/m);
      assert.equal(toonRes.stdout.includes(synthEmail), false, 'raw email must NEVER leak into TOON stdout');
    }

    // On-disk artifact remains 100% valid JSON
    const artifactRaw = fs.readFileSync(path.join(tmp, parsedJson.artifactPath), 'utf8');
    assert.equal(JSON.parse(artifactRaw).gate, 'HARD_BLOCK');

    // Fail-closed unknown format & conflicting flags
    for (const badFlags of [['--format', 'yaml'], ['--format', ''], ['--json', '--toon'], ['--json', '--format', 'toon'], ['--toon', '--format', 'json']]) {
      const badRes = runCliSubprocess(TRACK_AUDIT_CLI, ['audit-events', 'events.jsonl', ...badFlags], { cwd: tmp, env });
      assert.equal(badRes.status, 1, `expected exit 1 for ${badFlags.join(' ')}`);
      assert.equal(badRes.stdout, '');
      assert.equal(JSON.parse(badRes.stderr).ok, false);
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('CLI parity & fail-closed flags: engine/stats-margin.js supports --format toon, --toon, and preserves --json & --spark-delta', () => {
  const tmp = makeTempDir('mu-toon-stats-');
  try {
    const env = makeIsolatedEnv(tmp);
    const dcRows = Array.from({ length: 18 }, (_, i) => ({
      tool: `analyzer-${i + 1}`,
      rawBytesAnalyzed: 400000 + i * 5000,
      tokensEmitted: 300 + i * 5,
      maxStdoutTokens: 512,
      invocations: 200,
      detailDrilldowns: 20,
      auditSamples: 4,
    }));
    const benchFile = path.join(tmp, 'bench.json');
    fs.writeFileSync(
      benchFile,
      JSON.stringify({
        arms: {
          'native-1shot': [
            { securitySurvivalPct: 100, firstPassShipRatePct: 80, costPerVerifiedShipUsd: 2.0 },
            { securitySurvivalPct: 100, firstPassShipRatePct: 82, costPerVerifiedShipUsd: 2.1 },
            { securitySurvivalPct: 100, firstPassShipRatePct: 79, costPerVerifiedShipUsd: 1.9 },
          ],
          'native-rework': [
            { securitySurvivalPct: 100, firstPassShipRatePct: 85, costPerVerifiedShipUsd: 2.4 },
            { securitySurvivalPct: 100, firstPassShipRatePct: 86, costPerVerifiedShipUsd: 2.5 },
            { securitySurvivalPct: 100, firstPassShipRatePct: 84, costPerVerifiedShipUsd: 2.3 },
          ],
          'crew-unison': [
            { securitySurvivalPct: 100, firstPassShipRatePct: 92, costPerVerifiedShipUsd: 2.1, tier1ExpressOverheadX: 1.15, storeDigestTokens: 420, reviewLoopRounds: 2 },
            { securitySurvivalPct: 100, firstPassShipRatePct: 91, costPerVerifiedShipUsd: 2.2, tier1ExpressOverheadX: 1.18, storeDigestTokens: 440, reviewLoopRounds: 2 },
            { securitySurvivalPct: 100, firstPassShipRatePct: 93, costPerVerifiedShipUsd: 2.0, tier1ExpressOverheadX: 1.12, storeDigestTokens: 410, reviewLoopRounds: 1 },
          ],
        },
        domainCraft: dcRows,
      }),
      'utf8'
    );

    // --json backward compatibility
    const jsonRes = runCliSubprocess(STATS_MARGIN_CLI, ['bench-audit', '--input', 'bench.json', '--json'], { cwd: tmp, env });
    assert.equal(jsonRes.status, 0, jsonRes.stderr);
    assert.equal(JSON.parse(jsonRes.stdout).gate, 'PASS');

    // --format toon collapses domainCraft.results into tabular TOON strictly <= 8192B
    const toonRes = runCliSubprocess(STATS_MARGIN_CLI, ['bench-audit', '--input', 'bench.json', '--format', 'toon'], { cwd: tmp, env });
    assert.equal(toonRes.status, 0, toonRes.stderr);
    assert.ok(Buffer.byteLength(toonRes.stdout, 'utf8') <= 8192);
    assert.match(toonRes.stdout, /^command: bench-audit$/m);
    assert.match(toonRes.stdout, /results\[18\]\{tool,/);

    // --spark-delta keeps NO_CHANGE intact
    const sparkRes = runCliSubprocess(STATS_MARGIN_CLI, ['bench-audit', '--input', 'bench.json', '--spark-delta', '--toon'], { cwd: tmp, env });
    assert.equal(sparkRes.status, 0);
    assert.equal(sparkRes.stdout, 'NO_CHANGE\n');

    // Fail-closed unknown format & conflicting flags
    for (const badFlags of [['--format', 'bogus'], ['--json', '--toon'], ['--json', '--format=toon']]) {
      const badRes = runCliSubprocess(STATS_MARGIN_CLI, ['power-srm', '--p0', '0.1', '--mde', '0.15', '--local-only', ...badFlags], { cwd: tmp, env });
      assert.equal(badRes.status, 1);
      assert.equal(badRes.stdout, '');
      assert.equal(JSON.parse(badRes.stderr).ok, false);
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('CLI parity & read-only disk safety: engine/pricing-store.js supports models/cloud/lookup/price-tokens/price-cloud in JSON & TOON', () => {
  const tmp = makeTempDir('mu-toon-pricing-');
  try {
    const env = makeIsolatedEnv(tmp);

    // Seed an offline dataset to verify pricing-store CLI never modifies on-disk JSON
    const dsDir = path.join(env.CREW_CONFIG_DIR, 'datasets', 'litellm-model-pricing');
    fs.mkdirSync(dsDir, { recursive: true });
    const bundleRaw = `${JSON.stringify(
      {
        'custom-frontier-1': { provider: 'acme', input: 2.0, cacheRead: 0.2, cacheWrite: 2.5, output: 10.0, reasoning: 10.0 },
        'custom-efficient-1': { provider: 'acme', input: 0.4, cacheRead: 0.08, cacheWrite: 0.5, output: 1.6, reasoning: 1.6 },
        'custom-local-1': { provider: 'local', isLocal: true, input: 0, cacheRead: 0, cacheWrite: 0, output: 0, reasoning: 0 },
      },
      null,
      2
    )}\n`;
    const bundlePath = path.join(dsDir, 'bundle.json');
    fs.writeFileSync(bundlePath, bundleRaw, 'utf8');
    const sha = crypto.createHash('sha256').update(bundleRaw, 'utf8').digest('hex');
    const pointerPath = path.join(dsDir, 'current.json');
    const pointerRaw = `${JSON.stringify({ version: '2026.12.23', file: 'bundle.json', sha256: sha }, null, 2)}\n`;
    fs.writeFileSync(pointerPath, pointerRaw, 'utf8');

    // models --format toon & --toon
    const modelsJsonRes = runCliSubprocess(PRICING_STORE_CLI, ['models', '--enclave', '--json'], { cwd: tmp, env });
    assert.equal(modelsJsonRes.status, 0, modelsJsonRes.stderr);
    const modelsJson = JSON.parse(modelsJsonRes.stdout);
    assert.equal(modelsJson.ok, true);
    assert.equal(modelsJson.sha256Verified, true);
    assert.ok(modelsJson.modelCount >= 3);

    const modelsToonRes = runCliSubprocess(PRICING_STORE_CLI, ['models', '--enclave', '--format', 'toon'], { cwd: tmp, env });
    assert.equal(modelsToonRes.status, 0, modelsToonRes.stderr);
    assert.ok(Buffer.byteLength(modelsToonRes.stdout, 'utf8') <= 8192);
    assert.match(modelsToonRes.stdout, /^models\[\d+\]\{model,provider,tier,isLocal,input,cacheRead,cacheWrite,output,reasoning,pricingSource\}:$/m);
    assert.ok(modelsToonRes.stdout.includes('custom-frontier-1,acme,'));

    // lookup & price-tokens in TOON
    const lookupRes = runCliSubprocess(PRICING_STORE_CLI, ['lookup', 'custom-frontier-1', '--enclave', '--toon'], { cwd: tmp, env });
    assert.equal(lookupRes.status, 0, lookupRes.stderr);
    assert.match(lookupRes.stdout, /^command: lookup$/m);
    const ptRes = runCliSubprocess(
      PRICING_STORE_CLI,
      ['price-tokens', '--model', 'custom-frontier-1', '--fresh-input', '100000', '--output', '20000', '--enclave', '--format', 'toon'],
      { cwd: tmp, env }
    );
    assert.equal(ptRes.status, 0, ptRes.stderr);
    assert.match(ptRes.stdout, /^command: price-tokens$/m);

    // cloud --toon
    const cloudToonRes = runCliSubprocess(PRICING_STORE_CLI, ['cloud', '--enclave', '--toon'], { cwd: tmp, env });
    assert.equal(cloudToonRes.status, 0, cloudToonRes.stderr);
    assert.ok(Buffer.byteLength(cloudToonRes.stdout, 'utf8') <= 8192);
    assert.match(cloudToonRes.stdout, /^items\[\d+\]\{key,provider,category,resource,unit,usdPerUnit,region,pricingSource\}:$/m);

    // price-cloud --format toon collapses lineItems tabularly
    const cloudUsage = JSON.stringify([
      { key: 'compute:vcpu-hour', quantity: 10 },
      { key: 'storage:object-gb-month', quantity: 50 },
      { key: 'egress:internet-gb', quantity: 20 },
    ]);
    const pcRes = runCliSubprocess(PRICING_STORE_CLI, ['price-cloud', '--data-json', cloudUsage, '--format', 'toon'], { cwd: tmp, env });
    assert.equal(pcRes.status, 0, pcRes.stderr);
    assert.match(pcRes.stdout, /^lineItems\[3\]\{key,provider,category,resource,unit,quantity,usdPerUnit,costUsd,pricingSource,matched\}:$/m);

    // On-disk dataset files are 100% untouched
    assert.equal(fs.readFileSync(bundlePath, 'utf8'), bundleRaw);
    assert.equal(fs.readFileSync(pointerPath, 'utf8'), pointerRaw);

    // Fail-closed unknown format & conflicting flags
    for (const badFlags of [['--format', 'xml'], ['--json', '--toon'], ['--json', '--format', 'toon']]) {
      const badRes = runCliSubprocess(PRICING_STORE_CLI, ['models', ...badFlags], { cwd: tmp, env });
      assert.equal(badRes.status, 1);
      assert.equal(badRes.stdout, '');
      assert.equal(JSON.parse(badRes.stderr).ok, false);
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

// ===========================================================================
// 3. Empirical $0.00 Savings Proof (>= 30%) & Post-TOON Row-Density Proof
// ===========================================================================

test('Empirical $0.00 proof: >= 30% byte/token savings on real MeasureUp fixtures & strictly more rows under 8192B than JSON', () => {
  const tmp = makeTempDir('mu-toon-bench-');
  try {
    const env = makeIsolatedEnv(tmp);

    // Fixture A: pricing-store models catalog
    const modelsObj = JSON.parse(pricingStore.runCli(['models', '--json'], { env }).stdout);
    const modelsSavings = toon.estimateToonSavings(modelsObj);
    assert.ok(modelsSavings.savedPct >= 30, `pricing-store models savedPct=${modelsSavings.savedPct}% expected >= 30%`);
    assert.ok(modelsSavings.estToonTokens < modelsSavings.estJsonTokens);

    // Fixture B: pricing-store cloud catalog
    const cloudObj = JSON.parse(pricingStore.runCli(['cloud', '--json'], { env }).stdout);
    const cloudSavings = toon.estimateToonSavings(cloudObj);
    assert.ok(cloudSavings.savedPct >= 30, `pricing-store cloud savedPct=${cloudSavings.savedPct}% expected >= 30%`);

    // Fixture C: stats-margin bench-audit DomainCraft compression rows
    const dcRows = Array.from({ length: 20 }, (_, i) => ({
      tool: `analyzer-${i + 1}`,
      rawBytesAnalyzed: 400000 + i * 1000,
      tokensEmitted: 320 + i,
      maxStdoutTokens: 512,
      invocations: 200,
      detailDrilldowns: 20,
      auditSamples: 4,
    }));
    const benchObj = statsMargin.runBenchAudit(
      {
        data: {
          arms: {
            'native-1shot': [
              { securitySurvivalPct: 100, firstPassShipRatePct: 80, costPerVerifiedShipUsd: 2.0 },
              { securitySurvivalPct: 100, firstPassShipRatePct: 82, costPerVerifiedShipUsd: 2.1 },
              { securitySurvivalPct: 100, firstPassShipRatePct: 79, costPerVerifiedShipUsd: 1.9 },
            ],
            'native-rework': [
              { securitySurvivalPct: 100, firstPassShipRatePct: 85, costPerVerifiedShipUsd: 2.4 },
              { securitySurvivalPct: 100, firstPassShipRatePct: 86, costPerVerifiedShipUsd: 2.5 },
              { securitySurvivalPct: 100, firstPassShipRatePct: 84, costPerVerifiedShipUsd: 2.3 },
            ],
            'crew-unison': [
              { securitySurvivalPct: 100, firstPassShipRatePct: 92, costPerVerifiedShipUsd: 2.1, tier1ExpressOverheadX: 1.15, storeDigestTokens: 420, reviewLoopRounds: 2 },
              { securitySurvivalPct: 100, firstPassShipRatePct: 91, costPerVerifiedShipUsd: 2.2, tier1ExpressOverheadX: 1.18, storeDigestTokens: 440, reviewLoopRounds: 2 },
              { securitySurvivalPct: 100, firstPassShipRatePct: 93, costPerVerifiedShipUsd: 2.0, tier1ExpressOverheadX: 1.12, storeDigestTokens: 410, reviewLoopRounds: 1 },
            ],
          },
          domainCraft: dcRows,
        },
      },
      { cwd: tmp, env }
    );
    const benchSavings = toon.estimateToonSavings(benchObj);
    assert.ok(benchSavings.savedPct >= 30, `stats-margin bench-audit savedPct=${benchSavings.savedPct}% expected >= 30%`);

    // Fixture D: track-audit audit-events (40 dirty events) + post-TOON row-density proof on 600 dirty events under 8192B
    const dirty40 = path.join(tmp, 'dirty40.jsonl');
    fs.writeFileSync(
      dirty40,
      `${Array.from({ length: 40 }, (_, i) => JSON.stringify({ name: `BadEvent${i}`, idempotencyKey: 'dup-key' })).join('\n')}\n`,
      'utf8'
    );
    const audit40 = trackAudit.runAuditEvents({ inputPath: dirty40, noArtifact: true }, { cwd: tmp });
    const auditSavings = toon.estimateToonSavings(audit40);
    assert.ok(auditSavings.savedPct >= 30, `track-audit audit-events savedPct=${auditSavings.savedPct}% expected >= 30%`);

    const dirty600 = path.join(tmp, 'dirty600.jsonl');
    fs.writeFileSync(
      dirty600,
      `${Array.from({ length: 600 }, (_, i) => JSON.stringify({ name: `BadEvent${i}`, schemaVersion: 1, idempotencyKey: `k-${i}` })).join('\n')}\n`,
      'utf8'
    );
    const audit600 = trackAudit.runAuditEvents({ inputPath: dirty600, noArtifact: true }, { cwd: tmp });
    const jsonCappedStr = trackAudit.formatBoundedJson(audit600, 8191);
    const toonCappedStr = trackAudit.formatBoundedToon(audit600, 8191);
    assert.ok(Buffer.byteLength(`${jsonCappedStr}\n`, 'utf8') <= 8192);
    assert.ok(Buffer.byteLength(`${toonCappedStr}\n`, 'utf8') <= 8192);

    const jsonFindingsCount = JSON.parse(jsonCappedStr).findings.length;
    const toonMatch = toonCappedStr.match(/^findings\[(\d+)\]\{/m);
    assert.ok(toonMatch, 'TOON output should keep tabular findings header under 8191B cap');
    const toonFindingsCount = Number(toonMatch[1]);
    assert.ok(
      toonFindingsCount > jsonFindingsCount,
      `TOON must fit strictly more findings than compact JSON under 8192B (TOON=${toonFindingsCount} vs JSON=${jsonFindingsCount})`
    );
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
