#!/usr/bin/env node
'use strict';
/**
 * MeasureUp Deterministic Gate 1 (`Instrumented-Clean`) Event-Schema & Telemetry-Leak Auditor
 * (Zero External Dependencies — Node >=18 built-ins + hooks/ledger, lib/fs-safe).
 *
 * Subcommands:
 *   1. scan-code <path>       — Bounded static audit of repo source files (.js, .mjs, .cjs,
 *                               .ts, .tsx, .jsx, .py, .rs, .go) for analytics emitter calls
 *                               (analytics.track, posthog.capture, amplitude.track,
 *                               mixpanel.track, trackEvent, logEvent), verifying snake_case
 *                               object_action naming, schemaVersion, idempotencyKey, silent-drop
 *                               empty catch {} blocks, React useEffect double-fire hazards, and
 *                               hardcoded PII/CUI/PHI/PAN/secret property keys or literals.
 *   2. audit-events <jsonl>   — Bounded JSONL event-sample audit (up to 10,000 lines, O_NOFOLLOW,
 *                               contained path) against the 6-point Typed Event Contract:
 *                               snake_case object_action name, integer schemaVersion >= 1,
 *                               non-empty idempotencyKey, duplicate idempotencyKey rate, and
 *                               zero PII/CUI/PHI/PAN/secrets via findSensitiveViolation + luhnCheck.
 *
 * Hard Invariants:
 *   - Any PII/CUI/PHI/PAN/secret leak triggers `gate: "HARD_BLOCK"`,
 *     `safeGateNonOverridable: true`, zero echoed raw leaked values, and a pre-formatted,
 *     redacted < 4096B LF-only `.rainmaker-inbox.jsonl` `P0-MUST-FIX` proposal object.
 *   - Never mutates `.rainmaker-inbox.jsonl` unless `--emit-inbox` is explicitly passed
 *     for a verified workspace; never touches `.ai-audit/`, `.measureup.json`, or sibling stores.
 *   - Every CLI command caps scrubbed JSON stdout strictly at <= 8192 bytes (8 KiB) and
 *     writes full redacted findings CSV/JSON to `.local/` (or contained `--out`).
 */

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

const {
  isPlainObject,
  assertNotSymlinkIfExists,
  assertNoAncestorSymlinks,
  readRegularFileBounded,
  writeAtomicNoFollow,
} = require('../lib/fs-safe');
const {
  RAINMAKER_INBOX_FILE,
  MAX_INBOX_LINE_BYTES,
  luhnCheck,
  findSensitiveViolation,
  sanitizeText,
  checkCrewStoreJson,
  appendInboxProposal,
  formatCrewPushback,
} = require('../hooks/ledger');
const { CREW_STORE_FILES } = require('../hooks/ensemble');
const {
  MAX_TOON_OUTPUT_BYTES,
  capToonPayload,
  resolveCliOutputFormat,
} = require('./toon-format');

const MAX_STDOUT_JSON_BYTES = 8192;
const MAX_EVENTS_LINES = 10000;
const MAX_EVENTS_FILE_BYTES = 32 * 1024 * 1024; // 32 MiB bounded JSONL cap
const MAX_EVENT_LINE_BYTES = 256 * 1024; // 256 KiB per JSONL event line
const MAX_SCAN_FILES = 500;
const HARD_MAX_SCAN_FILES = 2000;
const MAX_SCAN_DEPTH = 32;
const DEFAULT_SCAN_TIMEOUT_MS = 30000;
const MAX_SOURCE_FILE_BYTES = 1 * 1024 * 1024; // 1 MiB per source file
const MAX_TOTAL_SCAN_BYTES = 32 * 1024 * 1024; // 32 MiB total scanned bytes
const MAX_LINE_LENGTH = 65536;
const DEFAULT_LOCAL_DIR = '.local';
const MAX_OBJECT_WALK_DEPTH = 16;
const MAX_WALK_NODES = 100000;

const SKIP_FILENAMES = Object.freeze(
  new Set([
    'package-lock.json',
    'yarn.lock',
    'pnpm-lock.yaml',
    'bun.lockb',
    'bun.lock',
    'Cargo.lock',
    'poetry.lock',
    'Pipfile.lock',
    'go.sum',
    'composer.lock',
    'Gemfile.lock',
  ])
);

function isMinifiedFilename(name) {
  return /\.(?:min|bundle)\.(?:js|mjs|cjs|ts|jsx|tsx)$/i.test(String(name || ''));
}

function isBinaryContent(text) {
  const sampleLen = Math.min(text.length, 8192);
  for (let i = 0; i < sampleLen; i += 1) {
    if (text.charCodeAt(i) === 0) return true;
  }
  return false;
}

function isMinifiedSource(text) {
  if (text.length <= 4096) return false;
  let lineLen = 0;
  let maxLineLen = 0;
  let lineCount = 1;
  for (let i = 0; i < text.length; i += 1) {
    if (text.charCodeAt(i) === 10) {
      if (lineLen > maxLineLen) maxLineLen = lineLen;
      lineLen = 0;
      lineCount += 1;
    } else {
      lineLen += 1;
    }
  }
  if (lineLen > maxLineLen) maxLineLen = lineLen;
  if (maxLineLen > MAX_LINE_LENGTH) return true;
  if (lineCount <= 5 && text.length / lineCount > 500) return true;
  return false;
}

const CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/;
const SNAKE_CASE_OBJECT_ACTION_RE = /^[a-z][a-z0-9]*(?:_[a-z0-9]+)+$/;

const SCAN_EXTENSIONS = Object.freeze(
  new Set(['.js', '.mjs', '.cjs', '.ts', '.tsx', '.jsx', '.py', '.rs', '.go'])
);

const REACT_EXTENSIONS = Object.freeze(new Set(['.js', '.mjs', '.cjs', '.jsx', '.ts', '.tsx']));

const SKIP_DIRS = Object.freeze(
  new Set([
    'node_modules',
    '.git',
    '.ai-audit',
    '.local',
    'dist',
    'build',
    'coverage',
    'target',
    '.next',
    '.nuxt',
    '__pycache__',
    '.venv',
    'venv',
    '.propellerhead-graph',
    'rustygraphify-out',
  ])
);

const FORBIDDEN_OUTPUT_SEGMENTS = Object.freeze(
  new Set([
    '.ai-audit',
    '.git',
    '.crew.json',
    RAINMAKER_INBOX_FILE,
    ...Object.values(CREW_STORE_FILES),
  ])
);

// Additional secret/PII patterns complementary to hooks/ledger.js (always scrubbed too).
const EXTRA_SECRET_PATTERNS = Object.freeze([
  { name: 'jwt-token', re: /\beyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/ },
  { name: 'bearer-token', re: /\bBearer\s+[A-Za-z0-9._~+/=-]{16,}\b/i },
  { name: 'sendgrid-key', re: /\bSG\.[A-Za-z0-9_-]{16,}\.[A-Za-z0-9_-]{16,}\b/ },
  { name: 'gitlab-token', re: /\bglpat-[A-Za-z0-9_-]{16,}\b/ },
  { name: 'huggingface-token', re: /\bhf_[A-Za-z0-9]{20,}\b/ },
  { name: 'generic-api-key', re: /\b(?:sk|api|tok)_(?:live|test|prod|dev)_[A-Za-z0-9_-]{12,}\b/i },
  { name: 'phone-number', re: /(?:\+1[-.\s]?)?(?:\(\d{3}\)|\b\d{3})[-.\s]\d{3}[-.\s]\d{4}\b/ },
]);

const EXTRA_SECRET_GLOBAL_RE = new RegExp(
  EXTRA_SECRET_PATTERNS.map((p) => `(?:${p.re.source})`).join('|'),
  'gi'
);

