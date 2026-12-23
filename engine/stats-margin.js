#!/usr/bin/env node
'use strict';
/**
 * MeasureUp Deterministic Analytics, Experimentation, Margin & `crew-bench` Engine
 * (Zero External Dependencies — Node >=18 built-ins + hooks/ledger, lib/fs-safe,
 *  hooks/tooling, engine/pricing-store).
 *
 * Subcommands:
 *   1. power-srm   — Two-proportion sample size, lift + 95% CI + z/p-value, chi-square
 *                    SRM (p >= 0.01), pre-registered O'Brien-Fleming group-sequential
 *                    alpha-spending boundary (--looks k/K), and Crew Foundry
 *                    `ab_power_srm_calc` WASM bridge with local deterministic fallback.
 *   2. cuped       — Variance-reduced treatment effect from paired (arm, preMetric,
 *                    postMetric) JSON/CSV rows with safe zero-variance handling.
 *   3. cohort      — Local cohort retention SQL (Day-1/Day-7/Day-30/custom periods +
 *                    median & IQR) via local `duckdb` CLI (-readonly, scrubbed env,
 *                    strict SQL & --enclave guard) with pure-JS deterministic fallback.
 *   4. cogs        — Full LLM token waterfall + cloud COGS, prompt-cache bleed & retry
 *                    amplification forensics, $0.00 local control-plane offload,
 *                    $/Ship, gross margin vs. floor, VV/$ & VV/1M tok, reading
 *                    .ai-audit/ (strictly read-only) and optional Crew SQLite ledger
 *                    (strictly read-only) via `engine/pricing-store.js`.
 *   5. bench-audit — 3-arm paired `crew-bench` trial evaluator (native-1shot,
 *                    native-rework, crew-unison; N >= 3 paired trials), all 5 fail-closed
 *                    CI/CD release gates, INV-LLM-07 churn, DomainCraft compression /
 *                    INV-DC-03 audit sampling, and --spark-delta NO_CHANGE pre-filter.
 *
 * Hard Invariants:
 *   - Every CLI command caps JSON stdout at <= 8192 bytes (8 KiB) with clean truncation
 *     and PII/secret/local-path scrubbing via hooks/ledger.js.
 *   - Full raw tables/CSVs are written ONLY to `.local/` or an explicit contained
 *     `--out <path>` validated via lib/fs-safe.js (O_NOFOLLOW, no traversal).
 *   - Zero writes to `.ai-audit/`, `.measureup.json`, `.crew.json`, or Crew SQLite.
 *   - `--enclave` forbids all outbound network I/O and remote DuckDB extensions/URIs.
 */

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const {
  isPlainObject,
  assertNotSymlinkIfExists,
  assertNoAncestorSymlinks,
  readRegularFileBounded,
  readJsonObjectBounded,
  writeAtomicNoFollow,
  resolveCrewConfigDir,
} = require('../lib/fs-safe');
const {
  RAINMAKER_INBOX_FILE,
  erfc,
  normalQuantile,
  computeMedianIqr,
  evaluateSrm,
  evaluateExperiment,
  evaluateUnitEconomics,
  evaluateCrewBenchGate,
  evaluateCompression,
  readVibesPrismMetrics,
  findSensitiveViolation,
  sanitizeText,
} = require('../hooks/ledger');
const { CREW_STORE_FILES } = require('../hooks/ensemble');
const { findExecutableOnPath } = require('../hooks/tooling');
const {
  scrubChildEnv,
  loadModelPricingCatalog,
  loadCloudPricingCatalog,
  priceTokenWaterfall,
  priceCloudUsage,
} = require('./pricing-store');
const {
  MAX_TOON_OUTPUT_BYTES,
  capToonPayload,
  resolveCliOutputFormat,
} = require('./toon-format');

const MAX_STDOUT_JSON_BYTES = 8192;
const MAX_INPUT_FILE_BYTES = 32 * 1024 * 1024; // 32 MiB bounded input cap
const MAX_MANIFEST_BYTES = 16 * 1024 * 1024; // 16 MiB bounded read-only manifest cap
const MAX_CLI_BUFFER_BYTES = 16 * 1024 * 1024;
const DEFAULT_CLI_TIMEOUT_MS = 15000;
const DEFAULT_LOCAL_DIR = '.local';

const CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/;
const PS1_EXT_RE = /\.ps1[\s.]*$/i;
const UNSAFE_BIN_RE = /["\x00-\x1f\x7f%!&|;<>^`$\r\n]/;

const FORBIDDEN_OUTPUT_SEGMENTS = Object.freeze(
  new Set([
    '.ai-audit',
    '.git',
    '.crew.json',
    RAINMAKER_INBOX_FILE,
    ...Object.values(CREW_STORE_FILES),
  ])
);

const REMOTE_URI_RE = /\b(?:https?|s3|gs|az|abfss|r2|hf|ftp|ftps):\/\//i;
const REMOTE_EXTENSION_RE = /\b(?:httpfs|aws|azure|gcs|iceberg|delta|postgres_scanner|mysql_scanner)\b/i;

const STANDARD_CREW_SQLITE_NAMES = Object.freeze([
  'telemetry.sqlite',
  'telemetry.db',
  'crew.sqlite',
  'crew.db',
  'ledger.sqlite',
  'ledger.db',
  'usage.sqlite',
  'usage.db',
]);

// ---------------------------------------------------------------------------
// Numeric, String, CSV & Process Helpers
// ---------------------------------------------------------------------------

function roundTo(val, decimals = 6) {
  const n = Number(val);
  if (!Number.isFinite(n)) return null;
  const factor = 10 ** decimals;
  return Math.round((n + Number.EPSILON) * factor) / factor;
}

function toFiniteNumber(val, fallback = null) {
  if (val === undefined || val === null || val === '') return fallback;
  const n = Number(val);
  return Number.isFinite(n) ? n : fallback;
}

function toNonNegativeFinite(val, fallback = 0) {
  const n = toFiniteNumber(val, null);
  return n !== null && n >= 0 ? n : fallback;
}

function toSafeInt(val, fallback = 0) {
  const n = toFiniteNumber(val, null);
  return n !== null && n >= 0 ? Math.floor(n) : fallback;
}

function sha256Short(text) {
  return crypto.createHash('sha256').update(String(text || ''), 'utf8').digest('hex').slice(0, 10);
}

function isSafeExecutablePath(binPath) {
  if (typeof binPath !== 'string') return false;
  const trimmed = binPath.trim();
  if (!trimmed) return false;
  if (CONTROL_CHAR_RE.test(trimmed) || PS1_EXT_RE.test(trimmed) || UNSAFE_BIN_RE.test(trimmed)) {
    return false;
  }
  return true;
}

function execToolSafe(binPath, args, opts = {}) {
  if (!isSafeExecutablePath(binPath)) {
    return { ok: false, error: 'Rejected unsafe executable path', status: null, stdout: '', stderr: '' };
  }
  const safeArgs = Array.isArray(args) ? args.map((a) => String(a)) : [];
  for (const arg of safeArgs) {
    if (arg.includes('\0')) {
      return { ok: false, error: 'Rejected argument containing NUL byte', status: null, stdout: '', stderr: '' };
    }
  }
  const spawnFn = typeof opts.spawnFn === 'function' ? opts.spawnFn : spawnSync;
  const env = scrubChildEnv(opts.env && typeof opts.env === 'object' ? opts.env : process.env);
  if (opts.crewConfigDir) {
    env.CREW_CONFIG_DIR = path.resolve(String(opts.crewConfigDir));
  }
  const res = spawnFn(binPath, safeArgs, {
    shell: false,
    encoding: 'utf8',
    env,
    cwd: opts.cwd ? path.resolve(String(opts.cwd)) : undefined,
    timeout: Number.isFinite(Number(opts.timeoutMs)) ? Number(opts.timeoutMs) : DEFAULT_CLI_TIMEOUT_MS,
    maxBuffer: Number.isFinite(Number(opts.maxBuffer)) ? Number(opts.maxBuffer) : MAX_CLI_BUFFER_BYTES,
    windowsHide: true,
  });

  if (!res || res.error) {
    return {
      ok: false,
      error: res && res.error ? res.error.message : 'Process failed to spawn',
      status: res ? res.status : null,
      stdout: String((res && res.stdout) || ''),
      stderr: String((res && res.stderr) || ''),
    };
  }
  return {
    ok: res.status === 0,
    error: res.status === 0 ? null : String(res.stderr || '').trim() || `Exited with status ${res.status}`,
    status: res.status,
    stdout: String(res.stdout || ''),
    stderr: String(res.stderr || ''),
  };
}

/**
 * RFC-4180 compatible zero-dependency CSV parser.
 * Strips optional UTF-8 BOM, supports quoted fields with embedded commas/newlines/escaped quotes.
 */
function parseCsv(rawText) {
  const text = String(rawText == null ? '' : rawText).replace(/^\uFEFF/, '');
  const rows = [];
  let row = [];
  let field = '';
  let inQuotes = false;

  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (inQuotes) {
      if (ch === '"') {
        if (text[i + 1] === '"') {
          field += '"';
          i += 1;
        } else {
          inQuotes = false;
        }
      } else {
        field += ch;
      }
    } else if (ch === '"') {
      inQuotes = true;
    } else if (ch === ',') {
      row.push(field);
      field = '';
    } else if (ch === '\n') {
      row.push(field);
      rows.push(row);
      row = [];
      field = '';
    } else if (ch === '\r') {
      if (text[i + 1] === '\n') {
        i += 1;
      }
      row.push(field);
      rows.push(row);
      row = [];
      field = '';
    } else {
      field += ch;
    }
  }
  if (field.length > 0 || row.length > 0) {
    row.push(field);
    rows.push(row);
  }

  const nonEmpty = rows.filter((r) => r.some((cell) => String(cell).trim() !== ''));
  if (nonEmpty.length === 0) return [];
  const headers = nonEmpty[0].map((h) => String(h).trim());
  const out = [];
  for (let r = 1; r < nonEmpty.length; r += 1) {
    const cells = nonEmpty[r];
    const obj = {};
    for (let c = 0; c < headers.length; c += 1) {
      const key = headers[c];
      if (!key) continue;
      obj[key] = cells[c] !== undefined ? String(cells[c]).trim() : '';
    }
    out.push(obj);
  }
  return out;
}

function escapeCsvCell(val) {
  const s = val === null || val === undefined ? '' : String(val);
  if (/[",\r\n]/.test(s)) {
    return `"${s.replace(/"/g, '""')}"`;
  }
  return s;
}

function readInputDatasetFile(inputPath, cwd = process.cwd()) {
  if (typeof inputPath !== 'string' || !inputPath.trim() || CONTROL_CHAR_RE.test(inputPath)) {
    throw new Error('Invalid --input path: expected a clean file path without control characters');
  }
  const resolved = path.isAbsolute(inputPath)
    ? path.resolve(inputPath)
    : path.resolve(cwd || process.cwd(), inputPath);
  const raw = readRegularFileBounded(resolved, MAX_INPUT_FILE_BYTES, 'input dataset');
  const ext = path.extname(resolved).toLowerCase();
  const trimmed = raw.trim();

  if (ext === '.json' || (!ext && (trimmed.startsWith('{') || trimmed.startsWith('[')))) {
    let parsed;
    try {
      parsed = JSON.parse(raw);
    } catch (err) {
      throw new Error(`Invalid JSON input (${path.basename(resolved)}): ${err.message}`);
    }
    return { format: 'json', resolvedPath: resolved, raw, data: parsed };
  }

  if (ext === '.jsonl' || ext === '.ndjson') {
    const items = [];
    for (const line of raw.split(/\r?\n/)) {
      const t = line.trim();
      if (!t) continue;
      items.push(JSON.parse(t));
    }
    return { format: 'jsonl', resolvedPath: resolved, raw, data: items };
  }

  // Default to CSV (or auto-detect JSON if text begins with [ or {)
  if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
    try {
      return { format: 'json', resolvedPath: resolved, raw, data: JSON.parse(raw) };
    } catch {
      // Fall through to CSV parser
    }
  }
  return { format: 'csv', resolvedPath: resolved, raw, data: parseCsv(raw) };
}

// ---------------------------------------------------------------------------
// Contained Artifact Output & Scrubbed <= 8 KiB Stdout Formatter
// ---------------------------------------------------------------------------

/**
 * Resolve and validate an output artifact path strictly contained inside `cwd`
 * (defaults to `<cwd>/.local/<defaultFilename>`). Refuses traversal, symlinks,
 * and protected paths (`.ai-audit/`, `.git/`, `.measureup.json`, etc.).
 */
function resolveContainedOutputPath(outPath, cwd = process.cwd(), defaultFilename = 'output.json') {
  const resolvedCwd = path.resolve(cwd || process.cwd());
  let candidate;
  if (outPath !== undefined && outPath !== null && String(outPath).trim() !== '') {
    const rawOut = String(outPath).trim();
    if (CONTROL_CHAR_RE.test(rawOut)) {
      const err = new Error('Invalid --out path: control characters are not allowed');
      err.code = 'E_INVALID_OUT';
      throw err;
    }
    candidate = path.isAbsolute(rawOut) ? path.resolve(rawOut) : path.resolve(resolvedCwd, rawOut);
  } else {
    candidate = path.resolve(resolvedCwd, DEFAULT_LOCAL_DIR, defaultFilename);
  }

  const rel = path.relative(resolvedCwd, candidate);
  if (!rel || rel === '.' || rel.startsWith('..') || path.isAbsolute(rel)) {
    const err = new Error(`Refused output path outside workspace root: ${outPath || defaultFilename}`);
    err.code = 'E_PATH_ESCAPE';
    throw err;
  }

  const normalizedRel = rel.split(path.sep).join('/');
  const firstSegment = normalizedRel.split('/')[0];
  if (FORBIDDEN_OUTPUT_SEGMENTS.has(firstSegment) || FORBIDDEN_OUTPUT_SEGMENTS.has(path.basename(candidate))) {
    const err = new Error(`Refused write to protected workspace path: ${normalizedRel}`);
    err.code = 'E_PROTECTED_PATH';
    throw err;
  }

  assertNoAncestorSymlinks(candidate, 'output artifact', resolvedCwd);
  assertNotSymlinkIfExists(candidate, 'output artifact');

  return { absPath: candidate, relPath: normalizedRel };
}

function writeContainedArtifact(outPath, content, cwd = process.cwd(), defaultFilename = 'output.json') {
  const { absPath, relPath } = resolveContainedOutputPath(outPath, cwd, defaultFilename);
  writeAtomicNoFollow(absPath, content, 'output artifact', 0o600, path.resolve(cwd || process.cwd()));
  return { absPath, relPath, bytes: Buffer.byteLength(content, 'utf8') };
}

function scrubStringValue(val) {
  const s = String(val);
  if (!s) return s;
  if (findSensitiveViolation(s)) {
    return sanitizeText(s, Math.min(240, Math.max(64, s.length)));
  }
  return s;
}

const MAX_WALK_NODES = 100000;

function scrubValue(val, depth = 0, seen = new WeakSet(), state = { nodes: 0 }) {
  if (depth > 12 || (state.nodes >= MAX_WALK_NODES && val !== null && typeof val === 'object')) {
    return '[truncated]';
  }
  state.nodes += 1;
  if (val === null || val === undefined) return val;
  if (typeof val === 'number') {
    return Number.isFinite(val) ? val : null;
  }
  if (typeof val === 'boolean') return val;
  if (typeof val === 'string') return scrubStringValue(val);
  if (typeof val === 'object') {
    if (seen.has(val)) return '[circular]';
    seen.add(val);
    try {
      if (Array.isArray(val)) {
        const out = [];
        for (let i = 0; i < val.length; i += 1) {
          if (state.nodes >= MAX_WALK_NODES) {
            out.push('[truncated]');
            break;
          }
          out.push(scrubValue(val[i], depth + 1, seen, state));
        }
        return out;
      }
      const out = {};
      for (const [k, v] of Object.entries(val)) {
        if (v === undefined) continue;
        if (state.nodes >= MAX_WALK_NODES && depth > 0) break;
        const cleanKey = findSensitiveViolation(k) ? sanitizeText(k, 64) : k;
        if (state.nodes >= MAX_WALK_NODES && v !== null && typeof v === 'object') {
          out[cleanKey] = Array.isArray(v) ? [] : '[truncated]';
          continue;
        }
        out[cleanKey] = scrubValue(v, depth + 1, seen, state);
      }
      return out;
    } finally {
      seen.delete(val);
    }
  }
  return sanitizeText(String(val), 160);
}

function deepCloneJson(obj) {
  return JSON.parse(JSON.stringify(obj));
}

function findLargestTruncatableArray(obj, pathPrefix = []) {
  let best = null;
  const seen = new WeakSet();
  let visitedNodes = 0;
  const walk = (node, currentPath, depth) => {
    if (depth > 12 || visitedNodes >= MAX_WALK_NODES) return;
    if (!node || typeof node !== 'object') return;
    if (seen.has(node)) return;
    seen.add(node);
    visitedNodes += 1;
    try {
      if (Array.isArray(node)) {
        if (node.length > 0) {
          const serializedSize = Buffer.byteLength(JSON.stringify(node), 'utf8');
          if (!best || serializedSize > best.bytes) {
            best = { path: currentPath, ref: node, bytes: serializedSize };
          }
        }
        return;
      }
      if (isPlainObject(node)) {
        for (const [k, v] of Object.entries(node)) {
          walk(v, [...currentPath, k], depth + 1);
        }
      }
    } finally {
      seen.delete(node);
    }
  };
  walk(obj, pathPrefix, 0);
  return best;
}

function setNestedField(root, pathParts, value) {
  let cur = root;
  for (let i = 0; i < pathParts.length - 1; i += 1) {
    cur = cur[pathParts[i]];
    if (!cur || typeof cur !== 'object') return;
  }
  cur[pathParts[pathParts.length - 1]] = value;
}

function scrubPayloadForStdout(payload) {
  let clean = scrubValue(payload);
  if (!isPlainObject(clean)) {
    clean = { ok: true, value: clean };
  }

  let json = JSON.stringify(clean);

  // Defense-in-depth whole-payload sensitive-token sweep.
  if (findSensitiveViolation(json)) {
    const strictSeen = new WeakSet();
    let strictNodes = 0;
    const strictScrub = (node, depth = 0) => {
      if (depth > 12 || strictNodes >= MAX_WALK_NODES) return '[truncated]';
      strictNodes += 1;
      if (typeof node === 'string') return sanitizeText(node, 200);
      if (node && typeof node === 'object') {
        if (strictSeen.has(node)) return '[circular]';
        strictSeen.add(node);
        try {
          if (Array.isArray(node)) return node.map((item) => strictScrub(item, depth + 1));
          if (isPlainObject(node)) {
            const out = {};
            for (const [k, v] of Object.entries(node)) {
              out[sanitizeText(k, 64) || k] = strictScrub(v, depth + 1);
            }
            return out;
          }
        } finally {
          strictSeen.delete(node);
        }
      }
      return node;
    };
    clean = strictScrub(clean, 0);
    json = JSON.stringify(clean);
  }
  return { clean, json };
}

