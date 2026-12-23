#!/usr/bin/env node
'use strict';
/**
 * MeasureUp Offline Pricing Dataset Loader & Unit-Economics Pricer (Zero External Deps).
 *
 * Loads multi-provider LLM token pricing (`litellm-model-pricing`) and cloud
 * compute/storage/egress pricing (`cloud-pricing`) 100% locally from Crew's
 * offline dataset stores under `$CREW_CONFIG_DIR/datasets/<id>/`:
 *   - Fail-closed symlink & ancestor checks (`lib/fs-safe.js`, `O_NOFOLLOW`).
 *   - Fail-closed path-traversal containment inside the dataset directory.
 *   - Fail-closed SHA-256 checksum verification whenever declared in `current.json`.
 *   - Optional read-only delegation to `crew datasets query --dataset <id> --json`
 *     with `--enclave` forwarded, `shell: false`, and scrubbed child env.
 *   - Compact built-in fallback catalogs covering major frontier, efficient, and
 *     `$0.00` local LLM tiers plus baseline cloud compute/storage/egress rates so
 *     COGS calculations work offline even before `crew datasets sync` runs.
 */

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const {
  isPlainObject,
  assertNotSymlinkIfExists,
  assertNoAncestorSymlinks,
  readJsonObjectBounded,
  resolveCrewConfigDir,
} = require('../lib/fs-safe');
const { findExecutableOnPath } = require('../hooks/tooling');
const { findSensitiveViolation, sanitizeText } = require('../hooks/ledger');
const {
  MAX_TOON_OUTPUT_BYTES,
  capToonPayload,
  resolveCliOutputFormat,
} = require('./toon-format');

const MAX_STDOUT_JSON_BYTES = 8192;

const DATASET_IDS = Object.freeze({
  model: 'litellm-model-pricing',
  cloud: 'cloud-pricing',
});

