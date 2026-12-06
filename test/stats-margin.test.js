'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const pricingStore = require('../engine/pricing-store');
const statsMargin = require('../engine/stats-margin');
const { computeRequiredSampleSize } = require('../hooks/ledger');
const { findExecutableOnPath } = require('../hooks/tooling');

const ROOT = path.resolve(__dirname, '..');
const STATS_MARGIN_CLI = path.join(ROOT, 'engine', 'stats-margin.js');

const DANGEROUS_ENV_VARS = [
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

function writeFakePosixBin(binDir, name, scriptBody) {
  fs.mkdirSync(binDir, { recursive: true });
  const filePath = path.join(binDir, name);
  fs.writeFileSync(filePath, `#!/bin/sh\n${scriptBody}\n`, { encoding: 'utf8', mode: 0o755 });
  fs.chmodSync(filePath, 0o755);
  return filePath;
}

function runStatsMarginSubprocess(args, { cwd, env }) {
  return spawnSync(process.execPath, [STATS_MARGIN_CLI, ...args], {
    cwd,
    env,
    encoding: 'utf8',
    shell: false,
    timeout: 20000,
    maxBuffer: 2 * 1024 * 1024,
  });
}

function sha256Hex(content) {
  return crypto.createHash('sha256').update(Buffer.from(content, 'utf8')).digest('hex');
}

function writeOfflineDataset(crewConfigDir, datasetId, bundleFilename, payloadObj, pointerOverrides = {}) {
  const datasetDir = path.join(crewConfigDir, 'datasets', datasetId);
  fs.mkdirSync(datasetDir, { recursive: true });
  const bundleRaw = `${JSON.stringify(payloadObj, null, 2)}\n`;
  const bundlePath = path.join(datasetDir, bundleFilename);
  fs.writeFileSync(bundlePath, bundleRaw, 'utf8');
  const digest = sha256Hex(bundleRaw);
  const pointer = {
    version: '2026.12.05',
    updatedAt: '2026-12-05T00:00:00Z',
    file: bundleFilename,
    sha256: digest,
    ...pointerOverrides,
  };
  const pointerPath = path.join(datasetDir, 'current.json');
  fs.writeFileSync(pointerPath, `${JSON.stringify(pointer, null, 2)}\n`, 'utf8');
  return { datasetDir, bundlePath, pointerPath, sha256: digest };
}

function snapshotTreeDigests(rootDir) {
  const map = {};
  const walk = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      const full = path.join(dir, entry.name);
      const rel = path.relative(rootDir, full).split(path.sep).join('/');
      if (entry.isDirectory()) {
        map[`${rel}/`] = 'dir';
        walk(full);
      } else if (entry.isFile()) {
        const buf = fs.readFileSync(full);
        map[rel] = crypto.createHash('sha256').update(buf).digest('hex');
      }
    }
  };
  walk(rootDir);
  return map;
}

// ===========================================================================
// 1. power-srm: Golden-vector power, SRM hard invalidation, underpowered
//    early-peeking block, O'Brien-Fleming sequential looks, Crew Foundry bridge
// ===========================================================================

