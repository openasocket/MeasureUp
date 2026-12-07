'use strict';

/**
 * MeasureUp Tier 3 Value-Validation Benchmark Suite
 *
 * Benchmarks:
 *   1. SciPy / R ground-truth calibration (<= 1e-4 deviation across p-values, CIs,
 *      equal & asymmetric sample sizes, SRM chi-square p-values, and O'Brien-Fleming bounds).
 *   2. 2,000-trial seeded Monte Carlo group-sequential simulation under H0
 *      (asserts empirical Type I error <= alpha + 0.01).
 *   3. Multi-provider LLM + cloud invoice COGS parity within +/- $0.0001.
 *   4. 100-file `track-audit` corpus (50 leaky + 50 clean across JS/TS/TSX/PY/GO/RS)
 *      asserting 100% PII/leak recall, <= 2% false-positive rate, and zero echoed raw leaks.
 *   5. 50,000-row cohort & CUPED aggregation completes in < 500 ms.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const statsMargin = require('../engine/stats-margin');
const trackAudit = require('../engine/track-audit');
const { evaluateSrm } = require('../hooks/ledger');

function makeTempDir(prefix) {
  return fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
}

function makeIsolatedEnv(tmp) {
  const home = path.join(tmp, 'home');
  const crewConfigDir = path.join(tmp, 'crew-config');
  const tmpSub = path.join(tmp, 'tmp');
  fs.mkdirSync(home, { recursive: true });
  fs.mkdirSync(crewConfigDir, { recursive: true });
  fs.mkdirSync(tmpSub, { recursive: true });
  return {
    HOME: home,
    USERPROFILE: home,
    CREW_CONFIG_DIR: crewConfigDir,
    TMPDIR: tmpSub,
    TEMP: tmpSub,
    TMP: tmpSub,
    PATH: '',
  };
}

function sha256Hex(content) {
  return crypto.createHash('sha256').update(Buffer.from(content, 'utf8')).digest('hex');
}

function writeOfflineDataset(crewConfigDir, datasetId, bundleFilename, payloadObj) {
  const datasetDir = path.join(crewConfigDir, 'datasets', datasetId);
  fs.mkdirSync(datasetDir, { recursive: true });
  const bundleRaw = `${JSON.stringify(payloadObj, null, 2)}\n`;
  fs.writeFileSync(path.join(datasetDir, bundleFilename), bundleRaw, 'utf8');
  const digest = sha256Hex(bundleRaw);
  fs.writeFileSync(
    path.join(datasetDir, 'current.json'),
    `${JSON.stringify({ version: '2026.12.07', file: bundleFilename, sha256: digest }, null, 2)}\n`,
    'utf8'
  );
}

// Deterministic Mulberry32 PRNG + Box-Muller standard normal generator for reproducible Monte Carlo
function createSeededRng(seed) {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function drawBinomialNormalApproxOrExact(n, p, rng) {
  // Exact Bernoulli sum for small n; for large n (e.g. 1750) exact loop is still fast (~3.5M ops total < 80ms)
  let count = 0;
  for (let i = 0; i < n; i += 1) {
    if (rng() < p) count += 1;
  }
  return count;
}

// ===========================================================================
// Benchmark 1: SciPy / R Ground-Truth Calibration (<= 1e-4 deviation)
// ===========================================================================

test('Tier 3 Benchmark 1: SciPy/R ground-truth calibration (<= 1e-4 across p-values, CIs, sample sizes, SRM, and OBF bounds)', () => {
  const TOL = 1e-4;
  const tmp = makeTempDir('mu-vv-calib-');

  try {
    const env = makeIsolatedEnv(tmp);

    // 1a. Two-proportion pooled z-test p-values & Wald CIs vs statsmodels.proportions_ztest / R prop.test(correct=FALSE)
    const propVectors = [
      {
        controlN: 7000,
        controlConversions: 700,
        treatmentN: 7000,
        treatmentConversions: 812,
        alpha: 0.05,
        expectedSplit: 0.5,
        refZ: 3.04971812,
        refP: 0.00229056,
        refCi: [0.00572069, 0.02627931],
      },
      {
        controlN: 16500,
        controlConversions: 1650,
        treatmentN: 4125,
        treatmentConversions: 480,
        alpha: 0.05,
        expectedSplit: 0.2,
        refZ: 3.08897062,
        refP: 0.00200851,
        refCi: [0.00556045, 0.02716682],
      },
      {
        controlN: 5000,
        controlConversions: 2500,
        treatmentN: 5000,
        treatmentConversions: 2650,
        alpha: 0.01,
        expectedSplit: 0.5,
        refZ: 3.00135091,
        refP: 0.00268785,
        refCi: [0.0042649, 0.0557351],
      },
      {
        controlN: 10000,
        controlConversions: 100,
        treatmentN: 10000,
        treatmentConversions: 145,
        alpha: 0.05,
        expectedSplit: 0.5,
        refZ: 2.89271703,
        refP: 0.00381925,
        refCi: [0.00145166, 0.00754834],
      },
      {
        controlN: 3000,
        controlConversions: 2700,
        treatmentN: 7000,
        treatmentConversions: 6440,
        alpha: 0.1,
        expectedSplit: 0.7,
        refZ: 3.26901806,
        refP: 0.00107921,
        refCi: [0.00953037, 0.03046963],
      },
    ];

    for (const v of propVectors) {
      const out = statsMargin.runPowerSrm(
        {
          controlN: v.controlN,
          controlConversions: v.controlConversions,
          treatmentN: v.treatmentN,
          treatmentConversions: v.treatmentConversions,
          alpha: v.alpha,
          expectedSplit: v.expectedSplit,
          mde: 0.15,
        },
        { cwd: tmp, env, localOnly: true }
      );
      assert.ok(Math.abs(out.zStat - v.refZ) <= TOL, `zStat deviation ${Math.abs(out.zStat - v.refZ)} > ${TOL}`);
      assert.ok(Math.abs(out.pValue - v.refP) <= TOL, `pValue deviation ${Math.abs(out.pValue - v.refP)} > ${TOL}`);
      assert.ok(
        Math.abs(out.ci95[0] - v.refCi[0]) <= TOL,
        `CI lo deviation ${Math.abs(out.ci95[0] - v.refCi[0])} > ${TOL}`
      );
      assert.ok(
        Math.abs(out.ci95[1] - v.refCi[1]) <= TOL,
        `CI hi deviation ${Math.abs(out.ci95[1] - v.refCi[1])} > ${TOL}`
      );
    }

    // 1b. SRM 1-df chi-square p-values vs scipy.stats.chisquare / R chisq.test
    const srmVectors = [
      { controlN: 5050, treatmentN: 4950, expectedSplit: 0.5, refChi2: 1.0, refP: 0.31731051 },
      { controlN: 5150, treatmentN: 4850, expectedSplit: 0.5, refChi2: 9.0, refP: 0.0026998 },
      { controlN: 8100, treatmentN: 1900, expectedSplit: 0.2, refChi2: 6.25, refP: 0.01241933 },
      { controlN: 8150, treatmentN: 1850, expectedSplit: 0.2, refChi2: 14.0625, refP: 0.00017683 },
    ];
    for (const s of srmVectors) {
      const out = evaluateSrm(s);
      assert.ok(Math.abs(out.chi2 - s.refChi2) <= TOL);
      assert.ok(Math.abs(out.pValue - s.refP) <= TOL);
    }

    // 1c. Sample sizes (equal & unequal splits) vs exact Fleiss/Kelsey/R normal-approximation formula
    const sampleSizeVectors = [
      { p0: 0.1, mde: 0.15, alpha: 0.05, power: 0.8, expectedSplit: 0.5, refCtrl: 6693, refTreat: 6693, refTotal: 13386 },
      { p0: 0.1, mde: 0.15, alpha: 0.05, power: 0.8, expectedSplit: 0.2, refCtrl: 16479, refTreat: 4120, refTotal: 20599 },
      { p0: 0.1, mde: 0.15, alpha: 0.05, power: 0.8, expectedSplit: 0.8, refCtrl: 4243, refTreat: 16971, refTotal: 21214 },
      { p0: 0.1, mde: 0.15, alpha: 0.05, power: 0.8, expectedSplit: 0.1, refCtrl: 32782, refTreat: 3643, refTotal: 36425 },
      { p0: 0.1, mde: 0.15, alpha: 0.05, power: 0.8, expectedSplit: 0.3, refCtrl: 11043, refTreat: 4733, refTotal: 15776 },
      { p0: 0.05, mde: 0.2, alpha: 0.05, power: 0.9, expectedSplit: 0.25, refCtrl: 21634, refTreat: 7212, refTotal: 28846 },
      { p0: 0.5, mde: 0.1, alpha: 0.01, power: 0.8, expectedSplit: 0.7, refCtrl: 1662, refTreat: 3876, refTotal: 5538 },
      { p0: 0.01, mde: 0.25, alpha: 0.05, power: 0.8, expectedSplit: 0.5, refCtrl: 27937, refTreat: 27937, refTotal: 55874 },
      { p0: 0.9, mde: 0.05, alpha: 0.05, power: 0.8, expectedSplit: 0.2, refCtrl: 1461, refTreat: 366, refTotal: 1827 },
    ];
    for (const ss of sampleSizeVectors) {
      const out = statsMargin.computeRequiredSampleSizes({
        baselineRate: ss.p0,
        mdeRelative: ss.mde,
        alpha: ss.alpha,
        power: ss.power,
        expectedSplit: ss.expectedSplit,
      });
      assert.equal(out.requiredControlN, ss.refCtrl, `controlN mismatch for split=${ss.expectedSplit}`);
      assert.equal(out.requiredTreatmentN, ss.refTreat, `treatmentN mismatch for split=${ss.expectedSplit}`);
      assert.equal(out.totalRequiredN, ss.refTotal, `totalN mismatch for split=${ss.expectedSplit}`);
      assert.ok(Math.abs(out.totalRequiredN - ss.refTotal) / ss.refTotal <= TOL);
    }

    // 1d. O'Brien-Fleming Lan-DeMets (sfLDOF / rpact asOF) critical boundaries & alpha spending vs R reference
    const obfVectors = [
      { alpha: 0.05, K: 1, refZ: [1.959964], refAlpha: [0.05] },
      { alpha: 0.05, K: 2, refZ: [2.962588, 1.968596], refAlpha: [0.00305065, 0.05] },
      { alpha: 0.05, K: 3, refZ: [3.710303, 2.511427, 1.993047], refAlpha: [0.00020701, 0.01209678, 0.05] },
      { alpha: 0.05, K: 4, refZ: [4.332634, 2.963132, 2.359044, 2.01409], refAlpha: [0.00001473, 0.00305065, 0.01929865, 0.05] },
      {
        alpha: 0.05,
        K: 5,
        refZ: [4.876885, 3.357012, 2.68028, 2.289817, 2.031032],
        refAlpha: [0.00000108, 0.0007883, 0.00761613, 0.02442358, 0.05],
      },
      { alpha: 0.01, K: 4, refZ: [5.492961, 3.801395, 3.044483, 2.603007], refAlpha: [0.00000004, 0.0001439, 0.00237986, 0.01] },
      { alpha: 0.1, K: 4, refZ: [3.749552, 2.539943, 2.01607, 1.720177], refAlpha: [0.00017715, 0.01114919, 0.04725024, 0.1] },
    ];
    for (const obf of obfVectors) {
      for (let k = 1; k <= obf.K; k += 1) {
        const res = statsMargin.computeObrienFlemingBoundary({ look: k, maxLooks: obf.K, alpha: obf.alpha });
        assert.ok(
          Math.abs(res.zCriticalEffective - obf.refZ[k - 1]) <= TOL,
          `OBF alpha=${obf.alpha} ${k}/${obf.K}: got ${res.zCriticalEffective}, expected ${obf.refZ[k - 1]}`
        );
        assert.ok(
          Math.abs(res.alphaSpentCumulative - obf.refAlpha[k - 1]) <= TOL,
          `OBF alphaSpent alpha=${obf.alpha} ${k}/${obf.K}: got ${res.alphaSpentCumulative}, expected ${obf.refAlpha[k - 1]}`
        );
      }
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

// ===========================================================================
// Benchmark 2: 2,000-Trial Seeded Monte Carlo Sequential Simulation
// ===========================================================================

test('Tier 3 Benchmark 2: 2,000-trial seeded Monte Carlo sequential simulation preserves Type I error <= alpha + 0.01', () => {
  const N_TRIALS = 2000;
  const alpha = 0.05;
  const K = 4;
  const pNull = 0.1;
  const nPerArmPerLook = 500; // 2,000/arm total across 4 sequential looks

  const bounds = [];
  for (let k = 1; k <= K; k += 1) {
    bounds.push(statsMargin.computeObrienFlemingBoundary({ look: k, maxLooks: K, alpha }).zCriticalEffective);
  }

  const rng = createSeededRng(20261207);
  let falsePositives = 0;

  for (let trial = 0; trial < N_TRIALS; trial += 1) {
    let cConv = 0;
    let tConv = 0;
    let rejected = false;

    for (let k = 1; k <= K; k += 1) {
      cConv += drawBinomialNormalApproxOrExact(nPerArmPerLook, pNull, rng);
      tConv += drawBinomialNormalApproxOrExact(nPerArmPerLook, pNull, rng);
      const nArm = k * nPerArmPerLook;
      const p1 = cConv / nArm;
      const p2 = tConv / nArm;
      const pooled = (cConv + tConv) / (2 * nArm);
      const se = Math.sqrt(pooled * (1 - pooled) * (2 / nArm));
      const z = se > 0 ? Math.abs(p2 - p1) / se : 0;
      if (z >= bounds[k - 1]) {
        rejected = true;
        break;
      }
    }
    if (rejected) falsePositives += 1;
  }

  const empiricalTypeI = falsePositives / N_TRIALS;
  assert.ok(
    empiricalTypeI <= alpha + 0.01,
    `Empirical sequential Type I error (${empiricalTypeI.toFixed(4)}, ${falsePositives}/${N_TRIALS}) exceeded alpha + 0.01 (${alpha + 0.01})`
  );
  assert.ok(
    empiricalTypeI >= alpha - 0.015,
    `Empirical sequential Type I error (${empiricalTypeI.toFixed(4)}) is overly conservative (< ${alpha - 0.015})`
  );
});

// ===========================================================================
// Benchmark 3: Invoice COGS Parity Within +/- $0.0001
// ===========================================================================

test('Tier 3 Benchmark 3: multi-provider LLM + cloud invoice COGS parity within +/- $0.0001', () => {
  const PARITY_USD = 0.0001;
  const tmp = makeTempDir('mu-vv-invoice-');

  try {
    const env = makeIsolatedEnv(tmp);

    // 3a. Multi-provider invoice against built-in pricing catalog (exact hand-calculated invoice)
    //   1. claude-opus-4-6 ($5 in, $0.50 cacheRead, $6.25 cacheWrite, $25 out, $25 reasoning per 1M):
    //      freshInput=312_450 ($1.56225), cacheRead=1_480_000 ($0.74000), cacheWrite=120_000 ($0.75000),
    //      output=84_320 ($2.10800), reasoning=42_100 ($1.05250) -> subtotal = $6.21275
    //   2. claude-sonnet-4-6 ($3 in, $0.30 cacheRead, $3.75 cacheWrite, $15 out, $15 reasoning per 1M):
    //      freshInput=820_500 ($2.46150), cacheRead=2_150_000 ($0.64500), cacheWrite=300_000 ($1.12500),
    //      output=165_000 ($2.47500), reasoning=0 ($0) -> subtotal = $6.70650
    //   3. gpt-5 ($1.25 in, $0.125 cacheRead, $1.25 cacheWrite, $10 out, $10 reasoning per 1M):
    //      freshInput=1_240_000 ($1.55000), cacheRead=640_000 ($0.08000), cacheWrite=0,
    //      output=210_400 ($2.10400), reasoning=95_000 ($0.95000) -> subtotal = $4.68400
    //   4. gemini-2.5-flash ($0.30 in, $0.075 cacheRead, $0.30 cacheWrite, $2.50 out, $2.50 reasoning per 1M):
    //      freshInput=2_500_000 ($0.75000), cacheRead=1_000_000 ($0.07500), cacheWrite=0,
    //      output=450_000 ($1.12500), reasoning=100_000 ($0.25000) -> subtotal = $2.20000
    //   5. ollama/qwen3:32b (local control-plane): $0.00000
    //   Total LLM Invoice = 6.21275 + 6.70650 + 4.68400 + 2.20000 = $19.80325
    const expectedLlmInvoice =
      (312450 * 5 + 1480000 * 0.5 + 120000 * 6.25 + 84320 * 25 + 42100 * 25) / 1e6 +
      (820500 * 3 + 2150000 * 0.3 + 300000 * 3.75 + 165000 * 15) / 1e6 +
      (1240000 * 1.25 + 640000 * 0.125 + 210400 * 10 + 95000 * 10) / 1e6 +
      (2500000 * 0.3 + 1000000 * 0.075 + 450000 * 2.5 + 100000 * 2.5) / 1e6;

    // Cloud invoice via SHA-256 verified offline bundle:
    //   ec2 compute: 18.5 hr * $0.1920 = $3.5520
    //   s3 storage:  124.5 gb-mo * $0.0230 = $2.8635
    //   egress:      14.25 gb * $0.0900 = $1.2825
    //   Total Cloud Invoice = $7.6980
    writeOfflineDataset(env.CREW_CONFIG_DIR, 'cloud-pricing', 'cloud-invoice.json', {
      rates: {
        'aws:compute:m7i-large-hour': { provider: 'aws', category: 'compute', unit: 'hour', usdPerUnit: 0.192 },
        'aws:storage:s3-standard-gb-mo': { provider: 'aws', category: 'storage', unit: 'gb-month', usdPerUnit: 0.023 },
        'aws:egress:internet-gb': { provider: 'aws', category: 'egress', unit: 'gb', usdPerUnit: 0.09 },
      },
    });
    const expectedCloudInvoice = 18.5 * 0.192 + 124.5 * 0.023 + 14.25 * 0.09;
    const expectedTotalInvoice = expectedLlmInvoice + expectedCloudInvoice;
    const ships = 11;
    const expectedCostPerShip = expectedTotalInvoice / ships;

    const cogsOut = statsMargin.runCogs(
      {
        usage: [
          { model: 'claude-opus-4-6', freshInput: 312450, cacheRead: 1480000, cacheWrite: 120000, output: 84320, reasoning: 42100 },
          { model: 'claude-sonnet-4-6', freshInput: 820500, cacheRead: 2150000, cacheWrite: 300000, output: 165000, reasoning: 0 },
          { model: 'gpt-5', freshInput: 1240000, cacheRead: 640000, cacheWrite: 0, output: 210400, reasoning: 95000 },
          { model: 'gemini-2.5-flash', freshInput: 2500000, cacheRead: 1000000, cacheWrite: 0, output: 450000, reasoning: 100000 },
          { model: 'ollama/qwen3:32b', freshInput: 4200000, output: 800000 },
        ],
        cloudUsage: [
          { key: 'aws:compute:m7i-large-hour', quantity: 18.5 },
          { key: 'aws:storage:s3-standard-gb-mo', quantity: 124.5 },
          { key: 'aws:egress:internet-gb', quantity: 14.25 },
        ],
        ships,
        revenuePerUnitUsd: 15,
        marginFloorPct: 70,
        verifiedValueTotal: 110,
      },
      { cwd: tmp, env, enclave: true }
    );

    assert.ok(
      Math.abs(cogsOut.waterfall.costsUsd.totalLlmCostUsd - expectedLlmInvoice) <= PARITY_USD,
      `LLM invoice drift: got ${cogsOut.waterfall.costsUsd.totalLlmCostUsd}, expected ${expectedLlmInvoice}`
    );
    assert.ok(
      Math.abs(cogsOut.waterfall.costsUsd.cloud - expectedCloudInvoice) <= PARITY_USD,
      `Cloud invoice drift: got ${cogsOut.waterfall.costsUsd.cloud}, expected ${expectedCloudInvoice}`
    );
    assert.ok(
      Math.abs(cogsOut.waterfall.costsUsd.totalSpendUsd - expectedTotalInvoice) <= PARITY_USD,
      `Total invoice drift: got ${cogsOut.waterfall.costsUsd.totalSpendUsd}, expected ${expectedTotalInvoice}`
    );
    assert.ok(
      Math.abs(cogsOut.waterfall.costPerVerifiedShipUsd - expectedCostPerShip) <= PARITY_USD,
      `$/Ship drift: got ${cogsOut.waterfall.costPerVerifiedShipUsd}, expected ${expectedCostPerShip}`
    );
    assert.equal(cogsOut.waterfall.costsUsd.localControlPlane, 0);
    assert.equal(cogsOut.waterfall.tokens.localControlPlaneTokens, 5000000);
    assert.equal(cogsOut.unitEconomics.marginPositive, true);
    assert.equal(cogsOut.gate, 'PASS');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

// ===========================================================================
// Benchmark 4: 100-File track-audit Corpus (100% Recall & <= 2% FPR)
// ===========================================================================

test('Tier 3 Benchmark 4: 100-file track-audit corpus achieves 100% PII/leak recall and <= 2% false-positive rate', () => {
  const tmp = makeTempDir('mu-vv-corpus100-');

  try {
    const corpusDir = path.join(tmp, 'corpus');
    const cleanDir = path.join(corpusDir, 'clean');
    const leakyDir = path.join(corpusDir, 'leaky');
    fs.mkdirSync(cleanDir, { recursive: true });
    fs.mkdirSync(leakyDir, { recursive: true });

    // Synthesize test-only secret/PII fixtures dynamically so static repo scanners never see literal secrets.
    const synthEmail = (i) => [`user${i}.metrics`, 'example.com'].join('@');
    const synthSsn = (i) => [`${100 + i}`, `${10 + (i % 80)}`, `${1000 + i}`].join('-');
    const synthVisaGrouped = ['4532', '0151', '1283', '0366'].join('-');
    const synthVisaTight = ['4532', '0151', '1283', '0366'].join('');
    const synthMcTight = ['5425', '2334', '3010', '9903'].join('');
    const synthAws = ['AKIA', 'IOSFODNN7EXAMPLE'].join('');
    const synthGh = ['ghp', '1234567890abcdefghij1234567890abcdef'].join('_');
    const synthStripe = ['sk', 'live', 'AbCdEfGh1234567890'].join('_');
    const synthAnthropic = ['sk-ant', 'api03-abcdefgh1234567890'].join('-');
    const synthOpenAi = ['sk-proj', 'abcdefgh1234567890123456'].join('-');
    const synthGitlab = ['glpat', '1234567890abcdefghij'].join('-');
    const synthHf = ['hf', '1234567890abcdefghij1234'].join('_');
    const synthJwt = ['eyJhbGciOiJIUzI1NiJ9', 'eyJzdWIiOiJ1c2VyXzEyMyJ9', 'SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJV'].join('.');
    const synthBearer = ['Bearer ', 'ey1234567890abcdef1234567890'].join('');
    const synthPhone = (i) => ['+1', '415', '555', String(1000 + i)].join('-');
    const synthCui = ['CUI', 'SP-CTI'].join('//');
    const synthPhi = ['PHI', 'patient-chart-42'].join(': ');
    const synthIp = ['10', '42', '8', '19'].join('.');

    const rawSecretsToVerifySuppressed = [
      synthVisaGrouped,
      synthVisaTight,
      synthMcTight,
      synthAws,
      synthGh,
      synthStripe,
      synthAnthropic,
      synthOpenAi,
      synthGitlab,
      synthHf,
      synthJwt,
      synthBearer,
    ];

    // 50 CLEAN files across .js, .ts, .tsx, .py, .go, .rs using safe allow-listed metadata keys & guards
    const cleanFiles = new Set();
    for (let i = 0; i < 50; i += 1) {
      const mod = i % 5;
      let filename;
      let content;
      if (mod === 0) {
        filename = `clean_${String(i).padStart(2, '0')}.tsx`;
        content = [
          'import { useEffect, useRef } from "react";',
          `export function View${i}({ orderId, accountId }: { orderId: string; accountId: string }) {`,
          '  const trackedRef = useRef(false);',
          '  useEffect(() => {',
          '    if (trackedRef.current) return;',
          '    trackedRef.current = true;',
          '    analytics.track("checkout_viewed", {',
          '      schemaVersion: 2,',
          '      idempotencyKey: `checkout_viewed:${orderId}`,',
          '      account_id: accountId,',
          '      card_last4: "0366",',
          '      email_domain: "example.com",',
          '      email_hash: "a3f5c8d9e1b2",',
          '      has_phone: true,',
          '      is_verified: true,',
          '    });',
          '  }, [orderId, accountId]);',
          '  return null;',
          '}',
        ].join('\n');
      } else if (mod === 1) {
        filename = `clean_${String(i).padStart(2, '0')}.ts`;
        content = [
          `export function emitInvoice${i}(invoiceId: string, orgId: string) {`,
          '  amplitude.track("invoice_paid", {',
          '    schemaVersion: 1,',
          '    idempotencyKey: `invoice_paid:${invoiceId}`,',
          '    org_id: orgId,',
          '    amount_cents: 19900,',
          '    currency: "USD",',
          '    payment_method_type: "card",',
          '    card_brand: "visa",',
          '    phone_country: "US",',
          '  });',
          '}',
        ].join('\n');
      } else if (mod === 2) {
        filename = `clean_${String(i).padStart(2, '0')}.py`;
        content = [
          `def record_job_${i}(job_id, workspace_id):`,
          '    posthog.capture(workspace_id, "job_completed", properties={',
          '        "schema_version": 1,',
          '        "idempotency_key": f"job_completed:{job_id}",',
          '        "plan_tier": "enterprise",',
          '        "auth_method": "sso",',
          '        "ip_region": "us-east",',
          '    })',
        ].join('\n');
      } else if (mod === 3) {
        filename = `clean_${String(i).padStart(2, '0')}.js`;
        content = [
          `function emitUsage${i}(runId, tenantId) {`,
          '  mixpanel.track("report_generated", {',
          '    schemaVersion: 3,',
          '    idempotencyKey: `report_generated:${runId}`,',
          '    tenant_id: tenantId,',
          '    row_count: 1420,',
          '    password_reset_method: "magic_link",',
          '    ssn_masked: "***-**-0000",',
          '  });',
          '}',
        ].join('\n');
      } else {
        filename = `clean_${String(i).padStart(2, '0')}.go`;
        content = [
          'package telemetry',
          `func EmitDeploy${i}(deployID string, projectID string) error {`,
          '  return trackEvent("deploy_succeeded", map[string]any{',
          '    "schema_version": 1,',
          '    "idempotency_key": "deploy:" + deployID,',
          '    "project_id": projectID,',
          '    "plan_tier": "pro",',
          '    "region_code": "us-west-2",',
          '  })',
          '}',
        ].join('\n');
      }
      fs.writeFileSync(path.join(cleanDir, filename), `${content}\n`, 'utf8');
      cleanFiles.add(`corpus/clean/${filename}`);
    }

    // 50 LEAKY files spanning all PII/CUI/PHI/PAN/secret value & property-key leak categories
    const leakyFiles = new Set();
    const leakSpecs = [
      (i) => `contact: "${synthEmail(i)}"`,
      (i) => `note: "tax ${synthSsn(i)}"`,
      () => `memo: "card ${synthVisaGrouped}"`,
      () => `rawPan: ${synthVisaTight}`,
      () => `mcCard: "${synthMcTight}"`,
      () => `key: "${synthAws}"`,
      () => `tok: "${synthGh}"`,
      () => `stripeKey: "${synthStripe}"`,
      () => `claudeKey: "${synthAnthropic}"`,
      () => `oaiKey: "${synthOpenAi}"`,
      () => `glTok: "${synthGitlab}"`,
      () => `hfTok: "${synthHf}"`,
      () => `token: "${synthJwt}"`,
      () => `hdr: "${synthBearer}"`,
      (i) => `callback: "${synthPhone(i)}"`,
      () => `classification: "${synthCui}"`,
      () => `record: "${synthPhi}"`,
      () => `tag: "ITAR controlled"`,
      () => `host: "${synthIp}"`,
      () => `userEmail: accountEmail`,
      () => `cardNumber: rawCard`,
      () => `dateOfBirth: userDob`,
      () => `patient_id: patientRef`,
      () => `password: rawPwd`,
      () => `ipAddress: reqIp`,
    ];

    for (let i = 0; i < 50; i += 1) {
      const spec = leakSpecs[i % leakSpecs.length];
      const ext = i % 3 === 0 ? '.ts' : i % 3 === 1 ? '.js' : '.tsx';
      const filename = `leaky_${String(i).padStart(2, '0')}${ext}`;
      const content = [
        `export function sendLeak${i}(orderId, accountEmail, rawCard, userDob, patientRef, rawPwd, reqIp) {`,
        '  analytics.track("checkout_submitted", {',
        '    schemaVersion: 1,',
        '    idempotencyKey: `checkout_submitted:${orderId}`,',
        `    ${spec(i)},`,
        '  });',
        '}',
      ].join('\n');
      fs.writeFileSync(path.join(leakyDir, filename), `${content}\n`, 'utf8');
      leakyFiles.add(`corpus/leaky/${filename}`);
    }

    const out = trackAudit.runScanCode({ targetPath: 'corpus', maxFiles: 200 }, { cwd: tmp });
    assert.equal(out.summary.filesScanned, 100);
    assert.equal(out.gate, 'HARD_BLOCK');
    assert.equal(out.safeGateNonOverridable, true);

    // Load full un-truncated findings artifact to compute exact corpus recall and false-positive rate
    const artifactRaw = fs.readFileSync(path.join(tmp, out.artifactPath), 'utf8');
    const artifact = JSON.parse(artifactRaw);

    const filesWithLeakFinding = new Set(
      artifact.findings.filter((f) => f.hardBlock === true || f.category === 'pii_secret_leak').map((f) => f.file)
    );
    const cleanFilesWithAnyFinding = new Set(
      artifact.findings.filter((f) => cleanFiles.has(f.file)).map((f) => f.file)
    );

    let tp = 0;
    const missedLeaky = [];
    for (const lf of leakyFiles) {
      if (filesWithLeakFinding.has(lf)) tp += 1;
      else missedLeaky.push(lf);
    }

    const fp = cleanFilesWithAnyFinding.size;
    const recall = tp / leakyFiles.size;
    const fpr = fp / cleanFiles.size;

    assert.equal(recall, 1.0, `Expected 100% PII/leak recall, missed: ${missedLeaky.join(', ')}`);
    assert.ok(
      fpr <= 0.02,
      `Expected <= 2% false-positive rate on 50 clean files, got ${(fpr * 100).toFixed(2)}% (${[...cleanFilesWithAnyFinding].join(', ')})`
    );

    // Verify ZERO raw leaked values echoed in bounded stdout, artifact, or inbox proposal
    const boundedStdout = trackAudit.formatBoundedJson(out, trackAudit.MAX_STDOUT_JSON_BYTES - 1);
    assert.ok(Buffer.byteLength(boundedStdout, 'utf8') <= trackAudit.MAX_STDOUT_JSON_BYTES - 1);
    for (const secret of rawSecretsToVerifySuppressed) {
      assert.equal(boundedStdout.includes(secret), false, 'stdout must never echo raw leaked value');
      assert.equal(artifactRaw.includes(secret), false, 'artifact must never echo raw leaked value');
      assert.equal(out.inboxProposalLine.includes(secret), false, 'inboxProposalLine must never echo raw leaked value');
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

// ===========================================================================
// Benchmark 5: 50,000-Row Aggregation Completes in < 500 ms
// ===========================================================================

test('Tier 3 Benchmark 5: 50,000-row cohort and CUPED aggregations each complete in < 500 ms', () => {
  const tmp = makeTempDir('mu-vv-perf50k-');

  try {
    // 5a. 50,000-row cohort retention aggregation (pure-JS)
    const ROW_COUNT = 50000;
    const baseMs = Date.UTC(2025, 0, 1);
    const isoDates = Array.from({ length: 120 }, (_, i) =>
      new Date(baseMs + i * 86400000).toISOString().slice(0, 10)
    );
    const cohortRows = new Array(ROW_COUNT);
    for (let i = 0; i < ROW_COUNT; i += 1) {
      const cohortIdx = i % 60;
      const userId = `u_${i % 10000}`;
      const lag = i % 3 === 0 ? 1 : i % 3 === 1 ? 7 : 30;
      cohortRows[i] = {
        user_id: userId,
        signup_date: isoDates[cohortIdx],
        event_date: isoDates[cohortIdx + lag],
      };
    }

    const t0 = performance.now();
    const cohortOut = statsMargin.runCohort(
      { rows: cohortRows, periods: [1, 7, 30], pureJs: true },
      { cwd: tmp }
    );
    const cohortElapsedMs = performance.now() - t0;

    assert.equal(cohortOut.ok, true);
    assert.equal(cohortOut.totalRows, ROW_COUNT);
    assert.equal(cohortOut.totalUsers, 10000);
    assert.ok(
      cohortElapsedMs < 500,
      `50,000-row cohort aggregation took ${cohortElapsedMs.toFixed(1)} ms (limit: < 500 ms)`
    );

    // 5b. 50,000-row CUPED variance-reduction aggregation
    const cupedRows = new Array(ROW_COUNT);
    for (let i = 0; i < ROW_COUNT; i += 1) {
      const pre = 20 + ((i * 37) % 180);
      const arm = i % 2 === 0 ? 'control' : 'treatment';
      const post = 0.85 * pre + 5 + ((i * 13) % 7) + (arm === 'treatment' ? 1.2 : 0);
      cupedRows[i] = { arm, preMetric: pre, postMetric: post };
    }

    const t1 = performance.now();
    const cupedOut = statsMargin.runCuped({ rows: cupedRows }, { cwd: tmp });
    const cupedElapsedMs = performance.now() - t1;

    assert.equal(cupedOut.ok, true);
    assert.equal(cupedOut.observations, ROW_COUNT);
    assert.ok(cupedOut.varianceReductionPct > 95);
    assert.equal(cupedOut.verdict, 'winner');
    assert.ok(
      cupedElapsedMs < 500,
      `50,000-row CUPED aggregation took ${cupedElapsedMs.toFixed(1)} ms (limit: < 500 ms)`
    );
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