const SAFE_DATASET_ID_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/i;
const SHA256_HEX_RE = /^(?:sha256:)?([0-9a-f]{64})$/i;
const CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/;
const PS1_EXT_RE = /\.ps1[\s.]*$/i;
const UNSAFE_BIN_RE = /["\x00-\x1f\x7f%!&|;<>^`$\r\n]/;

const MAX_POINTER_BYTES = 256 * 1024; // 256 KiB cap for current.json
const MAX_BUNDLE_BYTES = 32 * 1024 * 1024; // 32 MiB cap for offline pricing bundles
const MAX_CLI_OUTPUT_BYTES = 8 * 1024 * 1024; // 8 MiB cap for crew datasets query stdout
const DEFAULT_CLI_TIMEOUT_MS = 15000;

const SCRUBBED_ENV_KEYS = Object.freeze(new Set([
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
]));

const LOCAL_PROVIDER_SET = Object.freeze(new Set([
  'local',
  'local-control-plane',
  'ollama',
  'lmstudio',
  'lm-studio',
  'llama.cpp',
  'llamacpp',
  'vllm',
  'mlx',
  'jan',
  'gpt4all',
]));

const LITELLM_METADATA_KEYS = Object.freeze(new Set([
  'sample_spec',
  '$schema',
  '_meta',
  'metadata',
  'version',
  'updated_at',
  'updatedAt',
]));

const PROVIDER_PREFIXES = Object.freeze([
  'anthropic',
  'openai',
  'google',
  'gemini',
  'vertex_ai',
  'bedrock',
  'azure',
  'xai',
  'deepseek',
  'openrouter',
  'together_ai',
  'groq',
  'mistral',
  'cohere',
]);

// Compact built-in fallback LLM pricing map (USD per 1M tokens).
// Kept strictly inside engine/pricing-store.js (never in skills/, agents/, rules/, or AGENTS.md).
const BUILTIN_MODEL_PRICING = Object.freeze({
  // Anthropic
  'claude-opus-4-6': Object.freeze({
    provider: 'anthropic',
    tier: 'frontier',
    isLocal: false,
    input: 5.0,
    cacheRead: 0.5,
    cacheWrite: 6.25,
    output: 25.0,
    reasoning: 25.0,
  }),
  'claude-opus-4-5': Object.freeze({
    provider: 'anthropic',
    tier: 'frontier',
    isLocal: false,
    input: 5.0,
    cacheRead: 0.5,
    cacheWrite: 6.25,
    output: 25.0,
    reasoning: 25.0,
  }),
  'claude-opus-4': Object.freeze({
    provider: 'anthropic',
    tier: 'frontier',
    isLocal: false,
    input: 15.0,
    cacheRead: 1.5,
    cacheWrite: 18.75,
    output: 75.0,
    reasoning: 75.0,
  }),
  'claude-sonnet-4-6': Object.freeze({
    provider: 'anthropic',
    tier: 'frontier',
    isLocal: false,
    input: 3.0,
    cacheRead: 0.3,
    cacheWrite: 3.75,
    output: 15.0,
    reasoning: 15.0,
  }),
  'claude-sonnet-4-5': Object.freeze({
    provider: 'anthropic',
    tier: 'frontier',
    isLocal: false,
    input: 3.0,
    cacheRead: 0.3,
    cacheWrite: 3.75,
    output: 15.0,
    reasoning: 15.0,
  }),
  'claude-sonnet-4': Object.freeze({
    provider: 'anthropic',
    tier: 'frontier',
    isLocal: false,
    input: 3.0,
    cacheRead: 0.3,
    cacheWrite: 3.75,
    output: 15.0,
    reasoning: 15.0,
  }),
  'claude-haiku-4-5': Object.freeze({
    provider: 'anthropic',
    tier: 'efficient',
    isLocal: false,
    input: 1.0,
    cacheRead: 0.1,
    cacheWrite: 1.25,
    output: 5.0,
    reasoning: 5.0,
  }),
  'claude-3-5-haiku': Object.freeze({
    provider: 'anthropic',
    tier: 'efficient',
    isLocal: false,
    input: 0.8,
    cacheRead: 0.08,
    cacheWrite: 1.0,
    output: 4.0,
    reasoning: 4.0,
  }),

  // OpenAI
  'gpt-5.4': Object.freeze({
    provider: 'openai',
    tier: 'frontier',
    isLocal: false,
    input: 2.5,
    cacheRead: 0.25,
    cacheWrite: 2.5,
    output: 15.0,
    reasoning: 15.0,
  }),
  'gpt-5': Object.freeze({
    provider: 'openai',
    tier: 'frontier',
    isLocal: false,
    input: 1.25,
    cacheRead: 0.125,
    cacheWrite: 1.25,
    output: 10.0,
    reasoning: 10.0,
  }),
  'gpt-5-mini': Object.freeze({
    provider: 'openai',
    tier: 'efficient',
    isLocal: false,
    input: 0.25,
    cacheRead: 0.025,
    cacheWrite: 0.25,
    output: 2.0,
    reasoning: 2.0,
  }),
  'gpt-4.1': Object.freeze({
    provider: 'openai',
    tier: 'frontier',
    isLocal: false,
    input: 2.0,
    cacheRead: 0.5,
    cacheWrite: 2.0,
    output: 8.0,
    reasoning: 8.0,
  }),
  'gpt-4.1-mini': Object.freeze({
    provider: 'openai',
    tier: 'efficient',
    isLocal: false,
    input: 0.4,
    cacheRead: 0.1,
    cacheWrite: 0.4,
    output: 1.6,
    reasoning: 1.6,
  }),
  'gpt-4o': Object.freeze({
    provider: 'openai',
    tier: 'frontier',
    isLocal: false,
    input: 2.5,
    cacheRead: 1.25,
    cacheWrite: 2.5,
    output: 10.0,
    reasoning: 10.0,
  }),
  'gpt-4o-mini': Object.freeze({
    provider: 'openai',
    tier: 'efficient',
    isLocal: false,
    input: 0.15,
    cacheRead: 0.075,
    cacheWrite: 0.15,
    output: 0.6,
    reasoning: 0.6,
  }),
  'o3': Object.freeze({
    provider: 'openai',
    tier: 'frontier',
    isLocal: false,
    input: 2.0,
    cacheRead: 0.5,
    cacheWrite: 2.0,
    output: 8.0,
    reasoning: 8.0,
  }),
  'o4-mini': Object.freeze({
    provider: 'openai',
    tier: 'efficient',
    isLocal: false,
    input: 1.1,
    cacheRead: 0.275,
    cacheWrite: 1.1,
    output: 4.4,
    reasoning: 4.4,
  }),

  // Google Gemini
  'gemini-2.5-pro': Object.freeze({
    provider: 'google',
    tier: 'frontier',
    isLocal: false,
    input: 1.25,
    cacheRead: 0.3125,
    cacheWrite: 1.25,
    output: 10.0,
    reasoning: 10.0,
  }),
  'gemini-2.5-flash': Object.freeze({
    provider: 'google',
    tier: 'efficient',
    isLocal: false,
    input: 0.3,
    cacheRead: 0.075,
    cacheWrite: 0.3,
    output: 2.5,
    reasoning: 2.5,
  }),
  'gemini-2.5-flash-lite': Object.freeze({
    provider: 'google',
    tier: 'efficient',
    isLocal: false,
    input: 0.1,
    cacheRead: 0.025,
    cacheWrite: 0.1,
    output: 0.4,
    reasoning: 0.4,
  }),

  // xAI Grok
  'grok-4': Object.freeze({
    provider: 'xai',
    tier: 'frontier',
    isLocal: false,
    input: 3.0,
    cacheRead: 0.75,
    cacheWrite: 3.0,
    output: 15.0,
    reasoning: 15.0,
  }),
  'grok-3': Object.freeze({
    provider: 'xai',
    tier: 'frontier',
    isLocal: false,
    input: 3.0,
    cacheRead: 0.75,
    cacheWrite: 3.0,
    output: 15.0,
    reasoning: 15.0,
  }),
  'grok-3-mini': Object.freeze({
    provider: 'xai',
    tier: 'efficient',
    isLocal: false,
    input: 0.3,
    cacheRead: 0.075,
    cacheWrite: 0.3,
    output: 0.5,
    reasoning: 0.5,
  }),

  // DeepSeek
  'deepseek-chat': Object.freeze({
    provider: 'deepseek',
    tier: 'efficient',
    isLocal: false,
    input: 0.27,
    cacheRead: 0.07,
    cacheWrite: 0.27,
    output: 1.1,
    reasoning: 1.1,
  }),
  'deepseek-reasoner': Object.freeze({
    provider: 'deepseek',
    tier: 'efficient',
    isLocal: false,
    input: 0.55,
    cacheRead: 0.14,
    cacheWrite: 0.55,
    output: 2.19,
    reasoning: 2.19,
  }),

  // Local / Control-Plane ($0.00 frontier burn — INV-LLM-04)
  'local': Object.freeze({
    provider: 'local',
    tier: 'local',
    isLocal: true,
    input: 0,
    cacheRead: 0,
    cacheWrite: 0,
    output: 0,
    reasoning: 0,
  }),
  'local-control-plane': Object.freeze({
    provider: 'local',
    tier: 'local',
    isLocal: true,
    input: 0,
    cacheRead: 0,
    cacheWrite: 0,
    output: 0,
    reasoning: 0,
  }),

  // Generic tier baselines
  'tier:frontier': Object.freeze({
    provider: 'generic',
    tier: 'frontier',
    isLocal: false,
    input: 3.0,
    cacheRead: 0.3,
    cacheWrite: 3.75,
    output: 15.0,
    reasoning: 15.0,
  }),
  'tier:efficient': Object.freeze({
    provider: 'generic',
    tier: 'efficient',
    isLocal: false,
    input: 0.4,
    cacheRead: 0.1,
    cacheWrite: 0.4,
    output: 1.6,
    reasoning: 1.6,
  }),
  'tier:local': Object.freeze({
    provider: 'local',
    tier: 'local',
    isLocal: true,
    input: 0,
    cacheRead: 0,
    cacheWrite: 0,
    output: 0,
    reasoning: 0,
  }),
});

// Compact built-in fallback cloud infrastructure pricing map (USD per unit).
const BUILTIN_CLOUD_PRICING = Object.freeze({
  // Compute
  'compute:vcpu-hour': Object.freeze({
    provider: 'generic',
    category: 'compute',
    resource: 'vcpu-hour',
    unit: 'vcpu-hour',
    usdPerUnit: 0.042,
    region: 'us-east-1',
  }),
  'compute:gb-ram-hour': Object.freeze({
    provider: 'generic',
    category: 'compute',
    resource: 'gb-ram-hour',
    unit: 'gb-hour',
    usdPerUnit: 0.0046,
    region: 'us-east-1',
  }),
  'compute:sandbox-hour': Object.freeze({
    provider: 'generic',
    category: 'compute',
    resource: 'sandbox-hour',
    unit: 'hour',
    usdPerUnit: 0.05,
    region: 'us-east-1',
  }),
  'compute:gpu-l4-hour': Object.freeze({
    provider: 'generic',
    category: 'compute',
    resource: 'gpu-l4-hour',
    unit: 'gpu-hour',
    usdPerUnit: 0.8,
    region: 'us-east-1',
  }),
  'compute:gpu-a100-hour': Object.freeze({
    provider: 'generic',
    category: 'compute',
    resource: 'gpu-a100-hour',
    unit: 'gpu-hour',
    usdPerUnit: 3.2,
    region: 'us-east-1',
  }),
  'compute:gpu-h100-hour': Object.freeze({
    provider: 'generic',
    category: 'compute',
    resource: 'gpu-h100-hour',
    unit: 'gpu-hour',
    usdPerUnit: 4.5,
    region: 'us-east-1',
  }),
  'aws:compute:vcpu-hour': Object.freeze({
    provider: 'aws',
    category: 'compute',
    resource: 'vcpu-hour',
    unit: 'vcpu-hour',
    usdPerUnit: 0.0416,
    region: 'us-east-1',
  }),
  'aws:compute:lambda-gb-second': Object.freeze({
    provider: 'aws',
    category: 'compute',
    resource: 'lambda-gb-second',
    unit: 'gb-second',
    usdPerUnit: 0.0000166667,
    region: 'us-east-1',
  }),
  'gcp:compute:vcpu-hour': Object.freeze({
    provider: 'gcp',
    category: 'compute',
    resource: 'vcpu-hour',
    unit: 'vcpu-hour',
    usdPerUnit: 0.0331,
    region: 'us-central1',
  }),
  'azure:compute:vcpu-hour': Object.freeze({
    provider: 'azure',
    category: 'compute',
    resource: 'vcpu-hour',
    unit: 'vcpu-hour',
    usdPerUnit: 0.042,
    region: 'eastus',
  }),

  // Storage
  'storage:object-gb-month': Object.freeze({
    provider: 'generic',
    category: 'storage',
    resource: 'object-gb-month',
    unit: 'gb-month',
    usdPerUnit: 0.023,
    region: 'us-east-1',
  }),
  'storage:block-ssd-gb-month': Object.freeze({
    provider: 'generic',
    category: 'storage',
    resource: 'block-ssd-gb-month',
    unit: 'gb-month',
    usdPerUnit: 0.08,
    region: 'us-east-1',
  }),
  'storage:db-gb-month': Object.freeze({
    provider: 'generic',
    category: 'storage',
    resource: 'db-gb-month',
    unit: 'gb-month',
    usdPerUnit: 0.115,
    region: 'us-east-1',
  }),
  'storage:vector-gb-month': Object.freeze({
    provider: 'generic',
    category: 'storage',
    resource: 'vector-gb-month',
    unit: 'gb-month',
    usdPerUnit: 0.25,
    region: 'us-east-1',
  }),
  'aws:storage:s3-gb-month': Object.freeze({
    provider: 'aws',
    category: 'storage',
    resource: 's3-gb-month',
    unit: 'gb-month',
    usdPerUnit: 0.023,
    region: 'us-east-1',
  }),
  'gcp:storage:gcs-gb-month': Object.freeze({
    provider: 'gcp',
    category: 'storage',
    resource: 'gcs-gb-month',
    unit: 'gb-month',
    usdPerUnit: 0.02,
    region: 'us-central1',
  }),
  'cloudflare:storage:r2-gb-month': Object.freeze({
    provider: 'cloudflare',
    category: 'storage',
    resource: 'r2-gb-month',
    unit: 'gb-month',
    usdPerUnit: 0.015,
    region: 'global',
  }),

  // Egress
  'egress:internet-gb': Object.freeze({
    provider: 'generic',
    category: 'egress',
    resource: 'internet-gb',
    unit: 'gb',
    usdPerUnit: 0.09,
    region: 'us-east-1',
  }),
  'egress:cross-az-gb': Object.freeze({
    provider: 'generic',
    category: 'egress',
    resource: 'cross-az-gb',
    unit: 'gb',
    usdPerUnit: 0.01,
    region: 'us-east-1',
  }),
  'egress:cross-region-gb': Object.freeze({
    provider: 'generic',
    category: 'egress',
    resource: 'cross-region-gb',
    unit: 'gb',
    usdPerUnit: 0.02,
    region: 'us-east-1',
  }),
  'egress:cdn-gb': Object.freeze({
    provider: 'generic',
    category: 'egress',
    resource: 'cdn-gb',
    unit: 'gb',
    usdPerUnit: 0.04,
    region: 'global',
  }),
  'aws:egress:internet-gb': Object.freeze({
    provider: 'aws',
    category: 'egress',
    resource: 'internet-gb',
    unit: 'gb',
    usdPerUnit: 0.09,
    region: 'us-east-1',
  }),
  'gcp:egress:internet-gb': Object.freeze({
    provider: 'gcp',
    category: 'egress',
    resource: 'internet-gb',
    unit: 'gb',
    usdPerUnit: 0.085,
    region: 'us-central1',
  }),
  'azure:egress:internet-gb': Object.freeze({
    provider: 'azure',
    category: 'egress',
    resource: 'internet-gb',
    unit: 'gb',
    usdPerUnit: 0.087,
    region: 'eastus',
  }),
  'cloudflare:egress:r2-gb': Object.freeze({
    provider: 'cloudflare',
    category: 'egress',
    resource: 'r2-gb',
    unit: 'gb',
    usdPerUnit: 0,
    region: 'global',
  }),

  // Requests / Serverless
  'serverless:requests-1m': Object.freeze({
    provider: 'generic',
    category: 'serverless',
    resource: 'requests-1m',
    unit: '1m-requests',
    usdPerUnit: 0.2,
    region: 'us-east-1',
  }),
  'storage:object-put-1k': Object.freeze({
    provider: 'generic',
    category: 'storage',
    resource: 'object-put-1k',
    unit: '1k-requests',
    usdPerUnit: 0.005,
    region: 'us-east-1',
  }),
  'storage:object-get-1k': Object.freeze({
    provider: 'generic',
    category: 'storage',
    resource: 'object-get-1k',
    unit: '1k-requests',
    usdPerUnit: 0.0004,
    region: 'us-east-1',
  }),
});

const CLOUD_KEY_ALIASES = Object.freeze({
  compute: 'compute:vcpu-hour',
  vcpu: 'compute:vcpu-hour',
  'vcpu-hour': 'compute:vcpu-hour',
  computevcpuhours: 'compute:vcpu-hour',
  ram: 'compute:gb-ram-hour',
  'gb-ram-hour': 'compute:gb-ram-hour',
  sandbox: 'compute:sandbox-hour',
  'sandbox-hour': 'compute:sandbox-hour',
  storage: 'storage:object-gb-month',
  'object-storage': 'storage:object-gb-month',
  storagegbmonths: 'storage:object-gb-month',
  s3: 'aws:storage:s3-gb-month',
  gcs: 'gcp:storage:gcs-gb-month',
  r2: 'cloudflare:storage:r2-gb-month',
  'block-ssd': 'storage:block-ssd-gb-month',
  'db-storage': 'storage:db-gb-month',
  'vector-storage': 'storage:vector-gb-month',
  egress: 'egress:internet-gb',
  'internet-egress': 'egress:internet-gb',
  egressgb: 'egress:internet-gb',
  'cross-az': 'egress:cross-az-gb',
  'cross-region': 'egress:cross-region-gb',
  cdn: 'egress:cdn-gb',
  requests: 'serverless:requests-1m',
});

function roundTo(val, decimals = 6) {
  const n = Number(val);
  if (!Number.isFinite(n)) return 0;
  const factor = 10 ** decimals;
  return Math.round((n + Number.EPSILON) * factor) / factor;
}

function toNonNegativeFinite(val, fallback = 0) {
  if (val === undefined || val === null || val === '') return fallback;
  const n = Number(val);
  if (!Number.isFinite(n) || n < 0) return fallback;
  return n;
}

function parseFiniteNonNegativeStrict(val) {
  if (val === undefined || val === null || val === '') return null;
  const n = Number(val);
  if (!Number.isFinite(n) || n < 0) return null;
  return n;
}

function scrubChildEnv(env = process.env) {
  const clean = {};
  for (const [key, value] of Object.entries(env || {})) {
    if (!SCRUBBED_ENV_KEYS.has(key.toUpperCase())) {
      clean[key] = value;
    }
  }
  return clean;
}

function computeSha256Hex(input) {
  const buf = Buffer.isBuffer(input) ? input : Buffer.from(String(input), 'utf8');
  return crypto.createHash('sha256').update(buf).digest('hex');
}

function assertValidDatasetId(datasetId) {
  if (typeof datasetId !== 'string' || !SAFE_DATASET_ID_RE.test(datasetId)) {
    throw new Error(`Invalid dataset id: ${String(datasetId)}`);
  }
  if (datasetId.includes('..')) {
    throw new Error(`Invalid dataset id (path traversal refused): ${datasetId}`);
  }
  return datasetId;
}

function assertContainedPath(rootDir, candidatePath, label = 'dataset path') {
  const resolvedRoot = path.resolve(rootDir);
  const resolvedCandidate = path.resolve(candidatePath);
  const rel = path.relative(resolvedRoot, resolvedCandidate);
  if (!rel || rel === '.' || rel.startsWith('..') || path.isAbsolute(rel)) {
    const err = new Error(`Refused path escape outside ${resolvedRoot} for ${label}: ${candidatePath}`);
    err.code = 'E_PATH_ESCAPE';
    throw err;
  }
  return resolvedCandidate;
}

/**
 * Resolve `$CREW_CONFIG_DIR/datasets/<datasetId>` safely with fail-closed symlink checks.
 */
function resolveDatasetDir(datasetId, opts = {}) {
  const safeId = assertValidDatasetId(datasetId);
  const options = isPlainObject(opts) ? opts : {};
  const crewConfigDir = options.crewConfigDir
    ? path.resolve(String(options.crewConfigDir))
    : resolveCrewConfigDir(options.env || process.env, options.homeOverride || null);

  const datasetsRoot = path.join(crewConfigDir, 'datasets');
  const datasetDir = path.join(datasetsRoot, safeId);

  assertContainedPath(datasetsRoot, datasetDir, `dataset directory (${safeId})`);
  assertNoAncestorSymlinks(datasetDir, `dataset directory (${safeId})`);

  return datasetDir;
}

/**
 * Read raw bytes of a regular file contained under `rootDir` with `O_NOFOLLOW`,
 * full ancestor symlink verification, and bounded size cap, computing SHA-256 over raw bytes.
 */
function readContainedRegularBufferWithSha256(filePath, rootDir, maxBytes, label) {
  const resolved = assertContainedPath(rootDir, filePath, label);
  assertNoAncestorSymlinks(resolved, label);
  const st = fs.lstatSync(resolved);
  if (st.isSymbolicLink()) {
    const err = new Error(`Refused symlink at ${label}: ${resolved}`);
    err.code = 'E_SYMLINK';
    throw err;
  }
  if (!st.isFile()) {
    throw new Error(`Invalid ${label}: must be a regular file (${resolved})`);
  }
  if (st.size > maxBytes) {
    throw new Error(`Invalid ${label}: size ${st.size} bytes exceeds ${maxBytes} byte limit`);
  }

  const openFlags = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0);
  const fd = fs.openSync(resolved, openFlags);
  try {
    const fdSt = fs.fstatSync(fd);
    if (!fdSt.isFile()) {
      throw new Error(`Invalid ${label}: must be a regular file (${resolved})`);
    }
    if (fdSt.size > maxBytes) {
      throw new Error(`Invalid ${label}: size ${fdSt.size} bytes exceeds ${maxBytes} byte limit`);
    }
    const chunks = [];
    let total = 0;
    const chunkBuf = Buffer.allocUnsafe(Math.min(65536, maxBytes + 1));
    while (true) {
      const n = fs.readSync(fd, chunkBuf, 0, chunkBuf.length, null);
      if (n === 0) break;
      total += n;
      if (total > maxBytes) {
        throw new Error(`Invalid ${label}: content exceeds ${maxBytes} byte limit`);
      }
      chunks.push(Buffer.from(chunkBuf.subarray(0, n)));
    }
    const buffer = Buffer.concat(chunks, total);
    const sha256 = computeSha256Hex(buffer);
    return { buffer, sha256, bytes: total, path: resolved };
  } finally {
    fs.closeSync(fd);
  }
}