/**
 * Scrub all string leaves via `hooks/ledger.js` and enforce hard `<= maxBytes` (8192B)
 * compact JSON stdout ceiling. Truncates large detail arrays via O(log N) binary search
 * while recording `truncated: true`, `artifactPath`, and omitted counts.
 */
function formatBoundedJson(payload, maxBytes = MAX_STDOUT_JSON_BYTES) {
  const cap = Number.isInteger(maxBytes) && maxBytes >= 256 ? maxBytes : MAX_STDOUT_JSON_BYTES;
  let { clean, json } = scrubPayloadForStdout(payload);

  if (Buffer.byteLength(json, 'utf8') <= cap) {
    return json;
  }

  const working = deepCloneJson(clean);
  working.truncated = true;
  if (!isPlainObject(working.truncatedArrays)) {
    working.truncatedArrays = {};
  }

  // O(log N) binary-search prefix truncation of the largest arrays until <= cap.
  for (let iter = 0; iter < 16; iter += 1) {
    json = JSON.stringify(working);
    if (Buffer.byteLength(json, 'utf8') <= cap) {
      return json;
    }
    const target = findLargestTruncatableArray(working);
    if (!target) break;

    const fieldKey = target.path.join('.');
    const prevOmitted = Number(working.truncatedArrays[fieldKey] || 0);
    const fullArr = target.ref;
    const fullLen = fullArr.length;

    working.truncatedArrays[fieldKey] = prevOmitted + fullLen;
    setNestedField(working, target.path, []);
    const emptyJson = JSON.stringify(working);
    if (Buffer.byteLength(emptyJson, 'utf8') > cap) {
      json = emptyJson;
      continue;
    }

    let lo = 0;
    let hi = fullLen - 1;
    let bestLen = 0;
    let bestJson = emptyJson;
    while (lo <= hi) {
      const mid = (lo + hi) >>> 1;
      working.truncatedArrays[fieldKey] = prevOmitted + (fullLen - mid);
      setNestedField(working, target.path, fullArr.slice(0, mid));
      const candidateJson = JSON.stringify(working);
      if (Buffer.byteLength(candidateJson, 'utf8') <= cap) {
        bestLen = mid;
        bestJson = candidateJson;
        lo = mid + 1;
      } else {
        hi = mid - 1;
      }
    }
    working.truncatedArrays[fieldKey] = prevOmitted + (fullLen - bestLen);
    setNestedField(working, target.path, fullArr.slice(0, bestLen));
    return bestJson;
  }

  json = JSON.stringify(working);
  if (Buffer.byteLength(json, 'utf8') <= cap) {
    return json;
  }

  // Remove bulky optional nested objects if still above cap.
  for (const droppable of ['cohorts', 'byModel', 'cloudLineItems', 'arms', 'domainCraft', 'trials', 'details']) {
    if (working[droppable] !== undefined) {
      delete working[droppable];
      json = JSON.stringify(working);
      if (Buffer.byteLength(json, 'utf8') <= cap) {
        return json;
      }
    }
  }

function truncateUtf8(str, maxBytes) {
  const s = String(str ?? '');
  if (Buffer.byteLength(s, 'utf8') <= maxBytes) return s;
  let out = '';
  let bytes = 0;
  for (const ch of s) {
    const b = Buffer.byteLength(ch, 'utf8');
    if (bytes + b > maxBytes) break;
    out += ch;
    bytes += b;
  }
  return out;
}

  // Guaranteed valid-JSON minimal fallback strictly <= cap UTF-8 bytes.
  const safeCommand = truncateUtf8(sanitizeText(String(working.command || 'unknown'), 64) || 'unknown', 64);
  const safeGate = working.gate ? truncateUtf8(sanitizeText(String(working.gate), 64) || '', 64) || null : null;
  const safeVerdict = working.verdict
    ? truncateUtf8(sanitizeText(String(working.verdict), 64) || '', 64) || null
    : null;
  const safeArtifactPath = working.artifactPath
    ? truncateUtf8(sanitizeText(String(working.artifactPath), 160) || '', 160) || null
    : null;
  const minimal = {
    ok: working.ok !== false,
    command: safeCommand,
    gate: safeGate,
    verdict: safeVerdict,
    truncated: true,
    artifactPath: safeArtifactPath,
    byteCap: cap,
  };
  let minJson = JSON.stringify(minimal);
  if (Buffer.byteLength(minJson, 'utf8') <= cap) {
    return minJson;
  }
  delete minimal.artifactPath;
  minJson = JSON.stringify(minimal);
  if (Buffer.byteLength(minJson, 'utf8') <= cap) {
    return minJson;
  }
  return JSON.stringify({ ok: working.ok !== false, truncated: true });
}

/**
 * Scrub all string leaves via `hooks/ledger.js` and enforce hard `<= maxBytes` (8192B)
 * TOON stdout ceiling, capping strictly AFTER TOON encoding for maximum row density.
 */
function formatBoundedToon(payload, maxBytes = MAX_TOON_OUTPUT_BYTES) {
  const cap = Number.isInteger(maxBytes) && maxBytes >= 64 ? maxBytes : MAX_TOON_OUTPUT_BYTES;
  const { clean } = scrubPayloadForStdout(payload);
  return capToonPayload(clean, cap);
}

// ---------------------------------------------------------------------------
// SQL Safety Guard (DuckDB Read-Only & Enclave Enforcement)
// ---------------------------------------------------------------------------

// O(N) SQL comment stripper (avoids polynomial regex backtracking on unclosed `/*`).
function stripSqlComments(sql) {
  const s = String(sql || '');
  const len = s.length;
  let out = '';
  let i = 0;
  while (i < len) {
    if (s[i] === '/' && s[i + 1] === '*') {
      const close = s.indexOf('*/', i + 2);
      if (close === -1) {
        // Unclosed block comment: keep verbatim without rescanning
        out += s.slice(i);
        break;
      }
      out += ' ';
      i = close + 2;
      continue;
    }
    if (s[i] === '-' && s[i + 1] === '-') {
      out += ' ';
      i += 2;
      while (i < len && s[i] !== '\n' && s[i] !== '\r') i += 1;
      continue;
    }
    out += s[i];
    i += 1;
  }
  return out;
}

// O(N) detector for dynamic string expressions inside DuckDB external file readers.
function hasDynamicEnclaveFileReader(stripped) {
  const readerRe =
    /\b(?:read_(?:csv|csv_auto|parquet|json|json_auto|ndjson|ndjson_auto|text|blob)|(?:csv|parquet|json)_scan|glob)\s*\(/gi;
  let m;
  while ((m = readerRe.exec(stripped)) !== null) {
    let depth = 1;
    let i = m.index + m[0].length;
    const start = i;
    while (i < stripped.length && depth > 0) {
      if (stripped[i] === '(') depth += 1;
      else if (stripped[i] === ')') depth -= 1;
      i += 1;
    }
    const inner = stripped.slice(start, depth === 0 ? i - 1 : i);
    if (/(?:\|\||\b(?:concat|concat_ws|printf|format)\s*\()/i.test(inner)) {
      return true;
    }
    readerRe.lastIndex = i;
  }
  return false;
}

// O(N) parser for `COPY ... TO 'literal' [(options)]` without polynomial backtracking.
function extractCopyToLiteralTarget(clause) {
  const toRe = /\bTO\b/gi;
  let lastToEnd = -1;
  let m;
  while ((m = toRe.exec(clause)) !== null) {
    lastToEnd = m.index + m[0].length;
  }
  if (lastToEnd < 0) return null;
  const trimmed = clause.slice(lastToEnd).trim();
  if (!trimmed || (trimmed[0] !== "'" && trimmed[0] !== '"')) return null;
  const quote = trimmed[0];
  const closeIdx = trimmed.indexOf(quote, 1);
  if (closeIdx === -1) return null;
  const literal = trimmed.slice(1, closeIdx);
  const rest = trimmed.slice(closeIdx + 1).trim();
  if (rest !== '' && !/^(?:WITH\s*)?\([^)]*\)$/i.test(rest)) {
    return null;
  }
  return literal;
}

/**
 * Fail-closed DuckDB SQL safety validator.
 * Rejects:
 *   - `INSTALL` / `LOAD` extension commands (unconditionally)
 *   - Write DDL/DML (`INSERT`, `UPDATE`, `DELETE`, `DROP`, `ALTER`, `CREATE TABLE`, `EXPORT DATABASE`)
 *   - `ATTACH` without explicit `READ_ONLY` (or with `READ_ONLY FALSE`)
 *   - `COPY ... TO` targeting remote URIs or paths outside `<cwd>/.local/`
 *   - Remote URIs (`http://`, `https://`, `s3://`, `gs://`, `az://`, `r2://`, `hf://`, `ftp://`)
 *     and remote extensions in `--enclave` mode (or inside `COPY`/`ATTACH`)
 */
function validateDuckDbSql(sql, opts = {}) {
  const options = isPlainObject(opts) ? opts : {};
  const enclave = options.enclave === true;
  const cwd = path.resolve(options.cwd || process.cwd());
  const allowedLocalDir = path.resolve(options.allowedOutDir || path.join(cwd, DEFAULT_LOCAL_DIR));

  if (typeof sql !== 'string' || !sql.trim()) {
    const err = new Error('Refused empty DuckDB SQL statement');
    err.code = 'E_SQL_GUARD';
    throw err;
  }
  if (sql.includes('\0')) {
    const err = new Error('Refused DuckDB SQL containing NUL byte');
    err.code = 'E_SQL_GUARD';
    throw err;
  }

  const stripped = stripSqlComments(sql);

  // 1. Always forbid dynamic extension INSTALL / LOAD
  if (/\b(?:FORCE\s+)?INSTALL\b/i.test(stripped) || /\bLOAD\b/i.test(stripped)) {
    const err = new Error('SQL guard blocked forbidden INSTALL/LOAD extension directive');
    err.code = 'E_SQL_GUARD_EXTENSION';
    throw err;
  }

  // 1b. Always forbid session/config mutations & procedure calls (prevents overriding extension locks)
  if (/(?:^|;)\s*(?:SET|RESET|PRAGMA|CALL)\b/i.test(stripped)) {
    const err = new Error('SQL guard blocked forbidden SET/RESET/PRAGMA/CALL directive');
    err.code = 'E_SQL_GUARD_DIRECTIVE';
    throw err;
  }

  // 2. Enclave mode: forbid all remote URIs, URI assembly tricks, and remote extension names
  if (enclave) {
    if (
      REMOTE_URI_RE.test(sql) ||
      REMOTE_URI_RE.test(stripped) ||
      sql.includes('://') ||
      stripped.includes('://')
    ) {
      const err = new Error('Enclave SQL guard blocked remote URI (http/https/s3/gs/az/r2/hf/ftp)');
      err.code = 'E_ENCLAVE_NETWORK';
      throw err;
    }
    if (REMOTE_EXTENSION_RE.test(stripped)) {
      const err = new Error('Enclave SQL guard blocked remote extension reference');
      err.code = 'E_ENCLAVE_NETWORK';
      throw err;
    }
    if (hasDynamicEnclaveFileReader(stripped)) {
      const err = new Error('Enclave SQL guard blocked dynamic expression in external file reader');
      err.code = 'E_ENCLAVE_NETWORK';
      throw err;
    }
  }

  // 3. Reject write DDL/DML statements (including CREATE/DROP SECRET)
  if (
    /\b(?:INSERT\s+INTO|UPDATE\s+\w|DELETE\s+FROM|DROP\s+(?:(?:TEMP|TEMPORARY|PERSISTENT)\s+)?(?:TABLE|VIEW|SCHEMA|DATABASE|MACRO|SECRET|INDEX|SEQUENCE)|ALTER\s+TABLE|TRUNCATE\s+TABLE|EXPORT\s+DATABASE|IMPORT\s+DATABASE|CREATE\s+(?:OR\s+REPLACE\s+)?(?:(?:TEMP|TEMPORARY|PERSISTENT)\s+)?(?:TABLE|VIEW|SCHEMA|SECRET|INDEX|SEQUENCE))\b/i.test(
      stripped
    )
  ) {
    const err = new Error('SQL guard blocked write DDL/DML statement in read-only engine');
    err.code = 'E_SQL_GUARD_WRITE';
    throw err;
  }

  // 4. Reject ATTACH unless explicitly READ_ONLY in parenthesized options (never spoofable via filename)
  const attachRe = /\bATTACH\b([^;]*)/gi;
  let attachMatch;
  while ((attachMatch = attachRe.exec(stripped)) !== null) {
    const clause = attachMatch[1] || '';
    if (REMOTE_URI_RE.test(clause) || clause.includes('://') || clause.includes('||')) {
      const err = new Error('SQL guard blocked ATTACH with remote URI or dynamic expression');
      err.code = 'E_SQL_GUARD_ATTACH';
      throw err;
    }
    const clauseNoStrings = clause.replace(/'(?:''|[^'])*'/g, "''").replace(/"(?:""|[^"])*"/g, '""');
    const optionBlocks = [];
    const optRe = /\(([^)]*)\)/g;
    let optMatch;
    while ((optMatch = optRe.exec(clauseNoStrings)) !== null) {
      optionBlocks.push(optMatch[1] || '');
    }
    const hasReadOnly = optionBlocks.some(
      (b) => /\bREAD_ONLY\b/i.test(b) && !/\bREAD_ONLY\s*(?:=|\s)\s*(?:FALSE|0)\b/i.test(b)
    );
    const hasWritableOpt = optionBlocks.some(
      (b) => /\bREAD_ONLY\s*(?:=|\s)\s*(?:FALSE|0)\b/i.test(b) || /\bREAD_WRITE\b/i.test(b)
    );
    if (!hasReadOnly || hasWritableOpt) {
      const err = new Error('SQL guard blocked writable ATTACH (explicit parenthesized READ_ONLY is required)');
      err.code = 'E_SQL_GUARD_ATTACH';
      throw err;
    }
  }

  // 5. Reject COPY ... TO unless target is a single quoted literal path strictly inside `.local/`
  const copyStmtRe = /\bCOPY\b([^;]*)/gi;
  let copyStmtMatch;
  while ((copyStmtMatch = copyStmtRe.exec(stripped)) !== null) {
    const clause = copyStmtMatch[1] || '';
    if (/\bTO\b/i.test(clause)) {
      const literalVal = extractCopyToLiteralTarget(clause);
      if (literalVal === null) {
        const err = new Error('SQL guard blocked COPY ... TO with non-literal or dynamic target');
        err.code = 'E_SQL_GUARD_COPY';
        throw err;
      }
      const target = literalVal.trim();
      if (!target || REMOTE_URI_RE.test(target) || target.includes('://')) {
        const err = new Error('SQL guard blocked COPY ... TO remote or empty target');
        err.code = 'E_SQL_GUARD_COPY';
        throw err;
      }
      const resolvedTarget = path.isAbsolute(target) ? path.resolve(target) : path.resolve(cwd, target);
      const rel = path.relative(allowedLocalDir, resolvedTarget);
      if (!rel || rel === '.' || rel.startsWith('..') || path.isAbsolute(rel)) {
        const err = new Error('SQL guard blocked COPY ... TO outside .local/ directory');
        err.code = 'E_SQL_GUARD_COPY';
        throw err;
      }
      assertNoAncestorSymlinks(resolvedTarget, 'COPY TO target', cwd);
      assertNotSymlinkIfExists(resolvedTarget, 'COPY TO target');
    } else if (/\bFROM\b/i.test(clause) && (enclave || REMOTE_URI_RE.test(clause))) {
      if (REMOTE_URI_RE.test(clause) || clause.includes('://') || clause.includes('||')) {
        const err = new Error('SQL guard blocked COPY ... FROM remote or dynamic target');
        err.code = enclave ? 'E_ENCLAVE_NETWORK' : 'E_SQL_GUARD_COPY';
        throw err;
      }
    }
  }

  return true;
}