const URL_CREDENTIALS_RE = /\bhttps?:\/\/[^/\s"'<>:@]+:[^/\s"'<>@]+@/i;
const URL_SENSITIVE_QUERY_RE =
  /[?&](?:token|access_token|api_key|apikey|key|secret|password|passwd|auth|jwt|email|ssn|pan|card_number|phone)=[^&#\s"'<>]+/i;

// Safe metadata key suffixes/prefixes/exact names that do NOT expose raw PII or secrets.
const SAFE_KEY_EXACT = Object.freeze(
  new Set([
    'name',
    'event',
    'event_name',
    'event_type',
    'schema_version',
    'idempotency_key',
    'owner_module',
    'pii_scrubbed',
    'verified',
    'user_id',
    'account_id',
    'workspace_id',
    'org_id',
    'organization_id',
    'tenant_id',
    'session_id',
    'anonymous_id',
    'distinct_id',
    'order_id',
    'invoice_id',
    'event_id',
    'request_id',
    'trace_id',
    'run_id',
    'step_id',
    'project_id',
    'team_id',
    'plan',
    'plan_tier',
    'currency',
    'amount_cents',
    'timestamp',
    'timestamp_iso',
    'card_brand',
    'card_last4',
    'payment_method_type',
    'auth_method',
    'password_reset_method',
  ])
);

const SAFE_KEY_SUFFIXES = Object.freeze([
  '_verified',
  '_hash',
  '_hashed',
  '_sha256',
  '_hmac',
  '_fingerprint',
  '_present',
  '_exists',
  '_enabled',
  '_count',
  '_length',
  '_type',
  '_brand',
  '_country',
  '_region',
  '_tier',
  '_domain',
  '_last4',
  '_masked',
  '_redacted',
  '_opted_in',
  '_consent',
  '_method',
]);

const SAFE_KEY_PREFIXES = Object.freeze(['has_', 'is_']);

const SENSITIVE_KEY_EXACT = Object.freeze(
  new Map([
    ['email', 'email'],
    ['user_email', 'email'],
    ['customer_email', 'email'],
    ['contact_email', 'email'],
    ['email_address', 'email'],
    ['billing_email', 'email'],
    ['work_email', 'email'],
    ['phone', 'phone-number'],
    ['phone_number', 'phone-number'],
    ['mobile', 'phone-number'],
    ['mobile_number', 'phone-number'],
    ['cell_phone', 'phone-number'],
    ['telephone', 'phone-number'],
    ['ssn', 'ssn'],
    ['social_security', 'ssn'],
    ['social_security_number', 'ssn'],
    ['tin', 'ssn'],
    ['tax_id', 'ssn'],
    ['national_id', 'ssn'],
    ['passport', 'pii-identity'],
    ['passport_number', 'pii-identity'],
    ['drivers_license', 'pii-identity'],
    ['driver_license', 'pii-identity'],
    ['pan', 'pci-pan'],
    ['pci_pan', 'pci-pan'],
    ['card_number', 'pci-pan'],
    ['credit_card', 'pci-pan'],
    ['credit_card_number', 'pci-pan'],
    ['debit_card', 'pci-pan'],
    ['card_pan', 'pci-pan'],
    ['cc_number', 'pci-pan'],
    ['cvv', 'pci-pan'],
    ['cvc', 'pci-pan'],
    ['cvv2', 'pci-pan'],
    ['iban', 'pci-pan'],
    ['routing_number', 'pci-pan'],
    ['bank_account', 'pci-pan'],
    ['bank_account_number', 'pci-pan'],
    ['password', 'secret'],
    ['passwd', 'secret'],
    ['pwd', 'secret'],
    ['secret', 'secret'],
    ['client_secret', 'secret'],
    ['api_key', 'api-key'],
    ['apikey', 'api-key'],
    ['access_token', 'secret'],
    ['refresh_token', 'secret'],
    ['auth_token', 'secret'],
    ['bearer_token', 'secret'],
    ['private_key', 'private-key'],
    ['signing_key', 'secret'],
    ['session_token', 'secret'],
    ['jwt', 'jwt-token'],
    ['authorization', 'secret'],
    ['cookie', 'secret'],
    ['aws_secret_access_key', 'aws-key'],
    ['stripe_secret', 'stripe-key'],
    ['webhook_secret', 'secret'],
    ['ip', 'ipv4'],
    ['ip_address', 'ipv4'],
    ['client_ip', 'ipv4'],
    ['remote_ip', 'ipv4'],
    ['user_ip', 'ipv4'],
    ['source_ip', 'ipv4'],
    ['x_forwarded_for', 'ipv4'],
    ['full_name', 'pii-identity'],
    ['first_name', 'pii-identity'],
    ['last_name', 'pii-identity'],
    ['surname', 'pii-identity'],
    ['given_name', 'pii-identity'],
    ['dob', 'pii-identity'],
    ['date_of_birth', 'pii-identity'],
    ['birth_date', 'pii-identity'],
    ['birthday', 'pii-identity'],
    ['street_address', 'pii-identity'],
    ['home_address', 'pii-identity'],
    ['mailing_address', 'pii-identity'],
    ['billing_address', 'pii-identity'],
    ['postal_address', 'pii-identity'],
    ['cui', 'cui-marker'],
    ['cui_marking', 'cui-marker'],
    ['phi', 'phi-marker'],
    ['mrn', 'phi-marker'],
    ['medical_record', 'phi-marker'],
    ['medical_record_number', 'phi-marker'],
    ['patient_name', 'phi-marker'],
    ['patient_id', 'phi-marker'],
    ['diagnosis', 'phi-marker'],
    ['diagnosis_code', 'phi-marker'],
    ['icd_code', 'phi-marker'],
    ['icd10', 'phi-marker'],
    ['prescription', 'phi-marker'],
    ['itar', 'itar-marker'],
  ])
);

const SENSITIVE_KEY_SUFFIX_RULES = Object.freeze([
  { suffix: '_email', leakType: 'email' },
  { suffix: '_email_address', leakType: 'email' },
  { suffix: '_phone', leakType: 'phone-number' },
  { suffix: '_phone_number', leakType: 'phone-number' },
  { suffix: '_ssn', leakType: 'ssn' },
  { suffix: '_card_number', leakType: 'pci-pan' },
  { suffix: '_credit_card', leakType: 'pci-pan' },
  { suffix: '_api_key', leakType: 'api-key' },
  { suffix: '_secret', leakType: 'secret' },
  { suffix: '_private_key', leakType: 'private-key' },
  { suffix: '_access_token', leakType: 'secret' },
  { suffix: '_refresh_token', leakType: 'secret' },
  { suffix: '_auth_token', leakType: 'secret' },
  { suffix: '_password', leakType: 'secret' },
  { suffix: '_ip_address', leakType: 'ipv4' },
]);

const JS_RESERVED_WORDS = Object.freeze(
  new Set([
    'true',
    'false',
    'null',
    'undefined',
    'this',
    'super',
    'new',
    'typeof',
    'void',
    'delete',
    'await',
    'return',
    'const',
    'let',
    'var',
    'function',
    'class',
    'if',
    'else',
    'for',
    'while',
    'switch',
    'case',
    'break',
    'continue',
    'try',
    'catch',
    'finally',
    'throw',
    'import',
    'export',
    'default',
    'in',
    'of',
    'instanceof',
    'as',
    'async',
    'None',
    'True',
    'False',
  ])
);

// ---------------------------------------------------------------------------
// Basic Helpers, Normalization & Leak Detection
// ---------------------------------------------------------------------------

function roundTo(val, decimals = 4) {
  const n = Number(val);
  if (!Number.isFinite(n)) return null;
  const factor = 10 ** decimals;
  return Math.round((n + Number.EPSILON) * factor) / factor;
}

function sha256Short(text) {
  return crypto.createHash('sha256').update(String(text || ''), 'utf8').digest('hex').slice(0, 10);
}

function escapeCsvCell(val) {
  const s = val === null || val === undefined ? '' : String(val);
  if (/[",\r\n]/.test(s)) {
    return `"${s.replace(/"/g, '""')}"`;
  }
  return s;
}

function isValidEventName(name) {
  return typeof name === 'string' && SNAKE_CASE_OBJECT_ACTION_RE.test(name);
}

function trimChars(str, charSet) {
  const s = String(str || '');
  let start = 0;
  let end = s.length;
  while (start < end && charSet.includes(s[start])) start += 1;
  while (end > start && charSet.includes(s[end - 1])) end -= 1;
  return s.slice(start, end);
}

function trimTrailingSemicolonsAndWhitespace(str) {
  const s = String(str || '');
  let end = s.length;
  while (end > 0) {
    const ch = s[end - 1];
    if (ch === ';' || ch === ',' || ch === ' ' || ch === '\t' || ch === '\n' || ch === '\r') {
      end -= 1;
    } else {
      break;
    }
  }
  return s.slice(0, end);
}

function normalizeKeyName(rawKey) {
  if (typeof rawKey !== 'string') return '';
  const snake = rawKey
    .trim()
    .replace(/([a-z0-9])([A-Z])/g, '$1_$2')
    .replace(/([A-Z]+)([A-Z][a-z])/g, '$1_$2')
    .replace(/[-\s.]+/g, '_')
    .toLowerCase();
  return trimChars(snake, '_');
}

/**
 * Inspect an object property key name for raw PII/CUI/PHI/PAN/secret exposure.
 * Returns leak type string (e.g. 'email', 'pci-pan', 'api-key') or null.
 */
function detectSensitiveKey(rawKey) {
  const norm = normalizeKeyName(rawKey);
  if (!norm) return null;
  if (SAFE_KEY_EXACT.has(norm)) return null;
  for (const prefix of SAFE_KEY_PREFIXES) {
    if (norm.startsWith(prefix)) return null;
  }
  for (const suffix of SAFE_KEY_SUFFIXES) {
    if (norm.endsWith(suffix)) return null;
  }
  if (SENSITIVE_KEY_EXACT.has(norm)) {
    return SENSITIVE_KEY_EXACT.get(norm);
  }
  for (const rule of SENSITIVE_KEY_SUFFIX_RULES) {
    if (norm.endsWith(rule.suffix)) {
      return rule.leakType;
    }
  }
  return null;
}

/**
 * Detect PII/CUI/PHI/PAN/secrets in a primitive value via `hooks/ledger.js`
 * (`findSensitiveViolation` + `luhnCheck`) plus complementary JWT/bearer/phone checks.
 * Never returns the raw matched value — returns only the canonical leakType string or null.
 */
function detectSensitiveLeak(value) {
  if (value === null || value === undefined || typeof value === 'boolean') return null;

  if (typeof value === 'number') {
    if (!Number.isFinite(value)) return null;
    const digits = String(Math.trunc(Math.abs(value)));
    if (digits.length >= 13 && digits.length <= 19 && /^[3-6]/.test(digits) && luhnCheck(digits)) {
      return 'pci-pan';
    }
    return null;
  }

  const str = String(value);
  if (!str) return null;

  // 1. Primary multi-view de-obfuscation detector from hooks/ledger.js
  const ledgerHit = findSensitiveViolation(str);
  if (ledgerHit) {
    const baseHit = ledgerHit.split(' [')[0];
    if (baseHit !== 'url') {
      return ledgerHit;
    }
    // `url` appears before email/ipv4/internal-hostname in SENSITIVE_PATTERNS:
    // re-inspect URL body with scheme stripped so URL-embedded PII/credentials/internal hosts still HARD_BLOCK.
    if (URL_CREDENTIALS_RE.test(str)) {
      return 'url-credentials';
    }
    if (URL_SENSITIVE_QUERY_RE.test(str)) {
      return 'url-sensitive-param';
    }
    const withoutScheme = str.replace(/\bhttps?:\/\//gi, '');
    const innerHit = findSensitiveViolation(withoutScheme);
    if (innerHit && innerHit.split(' [')[0] !== 'url') {
      return innerHit;
    }
  }

  // 2. Direct Luhn-valid card PAN check (handles tight or grouped 13-19 digit PANs)
  const panCandidates = str.match(/(?<![A-Za-z0-9])[3-6](?:[\d -]{12,22}\d)(?![A-Za-z0-9])/g);
  if (panCandidates) {
    for (const cand of panCandidates) {
      const digits = cand.replace(/\D+/g, '');
      if (digits.length >= 13 && digits.length <= 19 && luhnCheck(digits)) {
        return 'pci-pan';
      }
    }
  }

  // 3. Complementary JWT / Bearer / provider API key / phone patterns
  for (const rule of EXTRA_SECRET_PATTERNS) {
    if (rule.re.test(str)) {
      return rule.name;
    }
  }

  return null;
}

// ---------------------------------------------------------------------------
// Contained Paths, Artifact Writing & Scrubbed <= 8 KiB Stdout Formatter
// ---------------------------------------------------------------------------

function resolveContainedInputPath(inputPath, cwd = process.cwd(), opts = {}) {
  const options = isPlainObject(opts) ? opts : {};
  if (typeof inputPath !== 'string' || !inputPath.trim() || CONTROL_CHAR_RE.test(inputPath)) {
    const err = new Error('Invalid target path: expected a clean non-empty path without control characters');
    err.code = 'E_INVALID_INPUT';
    throw err;
  }

  const resolvedCwd = path.resolve(cwd || process.cwd());
  const raw = inputPath.trim();
  const isAbs = path.isAbsolute(raw);
  const resolved = isAbs ? path.resolve(raw) : path.resolve(resolvedCwd, raw);

  if (options.root) {
    const strictRoot = path.resolve(String(options.root));
    const relToRoot = path.relative(strictRoot, resolved);
    if (relToRoot.startsWith('..') || path.isAbsolute(relToRoot)) {
      const err = new Error(`Refused input path outside containment root: ${path.basename(resolved)}`);
      err.code = 'E_PATH_ESCAPE';
      throw err;
    }
  } else if (!isAbs) {
    const relToCwd = path.relative(resolvedCwd, resolved);
    if (relToCwd.startsWith('..') || path.isAbsolute(relToCwd)) {
      const err = new Error('Refused relative input path traversal outside working directory');
      err.code = 'E_PATH_ESCAPE';
      throw err;
    }
  }

  const stopDir = options.root ? path.resolve(String(options.root)) : null;
  assertNoAncestorSymlinks(resolved, 'audit target', stopDir);
  const st = assertNotSymlinkIfExists(resolved, 'audit target');
  if (!st) {
    const err = new Error(`Target path does not exist: ${path.basename(resolved)}`);
    err.code = 'ENOENT';
    throw err;
  }

  const displayRel = toSafeDisplayPath(resolved, resolvedCwd);
  return { absPath: resolved, displayPath: displayRel, stat: st };
}

function toSafeDisplayPath(absPath, baseDir) {
  const resolvedBase = path.resolve(baseDir || process.cwd());
  const resolvedTarget = path.resolve(absPath);
  const rel = path.relative(resolvedBase, resolvedTarget);
  if (rel && !rel.startsWith('..') && !path.isAbsolute(rel)) {
    return rel.split(path.sep).join('/');
  }
  if (rel === '') {
    return '.';
  }
  // Never emit local absolute filesystem paths (hooks/ledger.js local-path rule)
  return path.basename(resolvedTarget);
}

function resolveContainedOutputPath(outPath, cwd = process.cwd(), defaultFilename = 'track-audit.json') {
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

function writeContainedArtifact(outPath, content, cwd = process.cwd(), defaultFilename = 'track-audit.json') {
  const { absPath, relPath } = resolveContainedOutputPath(outPath, cwd, defaultFilename);
  writeAtomicNoFollow(absPath, content, 'output artifact', 0o600, path.resolve(cwd || process.cwd()));
  return { absPath, relPath, bytes: Buffer.byteLength(content, 'utf8') };
}

const PAN_CANDIDATE_RE = /(?<![A-Za-z0-9])[3-6](?:[\d -]{12,22}\d)(?![A-Za-z0-9])/g;

function scrubStringValue(val, maxLen = 400) {
  let s = String(val);
  if (!s) return s;
  let mutated = false;
  if (EXTRA_SECRET_GLOBAL_RE.test(s)) {
    EXTRA_SECRET_GLOBAL_RE.lastIndex = 0;
    s = s.replace(EXTRA_SECRET_GLOBAL_RE, '[redacted]');
    mutated = true;
  }
  EXTRA_SECRET_GLOBAL_RE.lastIndex = 0;
  if (findSensitiveViolation(s)) {
    s = sanitizeText(s, Math.min(maxLen, Math.max(64, s.length)));
    mutated = true;
  }
  // Defense-in-depth second sweep for Luhn PANs (only re-runs full leak check if PAN/mutation occurred)
  PAN_CANDIDATE_RE.lastIndex = 0;
  if (PAN_CANDIDATE_RE.test(s)) {
    PAN_CANDIDATE_RE.lastIndex = 0;
    s = s.replace(PAN_CANDIDATE_RE, (cand) => {
      const digits = cand.replace(/\D+/g, '');
      return digits.length >= 13 && digits.length <= 19 && luhnCheck(digits) ? '[redacted]' : cand;
    });
    mutated = true;
  }
  PAN_CANDIDATE_RE.lastIndex = 0;
  if (mutated && detectSensitiveLeak(s)) {
    return '[redacted]';
  }
  return s;
}

function scrubValue(val, depth = 0, seen = new WeakSet(), state = { nodes: 0, keyCache: new Map() }) {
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
      const keyCache = state.keyCache || (state.keyCache = new Map());
      const out = {};
      for (const [k, v] of Object.entries(val)) {
        if (v === undefined) continue;
        if (state.nodes >= MAX_WALK_NODES && depth > 0) break;
        let cleanKey = keyCache.get(k);
        if (cleanKey === undefined) {
          cleanKey = findSensitiveViolation(k) ? sanitizeText(k, 64) : k;
          if (keyCache.size < 2048) keyCache.set(k, cleanKey);
        }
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
        // Preserve compact summary.leakTypes until last resort
        const joined = currentPath.join('.');
        if (joined === 'summary.leakTypes' || joined === 'leakTypes') return;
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

  // Defense-in-depth whole-payload sensitive-token sweep
  if (findSensitiveViolation(json) || EXTRA_SECRET_GLOBAL_RE.test(json)) {
    EXTRA_SECRET_GLOBAL_RE.lastIndex = 0;
    const strictSeen = new WeakSet();
    let strictNodes = 0;
    const strictScrub = (node, depth = 0) => {
      if (depth > 12 || strictNodes >= MAX_WALK_NODES) return '[truncated]';
      strictNodes += 1;
      if (typeof node === 'string') return scrubStringValue(node, 240);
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
  EXTRA_SECRET_GLOBAL_RE.lastIndex = 0;
  return { clean, json };
}

/**
 * Scrub all string leaves and enforce hard `<= maxBytes` (default 8192B) compact JSON
 * stdout ceiling. Truncates bulky finding arrays cleanly via O(log N) binary search
 * while preserving gate verdict, `safeGateNonOverridable`, `summary`, `inboxProposal`, and `artifactPath`.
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

    // Fast path: check if emptying this array completely still exceeds cap.
    working.truncatedArrays[fieldKey] = prevOmitted + fullLen;
    setNestedField(working, target.path, []);
    const emptyJson = JSON.stringify(working);
    if (Buffer.byteLength(emptyJson, 'utf8') > cap) {
      json = emptyJson;
      continue;
    }

    // Binary search for the exact largest prefix length that fits within cap.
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

  // Drop bulky secondary fields while preserving core verdict & inboxProposal
  for (const droppable of ['pushbackEnvelope', 'inboxProposalLine', 'duplicateKeySamples', 'byFile', 'byCode', 'findings']) {
    if (working[droppable] !== undefined) {
      delete working[droppable];
      json = JSON.stringify(working);
      if (Buffer.byteLength(json, 'utf8') <= cap) {
        return json;
      }
    }
  }

  const truncateUtf8 = (str, limit) => {
    const s = String(str ?? '');
    if (Buffer.byteLength(s, 'utf8') <= limit) return s;
    let out = '';
    let bytes = 0;
    for (const ch of s) {
      const b = Buffer.byteLength(ch, 'utf8');
      if (bytes + b > limit) break;
      out += ch;
      bytes += b;
    }
    return out;
  };

  // Guaranteed valid-JSON minimal fallback strictly <= cap UTF-8 bytes
  const minimal = {
    ok: working.ok !== false,
    command: truncateUtf8(scrubStringValue(String(working.command || 'track-audit'), 64) || 'track-audit', 64),
    gate: working.gate ? truncateUtf8(scrubStringValue(String(working.gate), 64) || '', 64) || null : null,
    passed: working.passed === true,
    safeGateNonOverridable: working.safeGateNonOverridable === true,
    truncated: true,
    artifactPath: working.artifactPath
      ? truncateUtf8(scrubStringValue(String(working.artifactPath), 160) || '', 160) || null
      : null,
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
  return JSON.stringify({
    ok: working.ok !== false,
    passed: working.passed === true,
    safeGateNonOverridable: working.safeGateNonOverridable === true,
    truncated: true,
  });
}

/**
 * Scrub all string leaves and enforce hard `<= maxBytes` (default 8192B) TOON
 * stdout ceiling, capping strictly AFTER TOON encoding for maximum row density.
 */
function formatBoundedToon(payload, maxBytes = MAX_TOON_OUTPUT_BYTES) {
  const cap = Number.isInteger(maxBytes) && maxBytes >= 64 ? maxBytes : MAX_TOON_OUTPUT_BYTES;
  const { clean } = scrubPayloadForStdout(payload);
  return capToonPayload(clean, cap);
}

// ---------------------------------------------------------------------------
// Pre-Formatted < 4096B LF-Only .rainmaker-inbox.jsonl Proposal Builder
// ---------------------------------------------------------------------------

function buildInboxProposal({ command, targetLabel, leakCount, leakTypes, sampleLocations = [] }) {
  const uniqueTypes = Array.from(new Set((leakTypes || []).filter(Boolean))).sort();
  const typeList = uniqueTypes.length > 0 ? uniqueTypes.join(', ') : 'sensitive-data';
  const locSummary = sampleLocations
    .slice(0, 6)
    .map((loc) => sanitizeText(String(loc), 80))
    .filter(Boolean)
    .join('; ');

  const seed = `${command}:${targetLabel}:${leakCount}:${typeList}:${locSummary}`;
  const id = `mu-trk-${sha256Short(seed)}`;
  const timestampIso = new Date().toISOString();

  const record = {
    id,
    timestampIso,
    from: 'measureup',
    persona: 'Delta Dana (MeasureUp)',
    kind: 'telemetry-pii-leak',
    gate: 'Safe',
    priority: 'P0-MUST-FIX',
    boundary: 'Instrumented-Clean / SafeGateNonOverridable',
    summary: scrubStringValue(
      `HARD_BLOCK (${command}): detected ${leakCount} telemetry PII/CUI/PHI/PAN/secret leak(s) [${typeList}] in ${sanitizeText(targetLabel || 'target', 80)}; raw values redacted.`,
      420
    ),
    details: scrubStringValue(
      `Detected leak categories: ${typeList}. Count: ${leakCount}.${locSummary ? ` Locations: ${locSummary}.` : ''} All raw leaked values suppressed.`,
      640
    ),
    recommendedCall:
      'Remove or hash-tokenize sensitive fields via strict allow-list serialization and add a regression test proving zero sensitive keys/values emit before release.',
    isSafeGateFailure: true,
    status: 'pending',
  };

  // Deterministically shrink details/summary so UTF-8 byte length + '\n' stays strictly < 4096B.
  let line = JSON.stringify(record);
  while (Buffer.byteLength(`${line}\n`, 'utf8') >= MAX_INBOX_LINE_BYTES) {
    if (record.details && record.details.length > 0) {
      if (record.details.length <= 64) {
        delete record.details;
      } else {
        record.details = `${record.details.slice(0, Math.floor(record.details.length * 0.6))}...`;
      }
      line = JSON.stringify(record);
      continue;
    }
    if (record.summary.length > 64) {
      record.summary = `${record.summary.slice(0, Math.floor(record.summary.length * 0.7))}...`;
      line = JSON.stringify(record);
      continue;
    }
    break;
  }

  // Enforce strict LF-only single-line JSONL record with zero \r or embedded \n.
  line = line.replace(/[\r\n]+/g, ' ');
  const payload = `${line}\n`;
  const checkErr = checkCrewStoreJson(payload, RAINMAKER_INBOX_FILE);
  if (checkErr) {
    throw new Error(`Inbox proposal failed safety check: ${checkErr}`);
  }
  const bytes = Buffer.byteLength(payload, 'utf8');
  if (bytes >= MAX_INBOX_LINE_BYTES) {
    throw new Error(`Inbox proposal exceeds ${MAX_INBOX_LINE_BYTES} byte limit (${bytes}B)`);
  }

  const pushbackEnvelope = formatCrewPushback({
    id: `PB-MU-TRK-${sha256Short(seed).slice(0, 6).toUpperCase()}`,
    severity: 'hard-block',
    askChallenged: `Ship telemetry containing ${leakCount} unredacted ${typeList} leak(s) in ${sanitizeText(targetLabel || 'target', 80)}.`,
    whyPushingBack:
      'Raw sensitive fields in analytics pipelines violate Gate 1 (Instrumented-Clean) and trigger SafeGateNonOverridable.',
    recommendedCall: record.recommendedCall,
    impactDelta: 'Blocks an active privacy/compliance breach and prevents downstream warehouse purge costs.',
    approveOutcome: 'Scrub payload to strict allow-list and verify with automated redaction test.',
  });

  return {
    record,
    line,
    bytes,
    pushbackEnvelope,
  };
}

function emitInboxProposalVerified(cwd, proposalRecord) {
  const resolvedCwd = path.resolve(cwd || process.cwd());
  assertNoAncestorSymlinks(resolvedCwd, 'workspace root');
  const wsStat = assertNotSymlinkIfExists(resolvedCwd, 'workspace root');
  if (!wsStat || !wsStat.isDirectory()) {
    const err = new Error('Cannot --emit-inbox: workspace root is not an existing regular directory');
    err.code = 'E_INVALID_WORKSPACE';
    throw err;
  }
  const inboxPath = path.join(resolvedCwd, RAINMAKER_INBOX_FILE);
  assertNotSymlinkIfExists(inboxPath, RAINMAKER_INBOX_FILE);
  const appended = appendInboxProposal(resolvedCwd, proposalRecord);
  return {
    emitted: Boolean(appended),
    inboxPath: RAINMAKER_INBOX_FILE,
  };
}

// ---------------------------------------------------------------------------
// Source Code Lexer / Balanced-Delimiter Utilities (`scan-code`)
// ---------------------------------------------------------------------------

function buildLineOffsets(source) {
  const offsets = [0];
  for (let i = 0; i < source.length; i += 1) {
    if (source.charCodeAt(i) === 10) {
      offsets.push(i + 1);
    }
  }
  return offsets;
}

function offsetToLine(offsets, index) {
  let lo = 0;
  let hi = offsets.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (offsets[mid] <= index) {
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  return hi + 1; // 1-based line number
}

/**
 * Produce a same-length code mask where comments are replaced with spaces
 * (preserving newlines) and string/template literal contents are masked with spaces
 * (keeping quote delimiters), while collecting exact string literal spans.
 * Supports JS/TS/JSX/TSX, Python (# and triple quotes), Rust, and Go.
 */
function maskSourceAndExtractStrings(source, ext) {
  const isPython = ext === '.py';
  const len = source.length;
  const maskedChars = new Array(len);
  const stringLiterals = [];
  let i = 0;

  while (i < len) {
    const ch = source[i];
    const next = i + 1 < len ? source[i + 1] : '';

    // Line comments
    if (isPython && ch === '#') {
      while (i < len && source[i] !== '\n') {
        maskedChars[i] = ' ';
        i += 1;
      }
      continue;
    }
    if (!isPython && ch === '/' && next === '/') {
      while (i < len && source[i] !== '\n') {
        maskedChars[i] = ' ';
        i += 1;
      }
      continue;
    }

    // Block comments /* ... */
    if (!isPython && ch === '/' && next === '*') {
      maskedChars[i] = ' ';
      maskedChars[i + 1] = ' ';
      i += 2;
      while (i < len) {
        if (source[i] === '*' && i + 1 < len && source[i + 1] === '/') {
          maskedChars[i] = ' ';
          maskedChars[i + 1] = ' ';
          i += 2;
          break;
        }
        maskedChars[i] = source[i] === '\n' ? '\n' : ' ';
        i += 1;
      }
      continue;
    }

    // Python triple-quoted strings '''...''' or """..."""
    if (isPython && (ch === "'" || ch === '"') && source[i + 1] === ch && source[i + 2] === ch) {
      const start = i;
      const quote = ch;
      maskedChars[i] = quote;
      maskedChars[i + 1] = ' ';
      maskedChars[i + 2] = ' ';
      i += 3;
      const valueStart = i;
      while (i < len) {
        if (source[i] === '\\' && i + 1 < len) {
          maskedChars[i] = ' ';
          maskedChars[i + 1] = source[i + 1] === '\n' ? '\n' : ' ';
          i += 2;
          continue;
        }
        if (source[i] === quote && source[i + 1] === quote && source[i + 2] === quote) {
          const valueEnd = i;
          maskedChars[i] = ' ';
          maskedChars[i + 1] = ' ';
          maskedChars[i + 2] = quote;
          i += 3;
          stringLiterals.push({
            start,
            end: i,
            value: source.slice(valueStart, valueEnd),
            isTemplate: false,
          });
          break;
        }
        maskedChars[i] = source[i] === '\n' ? '\n' : ' ';
        i += 1;
      }
      continue;
    }

    // Single-quoted, double-quoted, or backtick strings
    if (ch === "'" || ch === '"' || (!isPython && ch === '`')) {
      const start = i;
      const quote = ch;
      maskedChars[i] = quote;
      i += 1;
      const valueStart = i;
      let hasInterpolation = false;
      while (i < len) {
        const c = source[i];
        if (c === '\\' && i + 1 < len) {
          maskedChars[i] = ' ';
          maskedChars[i + 1] = source[i + 1] === '\n' ? '\n' : ' ';
          i += 2;
          continue;
        }
        if (quote === '`' && c === '$' && source[i + 1] === '{') {
          hasInterpolation = true;
        }
        if (c === quote) {
          const valueEnd = i;
          maskedChars[i] = quote;
          i += 1;
          stringLiterals.push({
            start,
            end: i,
            value: source.slice(valueStart, valueEnd),
            isTemplate: quote === '`' && hasInterpolation,
          });
          break;
        }
        maskedChars[i] = c === '\n' ? '\n' : ' ';
        i += 1;
      }
      continue;
    }

    maskedChars[i] = ch;
    i += 1;
  }

  return { masked: maskedChars.join(''), stringLiterals };
}

function findMatchingDelimiter(masked, openIdx, openChar, closeChar, maxSpan = 16000) {
  if (masked[openIdx] !== openChar) return -1;
  let depth = 0;
  const limit = Math.min(masked.length, openIdx + maxSpan);
  for (let i = openIdx; i < limit; i += 1) {
    const ch = masked[i];
    if (ch === openChar) depth += 1;
    else if (ch === closeChar) {
      depth -= 1;
      if (depth === 0) return i;
    }
  }
  return -1;
}

/**
 * Split top-level comma-separated call arguments using masked code while returning
 * slices from original source.
 */
function splitTopLevelArgs(source, masked, openParenIdx, closeParenIdx) {
  const args = [];
  let depthParen = 0;
  let depthBrace = 0;
  let depthBracket = 0;
  let segStart = openParenIdx + 1;

  for (let i = openParenIdx + 1; i < closeParenIdx; i += 1) {
    const ch = masked[i];
    if (ch === '(') depthParen += 1;
    else if (ch === ')') depthParen = Math.max(0, depthParen - 1);
    else if (ch === '{') depthBrace += 1;
    else if (ch === '}') depthBrace = Math.max(0, depthBrace - 1);
    else if (ch === '[') depthBracket += 1;
    else if (ch === ']') depthBracket = Math.max(0, depthBracket - 1);
    else if (ch === ',' && depthParen === 0 && depthBrace === 0 && depthBracket === 0) {
      const rawArg = source.slice(segStart, i).trim();
      const maskedArg = masked.slice(segStart, i).trim();
      if (rawArg) {
        args.push({ raw: rawArg, masked: maskedArg, start: segStart, end: i });
      }
      segStart = i + 1;
    }
  }

  const tailRaw = source.slice(segStart, closeParenIdx).trim();
  const tailMasked = masked.slice(segStart, closeParenIdx).trim();
  if (tailRaw) {
    args.push({ raw: tailRaw, masked: tailMasked, start: segStart, end: closeParenIdx });
  }
  return args;
}

function unescapeSimpleStringLiteral(str) {
  return String(str)
    .replace(/\\n/g, '\n')
    .replace(/\\r/g, '\r')
    .replace(/\\t/g, '\t')
    .replace(/\\'/g, "'")
    .replace(/\\"/g, '"')
    .replace(/\\\\/g, '\\');
}

function extractExactStringLiteral(exprRaw) {
  const t = String(exprRaw || '').trim();
  if (t.length < 2) return null;
  const first = t[0];
  const last = t[t.length - 1];
  if ((first === "'" || first === '"' || first === '`') && last === first) {
    const inner = t.slice(1, -1);
    if (first === '`' && inner.includes('${')) return null;
    // Ensure there isn't an unescaped quote closing early (e.g. `'a' + 'b'`)
    for (let i = 0; i < inner.length; i += 1) {
      if (inner[i] === '\\') {
        i += 1;
        continue;
      }
      if (inner[i] === first) return null;
    }
    return unescapeSimpleStringLiteral(inner);
  }
  return null;
}

/**
 * Extract property keys and simple literal values from an emitter call's arguments.
 * Covers JS/TS objects `{ key: val, 'k': val, shorthand }`, Python dicts & kwargs `key=val`,
 * Go `map[string]any{"key": val}` & structs, and Rust struct fields / json!({...}).
 */
function extractCallProperties(callSource, callMasked, callStartOffset) {
  const entries = [];
  const seenKeyPos = new Set();

  // 1. Key-value pairs: `key: value`, `'key': value`, `"key": value`, or Python kwarg `key=value`
  //    Do NOT consume past the delimiter so nested objects (`properties: { schemaVersion: 1 }`)
  //    and Python dicts (`properties={"schema_version": 2}`) have every inner key visited.
  const kvRe =
    /(?:['"]([A-Za-z_$][\w$-]*)['"]|(?<![.\w$])([A-Za-z_$][\w$]*))\s*(?::(?!=)|=(?![=>]))/g;
  let m;
  while ((m = kvRe.exec(callSource)) !== null) {
    const matchIdx = m.index;
    const key = m[1] || m[2];
    if (!key || JS_RESERVED_WORDS.has(key)) continue;

    // Verify delimiter (`:` or `=`) is real code in callMasked (not inside a comment or string literal)
    const delimIdx = matchIdx + m[0].length - 1;
    if (callMasked[delimIdx] !== ':' && callMasked[delimIdx] !== '=') continue;
    // For unquoted keys, also verify the identifier itself is real code in callMasked
    if (m[2]) {
      const keyStart = callSource.indexOf(m[2], matchIdx);
      if (callMasked.slice(keyStart, keyStart + m[2].length) !== m[2]) continue;
    }

    const posKey = `${matchIdx}:${key}`;
    if (seenKeyPos.has(posKey)) continue;
    seenKeyPos.add(posKey);

    // Peek scalar/simple value slice without advancing kvRe.lastIndex past nested structures
    const afterDelim = callSource.slice(delimIdx + 1);
    const valMatch = /^\s*([^,}\])\n;]+)/.exec(afterDelim);
    entries.push({
      key,
      valueRaw: valMatch ? String(valMatch[1] || '').trim() : '',
      offset: callStartOffset + matchIdx,
      shorthand: false,
    });
  }

  // 2. ES6 shorthand object properties inside `{ ... }` blocks (e.g. `{ schemaVersion, idempotencyKey, email }`)
  const braceRe = /\{([^{}]*)\}/g;
  let bm;
  while ((bm = braceRe.exec(callMasked)) !== null) {
    const bodyStart = bm.index + 1;
    const body = bm[1];
    const parts = body.split(',');
    let cursor = bodyStart;
    for (const part of parts) {
      const trimmed = part.trim();
      if (/^[A-Za-z_$][\w$]*$/.test(trimmed) && !JS_RESERVED_WORDS.has(trimmed)) {
        const localIdx = part.indexOf(trimmed);
        const absLocal = cursor + Math.max(0, localIdx);
        const posKey = `${absLocal}:${trimmed}`;
        if (!seenKeyPos.has(posKey)) {
          seenKeyPos.add(posKey);
          entries.push({
            key: trimmed,
            valueRaw: trimmed,
            offset: callStartOffset + absLocal,
            shorthand: true,
          });
        }
      }
      cursor += part.length + 1;
    }
  }

  return entries;
}

/**
 * Find all `try { ... } catch (...) { ... }` blocks in masked JS/TS/Go/Rust code
 * where the catch block body is empty (silent drop).
 */
function findSilentTryCatchRanges(masked, ext) {
  const ranges = [];
  if (ext === '.py') {
    const lines = masked.split('\n');
    const offsets = buildLineOffsets(masked);
    for (let i = 0; i < lines.length; i += 1) {
      const tryMatch = /^(\s*)try\s*:/.exec(lines[i]);
      if (!tryMatch) continue;
      const indent = tryMatch[1].length;
      const tryStart = offsets[i];
      let exceptLine = -1;
      for (let j = i + 1; j < lines.length; j += 1) {
        const ln = lines[j];
        if (!ln.trim()) continue;
        const curIndent = ln.length - ln.trimStart().length;
        if (curIndent === indent && /^except\b.*:\s*$/.test(ln.trim())) {
          exceptLine = j;
          break;
        }
        if (curIndent <= indent) break;
      }
      if (exceptLine < 0) continue;
      const tryEnd = offsets[exceptLine];
      const exceptBodyLines = [];
      for (let k = exceptLine + 1; k < lines.length; k += 1) {
        const ln = lines[k];
        if (!ln.trim()) continue;
        const curIndent = ln.length - ln.trimStart().length;
        if (curIndent <= indent) break;
        exceptBodyLines.push(ln.trim());
      }
      if (
        exceptBodyLines.length === 0 ||
        exceptBodyLines.every((s) => s === 'pass' || s === '...' || s === 'return' || s === 'return None')
      ) {
        ranges.push({ tryStart, tryEnd, catchLine: exceptLine + 1 });
      }
    }
    return ranges;
  }

  const tryRe = /\btry\s*\{/g;
  let m;
  while ((m = tryRe.exec(masked)) !== null) {
    const openBrace = m.index + m[0].length - 1;
    const closeBrace = findMatchingDelimiter(masked, openBrace, '{', '}');
    if (closeBrace < 0) continue;

    // Look for `catch` immediately following closing `}`
    const afterTry = masked.slice(closeBrace + 1, Math.min(masked.length, closeBrace + 200));
    const catchMatch = /^\s*catch\b(?:\s*\([^)]*\))?\s*\{/.exec(afterTry);
    if (!catchMatch) continue;
    const catchOpen = closeBrace + 1 + catchMatch[0].length - 1;
    const catchClose = findMatchingDelimiter(masked, catchOpen, '{', '}');
    if (catchClose < 0) continue;

    const catchBody = masked.slice(catchOpen + 1, catchClose).trim();
    if (catchBody === '' || catchBody === ';' || /^return\s*;?$/.test(catchBody)) {
      ranges.push({
        tryStart: openBrace,
        tryEnd: closeBrace,
        catchOpen,
        catchClose,
      });
    }
  }
  return ranges;
}

// O(N) check for `if (... ref.current ...)` without polynomial [^)]* backtracking.
function hasIfCurrentRefGuard(bodyMasked) {
  const ifRe = /\bif\s*\(/g;
  let m;
  while ((m = ifRe.exec(bodyMasked)) !== null) {
    const openIdx = m.index + m[0].length - 1;
    const closeIdx = findMatchingDelimiter(bodyMasked, openIdx, '(', ')');
    if (closeIdx < 0) return false;
    const cond = bodyMasked.slice(openIdx + 1, closeIdx);
    if (/\b[A-Za-z_$][\w$]*\s*\.\s*current\b/.test(cond)) return true;
    ifRe.lastIndex = closeIdx + 1;
  }
  return false;
}

// O(N) check for function/method declaration suffix (`{`, `=>`, or `: ReturnType {` / `: ReturnType =>`)
// without overlapping character-class + trailing whitespace backtracking.
function isFunctionDefinitionSuffix(suffixWindow) {
  const trimmed = String(suffixWindow || '').trimStart();
  if (trimmed.startsWith('{') || trimmed.startsWith('=>')) return true;
  if (!trimmed.startsWith(':')) return false;
  for (let i = 1; i < trimmed.length; i += 1) {
    const ch = trimmed[i];
    if (ch === '{') return true;
    if (ch === '=' && trimmed[i + 1] === '>') return true;
    if (!/[\w<>\[\]|&.,?\s]/.test(ch)) return false;
  }
  return false;
}

/**
 * Find React `useEffect(...)` callback ranges in JS/TS/JSX/TSX files and detect
 * whether each effect has an explicit ref-based deduplication guard.
 */
function findUnguardedUseEffectRanges(source, masked, ext) {
  if (!REACT_EXTENSIONS.has(ext)) return [];
  const ranges = [];
  const effectRe = /(?<![\w$])(?:React\s*\.\s*)?useEffect\s*\(/g;
  let m;
  while ((m = effectRe.exec(masked)) !== null) {
    const openParen = m.index + m[0].length - 1;
    const closeParen = findMatchingDelimiter(masked, openParen, '(', ')');
    if (closeParen < 0) continue;

    const args = splitTopLevelArgs(source, masked, openParen, closeParen);
    const bodyMasked = args[0] ? args[0].masked : masked.slice(openParen + 1, closeParen);
    // Check for explicit conditional ref single-fire guard (e.g., `if (trackedRef.current) return; trackedRef.current = true;`
    // or `if (!hasTracked.current) { ... }` or `!sent.current && (...)`) — bare DOM ref usage like `inputRef.current.focus()`
    // without a conditional check is NOT a deduplication guard.
    const hasRefGuard =
      hasIfCurrentRefGuard(bodyMasked) ||
      /\b[A-Za-z_$][\w$]*\s*\.\s*current\s*(?:&&|\|\||\?(?![.?]))/.test(bodyMasked) ||
      /!\s*[A-Za-z_$][\w$]*\s*\.\s*current\s*&&/.test(bodyMasked);

    if (!hasRefGuard) {
      ranges.push({
        start: openParen,
        end: closeParen,
        missingDeps: args.length < 2,
      });
    }
  }
  return ranges;
}

/**
 * Check if an inline promise `.catch(() => {})` or Go `_ = trackEvent(...)` silently
 * drops errors around an emitter call.
 */
function hasInlineSilentDrop(masked, callStartIdx, closeParenIdx, ext) {
  const after = masked.slice(closeParenIdx + 1, Math.min(masked.length, closeParenIdx + 160));
  const dotCatch = /^\s*(?:\?\.)?\.\s*catch\s*\(/.exec(after);
  if (dotCatch) {
    const catchOpen = closeParenIdx + 1 + dotCatch[0].length - 1;
    const catchClose = findMatchingDelimiter(masked, catchOpen, '(', ')');
    if (catchClose > catchOpen) {
      const handler = masked.slice(catchOpen + 1, catchClose).trim();
      if (
        /^(?:async\s*)?(?:\([^)]*\)|[A-Za-z_$][\w$]*)\s*=>\s*(?:\{\s*(?:return\s*;?)?\s*\}|null|undefined|void\s+0)$/.test(
          handler
        ) ||
        /^(?:async\s+)?function(?:\s+[A-Za-z_$][\w$]*)?\s*\([^)]*\)\s*\{\s*(?:return\s*;?)?\s*\}$/.test(handler)
      ) {
        return true;
      }
    }
  }

  if (ext === '.go') {
    const before = masked.slice(Math.max(0, callStartIdx - 32), callStartIdx);
    if (/(?:^|[;\n])\s*_\s*=\s*$/.test(before)) {
      return true;
    }
  }
  return false;
}

/**
 * Scan a single source code string for Gate 1 (`Instrumented-Clean`) analytics issues.
 * Returns `{ emittersFound, findings, leakCount, leakTypes }` with zero raw leaked values.
 */
function scanCodeSource(source, fileDisplayPath, ext) {
  const text = String(source == null ? '' : source);
  const offsets = buildLineOffsets(text);
  const { masked, stringLiterals } = maskSourceAndExtractStrings(text, ext);

  const silentTryRanges = findSilentTryCatchRanges(masked, ext);
  const unguardedEffects = findUnguardedUseEffectRanges(text, masked, ext);

  const findings = [];
  const leakTypes = new Set();
  let emittersFound = 0;

  // Match canonical analytics emitter invocations:
  //   analytics.track(   posthog.capture(   amplitude.track(   mixpanel.track(
  //   trackEvent(        logEvent(
  const emitterRe =
    /(?<![\w$])(?:(?:[A-Za-z_$][\w$]*\s*(?:\??\.\s*))?(?:(analytics)\s*\??\.\s*(track)|(posthog)\s*\??\.\s*(capture)|(amplitude)\s*\??\.\s*(track)|(mixpanel)\s*\??\.\s*(track))|(?:[A-Za-z_$][\w$]*\s*\??\.\s*)?(trackEvent|logEvent))\s*\(/g;

  let match;
  while ((match = emitterRe.exec(masked)) !== null) {
    const callStart = match.index;
    const openParen = match.index + match[0].length - 1;
    const closeParen = findMatchingDelimiter(masked, openParen, '(', ')');
    if (closeParen < 0) continue;

    // Exclude function/method definitions (function trackEvent, def trackEvent, fn trackEvent, func trackEvent, class method)
    const prefixWindow = masked.slice(Math.max(0, callStart - 36), callStart);
    if (/\b(?:function|def|fn|func|class|interface)\s*(?:\*\s*)?$/.test(prefixWindow)) {
      continue;
    }
    const suffixWindow = masked.slice(closeParen + 1, Math.min(masked.length, closeParen + 64));
    if (isFunctionDefinitionSuffix(suffixWindow)) {
      continue;
    }

    const emitterName = match[1]
      ? 'analytics.track'
      : match[3]
        ? 'posthog.capture'
        : match[5]
          ? 'amplitude.track'
          : match[7]
            ? 'mixpanel.track'
            : match[9];

    emittersFound += 1;
    const line = offsetToLine(offsets, callStart);
    const callRaw = text.slice(openParen + 1, closeParen);
    const callMasked = masked.slice(openParen + 1, closeParen);
    const args = splitTopLevelArgs(text, masked, openParen, closeParen);
    const props = extractCallProperties(callRaw, callMasked, openParen + 1);

    // 1. Resolve event name
    let rawEventName = null;
    if (args.length > 0) {
      const lit0 = extractExactStringLiteral(args[0].raw);
      const lit1 = args.length > 1 ? extractExactStringLiteral(args[1].raw) : null;
      if (emitterName === 'posthog.capture') {
        if (lit0 !== null && lit1 === null) {
          rawEventName = lit0;
        } else if (lit1 !== null) {
          rawEventName = lit1;
        }
      } else if (lit0 !== null) {
        rawEventName = lit0;
      } else if (lit1 !== null && /^[A-Za-z_$][\w$.]*$/.test(args[0].raw)) {
        // e.g. analytics.track(userId, 'checkout_completed', {...})
        rawEventName = lit1;
      }
    }
    if (rawEventName === null) {
      const nameProp = props.find((p) => {
        const nk = normalizeKeyName(p.key);
        return nk === 'event' || nk === 'name' || nk === 'event_name' || nk === 'event_type';
      });
      if (nameProp) {
        rawEventName = extractExactStringLiteral(nameProp.valueRaw);
      }
    }

    const safeEventName =
      rawEventName === null
        ? null
        : detectSensitiveLeak(rawEventName)
          ? '[redacted-event-name]'
          : sanitizeText(rawEventName, 64);

    if (rawEventName === null) {
      findings.push({
        file: fileDisplayPath,
        line,
        emitter: emitterName,
        eventName: null,
        code: 'dynamic_event_name',
        severity: 'low',
        category: 'schema',
        hardBlock: false,
        leakType: null,
        field: 'name',
        message: `Dynamic or non-literal event name in ${emitterName}(); use explicit snake_case object_action literal.`,
      });
    } else if (!isValidEventName(rawEventName)) {
      findings.push({
        file: fileDisplayPath,
        line,
        emitter: emitterName,
        eventName: safeEventName,
        code: 'invalid_event_name',
        severity: 'medium',
        category: 'schema',
        hardBlock: false,
        leakType: null,
        field: 'name',
        message: `Event name "${safeEventName}" violates snake_case object_action format (e.g. checkout_completed).`,
      });
    }

    // 2. Verify schemaVersion
    const svProp = props.find((p) => {
      const nk = normalizeKeyName(p.key);
      return nk === 'schema_version';
    });
    if (!svProp) {
      findings.push({
        file: fileDisplayPath,
        line,
        emitter: emitterName,
        eventName: safeEventName,
        code: 'missing_schema_version',
        severity: 'high',
        category: 'schema',
        hardBlock: false,
        leakType: null,
        field: 'schemaVersion',
        message: `Missing required schemaVersion in ${emitterName}() payload.`,
      });
    } else if (!svProp.shorthand) {
      const val = trimTrailingSemicolonsAndWhitespace(svProp.valueRaw);
      if (/^(?:-?\d+(?:\.\d+)?|['"`].*['"`]|null|undefined|false|true)$/.test(val)) {
        const num = Number(val);
        if (!/^\d+$/.test(val) || !Number.isInteger(num) || num < 1) {
          findings.push({
            file: fileDisplayPath,
            line,
            emitter: emitterName,
            eventName: safeEventName,
            code: 'invalid_schema_version',
            severity: 'high',
            category: 'schema',
            hardBlock: false,
            leakType: null,
            field: 'schemaVersion',
            message: 'schemaVersion must be a positive integer >= 1.',
          });
        }
      }
    }

    // 3. Verify idempotencyKey
    const ikProp = props.find((p) => {
      const nk = normalizeKeyName(p.key);
      return nk === 'idempotency_key';
    });
    if (!ikProp) {
      findings.push({
        file: fileDisplayPath,
        line,
        emitter: emitterName,
        eventName: safeEventName,
        code: 'missing_idempotency_key',
        severity: 'high',
        category: 'deduplication',
        hardBlock: false,
        leakType: null,
        field: 'idempotencyKey',
        message: `Missing required idempotencyKey in ${emitterName}() payload.`,
      });
    } else if (!ikProp.shorthand) {
      const val = trimTrailingSemicolonsAndWhitespace(ikProp.valueRaw);
      const litVal = extractExactStringLiteral(val);
      if (val === 'null' || val === 'undefined' || val === 'None' || (litVal !== null && litVal.trim() === '')) {
        findings.push({
          file: fileDisplayPath,
          line,
          emitter: emitterName,
          eventName: safeEventName,
          code: 'invalid_idempotency_key',
          severity: 'high',
          category: 'deduplication',
          hardBlock: false,
          leakType: null,
          field: 'idempotencyKey',
          message: 'idempotencyKey must be a non-empty deterministic business key.',
        });
      }
    }

    // 4. Silent-drop empty catch {} around telemetry call
    const insideSilentTry = silentTryRanges.some((r) => callStart >= r.tryStart && callStart <= r.tryEnd);
    const inlineSilent = hasInlineSilentDrop(masked, callStart, closeParen, ext);
    if (insideSilentTry || inlineSilent) {
      findings.push({
        file: fileDisplayPath,
        line,
        emitter: emitterName,
        eventName: safeEventName,
        code: 'silent_drop_catch',
        severity: 'high',
        category: 'reliability',
        hardBlock: false,
        leakType: null,
        field: null,
        message: `Telemetry call ${emitterName}() is wrapped in a silent-drop empty catch block.`,
      });
    }

    // 5. React useEffect double-fire hazard
    const effectHit = unguardedEffects.find((r) => callStart >= r.start && callStart <= r.end);
    if (effectHit) {
      findings.push({
        file: fileDisplayPath,
        line,
        emitter: emitterName,
        eventName: safeEventName,
        code: 'react_useeffect_double_fire',
        severity: 'high',
        category: 'reliability',
        hardBlock: false,
        leakType: null,
        field: null,
        message: effectHit.missingDeps
          ? `Unguarded ${emitterName}() inside React useEffect without dependency array (fires every render & StrictMode double-mount).`
          : `Unguarded ${emitterName}() inside React useEffect (StrictMode double-fire hazard without ref guard).`,
      });
    }

    // 6a. Hardcoded PII/CUI/PHI/PAN/secret property keys inside call
    const flaggedKeysInCall = new Set();
    for (const prop of props) {
      const keyLeak = detectSensitiveKey(prop.key);
      if (keyLeak && !flaggedKeysInCall.has(prop.key)) {
        flaggedKeysInCall.add(prop.key);
        leakTypes.add(keyLeak);
        findings.push({
          file: fileDisplayPath,
          line: offsetToLine(offsets, prop.offset),
          emitter: emitterName,
          eventName: safeEventName,
          code: 'sensitive_property_key',
          severity: 'critical',
          category: 'privacy',
          hardBlock: true,
          leakType: keyLeak,
          field: sanitizeText(prop.key, 64),
          message: `Sensitive property key "${sanitizeText(prop.key, 64)}" (${keyLeak}) passed to ${emitterName}(); raw value redacted.`,
        });
      }
    }

    // 6b. Hardcoded PII/CUI/PHI/PAN/secret string literals inside call
    for (const lit of stringLiterals) {
      if (lit.end <= openParen || lit.start >= closeParen) continue;
      const decoded = unescapeSimpleStringLiteral(lit.value);
      const valLeak = detectSensitiveLeak(decoded);
      if (valLeak) {
        leakTypes.add(valLeak);
        findings.push({
          file: fileDisplayPath,
          line: offsetToLine(offsets, lit.start),
          emitter: emitterName,
          eventName: safeEventName,
          code: 'sensitive_literal_value',
          severity: 'critical',
          category: 'privacy',
          hardBlock: true,
          leakType: valLeak,
          field: null,
          message: `Hardcoded ${valLeak} literal detected inside ${emitterName}() arguments [REDACTED].`,
        });
      }
    }

    // 6c. Unquoted 13-19 digit Luhn-valid numeric literals (e.g. card: 4532015112830366)
    const numRe = /\b([3-6]\d{12,18})\b/g;
    let nm;
    while ((nm = numRe.exec(callMasked)) !== null) {
      if (luhnCheck(nm[1])) {
        leakTypes.add('pci-pan');
        findings.push({
          file: fileDisplayPath,
          line: offsetToLine(offsets, openParen + 1 + nm.index),
          emitter: emitterName,
          eventName: safeEventName,
          code: 'sensitive_literal_value',
          severity: 'critical',
          category: 'privacy',
          hardBlock: true,
          leakType: 'pci-pan',
          field: null,
          message: `Hardcoded pci-pan numeric literal detected inside ${emitterName}() arguments [REDACTED].`,
        });
      }
    }
  }

  const leakCount = findings.filter((f) => f.hardBlock === true).length;
  return {
    emittersFound,
    findings,
    leakCount,
    leakTypes: Array.from(leakTypes).sort(),
  };
}

// ---------------------------------------------------------------------------
// Subcommand 1: `scan-code`
// ---------------------------------------------------------------------------

function collectSourceFiles(targetAbs, targetStat, maxFiles, opts = {}) {
  const maxDepthRaw = Number(opts.maxDepth ?? MAX_SCAN_DEPTH);
  const maxDepth = Number.isFinite(maxDepthRaw) && maxDepthRaw >= 1 ? Math.floor(maxDepthRaw) : MAX_SCAN_DEPTH;
  const deadlineMs = Number.isFinite(opts.deadlineMs) ? opts.deadlineMs : null;

  const files = [];
  let truncated = false;
  let skippedSymlinks = 0;
  let skippedMinified = 0;
  let maxDepthHit = false;
  let timedOut = false;

  if (targetStat.isFile()) {
    const base = path.basename(targetAbs);
    const ext = path.extname(targetAbs).toLowerCase();
    if (SKIP_FILENAMES.has(base) || isMinifiedFilename(base)) {
      skippedMinified += 1;
    } else if (SCAN_EXTENSIONS.has(ext)) {
      files.push({ absPath: targetAbs, ext });
    }
    return { files, truncated, skippedSymlinks, skippedMinified, maxDepthHit, timedOut };
  }

  if (!targetStat.isDirectory()) {
    const err = new Error('Target path must be a regular file or directory');
    err.code = 'E_INVALID_INPUT';
    throw err;
  }

  const visitedDirs = new Set();
  if (targetStat && typeof targetStat.dev === 'number' && typeof targetStat.ino === 'number') {
    visitedDirs.add(`${targetStat.dev}:${targetStat.ino}`);
  }

  const stack = [{ dir: targetAbs, depth: 0 }];
  while (stack.length > 0) {
    if (deadlineMs !== null && Date.now() >= deadlineMs) {
      timedOut = true;
      truncated = true;
      return { files, truncated, skippedSymlinks, skippedMinified, maxDepthHit, timedOut };
    }
    const { dir: currentDir, depth } = stack.pop();
    let entries;
    try {
      entries = fs.readdirSync(currentDir).sort().reverse();
    } catch {
      continue;
    }
    for (const entryName of entries) {
      if (deadlineMs !== null && Date.now() >= deadlineMs) {
        timedOut = true;
        truncated = true;
        return { files, truncated, skippedSymlinks, skippedMinified, maxDepthHit, timedOut };
      }
      const entryPath = path.join(currentDir, entryName);
      let st;
      try {
        st = fs.lstatSync(entryPath);
      } catch {
        continue;
      }
      if (st.isSymbolicLink()) {
        skippedSymlinks += 1;
        continue;
      }
      if (st.isDirectory()) {
        if (SKIP_DIRS.has(entryName)) continue;
        if (depth + 1 > maxDepth) {
          maxDepthHit = true;
          continue;
        }
        const devIno = `${st.dev}:${st.ino}`;
        if (visitedDirs.has(devIno)) continue;
        visitedDirs.add(devIno);
        stack.push({ dir: entryPath, depth: depth + 1 });
      } else if (st.isFile()) {
        if (SKIP_FILENAMES.has(entryName) || isMinifiedFilename(entryName)) {
          skippedMinified += 1;
          continue;
        }
        const ext = path.extname(entryName).toLowerCase();
        if (!SCAN_EXTENSIONS.has(ext)) continue;
        if (files.length >= maxFiles) {
          truncated = true;
          return { files, truncated, skippedSymlinks, skippedMinified, maxDepthHit, timedOut };
        }
        files.push({ absPath: entryPath, ext });
      }
    }
  }

  return { files, truncated, skippedSymlinks, skippedMinified, maxDepthHit, timedOut };
}

function serializeScanCodeFindingsCsv(findings) {
  const header = 'file,line,emitter,event_name,code,severity,category,hard_block,leak_type,field,message';
  const rows = [header];
  for (const f of findings) {
    rows.push(
      [
        scrubStringValue(f.file || '', 240),
        f.line || '',
        scrubStringValue(f.emitter || '', 64),
        scrubStringValue(f.eventName || '', 120),
        f.code || '',
        f.severity || '',
        f.category || '',
        f.hardBlock ? 'true' : 'false',
        f.leakType || '',
        scrubStringValue(f.field || '', 120),
        scrubStringValue(f.message || '', 240),
      ]
        .map(escapeCsvCell)
        .join(',')
    );
  }
  return `${rows.join('\n')}\n`;
}

function runScanCode(params = {}, opts = {}) {
  const input = isPlainObject(params) ? params : {};
  const options = isPlainObject(opts) ? opts : {};
  const cwd = path.resolve(options.cwd || process.cwd());
  const targetArg = input.targetPath || input.path || '.';
  const maxFilesRaw = Number(input.maxFiles ?? options.maxFiles ?? MAX_SCAN_FILES);
  const maxFiles = Number.isFinite(maxFilesRaw)
    ? Math.max(1, Math.min(HARD_MAX_SCAN_FILES, Math.floor(maxFilesRaw)))
    : MAX_SCAN_FILES;

  const maxDepthRaw = Number(input.maxDepth ?? options.maxDepth ?? MAX_SCAN_DEPTH);
  const maxDepth = Number.isFinite(maxDepthRaw) && maxDepthRaw >= 1 ? Math.floor(maxDepthRaw) : MAX_SCAN_DEPTH;
  const timeoutMsRaw = Number(input.timeoutMs ?? options.timeoutMs ?? DEFAULT_SCAN_TIMEOUT_MS);
  const timeoutMs = Number.isFinite(timeoutMsRaw) && timeoutMsRaw >= 0 ? timeoutMsRaw : DEFAULT_SCAN_TIMEOUT_MS;
  const deadlineMs = timeoutMs > 0 ? Date.now() + timeoutMs : Date.now();

  const { absPath, displayPath, stat } = resolveContainedInputPath(targetArg, cwd, {
    root: input.root || options.root || null,
  });

  const collected = collectSourceFiles(absPath, stat, maxFiles, { maxDepth, deadlineMs });
  const {
    files,
    truncated: filesTruncated,
    skippedSymlinks,
    maxDepthHit,
  } = collected;
  let skippedMinified = collected.skippedMinified;
  let skippedBinary = 0;
  let timedOut = collected.timedOut;
  const baseForDisplay = stat.isDirectory() ? absPath : path.dirname(absPath);

  const allFindings = [];
  const leakTypes = new Set();
  let filesScanned = 0;
  let totalBytesScanned = 0;
  let emittersFound = 0;
  let bytesTruncated = false;

  for (const fileInfo of files) {
    if (Date.now() >= deadlineMs) {
      timedOut = true;
      break;
    }
    if (totalBytesScanned >= MAX_TOTAL_SCAN_BYTES) {
      bytesTruncated = true;
      break;
    }
    const relDisplay = toSafeDisplayPath(fileInfo.absPath, cwd) || toSafeDisplayPath(fileInfo.absPath, baseForDisplay);
    let content;
    try {
      content = readRegularFileBounded(
        fileInfo.absPath,
        MAX_SOURCE_FILE_BYTES,
        `source file ${relDisplay}`,
        input.root || options.root || null
      );
    } catch (err) {
      // Skip oversized single source files with an explicit advisory instead of crashing scan
      if (err && /exceeds .* byte limit/.test(String(err.message))) {
        allFindings.push({
          file: relDisplay,
          line: 1,
          emitter: null,
          eventName: null,
          code: 'file_size_limit_exceeded',
          severity: 'low',
          category: 'bounds',
          hardBlock: false,
          leakType: null,
          field: null,
          message: `Skipped source file exceeding ${MAX_SOURCE_FILE_BYTES} byte scan cap.`,
        });
        continue;
      }
      throw err;
    }

    if (isBinaryContent(content)) {
      skippedBinary += 1;
      continue;
    }
    if (isMinifiedSource(content)) {
      skippedMinified += 1;
      continue;
    }

    totalBytesScanned += Buffer.byteLength(content, 'utf8');
    filesScanned += 1;

    const scanned = scanCodeSource(content, relDisplay, fileInfo.ext);
    emittersFound += scanned.emittersFound;
    for (const lt of scanned.leakTypes) leakTypes.add(lt);
    for (const f of scanned.findings) allFindings.push(f);
  }

  const countsByCode = {};
  for (const f of allFindings) {
    countsByCode[f.code] = (countsByCode[f.code] || 0) + 1;
  }

  const leakFindings = allFindings.filter((f) => f.hardBlock === true);
  const leakCount = leakFindings.length;
  const violationCount = allFindings.filter(
    (f) => f.hardBlock === true || f.severity === 'high' || f.severity === 'medium'
  ).length;
  const sortedLeakTypes = Array.from(leakTypes).sort();

  const gate = leakCount > 0 ? 'HARD_BLOCK' : violationCount > 0 ? 'PUSHBACK' : 'PASS';
  const passed = gate === 'PASS';
  const safeGateNonOverridable = leakCount > 0;

  let inboxProposal = null;
  let inboxProposalLine = null;
  let inboxProposalBytes = 0;
  let pushbackEnvelope = null;
  let inboxEmitted = false;
  let inboxPath = null;

  if (leakCount > 0) {
    const sampleLocs = leakFindings.slice(0, 6).map((f) => `${f.file}:${f.line}(${f.leakType})`);
    const built = buildInboxProposal({
      command: 'scan-code',
      targetLabel: displayPath,
      leakCount,
      leakTypes: sortedLeakTypes,
      sampleLocations: sampleLocs,
    });
    inboxProposal = built.record;
    inboxProposalLine = built.line;
    inboxProposalBytes = built.bytes;
    pushbackEnvelope = built.pushbackEnvelope;

    if (input.emitInbox === true || options.emitInbox === true) {
      const emitted = emitInboxProposalVerified(cwd, inboxProposal);
      inboxEmitted = emitted.emitted;
      inboxPath = emitted.inboxPath;
    }
  }

  const summary = {
    filesScanned,
    filesTruncated: filesTruncated || bytesTruncated || timedOut,
    skippedSymlinks,
    skippedBinary,
    skippedMinified,
    maxDepthHit,
    timedOut,
    emittersFound,
    invalidNameCount: countsByCode.invalid_event_name || 0,
    dynamicNameCount: countsByCode.dynamic_event_name || 0,
    missingSchemaVersionCount: countsByCode.missing_schema_version || 0,
    invalidSchemaVersionCount: countsByCode.invalid_schema_version || 0,
    missingIdempotencyKeyCount: countsByCode.missing_idempotency_key || 0,
    invalidIdempotencyKeyCount: countsByCode.invalid_idempotency_key || 0,
    silentDropCatchCount: countsByCode.silent_drop_catch || 0,
    reactUseEffectDoubleFireCount: countsByCode.react_useeffect_double_fire || 0,
    leakCount,
    leakTypes: sortedLeakTypes,
    violationCount,
    totalFindings: allFindings.length,
  };

  let artifactPath = null;
  const writeArtifact = input.noArtifact !== true && options.noArtifact !== true;
  if (writeArtifact) {
    const requestedOut = input.outPath || options.outPath || null;
    const requestedFmt = String(input.artifactFormat || options.artifactFormat || '').toLowerCase();
    const isCsv =
      requestedFmt === 'csv' || (typeof requestedOut === 'string' && requestedOut.toLowerCase().endsWith('.csv'));
    const defaultName = `track-audit-scan-code-${sha256Short(`${displayPath}:${filesScanned}:${allFindings.length}`)}.${
      isCsv ? 'csv' : 'json'
    }`;
    const artifactBody = isCsv
      ? serializeScanCodeFindingsCsv(allFindings)
      : `${JSON.stringify(
          scrubValue({
            command: 'scan-code',
            target: displayPath,
            gate,
            passed,
            safeGateNonOverridable,
            summary,
            byCode: countsByCode,
            findings: allFindings,
            inboxProposal,
          }),
          null,
          2
        )}\n`;
    const written = writeContainedArtifact(requestedOut, artifactBody, cwd, defaultName);
    artifactPath = written.relPath;
  }

  return {
    ok: true,
    command: 'scan-code',
    target: displayPath,
    gate,
    passed,
    safeGateNonOverridable,
    summary,
    byCode: countsByCode,
    findings: allFindings,
    inboxProposal,
    inboxProposalLine,
    inboxProposalBytes,
    inboxEmitted,
    ...(inboxPath ? { inboxPath } : {}),
    pushbackEnvelope,
    artifactPath,
  };
}

// ---------------------------------------------------------------------------
// Subcommand 2: `audit-events`
// ---------------------------------------------------------------------------

function walkEventForLeaks(node, pathPrefix, onLeak, depth = 0, seen = new WeakSet(), state = { nodes: 0 }) {
  if (depth > MAX_OBJECT_WALK_DEPTH || state.nodes >= MAX_WALK_NODES) return;
  state.nodes += 1;
  if (node === null || node === undefined || typeof node === 'boolean') return;

  if (typeof node === 'string' || typeof node === 'number') {
    const valLeak = detectSensitiveLeak(node);
    if (valLeak) {
      onLeak({
        code: 'sensitive_event_value',
        leakType: valLeak,
        field: pathPrefix || '$',
      });
    }
    return;
  }

  if (typeof node === 'object') {
    if (seen.has(node)) return;
    seen.add(node);
    try {
      if (Array.isArray(node)) {
        for (let i = 0; i < node.length; i += 1) {
          if (state.nodes >= MAX_WALK_NODES) break;
          walkEventForLeaks(node[i], `${pathPrefix}[${i}]`, onLeak, depth + 1, seen, state);
        }
        return;
      }

      for (const [key, val] of Object.entries(node)) {
        if (state.nodes >= MAX_WALK_NODES) break;
        const keyValLeak = detectSensitiveLeak(key);
        const safeKey = keyValLeak ? '[redacted-key]' : sanitizeText(key, 64);
        const nextPath = pathPrefix ? `${pathPrefix}.${safeKey}` : safeKey;
        const keyLeak = detectSensitiveKey(key) || keyValLeak;
        if (keyLeak) {
          onLeak({
            code: 'sensitive_property_key',
            leakType: keyLeak,
            field: nextPath,
          });
        }
        walkEventForLeaks(val, nextPath, onLeak, depth + 1, seen, state);
      }
    } finally {
      seen.delete(node);
    }
  }
}

function serializeAuditEventsFindingsCsv(findings) {
  const header = 'line,event_name,code,severity,category,hard_block,leak_type,field,message';
  const rows = [header];
  for (const f of findings) {
    rows.push(
      [
        f.line || '',
        scrubStringValue(f.eventName || '', 120),
        f.code || '',
        f.severity || '',
        f.category || '',
        f.hardBlock ? 'true' : 'false',
        f.leakType || '',
        scrubStringValue(f.field || '', 120),
        scrubStringValue(f.message || '', 240),
      ]
        .map(escapeCsvCell)
        .join(',')
    );
  }
  return `${rows.join('\n')}\n`;
}

function runAuditEvents(params = {}, opts = {}) {
  const input = isPlainObject(params) ? params : {};
  const options = isPlainObject(opts) ? opts : {};
  const cwd = path.resolve(options.cwd || process.cwd());
  const targetArg = input.inputPath || input.jsonlPath || input.path;

  if (!targetArg) {
    const err = new Error('audit-events requires a <jsonl-path> (or --input <jsonl-path>)');
    err.code = 'E_MISSING_INPUT';
    throw err;
  }

  const maxLinesRaw = Number(input.maxLines ?? options.maxLines ?? MAX_EVENTS_LINES);
  const maxLines = Number.isFinite(maxLinesRaw)
    ? Math.max(1, Math.min(MAX_EVENTS_LINES, Math.floor(maxLinesRaw)))
    : MAX_EVENTS_LINES;

  const maxDupRatePctRaw = Number(input.maxDupRatePct ?? options.maxDupRatePct ?? 0);
  const maxDupRatePct = Number.isFinite(maxDupRatePctRaw) && maxDupRatePctRaw >= 0 ? maxDupRatePctRaw : 0;
  const timeoutMsRaw = Number(input.timeoutMs ?? options.timeoutMs ?? DEFAULT_SCAN_TIMEOUT_MS);
  const timeoutMs = Number.isFinite(timeoutMsRaw) && timeoutMsRaw >= 0 ? timeoutMsRaw : DEFAULT_SCAN_TIMEOUT_MS;
  const deadlineMs = timeoutMs > 0 ? Date.now() + timeoutMs : Date.now();

  const { absPath, displayPath, stat } = resolveContainedInputPath(targetArg, cwd, {
    root: input.root || options.root || null,
  });

  if (!stat.isFile()) {
    const err = new Error(`audit-events target must be a regular file: ${displayPath}`);
    err.code = 'E_INVALID_INPUT';
    throw err;
  }

  const rawText = readRegularFileBounded(
    absPath,
    MAX_EVENTS_FILE_BYTES,
    `JSONL events sample ${displayPath}`,
    input.root || options.root || null
  );

  const rawLines = rawText.split(/\r?\n/);
  const nonEmptyEntries = [];
  for (let i = 0; i < rawLines.length; i += 1) {
    const trimmed = rawLines[i].trim();
    if (!trimmed) continue;
    nonEmptyEntries.push({ lineNo: i + 1, raw: trimmed });
  }

  const totalNonEmptyLines = nonEmptyEntries.length;
  const linesTruncated = totalNonEmptyLines > maxLines;
  const toAudit = linesTruncated ? nonEmptyEntries.slice(0, maxLines) : nonEmptyEntries;

  const findings = [];
  const leakTypes = new Set();
  const seenIdempotencyKeys = new Map();
  const duplicateKeyCounts = new Map();

  let validEvents = 0;
  let invalidJsonLines = 0;
  let parsedEventCount = 0;
  let duplicateEventCount = 0;
  let skippedOversizedLines = 0;
  let timedOut = false;

  for (const entry of toAudit) {
    if (Date.now() >= deadlineMs) {
      timedOut = true;
      break;
    }
    const { lineNo, raw } = entry;
    if (Buffer.byteLength(raw, 'utf8') > MAX_EVENT_LINE_BYTES) {
      skippedOversizedLines += 1;
      findings.push({
        line: lineNo,
        eventName: null,
        code: 'oversized_event_line',
        severity: 'high',
        category: 'bounds',
        hardBlock: false,
        leakType: null,
        field: null,
        message: `Line ${lineNo} exceeds ${MAX_EVENT_LINE_BYTES} byte single-event cap and was skipped.`,
      });
      const prefixLeak = detectSensitiveLeak(raw.slice(0, 16384));
      if (prefixLeak) {
        leakTypes.add(prefixLeak);
        findings.push({
          line: lineNo,
          eventName: null,
          code: 'sensitive_event_value',
          severity: 'critical',
          category: 'privacy',
          hardBlock: true,
          leakType: prefixLeak,
          field: '$raw',
          message: `Detected ${prefixLeak} inside oversized JSONL line ${lineNo} [REDACTED].`,
        });
      }
      continue;
    }
    let ev;
    try {
      ev = JSON.parse(raw);
    } catch {
      invalidJsonLines += 1;
      findings.push({
        line: lineNo,
        eventName: null,
        code: 'invalid_json_line',
        severity: 'high',
        category: 'schema',
        hardBlock: false,
        leakType: null,
        field: null,
        message: `Line ${lineNo} is not valid JSON.`,
      });
      // Fail-closed: still scan malformed line for PII/CUI/PHI/PAN/secrets without echoing raw line
      const rawLineLeak = detectSensitiveLeak(raw);
      if (rawLineLeak) {
        leakTypes.add(rawLineLeak);
        findings.push({
          line: lineNo,
          eventName: null,
          code: 'sensitive_event_value',
          severity: 'critical',
          category: 'privacy',
          hardBlock: true,
          leakType: rawLineLeak,
          field: '$raw',
          message: `Detected ${rawLineLeak} inside malformed JSONL line ${lineNo} [REDACTED].`,
        });
      }
      continue;
    }

    if (!isPlainObject(ev)) {
      invalidJsonLines += 1;
      findings.push({
        line: lineNo,
        eventName: null,
        code: 'invalid_json_line',
        severity: 'high',
        category: 'schema',
        hardBlock: false,
        leakType: null,
        field: null,
        message: `Line ${lineNo} must be a JSON object.`,
      });
      // Fail-closed: scan non-object JSON line (e.g. array/string literal) for PII/CUI/PHI/PAN/secrets
      const nonObjLeak = detectSensitiveLeak(raw);
      if (nonObjLeak) {
        leakTypes.add(nonObjLeak);
        findings.push({
          line: lineNo,
          eventName: null,
          code: 'sensitive_event_value',
          severity: 'critical',
          category: 'privacy',
          hardBlock: true,
          leakType: nonObjLeak,
          field: '$raw',
          message: `Detected ${nonObjLeak} inside non-object JSONL line ${lineNo} [REDACTED].`,
        });
      }
      continue;
    }

    parsedEventCount += 1;
    let eventClean = true;

    // 1. Typed Event Contract: `name` (snake_case object_action)
    const rawName = ev.name;
    const safeEventName =
      typeof rawName === 'string'
        ? detectSensitiveLeak(rawName)
          ? '[redacted-event-name]'
          : sanitizeText(rawName, 64)
        : null;

    if (typeof rawName !== 'string' || !rawName.trim()) {
      eventClean = false;
      findings.push({
        line: lineNo,
        eventName: null,
        code: 'missing_event_name',
        severity: 'high',
        category: 'schema',
        hardBlock: false,
        leakType: null,
        field: 'name',
        message: `Event on line ${lineNo} is missing required string "name".`,
      });
    } else if (!isValidEventName(rawName)) {
      eventClean = false;
      findings.push({
        line: lineNo,
        eventName: safeEventName,
        code: 'invalid_event_name',
        severity: 'medium',
        category: 'schema',
        hardBlock: false,
        leakType: null,
        field: 'name',
        message: `Event name "${safeEventName}" on line ${lineNo} violates snake_case object_action format.`,
      });
    }

    // 2. Typed Event Contract: integer `schemaVersion >= 1`
    const hasSv = Object.prototype.hasOwnProperty.call(ev, 'schemaVersion')
      ? 'schemaVersion'
      : Object.prototype.hasOwnProperty.call(ev, 'schema_version')
        ? 'schema_version'
        : null;
    if (!hasSv) {
      eventClean = false;
      findings.push({
        line: lineNo,
        eventName: safeEventName,
        code: 'missing_schema_version',
        severity: 'high',
        category: 'schema',
        hardBlock: false,
        leakType: null,
        field: 'schemaVersion',
        message: `Event on line ${lineNo} is missing required integer schemaVersion >= 1.`,
      });
    } else {
      const svVal = ev[hasSv];
      if (typeof svVal !== 'number' || !Number.isInteger(svVal) || svVal < 1) {
        eventClean = false;
        findings.push({
          line: lineNo,
          eventName: safeEventName,
          code: 'invalid_schema_version',
          severity: 'high',
          category: 'schema',
          hardBlock: false,
          leakType: null,
          field: hasSv,
          message: `Event on line ${lineNo} has invalid schemaVersion (must be integer >= 1).`,
        });
      }
    }

    // 3. Typed Event Contract: non-empty `idempotencyKey` + 4. duplicate rate
    const hasIk = Object.prototype.hasOwnProperty.call(ev, 'idempotencyKey')
      ? 'idempotencyKey'
      : Object.prototype.hasOwnProperty.call(ev, 'idempotency_key')
        ? 'idempotency_key'
        : null;
    if (!hasIk) {
      eventClean = false;
      findings.push({
        line: lineNo,
        eventName: safeEventName,
        code: 'missing_idempotency_key',
        severity: 'high',
        category: 'deduplication',
        hardBlock: false,
        leakType: null,
        field: 'idempotencyKey',
        message: `Event on line ${lineNo} is missing required non-empty idempotencyKey.`,
      });
    } else {
      const ikVal = ev[hasIk];
      if (typeof ikVal !== 'string' || !ikVal.trim()) {
        eventClean = false;
        findings.push({
          line: lineNo,
          eventName: safeEventName,
          code: 'invalid_idempotency_key',
          severity: 'high',
          category: 'deduplication',
          hardBlock: false,
          leakType: null,
          field: hasIk,
          message: `Event on line ${lineNo} has empty or non-string idempotencyKey.`,
        });
      } else {
        const trimmedKey = ikVal.trim();
        const keyDigest = `sha256:${sha256Short(trimmedKey)}`;
        const safeKeyLabel = detectSensitiveLeak(trimmedKey) ? keyDigest : sanitizeText(trimmedKey, 48);
        if (seenIdempotencyKeys.has(trimmedKey)) {
          eventClean = false;
          duplicateEventCount += 1;
          const prev = seenIdempotencyKeys.get(trimmedKey);
          prev.count += 1;
          duplicateKeyCounts.set(keyDigest, {
            keyLabel: safeKeyLabel,
            firstLine: prev.firstLine,
            count: prev.count,
          });
          findings.push({
            line: lineNo,
            eventName: safeEventName,
            code: 'duplicate_idempotency_key',
            severity: 'high',
            category: 'deduplication',
            hardBlock: false,
            leakType: null,
            field: hasIk,
            message: `Duplicate idempotencyKey (${safeKeyLabel}) on line ${lineNo}; first seen on line ${prev.firstLine}.`,
          });
        } else {
          seenIdempotencyKeys.set(trimmedKey, { count: 1, firstLine: lineNo });
        }
      }
    }

    // 5. Explicit `piiScrubbed: false` flag check
    if (ev.piiScrubbed === false || ev.pii_scrubbed === false) {
      eventClean = false;
      findings.push({
        line: lineNo,
        eventName: safeEventName,
        code: 'pii_scrubbed_false',
        severity: 'high',
        category: 'privacy',
        hardBlock: false,
        leakType: null,
        field: 'piiScrubbed',
        message: `Event on line ${lineNo} declares piiScrubbed=false.`,
      });
    }

    // 6. Recursive PII/CUI/PHI/PAN/secret scan across all keys and values
    const seenEventLeaks = new Set();
    walkEventForLeaks(ev, '', (leak) => {
      const dedupeKey = `${leak.code}:${leak.field}:${leak.leakType}`;
      if (seenEventLeaks.has(dedupeKey)) return;
      seenEventLeaks.add(dedupeKey);
      eventClean = false;
      leakTypes.add(leak.leakType);
      findings.push({
        line: lineNo,
        eventName: safeEventName,
        code: leak.code,
        severity: 'critical',
        category: 'privacy',
        hardBlock: true,
        leakType: leak.leakType,
        field: leak.field,
        message: `Detected ${leak.leakType} in field "${leak.field}" on line ${lineNo} [REDACTED].`,
      });
    });

    if (eventClean) {
      validEvents += 1;
    }
  }

  const countsByCode = {};
  for (const f of findings) {
    countsByCode[f.code] = (countsByCode[f.code] || 0) + 1;
  }

  const duplicateRatePct =
    parsedEventCount > 0 ? roundTo((duplicateEventCount / parsedEventCount) * 100, 4) || 0 : 0;
  const duplicateThresholdBreached = duplicateEventCount > 0 && duplicateRatePct > maxDupRatePct;

  const leakFindings = findings.filter((f) => f.hardBlock === true);
  const leakCount = leakFindings.length;
  const nonDupViolationCount = findings.filter(
    (f) => f.code !== 'duplicate_idempotency_key' && (f.hardBlock === true || f.severity === 'high' || f.severity === 'medium')
  ).length;
  const violationCount = nonDupViolationCount + (duplicateThresholdBreached ? duplicateEventCount : 0);
  const sortedLeakTypes = Array.from(leakTypes).sort();

  const gate = leakCount > 0 ? 'HARD_BLOCK' : violationCount > 0 ? 'PUSHBACK' : 'PASS';
  const passed = gate === 'PASS';
  const safeGateNonOverridable = leakCount > 0;

  let inboxProposal = null;
  let inboxProposalLine = null;
  let inboxProposalBytes = 0;
  let pushbackEnvelope = null;
  let inboxEmitted = false;
  let inboxPath = null;

  if (leakCount > 0) {
    const sampleLocs = leakFindings.slice(0, 6).map((f) => `${displayPath}:L${f.line}(${f.leakType})`);
    const built = buildInboxProposal({
      command: 'audit-events',
      targetLabel: displayPath,
      leakCount,
      leakTypes: sortedLeakTypes,
      sampleLocations: sampleLocs,
    });
    inboxProposal = built.record;
    inboxProposalLine = built.line;
    inboxProposalBytes = built.bytes;
    pushbackEnvelope = built.pushbackEnvelope;

    if (input.emitInbox === true || options.emitInbox === true) {
      const emitted = emitInboxProposalVerified(cwd, inboxProposal);
      inboxEmitted = emitted.emitted;
      inboxPath = emitted.inboxPath;
    }
  }

  const duplicateKeySamples = Array.from(duplicateKeyCounts.values())
    .sort((a, b) => b.count - a.count)
    .slice(0, 20);

  const summary = {
    linesEvaluated: toAudit.length,
    totalNonEmptyLines,
    linesTruncated: linesTruncated || timedOut,
    skippedOversizedLines,
    timedOut,
    parsedEventCount,
    validEvents,
    invalidJsonLines,
    missingNameCount: countsByCode.missing_event_name || 0,
    invalidNameCount: countsByCode.invalid_event_name || 0,
    missingSchemaVersionCount: countsByCode.missing_schema_version || 0,
    invalidSchemaVersionCount: countsByCode.invalid_schema_version || 0,
    missingIdempotencyKeyCount: countsByCode.missing_idempotency_key || 0,
    invalidIdempotencyKeyCount: countsByCode.invalid_idempotency_key || 0,
    uniqueIdempotencyKeys: seenIdempotencyKeys.size,
    duplicateEventCount,
    duplicateKeyCount: duplicateKeyCounts.size,
    duplicateRatePct,
    maxDupRatePct,
    leakCount,
    leakTypes: sortedLeakTypes,
    violationCount,
    totalFindings: findings.length,
  };

  let artifactPath = null;
  const writeArtifact = input.noArtifact !== true && options.noArtifact !== true;
  if (writeArtifact) {
    const requestedOut = input.outPath || options.outPath || null;
    const requestedFmt = String(input.artifactFormat || options.artifactFormat || '').toLowerCase();
    const isCsv =
      requestedFmt === 'csv' || (typeof requestedOut === 'string' && requestedOut.toLowerCase().endsWith('.csv'));
    const defaultName = `track-audit-events-${sha256Short(`${displayPath}:${toAudit.length}:${findings.length}`)}.${
      isCsv ? 'csv' : 'json'
    }`;
    const artifactBody = isCsv
      ? serializeAuditEventsFindingsCsv(findings)
      : `${JSON.stringify(
          scrubValue({
            command: 'audit-events',
            target: displayPath,
            gate,
            passed,
            safeGateNonOverridable,
            summary,
            byCode: countsByCode,
            duplicateKeySamples,
            findings,
            inboxProposal,
          }),
          null,
          2
        )}\n`;
    const written = writeContainedArtifact(requestedOut, artifactBody, cwd, defaultName);
    artifactPath = written.relPath;
  }

  return {
    ok: true,
    command: 'audit-events',
    target: displayPath,
    gate,
    passed,
    safeGateNonOverridable,
    summary,
    byCode: countsByCode,
    duplicateKeySamples,
    findings,
    inboxProposal,
    inboxProposalLine,
    inboxProposalBytes,
    inboxEmitted,
    ...(inboxPath ? { inboxPath } : {}),
    pushbackEnvelope,
    artifactPath,
  };
}

// ---------------------------------------------------------------------------
// CLI Argument Parser & Entrypoint
// ---------------------------------------------------------------------------

const BOOLEAN_FLAGS = new Set(['help', 'h', 'emit-inbox', 'no-artifact', 'fail-on-gate', 'json', 'toon']);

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
    'MeasureUp Gate 1 (Instrumented-Clean) Event-Schema & Telemetry-Leak Auditor',
    '',
    'Usage:',
    '  node engine/track-audit.js <subcommand> <path> [options]',
    '',
    'Subcommands:',
    '  scan-code <path>       Scan bounded source files (.js/.ts/.tsx/.jsx/.py/.rs/.go)',
    '                         for analytics emitters (analytics.track, posthog.capture,',
    '                         amplitude.track, mixpanel.track, trackEvent, logEvent),',
    '                         verifying snake_case object_action names, schemaVersion,',
    '                         idempotencyKey, silent-drop empty catch {}, React useEffect',
    '                         double-fire hazards, and PII/CUI/PHI/PAN/secret leaks.',
    '                         Flags: --max-files <n> --out <path> --artifact-format json|csv',
    '                                --no-artifact --emit-inbox --root <dir> --cwd <dir>',
    '                                --fail-on-gate --format json|toon --toon --json',
    '  audit-events <jsonl>   Validate bounded JSONL event samples (up to 10,000 lines,',
    '                         O_NOFOLLOW) against the 6-point Typed Event Contract:',
    '                         snake_case name, integer schemaVersion >= 1, non-empty',
    '                         idempotencyKey, duplicate rate, and zero PII/CUI/PHI/PAN/secrets.',
    '                         Flags: --input <jsonl> --max-lines <n> --max-dup-rate-pct <n>',
    '                                --out <path> --artifact-format json|csv --no-artifact',
    '                                --emit-inbox --root <dir> --cwd <dir> --fail-on-gate',
    '                                --format json|toon --toon --json',
    '',
    'Hard Invariants:',
    '  - PII/CUI/PHI/PAN/secret leaks set gate="HARD_BLOCK", safeGateNonOverridable=true,',
    '    never echo raw leaked values, and include a redacted <4096B LF-only',
    '    .rainmaker-inbox.jsonl P0-MUST-FIX proposal (written only with --emit-inbox).',
    '  - Compact scrubbed JSON (default) or opt-in TOON (--format toon / --toon) stdout',
    '    capped strictly at <= 8192 bytes (8 KiB).',
    '  - Full redacted findings CSV/JSON written to .local/ or contained --out (O_NOFOLLOW).',
  ].join('\n');
}

function runCli(argv = process.argv.slice(2), opts = {}) {
  const { command, positional, flags } = parseCliArgs(argv);

  if (!command || command === '--help' || command === '-h' || command === 'help' || flags.help) {
    return { exitCode: 0, stdout: `${buildHelpText()}\n`, stderr: '' };
  }

  const cwd = path.resolve(flags.cwd || opts.cwd || process.cwd());
  const commonOpts = {
    cwd,
    root: flags.root || opts.root || null,
    emitInbox: flags['emit-inbox'] === true,
    noArtifact: flags['no-artifact'] === true,
    outPath: flags.out || null,
    artifactFormat: flags['artifact-format'] || null,
  };

  try {
    const outputFormat = resolveCliOutputFormat(flags, 'json');
    let result;
    if (command === 'scan-code') {
      const targetPath = flags.input || positional[0] || '.';
      result = runScanCode(
        {
          targetPath,
          ...(flags['max-files'] !== undefined ? { maxFiles: Number(flags['max-files']) } : {}),
        },
        commonOpts
      );
    } else if (command === 'audit-events') {
      const inputPath = flags.input || positional[0];
      result = runAuditEvents(
        {
          inputPath,
          ...(flags['max-lines'] !== undefined ? { maxLines: Number(flags['max-lines']) } : {}),
          ...(flags['max-dup-rate-pct'] !== undefined
            ? { maxDupRatePct: Number(flags['max-dup-rate-pct']) }
            : {}),
        },
        commonOpts
      );
    } else {
      throw new Error(`Unknown subcommand "${command}". Run with --help to see supported subcommands.`);
    }

    // Reserve 1 byte for trailing LF so total stdout byte length is strictly <= 8192 bytes.
    const serialized =
      outputFormat === 'toon'
        ? formatBoundedToon(result, MAX_TOON_OUTPUT_BYTES - 1)
        : formatBoundedJson(result, MAX_STDOUT_JSON_BYTES - 1);
    const stdout = `${serialized}\n`;
    const exitCode = flags['fail-on-gate'] === true && !result.passed ? 2 : 0;
    return { exitCode, stdout, stderr: '' };
  } catch (err) {
    const errPayload = {
      ok: false,
      command: scrubStringValue(String(command || 'track-audit'), 64) || 'track-audit',
      code: (err && err.code) || 'E_TRACK_AUDIT',
      error: scrubStringValue(err && err.message ? err.message : String(err), 320) || 'Track audit error',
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
  MAX_EVENTS_LINES,
  MAX_SCAN_FILES,
  DEFAULT_LOCAL_DIR,
  SCAN_EXTENSIONS,
  SNAKE_CASE_OBJECT_ACTION_RE,
  isValidEventName,
  detectSensitiveKey,
  detectSensitiveLeak,
  buildInboxProposal,
  resolveContainedOutputPath,
  writeContainedArtifact,
  scrubValue,
  formatBoundedJson,
  formatBoundedToon,
  scanCodeSource,
  runScanCode,
  runAuditEvents,
  parseCliArgs,
  buildHelpText,
  runCli,
};