function extractDeclaredSha256(pointer) {
  if (!isPlainObject(pointer)) return { declared: false, raw: null };
  const candidates = [
    pointer.sha256,
    pointer.checksum,
    pointer.digest,
    pointer.contentSha256,
    pointer.bundleSha256,
    pointer.fileSha256,
    isPlainObject(pointer.integrity) ? pointer.integrity.sha256 : undefined,
  ];
  for (const raw of candidates) {
    if (raw !== undefined && raw !== null) {
      return { declared: true, raw };
    }
  }
  return { declared: false, raw: null };
}

function verifyDeclaredSha256(actualHex, declaredRaw, label) {
  if (typeof declaredRaw !== 'string') {
    const err = new Error(`Invalid declared SHA-256 checksum for ${label}: expected hex string`);
    err.code = 'E_CHECKSUM_INVALID';
    throw err;
  }
  const trimmed = declaredRaw.trim();
  const match = trimmed.match(SHA256_HEX_RE);
  if (!match) {
    const err = new Error(`Malformed declared SHA-256 checksum for ${label}`);
    err.code = 'E_CHECKSUM_INVALID';
    throw err;
  }
  const expectedHex = match[1].toLowerCase();
  const actualBuf = Buffer.from(actualHex.toLowerCase(), 'utf8');
  const expectedBuf = Buffer.from(expectedHex, 'utf8');
  if (actualBuf.length !== expectedBuf.length || !crypto.timingSafeEqual(actualBuf, expectedBuf)) {
    const err = new Error(
      `SHA-256 checksum mismatch for ${label}: expected ${expectedHex}, got ${actualHex.toLowerCase()}`
    );
    err.code = 'E_CHECKSUM_MISMATCH';
    throw err;
  }
  return expectedHex;
}

function extractPointerBundleTarget(pointer) {
  const fields = [
    'file',
    'bundleFile',
    'bundlePath',
    'path',
    'artifact',
    'filename',
    'dataFile',
    'snapshotFile',
    'snapshot',
    'payloadFile',
  ];
  for (const field of fields) {
    if (pointer[field] !== undefined && pointer[field] !== null) {
      if (typeof pointer[field] !== 'string' || !pointer[field].trim()) {
        throw new Error(`Invalid pointer field "${field}" in current.json`);
      }
      return pointer[field].trim();
    }
  }
  return null;
}

function hasInlineDatasetPayload(pointer) {
  return Boolean(
    isPlainObject(pointer.models) ||
      isPlainObject(pointer.prices) ||
      isPlainObject(pointer.pricing) ||
      isPlainObject(pointer.services) ||
      isPlainObject(pointer.rates) ||
      isPlainObject(pointer.cloud) ||
      isPlainObject(pointer.data) ||
      Array.isArray(pointer.entries)
  );
}

/**
 * Load and verify a local offline Crew dataset from `$CREW_CONFIG_DIR/datasets/<datasetId>/current.json`.
 *
 * Returns `null` ONLY when the dataset directory or `current.json` does not exist (`ENOENT`).
 * Fails closed (throws) on symlinks, path traversal, declared SHA-256 mismatch, malformed checksum,
 * missing pinned bundle file, oversize files, or malformed JSON.
 */
function loadLocalDatasetBundle(datasetId, opts = {}) {
  const safeId = assertValidDatasetId(datasetId);
  const options = isPlainObject(opts) ? opts : {};
  const datasetDir = resolveDatasetDir(safeId, options);
  const pointerPath = path.join(datasetDir, 'current.json');

  // Verify no ancestor or leaf symlinks even if ENOENT (catches dangling symlinks).
  assertNoAncestorSymlinks(pointerPath, `${safeId} current.json`);
  const pointerStat = assertNotSymlinkIfExists(pointerPath, `${safeId} current.json`);
  if (!pointerStat) {
    return null;
  }

  const pointer = readJsonObjectBounded(pointerPath, MAX_POINTER_BYTES, `${safeId} current.json`);
  const { declared: hasDeclaredSha, raw: declaredShaRaw } = extractDeclaredSha256(pointer);
  if (options.requireChecksum === true && !hasDeclaredSha) {
    const err = new Error(`Missing required SHA-256 checksum in ${safeId} current.json`);
    err.code = 'E_CHECKSUM_REQUIRED';
    throw err;
  }

  const explicitTarget = extractPointerBundleTarget(pointer);
  let targetRelPath = explicitTarget;

  if (!targetRelPath) {
    if (hasInlineDatasetPayload(pointer)) {
      if (hasDeclaredSha) {
        // Verify checksum against canonical inline payload JSON if declared without an external file.
        const rawPointer = readContainedRegularBufferWithSha256(
          pointerPath,
          datasetDir,
          MAX_POINTER_BYTES,
          `${safeId} current.json`
        );
        verifyDeclaredSha256(rawPointer.sha256, declaredShaRaw, `${safeId} current.json`);
      }
      return {
        datasetId: safeId,
        datasetDir,
        pointerPath,
        bundlePath: pointerPath,
        version: typeof pointer.version === 'string' ? pointer.version : null,
        updatedAt: typeof pointer.updatedAt === 'string' ? pointer.updatedAt : pointer.updated_at || null,
        sha256: null,
        sha256Verified: hasDeclaredSha,
        payload: pointer,
      };
    }

    // Probe standard contained candidate filenames inside datasetDir.
    const candidates = [];
    if (typeof pointer.version === 'string' && pointer.version.trim() && !CONTROL_CHAR_RE.test(pointer.version)) {
      const ver = pointer.version.trim();
      if (!ver.includes('/') && !ver.includes('\\') && !ver.includes('..')) {
        candidates.push(`${ver}.json`, path.join('snapshots', `${ver}.json`));
      }
    }
    candidates.push('bundle.json', 'data.json', 'prices.json', 'catalog.json');

    for (const rel of candidates) {
      const probe = path.resolve(datasetDir, rel);
      assertContainedPath(datasetDir, probe, `${safeId} bundle candidate`);
      const st = assertNotSymlinkIfExists(probe, `${safeId} bundle candidate`);
      if (st && st.isFile()) {
        targetRelPath = rel;
        break;
      }
    }
    if (!targetRelPath) {
      throw new Error(`Dataset pointer ${safeId}/current.json does not reference a bundle file`);
    }
  }

  if (CONTROL_CHAR_RE.test(targetRelPath) || path.isAbsolute(targetRelPath)) {
    const err = new Error(
      `Refused unsafe or absolute bundle path in ${safeId}/current.json: ${targetRelPath}`
    );
    err.code = 'E_PATH_ESCAPE';
    throw err;
  }

  const bundlePath = assertContainedPath(
    datasetDir,
    path.resolve(datasetDir, targetRelPath),
    `${safeId} bundle`
  );
  const { buffer, sha256, bytes } = readContainedRegularBufferWithSha256(
    bundlePath,
    datasetDir,
    MAX_BUNDLE_BYTES,
    `${safeId} bundle`
  );

  let sha256Verified = false;
  if (hasDeclaredSha) {
    verifyDeclaredSha256(sha256, declaredShaRaw, `${safeId} bundle (${targetRelPath})`);
    sha256Verified = true;
  }

  let payload;
  try {
    payload = JSON.parse(buffer.toString('utf8'));
  } catch (err) {
    throw new Error(
      `Invalid JSON in ${safeId} bundle (${targetRelPath}): ${err && err.message ? err.message : String(err)}`
    );
  }
  if (!isPlainObject(payload) && !Array.isArray(payload)) {
    throw new Error(`Invalid ${safeId} bundle (${targetRelPath}): expected JSON object or array`);
  }

  return {
    datasetId: safeId,
    datasetDir,
    pointerPath,
    bundlePath,
    bytes,
    version: typeof pointer.version === 'string' ? pointer.version : null,
    updatedAt: typeof pointer.updatedAt === 'string' ? pointer.updatedAt : pointer.updated_at || null,
    sha256,
    sha256Verified,
    payload,
  };
}

/**
 * Optional read-only delegation to `crew datasets query --dataset <id> --json`
 * (`shell: false`, scrubbed child env, `--enclave` forwarded when active).
 */
function queryCrewDataset(datasetId, opts = {}) {
  const safeId = assertValidDatasetId(datasetId);
  const options = isPlainObject(opts) ? opts : {};
  const effectiveEnv = options.env && typeof options.env === 'object' ? options.env : process.env;
  const crewBin =
    typeof options.crewBin === 'string' && options.crewBin.trim()
      ? options.crewBin.trim()
      : findExecutableOnPath('crew', effectiveEnv);

  const args = ['datasets', 'query', '--dataset', safeId, '--json'];
  if (options.query !== undefined && options.query !== null && String(options.query).trim() !== '') {
    const queryStr = String(options.query).trim();
    if (CONTROL_CHAR_RE.test(queryStr)) {
      return { ok: false, error: 'Rejected dataset query containing control characters', args };
    }
    args.push('--query', queryStr);
  }
  if (options.enclave === true) {
    args.push('--enclave');
  }

  if (!crewBin) {
    return { ok: false, error: 'crew binary not found on PATH', args };
  }
  if (CONTROL_CHAR_RE.test(crewBin) || PS1_EXT_RE.test(crewBin) || UNSAFE_BIN_RE.test(crewBin)) {
    return { ok: false, error: 'Rejected unsafe crew executable path', args };
  }

  const spawnFn = typeof options.spawnFn === 'function' ? options.spawnFn : spawnSync;
  const scrubbedEnv = scrubChildEnv(effectiveEnv);
  if (options.crewConfigDir) {
    scrubbedEnv.CREW_CONFIG_DIR = path.resolve(String(options.crewConfigDir));
  }

  const result = spawnFn(crewBin, args, {
    shell: false,
    encoding: 'utf8',
    env: scrubbedEnv,
    timeout: Number.isFinite(Number(options.timeoutMs)) ? Number(options.timeoutMs) : DEFAULT_CLI_TIMEOUT_MS,
    maxBuffer: MAX_CLI_OUTPUT_BYTES,
    windowsHide: true,
  });

  if (!result || result.error) {
    return {
      ok: false,
      error: result && result.error ? result.error.message : 'crew datasets query failed to spawn',
      status: result ? result.status : null,
      args,
    };
  }
  if (result.status !== 0) {
    return {
      ok: false,
      error: (result.stderr || '').trim() || `crew datasets query exited with status ${result.status}`,
      status: result.status,
      args,
    };
  }

  const stdout = String(result.stdout || '').trim();
  if (!stdout) {
    return { ok: false, error: 'crew datasets query returned empty stdout', status: 0, args };
  }

  try {
    const parsed = JSON.parse(stdout);
    if (!isPlainObject(parsed) && !Array.isArray(parsed)) {
      return { ok: false, error: 'crew datasets query returned non-object/array JSON', status: 0, args };
    }
    return {
      ok: true,
      datasetId: safeId,
      enclave: options.enclave === true,
      args,
      loadedVia: 'crew-cli',
      data: parsed,
    };
  } catch (err) {
    return {
      ok: false,
      error: `Invalid JSON from crew datasets query: ${err && err.message ? err.message : String(err)}`,
      status: 0,
      args,
    };
  }
}