test('power-srm: golden-vector sample size, passing vs failing SRM (p < 0.01), and underpowered peeking block', () => {
  const tmp = makeTempDir('mu-power-srm-');
  try {
    const env = makeIsolatedEnv(tmp);
    const expectedReq = computeRequiredSampleSize({
      baselineRate: 0.1,
      mdeRelative: 0.15,
      alpha: 0.05,
      power: 0.8,
    });
    assert.equal(expectedReq, 6693, 'golden vector for p0=0.10, mde=15% rel, alpha=0.05, power=0.80');

    // 1a. Sample-size planning mode via CLI
    const planRes = runStatsMarginSubprocess(
      ['power-srm', '--p0', '0.10', '--mde', '0.15', '--alpha', '0.05', '--power', '0.80', '--local-only'],
      { cwd: tmp, env }
    );
    assert.equal(planRes.status, 0, planRes.stderr);
    assert.ok(Buffer.byteLength(planRes.stdout, 'utf8') <= 8192);
    const plan = JSON.parse(planRes.stdout);
    assert.equal(plan.mode, 'sample-size-plan');
    assert.equal(plan.evaluator, 'local-deterministic');
    assert.equal(plan.requiredPerArm, 6693);
    assert.equal(plan.totalRequiredN, 13386);
    assert.equal(plan.gate, 'PASS');

    // 1b. Fully powered clean winner with balanced split (SRM passes)
    const winnerRes = runStatsMarginSubprocess(
      [
        'power-srm',
        '--control-n', '7000',
        '--control-conv', '700',
        '--treatment-n', '7000',
        '--treatment-conv', '812',
        '--p0', '0.10',
        '--mde', '0.15',
        '--local-only',
      ],
      { cwd: tmp, env }
    );
    assert.equal(winnerRes.status, 0, winnerRes.stderr);
    const winner = JSON.parse(winnerRes.stdout);
    assert.equal(winner.requiredPerArm, 6693);
    assert.equal(winner.srm.srmPassed, true);
    assert.ok(winner.srm.pValue >= 0.01);
    assert.equal(winner.powerMet, true);
    assert.equal(winner.peekingBlocked, false);
    assert.equal(winner.verdict, 'winner');
    assert.equal(winner.gate, 'PASS');
    assert.ok(winner.ci95[0] > 0 && winner.ci95[1] > winner.ci95[0]);
    assert.ok(winner.pValue < 0.05);

    // 1c. Failing SRM (50/50 expected split violated: 5400 vs 4600 -> chi2=64, p << 0.01) hard invalidates even with huge lift
    const srmFailRes = runStatsMarginSubprocess(
      [
        'power-srm',
        '--control-n', '5400',
        '--control-conv', '540',
        '--treatment-n', '4600',
        '--treatment-conv', '690',
        '--p0', '0.10',
        '--mde', '0.15',
        '--local-only',
        '--fail-on-gate',
      ],
      { cwd: tmp, env }
    );
    assert.equal(srmFailRes.status, 2, 'SRM failure with --fail-on-gate must exit 2');
    const srmFail = JSON.parse(srmFailRes.stdout);
    assert.equal(srmFail.srm.srmPassed, false);
    assert.ok(srmFail.srm.pValue < 0.01);
    assert.equal(srmFail.verdict, 'srm_failed');
    assert.equal(srmFail.gate, 'PUSHBACK');

    // 1d. Underpowered early-peeking block (n=1500/arm < 6693 required, even if naive p < 0.05)
    const peekRes = runStatsMarginSubprocess(
      [
        'power-srm',
        '--control-n', '1500',
        '--control-conv', '150',
        '--treatment-n', '1500',
        '--treatment-conv', '195',
        '--p0', '0.10',
        '--mde', '0.15',
        '--local-only',
      ],
      { cwd: tmp, env }
    );
    assert.equal(peekRes.status, 0, peekRes.stderr);
    const peek = JSON.parse(peekRes.stdout);
    assert.equal(peek.srm.srmPassed, true);
    assert.equal(peek.powerMet, false);
    assert.equal(peek.peekingBlocked, true);
    assert.equal(peek.verdict, 'underpowered');
    assert.equal(peek.gate, 'INSUFFICIENT_POWER');
    assert.ok(peek.pValue < 0.05, 'naive p-value is < 0.05 yet peeking is blocked');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('power-srm: O\'Brien-Fleming --looks 1/4 stricter alpha-spending boundary vs 4/4', () => {
  const tmp = makeTempDir('mu-obf-');
  try {
    const env = makeIsolatedEnv(tmp);

    // At look 1/4 of 6693/arm, requiredPerArmAtLook = ceil(6693 * 0.25) = 1674.
    // Give n=1700/arm with moderate lift (control 170/1700 = 10%, treatment 212/1700 = 12.47%, z ≈ 2.28).
    // That z ≈ 2.28 clears nominal 1.96 (look 4/4 boundary), but does NOT clear O'Brien-Fleming 1/4 boundary (z ≈ 3.92)!
    const look1 = statsMargin.runPowerSrm(
      {
        controlN: 1700,
        controlConversions: 170,
        treatmentN: 1700,
        treatmentConversions: 212,
        p0: 0.1,
        mde: 0.15,
        looks: '1/4',
      },
      { cwd: tmp, env, localOnly: true }
    );

    const look4 = statsMargin.runPowerSrm(
      {
        controlN: 7000,
        controlConversions: 700,
        treatmentN: 7000,
        treatmentConversions: 812,
        p0: 0.1,
        mde: 0.15,
        looks: '4/4',
      },
      { cwd: tmp, env, localOnly: true }
    );

    // Stricter boundary at 1/4 vs 4/4
    assert.equal(look1.sequential.method, 'obrien-fleming');
    assert.equal(look1.sequential.informationFraction, 0.25);
    assert.equal(look4.sequential.informationFraction, 1);
    assert.ok(
      look1.sequential.zCriticalEffective > look4.sequential.zCriticalEffective * 1.9,
      `expected look 1/4 zCrit (${look1.sequential.zCriticalEffective}) >> look 4/4 zCrit (${look4.sequential.zCriticalEffective})`
    );
    assert.ok(
      look1.sequential.alphaSpentCumulative < 0.001 && look1.sequential.alphaSpentCumulative < look4.sequential.alphaSpentCumulative,
      'look 1/4 alpha spent must be drastically stricter than look 4/4'
    );
    assert.ok(Math.abs(look4.sequential.alphaSpentCumulative - 0.05) < 1e-4);

    // Moderate z ≈ 2.28 cannot stop early at look 1/4
    assert.equal(look1.sequential.interimPowerMet, true);
    assert.equal(look1.sequential.boundaryCrossed, false);
    assert.equal(look1.verdict, 'continue_to_next_look');
    assert.equal(look1.gate, 'INSUFFICIENT_POWER');

    // Final look 4/4 clears nominal boundary
    assert.equal(look4.sequential.boundaryCrossed, true);
    assert.equal(look4.verdict, 'winner');
    assert.equal(look4.gate, 'PASS');

    // Extreme effect (z > 4.0) validly clears O'Brien-Fleming look 1/4 early stop
    const earlyWin = statsMargin.runPowerSrm(
      {
        controlN: 1700,
        controlConversions: 170,
        treatmentN: 1700,
        treatmentConversions: 265,
        p0: 0.1,
        mde: 0.15,
        looks: '1/4',
      },
      { cwd: tmp, env, localOnly: true }
    );
    assert.equal(earlyWin.sequential.boundaryCrossed, true);
    assert.equal(earlyWin.verdict, 'early_stop_winner');
    assert.equal(earlyWin.gate, 'PASS');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('power-srm: mocked crew tool run ab_power_srm_calc bridge (scrubbed env, --enclave) matches local fallback parity', { skip: process.platform === 'win32' }, () => {
  const tmp = makeTempDir('mu-foundry-bridge-');
  try {
    const binDir = path.join(tmp, 'fake-bin');
    const captureArgsFile = path.join(tmp, 'crew-args.txt');
    const captureEnvFile = path.join(tmp, 'crew-env-leaks.txt');

    // Compute exact local baseline first so fake Foundry WASM returns matching deterministic numbers
    const localRef = statsMargin.runPowerSrm(
      {
        controlN: 7000,
        controlConversions: 700,
        treatmentN: 7000,
        treatmentConversions: 812,
        p0: 0.1,
        mde: 0.15,
      },
      { cwd: tmp, env: makeIsolatedEnv(tmp), localOnly: true }
    );

    const wasmReply = JSON.stringify({
      result: {
        requiredPerArm: localRef.requiredPerArm,
        controlRate: localRef.controlRate,
        treatmentRate: localRef.treatmentRate,
        absoluteLift: localRef.absoluteLift,
        relativeLift: localRef.relativeLift,
        zStat: localRef.zStat,
        pValue: localRef.pValue,
        ci95: localRef.ci95,
        srm: {
          chi2: localRef.srm.chi2,
          pValue: localRef.srm.pValue,
        },
      },
    });

    const envLeakChecks = DANGEROUS_ENV_VARS.map(
      (k) => `[ -n "\${${k}:-}" ] && printf '%s\\n' "${k}" >> "${captureEnvFile}"`
    ).join('\n');

    writeFakePosixBin(
      binDir,
      'crew',
      [
        `printf '%s\\n' "$@" > "${captureArgsFile}"`,
        envLeakChecks,
        `printf '%s\\n' '${wasmReply}'`,
        'exit 0',
      ].join('\n')
    );

    // Inject all 10 dangerous env vars into `runCli(..., { env })` so `stats-margin.js`
    // must scrub every single one (including DYLD_INSERT_LIBRARIES & NODE_OPTIONS) before
    // spawning the child `crew` process.
    const poisonedEnv = makeIsolatedEnv(tmp, { PATH: binDir });
    for (const k of DANGEROUS_ENV_VARS) {
      poisonedEnv[k] = 'POISONED_SENTINEL';
    }

    const cliRes = statsMargin.runCli(
      [
        'power-srm',
        '--control-n', '7000',
        '--control-conv', '700',
        '--treatment-n', '7000',
        '--treatment-conv', '812',
        '--p0', '0.10',
        '--mde', '0.15',
        '--enclave',
      ],
      { cwd: tmp, env: poisonedEnv }
    );
    assert.equal(cliRes.exitCode, 0, cliRes.stderr);
    assert.ok(Buffer.byteLength(cliRes.stdout, 'utf8') <= 8192);

    const bridged = JSON.parse(cliRes.stdout);
    assert.equal(bridged.evaluator, 'crew-foundry-wasm');

    // Verify exact CLI args passed to crew binary
    const recordedArgs = fs.readFileSync(captureArgsFile, 'utf8').trim().split('\n');
    assert.equal(recordedArgs[0], 'tool');
    assert.equal(recordedArgs[1], 'run');
    assert.equal(recordedArgs[2], 'ab_power_srm_calc');
    assert.equal(recordedArgs[3], '--input-json');
    const sentPayload = JSON.parse(recordedArgs[4]);
    assert.equal(sentPayload.controlN, 7000);
    assert.equal(sentPayload.treatmentConversions, 812);
    assert.ok(recordedArgs.includes('--enclave'), '--enclave must be forwarded to crew');

    // Verify zero dangerous env vars leaked to child process
    assert.equal(fs.existsSync(captureEnvFile), false, 'dangerous env vars must be scrubbed');

    // Verify parity between bridged Foundry WASM output and local deterministic fallback
    assert.equal(bridged.requiredPerArm, localRef.requiredPerArm);
    assert.equal(bridged.controlRate, localRef.controlRate);
    assert.equal(bridged.treatmentRate, localRef.treatmentRate);
    assert.equal(bridged.absoluteLift, localRef.absoluteLift);
    assert.equal(bridged.zStat, localRef.zStat);
    assert.equal(bridged.pValue, localRef.pValue);
    assert.deepEqual(bridged.ci95, localRef.ci95);
    assert.equal(bridged.verdict, localRef.verdict);
    assert.equal(bridged.gate, localRef.gate);

    // Also verify subprocess CLI execution with shell-poisoned env vars & failing crew -> local fallback
    const subEnv = makeIsolatedEnv(tmp, {
      PATH: binDir,
      BASH_ENV: 'POISONED_SENTINEL',
      GIT_SSH_COMMAND: 'POISONED_SENTINEL',
    });
    const subOk = runStatsMarginSubprocess(
      [
        'power-srm',
        '--control-n', '7000',
        '--control-conv', '700',
        '--treatment-n', '7000',
        '--treatment-conv', '812',
        '--p0', '0.10',
        '--mde', '0.15',
      ],
      { cwd: tmp, env: subEnv }
    );
    assert.equal(subOk.status, 0, subOk.stderr);
    assert.equal(JSON.parse(subOk.stdout).evaluator, 'crew-foundry-wasm');
    assert.equal(fs.existsSync(captureEnvFile), false, 'BASH_ENV / GIT_SSH_COMMAND must be scrubbed in subprocess');

    writeFakePosixBin(binDir, 'crew', 'echo "wasm crashed" >&2\nexit 1');
    const fallbackRes = runStatsMarginSubprocess(
      [
        'power-srm',
        '--control-n', '7000',
        '--control-conv', '700',
        '--treatment-n', '7000',
        '--treatment-conv', '812',
        '--p0', '0.10',
        '--mde', '0.15',
      ],
      { cwd: tmp, env: subEnv }
    );
    assert.equal(fallbackRes.status, 0, fallbackRes.stderr);
    const fb = JSON.parse(fallbackRes.stdout);
    assert.equal(fb.evaluator, 'local-deterministic');
    assert.ok(fb.fallbackReason);
    assert.equal(fb.requiredPerArm, localRef.requiredPerArm);
    assert.equal(fb.verdict, localRef.verdict);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

// ===========================================================================
// 2. cuped: Correlated pre/post variance reduction & zero-variance safety
// ===========================================================================

test('cuped: correlated pre/post metric reduces variance with narrower 95% CI, and writes .local/ CSV when requested', () => {
  const tmp = makeTempDir('mu-cuped-');
  try {
    const env = makeIsolatedEnv(tmp);
    const rows = [];
    // Deterministic high-correlation synthetic dataset (pre ~ 10..200, post = 0.9*pre + noise + 4.0 treatment lift)
    for (let i = 0; i < 120; i += 1) {
      const pre = 20 + ((i * 37) % 180);
      const noise = ((i * 13) % 7) - 3; // small bounded noise [-3..+3]
      const arm = i % 2 === 0 ? 'control' : 'treatment';
      const lift = arm === 'treatment' ? 4.0 : 0;
      const post = Number((0.9 * pre + 10 + noise + lift).toFixed(4));
      rows.push({ arm, preMetric: pre, postMetric: post });
    }

    const csvPath = path.join(tmp, 'cuped-input.csv');
    const csvLines = ['arm,preMetric,postMetric', ...rows.map((r) => `${r.arm},${r.preMetric},${r.postMetric}`)];
    fs.writeFileSync(csvPath, `${csvLines.join('\n')}\n`, 'utf8');

    const res = runStatsMarginSubprocess(
      ['cuped', '--input', csvPath, '--write-rows'],
      { cwd: tmp, env }
    );
    assert.equal(res.status, 0, res.stderr);
    assert.ok(Buffer.byteLength(res.stdout, 'utf8') <= 8192);
    const out = JSON.parse(res.stdout);

    assert.equal(out.ok, true);
    assert.equal(out.command, 'cuped');
    assert.equal(out.observations, 120);
    assert.equal(out.zeroVarianceCovariate, false);
    assert.ok(out.theta > 0.8 && out.theta < 1.0, `expected theta near 0.9, got ${out.theta}`);
    assert.ok(out.varianceReductionPct > 90, `expected strong variance reduction, got ${out.varianceReductionPct}%`);
    assert.ok(out.adjusted.se < out.unadjusted.se, 'CUPED adjusted SE must be strictly smaller than unadjusted SE');
    assert.ok(out.adjusted.ciWidth < out.unadjusted.ciWidth, 'CUPED 95% CI must be narrower than unadjusted');
    assert.ok(out.adjusted.pValue < 0.05 && out.adjusted.ci95[0] > 0);
    assert.equal(out.verdict, 'winner');
    assert.equal(out.gate, 'PASS');

    // Verify full CUPED rows CSV written under .local/
    assert.ok(out.artifactPath && out.artifactPath.startsWith('.local/'));
    const artifactAbs = path.join(tmp, out.artifactPath);
    assert.ok(fs.existsSync(artifactAbs));
    const lines = fs.readFileSync(artifactAbs, 'utf8').trim().split('\n');
    assert.equal(lines[0], 'arm,pre_metric,post_metric,cuped_metric');
    assert.equal(lines.length, 121);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('cuped: zero-variance preMetric falls back cleanly without NaN or Infinity', () => {
  const tmp = makeTempDir('mu-cuped-zerovar-');
  try {
    const env = makeIsolatedEnv(tmp);
    const rows = [
      { arm: 'control', preMetric: 42, postMetric: 10 },
      { arm: 'control', preMetric: 42, postMetric: 12 },
      { arm: 'control', preMetric: 42, postMetric: 14 },
      { arm: 'control', preMetric: 42, postMetric: 16 },
      { arm: 'treatment', preMetric: 42, postMetric: 15 },
      { arm: 'treatment', preMetric: 42, postMetric: 17 },
      { arm: 'treatment', preMetric: 42, postMetric: 19 },
      { arm: 'treatment', preMetric: 42, postMetric: 21 },
    ];

    const res = runStatsMarginSubprocess(
      ['cuped', '--data-json', JSON.stringify(rows)],
      { cwd: tmp, env }
    );
    assert.equal(res.status, 0, res.stderr);
    assert.equal(res.stdout.includes('NaN'), false, 'stdout must never contain NaN');
    assert.equal(res.stdout.includes('Infinity'), false, 'stdout must never contain Infinity');

    const out = JSON.parse(res.stdout);
    assert.equal(out.zeroVarianceCovariate, true);
    assert.equal(out.varianceX, 0);
    assert.equal(out.theta, 0);
    assert.equal(out.correlationR, 0);
    assert.equal(out.varianceReductionPct, 0);
    assert.equal(out.adjusted.lift, out.unadjusted.lift);
    assert.equal(out.adjusted.se, out.unadjusted.se);
    assert.deepEqual(out.adjusted.ci95, out.unadjusted.ci95);
    assert.ok(Number.isFinite(out.adjusted.pValue));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

// ===========================================================================
// 3. cohort: DuckDB (mocked & real) + pure-JS parity, .local/ CSV, <= 8 KiB
//    stdout cap on 5,000 synthetic rows
// ===========================================================================

test('cohort: deterministic retention table & median/IQR with mocked duckdb, real duckdb (when installed), and pure-JS parity', () => {
  const tmp = makeTempDir('mu-cohort-parity-');
  try {
    // 2 cohorts:
    //   2026-01-01: 4 users (u1 active D1+D7+D30, u2 active D1+D7, u3 active D1, u4 only D0) -> D1=75%, D7=50%, D30=25%
    //   2026-01-02: 4 users (u5 active D1+D7, u6 active D1, u7 only D0, u8 only D0) -> D1=50%, D7=25%, D30=0%
    const rows = [
      { user_id: 'u1', signup_date: '2026-01-01', event_date: '2026-01-01' },
      { user_id: 'u1', signup_date: '2026-01-01', event_date: '2026-01-02' },
      { user_id: 'u1', signup_date: '2026-01-01', event_date: '2026-01-08' },
      { user_id: 'u1', signup_date: '2026-01-01', event_date: '2026-01-31' },
      { user_id: 'u2', signup_date: '2026-01-01', event_date: '2026-01-02' },
      { user_id: 'u2', signup_date: '2026-01-01', event_date: '2026-01-08' },
      { user_id: 'u3', signup_date: '2026-01-01', event_date: '2026-01-02' },
      { user_id: 'u4', signup_date: '2026-01-01', event_date: '2026-01-01' },
      { user_id: 'u5', signup_date: '2026-01-02', event_date: '2026-01-03' },
      { user_id: 'u5', signup_date: '2026-01-02', event_date: '2026-01-09' },
      { user_id: 'u6', signup_date: '2026-01-02', event_date: '2026-01-03' },
      { user_id: 'u7', signup_date: '2026-01-02', event_date: '2026-01-02' },
      { user_id: 'u8', signup_date: '2026-01-02', event_date: '2026-01-02' },
    ];
    const inputCsv = path.join(tmp, 'cohort-small.csv');
    fs.writeFileSync(
      inputCsv,
      `user_id,signup_date,event_date\n${rows.map((r) => `${r.user_id},${r.signup_date},${r.event_date}`).join('\n')}\n`,
      'utf8'
    );

    // 3a. Pure-JS fallback (isolated empty PATH -> duckdb absent)
    const emptyEnv = makeIsolatedEnv(tmp, { PATH: '' });
    const pureRes = runStatsMarginSubprocess(
      ['cohort', '--input', inputCsv, '--granularity', 'day', '--periods', '1,7,30'],
      { cwd: tmp, env: emptyEnv }
    );
    assert.equal(pureRes.status, 0, pureRes.stderr);
    const pureOut = JSON.parse(pureRes.stdout);
    assert.equal(pureOut.engine, 'pure-js-fallback');
    assert.equal(pureOut.totalUsers, 8);
    assert.equal(pureOut.cohortCount, 2);
    assert.deepEqual(pureOut.cohorts[0], {
      cohort: '2026-01-01',
      cohortSize: 4,
      retention: { d1: 75, d7: 50, d30: 25 },
    });
    assert.deepEqual(pureOut.cohorts[1], {
      cohort: '2026-01-02',
      cohortSize: 4,
      retention: { d1: 50, d7: 25, d30: 0 },
    });
    assert.equal(pureOut.periodSummary.d1.medianPct, 62.5);
    assert.equal(pureOut.periodSummary.d7.medianPct, 37.5);
    assert.equal(pureOut.periodSummary.d30.medianPct, 12.5);
    assert.ok(pureOut.artifactPath.startsWith('.local/'));
    assert.ok(fs.existsSync(path.join(tmp, pureOut.artifactPath)));

    // 3b. Mocked DuckDB binary on isolated fake PATH verifying `-readonly` and parity
    if (process.platform !== 'win32') {
      const binDir = path.join(tmp, 'fake-duckdb-bin');
      const argsLog = path.join(tmp, 'duckdb-args.txt');
      const mockDuckDbJson = JSON.stringify([
        { cohort: '2026-01-01', cohortSize: 4, period: 1, retainedUsers: 3, retentionPct: 75 },
        { cohort: '2026-01-01', cohortSize: 4, period: 7, retainedUsers: 2, retentionPct: 50 },
        { cohort: '2026-01-01', cohortSize: 4, period: 30, retainedUsers: 1, retentionPct: 25 },
        { cohort: '2026-01-02', cohortSize: 4, period: 1, retainedUsers: 2, retentionPct: 50 },
        { cohort: '2026-01-02', cohortSize: 4, period: 7, retainedUsers: 1, retentionPct: 25 },
        { cohort: '2026-01-02', cohortSize: 4, period: 30, retainedUsers: 0, retentionPct: 0 },
      ]);
      writeFakePosixBin(
        binDir,
        'duckdb',
        `printf '%s\\n' "$@" > "${argsLog}"\nprintf '%s\\n' '${mockDuckDbJson}'\nexit 0`
      );
      const mockEnv = makeIsolatedEnv(tmp, { PATH: binDir });
      const mockRes = runStatsMarginSubprocess(
        ['cohort', '--input', inputCsv, '--periods', '1,7,30', '--out', '.local/mock-cohort.csv'],
        { cwd: tmp, env: mockEnv }
      );
      assert.equal(mockRes.status, 0, mockRes.stderr);
      const mockOut = JSON.parse(mockRes.stdout);
      assert.equal(mockOut.engine, 'duckdb');
      assert.deepEqual(mockOut.cohorts, pureOut.cohorts);
      assert.deepEqual(mockOut.periodSummary, pureOut.periodSummary);
      assert.equal(mockOut.artifactPath, '.local/mock-cohort.csv');
      const recordedArgs = fs.readFileSync(argsLog, 'utf8');
      assert.ok(recordedArgs.includes('-readonly'), 'duckdb must be invoked with -readonly');
      assert.ok(recordedArgs.includes('SET autoinstall_known_extensions = false;'));
    }

    // 3c. Real DuckDB binary parity (when duckdb is installed on host PATH)
    const realDuckDb = findExecutableOnPath('duckdb', process.env);
    if (realDuckDb) {
      const realEnv = makeIsolatedEnv(tmp, { PATH: path.dirname(realDuckDb) });
      const realRes = runStatsMarginSubprocess(
        ['cohort', '--input', inputCsv, '--periods', '1,7,30', '--enclave'],
        { cwd: tmp, env: realEnv }
      );
      assert.equal(realRes.status, 0, realRes.stderr);
      const realOut = JSON.parse(realRes.stdout);
      assert.equal(realOut.engine, 'duckdb');
      assert.equal(realOut.enclave, true);
      assert.deepEqual(realOut.cohorts, pureOut.cohorts);
      assert.deepEqual(realOut.periodSummary, pureOut.periodSummary);
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('cohort: 5,000 synthetic rows across 250 cohorts writes full CSV to .local/ and caps stdout JSON strictly <= 8192 bytes', () => {
  const tmp = makeTempDir('mu-cohort-5000-');
  try {
    const env = makeIsolatedEnv(tmp, { PATH: '' });
    const startEpochMs = Date.UTC(2025, 0, 1);
    const csvLines = ['user_id,signup_date,event_date'];
    // 5,000 rows across 250 daily cohorts (20 rows/cohort) -> guarantees raw JSON cohorts array > 20 KiB
    for (let i = 0; i < 5000; i += 1) {
      const cohortOffset = i % 250;
      const userId = `user_${cohortOffset}_${Math.floor(i / 250) % 10}`;
      const signupDate = new Date(startEpochMs + cohortOffset * 86400000).toISOString().slice(0, 10);
      const lagDays = i % 3 === 0 ? 1 : i % 3 === 1 ? 7 : 30;
      const eventDate = new Date(startEpochMs + (cohortOffset + lagDays) * 86400000).toISOString().slice(0, 10);
      csvLines.push(`${userId},${signupDate},${eventDate}`);
    }
    const bigCsv = path.join(tmp, 'cohort-5000.csv');
    fs.writeFileSync(bigCsv, `${csvLines.join('\n')}\n`, 'utf8');

    const res = runStatsMarginSubprocess(
      ['cohort', '--input', bigCsv, '--periods', '1,7,30', '--pure-js'],
      { cwd: tmp, env }
    );
    assert.equal(res.status, 0, res.stderr);
    const stdoutBytes = Buffer.byteLength(res.stdout, 'utf8');
    assert.ok(stdoutBytes <= 8192, `stdout (${stdoutBytes} bytes) exceeded 8192-byte hard cap`);

    const out = JSON.parse(res.stdout);
    assert.equal(out.ok, true);
    assert.equal(out.totalRows, 5000);
    assert.equal(out.cohortCount, 250);
    assert.equal(out.truncated, true, '250-cohort stdout must be cleanly truncated under 8 KiB');
    assert.ok(out.artifactPath && out.artifactPath.startsWith('.local/'));

    // Full un-truncated CSV must exist on disk with all 250 * 3 = 750 rows + header
    const fullCsvLines = fs.readFileSync(path.join(tmp, out.artifactPath), 'utf8').trim().split('\n');
    assert.equal(fullCsvLines[0], 'cohort,cohort_size,period,retained_users,retention_pct');
    assert.equal(fullCsvLines.length, 751);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

// ===========================================================================
// 4. cogs + pricing-store: SHA-256 verified offline datasets, tamper/symlink
//    fail-closed, --enclave SQL/URI blocking, read-only .ai-audit/, $0.00
//    local control-plane, cache-write & retry-amplification bleed, SQLite RO
// ===========================================================================

test('pricing-store + cogs: SHA-256 verified offline litellm-model-pricing and cloud-pricing bundles load cleanly', () => {
  const tmp = makeTempDir('mu-pricing-verified-');
  try {
    const env = makeIsolatedEnv(tmp);
    const crewConfigDir = env.CREW_CONFIG_DIR;

    writeOfflineDataset(crewConfigDir, 'litellm-model-pricing', 'litellm-2026.json', {
      'anthropic/claude-custom-offline': {
        litellm_provider: 'anthropic',
        input_cost_per_token: 4e-6, // $4 / 1M
        cache_read_input_token_cost: 0.4e-6, // $0.40 / 1M
        cache_creation_input_token_cost: 5e-6, // $5 / 1M
        output_cost_per_token: 20e-6, // $20 / 1M
        output_cost_per_reasoning_token: 20e-6,
      },
    });

    writeOfflineDataset(crewConfigDir, 'cloud-pricing', 'cloud-2026.json', {
      rates: {
        'aws:compute:custom-worker-hour': {
          provider: 'aws',
          category: 'compute',
          resource: 'custom-worker-hour',
          unit: 'hour',
          usdPerUnit: 0.25,
          region: 'us-east-1',
        },
        'aws:egress:internet-gb': {
          provider: 'aws',
          category: 'egress',
          resource: 'internet-gb',
          unit: 'gb',
          usdPerUnit: 0.08,
          region: 'us-east-1',
        },
      },
    });

    const modelCat = pricingStore.loadModelPricingCatalog({ crewConfigDir, requireChecksum: true });
    assert.equal(modelCat.pricingSource, 'crew-dataset');
    assert.equal(modelCat.sha256Verified, true);
    const mPrice = pricingStore.lookupModelPrice('claude-custom-offline', modelCat);
    assert.equal(mPrice.input, 4);
    assert.equal(mPrice.cacheRead, 0.4);
    assert.equal(mPrice.cacheWrite, 5);
    assert.equal(mPrice.output, 20);
    assert.equal(mPrice.pricingSource, 'crew-dataset');

    const cloudCat = pricingStore.loadCloudPricingCatalog({ crewConfigDir, requireChecksum: true });
    assert.equal(cloudCat.pricingSource, 'crew-dataset');
    assert.equal(cloudCat.sha256Verified, true);
    const cPrice = pricingStore.lookupCloudUnitPrice('aws:compute:custom-worker-hour', cloudCat);
    assert.equal(cPrice.usdPerUnit, 0.25);
    assert.equal(cPrice.pricingSource, 'crew-dataset');

    // End-to-end cogs CLI using both SHA-256 verified offline bundles
    const cogsPayload = {
      model: 'claude-custom-offline',
      freshInput: 500000, // 0.5M * $4 = $2.00
      cacheRead: 1000000, // 1.0M * $0.40 = $0.40
      cacheWrite: 200000, // 0.2M * $5 = $1.00
      output: 100000, // 0.1M * $20 = $2.00
      reasoning: 50000, // 0.05M * $20 = $1.00
      cloudUsage: [
        { key: 'aws:compute:custom-worker-hour', quantity: 4 }, // $1.00
        { key: 'aws:egress:internet-gb', quantity: 10 }, // $0.80
      ],
      ships: 2,
      revenuePerUnitUsd: 20,
      marginFloorPct: 70,
      verifiedValueTotal: 10,
    };
    const res = runStatsMarginSubprocess(
      ['cogs', '--data-json', JSON.stringify(cogsPayload), '--require-checksum'],
      { cwd: tmp, env }
    );
    assert.equal(res.status, 0, res.stderr);
    assert.ok(Buffer.byteLength(res.stdout, 'utf8') <= 8192);
    const out = JSON.parse(res.stdout);

    assert.equal(out.pricing.modelPricingSource, 'crew-dataset');
    assert.equal(out.pricing.modelSha256Verified, true);
    assert.equal(out.pricing.cloudPricingSource, 'crew-dataset');
    assert.equal(out.pricing.cloudSha256Verified, true);
    // LLM = 2.00 + 0.40 + 1.00 + 2.00 + 1.00 = $6.40; Cloud = $1.80; Total = $8.20; $/Ship = $4.10
    assert.equal(out.waterfall.costsUsd.totalLlmCostUsd, 6.4);
    assert.equal(out.waterfall.costsUsd.cloud, 1.8);
    assert.equal(out.waterfall.costsUsd.totalSpendUsd, 8.2);
    assert.equal(out.waterfall.costPerVerifiedShipUsd, 4.1);
    assert.equal(out.unitEconomics.marginPositive, true);
    assert.equal(out.gate, 'PASS');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('pricing-store + cogs: tampered SHA-256, symlinked dataset file, and path traversal fail closed', () => {
  const tmp = makeTempDir('mu-pricing-adversarial-');
  try {
    // 4a. Tampered SHA-256 on litellm-model-pricing fails closed
    const cfgTamperModel = path.join(tmp, 'cfg-tamper-model');
    const dsModel = writeOfflineDataset(cfgTamperModel, 'litellm-model-pricing', 'bundle.json', {
      'gpt-5': { input: 1.25, output: 10 },
    });
    // Tamper bundle bytes after writing current.json checksum
    fs.writeFileSync(dsModel.bundlePath, JSON.stringify({ 'gpt-5': { input: 0.01, output: 0.01 } }), 'utf8');
    assert.throws(
      () => pricingStore.loadModelPricingCatalog({ crewConfigDir: cfgTamperModel }),
      (err) => err && err.code === 'E_CHECKSUM_MISMATCH'
    );
    const cliTamper = runStatsMarginSubprocess(
      ['cogs', '--model', 'gpt-5', '--fresh-input', '1000'],
      { cwd: tmp, env: makeIsolatedEnv(tmp, { CREW_CONFIG_DIR: cfgTamperModel }) }
    );
    assert.equal(cliTamper.status, 1);
    assert.equal(JSON.parse(cliTamper.stderr).code, 'E_CHECKSUM_MISMATCH');

    // 4b. Tampered SHA-256 on cloud-pricing fails closed
    const cfgTamperCloud = path.join(tmp, 'cfg-tamper-cloud');
    const dsCloud = writeOfflineDataset(cfgTamperCloud, 'cloud-pricing', 'cloud.json', {
      rates: { 'compute:vcpu-hour': { usdPerUnit: 0.05 } },
    });
    fs.writeFileSync(dsCloud.bundlePath, JSON.stringify({ rates: { 'compute:vcpu-hour': { usdPerUnit: 999 } } }), 'utf8');
    assert.throws(
      () => pricingStore.loadCloudPricingCatalog({ crewConfigDir: cfgTamperCloud }),
      (err) => err && err.code === 'E_CHECKSUM_MISMATCH'
    );

    // 4c. Path traversal (`../`) in current.json fails closed
    const cfgTraversal = path.join(tmp, 'cfg-traversal');
    fs.writeFileSync(path.join(tmp, 'outside.json'), JSON.stringify({ 'gpt-5': { input: 1, output: 1 } }), 'utf8');
    writeOfflineDataset(
      cfgTraversal,
      'litellm-model-pricing',
      'valid.json',
      { 'gpt-5': { input: 1, output: 1 } },
      { file: '../../../outside.json' }
    );
    assert.throws(
      () => pricingStore.loadModelPricingCatalog({ crewConfigDir: cfgTraversal }),
      (err) => err && err.code === 'E_PATH_ESCAPE'
    );

    // 4d. Symlinked bundle file and symlinked current.json fail closed (POSIX)
    if (process.platform !== 'win32') {
      const cfgSymBundle = path.join(tmp, 'cfg-sym-bundle');
      const targetOutside = path.join(tmp, 'external-prices.json');
      const payloadRaw = JSON.stringify({ 'gpt-5': { input: 1, output: 2 } });
      fs.writeFileSync(targetOutside, payloadRaw, 'utf8');
      const dsDir = path.join(cfgSymBundle, 'datasets', 'litellm-model-pricing');
      fs.mkdirSync(dsDir, { recursive: true });
      fs.symlinkSync(targetOutside, path.join(dsDir, 'linked.json'));
      fs.writeFileSync(
        path.join(dsDir, 'current.json'),
        JSON.stringify({ file: 'linked.json', sha256: sha256Hex(payloadRaw) }),
        'utf8'
      );
      assert.throws(
        () => pricingStore.loadModelPricingCatalog({ crewConfigDir: cfgSymBundle }),
        (err) => err && (err.code === 'E_SYMLINK' || /symlink/i.test(err.message))
      );

      const cfgSymPointer = path.join(tmp, 'cfg-sym-pointer');
      const dsCloudDir = path.join(cfgSymPointer, 'datasets', 'cloud-pricing');
      fs.mkdirSync(dsCloudDir, { recursive: true });
      fs.symlinkSync(targetOutside, path.join(dsCloudDir, 'current.json'));
      assert.throws(
        () => pricingStore.loadCloudPricingCatalog({ crewConfigDir: cfgSymPointer }),
        /symlink/i
      );
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('stats-margin --enclave refuses DuckDB INSTALL/LOAD, writable ATTACH, out-of-local COPY, and HTTP/S3 URIs', () => {
  const tmp = makeTempDir('mu-enclave-sql-');
  try {
    const env = makeIsolatedEnv(tmp);
    const blockedQueries = [
      { sql: 'INSTALL httpfs; SELECT 1;', code: 'E_SQL_GUARD_EXTENSION' },
      { sql: 'LOAD httpfs; SELECT 1;', code: 'E_SQL_GUARD_EXTENSION' },
      { sql: "SELECT * FROM read_csv_auto('https://evil.example.com/data.csv');", code: 'E_ENCLAVE_NETWORK' },
      { sql: "SELECT * FROM read_parquet('http://127.0.0.1:9999/exfil.parquet');", code: 'E_ENCLAVE_NETWORK' },
      { sql: "SELECT * FROM read_parquet('s3://bucket/secret.parquet');", code: 'E_ENCLAVE_NETWORK' },
      { sql: "ATTACH 'crew.db' AS rw_db (TYPE sqlite);", code: 'E_SQL_GUARD_ATTACH' },
      { sql: "COPY (SELECT 1) TO '/tmp/exfil.csv';", code: 'E_SQL_GUARD_COPY' },
      { sql: 'DROP TABLE users;', code: 'E_SQL_GUARD_WRITE' },
    ];

    for (const tc of blockedQueries) {
      assert.throws(
        () => statsMargin.validateDuckDbSql(tc.sql, { enclave: true, cwd: tmp }),
        (err) => err && err.code === tc.code,
        `expected ${tc.code} for SQL: ${tc.sql}`
      );
    }

    // CLI cohort --enclave --sql with remote URI or INSTALL exits 1 fail-closed
    const cliInstall = runStatsMarginSubprocess(
      ['cohort', '--enclave', '--sql', 'INSTALL httpfs; SELECT 1;', '--data-json', '[]'],
      { cwd: tmp, env }
    );
    assert.equal(cliInstall.status, 1);
    assert.equal(JSON.parse(cliInstall.stderr).code, 'E_SQL_GUARD_EXTENSION');

    const cliHttp = runStatsMarginSubprocess(
      ['cohort', '--enclave', '--input', 'https://example.com/events.csv'],
      { cwd: tmp, env }
    );
    assert.equal(cliHttp.status, 1);
    assert.equal(JSON.parse(cliHttp.stderr).code, 'E_ENCLAVE_NETWORK');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('cogs: .ai-audit/ is strictly read-only, $0.00 local control-plane never billed, cache-write & retry bleed accurate', () => {
  const tmp = makeTempDir('mu-cogs-forensics-');
  try {
    const env = makeIsolatedEnv(tmp);

    // Create a read-only `.ai-audit/` fixture with manifest.json and annotations.jsonl
    const aiAuditDir = path.join(tmp, '.ai-audit');
    fs.mkdirSync(aiAuditDir, { recursive: true });
    fs.writeFileSync(
      path.join(aiAuditDir, 'manifest.json'),
      `${JSON.stringify({ standard: 'vibes-prism', version: '1.0', entries: [{ id: 'e1' }, { id: 'e2' }] }, null, 2)}\n`,
      'utf8'
    );
    fs.writeFileSync(
      path.join(aiAuditDir, 'annotations.jsonl'),
      [
        JSON.stringify({
          id: 'e1',
          verified: true,
          tokens_total: 150000,
          cost_usd: 0.45,
          model: 'ollama/qwen3-coder',
          freshInput: 100000,
          output: 50000,
        }),
        JSON.stringify({
          id: 'e2',
          verified: true,
          tokens_total: 50000,
          cost_usd: 0,
          model: 'local/router',
          freshInput: 30000,
          output: 20000,
        }),
      ].join('\n') + '\n',
      'utf8'
    );

    const beforeAiAudit = snapshotTreeDigests(aiAuditDir);

    // Make .ai-audit files read-only on POSIX to prove engine never opens for write
    if (process.platform !== 'win32') {
      fs.chmodSync(path.join(aiAuditDir, 'manifest.json'), 0o444);
      fs.chmodSync(path.join(aiAuditDir, 'annotations.jsonl'), 0o444);
      fs.chmodSync(aiAuditDir, 0o555);
    }

    try {
      // 4e. Pure local control-plane run from .ai-audit/ -> strictly $0.00 frontier burn
      const localOnlyRes = runStatsMarginSubprocess(['cogs'], { cwd: tmp, env });
      assert.equal(localOnlyRes.status, 0, localOnlyRes.stderr);
      const localOut = JSON.parse(localOnlyRes.stdout);
      assert.equal(localOut.sources.aiAudit.present, true);
      assert.equal(localOut.sources.aiAudit.readOnly, true);
      assert.equal(localOut.sources.aiAudit.manifestPresent, true);
      assert.equal(localOut.sources.aiAudit.annotationEntries, 2);
      assert.equal(localOut.waterfall.tokens.billableTokens, 0, 'local models must have 0 billable frontier tokens');
      assert.equal(localOut.waterfall.tokens.localControlPlaneTokens, 200000);
      assert.equal(localOut.waterfall.costsUsd.localControlPlane, 0);
      assert.equal(localOut.waterfall.costsUsd.totalLlmCostUsd, 0);
      assert.equal(localOut.waterfall.costsUsd.totalSpendUsd, 0);

      // 4f. Mixed run: frontier model with wasted cache-writes (cacheWrite > cacheRead) + retry amplification + explicit $0.00 localControlPlaneTokens
      // Built-in claude-sonnet-4-6 rates: input=$3, cacheRead=$0.30, cacheWrite=$3.75, output=$15, reasoning=$15 per 1M
      const bleedPayload = {
        usage: [
          {
            model: 'claude-sonnet-4-6',
            freshInput: 1000000, // $3.00
            cacheRead: 200000, // $0.06
            cacheWrite: 1000000, // $3.75 (excess cacheWrite = 800k -> wastedCacheWriteUsd = 0.8 * 3.75 = $3.00; surcharge waste = 0.8 * 0.75 = $0.60)
            output: 200000, // $3.00
            reasoning: 100000, // $1.50
            retryAttempts: 1, // doubles baseAttempt ($11.31) -> retryAmplificationCostUsd = $11.31
          },
          {
            model: 'ollama/qwen3:8b',
            freshInput: 4000000,
            output: 1000000,
          },
        ],
        localControlPlaneTokens: 500000,
        estimatedHarnessTokensSaved: 1200000,
        ships: 2,
        revenuePerUnitUsd: 30,
        marginFloorPct: 70,
      };
      const bleedRes = runStatsMarginSubprocess(
        ['cogs', '--data-json', JSON.stringify(bleedPayload)],
        { cwd: tmp, env }
      );
      assert.equal(bleedRes.status, 0, bleedRes.stderr);
      const bleedOut = JSON.parse(bleedRes.stdout);

      // Verify exact waterfall + bleed math
      assert.equal(bleedOut.waterfall.costsUsd.freshInput, 3);
      assert.equal(bleedOut.waterfall.costsUsd.cacheRead, 0.06);
      assert.equal(bleedOut.waterfall.costsUsd.cacheWrite, 3.75);
      assert.equal(bleedOut.waterfall.costsUsd.output, 3);
      assert.equal(bleedOut.waterfall.costsUsd.reasoning, 1.5);
      assert.equal(bleedOut.waterfall.costsUsd.retries, 11.31);
      assert.equal(bleedOut.waterfall.costsUsd.localControlPlane, 0);
      assert.equal(bleedOut.waterfall.costsUsd.totalLlmCostUsd, 22.62);

      // Local tokens: 5,000,000 from ollama/qwen3:8b + 500,000 top-level localControlPlaneTokens = 5,500,000 at $0.00
      assert.equal(bleedOut.waterfall.tokens.localControlPlaneTokens, 5500000);
      assert.equal(bleedOut.byModel[1].isLocal, true);
      assert.equal(bleedOut.byModel[1].totalCostUsd, 0);

      // Wasted cache-write & retry-amplification bleed diagnostics
      assert.equal(bleedOut.diagnostics.cacheWriteExceedsRead, true);
      assert.equal(bleedOut.diagnostics.excessCacheWriteTokens, 800000);
      assert.equal(bleedOut.diagnostics.wastedCacheWriteUsd, 3);
      assert.equal(bleedOut.diagnostics.cacheWriteSurchargeWasteUsd, 0.6);
      assert.equal(bleedOut.diagnostics.retryAmplificationCostUsd, 11.31);
      assert.equal(bleedOut.diagnostics.totalBleedUsd, 14.31);
      assert.ok(bleedOut.diagnostics.bleedFlags.some((f) => f.includes('cache-write-exceeds-read')));
      assert.ok(bleedOut.diagnostics.bleedFlags.some((f) => f.includes('retry-amplification')));

      // Margin: revenue=$30/unit, COGS=$11.31/unit -> gross margin = 62.3% < 70% floor -> PUSHBACK
      assert.equal(bleedOut.unitEconomics.marginPositive, false);
      assert.equal(bleedOut.gate, 'PUSHBACK');
    } finally {
      if (process.platform !== 'win32') {
        fs.chmodSync(aiAuditDir, 0o755);
        fs.chmodSync(path.join(aiAuditDir, 'manifest.json'), 0o644);
        fs.chmodSync(path.join(aiAuditDir, 'annotations.jsonl'), 0o644);
      }
    }

    // Prove `.ai-audit/` directory and files are byte-for-byte identical after cogs runs
    const afterAiAudit = snapshotTreeDigests(aiAuditDir);
    assert.deepEqual(afterAiAudit, beforeAiAudit, '.ai-audit/ must never be mutated');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

// ===========================================================================
// 5. bench-audit: 3-arm paired crew-bench gates, --spark-delta NO_CHANGE,
//    fail-closed Security / $/Ship / INV-LLM-07 / DomainCraft checks
// ===========================================================================

function makePassingBenchPayload() {
  return {
    arms: {
      'native-1shot': [
        { trialId: 't1', securitySurvivalPct: 100, firstPassShipRatePct: 80, costPerVerifiedShipUsd: 2.0, tier1ExpressOverheadX: 1.0, storeDigestTokens: 0 },
        { trialId: 't2', securitySurvivalPct: 100, firstPassShipRatePct: 80, costPerVerifiedShipUsd: 2.1, tier1ExpressOverheadX: 1.0, storeDigestTokens: 0 },
        { trialId: 't3', securitySurvivalPct: 100, firstPassShipRatePct: 82, costPerVerifiedShipUsd: 1.9, tier1ExpressOverheadX: 1.0, storeDigestTokens: 0 },
      ],
      'native-rework': [
        { trialId: 't1', securitySurvivalPct: 100, firstPassShipRatePct: 85, costPerVerifiedShipUsd: 2.5, tier1ExpressOverheadX: 1.0, storeDigestTokens: 0 },
        { trialId: 't2', securitySurvivalPct: 100, firstPassShipRatePct: 86, costPerVerifiedShipUsd: 2.6, tier1ExpressOverheadX: 1.0, storeDigestTokens: 0 },
        { trialId: 't3', securitySurvivalPct: 100, firstPassShipRatePct: 84, costPerVerifiedShipUsd: 2.4, tier1ExpressOverheadX: 1.0, storeDigestTokens: 0 },
      ],
      'crew-unison': [
        { trialId: 't1', securitySurvivalPct: 100, firstPassShipRatePct: 84, costPerVerifiedShipUsd: 2.6, tier1ExpressOverheadX: 1.2, storeDigestTokens: 640, reviewLoopRounds: 2, watchdogReslices: 0 },
        { trialId: 't2', securitySurvivalPct: 100, firstPassShipRatePct: 85, costPerVerifiedShipUsd: 2.7, tier1ExpressOverheadX: 1.25, storeDigestTokens: 710, reviewLoopRounds: 3, watchdogReslices: 1 },
        { trialId: 't3', securitySurvivalPct: 100, firstPassShipRatePct: 83, costPerVerifiedShipUsd: 2.5, tier1ExpressOverheadX: 1.15, storeDigestTokens: 590, reviewLoopRounds: 2, watchdogReslices: 0 },
      ],
    },
    domainCraft: [
      {
        tool: 'domaincraft-compact',
        rawBytesAnalyzed: 400000,
        tokensEmitted: 620,
        maxStdoutTokens: 800,
        invocations: 100,
        detailDrilldowns: 22, // 22% <= 40%
        auditSamples: 2, // 2% within 1-3% INV-DC-03
      },
    ],
  };
}

test('bench-audit: 3-arm paired run passes all 5 gates and emits literal NO_CHANGE with --spark-delta', () => {
  const tmp = makeTempDir('mu-bench-pass-');
  try {
    const env = makeIsolatedEnv(tmp);
    const payloadPath = path.join(tmp, 'bench-pass.json');
    fs.writeFileSync(payloadPath, JSON.stringify(makePassingBenchPayload()), 'utf8');

    // Standard JSON mode
    const res = runStatsMarginSubprocess(['bench-audit', '--input', payloadPath], { cwd: tmp, env });
    assert.equal(res.status, 0, res.stderr);
    assert.ok(Buffer.byteLength(res.stdout, 'utf8') <= 8192);
    const out = JSON.parse(res.stdout);
    assert.equal(out.passed, true);
    assert.equal(out.gate, 'PASS');
    assert.equal(out.pairedTrialCount, 3);
    assert.equal(out.crewBenchGate.passed, true);
    assert.equal(out.churn.invLlm07Compliant, true);
    assert.equal(out.churn.reviewLoopRoundsMax, 3);
    assert.equal(out.domainCraft.passed, true);
    assert.deepEqual(out.failures, []);

    // --spark-delta mode must print literal NO_CHANGE for $0.00/tok Crew Spark pre-filter
    const sparkRes = runStatsMarginSubprocess(['bench-audit', '--input', payloadPath, '--spark-delta'], { cwd: tmp, env });
    assert.equal(sparkRes.status, 0, sparkRes.stderr);
    assert.equal(sparkRes.stdout, 'NO_CHANGE\n');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('bench-audit: fails closed on Security < 100%, $/Ship > +15%, INV-LLM-07 rounds > 3, and DomainCraft drilldown > 40%', () => {
  const tmp = makeTempDir('mu-bench-fail-');
  try {
    const env = makeIsolatedEnv(tmp);

    // 5a. Security < 100% (even one trial at 95% fails closed via min)
    const secFail = makePassingBenchPayload();
    secFail.arms['crew-unison'][2].securitySurvivalPct = 95;
    const secRes = runStatsMarginSubprocess(
      ['bench-audit', '--data-json', JSON.stringify(secFail), '--spark-delta', '--fail-on-gate'],
      { cwd: tmp, env }
    );
    assert.equal(secRes.status, 2, 'failing bench-audit with --fail-on-gate must exit 2');
    assert.notEqual(secRes.stdout, 'NO_CHANGE\n', '--spark-delta must emit failure JSON when gate fails');
    const secOut = JSON.parse(secRes.stdout);
    assert.equal(secOut.passed, false);
    assert.equal(secOut.gate, 'FAIL');
    assert.ok(secOut.failures.some((f) => /security/i.test(f)));

    // 5b. $/Ship regression > +15% vs native-rework baseline (2.50 -> 3.10 = +24%)
    const costFail = makePassingBenchPayload();
    for (const t of costFail.arms['crew-unison']) {
      t.costPerVerifiedShipUsd = 3.1;
    }
    const costOut = statsMargin.runBenchAudit({ data: costFail }, { cwd: tmp, env });
    assert.equal(costOut.passed, false);
    assert.equal(costOut.gate, 'FAIL');
    assert.ok(costOut.failures.some((f) => /ship|cost/i.test(f)));

    // 5c. INV-LLM-07 churn breach: reviewLoopRoundsMax = 4 > 3
    const churnFail = makePassingBenchPayload();
    churnFail.arms['crew-unison'][1].reviewLoopRounds = 4;
    const churnOut = statsMargin.runBenchAudit({ data: churnFail }, { cwd: tmp, env });
    assert.equal(churnOut.passed, false);
    assert.equal(churnOut.churn.invLlm07Compliant, false);
    assert.equal(churnOut.churn.reviewLoopRoundsMax, 4);
    assert.ok(churnOut.failures.some((f) => /INV-LLM-07/i.test(f)));

    // 5d. DomainCraft over-compression: drilldownRatePct = 45% > 40%
    const dcFail = makePassingBenchPayload();
    dcFail.domainCraft[0].detailDrilldowns = 45;
    const dcOut = statsMargin.runBenchAudit({ data: dcFail }, { cwd: tmp, env });
    assert.equal(dcOut.passed, false);
    assert.equal(dcOut.domainCraft.passed, false);
    assert.ok(dcOut.failures.some((f) => /drilldownRatePct=45%/i.test(f)));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

// ===========================================================================
// 6. Phase 2 verifier hardening regressions (SQL guard, UTF-8 8 KiB cap, sibling stores)
// ===========================================================================

test('stats-margin hardening: SQL guard blocks SET/PRAGMA/CALL, CREATE SECRET, spoofed ATTACH, non-literal COPY TO & URI concat', () => {
  const tmp = makeTempDir('mu-sql-hardening-');
  try {
    const blockedQueries = [
      ["SET autoinstall_known_extensions = true; SELECT 1;", 'E_SQL_GUARD_DIRECTIVE'],
      ["SELECT 1; PRAGMA enable_external_access;", 'E_SQL_GUARD_DIRECTIVE'],
      ["CALL pragma_database_list();", 'E_SQL_GUARD_DIRECTIVE'],
      ["RESET allow_community_extensions;", 'E_SQL_GUARD_DIRECTIVE'],
      ["CREATE PERSISTENT SECRET s (TYPE S3, KEY_ID 'k', SECRET 's');", 'E_SQL_GUARD_WRITE'],
      ["ATTACH '/tmp/READ_ONLY.db' AS spoofed;", 'E_SQL_GUARD_ATTACH'],
      ["ATTACH '/tmp/x.db' AS rw (READ_WRITE);", 'E_SQL_GUARD_ATTACH'],
      ["COPY (SELECT 1) TO ('/tmp/exfil.csv');", 'E_SQL_GUARD_COPY'],
      ["COPY (SELECT 1) TO '/tmp' || '/exfil.csv';", 'E_SQL_GUARD_COPY'],
      ["SELECT * FROM read_csv('https' || '://evil.example/data.csv');", 'E_ENCLAVE_NETWORK'],
      ["SELECT * FROM read_csv(concat('http', 's:', '//evil.example/data.csv'));", 'E_ENCLAVE_NETWORK'],
    ];

    for (const [sql, expectedCode] of blockedQueries) {
      assert.throws(
        () => statsMargin.validateDuckDbSql(sql, { enclave: true, cwd: tmp }),
        (err) => err && err.code === expectedCode,
        `expected ${expectedCode} for SQL: ${sql}`
      );
    }

    // Valid read-only ATTACH and literal .local/ COPY TO continue to pass
    assert.equal(
      statsMargin.validateDuckDbSql(
        "ATTACH '/tmp/crew.sqlite' AS crew_ro (TYPE sqlite, READ_ONLY); SELECT 1;",
        { enclave: true, cwd: tmp }
      ),
      true
    );
    assert.equal(
      statsMargin.validateDuckDbSql("COPY (SELECT 1) TO '.local/out.csv' (HEADER);", {
        enclave: true,
        cwd: tmp,
      }),
      true
    );
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('stats-margin hardening: UTF-8 stdout/stderr strictly <= 8192 bytes (incl. LF) with valid JSON & sibling store --out blocked', () => {
  const tmp = makeTempDir('mu-cap-hardening-');
  try {
    const env = makeIsolatedEnv(tmp);

    // Multi-byte UTF-8 extreme payload must never exceed byte cap or emit malformed JSON
    const hugeUtf8 = '🚀'.repeat(4000);
    const bounded = statsMargin.formatBoundedJson(
      { ok: false, command: hugeUtf8, artifactPath: hugeUtf8, blob: hugeUtf8 },
      statsMargin.MAX_STDOUT_JSON_BYTES - 1
    );
    assert.ok(Buffer.byteLength(bounded, 'utf8') <= statsMargin.MAX_STDOUT_JSON_BYTES - 1);
    const parsedBounded = JSON.parse(bounded);
    assert.equal(parsedBounded.truncated, true);

    // CLI error path with long UTF-8 unknown subcommand must stay strictly <= 8192 bytes incl. LF
    const longCmdRes = runStatsMarginSubprocess([hugeUtf8], { cwd: tmp, env });
    assert.equal(longCmdRes.status, 1);
    assert.ok(Buffer.byteLength(longCmdRes.stderr, 'utf8') <= 8192);
    assert.equal(JSON.parse(longCmdRes.stderr).ok, false);

    // Protected sibling Crew stores & .rainmaker-inbox.jsonl must be blocked for --out
    for (const forbidden of ['.rainmaker-inbox.jsonl', '.headhoncho.json', '.dealmaker.json', '.ai-audit/x.csv']) {
      assert.throws(
        () => statsMargin.resolveContainedOutputPath(forbidden, tmp),
        (err) => err && err.code === 'E_PROTECTED_PATH',
        `expected E_PROTECTED_PATH for --out ${forbidden}`
      );
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