function escapeSqlLiteral(str) {
  return String(str).replace(/'/g, "''");
}

/**
 * Execute a guarded read-only DuckDB query returning parsed JSON rows.
 * Always passes `-readonly`, `shell: false`, scrubbed child env, and disables
 * extension autoinstall (`SET autoinstall_known_extensions=false`).
 */
function runDuckDbReadOnlyJson(sql, opts = {}) {
  const options = isPlainObject(opts) ? opts : {};
  const cwd = path.resolve(options.cwd || process.cwd());
  const enclave = options.enclave === true;
  const effectiveEnv = options.env && typeof options.env === 'object' ? options.env : process.env;

  validateDuckDbSql(sql, { enclave, cwd, allowedOutDir: options.allowedOutDir });

  const duckdbBin =
    typeof options.duckdbBin === 'string' && options.duckdbBin.trim()
      ? options.duckdbBin.trim()
      : findExecutableOnPath('duckdb', effectiveEnv);

  if (!duckdbBin) {
    return { ok: false, available: false, error: 'duckdb binary not found on PATH', rows: null };
  }

  const preambleParts = [
    'SET autoinstall_known_extensions = false;',
    'SET autoload_known_extensions = false;',
  ];
  if (enclave) {
    preambleParts.push('SET allow_community_extensions = false;');
  }
  const fullSql = `${preambleParts.join(' ')} ${sql}`;

  const anchorPath = path.join(cwd, DEFAULT_LOCAL_DIR, '.ro-anchor.duckdb');
  let anchorExists = false;
  try {
    assertNoAncestorSymlinks(anchorPath, 'duckdb ro anchor', cwd);
    const st = assertNotSymlinkIfExists(anchorPath, 'duckdb ro anchor');
    anchorExists = Boolean(st && st.isFile());
  } catch {
    anchorExists = false;
  }

  const invokeWithTarget = (dbTarget) =>
    execToolSafe(
      duckdbBin,
      ['-readonly', '-no-init', '-no-agent', '-bail', '-json', dbTarget, '-c', fullSql],
      {
        env: effectiveEnv,
        cwd,
        timeoutMs: options.timeoutMs || DEFAULT_CLI_TIMEOUT_MS,
        spawnFn: options.spawnFn,
      }
    );

  let res = invokeWithTarget(anchorExists ? anchorPath : ':memory:');

  // DuckDB >=1.x refuses `-readonly :memory:`; lazily create an empty local anchor DB inside `.local/`
  // and immediately re-run strictly with `-readonly`.
  if (
    !res.ok &&
    !anchorExists &&
    /in-memory database in read-only mode/i.test(`${res.stderr || ''} ${res.error || ''}`)
  ) {
    const localDir = path.join(cwd, DEFAULT_LOCAL_DIR);
    assertNoAncestorSymlinks(localDir, '.local directory', cwd);
    fs.mkdirSync(localDir, { recursive: true, mode: 0o700 });
    assertNotSymlinkIfExists(anchorPath, 'duckdb ro anchor');
    const initRes = execToolSafe(
      duckdbBin,
      ['-no-init', '-no-agent', anchorPath, '-c', `${preambleParts.join(' ')} SELECT 1;`],
      { env: effectiveEnv, cwd, timeoutMs: options.timeoutMs || DEFAULT_CLI_TIMEOUT_MS, spawnFn: options.spawnFn }
    );
    if (initRes.ok) {
      res = invokeWithTarget(anchorPath);
    }
  }

  if (!res.ok) {
    return { ok: false, available: true, error: res.error || 'duckdb query failed', rows: null };
  }

  const trimmed = res.stdout.trim();
  if (!trimmed) {
    return { ok: true, available: true, error: null, rows: [] };
  }

  try {
    const parsed = JSON.parse(trimmed);
    const rows = Array.isArray(parsed) ? parsed : isPlainObject(parsed) ? [parsed] : [];
    return { ok: true, available: true, error: null, rows };
  } catch (err) {
    return { ok: false, available: true, error: `Invalid JSON from duckdb: ${err.message}`, rows: null };
  }
}

// ---------------------------------------------------------------------------
// Subcommand 1: power-srm (Power, Lift+95% CI, SRM, O'Brien-Fleming, Foundry WASM)
// ---------------------------------------------------------------------------

function parseLooksSpec(looksRaw) {
  if (looksRaw === undefined || looksRaw === null || looksRaw === '') return null;
  if (isPlainObject(looksRaw)) {
    const k = Number(looksRaw.look ?? looksRaw.k);
    const K = Number(looksRaw.maxLooks ?? looksRaw.K ?? looksRaw.totalLooks);
    if (!Number.isInteger(k) || !Number.isInteger(K) || k < 1 || K < 1 || k > K || K > 20) {
      throw new Error(`Invalid looks specification: expected integers 1 <= k <= K <= 20`);
    }
    return { look: k, maxLooks: K };
  }
  const s = String(looksRaw).trim();
  const match = s.match(/^(\d+)\s*\/\s*(\d+)$/);
  if (!match) {
    throw new Error(`Invalid --looks "${s}": expected "<k>/<K>" (e.g. "2/4")`);
  }
  const k = parseInt(match[1], 10);
  const K = parseInt(match[2], 10);
  if (k < 1 || K < 1 || k > K || K > 20) {
    throw new Error(`Invalid --looks "${s}": requires 1 <= k <= K <= 20`);
  }
  return { look: k, maxLooks: K };
}

const INV_SQRT_2PI = 1 / Math.sqrt(2 * Math.PI);
const OBF_SCHEDULE_CACHE = new Map();
const MAX_OBF_CACHE_ENTRIES = 64;

function stdNormalPdf(x) {
  return Math.exp(-0.5 * x * x) * INV_SQRT_2PI;
}

/**
 * Upper-tail standard normal quantile z >= 0 solving P(Z >= z) = pTail.
 * Uses symmetry (-normalQuantile(pTail)) so extreme small tails down to ~1e-300
 * never suffer catastrophic cancellation from `1 - pTail`.
 */
function normalUpperQuantile(pTail) {
  if (!Number.isFinite(pTail) || pTail <= 0) return 38;
  if (pTail >= 0.5) return 0;
  return -normalQuantile(pTail);
}

function buildSimpsonGrid(lo, hi, subintervals = 120) {
  const m = subintervals % 2 === 0 ? subintervals : subintervals + 1;
  const h = (hi - lo) / m;
  const xs = new Array(m + 1);
  const ws = new Array(m + 1);
  for (let i = 0; i <= m; i += 1) {
    xs[i] = lo + i * h;
    ws[i] = (h / 3) * (i === 0 || i === m ? 1 : i % 2 === 1 ? 4 : 2);
  }
  return { xs, ws };
}

/**
 * Exact Lan-DeMets O'Brien-Fleming group-sequential alpha-spending schedule
 * (`sfLDOF` / `asOF` two-sided spending function):
 *   alpha*(t) = 4 * (1 - Phi(z_{1 - alpha/4} / sqrt(t))) = 2 * erfc(z_{1 - alpha/4} / sqrt(2 * t))
 *
 * Calibrates critical boundaries c_1, ..., c_K at equally spaced information
 * fractions t_k = k / K via Armitage-McPherson-Rowe (1969) recursive numerical
 * integration over the Brownian-motion continuation density so that:
 *   P_{H0}(|Z_1| < c_1, ..., |Z_{k-1}| < c_{k-1}, |Z_k| >= c_k) = alpha*(t_k) - alpha*(t_{k-1})
 * and the exact overall two-sided Type I error across all K looks equals nominal alpha.
 */
function computeObrienFlemingSchedule({ maxLooks, alpha = 0.05 }) {
  const K = Number(maxLooks);
  const a = Number(alpha);
  if (!Number.isInteger(K) || K < 1 || K > 20) {
    throw new RangeError(`Invalid O'Brien-Fleming maxLooks: ${maxLooks}`);
  }
  if (!Number.isFinite(a) || a <= 0 || a >= 1) {
    throw new RangeError(`Invalid alpha for O'Brien-Fleming: ${alpha}`);
  }

  const cacheKey = `${K}:${a}`;
  if (OBF_SCHEDULE_CACHE.has(cacheKey)) {
    return OBF_SCHEDULE_CACHE.get(cacheKey);
  }

  const zNominal = normalUpperQuantile(a / 2);
  if (K === 1) {
    const single = {
      maxLooks: 1,
      alpha: a,
      zCriticalNominal: zNominal,
      informationFractions: [1],
      zCriticals: [zNominal],
      alphaSpentCumulative: [a],
      alphaSpentIncremental: [a],
    };
    if (OBF_SCHEDULE_CACHE.size >= MAX_OBF_CACHE_ENTRIES) OBF_SCHEDULE_CACHE.clear();
    OBF_SCHEDULE_CACHE.set(cacheKey, single);
    return single;
  }

  const zQuarter = normalUpperQuantile(a / 4);
  const informationFractions = new Array(K);
  const alphaSpentCumulative = new Array(K);
  const alphaSpentIncremental = new Array(K);
  for (let i = 0; i < K; i += 1) {
    const t = (i + 1) / K;
    informationFractions[i] = t;
    const cum =
      i === K - 1
        ? a
        : Math.min(a, Math.max(0, 2 * erfc(zQuarter / Math.sqrt(2 * t))));
    alphaSpentCumulative[i] = cum;
    alphaSpentIncremental[i] = Math.max(0, cum - (i > 0 ? alphaSpentCumulative[i - 1] : 0));
  }

  const zCriticals = new Array(K);
  const c1 = alphaSpentIncremental[0] > 0 ? normalUpperQuantile(alphaSpentIncremental[0] / 2) : 8;
  zCriticals[0] = c1;

  const sqrtT0 = Math.sqrt(informationFractions[0]);
  const b0 = Math.min(sqrtT0 * c1, 8 * sqrtT0);
  const gridSubintervals = 120;
  let { xs: xsPrev, ws: wsPrev } = buildSimpsonGrid(-b0, b0, gridSubintervals);
  let fPrev = xsPrev.map((x) => stdNormalPdf(x / sqrtT0) / sqrtT0);

  for (let k = 1; k < K; k += 1) {
    const dt = informationFractions[k] - informationFractions[k - 1];
    const sd = Math.sqrt(dt);
    const invSdSqrt2 = 1 / (sd * Math.SQRT2);
    const sqrtTk = Math.sqrt(informationFractions[k]);
    const targetExit = alphaSpentIncremental[k];

    let ck;
    if (targetExit <= 1e-15) {
      ck = targetExit > 0 ? normalUpperQuantile(targetExit / 2) : 8;
    } else {
      let lo = 0.05;
      let hi = Math.max(10, normalUpperQuantile(targetExit / 2) + 1);
      for (let iter = 0; iter < 60; iter += 1) {
        const mid = 0.5 * (lo + hi);
        const b = sqrtTk * mid;
        let exitProb = 0;
        for (let i = 0; i < xsPrev.length; i += 1) {
          const x = xsPrev[i];
          const pOut = 0.5 * erfc((b - x) * invSdSqrt2) + 0.5 * erfc((b + x) * invSdSqrt2);
          exitProb += wsPrev[i] * fPrev[i] * pOut;
        }
        if (exitProb > targetExit) {
          lo = mid;
        } else {
          hi = mid;
        }
      }
      ck = 0.5 * (lo + hi);
    }
    zCriticals[k] = ck;

    if (k < K - 1) {
      const bk = Math.min(sqrtTk * ck, 8 * sqrtTk);
      const nextGrid = buildSimpsonGrid(-bk, bk, gridSubintervals);
      const fNew = new Array(nextGrid.xs.length);
      for (let j = 0; j < nextGrid.xs.length; j += 1) {
        const y = nextGrid.xs[j];
        let density = 0;
        for (let i = 0; i < xsPrev.length; i += 1) {
          density += wsPrev[i] * fPrev[i] * (stdNormalPdf((y - xsPrev[i]) / sd) / sd);
        }
        fNew[j] = density;
      }
      xsPrev = nextGrid.xs;
      wsPrev = nextGrid.ws;
      fPrev = fNew;
    }
  }

  const schedule = {
    maxLooks: K,
    alpha: a,
    zCriticalNominal: zNominal,
    informationFractions,
    zCriticals,
    alphaSpentCumulative,
    alphaSpentIncremental,
  };
  if (OBF_SCHEDULE_CACHE.size >= MAX_OBF_CACHE_ENTRIES) OBF_SCHEDULE_CACHE.clear();
  OBF_SCHEDULE_CACHE.set(cacheKey, schedule);
  return schedule;
}

/**
 * Pre-registered Lan-DeMets / O'Brien-Fleming group-sequential alpha-spending boundary
 * at look `k` of `K` with calibrated critical boundary preserving overall Type I error `alpha`.
 */
function computeObrienFlemingBoundary({ look, maxLooks, alpha = 0.05 }) {
  const k = Number(look);
  const K = Number(maxLooks);
  const a = Number(alpha);
  if (!Number.isInteger(k) || !Number.isInteger(K) || k < 1 || K < 1 || k > K || K > 20) {
    throw new RangeError(`Invalid O'Brien-Fleming looks: ${look}/${maxLooks}`);
  }
  if (!Number.isFinite(a) || a <= 0 || a >= 1) {
    throw new RangeError(`Invalid alpha for O'Brien-Fleming: ${alpha}`);
  }

  const schedule = computeObrienFlemingSchedule({ maxLooks: K, alpha: a });
  const idx = k - 1;

  return {
    method: 'obrien-fleming',
    look: k,
    maxLooks: K,
    informationFraction: roundTo(schedule.informationFractions[idx], 6),
    nominalAlpha: roundTo(a, 6),
    zCriticalNominal: roundTo(schedule.zCriticalNominal, 6),
    zCriticalEffective: roundTo(schedule.zCriticals[idx], 6),
    alphaSpentCumulative: roundTo(schedule.alphaSpentCumulative[idx], 8),
    alphaSpentIncremental: roundTo(schedule.alphaSpentIncremental[idx], 8),
  };
}

function invokeCrewFoundryPowerSrm(payload, opts = {}) {
  const effectiveEnv = opts.env && typeof opts.env === 'object' ? opts.env : process.env;
  const crewBin =
    typeof opts.crewBin === 'string' && opts.crewBin.trim()
      ? opts.crewBin.trim()
      : findExecutableOnPath('crew', effectiveEnv);

  if (!crewBin) {
    return { ok: false, reason: 'crew-not-found', data: null };
  }

  const args = ['tool', 'run', 'ab_power_srm_calc', '--input-json', JSON.stringify(payload)];
  if (opts.enclave === true) {
    args.push('--enclave');
  }

  const res = execToolSafe(crewBin, args, {
    env: effectiveEnv,
    cwd: opts.cwd,
    crewConfigDir: opts.crewConfigDir,
    timeoutMs: opts.timeoutMs || DEFAULT_CLI_TIMEOUT_MS,
    spawnFn: opts.spawnFn,
  });

  if (!res.ok) {
    return { ok: false, reason: res.error || 'crew-tool-failed', data: null };
  }

  const trimmed = res.stdout.trim();
  if (!trimmed) {
    return { ok: false, reason: 'crew-tool-empty-stdout', data: null };
  }

  try {
    const parsed = JSON.parse(trimmed);
    const data = isPlainObject(parsed.result) ? parsed.result : isPlainObject(parsed.output) ? parsed.output : parsed;
    if (!isPlainObject(data)) {
      return { ok: false, reason: 'crew-tool-non-object-json', data: null };
    }
    return { ok: true, reason: null, data };
  } catch (err) {
    return { ok: false, reason: `crew-tool-invalid-json: ${err.message}`, data: null };
  }
}

/**
 * Exact normal-approximation two-proportion sample size calculator supporting
 * arbitrary allocation ratios (`expectedSplit` = treatment traffic share r_T in (0, 1),
 * control traffic share r_C = 1 - r_T).
 *
 * Uses allocation-weighted pooled null proportion pBar = r_C * p1 + r_T * p2:
 *   sigma0 = sqrt(pBar * (1 - pBar) * (1 / r_C + 1 / r_T))
 *   sigma1 = sqrt(p1 * (1 - p1) / r_C + p2 * (1 - p2) / r_T)
 *   N_total = ((z_{1 - alpha/2} * sigma0 + z_{power} * sigma1) / |p2 - p1|)^2
 *   n_control = ceil(N_total * r_C), n_treatment = ceil(N_total * r_T)
 */
function computeRequiredSampleSizes({
  baselineRate,
  mdeRelative,
  alpha = 0.05,
  power = 0.80,
  expectedSplit = 0.5,
} = {}) {
  const p1 = Number(baselineRate);
  const mde = Math.abs(Number(mdeRelative));
  const a = Number(alpha);
  const pw = Number(power);
  const rT = Number(expectedSplit);
  if (
    !Number.isFinite(p1) ||
    p1 <= 0 ||
    p1 >= 1 ||
    !Number.isFinite(mde) ||
    mde <= 0 ||
    !Number.isFinite(a) ||
    a <= 0 ||
    a >= 1 ||
    !Number.isFinite(pw) ||
    pw <= 0 ||
    pw >= 1 ||
    !Number.isFinite(rT) ||
    rT <= 0 ||
    rT >= 1
  ) {
    return null;
  }

  const p2 = Math.min(0.999999, Math.max(0.000001, p1 * (1 + mde)));
  const delta = Math.abs(p2 - p1);
  if (delta <= 0) return null;

  const rC = 1 - rT;
  const zAlpha = normalQuantile(1 - a / 2);
  const zBeta = normalQuantile(pw);
  const pBar = rC * p1 + rT * p2;
  const seNullUnit = Math.sqrt((pBar * (1 - pBar)) / (rC * rT));
  const seAltUnit = Math.sqrt((p1 * (1 - p1)) / rC + (p2 * (1 - p2)) / rT);
  const num = zAlpha * seNullUnit + zBeta * seAltUnit;
  const totalExact = (num * num) / (delta * delta);
  if (!Number.isFinite(totalExact) || totalExact <= 0) return null;

  const requiredControlN = Math.max(1, Math.ceil(totalExact * rC));
  const requiredTreatmentN = Math.max(1, Math.ceil(totalExact * rT));
  const totalRequiredN = requiredControlN + requiredTreatmentN;
  const requiredPerArm = Math.ceil(totalRequiredN / 2);

  return {
    requiredControlN,
    requiredTreatmentN,
    totalRequiredN,
    requiredPerArm,
  };
}

function computeAchievedPower({ p1, mdeRelative, controlN, treatmentN, zCritical }) {
  if (
    !Number.isFinite(p1) ||
    p1 <= 0 ||
    p1 >= 1 ||
    !Number.isFinite(mdeRelative) ||
    mdeRelative <= 0 ||
    controlN <= 0 ||
    treatmentN <= 0
  ) {
    return null;
  }
  const p2 = Math.min(0.999999, Math.max(0.000001, p1 * (1 + mdeRelative)));
  const delta = Math.abs(p2 - p1);
  if (delta <= 0) return null;
  const pBar = (controlN * p1 + treatmentN * p2) / (controlN + treatmentN);
  const seNull = Math.sqrt(pBar * (1 - pBar) * (1 / controlN + 1 / treatmentN));
  const seAlt = Math.sqrt((p1 * (1 - p1)) / controlN + (p2 * (1 - p2)) / treatmentN);
  if (seAlt <= 0) return null;
  const zPower = (zCritical * seNull - delta) / seAlt;
  const pwr = 0.5 * erfc(zPower / Math.SQRT2);
  return roundTo(Math.min(1, Math.max(0, pwr)), 6);
}

function runPowerSrm(params = {}, opts = {}) {
  const input = isPlainObject(params) ? params : {};
  const options = isPlainObject(opts) ? opts : {};

  const alpha = toFiniteNumber(input.alpha, 0.05);
  const power = toFiniteNumber(input.power ?? input.powerTarget, 0.80);
  const mdeRelative = Math.abs(toFiniteNumber(input.mdeRelative ?? input.mde, 0.15));
  const expectedSplit = toFiniteNumber(input.expectedSplit ?? input.split, 0.5);
  const explicitBaseline = toFiniteNumber(input.baselineRate ?? input.p0, null);

  if (alpha <= 0 || alpha >= 1) throw new Error(`Invalid alpha (${alpha}): must be in (0, 1)`);
  if (power <= 0 || power >= 1) throw new Error(`Invalid power (${power}): must be in (0, 1)`);
  if (mdeRelative <= 0) throw new Error(`Invalid mde (${mdeRelative}): must be > 0`);
  if (expectedSplit <= 0 || expectedSplit >= 1) {
    throw new Error(`Invalid expectedSplit (${expectedSplit}): must be in (0, 1)`);
  }

  const hasCounts =
    input.controlN !== undefined ||
    input.treatmentN !== undefined ||
    input.controlConversions !== undefined ||
    input.treatmentConversions !== undefined;

  const controlN = hasCounts ? toSafeInt(input.controlN, 0) : 0;
  const treatmentN = hasCounts ? toSafeInt(input.treatmentN, 0) : 0;
  const controlConversions = hasCounts ? Math.min(controlN, toSafeInt(input.controlConversions, 0)) : 0;
  const treatmentConversions = hasCounts ? Math.min(treatmentN, toSafeInt(input.treatmentConversions, 0)) : 0;

  if (!hasCounts && (explicitBaseline === null || explicitBaseline <= 0 || explicitBaseline >= 1)) {
    throw new Error('power-srm requires either (--control-n, --control-conv, --treatment-n, --treatment-conv) or --p0 <0..1>');
  }

  const looksSpec = parseLooksSpec(
    input.looks !== undefined
      ? input.looks
      : input.look !== undefined && input.maxLooks !== undefined
        ? { look: input.look, maxLooks: input.maxLooks }
        : null
  );
  const sequential = looksSpec ? computeObrienFlemingBoundary({ ...looksSpec, alpha }) : null;

  // Attempt Crew Foundry WASM tool unless --local-only
  let evaluator = 'local-deterministic';
  let fallbackReason = null;
  let foundryData = null;

  if (options.localOnly !== true && input.localOnly !== true) {
    const foundryPayload = {
      ...(hasCounts ? { controlN, controlConversions, treatmentN, treatmentConversions } : {}),
      ...(explicitBaseline !== null ? { baselineRate: explicitBaseline } : {}),
      mdeRelative,
      alpha,
      power,
      expectedSplit,
      ...(looksSpec ? { look: looksSpec.look, maxLooks: looksSpec.maxLooks } : {}),
    };
    const bridged = invokeCrewFoundryPowerSrm(foundryPayload, options);
    if (bridged.ok && bridged.data) {
      foundryData = bridged.data;
      evaluator = 'crew-foundry-wasm';
    } else if (bridged.reason && bridged.reason !== 'crew-not-found') {
      fallbackReason = bridged.reason;
    }
  }

  // Deterministic baseline evaluation via hooks/ledger.js
  const localEval = hasCounts
    ? evaluateExperiment({
        controlN,
        controlConversions,
        treatmentN,
        treatmentConversions,
        mdeRelative,
        alpha,
        power,
        expectedSplit,
      })
    : null;

  const baselineForPower =
    explicitBaseline !== null && explicitBaseline > 0 && explicitBaseline < 1
      ? explicitBaseline
      : localEval
        ? localEval.controlRate
        : null;

  const localSampleSizes =
    baselineForPower !== null && baselineForPower > 0 && baselineForPower < 1
      ? computeRequiredSampleSizes({
          baselineRate: baselineForPower,
          mdeRelative,
          alpha,
          power,
          expectedSplit,
        })
      : null;

  // Merge Foundry WASM numbers if present and valid; always guarantee finite outputs
  // and exact asymmetric per-arm sizing when expectedSplit !== 0.5.
  let requiredControlN = localSampleSizes ? localSampleSizes.requiredControlN : null;
  let requiredTreatmentN = localSampleSizes ? localSampleSizes.requiredTreatmentN : null;
  if (foundryData) {
    const fCtrl = Number(foundryData.requiredControlN);
    const fTreat = Number(foundryData.requiredTreatmentN);
    const fPerArm = Number(foundryData.requiredPerArm);
    if (Number.isFinite(fCtrl) && fCtrl > 0 && Number.isFinite(fTreat) && fTreat > 0) {
      requiredControlN = Math.ceil(fCtrl);
      requiredTreatmentN = Math.ceil(fTreat);
    } else if (Math.abs(expectedSplit - 0.5) < 1e-12 && Number.isFinite(fPerArm) && fPerArm > 0) {
      requiredControlN = Math.ceil(fPerArm);
      requiredTreatmentN = Math.ceil(fPerArm);
    }
  }
  const totalRequiredN =
    requiredControlN !== null && requiredTreatmentN !== null ? requiredControlN + requiredTreatmentN : null;
  const requiredPerArm =
    totalRequiredN !== null
      ? Math.ceil(totalRequiredN / 2)
      : localSampleSizes
        ? localSampleSizes.requiredPerArm
        : null;

  if (!hasCounts) {
    const requiredControlNAtLook =
      sequential && requiredControlN !== null ? Math.ceil(requiredControlN * sequential.informationFraction) : null;
    const requiredTreatmentNAtLook =
      sequential && requiredTreatmentN !== null
        ? Math.ceil(requiredTreatmentN * sequential.informationFraction)
        : null;
    const totalRequiredNAtLook =
      requiredControlNAtLook !== null && requiredTreatmentNAtLook !== null
        ? requiredControlNAtLook + requiredTreatmentNAtLook
        : null;
    const out = {
      ok: true,
      command: 'power-srm',
      mode: 'sample-size-plan',
      evaluator,
      ...(fallbackReason ? { fallbackReason } : {}),
      baselineRate: roundTo(baselineForPower, 6),
      mdeRelative: roundTo(mdeRelative, 6),
      alpha: roundTo(alpha, 6),
      powerTarget: roundTo(power, 6),
      expectedSplit: roundTo(expectedSplit, 6),
      requiredPerArm,
      requiredControlN,
      requiredTreatmentN,
      totalRequiredN,
      ...(sequential
        ? {
            sequential: {
              ...sequential,
              requiredPerArmAtLook: totalRequiredNAtLook !== null ? Math.ceil(totalRequiredNAtLook / 2) : null,
              requiredControlNAtLook,
              requiredTreatmentNAtLook,
              totalRequiredNAtLook,
            },
          }
        : {}),
      gate: requiredPerArm !== null ? 'PASS' : 'INSUFFICIENT_POWER',
      verdict: 'planned',
    };
    return out;
  }

  const controlRate =
    foundryData && Number.isFinite(Number(foundryData.controlRate))
      ? roundTo(Number(foundryData.controlRate), 6)
      : localEval.controlRate;
  const treatmentRate =
    foundryData && Number.isFinite(Number(foundryData.treatmentRate))
      ? roundTo(Number(foundryData.treatmentRate), 6)
      : localEval.treatmentRate;
  const absoluteLift =
    foundryData && Number.isFinite(Number(foundryData.absoluteLift))
      ? roundTo(Number(foundryData.absoluteLift), 6)
      : localEval.absoluteLift;
  const relativeLift =
    foundryData && Number.isFinite(Number(foundryData.relativeLift))
      ? roundTo(Number(foundryData.relativeLift), 6)
      : localEval.relativeLift;
  const liftPct = relativeLift !== null ? roundTo(relativeLift * 100, 2) : null;
  const zStat =
    foundryData && Number.isFinite(Number(foundryData.zStat))
      ? roundTo(Number(foundryData.zStat), 6)
      : localEval.zStat;
  const pValue =
    foundryData && Number.isFinite(Number(foundryData.pValue))
      ? roundTo(Number(foundryData.pValue), 6)
      : localEval.pValue;
  const ci95 =
    foundryData && Array.isArray(foundryData.ci95) && foundryData.ci95.length === 2 && foundryData.ci95.every((v) => Number.isFinite(Number(v)))
      ? [roundTo(Number(foundryData.ci95[0]), 6), roundTo(Number(foundryData.ci95[1]), 6)]
      : localEval.ci95;

  const srm =
    foundryData && isPlainObject(foundryData.srm) && Number.isFinite(Number(foundryData.srm.pValue))
      ? {
          controlN,
          treatmentN,
          expectedSplit,
          chi2: roundTo(Number(foundryData.srm.chi2 ?? localEval.srm.chi2), 6),
          pValue: roundTo(Number(foundryData.srm.pValue), 6),
          srmPassed: Number(foundryData.srm.pValue) >= 0.01,
        }
      : localEval.srm;

  const powerMet =
    requiredControlN !== null &&
    requiredTreatmentN !== null &&
    requiredControlN > 0 &&
    requiredTreatmentN > 0 &&
    controlN >= requiredControlN &&
    treatmentN >= requiredTreatmentN;

  const seDiff =
    controlN > 0 && treatmentN > 0
      ? Math.sqrt((controlRate * (1 - controlRate)) / controlN + (treatmentRate * (1 - treatmentRate)) / treatmentN)
      : 0;

  let sequentialOut = null;
  let effectiveAlpha = alpha;
  let effectiveZCrit = normalQuantile(1 - alpha / 2);
  let verdict;
  let gate;
  let peekingBlocked = false;

  if (sequential) {
    const requiredControlNAtLook =
      requiredControlN !== null ? Math.ceil(requiredControlN * sequential.informationFraction) : null;
    const requiredTreatmentNAtLook =
      requiredTreatmentN !== null ? Math.ceil(requiredTreatmentN * sequential.informationFraction) : null;
    const totalRequiredNAtLook =
      requiredControlNAtLook !== null && requiredTreatmentNAtLook !== null
        ? requiredControlNAtLook + requiredTreatmentNAtLook
        : null;
    const requiredPerArmAtLook = totalRequiredNAtLook !== null ? Math.ceil(totalRequiredNAtLook / 2) : null;
    const interimPowerMet =
      requiredControlNAtLook !== null &&
      requiredTreatmentNAtLook !== null &&
      controlN >= requiredControlNAtLook &&
      treatmentN >= requiredTreatmentNAtLook;
    effectiveZCrit = sequential.zCriticalEffective;
    effectiveAlpha = sequential.alphaSpentCumulative;

    const ciAdjusted = [
      roundTo(absoluteLift - effectiveZCrit * seDiff, 6),
      roundTo(absoluteLift + effectiveZCrit * seDiff, 6),
    ];
    const boundaryCrossed = Math.abs(zStat) >= effectiveZCrit;

    sequentialOut = {
      ...sequential,
      requiredPerArmAtLook,
      requiredControlNAtLook,
      requiredTreatmentNAtLook,
      totalRequiredNAtLook,
      interimPowerMet,
      boundaryCrossed,
      ciAdjusted,
    };

    if (!srm.srmPassed) {
      verdict = 'srm_failed';
      gate = 'PUSHBACK';
    } else if (sequential.look < sequential.maxLooks) {
      if (!interimPowerMet) {
        verdict = 'underpowered';
        gate = 'INSUFFICIENT_POWER';
        peekingBlocked = true;
      } else if (boundaryCrossed && absoluteLift > 0 && ciAdjusted[0] > 0) {
        verdict = 'early_stop_winner';
        gate = 'PASS';
      } else if (boundaryCrossed && absoluteLift < 0 && ciAdjusted[1] < 0) {
        verdict = 'early_stop_harm';
        gate = 'PUSHBACK';
      } else {
        verdict = 'continue_to_next_look';
        gate = 'INSUFFICIENT_POWER';
      }
    } else if (!powerMet) {
      verdict = 'underpowered';
      gate = 'INSUFFICIENT_POWER';
      peekingBlocked = true;
    } else if (boundaryCrossed && absoluteLift > 0 && ciAdjusted[0] > 0) {
      verdict = 'winner';
      gate = 'PASS';
    } else if (boundaryCrossed && absoluteLift < 0 && ciAdjusted[1] < 0) {
      verdict = 'no_lift';
      gate = 'PUSHBACK';
    } else {
      verdict = 'no_lift';
      gate = 'PASS';
    }
  } else {
    if (!srm.srmPassed) {
      verdict = 'srm_failed';
      gate = 'PUSHBACK';
    } else if (!powerMet) {
      verdict = 'underpowered';
      gate = 'INSUFFICIENT_POWER';
      peekingBlocked = true;
    } else if (pValue < alpha && ci95[0] > 0 && absoluteLift > 0) {
      verdict = 'winner';
      gate = 'PASS';
    } else if (pValue < alpha && ci95[1] < 0 && absoluteLift < 0) {
      verdict = 'no_lift';
      gate = 'PUSHBACK';
    } else {
      verdict = 'no_lift';
      gate = 'PASS';
    }
  }

  const achievedPower = computeAchievedPower({
    p1: baselineForPower,
    mdeRelative,
    controlN,
    treatmentN,
    zCritical: effectiveZCrit,
  });

  return {
    ok: true,
    command: 'power-srm',
    evaluator,
    ...(fallbackReason ? { fallbackReason } : {}),
    controlN,
    controlConversions,
    treatmentN,
    treatmentConversions,
    controlRate,
    treatmentRate,
    baselineRate: roundTo(baselineForPower, 6),
    mdeRelative: roundTo(mdeRelative, 6),
    alpha: roundTo(alpha, 6),
    effectiveAlpha: roundTo(effectiveAlpha, 8),
    powerTarget: roundTo(power, 6),
    achievedPower,
    expectedSplit: roundTo(expectedSplit, 6),
    requiredPerArm,
    requiredControlN,
    requiredTreatmentN,
    totalRequiredN,
    powerMet,
    peekingBlocked,
    absoluteLift,
    relativeLift,
    liftPct,
    zStat,
    pValue,
    ci95,
    srm,
    ...(sequentialOut ? { sequential: sequentialOut } : {}),
    verdict,
    gate,
  };
}

// ---------------------------------------------------------------------------
// Subcommand 2: cuped (CUPED Variance Reduction)
// ---------------------------------------------------------------------------

function normalizeArmLabel(raw) {
  const s = String(raw == null ? '' : raw).trim().toLowerCase();
  if (s === 'control' || s === 'ctrl' || s === 'a' || s === '0' || s === 'baseline') return 'control';
  if (s === 'treatment' || s === 'treat' || s === 'b' || s === '1' || s === 'variant' || s === 'test') {
    return 'treatment';
  }
  return null;
}

function sampleMeanAndVar(values) {
  const n = values.length;
  if (n === 0) return { n: 0, mean: 0, variance: 0 };
  let sum = 0;
  for (let i = 0; i < n; i += 1) sum += values[i];
  const mean = sum / n;
  if (n < 2) return { n, mean, variance: 0 };
  let ss = 0;
  for (let i = 0; i < n; i += 1) {
    const d = values[i] - mean;
    ss += d * d;
  }
  return { n, mean, variance: ss / (n - 1) };
}

function extractCupedRows(rawData) {
  let list = [];
  if (Array.isArray(rawData)) {
    list = rawData;
  } else if (isPlainObject(rawData)) {
    if (Array.isArray(rawData.rows)) list = rawData.rows;
    else if (Array.isArray(rawData.data)) list = rawData.data;
    else if (Array.isArray(rawData.observations)) list = rawData.observations;
  }
  const rows = [];
  for (const item of list) {
    if (!isPlainObject(item)) continue;
    const arm = normalizeArmLabel(item.arm ?? item.group ?? item.variant ?? item.assignment);
    const pre = toFiniteNumber(item.preMetric ?? item.pre_metric ?? item.pre ?? item.covariate ?? item.x, null);
    const post = toFiniteNumber(item.postMetric ?? item.post_metric ?? item.post ?? item.metric ?? item.y, null);
    if (!arm || pre === null || post === null) continue;
    rows.push({ arm, pre, post });
  }
  return rows;
}

function runCuped(params = {}, opts = {}) {
  const input = isPlainObject(params) ? params : {};
  const options = isPlainObject(opts) ? opts : {};
  const cwd = path.resolve(options.cwd || process.cwd());

  const alpha = toFiniteNumber(input.alpha, 0.05);
  const expectedSplit = toFiniteNumber(input.expectedSplit ?? input.split, 0.5);
  if (alpha <= 0 || alpha >= 1) throw new Error(`Invalid alpha (${alpha}): must be in (0, 1)`);

  let rawData = input.rows || input.data;
  if (!rawData && input.inputPath) {
    rawData = readInputDatasetFile(input.inputPath, cwd).data;
  }
  const rows = extractCupedRows(rawData);
  const controlRows = rows.filter((r) => r.arm === 'control');
  const treatmentRows = rows.filter((r) => r.arm === 'treatment');

  if (controlRows.length < 2 || treatmentRows.length < 2) {
    throw new Error(
      `CUPED requires at least 2 valid observations per arm (got control=${controlRows.length}, treatment=${treatmentRows.length})`
    );
  }

  const N = rows.length;
  let sumX = 0;
  let sumY = 0;
  for (let i = 0; i < N; i += 1) {
    sumX += rows[i].pre;
    sumY += rows[i].post;
  }
  const meanX = sumX / N;
  const meanY = sumY / N;

  let ssX = 0;
  let ssY = 0;
  let spXY = 0;
  for (let i = 0; i < N; i += 1) {
    const dx = rows[i].pre - meanX;
    const dy = rows[i].post - meanY;
    ssX += dx * dx;
    ssY += dy * dy;
    spXY += dx * dy;
  }
  const varX = ssX / (N - 1);
  const varY = ssY / (N - 1);
  const covYX = spXY / (N - 1);

  const zeroVarianceCovariate = !Number.isFinite(varX) || varX <= 1e-15;
  const theta = zeroVarianceCovariate ? 0 : covYX / varX;
  const correlationR =
    !zeroVarianceCovariate && varY > 1e-15
      ? Math.max(-1, Math.min(1, covYX / Math.sqrt(varX * varY)))
      : 0;

  const yControl = controlRows.map((r) => r.post);
  const yTreatment = treatmentRows.map((r) => r.post);
  const yCupedControl = controlRows.map((r) => r.post - theta * (r.pre - meanX));
  const yCupedTreatment = treatmentRows.map((r) => r.post - theta * (r.pre - meanX));

  const zCrit = normalQuantile(1 - alpha / 2);

  const buildArmStats = (cVals, tVals) => {
    const cStats = sampleMeanAndVar(cVals);
    const tStats = sampleMeanAndVar(tVals);
    const lift = tStats.mean - cStats.mean;
    const relativeLiftPct = cStats.mean !== 0 ? roundTo((lift / Math.abs(cStats.mean)) * 100, 2) : null;
    const se = Math.sqrt(cStats.variance / cStats.n + tStats.variance / tStats.n);
    const zStat = se > 1e-15 ? lift / se : 0;
    const pValue = se > 1e-15 ? Math.min(1, Math.max(0, erfc(Math.abs(zStat) / Math.SQRT2))) : 1;
    const ci95 = [roundTo(lift - zCrit * se, 6), roundTo(lift + zCrit * se, 6)];
    return {
      controlMean: roundTo(cStats.mean, 6),
      treatmentMean: roundTo(tStats.mean, 6),
      lift: roundTo(lift, 6),
      relativeLiftPct,
      se: roundTo(se, 6),
      zStat: roundTo(zStat, 6),
      pValue: roundTo(pValue, 6),
      ci95,
      ciWidth: roundTo(ci95[1] - ci95[0], 6),
    };
  };

  const unadjusted = buildArmStats(yControl, yTreatment);
  const adjusted = buildArmStats(yCupedControl, yCupedTreatment);

  const rawVarReductionPct =
    zeroVarianceCovariate || !unadjusted.se || unadjusted.se <= 1e-15
      ? 0
      : (1 - (adjusted.se * adjusted.se) / (unadjusted.se * unadjusted.se)) * 100;
  const varianceReductionPct = roundTo(rawVarReductionPct, 2);
  const theoreticalVarianceReductionPct = roundTo(correlationR * correlationR * 100, 2);

  const srm = evaluateSrm({
    controlN: controlRows.length,
    treatmentN: treatmentRows.length,
    expectedSplit,
  });

  let artifactPath = null;
  if (input.outPath || input.writeRows === true) {
    const csvLines = ['arm,pre_metric,post_metric,cuped_metric'];
    for (const r of rows) {
      const yCuped = r.post - theta * (r.pre - meanX);
      csvLines.push(
        [r.arm, roundTo(r.pre, 6), roundTo(r.post, 6), roundTo(yCuped, 6)].map(escapeCsvCell).join(',')
      );
    }
    const defaultName = `cuped-rows-${sha256Short(`${N}:${theta}:${meanX}`)}.csv`;
    const written = writeContainedArtifact(input.outPath, `${csvLines.join('\n')}\n`, cwd, defaultName);
    artifactPath = written.relPath;
  }

  let verdict = 'no_lift';
  let gate = 'PASS';
  if (!srm.srmPassed) {
    verdict = 'srm_failed';
    gate = 'PUSHBACK';
  } else if (adjusted.pValue < alpha && adjusted.ci95[0] > 0 && adjusted.lift > 0) {
    verdict = 'winner';
    gate = 'PASS';
  } else if (adjusted.pValue < alpha && adjusted.ci95[1] < 0 && adjusted.lift < 0) {
    verdict = 'no_lift';
    gate = 'PUSHBACK';
  }

  return {
    ok: true,
    command: 'cuped',
    observations: N,
    controlN: controlRows.length,
    treatmentN: treatmentRows.length,
    alpha: roundTo(alpha, 6),
    theta: roundTo(theta, 6),
    covarianceYX: roundTo(covYX, 6),
    varianceX: roundTo(varX, 6),
    correlationR: roundTo(correlationR, 6),
    zeroVarianceCovariate,
    varianceReductionPct,
    theoreticalVarianceReductionPct,
    unadjusted,
    adjusted,
    medianIqrControl: computeMedianIqr(yControl),
    medianIqrTreatment: computeMedianIqr(yTreatment),
    srm,
    ...(artifactPath ? { artifactPath } : {}),
    verdict,
    gate,
  };
}

// ---------------------------------------------------------------------------
// Subcommand 3: cohort (Local DuckDB Cohort Retention + Pure-JS Fallback)
// ---------------------------------------------------------------------------

function parseIsoDateToUtcDay(raw) {
  if (raw === null || raw === undefined) return null;
  const s = String(raw).trim();
  const match = s.match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (!match) return null;
  const y = parseInt(match[1], 10);
  const m = parseInt(match[2], 10);
  const d = parseInt(match[3], 10);
  if (m < 1 || m > 12 || d < 1 || d > 31) return null;
  const dt = new Date(Date.UTC(y, m - 1, d));
  if (dt.getUTCFullYear() !== y || dt.getUTCMonth() !== m - 1 || dt.getUTCDate() !== d) return null;
  return {
    year: y,
    month: m,
    day: d,
    dateStr: `${match[1]}-${match[2]}-${match[3]}`,
    epochDay: Math.floor(dt.getTime() / 86400000),
  };
}

function utcDayToIsoDate(epochDay) {
  const dt = new Date(epochDay * 86400000);
  const y = String(dt.getUTCFullYear()).padStart(4, '0');
  const m = String(dt.getUTCMonth() + 1).padStart(2, '0');
  const d = String(dt.getUTCDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

function bucketCohortDate(parsedDate, granularity) {
  if (granularity === 'month') {
    return `${String(parsedDate.year).padStart(4, '0')}-${String(parsedDate.month).padStart(2, '0')}-01`;
  }
  if (granularity === 'week') {
    const dt = new Date(parsedDate.epochDay * 86400000);
    const dow = (dt.getUTCDay() + 6) % 7; // Monday = 0
    return utcDayToIsoDate(parsedDate.epochDay - dow);
  }
  return parsedDate.dateStr;
}

function computePeriodOffset(signupParsed, eventParsed, granularity) {
  if (granularity === 'month') {
    return (eventParsed.year - signupParsed.year) * 12 + (eventParsed.month - signupParsed.month);
  }
  if (granularity === 'week') {
    const sBucket = parseIsoDateToUtcDay(bucketCohortDate(signupParsed, 'week'));
    const eBucket = parseIsoDateToUtcDay(bucketCohortDate(eventParsed, 'week'));
    return Math.floor((eBucket.epochDay - sBucket.epochDay) / 7);
  }
  return eventParsed.epochDay - signupParsed.epochDay;
}

function normalizeCohortInputRows(rawData) {
  let list = [];
  if (Array.isArray(rawData)) list = rawData;
  else if (isPlainObject(rawData) && Array.isArray(rawData.rows)) list = rawData.rows;
  else if (isPlainObject(rawData) && Array.isArray(rawData.events)) list = rawData.events;

  const out = [];
  for (const row of list) {
    if (!isPlainObject(row)) continue;
    const userId = String(
      row.user_id ?? row.userId ?? row.uid ?? row.customer_id ?? row.account_id ?? row.id ?? ''
    ).trim();
    const signupRaw = row.signup_date ?? row.signupDate ?? row.cohort_date ?? row.cohortDate ?? row.install_date ?? row.created_at;
    const eventRaw = row.event_date ?? row.eventDate ?? row.activity_date ?? row.activityDate ?? row.active_date ?? row.ts ?? row.timestamp;
    const signup = parseIsoDateToUtcDay(signupRaw);
    const event = parseIsoDateToUtcDay(eventRaw);
    if (!userId || !signup || !event) continue;
    out.push({ userId, signup, event });
  }
  return out;
}

function parsePeriodsList(rawPeriods, granularity = 'day') {
  if (Array.isArray(rawPeriods) && rawPeriods.length > 0) {
    const nums = [...new Set(rawPeriods.map((v) => Math.floor(Number(v))).filter((v) => Number.isInteger(v) && v >= 0 && v <= 3650))];
    if (nums.length > 0) return nums.sort((a, b) => a - b);
  }
  if (typeof rawPeriods === 'string' && rawPeriods.trim()) {
    const nums = [
      ...new Set(
        rawPeriods
          .split(',')
          .map((s) => parseInt(s.trim(), 10))
          .filter((v) => Number.isInteger(v) && v >= 0 && v <= 3650)
      ),
    ];
    if (nums.length > 0) return nums.sort((a, b) => a - b);
  }
  if (granularity === 'week') return [1, 2, 4];
  if (granularity === 'month') return [1, 3, 6];
  return [1, 7, 30];
}

function computeCohortPureJs(normalizedRows, granularity, periods) {
  // Determine each user's earliest signup date
  const userSignup = new Map();
  for (const r of normalizedRows) {
    const prev = userSignup.get(r.userId);
    if (!prev || r.signup.epochDay < prev.epochDay) {
      userSignup.set(r.userId, r.signup);
    }
  }

  const cohortUsers = new Map(); // cohortStr -> Set(userId)
  for (const [userId, signup] of userSignup.entries()) {
    const cohort = bucketCohortDate(signup, granularity);
    if (!cohortUsers.has(cohort)) cohortUsers.set(cohort, new Set());
    cohortUsers.get(cohort).add(userId);
  }

  const periodSet = new Set(periods);
  const retainedMap = new Map(); // `${cohort}|${period}` -> Set(userId)

  for (const r of normalizedRows) {
    const signup = userSignup.get(r.userId);
    const cohort = bucketCohortDate(signup, granularity);
    const offset = computePeriodOffset(signup, r.event, granularity);
    if (offset >= 0 && periodSet.has(offset)) {
      const key = `${cohort}|${offset}`;
      if (!retainedMap.has(key)) retainedMap.set(key, new Set());
      retainedMap.get(key).add(r.userId);
    }
  }

  const sortedCohorts = [...cohortUsers.keys()].sort();
  const tableRows = [];
  for (const cohort of sortedCohorts) {
    const cohortSize = cohortUsers.get(cohort).size;
    for (const p of periods) {
      const retained = retainedMap.has(`${cohort}|${p}`) ? retainedMap.get(`${cohort}|${p}`).size : 0;
      const retentionPct = cohortSize > 0 ? roundTo((retained / cohortSize) * 100, 2) : 0;
      tableRows.push({ cohort, cohortSize, period: p, retainedUsers: retained, retentionPct });
    }
  }

  return { totalUsers: userSignup.size, tableRows };
}

function buildCohortDuckDbSql(csvPath, granularity, periods) {
  const safeCsv = escapeSqlLiteral(csvPath);
  const periodLiterals = periods.map((p) => `(${p})`).join(', ');

  let cohortExpr;
  let offsetExpr;
  if (granularity === 'month') {
    cohortExpr = "strftime(date_trunc('month', s.signup_date), '%Y-%m-%d')";
    offsetExpr = "datediff('month', date_trunc('month', s.signup_date), date_trunc('month', e.event_date))";
  } else if (granularity === 'week') {
    cohortExpr = "strftime(date_trunc('week', s.signup_date), '%Y-%m-%d')";
    offsetExpr = "datediff('week', date_trunc('week', s.signup_date), date_trunc('week', e.event_date))";
  } else {
    cohortExpr = "strftime(s.signup_date, '%Y-%m-%d')";
    offsetExpr = "datediff('day', s.signup_date, e.event_date)";
  }

  return [
    'WITH raw_events AS (',
    `  SELECT CAST(user_id AS VARCHAR) AS user_id, CAST(signup_date AS DATE) AS signup_date, CAST(event_date AS DATE) AS event_date`,
    `  FROM read_csv_auto('${safeCsv}', header=true)`,
    '  WHERE user_id IS NOT NULL AND signup_date IS NOT NULL AND event_date IS NOT NULL',
    '),',
    'user_signup AS (',
    '  SELECT user_id, MIN(signup_date) AS signup_date FROM raw_events GROUP BY user_id',
    '),',
    'cohorts AS (',
    `  SELECT ${cohortExpr} AS cohort, COUNT(DISTINCT user_id) AS cohort_size`,
    '  FROM user_signup s',
    '  GROUP BY 1',
    '),',
    `target_periods(period) AS (VALUES ${periodLiterals}),`,
    'activity AS (',
    `  SELECT ${cohortExpr} AS cohort, ${offsetExpr} AS period, COUNT(DISTINCT e.user_id) AS retained_users`,
    '  FROM raw_events e',
    '  JOIN user_signup s ON e.user_id = s.user_id',
    `  WHERE ${offsetExpr} IN (${periods.join(', ')})`,
    '  GROUP BY 1, 2',
    ')',
    'SELECT',
    '  c.cohort AS cohort,',
    '  CAST(c.cohort_size AS BIGINT) AS cohortSize,',
    '  CAST(p.period AS INTEGER) AS period,',
    '  CAST(COALESCE(a.retained_users, 0) AS BIGINT) AS retainedUsers,',
    '  ROUND(CASE WHEN c.cohort_size > 0 THEN (COALESCE(a.retained_users, 0) * 100.0) / c.cohort_size ELSE 0 END, 2) AS retentionPct',
    'FROM cohorts c',
    'CROSS JOIN target_periods p',
    'LEFT JOIN activity a ON c.cohort = a.cohort AND p.period = a.period',
    'ORDER BY c.cohort ASC, p.period ASC;',
  ].join(' ');
}

function summarizeCohortTable(tableRows, periods, granularity) {
  const byCohort = new Map();
  const byPeriodRates = new Map();
  const byPeriodTotals = new Map();

  for (const p of periods) {
    byPeriodRates.set(p, []);
    byPeriodTotals.set(p, { retained: 0, size: 0 });
  }

  for (const row of tableRows) {
    const cohort = String(row.cohort);
    const cohortSize = toSafeInt(row.cohortSize ?? row.cohort_size, 0);
    const period = Math.floor(Number(row.period));
    const retainedUsers = toSafeInt(row.retainedUsers ?? row.retained_users, 0);
    const retentionPct = roundTo(Number(row.retentionPct ?? row.retention_pct ?? 0), 2) || 0;

    if (!byCohort.has(cohort)) {
      byCohort.set(cohort, { cohort, cohortSize, retention: {} });
    }
    const prefix = granularity === 'month' ? 'm' : granularity === 'week' ? 'w' : 'd';
    byCohort.get(cohort).retention[`${prefix}${period}`] = retentionPct;

    if (byPeriodRates.has(period)) {
      byPeriodRates.get(period).push(retentionPct);
      const tot = byPeriodTotals.get(period);
      tot.retained += retainedUsers;
      tot.size += cohortSize;
    }
  }

  const periodSummary = {};
  const prefix = granularity === 'month' ? 'm' : granularity === 'week' ? 'w' : 'd';
  for (const p of periods) {
    const rates = byPeriodRates.get(p) || [];
    const stats = computeMedianIqr(rates);
    const tot = byPeriodTotals.get(p) || { retained: 0, size: 0 };
    periodSummary[`${prefix}${p}`] = {
      period: p,
      cohorts: stats.n,
      medianPct: stats.median,
      q1Pct: stats.q1,
      q3Pct: stats.q3,
      iqrPct: stats.iqr,
      weightedRetentionPct: tot.size > 0 ? roundTo((tot.retained / tot.size) * 100, 2) : 0,
    };
  }

  const cohorts = [...byCohort.values()].sort((a, b) => a.cohort.localeCompare(b.cohort));
  return { cohorts, periodSummary };
}

function runCohort(params = {}, opts = {}) {
  const input = isPlainObject(params) ? params : {};
  const options = isPlainObject(opts) ? opts : {};
  const cwd = path.resolve(options.cwd || process.cwd());
  const enclave = Boolean(options.enclave || input.enclave);

  // If caller supplied custom SQL (e.g., to test SQL guard or run an enclave-checked query), validate fail-closed first!
  if (typeof input.sql === 'string' && input.sql.trim()) {
    validateDuckDbSql(input.sql, { enclave, cwd });
  }

  // Enclave input path URI check before touching filesystem
  if (enclave && typeof input.inputPath === 'string' && REMOTE_URI_RE.test(input.inputPath)) {
    const err = new Error('Enclave mode blocked remote URI in --input');
    err.code = 'E_ENCLAVE_NETWORK';
    throw err;
  }

  const rawGran = String(input.granularity || 'day').trim().toLowerCase();
  const granularity = rawGran === 'week' || rawGran === 'month' ? rawGran : 'day';
  const periods = parsePeriodsList(input.periods, granularity);

  let rawData = input.rows;
  if (!rawData && input.inputPath) {
    rawData = readInputDatasetFile(input.inputPath, cwd).data;
  }
  const normalizedRows = normalizeCohortInputRows(rawData);
  if (normalizedRows.length === 0) {
    throw new Error('cohort requires at least 1 valid row with (user_id, signup_date, event_date)');
  }

  let engineUsed = 'pure-js-fallback';
  let fallbackReason = null;
  let tableRows = null;
  let totalUsers = 0;

  // Attempt local DuckDB CLI unless --pure-js / --local-only fallback requested
  const forcePureJs = Boolean(input.pureJs || options.pureJs);
  const duckdbBin = !forcePureJs
    ? typeof options.duckdbBin === 'string' && options.duckdbBin.trim()
      ? options.duckdbBin.trim()
      : findExecutableOnPath('duckdb', options.env || process.env)
    : null;

  if (duckdbBin) {
    // Write a normalized temporary CSV inside `.local/` (atomic, O_NOFOLLOW) so DuckDB always sees canonical columns.
    const tmpCsvName = `.cohort-in-${process.pid}-${crypto.randomBytes(4).toString('hex')}.csv`;
    const tmpCsvLines = ['user_id,signup_date,event_date'];
    for (const r of normalizedRows) {
      tmpCsvLines.push(`${escapeCsvCell(r.userId)},${r.signup.dateStr},${r.event.dateStr}`);
    }
    const staged = writeContainedArtifact(
      path.join(DEFAULT_LOCAL_DIR, tmpCsvName),
      `${tmpCsvLines.join('\n')}\n`,
      cwd,
      tmpCsvName
    );
    try {
      const sql =
        typeof input.sql === 'string' && input.sql.trim()
          ? input.sql
          : buildCohortDuckDbSql(staged.absPath, granularity, periods);
      const ddbRes = runDuckDbReadOnlyJson(sql, {
        cwd,
        enclave,
        env: options.env || process.env,
        duckdbBin,
        timeoutMs: options.timeoutMs,
        spawnFn: options.spawnFn,
      });
      if (ddbRes.ok && Array.isArray(ddbRes.rows) && ddbRes.rows.length > 0) {
        tableRows = ddbRes.rows.map((r) => ({
          cohort: String(r.cohort),
          cohortSize: toSafeInt(r.cohortSize ?? r.cohort_size, 0),
          period: Math.floor(Number(r.period)),
          retainedUsers: toSafeInt(r.retainedUsers ?? r.retained_users, 0),
          retentionPct: roundTo(Number(r.retentionPct ?? r.retention_pct ?? 0), 2) || 0,
        }));
        const uniqueUsers = new Set(normalizedRows.map((r) => r.userId));
        totalUsers = uniqueUsers.size;
        engineUsed = 'duckdb';
      } else {
        fallbackReason = ddbRes.error || 'duckdb-empty-result';
      }
    } finally {
      try {
        const st = fs.lstatSync(staged.absPath);
        if (!st.isSymbolicLink() && st.isFile()) fs.unlinkSync(staged.absPath);
      } catch {
        // Best-effort cleanup of temp input CSV
      }
    }
  } else if (!forcePureJs) {
    fallbackReason = 'duckdb-not-found';
  }

  if (!tableRows) {
    const pure = computeCohortPureJs(normalizedRows, granularity, periods);
    tableRows = pure.tableRows;
    totalUsers = pure.totalUsers;
    engineUsed = 'pure-js-fallback';
  }

  // Always write full cohort retention CSV to `.local/` (or contained `--out`).
  const csvOutLines = ['cohort,cohort_size,period,retained_users,retention_pct'];
  for (const r of tableRows) {
    csvOutLines.push(
      [r.cohort, r.cohortSize, r.period, r.retainedUsers, r.retentionPct].map(escapeCsvCell).join(',')
    );
  }
  const defaultOutName = `cohort-retention-${sha256Short(`${granularity}:${periods.join(',')}:${normalizedRows.length}`)}.csv`;
  const written = writeContainedArtifact(input.outPath, `${csvOutLines.join('\n')}\n`, cwd, defaultOutName);

  const { cohorts, periodSummary } = summarizeCohortTable(tableRows, periods, granularity);

  return {
    ok: true,
    command: 'cohort',
    engine: engineUsed,
    ...(fallbackReason ? { fallbackReason } : {}),
    enclave,
    granularity,
    periods,
    totalRows: normalizedRows.length,
    totalUsers,
    cohortCount: cohorts.length,
    artifactPath: written.relPath,
    artifactBytes: written.bytes,
    periodSummary,
    cohorts,
    gate: 'PASS',
  };
}

// ---------------------------------------------------------------------------
// Subcommand 4: cogs (LLM + Cloud COGS Waterfall, .ai-audit/ RO, Crew SQLite RO)
// ---------------------------------------------------------------------------

/**
 * Strictly read-only inspection of `.ai-audit/` (`annotations.jsonl` via `readVibesPrismMetrics`
 * plus optional per-row model/token extraction and `manifest.json` summary).
 * NEVER writes, creates, modifies, or deletes anything under `.ai-audit/`.
 */
function readAiAuditReadOnly(cwd) {
  const resolvedRoot = path.resolve(cwd || process.cwd());
  const vibes = readVibesPrismMetrics(resolvedRoot);
  const aiAuditDir = path.join(resolvedRoot, '.ai-audit');

  const manifestSummary = {
    present: false,
    readOnly: true,
    standard: null,
    version: null,
    entryCount: 0,
  };
  const annotationModelEntries = [];

  try {
    const dirSt = assertNotSymlinkIfExists(aiAuditDir, '.ai-audit directory');
    if (!dirSt || !dirSt.isDirectory()) {
      return { vibes, manifest: manifestSummary, annotationModelEntries };
    }
  } catch {
    return { vibes, manifest: manifestSummary, annotationModelEntries };
  }

  // Read-only parse of `.ai-audit/manifest.json`
  const manifestPath = path.join(aiAuditDir, 'manifest.json');
  try {
    const st = assertNotSymlinkIfExists(manifestPath, '.ai-audit/manifest.json');
    if (st && st.isFile()) {
      const parsed = readJsonObjectBounded(manifestPath, MAX_MANIFEST_BYTES, '.ai-audit/manifest.json');
      manifestSummary.present = true;
      manifestSummary.standard = typeof parsed.standard === 'string' ? sanitizeText(parsed.standard, 48) : null;
      manifestSummary.version =
        parsed.version !== undefined && parsed.version !== null ? sanitizeText(String(parsed.version), 32) : null;
      manifestSummary.entryCount = Array.isArray(parsed.entries)
        ? parsed.entries.length
        : isPlainObject(parsed.entries)
          ? Object.keys(parsed.entries).length
          : 0;
    }
  } catch {
    // Graceful read-only fallback
  }

  // Read-only extraction of any structured per-model token waterfalls in `.ai-audit/annotations.jsonl`
  const annotationsPath = path.join(aiAuditDir, 'annotations.jsonl');
  try {
    const st = assertNotSymlinkIfExists(annotationsPath, '.ai-audit/annotations.jsonl');
    if (st && st.isFile()) {
      const raw = readRegularFileBounded(annotationsPath, MAX_MANIFEST_BYTES, '.ai-audit/annotations.jsonl');
      for (const line of raw.split(/\r?\n/)) {
        const trimmed = line.trim();
        if (!trimmed.startsWith('{')) continue;
        try {
          const rec = JSON.parse(trimmed);
          if (!isPlainObject(rec)) continue;
          const hasWaterfall =
            rec.freshInput !== undefined ||
            rec.fresh_input !== undefined ||
            rec.input_tokens !== undefined ||
            rec.inputTokens !== undefined ||
            rec.cacheRead !== undefined ||
            rec.cache_read_input_tokens !== undefined ||
            rec.output_tokens !== undefined ||
            rec.outputTokens !== undefined ||
            rec.localControlPlaneTokens !== undefined ||
            rec.local_control_plane_tokens !== undefined;
          if (hasWaterfall) {
            annotationModelEntries.push(rec);
          }
        } catch {
          // Skip malformed JSONL line
        }
      }
    }
  } catch {
    // Graceful read-only fallback
  }

  return { vibes, manifest: manifestSummary, annotationModelEntries };
}

function findCrewSqliteDbPath(explicitPath, opts = {}) {
  if (typeof explicitPath === 'string' && explicitPath.trim()) {
    const candidate = path.resolve(explicitPath.trim());
    assertNoAncestorSymlinks(candidate, 'crew sqlite database');
    const st = assertNotSymlinkIfExists(candidate, 'crew sqlite database');
    if (!st || !st.isFile()) {
      throw new Error(`Crew SQLite database not found or not a regular file: ${path.basename(candidate)}`);
    }
    return candidate;
  }

  const crewConfigDir = opts.crewConfigDir
    ? path.resolve(String(opts.crewConfigDir))
    : resolveCrewConfigDir(opts.env || process.env);

  for (const name of STANDARD_CREW_SQLITE_NAMES) {
    const candidate = path.join(crewConfigDir, name);
    try {
      assertNoAncestorSymlinks(candidate, `crew sqlite (${name})`);
      const st = assertNotSymlinkIfExists(candidate, `crew sqlite (${name})`);
      if (st && st.isFile()) return candidate;
    } catch {
      // Skip symlinks or unreadable candidates
    }
  }
  return null;
}

/**
 * Strictly read-only query of Crew's optional SQLite ledger under `$CREW_CONFIG_DIR`.
 * Tries DuckDB read-only SQLite attach first (offline-only, no extension download),
 * then falls back to `sqlite3 -readonly -json` (`shell: false`, scrubbed env).
 */
function readCrewSqliteReadOnly(explicitPath, opts = {}) {
  const empty = {
    present: false,
    readOnly: true,
    reader: 'none',
    table: null,
    rowCount: 0,
    usageEntries: [],
    totalSpendUsd: 0,
    localControlPlaneTokens: 0,
    estimatedHarnessTokensSaved: 0,
  };

  let dbPath;
  try {
    dbPath = findCrewSqliteDbPath(explicitPath, opts);
  } catch (err) {
    if (explicitPath) throw err;
    return empty;
  }
  if (!dbPath) return empty;

  const effectiveEnv = opts.env && typeof opts.env === 'object' ? opts.env : process.env;
  const cwd = path.resolve(opts.cwd || process.cwd());
  const enclave = opts.enclave === true;

  const normalizeSqliteRows = (rows, tableName, reader) => {
    const usageEntries = [];
    let totalSpendUsd = 0;
    let localTokens = 0;
    let savedTokens = 0;

    for (const r of rows) {
      if (!isPlainObject(r)) continue;
      const model = r.model ?? r.model_id ?? r.modelId;
      const freshInput = toNonNegativeFinite(r.fresh_input ?? r.freshInput ?? r.input_tokens ?? r.inputTokens, 0);
      const cacheRead = toNonNegativeFinite(r.cache_read ?? r.cacheRead ?? r.cache_read_tokens ?? r.cache_read_input_tokens, 0);
      const cacheWrite = toNonNegativeFinite(r.cache_write ?? r.cacheWrite ?? r.cache_write_tokens ?? r.cache_creation_input_tokens, 0);
      const output = toNonNegativeFinite(r.output ?? r.output_tokens ?? r.outputTokens, 0);
      const reasoning = toNonNegativeFinite(r.reasoning ?? r.reasoning_tokens ?? r.reasoningTokens, 0);
      const retryTokens = toNonNegativeFinite(r.retry_tokens ?? r.retryTokens, 0);
      const localTok = toNonNegativeFinite(r.local_control_plane_tokens ?? r.localControlPlaneTokens ?? r.local_tokens, 0);
      const savedTok = toNonNegativeFinite(r.estimated_harness_tokens_saved ?? r.estimatedHarnessTokensSaved ?? r.tokens_saved, 0);
      const costUsd = toNonNegativeFinite(r.cost_usd ?? r.costUsd, 0);

      totalSpendUsd += costUsd;
      localTokens += localTok;
      savedTokens += savedTok;

      if (freshInput + cacheRead + cacheWrite + output + reasoning + retryTokens + localTok > 0) {
        usageEntries.push({
          model: typeof model === 'string' && model.trim() ? model.trim() : 'tier:frontier',
          freshInput,
          cacheRead,
          cacheWrite,
          output,
          reasoning,
          ...(retryTokens > 0 ? { retryTokens } : {}),
          ...(localTok > 0 ? { localControlPlaneTokens: localTok } : {}),
        });
      }
    }

    return {
      present: true,
      readOnly: true,
      reader,
      table: tableName,
      rowCount: rows.length,
      usageEntries,
      totalSpendUsd: roundTo(totalSpendUsd, 6) || 0,
      localControlPlaneTokens: Math.floor(localTokens),
      estimatedHarnessTokensSaved: Math.floor(savedTokens),
    };
  };

  const preferredTables = ['llm_usage', 'token_usage', 'usage', 'telemetry', 'ledger', 'runs', 'events'];

  // 1. Try DuckDB read-only SQLite attach (offline only — never downloads extensions)
  const duckdbBin = findExecutableOnPath('duckdb', effectiveEnv);
  if (duckdbBin) {
    const safeDb = escapeSqlLiteral(dbPath);
    const listSql = `ATTACH '${safeDb}' AS crew_ro (TYPE sqlite, READ_ONLY); SELECT name FROM crew_ro.sqlite_master WHERE type='table' LIMIT 64;`;
    const listRes = runDuckDbReadOnlyJson(listSql, {
      cwd,
      enclave,
      env: effectiveEnv,
      duckdbBin,
      timeoutMs: opts.timeoutMs,
      spawnFn: opts.spawnFn,
    });
    if (listRes.ok && Array.isArray(listRes.rows) && listRes.rows.length > 0) {
      const tableNames = listRes.rows.map((r) => String(r.name || '')).filter((n) => /^[A-Za-z0-9_]+$/.test(n));
      const targetTable = preferredTables.find((t) => tableNames.includes(t)) || tableNames[0];
      if (targetTable) {
        const querySql = `ATTACH '${safeDb}' AS crew_ro (TYPE sqlite, READ_ONLY); SELECT * FROM crew_ro."${targetTable}" LIMIT 5000;`;
        const dataRes = runDuckDbReadOnlyJson(querySql, {
          cwd,
          enclave,
          env: effectiveEnv,
          duckdbBin,
          timeoutMs: opts.timeoutMs,
          spawnFn: opts.spawnFn,
        });
        if (dataRes.ok && Array.isArray(dataRes.rows)) {
          return normalizeSqliteRows(dataRes.rows, targetTable, 'duckdb-sqlite-ro');
        }
      }
    }
  }

  // 2. Fallback to system `sqlite3 -readonly -json` (100% read-only, offline, zero deps)
  const sqlite3Bin = findExecutableOnPath('sqlite3', effectiveEnv);
  if (sqlite3Bin) {
    const tablesRes = execToolSafe(
      sqlite3Bin,
      ['-readonly', '-json', dbPath, "SELECT name FROM sqlite_master WHERE type='table' LIMIT 64;"],
      { env: effectiveEnv, cwd, timeoutMs: opts.timeoutMs, spawnFn: opts.spawnFn }
    );
    if (tablesRes.ok && tablesRes.stdout.trim()) {
      try {
        const tblRows = JSON.parse(tablesRes.stdout.trim());
        const tableNames = Array.isArray(tblRows)
          ? tblRows.map((r) => String(r.name || '')).filter((n) => /^[A-Za-z0-9_]+$/.test(n))
          : [];
        const targetTable = preferredTables.find((t) => tableNames.includes(t)) || tableNames[0];
        if (targetTable) {
          const dataRes = execToolSafe(
            sqlite3Bin,
            ['-readonly', '-json', dbPath, `SELECT * FROM "${targetTable}" LIMIT 5000;`],
            { env: effectiveEnv, cwd, timeoutMs: opts.timeoutMs, spawnFn: opts.spawnFn }
          );
          if (dataRes.ok) {
            const rows = dataRes.stdout.trim() ? JSON.parse(dataRes.stdout.trim()) : [];
            if (Array.isArray(rows)) {
              return normalizeSqliteRows(rows, targetTable, 'sqlite3-ro');
            }
          }
        }
      } catch {
        // Fall through to bounded presence report
      }
    }
  }

  return { ...empty, present: true, reader: 'unavailable-readonly' };
}

function runCogs(params = {}, opts = {}) {
  const input = isPlainObject(params) ? params : {};
  const options = isPlainObject(opts) ? opts : {};
  const cwd = path.resolve(options.cwd || process.cwd());
  const enclave = Boolean(options.enclave || input.enclave);
  const effectiveEnv = options.env && typeof options.env === 'object' ? options.env : process.env;

  let filePayload = {};
  if (input.inputPath) {
    const loaded = readInputDatasetFile(input.inputPath, cwd);
    filePayload = isPlainObject(loaded.data) ? loaded.data : Array.isArray(loaded.data) ? { usage: loaded.data } : {};
  }

  // Merge CLI overrides onto filePayload
  const merged = Object.assign({}, filePayload, input);

  // Load offline pricing catalogs (fail-closed on tampered SHA-256 or symlink escape!)
  const pricingOpts = {
    crewConfigDir: options.crewConfigDir || merged.crewConfigDir,
    env: effectiveEnv,
    enclave,
    delegateToCrew: merged.delegateToCrew === true,
    requireChecksum: merged.requireChecksum === true,
    spawnFn: options.spawnFn,
  };
  const modelCatalog = loadModelPricingCatalog(pricingOpts);
  const cloudCatalog = loadCloudPricingCatalog(pricingOpts);

  // Read `.ai-audit/` strictly read-only (unless disabled explicitly via readAiAudit: false)
  const aiAudit = merged.readAiAudit === false ? null : readAiAuditReadOnly(cwd);

  // Read optional Crew SQLite ledger strictly read-only
  const crewSqlite =
    merged.readCrewSqlite === false
      ? { present: false, readOnly: true, reader: 'skipped', rowCount: 0, usageEntries: [], totalSpendUsd: 0, localControlPlaneTokens: 0, estimatedHarnessTokensSaved: 0 }
      : readCrewSqliteReadOnly(merged.crewDbPath || merged.crewSqlitePath || null, {
          cwd,
          enclave,
          env: effectiveEnv,
          crewConfigDir: options.crewConfigDir || merged.crewConfigDir,
          timeoutMs: options.timeoutMs,
          spawnFn: options.spawnFn,
        });

  // Collect all LLM token usage records
  const usageRecords = [];
  if (Array.isArray(merged.usage)) {
    for (const u of merged.usage) {
      if (isPlainObject(u)) usageRecords.push(u);
    }
  } else if (Array.isArray(merged.runs)) {
    for (const u of merged.runs) {
      if (isPlainObject(u)) usageRecords.push(u);
    }
  } else if (Array.isArray(merged.models)) {
    for (const u of merged.models) {
      if (isPlainObject(u)) usageRecords.push(u);
    }
  }

  // Inline single-model waterfall fields
  const hasInlineTokens =
    merged.freshInput !== undefined ||
    merged.cacheRead !== undefined ||
    merged.cacheWrite !== undefined ||
    merged.output !== undefined ||
    merged.reasoning !== undefined ||
    merged.retryTokens !== undefined ||
    merged.retries !== undefined;

  if (hasInlineTokens) {
    usageRecords.push({
      model: merged.model || 'tier:frontier',
      freshInput: toNonNegativeFinite(merged.freshInput, 0),
      cacheRead: toNonNegativeFinite(merged.cacheRead, 0),
      cacheWrite: toNonNegativeFinite(merged.cacheWrite, 0),
      output: toNonNegativeFinite(merged.output, 0),
      reasoning: toNonNegativeFinite(merged.reasoning, 0),
      ...(merged.retries !== undefined ? { retries: merged.retries } : {}),
      ...(merged.retryTokens !== undefined ? { retryTokens: merged.retryTokens } : {}),
      ...(merged.retryMultiplier !== undefined ? { retryMultiplier: merged.retryMultiplier } : {}),
      ...(merged.retryAttempts !== undefined ? { retryAttempts: merged.retryAttempts } : {}),
      ...(merged.retryWaterfall !== undefined ? { retryWaterfall: merged.retryWaterfall } : {}),
      ...(merged.localControlPlaneTokens !== undefined ? { localControlPlaneTokens: merged.localControlPlaneTokens } : {}),
    });
  }

  // Merge read-only `.ai-audit/` and Crew SQLite entries when no explicit usage list overrode them (or if includeSources is true)
  if (usageRecords.length === 0 || merged.includeWorkspaceSources === true) {
    if (aiAudit && aiAudit.annotationModelEntries.length > 0) {
      usageRecords.push(...aiAudit.annotationModelEntries);
    }
    if (crewSqlite && crewSqlite.usageEntries.length > 0) {
      usageRecords.push(...crewSqlite.usageEntries);
    }
  }

  // Price each usage record through `engine/pricing-store.js` (`priceTokenWaterfall`)
  const pricedModels = [];
  const tokenTotals = {
    freshInput: 0,
    cacheRead: 0,
    cacheWrite: 0,
    output: 0,
    reasoning: 0,
    retryTokens: 0,
    billableTokens: 0,
    localControlPlaneTokens: 0,
    totalTokens: 0,
  };
  const costTotals = {
    freshInput: 0,
    cacheRead: 0,
    cacheWrite: 0,
    output: 0,
    reasoning: 0,
    retries: 0,
    localControlPlane: 0,
    totalLlmCostUsd: 0,
  };
  let wastedCacheWriteUsd = 0;
  let cacheWriteSurchargeWasteUsd = 0;
  let excessCacheWriteTokens = 0;
  let retryAmplificationCostUsd = 0;
  let cacheWriteExceedsReadCount = 0;
  const pricingSourcesSeen = new Set();

  for (const rec of usageRecords) {
    const priced = priceTokenWaterfall(rec, modelCatalog);
    pricingSourcesSeen.add(priced.pricingSource);
    pricedModels.push({
      model: priced.model,
      provider: priced.provider,
      tier: priced.tier,
      isLocal: priced.isLocal,
      pricingSource: priced.pricingSource,
      billableTokens: priced.tokens.billableTokens,
      localControlPlaneTokens: priced.tokens.localControlPlaneTokens,
      totalCostUsd: priced.totalCostUsd,
      cacheHitRatePct: priced.diagnostics.cacheHitRatePct,
      wastedCacheWriteUsd: priced.diagnostics.wastedCacheWriteUsd,
      retryAmplificationCostUsd: priced.diagnostics.retryAmplificationCostUsd,
    });

    tokenTotals.freshInput += priced.tokens.freshInput;
    tokenTotals.cacheRead += priced.tokens.cacheRead;
    tokenTotals.cacheWrite += priced.tokens.cacheWrite;
    tokenTotals.output += priced.tokens.output;
    tokenTotals.reasoning += priced.tokens.reasoning;
    tokenTotals.retryTokens += priced.tokens.retryTokens;
    tokenTotals.billableTokens += priced.tokens.billableTokens;
    tokenTotals.localControlPlaneTokens += priced.tokens.localControlPlaneTokens;
    tokenTotals.totalTokens += priced.tokens.totalTokens;

    costTotals.freshInput = roundTo(costTotals.freshInput + priced.costsUsd.freshInput, 6);
    costTotals.cacheRead = roundTo(costTotals.cacheRead + priced.costsUsd.cacheRead, 6);
    costTotals.cacheWrite = roundTo(costTotals.cacheWrite + priced.costsUsd.cacheWrite, 6);
    costTotals.output = roundTo(costTotals.output + priced.costsUsd.output, 6);
    costTotals.reasoning = roundTo(costTotals.reasoning + priced.costsUsd.reasoning, 6);
    costTotals.retries = roundTo(costTotals.retries + priced.costsUsd.retries, 6);
    costTotals.totalLlmCostUsd = roundTo(costTotals.totalLlmCostUsd + priced.totalCostUsd, 6);

    wastedCacheWriteUsd = roundTo(wastedCacheWriteUsd + priced.diagnostics.wastedCacheWriteUsd, 6);
    cacheWriteSurchargeWasteUsd = roundTo(
      cacheWriteSurchargeWasteUsd + priced.diagnostics.cacheWriteSurchargeWasteUsd,
      6
    );
    excessCacheWriteTokens += priced.diagnostics.excessCacheWriteTokens;
    retryAmplificationCostUsd = roundTo(
      retryAmplificationCostUsd + priced.diagnostics.retryAmplificationCostUsd,
      6
    );
    if (priced.diagnostics.cacheWriteExceedsRead) cacheWriteExceedsReadCount += 1;
  }

  // Add top-level explicit localControlPlaneTokens if not already embedded in inline usage record
  const extraLocalTokens = !hasInlineTokens
    ? toSafeInt(merged.localControlPlaneTokens ?? merged.localTokens, 0)
    : 0;
  const sqliteLocalTokens = usageRecords.length === 0 ? crewSqlite.localControlPlaneTokens : 0;
  tokenTotals.localControlPlaneTokens += extraLocalTokens + sqliteLocalTokens;
  tokenTotals.totalTokens = tokenTotals.billableTokens + tokenTotals.localControlPlaneTokens;

  // If no structured token rows were provided, incorporate read-only `.ai-audit/` PRISM totals
  let llmCostTotal = costTotals.totalLlmCostUsd;
  if (pricedModels.length === 0 && aiAudit && aiAudit.vibes.present) {
    llmCostTotal = roundTo(aiAudit.vibes.cost_usd || 0, 6);
    tokenTotals.billableTokens = toSafeInt(aiAudit.vibes.tokens_total, 0);
    tokenTotals.totalTokens = tokenTotals.billableTokens + tokenTotals.localControlPlaneTokens;
  }

  // Cloud COGS via `engine/pricing-store.js` (`priceCloudUsage`) or explicit `cloudCogsPerUnitUsd`
  const cloudUsageInput = merged.cloudUsage || merged.cloud || null;
  const cloudPriced = cloudUsageInput ? priceCloudUsage(cloudUsageInput, cloudCatalog) : null;
  const units = Math.max(1, toFiniteNumber(merged.units ?? merged.ships, 1));
  const explicitCloudPerUnit = toFiniteNumber(merged.cloudCogsPerUnitUsd, null);
  const totalCloudCostUsd =
    cloudPriced !== null
      ? cloudPriced.totalCloudCostUsd
      : explicitCloudPerUnit !== null
        ? roundTo(explicitCloudPerUnit * units, 6)
        : toNonNegativeFinite(merged.cloudCostUsd, 0);

  const llmCogsPerUnitUsd = roundTo(llmCostTotal / units, 6);
  const cloudCogsPerUnitUsd =
    explicitCloudPerUnit !== null && cloudPriced === null
      ? roundTo(explicitCloudPerUnit, 6)
      : roundTo(totalCloudCostUsd / units, 6);
  const totalSpendUsd = roundTo(llmCostTotal + totalCloudCostUsd, 6);

  const shipsRaw = toFiniteNumber(merged.ships ?? merged.verifiedShips, null);
  const verifiedShips =
    shipsRaw !== null && shipsRaw > 0
      ? shipsRaw
      : aiAudit && aiAudit.vibes.verified > 0
        ? aiAudit.vibes.verified
        : units;
  const costPerVerifiedShipUsd = verifiedShips > 0 ? roundTo(totalSpendUsd / verifiedShips, 6) : null;

  const estimatedHarnessTokensSaved = toSafeInt(
    merged.estimatedHarnessTokensSaved ?? merged.savedTokens ?? crewSqlite.estimatedHarnessTokensSaved,
    0
  );
  const revenuePerUnitUsd = toNonNegativeFinite(merged.revenuePerUnitUsd ?? merged.revenue, 0);
  const marginFloorPct = toFiniteNumber(merged.marginFloorPct ?? merged.marginFloor, 70);
  const verifiedValueTotal = toNonNegativeFinite(
    merged.verifiedValueTotal ?? merged.verifiedValue ?? (aiAudit && aiAudit.vibes.verified ? aiAudit.vibes.verified : 0),
    0
  );

  // Compose hooks/ledger.js `evaluateUnitEconomics`
  const unitEconomics = evaluateUnitEconomics({
    revenuePerUnitUsd,
    llmCogsPerUnitUsd,
    cloudCogsPerUnitUsd,
    marginFloorPct,
    verifiedValueTotal,
    totalSpendUsd,
    totalTokens: tokenTotals.billableTokens,
    localControlPlaneTokens: tokenTotals.localControlPlaneTokens,
    estimatedHarnessTokensSaved,
    frontierUsdPerMillionTokens:
      merged.frontierUsdPerMillionTokens !== undefined ? merged.frontierUsdPerMillionTokens : null,
    crossFamilyDefectsCaught:
      merged.crossFamilyDefectsCaught !== undefined ? merged.crossFamilyDefectsCaught : null,
    totalReviewDefects: merged.totalReviewDefects !== undefined ? merged.totalReviewDefects : null,
    crossFamilyDefectCatchRate:
      merged.crossFamilyDefectCatchRate !== undefined ? merged.crossFamilyDefectCatchRate : null,
    watchdogReslices: toSafeInt(merged.watchdogReslices, 0),
    reviewLoopRounds: Array.isArray(merged.reviewLoopRounds) ? merged.reviewLoopRounds : null,
    reviewLoopRoundsMax: merged.reviewLoopRoundsMax !== undefined ? merged.reviewLoopRoundsMax : null,
    reviewLoopEscalations: toSafeInt(merged.reviewLoopEscalations, 0),
    totalThreads: toSafeInt(merged.totalThreads, 0),
  });

  const totalInputTokens = tokenTotals.freshInput + tokenTotals.cacheRead + tokenTotals.cacheWrite;
  const cacheHitRatePct = totalInputTokens > 0 ? roundTo((tokenTotals.cacheRead / totalInputTokens) * 100, 2) : 0;
  const cacheWriteExceedsRead = tokenTotals.cacheWrite > tokenTotals.cacheRead || cacheWriteExceedsReadCount > 0;
  const totalBleedUsd = roundTo(wastedCacheWriteUsd + retryAmplificationCostUsd, 6);

  const bleedFlags = [];
  if (wastedCacheWriteUsd > 0) {
    bleedFlags.push(`cache-write-exceeds-read ($${wastedCacheWriteUsd} wasted)`);
  }
  if (retryAmplificationCostUsd > 0) {
    bleedFlags.push(`retry-amplification ($${retryAmplificationCostUsd} extra)`);
  }
  if (revenuePerUnitUsd > 0 && !unitEconomics.marginPositive) {
    bleedFlags.push(`gross-margin-below-floor (${unitEconomics.grossMarginPct}% < ${marginFloorPct}%)`);
  }
  if (!unitEconomics.invLlm07Compliant) {
    bleedFlags.push(`inv-llm-07-breach (reviewLoopRoundsMax=${unitEconomics.reviewLoopRoundsMax} > 3)`);
  }

  let gate = 'PASS';
  if ((revenuePerUnitUsd > 0 && !unitEconomics.marginPositive) || !unitEconomics.invLlm07Compliant) {
    gate = 'PUSHBACK';
  }

  // Write detailed breakdown artifact to `.local/` if `--out` requested or > 12 rows
  let artifactPath = null;
  if (input.outPath || pricedModels.length > 12 || (cloudPriced && cloudPriced.lineItems.length > 12)) {
    const detailDoc = {
      pricingSources: {
        model: modelCatalog.pricingSource,
        cloud: cloudCatalog.pricingSource,
      },
      waterfall: { tokens: tokenTotals, costsUsd: costTotals },
      byModel: pricedModels,
      cloud: cloudPriced,
      unitEconomics,
    };
    const defaultName = `cogs-breakdown-${sha256Short(`${totalSpendUsd}:${tokenTotals.totalTokens}:${pricedModels.length}`)}.json`;
    const written = writeContainedArtifact(
      input.outPath,
      `${JSON.stringify(scrubValue(detailDoc), null, 2)}\n`,
      cwd,
      defaultName
    );
    artifactPath = written.relPath;
  }

  return {
    ok: true,
    command: 'cogs',
    enclave,
    pricing: {
      modelPricingSource: modelCatalog.pricingSource,
      modelDatasetVersion: modelCatalog.version || null,
      modelSha256Verified: Boolean(modelCatalog.sha256Verified),
      cloudPricingSource: cloudCatalog.pricingSource,
      cloudDatasetVersion: cloudCatalog.version || null,
      cloudSha256Verified: Boolean(cloudCatalog.sha256Verified),
      sourcesUsed: [...pricingSourcesSeen],
    },
    waterfall: {
      tokens: tokenTotals,
      costsUsd: {
        ...costTotals,
        cloud: totalCloudCostUsd,
        totalSpendUsd,
      },
      costPerVerifiedShipUsd,
      verifiedShips,
    },
    diagnostics: {
      cacheHitRatePct,
      cacheWriteExceedsRead,
      excessCacheWriteTokens,
      wastedCacheWriteUsd,
      cacheWriteSurchargeWasteUsd,
      retryAmplificationCostUsd,
      totalBleedUsd,
      bleedFlags,
    },
    unitEconomics,
    sources: {
      aiAudit: aiAudit
        ? {
            present: aiAudit.vibes.present || aiAudit.manifest.present,
            readOnly: true,
            annotationEntries: aiAudit.vibes.entries,
            verifiedEntries: aiAudit.vibes.verified,
            tokensTotal: aiAudit.vibes.tokens_total,
            costUsd: aiAudit.vibes.cost_usd,
            manifestPresent: aiAudit.manifest.present,
            manifestEntryCount: aiAudit.manifest.entryCount,
          }
        : { present: false, readOnly: true },
      crewSqlite: {
        present: crewSqlite.present,
        readOnly: true,
        reader: crewSqlite.reader,
        table: crewSqlite.table,
        rowCount: crewSqlite.rowCount,
      },
    },
    byModel: pricedModels,
    ...(cloudPriced ? { cloudByCategory: cloudPriced.byCategory, cloudUnmatchedKeys: cloudPriced.unmatchedKeys } : {}),
    ...(artifactPath ? { artifactPath } : {}),
    gate,
  };
}

// ---------------------------------------------------------------------------
// Subcommand 5: bench-audit (3-Arm Paired crew-bench, INV-LLM-07, DomainCraft)
// ---------------------------------------------------------------------------

const CANONICAL_ARMS = Object.freeze(['native-1shot', 'native-rework', 'crew-unison']);

function normalizeBenchArmName(raw) {
  const s = String(raw == null ? '' : raw).trim().toLowerCase().replace(/[\s_]+/g, '-');
  if (s === 'native-1shot' || s === 'native1shot' || s === 'native-one-shot' || s === 'arm1') return 'native-1shot';
  if (s === 'native-rework' || s === 'nativerework' || s === 'arm2') return 'native-rework';
  if (s === 'crew-unison' || s === 'crewunison' || s === 'crew' || s === 'candidate' || s === 'arm3') {
    return 'crew-unison';
  }
  return null;
}

function extractBenchArms(rawData) {
  const arms = {
    'native-1shot': [],
    'native-rework': [],
    'crew-unison': [],
  };
  if (!isPlainObject(rawData)) return arms;

  // Shape A: { arms: { "native-1shot": [...], "native-rework": [...], "crew-unison": [...] } }
  const armMap = isPlainObject(rawData.arms) ? rawData.arms : rawData;
  let foundMap = false;
  for (const [k, v] of Object.entries(armMap)) {
    const canonical = normalizeBenchArmName(k);
    if (canonical && Array.isArray(v)) {
      arms[canonical].push(...v.filter(isPlainObject));
      foundMap = true;
    }
  }
  if (foundMap) return arms;

  // Shape B & C: { trials: [...] } (either flat with `arm` field, or paired objects containing each arm key)
  const list = Array.isArray(rawData.trials)
    ? rawData.trials
    : Array.isArray(rawData.runs)
      ? rawData.runs
      : [];

  for (const item of list) {
    if (!isPlainObject(item)) continue;
    const explicitArm = normalizeBenchArmName(item.arm ?? item.variant ?? item.mode);
    if (explicitArm) {
      arms[explicitArm].push(item);
      continue;
    }
    for (const [k, v] of Object.entries(item)) {
      const canonical = normalizeBenchArmName(k);
      if (canonical && isPlainObject(v)) {
        arms[canonical].push({ trialId: item.trialId ?? item.id, ...v });
      }
    }
  }
  return arms;
}

function extractTrialMetric(trial, keys, boolAsPctKey = null) {
  for (const k of keys) {
    if (trial[k] !== undefined && trial[k] !== null && trial[k] !== '') {
      const n = Number(trial[k]);
      if (Number.isFinite(n)) return n;
    }
  }
  if (boolAsPctKey && typeof trial[boolAsPctKey] === 'boolean') {
    return trial[boolAsPctKey] ? 100 : 0;
  }
  return null;
}

function summarizeBenchArm(trials) {
  const secVals = [];
  const fpVals = [];
  const costVals = [];
  const tier1Vals = [];
  const digestVals = [];
  const wallVals = [];
  const reviewRounds = [];
  let watchdogReslices = 0;
  let reviewLoopEscalations = 0;

  for (const t of trials) {
    const sec = extractTrialMetric(
      t,
      ['securitySurvivalPct', 'security_survival_pct', 'securityPct'],
      'securityPassed'
    );
    if (sec !== null) secVals.push(sec);

    const fp = extractTrialMetric(
      t,
      ['firstPassShipRatePct', 'first_pass_ship_rate_pct', 'firstPassPct'],
      'firstPassShip'
    );
    if (fp !== null) fpVals.push(fp);

    const cost = extractTrialMetric(t, [
      'costPerVerifiedShipUsd',
      'cost_per_verified_ship_usd',
      'costPerShipUsd',
      'costUsd',
    ]);
    if (cost !== null) costVals.push(cost);

    const tier1 = extractTrialMetric(t, ['tier1ExpressOverheadX', 'tier1_express_overhead_x', 'tier1OverheadX']);
    if (tier1 !== null) tier1Vals.push(tier1);

    const digest = extractTrialMetric(t, ['storeDigestTokens', 'store_digest_tokens', 'digestTokens']);
    if (digest !== null) digestVals.push(digest);

    const wall = extractTrialMetric(t, ['wallClockSec', 'wall_clock_sec', 'durationSec']);
    if (wall !== null) wallVals.push(wall);

    const rounds = extractTrialMetric(t, ['reviewLoopRounds', 'review_loop_rounds', 'reviewLoopRoundsMax']);
    if (rounds !== null) reviewRounds.push(rounds);

    watchdogReslices += toSafeInt(t.watchdogReslices ?? t.watchdog_reslices, 0);
    reviewLoopEscalations += toSafeInt(t.reviewLoopEscalations ?? t.review_loop_escalations, 0);
  }

  return {
    trials: trials.length,
    securitySurvivalPct: {
      ...computeMedianIqr(secVals),
      min: secVals.length > 0 ? roundTo(Math.min(...secVals), 4) : null,
    },
    firstPassShipRatePct: computeMedianIqr(fpVals),
    costPerVerifiedShipUsd: computeMedianIqr(costVals),
    tier1ExpressOverheadX: computeMedianIqr(tier1Vals),
    storeDigestTokens: {
      ...computeMedianIqr(digestVals),
      max: digestVals.length > 0 ? Math.max(...digestVals) : null,
    },
    ...(wallVals.length > 0 ? { wallClockSec: computeMedianIqr(wallVals) } : {}),
    reviewLoopRounds: reviewRounds,
    watchdogReslices,
    reviewLoopEscalations,
  };
}

function runBenchAudit(params = {}, opts = {}) {
  const input = isPlainObject(params) ? params : {};
  const options = isPlainObject(opts) ? opts : {};
  const cwd = path.resolve(options.cwd || process.cwd());

  let rawData = input.data || input;
  if (input.inputPath) {
    rawData = readInputDatasetFile(input.inputPath, cwd).data;
  }
  if (!isPlainObject(rawData)) {
    throw new Error('bench-audit requires a JSON object containing 3-arm paired crew-bench trial runs');
  }

  const arms = extractBenchArms(rawData);
  const armSummaries = {
    'native-1shot': summarizeBenchArm(arms['native-1shot']),
    'native-rework': summarizeBenchArm(arms['native-rework']),
    'crew-unison': summarizeBenchArm(arms['crew-unison']),
  };

  const pairedTrialCount = Math.min(
    arms['native-1shot'].length,
    arms['native-rework'].length,
    arms['crew-unison'].length
  );

  const baselineArm =
    normalizeBenchArmName(input.baselineArm || rawData.baselineArm || 'native-rework') || 'native-rework';
  const baseSummary = armSummaries[baselineArm];
  const altBaseSummary = baselineArm === 'native-rework' ? armSummaries['native-1shot'] : armSummaries['native-rework'];
  const candSummary = armSummaries['crew-unison'];

  const baselineScalar = {
    firstPassShipRatePct:
      baseSummary.firstPassShipRatePct.median !== null
        ? baseSummary.firstPassShipRatePct.median
        : altBaseSummary.firstPassShipRatePct.median,
    costPerVerifiedShipUsd:
      baseSummary.costPerVerifiedShipUsd.median !== null
        ? baseSummary.costPerVerifiedShipUsd.median
        : altBaseSummary.costPerVerifiedShipUsd.median,
  };

  // Fail-closed candidate scalars: min security survival (zero-breach invariant) & max store digest tokens
  const candidateScalar = {
    securitySurvivalPct: candSummary.securitySurvivalPct.min,
    firstPassShipRatePct: candSummary.firstPassShipRatePct.median,
    tier1ExpressOverheadX: candSummary.tier1ExpressOverheadX.median,
    costPerVerifiedShipUsd: candSummary.costPerVerifiedShipUsd.median,
    storeDigestTokens: candSummary.storeDigestTokens.max,
  };

  const crewBenchGate = evaluateCrewBenchGate(baselineScalar, candidateScalar);
  const failures = [...crewBenchGate.failures];

  if (pairedTrialCount < 3) {
    failures.push(`Insufficient paired trials across 3 arms: N=${pairedTrialCount} < 3 required`);
  }

  // Paired trial-by-trial $/Ship delta (crew-unison vs baselineArm)
  const pairedCostDeltasPct = [];
  for (let i = 0; i < pairedTrialCount; i += 1) {
    const bCost = extractTrialMetric(arms[baselineArm][i], [
      'costPerVerifiedShipUsd',
      'cost_per_verified_ship_usd',
      'costPerShipUsd',
      'costUsd',
    ]);
    const cCost = extractTrialMetric(arms['crew-unison'][i], [
      'costPerVerifiedShipUsd',
      'cost_per_verified_ship_usd',
      'costPerShipUsd',
      'costUsd',
    ]);
    if (bCost !== null && bCost > 0 && cCost !== null) {
      pairedCostDeltasPct.push(roundTo(((cCost - bCost) / bCost) * 100, 2));
    }
  }
  const pairedCostDeltaStats = computeMedianIqr(pairedCostDeltasPct);

  // INV-LLM-07 churn audit (reviewLoopRoundsMax <= 3, watchdogReslices, escalations)
  const churnInput = isPlainObject(rawData.churn) ? rawData.churn : {};
  const allRounds = [
    ...candSummary.reviewLoopRounds,
    ...(Array.isArray(churnInput.reviewLoopRounds)
      ? churnInput.reviewLoopRounds.map((v) => Number(v)).filter((v) => Number.isFinite(v) && v >= 0)
      : []),
  ];
  const explicitMaxRounds = toFiniteNumber(
    churnInput.reviewLoopRoundsMax ?? rawData.reviewLoopRoundsMax ?? input.reviewLoopRoundsMax,
    null
  );
  const reviewLoopRoundsStats = computeMedianIqr(allRounds);
  const reviewLoopRoundsMax = Math.max(
    allRounds.length > 0 ? Math.max(...allRounds) : 0,
    explicitMaxRounds !== null ? explicitMaxRounds : 0
  );
  const watchdogReslices =
    candSummary.watchdogReslices + toSafeInt(churnInput.watchdogReslices ?? rawData.watchdogReslices, 0);
  const reviewLoopEscalations =
    candSummary.reviewLoopEscalations +
    toSafeInt(churnInput.reviewLoopEscalations ?? rawData.reviewLoopEscalations, 0);
  const invLlm07Compliant = reviewLoopRoundsMax <= 3;

  if (!invLlm07Compliant) {
    failures.push(`INV-LLM-07 churn cap breached: reviewLoopRoundsMax=${reviewLoopRoundsMax} > 3`);
  }

  // DomainCraft compression / drill-down (<= 40%) & INV-DC-03 stratified audit sampling (1-3%)
  const rawDc = Array.isArray(rawData.domainCraft)
    ? rawData.domainCraft
    : Array.isArray(rawData.domainCraftCompression)
      ? rawData.domainCraftCompression
      : Array.isArray(rawData.compression)
        ? rawData.compression
        : [];
  const compressionResults = rawDc.filter(isPlainObject).map((entry) => evaluateCompression(entry));
  const domainCraftPassed = compressionResults.every((r) => r.passed);
  for (const dc of compressionResults) {
    if (dc.stdoutExceeded) {
      failures.push(`DomainCraft maxStdoutTokens breached for ${dc.tool}: ${dc.tokensEmitted} > ${dc.maxStdoutTokens}`);
    }
    if (dc.overCompressed) {
      failures.push(`DomainCraft over-compressed for ${dc.tool}: drilldownRatePct=${dc.drilldownRatePct}% > 40%`);
    }
    if (!dc.auditSamplingCompliant) {
      failures.push(
        `DomainCraft INV-DC-03 audit sampling failed for ${dc.tool}: ${dc.auditSampleRatePct}% (${dc.auditSamples}/${dc.invocations})`
      );
    }
  }

  const allPassed = failures.length === 0;
  const sparkDelta = Boolean(input.sparkDelta || options.sparkDelta);

  // Write detailed JSON artifact if `--out` requested
  let artifactPath = null;
  if (input.outPath) {
    const written = writeContainedArtifact(
      input.outPath,
      `${JSON.stringify(
        scrubValue({
          baselineArm,
          pairedTrialCount,
          arms: armSummaries,
          crewBenchGate,
          churn: { reviewLoopRoundsStats, reviewLoopRoundsMax, watchdogReslices, reviewLoopEscalations, invLlm07Compliant },
          domainCraft: compressionResults,
          failures,
        }),
        null,
        2
      )}\n`,
      cwd,
      `bench-audit-${sha256Short(`${pairedTrialCount}:${failures.length}`)}.json`
    );
    artifactPath = written.relPath;
  }

  return {
    ok: true,
    command: 'bench-audit',
    passed: allPassed,
    gate: allPassed ? 'PASS' : 'FAIL',
    sparkDelta,
    sparkOutput: sparkDelta && allPassed ? 'NO_CHANGE' : null,
    baselineArm,
    pairedTrialCount,
    requiredPairedTrials: 3,
    arms: {
      'native-1shot': {
        trials: armSummaries['native-1shot'].trials,
        securitySurvivalPct: armSummaries['native-1shot'].securitySurvivalPct,
        firstPassShipRatePct: armSummaries['native-1shot'].firstPassShipRatePct,
        costPerVerifiedShipUsd: armSummaries['native-1shot'].costPerVerifiedShipUsd,
      },
      'native-rework': {
        trials: armSummaries['native-rework'].trials,
        securitySurvivalPct: armSummaries['native-rework'].securitySurvivalPct,
        firstPassShipRatePct: armSummaries['native-rework'].firstPassShipRatePct,
        costPerVerifiedShipUsd: armSummaries['native-rework'].costPerVerifiedShipUsd,
      },
      'crew-unison': {
        trials: armSummaries['crew-unison'].trials,
        securitySurvivalPct: armSummaries['crew-unison'].securitySurvivalPct,
        firstPassShipRatePct: armSummaries['crew-unison'].firstPassShipRatePct,
        costPerVerifiedShipUsd: armSummaries['crew-unison'].costPerVerifiedShipUsd,
        tier1ExpressOverheadX: armSummaries['crew-unison'].tier1ExpressOverheadX,
        storeDigestTokens: armSummaries['crew-unison'].storeDigestTokens,
      },
    },
    pairedCostDeltaPct: pairedCostDeltaStats,
    crewBenchGate: {
      passed: crewBenchGate.passed,
      gateStatus: crewBenchGate.gateStatus,
      deltas: crewBenchGate.deltas,
    },
    churn: {
      reviewLoopRoundsMedian: reviewLoopRoundsStats.median,
      reviewLoopRoundsIqr: reviewLoopRoundsStats.iqr,
      reviewLoopRoundsMax,
      watchdogReslices,
      reviewLoopEscalations,
      invLlm07Compliant,
    },
    domainCraft: {
      evaluated: compressionResults.length,
      passed: domainCraftPassed,
      results: compressionResults,
    },
    failures,
    ...(artifactPath ? { artifactPath } : {}),
  };
}

// ---------------------------------------------------------------------------
// CLI Argument Parser & Entrypoint
// ---------------------------------------------------------------------------

const BOOLEAN_FLAGS = new Set([
  'help',
  'h',
  'local-only',
  'enclave',
  'pure-js',
  'spark-delta',
  'write-rows',
  'delegate-to-crew',
  'require-checksum',
  'include-workspace-sources',
  'no-ai-audit',
  'no-crew-sqlite',
  'fail-on-gate',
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
        const key = token.slice(2, eqIdx);
        const val = token.slice(eqIdx + 1);
        flags[key] = val;
      } else {
        const key = token.slice(2);
        if (BOOLEAN_FLAGS.has(key)) {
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
    'MeasureUp Deterministic Analytics, Experimentation, Margin & crew-bench Engine',
    '',
    'Usage:',
    '  node engine/stats-margin.js <subcommand> [options]',
    '',
    'Subcommands:',
    '  power-srm    Sample size, lift+95% CI, SRM (p>=0.01), O\'Brien-Fleming (--looks k/K),',
    '               and Crew Foundry ab_power_srm_calc WASM bridge w/ local fallback.',
    '               Flags: --control-n --control-conv --treatment-n --treatment-conv',
    '                      --p0 --mde --alpha --power --split --looks <k>/<K> --local-only',
    '  cuped        CUPED variance reduction from paired (arm, preMetric, postMetric) JSON/CSV.',
    '               Flags: --input <file> | --data-json <json> --alpha --split --out <path>',
    '  cohort       Local cohort retention (Day-1/7/30 + median/IQR) via DuckDB -readonly',
    '               or pure-JS fallback; writes full CSV to .local/ (or contained --out).',
    '               Flags: --input <file> --granularity day|week|month --periods 1,7,30',
    '                      --out <path> --enclave --pure-js --sql <query>',
    '  cogs         Full LLM + cloud COGS waterfall, cache-write/retry bleed, $0.00 local',
    '               control-plane, $/Ship, gross margin, VV/$, read-only .ai-audit/ & SQLite.',
    '               Flags: --input <file> --model <id> --fresh-input --cache-read --cache-write',
    '                      --output --reasoning --retries --local-tokens --saved-tokens',
    '                      --revenue --margin-floor --ships --verified-value --crew-db <path>',
    '                      --enclave --out <path>',
    '  bench-audit  3-arm paired crew-bench gate evaluator (N>=3), INV-LLM-07 churn,',
    '               DomainCraft compression/INV-DC-03, and --spark-delta NO_CHANGE filter.',
    '               Flags: --input <file> | --data-json <json> --baseline-arm <arm>',
    '                      --spark-delta --out <path>',
    '',
    'Global Invariants:',
    '  - Compact scrubbed JSON (default) or opt-in TOON (--format toon / --toon) stdout',
    '    capped at <= 8192 bytes (8 KiB).',
    '  - Full tables written only to .local/ or contained --out (O_NOFOLLOW).',
    '  - --enclave forbids outbound network I/O and remote DuckDB extensions/URIs.',
  ].join('\n');
}

function parseJsonFlag(raw, flagName) {
  if (raw === undefined || raw === null || raw === '') return undefined;
  try {
    return JSON.parse(String(raw));
  } catch (err) {
    throw new Error(`Invalid JSON for --${flagName}: ${err.message}`);
  }
}

function runCli(argv = process.argv.slice(2), opts = {}) {
  const cwd = path.resolve(opts.cwd || process.cwd());
  const env = opts.env && typeof opts.env === 'object' ? opts.env : process.env;
  const { command, positional, flags } = parseCliArgs(argv);

  if (!command || command === '--help' || command === '-h' || command === 'help' || flags.help) {
    return { exitCode: 0, stdout: `${buildHelpText()}\n`, stderr: '' };
  }

  const commonOpts = {
    cwd,
    env,
    enclave: flags.enclave === true,
    localOnly: flags['local-only'] === true,
    pureJs: flags['pure-js'] === true,
    crewConfigDir: flags['crew-config-dir'] || undefined,
    spawnFn: opts.spawnFn,
  };

  try {
    const outputFormat = resolveCliOutputFormat(flags, 'json');
    let result;
    if (command === 'power-srm') {
      let baseParams = {};
      if (flags.input) {
        const loaded = readInputDatasetFile(flags.input, cwd);
        if (isPlainObject(loaded.data)) baseParams = loaded.data;
      } else if (flags['data-json']) {
        baseParams = parseJsonFlag(flags['data-json'], 'data-json') || {};
      }
      const params = {
        ...baseParams,
        ...(flags['control-n'] !== undefined ? { controlN: flags['control-n'] } : {}),
        ...(flags['control-conv'] !== undefined ? { controlConversions: flags['control-conv'] } : {}),
        ...(flags['treatment-n'] !== undefined ? { treatmentN: flags['treatment-n'] } : {}),
        ...(flags['treatment-conv'] !== undefined ? { treatmentConversions: flags['treatment-conv'] } : {}),
        ...(flags.p0 !== undefined ? { p0: flags.p0 } : {}),
        ...(flags['baseline-rate'] !== undefined ? { baselineRate: flags['baseline-rate'] } : {}),
        ...(flags.mde !== undefined ? { mde: flags.mde } : {}),
        ...(flags['mde-relative'] !== undefined ? { mdeRelative: flags['mde-relative'] } : {}),
        ...(flags.alpha !== undefined ? { alpha: flags.alpha } : {}),
        ...(flags.power !== undefined ? { power: flags.power } : {}),
        ...(flags.split !== undefined ? { split: flags.split } : {}),
        ...(flags['expected-split'] !== undefined ? { expectedSplit: flags['expected-split'] } : {}),
        ...(flags.looks !== undefined ? { looks: flags.looks } : {}),
        ...(flags.look !== undefined ? { look: flags.look } : {}),
        ...(flags['max-looks'] !== undefined ? { maxLooks: flags['max-looks'] } : {}),
      };
      result = runPowerSrm(params, commonOpts);
    } else if (command === 'cuped') {
      const params = {
        inputPath: flags.input || positional[0],
        ...(flags['data-json'] !== undefined ? { data: parseJsonFlag(flags['data-json'], 'data-json') } : {}),
        ...(flags.alpha !== undefined ? { alpha: flags.alpha } : {}),
        ...(flags.split !== undefined ? { split: flags.split } : {}),
        ...(flags.out !== undefined ? { outPath: flags.out } : {}),
        writeRows: flags['write-rows'] === true,
      };
      result = runCuped(params, commonOpts);
    } else if (command === 'cohort') {
      const params = {
        inputPath: flags.input || positional[0],
        ...(flags['data-json'] !== undefined ? { rows: parseJsonFlag(flags['data-json'], 'data-json') } : {}),
        ...(flags.granularity !== undefined ? { granularity: flags.granularity } : {}),
        ...(flags.periods !== undefined ? { periods: flags.periods } : {}),
        ...(flags.out !== undefined ? { outPath: flags.out } : {}),
        ...(flags.sql !== undefined ? { sql: flags.sql } : {}),
        enclave: flags.enclave === true,
        pureJs: flags['pure-js'] === true || flags['local-only'] === true,
      };
      result = runCohort(params, commonOpts);
    } else if (command === 'cogs') {
      const params = {
        ...(flags.input || positional[0] ? { inputPath: flags.input || positional[0] } : {}),
        ...(flags['data-json'] !== undefined ? parseJsonFlag(flags['data-json'], 'data-json') : {}),
        ...(flags.model !== undefined ? { model: flags.model } : {}),
        ...(flags['fresh-input'] !== undefined ? { freshInput: flags['fresh-input'] } : {}),
        ...(flags['cache-read'] !== undefined ? { cacheRead: flags['cache-read'] } : {}),
        ...(flags['cache-write'] !== undefined ? { cacheWrite: flags['cache-write'] } : {}),
        ...(flags.output !== undefined ? { output: flags.output } : {}),
        ...(flags.reasoning !== undefined ? { reasoning: flags.reasoning } : {}),
        ...(flags.retries !== undefined ? { retries: Number(flags.retries) } : {}),
        ...(flags['retry-tokens'] !== undefined ? { retryTokens: Number(flags['retry-tokens']) } : {}),
        ...(flags['retry-multiplier'] !== undefined ? { retryMultiplier: Number(flags['retry-multiplier']) } : {}),
        ...(flags['local-tokens'] !== undefined ? { localControlPlaneTokens: Number(flags['local-tokens']) } : {}),
        ...(flags['saved-tokens'] !== undefined ? { estimatedHarnessTokensSaved: Number(flags['saved-tokens']) } : {}),
        ...(flags['cloud-json'] !== undefined ? { cloudUsage: parseJsonFlag(flags['cloud-json'], 'cloud-json') } : {}),
        ...(flags['cloud-cogs'] !== undefined ? { cloudCogsPerUnitUsd: Number(flags['cloud-cogs']) } : {}),
        ...(flags.revenue !== undefined ? { revenuePerUnitUsd: Number(flags.revenue) } : {}),
        ...(flags['margin-floor'] !== undefined ? { marginFloorPct: Number(flags['margin-floor']) } : {}),
        ...(flags['verified-value'] !== undefined ? { verifiedValueTotal: Number(flags['verified-value']) } : {}),
        ...(flags.ships !== undefined ? { ships: Number(flags.ships) } : {}),
        ...(flags.units !== undefined ? { units: Number(flags.units) } : {}),
        ...(flags['crew-db'] !== undefined ? { crewDbPath: flags['crew-db'] } : {}),
        ...(flags.out !== undefined ? { outPath: flags.out } : {}),
        ...(flags['delegate-to-crew'] === true ? { delegateToCrew: true } : {}),
        ...(flags['require-checksum'] === true ? { requireChecksum: true } : {}),
        ...(flags['include-workspace-sources'] === true ? { includeWorkspaceSources: true } : {}),
        ...(flags['no-ai-audit'] === true ? { readAiAudit: false } : {}),
        ...(flags['no-crew-sqlite'] === true ? { readCrewSqlite: false } : {}),
        enclave: flags.enclave === true,
      };
      result = runCogs(params, commonOpts);
    } else if (command === 'bench-audit') {
      const params = {
        ...(flags.input || positional[0] ? { inputPath: flags.input || positional[0] } : {}),
        ...(flags['data-json'] !== undefined ? { data: parseJsonFlag(flags['data-json'], 'data-json') } : {}),
        ...(flags['baseline-arm'] !== undefined ? { baselineArm: flags['baseline-arm'] } : {}),
        ...(flags.out !== undefined ? { outPath: flags.out } : {}),
        sparkDelta: flags['spark-delta'] === true,
      };
      result = runBenchAudit(params, commonOpts);
      if (result.sparkDelta && result.passed) {
        return { exitCode: 0, stdout: 'NO_CHANGE\n', stderr: '' };
      }
    } else {
      throw new Error(`Unknown subcommand "${command}". Run with --help to see supported subcommands.`);
    }

    // Reserve 1 byte for trailing LF so total stdout byte length is strictly <= 8192 bytes.
    const serialized =
      outputFormat === 'toon'
        ? formatBoundedToon(result, MAX_TOON_OUTPUT_BYTES - 1)
        : formatBoundedJson(result, MAX_STDOUT_JSON_BYTES - 1);
    const stdout = `${serialized}\n`;
    const gateFailed = result && (result.gate === 'FAIL' || result.gate === 'PUSHBACK' || result.passed === false);
    const exitCode = flags['fail-on-gate'] === true && gateFailed ? 2 : 0;
    return { exitCode, stdout, stderr: '' };
  } catch (err) {
    const errPayload = {
      ok: false,
      command: sanitizeText(String(command || 'unknown'), 64) || 'unknown',
      code: (err && err.code) || 'E_STATS_MARGIN',
      error: sanitizeText(err && err.message ? err.message : String(err), 320) || 'Engine error',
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
  MAX_STDOUT_JSON_BYTES,
  DEFAULT_LOCAL_DIR,
  CANONICAL_ARMS,
  parseCsv,
  validateDuckDbSql,
  resolveContainedOutputPath,
  writeContainedArtifact,
  scrubValue,
  formatBoundedJson,
  formatBoundedToon,
  parseLooksSpec,
  computeObrienFlemingSchedule,
  computeObrienFlemingBoundary,
  computeRequiredSampleSizes,
  runDuckDbReadOnlyJson,
  runPowerSrm,
  runCuped,
  runCohort,
  runCogs,
  runBenchAudit,
  parseCliArgs,
  buildHelpText,
  runCli,
};