function isLocalModelIdOrProvider(modelId, provider) {
  const prov = typeof provider === 'string' ? provider.trim().toLowerCase() : '';
  if (prov && LOCAL_PROVIDER_SET.has(prov)) return true;
  const id = typeof modelId === 'string' ? modelId.trim().toLowerCase() : '';
  if (!id) return false;
  if (LOCAL_PROVIDER_SET.has(id) || id === 'tier:local') return true;
  for (const prefix of LOCAL_PROVIDER_SET) {
    if (id.startsWith(`${prefix}/`) || id.startsWith(`${prefix}:`)) return true;
  }
  return false;
}

function inferProviderFromModelId(modelId) {
  const id = String(modelId || '').trim().toLowerCase();
  const slashIdx = id.indexOf('/');
  if (slashIdx > 0) {
    return id.slice(0, slashIdx);
  }
  if (id.startsWith('claude')) return 'anthropic';
  if (id.startsWith('gpt-') || id.startsWith('o1') || id.startsWith('o3') || id.startsWith('o4')) return 'openai';
  if (id.startsWith('gemini')) return 'google';
  if (id.startsWith('grok')) return 'xai';
  if (id.startsWith('deepseek')) return 'deepseek';
  if (isLocalModelIdOrProvider(id, '')) return 'local';
  return 'unknown';
}

function inferModelTier(modelId, entry, isLocal) {
  if (isLocal) return 'local';
  if (typeof entry.tier === 'string' && entry.tier.trim()) return entry.tier.trim().toLowerCase();
  const id = String(modelId || '').toLowerCase();
  if (/(?:haiku|mini|flash|nano|small|lite)/.test(id)) return 'efficient';
  return 'frontier';
}

function normalizeModelEntry(rawKey, rawEntry, pricingSource, datasetVersion) {
  if (!isPlainObject(rawEntry)) return null;
  const key = String(rawKey || rawEntry.model || rawEntry.id || '').trim().toLowerCase();
  if (!key || LITELLM_METADATA_KEYS.has(key)) return null;

  const provider = String(
    rawEntry.provider || rawEntry.litellm_provider || inferProviderFromModelId(key)
  )
    .trim()
    .toLowerCase();
  const isLocal = rawEntry.isLocal === true || isLocalModelIdOrProvider(key, provider);

  if (isLocal) {
    return {
      model: key,
      provider: provider || 'local',
      tier: 'local',
      isLocal: true,
      input: 0,
      cacheRead: 0,
      cacheWrite: 0,
      output: 0,
      reasoning: 0,
      currency: 'USD',
      unit: 'usd_per_1m_tokens',
      pricingSource,
      datasetVersion: datasetVersion || null,
    };
  }

  // Detect per-token (LiteLLM native) vs per-1M-tokens schema.
  const perTokenInput = parseFiniteNonNegativeStrict(rawEntry.input_cost_per_token);
  const perTokenOutput = parseFiniteNonNegativeStrict(rawEntry.output_cost_per_token);
  const perTokenCacheRead = parseFiniteNonNegativeStrict(rawEntry.cache_read_input_token_cost);
  const perTokenCacheWrite = parseFiniteNonNegativeStrict(rawEntry.cache_creation_input_token_cost);
  const perTokenReasoning = parseFiniteNonNegativeStrict(
    rawEntry.output_cost_per_reasoning_token !== undefined
      ? rawEntry.output_cost_per_reasoning_token
      : rawEntry.reasoning_cost_per_token
  );

  const hasPerToken = perTokenInput !== null || perTokenOutput !== null;

  const per1MInput = parseFiniteNonNegativeStrict(
    rawEntry.input !== undefined
      ? rawEntry.input
      : rawEntry.inputPer1M !== undefined
        ? rawEntry.inputPer1M
        : rawEntry.input_per_1m !== undefined
          ? rawEntry.input_per_1m
          : rawEntry.inputUsdPer1M
  );
  const per1MOutput = parseFiniteNonNegativeStrict(
    rawEntry.output !== undefined
      ? rawEntry.output
      : rawEntry.outputPer1M !== undefined
        ? rawEntry.outputPer1M
        : rawEntry.output_per_1m !== undefined
          ? rawEntry.output_per_1m
          : rawEntry.outputUsdPer1M
  );
  const per1MCacheRead = parseFiniteNonNegativeStrict(
    rawEntry.cacheRead !== undefined
      ? rawEntry.cacheRead
      : rawEntry.cacheReadPer1M !== undefined
        ? rawEntry.cacheReadPer1M
        : rawEntry.cache_read_per_1m !== undefined
          ? rawEntry.cache_read_per_1m
          : rawEntry.cache_read
  );
  const per1MCacheWrite = parseFiniteNonNegativeStrict(
    rawEntry.cacheWrite !== undefined
      ? rawEntry.cacheWrite
      : rawEntry.cacheWritePer1M !== undefined
        ? rawEntry.cacheWritePer1M
        : rawEntry.cache_write_per_1m !== undefined
          ? rawEntry.cache_write_per_1m
          : rawEntry.cache_write
  );
  const per1MReasoning = parseFiniteNonNegativeStrict(
    rawEntry.reasoning !== undefined
      ? rawEntry.reasoning
      : rawEntry.reasoningPer1M !== undefined
        ? rawEntry.reasoningPer1M
        : rawEntry.reasoning_per_1m !== undefined
          ? rawEntry.reasoning_per_1m
          : rawEntry.reasoningUsdPer1M
  );

  let input;
  let output;
  let cacheRead;
  let cacheWrite;
  let reasoning;

  if (per1MInput !== null || per1MOutput !== null) {
    input = roundTo(per1MInput !== null ? per1MInput : 0, 6);
    output = roundTo(per1MOutput !== null ? per1MOutput : 0, 6);
    cacheRead = roundTo(per1MCacheRead !== null ? per1MCacheRead : input, 6);
    cacheWrite = roundTo(per1MCacheWrite !== null ? per1MCacheWrite : input, 6);
    reasoning = roundTo(per1MReasoning !== null ? per1MReasoning : output, 6);
  } else if (hasPerToken) {
    input = roundTo((perTokenInput !== null ? perTokenInput : 0) * 1e6, 6);
    output = roundTo((perTokenOutput !== null ? perTokenOutput : 0) * 1e6, 6);
    cacheRead = roundTo(perTokenCacheRead !== null ? perTokenCacheRead * 1e6 : input, 6);
    cacheWrite = roundTo(perTokenCacheWrite !== null ? perTokenCacheWrite * 1e6 : input, 6);
    reasoning = roundTo(perTokenReasoning !== null ? perTokenReasoning * 1e6 : output, 6);
  } else {
    return null;
  }

  return {
    model: key,
    provider,
    tier: inferModelTier(key, rawEntry, false),
    isLocal: false,
    input,
    cacheRead,
    cacheWrite,
    output,
    reasoning,
    currency: 'USD',
    unit: 'usd_per_1m_tokens',
    pricingSource,
    datasetVersion: datasetVersion || null,
  };
}

function parseModelPricingPayload(payload, pricingSource, datasetVersion) {
  const models = {};

  const ingestObjectMap = (obj) => {
    for (const [k, v] of Object.entries(obj)) {
      if (LITELLM_METADATA_KEYS.has(k)) continue;
      const entry = normalizeModelEntry(k, v, pricingSource, datasetVersion);
      if (entry) {
        models[entry.model] = entry;
      }
    }
  };

  if (Array.isArray(payload)) {
    for (const item of payload) {
      if (!isPlainObject(item)) continue;
      const entry = normalizeModelEntry(item.model || item.id || item.name, item, pricingSource, datasetVersion);
      if (entry) models[entry.model] = entry;
    }
    return models;
  }

  if (isPlainObject(payload)) {
    const container =
      (isPlainObject(payload.models) && payload.models) ||
      (isPlainObject(payload.prices) && payload.prices) ||
      (isPlainObject(payload.pricing) && payload.pricing) ||
      (isPlainObject(payload.data) && payload.data) ||
      null;

    if (container) {
      ingestObjectMap(container);
    } else if (Array.isArray(payload.entries)) {
      for (const item of payload.entries) {
        if (!isPlainObject(item)) continue;
        const entry = normalizeModelEntry(item.model || item.id || item.name, item, pricingSource, datasetVersion);
        if (entry) models[entry.model] = entry;
      }
    } else if (Array.isArray(payload.records)) {
      for (const item of payload.records) {
        if (!isPlainObject(item)) continue;
        const entry = normalizeModelEntry(item.model || item.id || item.name, item, pricingSource, datasetVersion);
        if (entry) models[entry.model] = entry;
      }
    } else {
      ingestObjectMap(payload);
    }
  }

  return models;
}

function normalizeCloudEntry(rawKey, rawEntry, pricingSource, datasetVersion) {
  if (!isPlainObject(rawEntry)) return null;

  const usdPerUnit = parseFiniteNonNegativeStrict(
    rawEntry.usdPerUnit !== undefined
      ? rawEntry.usdPerUnit
      : rawEntry.pricePerUnitUsd !== undefined
        ? rawEntry.pricePerUnitUsd
        : rawEntry.usd_per_unit !== undefined
          ? rawEntry.usd_per_unit
          : rawEntry.price_per_unit !== undefined
            ? rawEntry.price_per_unit
            : rawEntry.unitPriceUsd !== undefined
              ? rawEntry.unitPriceUsd
              : rawEntry.rateUsd !== undefined
                ? rawEntry.rateUsd
                : rawEntry.costPerUnit !== undefined
                  ? rawEntry.costPerUnit
                  : rawEntry.rate
  );
  if (usdPerUnit === null) return null;

  const keyStr = String(rawKey || rawEntry.key || rawEntry.id || '').trim().toLowerCase();
  const parts = keyStr.split(':').filter(Boolean);

  let provider = typeof rawEntry.provider === 'string' && rawEntry.provider.trim()
    ? rawEntry.provider.trim().toLowerCase()
    : parts.length >= 3
      ? parts[0]
      : 'generic';
  let category = typeof rawEntry.category === 'string' && rawEntry.category.trim()
    ? rawEntry.category.trim().toLowerCase()
    : parts.length >= 3
      ? parts[1]
      : parts.length === 2
        ? parts[0]
        : 'compute';
  let resource = typeof rawEntry.resource === 'string' && rawEntry.resource.trim()
    ? rawEntry.resource.trim().toLowerCase()
    : typeof rawEntry.service === 'string' && rawEntry.service.trim()
      ? rawEntry.service.trim().toLowerCase()
      : parts.length >= 3
        ? parts.slice(2).join(':')
        : parts.length === 2
          ? parts[1]
          : keyStr || 'unit';

  const normalizedKey = keyStr || (provider === 'generic' ? `${category}:${resource}` : `${provider}:${category}:${resource}`);
  const unit = typeof rawEntry.unit === 'string' && rawEntry.unit.trim() ? rawEntry.unit.trim().toLowerCase() : resource;
  const region = typeof rawEntry.region === 'string' && rawEntry.region.trim() ? rawEntry.region.trim().toLowerCase() : 'us-east-1';

  return {
    key: normalizedKey,
    provider,
    category,
    resource,
    unit,
    usdPerUnit: roundTo(usdPerUnit, 10),
    region,
    currency: 'USD',
    pricingSource,
    datasetVersion: datasetVersion || null,
  };
}

function parseCloudPricingPayload(payload, pricingSource, datasetVersion) {
  const rates = {};

  const addEntry = (k, v) => {
    const entry = normalizeCloudEntry(k, v, pricingSource, datasetVersion);
    if (entry) {
      rates[entry.key] = entry;
    }
  };

  const MAX_CLOUD_PRICING_NODES = 20000;
  const seenMaps = new WeakSet();
  let visitedNodes = 0;

  const ingestMap = (obj, prefix = '') => {
    if (!obj || typeof obj !== 'object' || seenMaps.has(obj) || visitedNodes >= MAX_CLOUD_PRICING_NODES) {
      return;
    }
    seenMaps.add(obj);
    try {
      for (const [k, v] of Object.entries(obj)) {
        if (visitedNodes >= MAX_CLOUD_PRICING_NODES) break;
        visitedNodes += 1;
        if (LITELLM_METADATA_KEYS.has(k)) continue;
        if (!isPlainObject(v)) continue;
        const fullKey = prefix ? `${prefix}:${k}` : k;
        const direct = normalizeCloudEntry(fullKey, v, pricingSource, datasetVersion);
        if (direct) {
          rates[direct.key] = direct;
        } else {
          // Support nested provider -> category -> resource maps up to 3 levels deep.
          const depth = fullKey.split(':').length;
          if (depth < 3) {
            ingestMap(v, fullKey);
          }
        }
      }
    } finally {
      seenMaps.delete(obj);
    }
  };

  if (Array.isArray(payload)) {
    for (const item of payload) {
      if (!isPlainObject(item)) continue;
      addEntry(item.key || item.id, item);
    }
    return rates;
  }

  if (isPlainObject(payload)) {
    const container =
      (isPlainObject(payload.rates) && payload.rates) ||
      (isPlainObject(payload.services) && payload.services) ||
      (isPlainObject(payload.cloud) && payload.cloud) ||
      (isPlainObject(payload.prices) && payload.prices) ||
      (isPlainObject(payload.data) && payload.data) ||
      null;

    if (container) {
      ingestMap(container);
    } else if (Array.isArray(payload.entries)) {
      for (const item of payload.entries) {
        if (!isPlainObject(item)) continue;
        addEntry(item.key || item.id, item);
      }
    } else if (Array.isArray(payload.records)) {
      for (const item of payload.records) {
        if (!isPlainObject(item)) continue;
        addEntry(item.key || item.id, item);
      }
    } else {
      ingestMap(payload);
    }
  }

  return rates;
}

function buildBuiltinModelCatalog(datasetDir) {
  const models = {};
  for (const [k, v] of Object.entries(BUILTIN_MODEL_PRICING)) {
    models[k] = {
      model: k,
      provider: v.provider,
      tier: v.tier,
      isLocal: v.isLocal,
      input: v.input,
      cacheRead: v.cacheRead,
      cacheWrite: v.cacheWrite,
      output: v.output,
      reasoning: v.reasoning,
      currency: 'USD',
      unit: 'usd_per_1m_tokens',
      pricingSource: 'builtin-fallback',
      datasetVersion: 'builtin-v1',
    };
  }
  return {
    _kind: 'model-pricing-catalog',
    datasetId: DATASET_IDS.model,
    pricingSource: 'builtin-fallback',
    loadedVia: 'builtin-fallback',
    datasetDir,
    bundlePath: null,
    version: 'builtin-v1',
    updatedAt: null,
    sha256: null,
    sha256Verified: false,
    modelCount: Object.keys(models).length,
    models,
  };
}

function buildBuiltinCloudCatalog(datasetDir) {
  const rates = {};
  for (const [k, v] of Object.entries(BUILTIN_CLOUD_PRICING)) {
    rates[k] = {
      key: k,
      provider: v.provider,
      category: v.category,
      resource: v.resource,
      unit: v.unit,
      usdPerUnit: v.usdPerUnit,
      region: v.region,
      currency: 'USD',
      pricingSource: 'builtin-fallback',
      datasetVersion: 'builtin-v1',
    };
  }
  return {
    _kind: 'cloud-pricing-catalog',
    datasetId: DATASET_IDS.cloud,
    pricingSource: 'builtin-fallback',
    loadedVia: 'builtin-fallback',
    datasetDir,
    bundlePath: null,
    version: 'builtin-v1',
    updatedAt: null,
    sha256: null,
    sha256Verified: false,
    rateCount: Object.keys(rates).length,
    rates,
  };
}

/**
 * Load the multi-provider LLM token pricing catalog (`litellm-model-pricing`).
 *
 * Resolution order:
 *   1. Optional read-only `crew datasets query --dataset litellm-model-pricing --json`
 *      when `opts.delegateToCrew === true`.
 *   2. Offline `$CREW_CONFIG_DIR/datasets/litellm-model-pricing/current.json` + pinned
 *      bundle verified with `O_NOFOLLOW`, ancestor symlink checks, and SHA-256 checksum
 *      (fail-closed on tamper/symlink escape).
 *   3. Compact built-in fallback map (`pricingSource: "builtin-fallback"`) when the
 *      offline dataset is not yet synced.
 */
function loadModelPricingCatalog(opts = {}) {
  const options = isPlainObject(opts) ? opts : {};
  const datasetId = DATASET_IDS.model;
  const datasetDir = resolveDatasetDir(datasetId, options);

  if (options.delegateToCrew === true) {
    const cliResult = queryCrewDataset(datasetId, options);
    if (cliResult.ok) {
      const version =
        isPlainObject(cliResult.data) && typeof cliResult.data.version === 'string'
          ? cliResult.data.version
          : null;
      const models = parseModelPricingPayload(cliResult.data, 'crew-dataset', version);
      return {
        _kind: 'model-pricing-catalog',
        datasetId,
        pricingSource: 'crew-dataset',
        loadedVia: 'crew-cli',
        enclave: options.enclave === true,
        datasetDir,
        bundlePath: null,
        version,
        updatedAt:
          isPlainObject(cliResult.data) && typeof cliResult.data.updatedAt === 'string'
            ? cliResult.data.updatedAt
            : null,
        sha256: null,
        sha256Verified: false,
        modelCount: Object.keys(models).length,
        models,
      };
    }
    if (options.strictDelegation === true) {
      throw new Error(`Crew dataset delegation failed for ${datasetId}: ${cliResult.error}`);
    }
  }

  const localBundle = loadLocalDatasetBundle(datasetId, options);
  if (localBundle) {
    const models = parseModelPricingPayload(localBundle.payload, 'crew-dataset', localBundle.version);
    return {
      _kind: 'model-pricing-catalog',
      datasetId,
      pricingSource: 'crew-dataset',
      loadedVia: 'local-bundle',
      enclave: options.enclave === true,
      datasetDir: localBundle.datasetDir,
      bundlePath: localBundle.bundlePath,
      version: localBundle.version,
      updatedAt: localBundle.updatedAt,
      sha256: localBundle.sha256,
      sha256Verified: localBundle.sha256Verified,
      modelCount: Object.keys(models).length,
      models,
    };
  }

  return buildBuiltinModelCatalog(datasetDir);
}

/**
 * Load the cloud infrastructure (compute/storage/egress) pricing catalog (`cloud-pricing`).
 */
function loadCloudPricingCatalog(opts = {}) {
  const options = isPlainObject(opts) ? opts : {};
  const datasetId = DATASET_IDS.cloud;
  const datasetDir = resolveDatasetDir(datasetId, options);

  if (options.delegateToCrew === true) {
    const cliResult = queryCrewDataset(datasetId, options);
    if (cliResult.ok) {
      const version =
        isPlainObject(cliResult.data) && typeof cliResult.data.version === 'string'
          ? cliResult.data.version
          : null;
      const rates = parseCloudPricingPayload(cliResult.data, 'crew-dataset', version);
      return {
        _kind: 'cloud-pricing-catalog',
        datasetId,
        pricingSource: 'crew-dataset',
        loadedVia: 'crew-cli',
        enclave: options.enclave === true,
        datasetDir,
        bundlePath: null,
        version,
        updatedAt:
          isPlainObject(cliResult.data) && typeof cliResult.data.updatedAt === 'string'
            ? cliResult.data.updatedAt
            : null,
        sha256: null,
        sha256Verified: false,
        rateCount: Object.keys(rates).length,
        rates,
      };
    }
    if (options.strictDelegation === true) {
      throw new Error(`Crew dataset delegation failed for ${datasetId}: ${cliResult.error}`);
    }
  }

  const localBundle = loadLocalDatasetBundle(datasetId, options);
  if (localBundle) {
    const rates = parseCloudPricingPayload(localBundle.payload, 'crew-dataset', localBundle.version);
    return {
      _kind: 'cloud-pricing-catalog',
      datasetId,
      pricingSource: 'crew-dataset',
      loadedVia: 'local-bundle',
      enclave: options.enclave === true,
      datasetDir: localBundle.datasetDir,
      bundlePath: localBundle.bundlePath,
      version: localBundle.version,
      updatedAt: localBundle.updatedAt,
      sha256: localBundle.sha256,
      sha256Verified: localBundle.sha256Verified,
      rateCount: Object.keys(rates).length,
      rates,
    };
  }

  return buildBuiltinCloudCatalog(datasetDir);
}

function stripDateSuffix(modelKey) {
  return modelKey
    .replace(/-\d{4}-\d{2}-\d{2}$/, '')
    .replace(/-\d{8}$/, '')
    .replace(/@\d{8}$/, '');
}

function matchModelInMap(rawModelId, modelsMap) {
  if (!isPlainObject(modelsMap)) return null;
  const normalized = String(rawModelId || '').trim().toLowerCase();
  if (!normalized) return null;

  // 1. Exact match
  if (modelsMap[normalized]) {
    return { entry: modelsMap[normalized], exactMatch: true };
  }

  // 2. Strip provider prefix (e.g. "anthropic/claude-sonnet-4-5" -> "claude-sonnet-4-5")
  const slashIdx = normalized.indexOf('/');
  const stripped = slashIdx > 0 ? normalized.slice(slashIdx + 1) : normalized;
  if (stripped !== normalized && modelsMap[stripped]) {
    return { entry: modelsMap[stripped], exactMatch: true };
  }

  // 3. Date-suffix stripped (e.g. "claude-sonnet-4-5-20250929" -> "claude-sonnet-4-5")
  const noDateFull = stripDateSuffix(normalized);
  if (noDateFull !== normalized && modelsMap[noDateFull]) {
    return { entry: modelsMap[noDateFull], exactMatch: false };
  }
  const noDateStripped = stripDateSuffix(stripped);
  if (noDateStripped !== stripped && modelsMap[noDateStripped]) {
    return { entry: modelsMap[noDateStripped], exactMatch: false };
  }

  // 4. Try adding common provider prefixes when looking up bare name against LiteLLM dataset
  if (slashIdx === -1) {
    for (const prefix of PROVIDER_PREFIXES) {
      const candidate = `${prefix}/${normalized}`;
      if (modelsMap[candidate]) {
        return { entry: modelsMap[candidate], exactMatch: true };
      }
      const noDateCandidate = `${prefix}/${noDateFull}`;
      if (noDateCandidate !== candidate && modelsMap[noDateCandidate]) {
        return { entry: modelsMap[noDateCandidate], exactMatch: false };
      }
    }
  }

  // 5. Longest family prefix match (bounded to >= 4 chars and boundary separator)
  let bestKey = null;
  for (const key of Object.keys(modelsMap)) {
    const keyBare = key.includes('/') ? key.slice(key.indexOf('/') + 1) : key;
    if (keyBare.length < 4) continue;
    if (
      noDateStripped.startsWith(`${keyBare}-`) ||
      noDateStripped.startsWith(`${keyBare}.`) ||
      noDateStripped.startsWith(`${keyBare}:`)
    ) {
      if (!bestKey || keyBare.length > bestKey.length) {
        bestKey = key;
      }
    }
  }
  if (bestKey) {
    return { entry: modelsMap[bestKey], exactMatch: false };
  }

  return null;
}

/**
 * Look up LLM token pricing (`USD per 1M tokens`) for `modelId`.
 * Local models (`ollama/*`, `local/*`, `lmstudio/*`, `vllm/*`, `mlx/*`, `llama.cpp/*`, `jan/*`)
 * always resolve strictly to `$0.00` frontier burn (`isLocal: true`).
 */
function lookupModelPrice(modelId, catalogOrOpts = null, extraOpts = {}) {
  const requestedModel = typeof modelId === 'string' ? modelId.trim() : '';
  if (!requestedModel) return null;

  const opts = isPlainObject(extraOpts) ? extraOpts : {};
  const catalog =
    isPlainObject(catalogOrOpts) && catalogOrOpts._kind === 'model-pricing-catalog'
      ? catalogOrOpts
      : loadModelPricingCatalog(isPlainObject(catalogOrOpts) ? catalogOrOpts : opts);

  // Strict $0.00 local control-plane / local LLM detection (INV-LLM-04).
  if (isLocalModelIdOrProvider(requestedModel, opts.provider)) {
    const prov =
      opts.provider ||
      (requestedModel.includes('/')
        ? requestedModel.slice(0, requestedModel.indexOf('/')).toLowerCase()
        : requestedModel.includes(':')
          ? requestedModel.slice(0, requestedModel.indexOf(':')).toLowerCase()
          : 'local');
    return {
      model: requestedModel.toLowerCase(),
      requestedModel,
      provider: prov || 'local',
      tier: 'local',
      isLocal: true,
      input: 0,
      cacheRead: 0,
      cacheWrite: 0,
      output: 0,
      reasoning: 0,
      currency: 'USD',
      unit: 'usd_per_1m_tokens',
      pricingSource: catalog.pricingSource,
      datasetVersion: catalog.version || null,
      exactMatch: true,
    };
  }

  const matched = matchModelInMap(requestedModel, catalog.models);
  if (matched) {
    return {
      ...matched.entry,
      requestedModel,
      exactMatch: matched.exactMatch,
    };
  }

  // If primary catalog came from a partial crew-dataset, optionally fall back to built-in map
  // while explicitly tagging the fallback item as `pricingSource: "builtin-fallback"`.
  if (catalog.pricingSource === 'crew-dataset' && opts.allowBuiltinFallback !== false) {
    const builtinCatalog = buildBuiltinModelCatalog(catalog.datasetDir);
    const builtinMatch = matchModelInMap(requestedModel, builtinCatalog.models);
    if (builtinMatch) {
      return {
        ...builtinMatch.entry,
        requestedModel,
        exactMatch: builtinMatch.exactMatch,
      };
    }
  }

  // Optional explicit tier fallback (e.g., opts.defaultTier = 'frontier' | 'efficient' | 'local')
  if (typeof opts.defaultTier === 'string' && opts.defaultTier.trim()) {
    const tierKey = `tier:${opts.defaultTier.trim().toLowerCase()}`;
    const builtinTier = BUILTIN_MODEL_PRICING[tierKey];
    if (builtinTier) {
      return {
        model: tierKey,
        requestedModel,
        provider: builtinTier.provider,
        tier: builtinTier.tier,
        isLocal: builtinTier.isLocal,
        input: builtinTier.input,
        cacheRead: builtinTier.cacheRead,
        cacheWrite: builtinTier.cacheWrite,
        output: builtinTier.output,
        reasoning: builtinTier.reasoning,
        currency: 'USD',
        unit: 'usd_per_1m_tokens',
        pricingSource: 'builtin-fallback',
        datasetVersion: 'builtin-v1',
        exactMatch: false,
        fallbackTier: builtinTier.tier,
      };
    }
  }

  return null;
}

function matchCloudInMap(spec, ratesMap) {
  if (!isPlainObject(ratesMap)) return null;

  let rawKey = '';
  let provider = '';
  let category = '';
  let resource = '';
  let region = '';

  if (typeof spec === 'string') {
    rawKey = spec.trim().toLowerCase();
  } else if (isPlainObject(spec)) {
    rawKey = typeof spec.key === 'string' ? spec.key.trim().toLowerCase() : '';
    provider = typeof spec.provider === 'string' ? spec.provider.trim().toLowerCase() : '';
    category = typeof spec.category === 'string' ? spec.category.trim().toLowerCase() : '';
    resource =
      typeof spec.resource === 'string'
        ? spec.resource.trim().toLowerCase()
        : typeof spec.service === 'string'
          ? spec.service.trim().toLowerCase()
          : '';
    region = typeof spec.region === 'string' ? spec.region.trim().toLowerCase() : '';
  } else {
    return null;
  }

  const candidates = [];
  if (rawKey) {
    candidates.push(rawKey);
    const compact = rawKey.replace(/[^a-z0-9]/g, '');
    if (CLOUD_KEY_ALIASES[rawKey]) candidates.push(CLOUD_KEY_ALIASES[rawKey]);
    if (CLOUD_KEY_ALIASES[compact]) candidates.push(CLOUD_KEY_ALIASES[compact]);
    if (rawKey.includes('/')) candidates.push(rawKey.replace(/\//g, ':'));
  }
  if (provider && category && resource) {
    if (region) candidates.push(`${provider}:${category}:${resource}:${region}`);
    candidates.push(`${provider}:${category}:${resource}`);
  }
  if (category && resource) {
    candidates.push(`${category}:${resource}`);
  }
  if (provider && resource) {
    candidates.push(`${provider}:${resource}`);
  }
  if (resource && CLOUD_KEY_ALIASES[resource]) {
    candidates.push(CLOUD_KEY_ALIASES[resource]);
  }
  if (category && CLOUD_KEY_ALIASES[category]) {
    candidates.push(CLOUD_KEY_ALIASES[category]);
  }

  for (let i = 0; i < candidates.length; i += 1) {
    const key = candidates[i];
    if (ratesMap[key]) {
      return { entry: ratesMap[key], exactMatch: i === 0 };
    }
  }

  // Fallback field-based scan when provider/category/resource were supplied explicitly.
  if (category || resource) {
    const entries = Object.values(ratesMap);
    const match = entries.find(
      (e) =>
        (!provider || e.provider === provider || e.provider === 'generic') &&
        (!category || e.category === category) &&
        (!resource || e.resource === resource)
    );
    if (match) {
      return { entry: match, exactMatch: false };
    }
  }

  return null;
}

/**
 * Look up a cloud compute/storage/egress unit price (`USD per unit`).
 */
function lookupCloudUnitPrice(spec, catalogOrOpts = null, extraOpts = {}) {
  const opts = isPlainObject(extraOpts) ? extraOpts : {};
  const catalog =
    isPlainObject(catalogOrOpts) && catalogOrOpts._kind === 'cloud-pricing-catalog'
      ? catalogOrOpts
      : loadCloudPricingCatalog(isPlainObject(catalogOrOpts) ? catalogOrOpts : opts);

  const matched = matchCloudInMap(spec, catalog.rates);
  if (matched) {
    return {
      ...matched.entry,
      exactMatch: matched.exactMatch,
    };
  }

  if (catalog.pricingSource === 'crew-dataset' && opts.allowBuiltinFallback !== false) {
    const builtinCatalog = buildBuiltinCloudCatalog(catalog.datasetDir);
    const builtinMatch = matchCloudInMap(spec, builtinCatalog.rates);
    if (builtinMatch) {
      return {
        ...builtinMatch.entry,
        exactMatch: builtinMatch.exactMatch,
      };
    }
  }

  return null;
}

function isResolvedModelPrice(obj) {
  return (
    isPlainObject(obj) &&
    typeof obj.input === 'number' &&
    typeof obj.output === 'number' &&
    typeof obj.pricingSource === 'string' &&
    obj._kind !== 'model-pricing-catalog'
  );
}

/**
 * Price a full LLM token waterfall (`freshInput`, `cacheRead`, `cacheWrite`, `output`,
 * `reasoning`, `retries`, and `$0.00` `localControlPlaneTokens`) with prompt-cache
 * efficiency and retry-amplification bleed diagnostics.
 *
 * Signatures supported:
 *   - `priceTokenWaterfall(usage, catalogOrOpts)` (with `usage.model`)
 *   - `priceTokenWaterfall(usage, modelId, catalogOrOpts)`
 *   - `priceTokenWaterfall(usage, resolvedPriceObj)`
 */
function priceTokenWaterfall(usage = {}, modelOrCatalog = null, maybeCatalogOrOpts = null) {
  const src = isPlainObject(usage) ? usage : {};

  let price = null;
  if (isResolvedModelPrice(modelOrCatalog)) {
    price = modelOrCatalog;
  } else if (typeof modelOrCatalog === 'string' && modelOrCatalog.trim()) {
    price = lookupModelPrice(modelOrCatalog.trim(), maybeCatalogOrOpts, {
      defaultTier: src.defaultTier || (isPlainObject(maybeCatalogOrOpts) ? maybeCatalogOrOpts.defaultTier : undefined),
    });
  } else {
    const modelId =
      typeof src.model === 'string' && src.model.trim()
        ? src.model.trim()
        : typeof src.modelId === 'string' && src.modelId.trim()
          ? src.modelId.trim()
          : 'tier:frontier';
    const catalogOrOpts = modelOrCatalog || maybeCatalogOrOpts;
    price = lookupModelPrice(modelId, catalogOrOpts, {
      defaultTier: src.defaultTier || 'frontier',
    });
  }

  if (!price) {
    throw new Error(`Unable to resolve pricing for model: ${String(src.model || modelOrCatalog || 'unknown')}`);
  }

  const freshInput = toNonNegativeFinite(
    src.freshInput !== undefined
      ? src.freshInput
      : src.fresh_input !== undefined
        ? src.fresh_input
        : src.inputTokens !== undefined
          ? src.inputTokens
          : src.input_tokens !== undefined
            ? src.input_tokens
            : src.input !== undefined
              ? src.input
              : src.uncachedInput,
    0
  );
  const cacheRead = toNonNegativeFinite(
    src.cacheRead !== undefined
      ? src.cacheRead
      : src.cache_read !== undefined
        ? src.cache_read
        : src.cacheReadTokens !== undefined
          ? src.cacheReadTokens
          : src.cache_read_input_tokens,
    0
  );
  const cacheWrite = toNonNegativeFinite(
    src.cacheWrite !== undefined
      ? src.cacheWrite
      : src.cache_write !== undefined
        ? src.cache_write
        : src.cacheWriteTokens !== undefined
          ? src.cacheWriteTokens
          : src.cache_creation_input_tokens,
    0
  );
  const output = toNonNegativeFinite(
    src.output !== undefined
      ? src.output
      : src.outputTokens !== undefined
        ? src.outputTokens
        : src.output_tokens,
    0
  );
  const reasoning = toNonNegativeFinite(
    src.reasoning !== undefined
      ? src.reasoning
      : src.reasoningTokens !== undefined
        ? src.reasoningTokens
        : src.reasoning_tokens !== undefined
          ? src.reasoning_tokens
          : src.thinkingTokens !== undefined
            ? src.thinkingTokens
            : src.thinking_tokens,
    0
  );
  const explicitLocalTokens = toNonNegativeFinite(
    src.localControlPlaneTokens !== undefined
      ? src.localControlPlaneTokens
      : src.local_control_plane_tokens !== undefined
        ? src.local_control_plane_tokens
        : src.localTokens,
    0
  );

  // Local models NEVER accrue frontier USD burn (INV-LLM-04).
  const inputRate = price.isLocal ? 0 : toNonNegativeFinite(price.input, 0);
  const cacheReadRate = price.isLocal ? 0 : toNonNegativeFinite(price.cacheRead, inputRate);
  const cacheWriteRate = price.isLocal ? 0 : toNonNegativeFinite(price.cacheWrite, inputRate);
  const outputRate = price.isLocal ? 0 : toNonNegativeFinite(price.output, 0);
  const reasoningRate = price.isLocal ? 0 : toNonNegativeFinite(price.reasoning, outputRate);

  const freshInputUsd = roundTo((freshInput / 1e6) * inputRate, 6);
  const cacheReadUsd = roundTo((cacheRead / 1e6) * cacheReadRate, 6);
  const cacheWriteUsd = roundTo((cacheWrite / 1e6) * cacheWriteRate, 6);
  const outputUsd = roundTo((output / 1e6) * outputRate, 6);
  const reasoningUsd = roundTo((reasoning / 1e6) * reasoningRate, 6);
  const baseAttemptUsd = roundTo(freshInputUsd + cacheReadUsd + cacheWriteUsd + outputUsd + reasoningUsd, 6);
  const baseTokens = freshInput + cacheRead + cacheWrite + output + reasoning;

  // Retry amplification cost accounting:
  // Supports explicit retry waterfall object, retryTokens, retryMultiplier (>1), retryAttempts, or retries.
  let retryTokenCount = 0;
  let retryAmplificationCostUsd = 0;
  const retryWaterfall = isPlainObject(src.retryWaterfall)
    ? src.retryWaterfall
    : isPlainObject(src.retries)
      ? src.retries
      : isPlainObject(src.retryTokens)
        ? src.retryTokens
        : null;

  if (retryWaterfall) {
    const rFresh = toNonNegativeFinite(retryWaterfall.freshInput || retryWaterfall.input, 0);
    const rRead = toNonNegativeFinite(retryWaterfall.cacheRead, 0);
    const rWrite = toNonNegativeFinite(retryWaterfall.cacheWrite, 0);
    const rOut = toNonNegativeFinite(retryWaterfall.output, 0);
    const rReas = toNonNegativeFinite(retryWaterfall.reasoning, 0);
    retryTokenCount = rFresh + rRead + rWrite + rOut + rReas;
    retryAmplificationCostUsd = roundTo(
      (rFresh / 1e6) * inputRate +
        (rRead / 1e6) * cacheReadRate +
        (rWrite / 1e6) * cacheWriteRate +
        (rOut / 1e6) * outputRate +
        (rReas / 1e6) * reasoningRate,
      6
    );
  } else if (parseFiniteNonNegativeStrict(src.retryCostUsd) !== null) {
    retryAmplificationCostUsd = price.isLocal ? 0 : roundTo(Number(src.retryCostUsd), 6);
    retryTokenCount = toNonNegativeFinite(src.retryTokens, 0);
  } else if (Number.isFinite(Number(src.retryMultiplier)) && Number(src.retryMultiplier) > 1) {
    const extraFactor = Number(src.retryMultiplier) - 1;
    retryTokenCount = Math.round(baseTokens * extraFactor);
    retryAmplificationCostUsd = roundTo(baseAttemptUsd * extraFactor, 6);
  } else if (parseFiniteNonNegativeStrict(src.retryAttempts) !== null && Number(src.retryAttempts) > 0) {
    const attempts = Number(src.retryAttempts);
    retryTokenCount = Math.round(baseTokens * attempts);
    retryAmplificationCostUsd = roundTo(baseAttemptUsd * attempts, 6);
  } else if (typeof src.retryTokens === 'number' && Number.isFinite(src.retryTokens) && src.retryTokens > 0) {
    retryTokenCount = src.retryTokens;
    const blendedPer1M = baseTokens > 0 ? (baseAttemptUsd / baseTokens) * 1e6 : inputRate;
    retryAmplificationCostUsd = roundTo((retryTokenCount / 1e6) * blendedPer1M, 6);
  } else if (typeof src.retries === 'number' && Number.isFinite(src.retries) && src.retries > 0) {
    const treatAsTokens =
      src.retriesUnit === 'tokens' || src.retriesAsTokens === true || (!Number.isInteger(src.retries) && src.retries > 20) || src.retries > 20;
    if (treatAsTokens && src.retriesUnit !== 'attempts') {
      retryTokenCount = src.retries;
      const blendedPer1M = baseTokens > 0 ? (baseAttemptUsd / baseTokens) * 1e6 : inputRate;
      retryAmplificationCostUsd = roundTo((retryTokenCount / 1e6) * blendedPer1M, 6);
    } else {
      retryTokenCount = Math.round(baseTokens * src.retries);
      retryAmplificationCostUsd = roundTo(baseAttemptUsd * src.retries, 6);
    }
  }

  const totalCostUsd = price.isLocal ? 0 : roundTo(baseAttemptUsd + retryAmplificationCostUsd, 6);
  const billableTokens = price.isLocal ? 0 : baseTokens + retryTokenCount;
  const localControlPlaneTokens = price.isLocal
    ? explicitLocalTokens + baseTokens + retryTokenCount
    : explicitLocalTokens;
  const totalTokens = billableTokens + localControlPlaneTokens;

  // Prompt-cache efficiency & bleed diagnostics
  const totalInputTokens = freshInput + cacheRead + cacheWrite;
  const cacheHitRatePct = totalInputTokens > 0 ? roundTo((cacheRead / totalInputTokens) * 100, 2) : 0;
  const cacheWriteExceedsRead = cacheWrite > cacheRead;
  const excessCacheWriteTokens = cacheWriteExceedsRead ? cacheWrite - cacheRead : 0;
  const wastedCacheWriteUsd =
    price.isLocal || !cacheWriteExceedsRead
      ? 0
      : roundTo((excessCacheWriteTokens / 1e6) * cacheWriteRate, 6);
  const cacheWriteSurchargeWasteUsd =
    price.isLocal || !cacheWriteExceedsRead
      ? 0
      : roundTo((excessCacheWriteTokens / 1e6) * Math.max(0, cacheWriteRate - inputRate), 6);

  const totalOutputAndReasoning = output + reasoning;
  const reasoningSharePct =
    totalOutputAndReasoning > 0 ? roundTo((reasoning / totalOutputAndReasoning) * 100, 2) : 0;
  const effectiveUsdPer1MBillable =
    billableTokens > 0 ? roundTo((totalCostUsd / billableTokens) * 1e6, 6) : 0;

  return {
    model: price.model,
    requestedModel: price.requestedModel || price.model,
    provider: price.provider,
    tier: price.tier,
    isLocal: price.isLocal,
    pricingSource: price.pricingSource,
    datasetVersion: price.datasetVersion || null,
    ratesUsdPer1M: {
      input: inputRate,
      cacheRead: cacheReadRate,
      cacheWrite: cacheWriteRate,
      output: outputRate,
      reasoning: reasoningRate,
    },
    tokens: {
      freshInput,
      cacheRead,
      cacheWrite,
      output,
      reasoning,
      retryTokens: retryTokenCount,
      billableTokens,
      localControlPlaneTokens,
      totalTokens,
    },
    costsUsd: {
      freshInput: freshInputUsd,
      cacheRead: cacheReadUsd,
      cacheWrite: cacheWriteUsd,
      output: outputUsd,
      reasoning: reasoningUsd,
      baseAttempt: baseAttemptUsd,
      retries: retryAmplificationCostUsd,
      localControlPlane: 0,
      total: totalCostUsd,
    },
    diagnostics: {
      cacheHitRatePct,
      cacheWriteExceedsRead,
      excessCacheWriteTokens,
      wastedCacheWriteUsd,
      cacheWriteSurchargeWasteUsd,
      retryAmplificationCostUsd,
      reasoningSharePct,
      effectiveUsdPer1MBillable,
    },
    totalCostUsd,
  };
}

/**
 * Price cloud compute, storage, egress, and serverless usage items against the
 * `cloud-pricing` catalog (or built-in fallback rates).
 *
 * Accepts either:
 *   - Array of `{ key?, provider?, category?, resource?, region?, quantity, usdPerUnit? }`
 *   - Plain object map `{ [key]: quantity | { quantity, provider?, category?, resource?, usdPerUnit? } }`
 */
function priceCloudUsage(usageItems = [], catalogOrOpts = null, extraOpts = {}) {
  const opts = isPlainObject(extraOpts) ? extraOpts : {};
  const catalog =
    isPlainObject(catalogOrOpts) && catalogOrOpts._kind === 'cloud-pricing-catalog'
      ? catalogOrOpts
      : loadCloudPricingCatalog(isPlainObject(catalogOrOpts) ? catalogOrOpts : opts);

  const normalizedItems = [];
  if (Array.isArray(usageItems)) {
    for (const item of usageItems) {
      if (isPlainObject(item)) normalizedItems.push(item);
    }
  } else if (isPlainObject(usageItems)) {
    for (const [key, val] of Object.entries(usageItems)) {
      if (typeof val === 'number') {
        normalizedItems.push({ key, quantity: val });
      } else if (isPlainObject(val)) {
        normalizedItems.push({ key, ...val });
      }
    }
  }

  const lineItems = [];
  const byCategory = {};
  const unmatchedKeys = [];
  const sourcesSeen = new Set();
  let totalCloudCostUsd = 0;

  for (const item of normalizedItems) {
    const quantity = toNonNegativeFinite(
      item.quantity !== undefined ? item.quantity : item.units !== undefined ? item.units : item.amount,
      0
    );
    const overrideRate = parseFiniteNonNegativeStrict(item.usdPerUnit);

    if (overrideRate !== null) {
      const category = String(item.category || 'custom').trim().toLowerCase();
      const costUsd = roundTo(quantity * overrideRate, 6);
      totalCloudCostUsd = roundTo(totalCloudCostUsd + costUsd, 6);
      byCategory[category] = roundTo((byCategory[category] || 0) + costUsd, 6);
      sourcesSeen.add('caller-override');
      lineItems.push({
        key: String(item.key || `${category}:${item.resource || 'unit'}`),
        provider: String(item.provider || 'custom').toLowerCase(),
        category,
        resource: String(item.resource || item.key || 'unit'),
        unit: String(item.unit || 'unit'),
        quantity,
        usdPerUnit: overrideRate,
        costUsd,
        pricingSource: 'caller-override',
        matched: true,
      });
      continue;
    }

    const price = lookupCloudUnitPrice(item, catalog, opts);
    if (!price) {
      const missedKey = String(item.key || [item.provider, item.category, item.resource].filter(Boolean).join(':') || 'unknown');
      unmatchedKeys.push(missedKey);
      lineItems.push({
        key: missedKey,
        provider: String(item.provider || 'unknown').toLowerCase(),
        category: String(item.category || 'unknown').toLowerCase(),
        resource: String(item.resource || missedKey),
        unit: String(item.unit || 'unit'),
        quantity,
        usdPerUnit: 0,
        costUsd: 0,
        pricingSource: 'unmatched',
        matched: false,
      });
      continue;
    }

    const costUsd = roundTo(quantity * price.usdPerUnit, 6);
    totalCloudCostUsd = roundTo(totalCloudCostUsd + costUsd, 6);
    byCategory[price.category] = roundTo((byCategory[price.category] || 0) + costUsd, 6);
    sourcesSeen.add(price.pricingSource);
    lineItems.push({
      key: price.key,
      provider: price.provider,
      category: price.category,
      resource: price.resource,
      unit: price.unit,
      quantity,
      usdPerUnit: price.usdPerUnit,
      costUsd,
      pricingSource: price.pricingSource,
      matched: true,
    });
  }

  let pricingSource = catalog.pricingSource;
  if (sourcesSeen.size === 1) {
    pricingSource = [...sourcesSeen][0];
  } else if (sourcesSeen.size > 1) {
    pricingSource = 'mixed';
  }

  return {
    pricingSource,
    datasetVersion: catalog.version || null,
    currency: 'USD',
    totalCloudCostUsd,
    byCategory,
    lineItems,
    unmatchedKeys,
  };
}

// ---------------------------------------------------------------------------
// Read-Only CLI Surface (JSON default + opt-in TOON <= 8192B Axis A Ceiling)
// ---------------------------------------------------------------------------

function scrubPricingValue(val, depth = 0, seen = new WeakSet()) {
  if (depth > 12) return '[truncated]';
  if (val === null || val === undefined || typeof val === 'boolean') return val;
  if (typeof val === 'number') return Number.isFinite(val) ? val : null;
  if (typeof val === 'string') {
    return findSensitiveViolation(val) ? sanitizeText(val, Math.min(240, Math.max(64, val.length))) : val;
  }
  if (typeof val === 'object') {
    if (seen.has(val)) return '[circular]';
    seen.add(val);
    try {
      if (Array.isArray(val)) return val.map((item) => scrubPricingValue(item, depth + 1, seen));
      const out = {};
      for (const [k, v] of Object.entries(val)) {
        if (v === undefined) continue;
        const cleanKey = findSensitiveViolation(k) ? sanitizeText(k, 64) : k;
        out[cleanKey] = scrubPricingValue(v, depth + 1, seen);
      }
      return out;
    } finally {
      seen.delete(val);
    }
  }
  return sanitizeText(String(val), 160);
}

function formatBoundedJson(payload, maxBytes = MAX_STDOUT_JSON_BYTES) {
  const cap = Number.isInteger(maxBytes) && maxBytes >= 256 ? maxBytes : MAX_STDOUT_JSON_BYTES;
  let clean = scrubPricingValue(payload);
  if (!isPlainObject(clean)) clean = { ok: true, value: clean };
  let json = JSON.stringify(clean);
  if (Buffer.byteLength(json, 'utf8') <= cap) return json;

  const working = JSON.parse(json);
  working.truncated = true;
  if (!isPlainObject(working.truncatedArrays)) working.truncatedArrays = {};
  for (const field of ['models', 'items', 'lineItems']) {
    if (!Array.isArray(working[field]) || working[field].length === 0) continue;
    const fullArr = working[field];
    const fullLen = fullArr.length;
    working[field] = [];
    working.truncatedArrays[field] = fullLen;
    const emptyJson = JSON.stringify(working);
    if (Buffer.byteLength(emptyJson, 'utf8') > cap) continue;
    let lo = 0;
    let hi = fullLen - 1;
    let bestLen = 0;
    let bestJson = emptyJson;
    while (lo <= hi) {
      const mid = (lo + hi) >>> 1;
      working[field] = fullArr.slice(0, mid);
      working.truncatedArrays[field] = fullLen - mid;
      const cand = JSON.stringify(working);
      if (Buffer.byteLength(cand, 'utf8') <= cap) {
        bestLen = mid;
        bestJson = cand;
        lo = mid + 1;
      } else {
        hi = mid - 1;
      }
    }
    working[field] = fullArr.slice(0, bestLen);
    working.truncatedArrays[field] = fullLen - bestLen;
    return bestJson;
  }
  const minimal = {
    ok: working.ok !== false,
    command: sanitizeText(String(working.command || 'pricing-store'), 64) || 'pricing-store',
    truncated: true,
  };
  return JSON.stringify(minimal);
}

function formatBoundedToon(payload, maxBytes = MAX_TOON_OUTPUT_BYTES) {
  const cap = Number.isInteger(maxBytes) && maxBytes >= 64 ? maxBytes : MAX_TOON_OUTPUT_BYTES;
  let clean = scrubPricingValue(payload);
  if (!isPlainObject(clean)) clean = { ok: true, value: clean };
  return capToonPayload(clean, cap);
}

const CLI_BOOLEAN_FLAGS = new Set([
  'help',
  'h',
  'enclave',
  'delegate-to-crew',
  'require-checksum',
  'json',
  'toon',
]);

function parseCliArgs(argv) {
  const args = Array.isArray(argv) ? argv : [];
  const positional = [];
  const flags = {};
  for (let i = 0; i < args.length; i += 1) {
    const token = String(args[i]);
    if (token === '--') {
      positional.push(...args.slice(i + 1));
      break;
    }
    if (token === '-h') {
      flags.help = true;
      continue;
    }
    if (token.startsWith('--')) {
      const eqIdx = token.indexOf('=');
      if (eqIdx > 2) {
        flags[token.slice(2, eqIdx)] = token.slice(eqIdx + 1);
      } else {
        const key = token.slice(2);
        if (CLI_BOOLEAN_FLAGS.has(key)) {
          flags[key] = true;
        } else if (i + 1 < args.length && !String(args[i + 1]).startsWith('--')) {
          flags[key] = String(args[i + 1]);
          i += 1;
        } else {
          flags[key] = true;
        }
      }
      continue;
    }
    positional.push(token);
  }
  return { command: positional[0] || null, positional: positional.slice(1), flags };
}

function buildHelpText() {
  return [
    'MeasureUp Offline Pricing Dataset Loader & Unit-Economics Pricer (Read-Only CLI)',
    '',
    'Usage:',
    '  node engine/pricing-store.js <subcommand> [options]',
    '',
    'Subcommands:',
    '  models         List offline LLM model pricing table (filter: --provider, --tier)',
    '  cloud          List offline cloud unit pricing table (filter: --provider, --category)',
    '  lookup <id>    Look up a single model or cloud SKU (--kind model|cloud)',
    '  price-tokens   Price an LLM token waterfall (--model --fresh-input --cache-read',
    '                 --cache-write --output --reasoning --retries --local-tokens | --data-json)',
    '  price-cloud    Price cloud usage items (--data-json <json>)',
    '',
    'Options:',
    '  --format json|toon   Output format (default: json; opt-in TOON <= 8192B)',
    '  --toon / --json      Format shorthands (contradictory flags fail closed)',
    '  --enclave            Forbid all outbound network I/O',
    '  --crew-config-dir    Override $CREW_CONFIG_DIR dataset root',
    '  --require-checksum   Fail closed if SHA-256 is absent from current.json',
    '  --delegate-to-crew   Allow read-only crew datasets query fallback',
  ].join('\n');
}

function runCli(argv = process.argv.slice(2), opts = {}) {
  const env = opts.env && typeof opts.env === 'object' ? opts.env : process.env;
  const { command, positional, flags } = parseCliArgs(argv);

  if (!command || command === '--help' || command === '-h' || command === 'help' || flags.help) {
    return { exitCode: 0, stdout: `${buildHelpText()}\n`, stderr: '' };
  }

  const storeOpts = {
    env,
    enclave: flags.enclave === true,
    delegateToCrew: flags['delegate-to-crew'] === true,
    requireChecksum: flags['require-checksum'] === true,
    ...(flags['crew-config-dir'] ? { crewConfigDir: flags['crew-config-dir'] } : {}),
    ...(opts.spawnFn ? { spawnFn: opts.spawnFn } : {}),
  };

  try {
    const outputFormat = resolveCliOutputFormat(flags, 'json');
    let result;

    if (command === 'models' || command === 'list-models') {
      const catalog = loadModelPricingCatalog(storeOpts);
      const providerFilter = flags.provider ? String(flags.provider).trim().toLowerCase() : null;
      const tierFilter = flags.tier ? String(flags.tier).trim().toLowerCase() : null;
      const models = Object.values(catalog.models)
        .filter((m) => (!providerFilter || m.provider === providerFilter) && (!tierFilter || m.tier === tierFilter))
        .sort((a, b) => a.model.localeCompare(b.model))
        .map((m) => ({
          model: m.model,
          provider: m.provider,
          tier: m.tier,
          isLocal: m.isLocal,
          input: m.input,
          cacheRead: m.cacheRead,
          cacheWrite: m.cacheWrite,
          output: m.output,
          reasoning: m.reasoning,
          pricingSource: m.pricingSource,
        }));
      result = {
        ok: true,
        command: 'models',
        pricingSource: catalog.pricingSource,
        datasetVersion: catalog.version || null,
        sha256Verified: Boolean(catalog.sha256Verified),
        modelCount: models.length,
        models,
      };
    } else if (command === 'cloud' || command === 'list-cloud') {
      const catalog = loadCloudPricingCatalog(storeOpts);
      const providerFilter = flags.provider ? String(flags.provider).trim().toLowerCase() : null;
      const categoryFilter = flags.category ? String(flags.category).trim().toLowerCase() : null;
      const items = Object.values(catalog.rates || {})
        .filter((item) => (!providerFilter || item.provider === providerFilter) && (!categoryFilter || item.category === categoryFilter))
        .sort((a, b) => a.key.localeCompare(b.key))
        .map((item) => ({
          key: item.key,
          provider: item.provider,
          category: item.category,
          resource: item.resource,
          unit: item.unit,
          usdPerUnit: item.usdPerUnit,
          region: item.region,
          pricingSource: item.pricingSource,
        }));
      result = {
        ok: true,
        command: 'cloud',
        pricingSource: catalog.pricingSource,
        datasetVersion: catalog.version || null,
        sha256Verified: Boolean(catalog.sha256Verified),
        itemCount: items.length,
        items,
      };
    } else if (command === 'lookup') {
      const target = positional[0] || flags.model || flags.key;
      if (!target) throw new Error('lookup requires a model id or cloud key');
      const kind = String(flags.kind || 'model').trim().toLowerCase();
      if (kind === 'cloud') {
        const catalog = loadCloudPricingCatalog(storeOpts);
        const match = lookupCloudUnitPrice(target, catalog);
        result = { ok: Boolean(match), command: 'lookup', kind: 'cloud', query: target, match: match || null };
      } else if (kind === 'model') {
        const catalog = loadModelPricingCatalog(storeOpts);
        const match = lookupModelPrice(target, catalog);
        result = { ok: Boolean(match), command: 'lookup', kind: 'model', query: target, match: match || null };
      } else {
        throw new Error(`Invalid --kind "${kind}": expected "model" or "cloud"`);
      }
    } else if (command === 'price-tokens') {
      const usage = flags['data-json'] ? JSON.parse(String(flags['data-json'])) : {};
      if (flags.model !== undefined) usage.model = flags.model;
      if (flags['fresh-input'] !== undefined) usage.freshInput = Number(flags['fresh-input']);
      if (flags['cache-read'] !== undefined) usage.cacheRead = Number(flags['cache-read']);
      if (flags['cache-write'] !== undefined) usage.cacheWrite = Number(flags['cache-write']);
      if (flags.output !== undefined) usage.output = Number(flags.output);
      if (flags.reasoning !== undefined) usage.reasoning = Number(flags.reasoning);
      if (flags.retries !== undefined) usage.retries = Number(flags.retries);
      if (flags['local-tokens'] !== undefined) usage.localControlPlaneTokens = Number(flags['local-tokens']);
      result = { ok: true, command: 'price-tokens', ...priceTokenWaterfall(usage, storeOpts) };
    } else if (command === 'price-cloud') {
      const usageItems = flags['data-json'] ? JSON.parse(String(flags['data-json'])) : [];
      result = { ok: true, command: 'price-cloud', ...priceCloudUsage(usageItems, storeOpts) };
    } else {
      throw new Error(`Unknown subcommand "${command}". Run with --help to see supported subcommands.`);
    }

    const serialized =
      outputFormat === 'toon'
        ? formatBoundedToon(result, MAX_TOON_OUTPUT_BYTES - 1)
        : formatBoundedJson(result, MAX_STDOUT_JSON_BYTES - 1);
    return { exitCode: 0, stdout: `${serialized}\n`, stderr: '' };
  } catch (err) {
    const errPayload = {
      ok: false,
      command: sanitizeText(String(command || 'pricing-store'), 64) || 'pricing-store',
      code: (err && err.code) || 'E_PRICING_STORE',
      error: sanitizeText(err && err.message ? err.message : String(err), 320) || 'Pricing store error',
    };
    return {
      exitCode: 1,
      stdout: '',
      stderr: `${formatBoundedJson(errPayload, MAX_STDOUT_JSON_BYTES - 1)}\n`,
    };
  }
}

if (require.main === module) {
  const { exitCode, stdout, stderr } = runCli(process.argv.slice(2));
  if (stdout) process.stdout.write(stdout);
  if (stderr) process.stderr.write(stderr);
  process.exit(exitCode);
}

module.exports = {
  DATASET_IDS,
  SCRUBBED_ENV_KEYS,
  BUILTIN_MODEL_PRICING,
  BUILTIN_CLOUD_PRICING,
  MAX_STDOUT_JSON_BYTES,
  scrubChildEnv,
  computeSha256Hex,
  queryCrewDataset,
  resolveDatasetDir,
  loadModelPricingCatalog,
  loadCloudPricingCatalog,
  lookupModelPrice,
  lookupCloudUnitPrice,
  priceTokenWaterfall,
  priceCloudUsage,
  formatBoundedJson,
  formatBoundedToon,
  parseCliArgs,
  buildHelpText,
  runCli,
};
