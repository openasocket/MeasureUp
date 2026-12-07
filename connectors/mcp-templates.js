#!/usr/bin/env node
'use strict';
/**
 * MeasureUp Declarative Read-Only Analytics/SQL MCP Connector Validator & Untrusted Data Fencer
 * (Zero External Dependencies — Node >=18 built-ins + hooks/ledger.js + lib/fs-safe.js).
 *
 * Security Invariants:
 *   - INV-16 Env-Var-Only Auth: `requiredEnvVars` / `optionalEnvVars` MUST be uppercase env-var
 *     identifiers (`^[A-Z][A-Z0-9_]{1,63}$`). Zero raw API keys, tokens, DSN passwords, PII,
 *     or URLs anywhere in connector configs (verified via multi-view `findSensitiveViolation`
 *     plus connector-specific credential detectors).
 *   - Strict Read-Only Allowlist: `readOnly: true` required; mutating tool names
 *     (`create|update|delete|write|drop|alter|mutate|charge|refund|exec`, etc.) fail closed.
 *   - Bounded Row & Payload Caps: `maxRows <= 500`, `maxResponseBytes <= 16384` (default `8192`),
 *     and CLI stdout/stderr strictly capped at `<= 8192` UTF-8 bytes including trailing LF.
 *   - Untrusted Payload Fencing: every external MCP payload is scrubbed of ANSI/invisible/bidi
 *     chars, closing `<untrusted_external_human_data>` escape attempts, `[CREW-*]` / `[MEASUREUP-*]`
 *     wire tags, and PII/CUI/PHI/PAN/secrets, deterministically truncated to `<= maxBytes`,
 *     and wrapped in `<untrusted_external_human_data source="...">...</untrusted_external_human_data>`.
 *   - Enclave Fail-Closed: external MCP connectors MUST declare `enclaveAllowed: false` and fail
 *     closed whenever `--enclave` (`options.enclave === true`, CMMC/FinSec/HIPAA) is active.
 */

const fs = require('node:fs');
const path = require('node:path');

const {
  stripInvisibleChars,
  buildInspectionViews,
  findSensitiveViolation,
  sanitizeText,
} = require('../hooks/ledger');
const {
  isPlainObject,
  assertNotSymlinkIfExists,
  assertNoAncestorSymlinks,
  readJsonObjectBounded,
} = require('../lib/fs-safe');

const SCHEMA_VERSION = 1;
const DEFAULT_MAX_ROWS = 500;
const MAX_ROWS_CEILING = 500;
const DEFAULT_MAX_RESPONSE_BYTES = 8192;
const MAX_RESPONSE_BYTES_CEILING = 16384;
const MIN_RESPONSE_BYTES = 256;
const MAX_STDOUT_JSON_BYTES = 8192;
const MAX_TEMPLATE_FILE_BYTES = 64 * 1024;
const MAX_SQL_BYTES = 32 * 1024;
const MAX_FENCE_INPUT_BYTES = 256 * 1024;
const MAX_TOOLS_COUNT = 64;
const MAX_OBJECT_WALK_DEPTH = 16;
const MAX_WALK_NODES = 100000;
const MAX_SQL_PAREN_DEPTH = 64;

const DEFAULT_FENCING_TAG = 'untrusted_external_human_data';
const DEFAULT_TEMPLATES_DIR = path.join(__dirname, 'templates');

const ENV_VAR_NAME_RE = /^[A-Z][A-Z0-9_]{1,63}$/;
const CONNECTOR_ID_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/;
const TOOL_NAME_RE = /^[a-zA-Z][a-zA-Z0-9_.:-]{0,127}$/;
const CONTROL_CHAR_RE = /[\x00-\x1F\x7F-\x9F]/;

// ANSI escape sequences (CSI, OSC, 2-byte ESC, 8-bit CSI).
const ANSI_ESCAPE_RE =
  /(?:\x1B\[[0-?]*[ -/]*[@-~]|\x1B\][^\x07\x1B]*(?:\x07|\x1B\\)|\x1B[@-Z\\-_]|\x9B[0-?]*[ -/]*[@-~])/g;

// Complementary connector credential patterns beyond hooks/ledger.js (always checked multi-view).
const CONNECTOR_SECRET_PATTERNS = Object.freeze([
  {
    name: 'uri-credentials',
    re: /(?<![A-Za-z0-9+.-])[a-z][a-z0-9+.-]{0,31}:\/\/[^/\s"'<>:@]+:[^/\s"'<>@]*@/i,
  },
  {
    name: 'dsn-uri',
    re: /(?<![A-Za-z0-9+.-])[a-z][a-z0-9+.-]{0,31}:\/\/[^\s"'<>]+/i,
  },
  {
    name: 'dsn-kv-secret',
    re: /(?<=^|[\s;?&,{[(])["']?(?:password|passwd|pwd|(?:x[_-]?)?api[_-]?key|secret(?:[_-]?key)?|access[_-]?token|auth[_-]?token|token|client[_-]?secret|service[_-]?account[_-]?secret|private[_-]?key|passphrase|signing[_-]?secret)["']?\s*[:=]\s*(?:"[^"\n]{3,}"|'[^'\n]{3,}'|[^\s"'&,;}\])]{3,})/i,
  },
  {
    name: 'posthog-key',
    re: /\bph[xcpi]_[A-Za-z0-9_-]{16,}\b/,
  },
  {
    name: 'jwt-token',
    re: /\beyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/,
  },
  {
    name: 'auth-header',
    re: /\b(?:Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{12,}(?=$|[\s"'<>;,)}\]])/i,
  },
  {
    name: 'stripe-webhook-secret',
    re: /\bwhsec_[A-Za-z0-9_-]{16,}\b/,
  },
  {
    name: 'prefixed-secret-key',
    re: /\b(?:sk|rk|pk|api|tok|key|mp|amp|whsec)_(?:live|test|prod|dev|secret|readonly)_[A-Za-z0-9_-]{12,}\b/i,
  },
  {
    name: 'sendgrid-key',
    re: /\bSG\.[A-Za-z0-9_-]{16,}\.[A-Za-z0-9_-]{16,}\b/,
  },
  {
    name: 'gitlab-token',
    re: /\bglpat-[A-Za-z0-9_-]{16,}\b/,
  },
  {
    name: 'huggingface-token',
    re: /\bhf_[A-Za-z0-9]{20,}\b/,
  },
]);

const CONNECTOR_SECRET_GLOBAL_RE = new RegExp(
  CONNECTOR_SECRET_PATTERNS.map((p) => `(?:${p.re.source})`).join('|'),
  'gi'
);

const FORBIDDEN_PROTO_KEYS = Object.freeze(new Set(['__proto__', 'constructor', 'prototype']));

const ALLOWED_TOP_LEVEL_KEYS = Object.freeze(
  new Set([
    'schemaVersion',
    'id',
    'displayName',
    'readOnly',
    'enclaveAllowed',
    'requiredEnvVars',
    'optionalEnvVars',
    'readOnlyToolsAllowlist',
    'maxRows',
    'maxResponseBytes',
    'fencingTag',
    'guardrails',
    'profiles',
    'notes',
  ])
);

const ALLOWED_PROFILE_KEYS = Object.freeze(
  new Set([
    'displayName',
    'readOnly',
    'enclaveAllowed',
    'requiredEnvVars',
    'optionalEnvVars',
    'readOnlyToolsAllowlist',
    'maxRows',
    'maxResponseBytes',
    'fencingTag',
    'guardrails',
    'notes',
  ])
);

const ALLOWED_GUARDRAIL_KEYS = Object.freeze(
  new Set([
    'read_only',
    'dry_run',
    'selectOnly',
    'singleStatementOnly',
    'requireLimit',
  ])
);

// Normalized lowercase alphanumeric property names that must never hold inline credential values.
const FORBIDDEN_INLINE_CREDENTIAL_KEYS = Object.freeze(
  new Set([
    'apikey',
    'apisecret',
    'apitoken',
    'accesskey',
    'accesskeyid',
    'secretaccesskey',
    'serviceaccountkey',
    'secret',
    'secretkey',
    'signingsecret',
    'password',
    'passwd',
    'pwd',
    'passphrase',
    'token',
    'accesstoken',
    'authtoken',
    'oauthtoken',
    'sessiontoken',
    'refreshtoken',
    'privatekey',
    'auth',
    'authorization',
    'headers',
    'env',
    'environment',
    'xapikey',
    'credential',
    'credentials',
    'creds',
    'dsn',
    'connectionstring',
    'url',
    'endpoint',
    'uri',
    'serviceaccountsecret',
    'clientsecret',
    'webhooksecret',
    'bearer',
    'basicauth',
    'stripekey',
    'stripereadonlykey',
    'posthogkey',
    'posthogapikey',
    'amplitudekey',
    'amplitudeapikey',
    'amplitudesecretkey',
    'mixpanelsecret',
    'mixpanelserviceaccountsecret',
    'postgresreadonlydsn',
    'googleapplicationcredentials',
  ])
);

const MUTATING_EXACT_TOKENS = Object.freeze(
  new Set([
    'create',
    'created',
    'creating',
    'update',
    'updated',
    'updating',
    'upsert',
    'upserted',
    'upserting',
    'delete',
    'deleted',
    'deleting',
    'remove',
    'removed',
    'removing',
    'destroy',
    'destroyed',
    'destroying',
    'purge',
    'purged',
    'purging',
    'write',
    'writer',
    'writing',
    'overwrite',
    'overwritten',
    'overwriting',
    'drop',
    'dropped',
    'dropping',
    'alter',
    'altered',
    'altering',
    'mutate',
    'mutated',
    'mutating',
    'mutation',
    'charge',
    'charged',
    'charging',
    'refund',
    'refunded',
    'refunding',
    'exec',
    'execute',
    'executed',
    'executing',
    'insert',
    'inserted',
    'inserting',
    'merge',
    'merged',
    'merging',
    'patch',
    'patched',
    'patching',
    'put',
    'post',
    'posted',
    'posting',
    'grant',
    'granted',
    'granting',
    'revoke',
    'revoked',
    'revoking',
    'truncate',
    'truncated',
    'truncating',
    'modify',
    'modified',
    'modifying',
    'edit',
    'edited',
    'editing',
    'set',
    'reset',
    'transfer',
    'transferred',
    'transferring',
    'payout',
    'payouts',
    'cancel',
    'canceled',
    'cancelled',
    'canceling',
    'cancelling',
    'void',
    'voided',
    'voiding',
    'commit',
    'rollback',
    'kill',
    'killed',
    'killing',
    'capture',
    'captured',
    'capturing',
    'send',
    'sent',
    'sending',
    'trigger',
    'triggered',
    'triggering',
    'invoke',
    'invoked',
    'invoking',
    'import',
    'imported',
    'importing',
    'upload',
    'uploaded',
    'uploading',
    'archive',
    'archived',
    'archiving',
    'disable',
    'disabled',
    'disabling',
    'enable',
    'enabled',
    'enabling',
    'rotate',
    'rotated',
    'rotating',
    'apply',
    'applied',
    'applying',
  ])
);

const MUTATING_PREFIX_RE =
  /^(?:create|update|upsert|delete|remove|purge|destroy|modify|cancel|void|transfer|payout|patch|merge|kill|capture|write|mutate|charge|refund|exec|truncate|insert|revoke|grant|drop(?:table|view|schema|db|database|index|column|row|user|cohort|event|data|function|proc|trigger)|alter(?:table|view|schema|db|database|user|role|index|column|function))/;

const MUTATING_SUFFIX_RE =
  /(?:delete|drop|update|upsert|insert|write|mutate|truncate|exec|execute|refund|charge|payout|purge|destroy|revoke|grant)$/;

const FORBIDDEN_SQL_KEYWORDS = Object.freeze(
  new Set([
    'INSERT',
    'UPDATE',
    'DELETE',
    'DROP',
    'ALTER',
    'TRUNCATE',
    'CREATE',
    'GRANT',
    'REVOKE',
    'COPY',
    'CALL',
    'INSTALL',
    'LOAD',
    'MERGE',
    'UPSERT',
    'EXEC',
    'EXECUTE',
    'PREPARE',
    'DEALLOCATE',
    'DO',
    'ATTACH',
    'DETACH',
    'PRAGMA',
    'VACUUM',
    'ANALYZE',
    'CLUSTER',
    'REINDEX',
    'LOCK',
    'LISTEN',
    'NOTIFY',
    'UNLISTEN',
    'CHECKPOINT',
    'DISCARD',
    'IMPORT',
    'EXPORT',
    'INTO',
    'RESET',
  ])
);

const FORBIDDEN_SQL_COMMENT_RE =
  /\b(?:INSERT|UPDATE|DELETE|DROP|ALTER|TRUNCATE|CREATE|GRANT|REVOKE|COPY|CALL|INSTALL|LOAD|MERGE|UPSERT|EXEC|EXECUTE|ATTACH|DETACH|PRAGMA|VACUUM|EXPORT|IMPORT|SET|RESET|DO|REPLACE|UNION|INTO\s+(?:OUTFILE|DUMPFILE|TABLE|TEMP)|FOR\s+(?:UPDATE|SHARE|NO\s+KEY|KEY\s+SHARE)|PG_READ_FILE|PG_READ_BINARY_FILE|PG_WRITE_FILE|PG_STAT_FILE|SET_CONFIG|EXTERNAL_QUERY|DBLINK|LO_IMPORT|LO_EXPORT|QUERY_TO_XML)\b|;/i;

const FORBIDDEN_SQL_FUNCTIONS = Object.freeze(
  new Set([
    'PG_READ_FILE',
    'PG_READ_BINARY_FILE',
    'PG_LS_DIR',
    'PG_LS_LOGDIR',
    'PG_LS_WALDIR',
    'PG_LS_TMPDIR',
    'PG_LS_ARCHIVE_STATUSDIR',
    'PG_STAT_FILE',
    'PG_WRITE_FILE',
    'PG_RELOAD_CONF',
    'PG_ROTATE_LOGFILE',
    'PG_PROMOTE',
    'PG_SWITCH_WAL',
    'PG_SLEEP',
    'PG_SLEEP_FOR',
    'PG_SLEEP_UNTIL',
    'PG_ADVISORY_LOCK',
    'PG_ADVISORY_LOCK_SHARED',
    'PG_TRY_ADVISORY_LOCK',
    'PG_ADVISORY_XACT_LOCK',
    'PG_TERMINATE_BACKEND',
    'PG_CANCEL_BACKEND',
    'SET_CONFIG',
    'SETVAL',
    'NEXTVAL',
    'LO_IMPORT',
    'LO_EXPORT',
    'LO_FROM_BYTEA',
    'LO_GET',
    'LO_PUT',
    'LO_UNLINK',
    'LO_CREATE',
    'LO_CREAT',
    'LO_OPEN',
    'LOWRITE',
    'LO_LSEEK',
    'LO_LSEEK64',
    'LO_TRUNCATE',
    'LO_TRUNCATE64',
    'DBLINK',
    'DBLINK_EXEC',
    'DBLINK_CONNECT',
    'DBLINK_CONNECT_U',
    'DBLINK_SEND_QUERY',
    'DBLINK_OPEN',
    'DBLINK_DISCONNECT',
    'EXTERNAL_QUERY',
    'QUERY_TO_XML',
    'QUERY_TO_XML_AND_XMLSCHEMA',
    'CURSOR_TO_XML',
    'CURSOR_TO_XMLSCHEMA',
    'DATABASE_TO_XML',
    'SCHEMA_TO_XML',
    'TABLE_TO_XML',
    'READ_TEXT',
    'READ_BLOB',
    'READ_CSV',
    'READ_CSV_AUTO',
    'READ_PARQUET',
    'READ_JSON',
    'READ_JSON_AUTO',
    'READ_NDJSON',
    'READ_NDJSON_AUTO',
    'GLOB',
  ])
);

const SQL_CONTROL_CHAR_RE = /[\x00-\x08\x0B\x0C\x0E-\x1F\x7F-\x9F]/;

function isStrictPlainObject(val) {
  if (!isPlainObject(val)) return false;
  const proto = Object.getPrototypeOf(val);
  return proto === Object.prototype || proto === null;
}

// ---------------------------------------------------------------------------
// Helpers: UTF-8 Truncation, Secret Detection, Scrubbing, Bounded JSON Output
// ---------------------------------------------------------------------------

function truncateUtf8(str, maxBytes) {
  const s = String(str == null ? '' : str);
  if (maxBytes <= 0) return '';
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

function findConnectorSecretViolation(text) {
  const raw = String(text == null ? '' : text);
  if (!raw) return null;

  const ledgerHit = findSensitiveViolation(raw);
  if (ledgerHit) return ledgerHit;

  const views = buildInspectionViews(raw);
  for (const view of views) {
    for (const rule of CONNECTOR_SECRET_PATTERNS) {
      if (rule.re.test(view.text)) {
        return view.kind === 'raw' ? rule.name : `${rule.name} [${view.kind}]`;
      }
    }
  }
  return null;
}

function scrubMessage(text, maxLen = 220) {
  const raw = String(text == null ? '' : text).replace(ANSI_ESCAPE_RE, '');
  const preScrub = raw.replace(CONNECTOR_SECRET_GLOBAL_RE, '[redacted]');
  const cleaned = sanitizeText(preScrub, maxLen);
  if (cleaned && findConnectorSecretViolation(cleaned)) {
    return '[redacted]';
  }
  return cleaned;
}

function scrubValue(val, depth = 0, seen = new WeakSet(), state = { nodes: 0 }) {
  if (depth > MAX_OBJECT_WALK_DEPTH || (state.nodes >= MAX_WALK_NODES && val !== null && typeof val === 'object')) {
    return '[truncated]';
  }
  state.nodes += 1;
  if (typeof val === 'string') return scrubMessage(val, 240);
  if (val && typeof val === 'object') {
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
      if (isPlainObject(val)) {
        const out = {};
        for (const [k, v] of Object.entries(val)) {
          if (state.nodes >= MAX_WALK_NODES && depth > 0) break;
          const safeKey = scrubMessage(k, 64) || 'field';
          if (state.nodes >= MAX_WALK_NODES && v !== null && typeof v === 'object') {
            out[safeKey] = Array.isArray(v) ? [] : '[truncated]';
            continue;
          }
          out[safeKey] = scrubValue(v, depth + 1, seen, state);
        }
        return out;
      }
    } finally {
      seen.delete(val);
    }
  }
  return val;
}

function deepCloneJson(obj) {
  return JSON.parse(JSON.stringify(obj));
}

function findLargestTruncatableArray(node, currentPath = [], seen = new WeakSet(), state = { nodes: 0 }, depth = 0) {
  if (depth > MAX_OBJECT_WALK_DEPTH || state.nodes >= MAX_WALK_NODES) return null;
  if (!node || typeof node !== 'object' || seen.has(node)) return null;
  seen.add(node);
  state.nodes += 1;
  try {
    let best = null;
    if (Array.isArray(node)) {
      if (node.length > 0 && currentPath.length > 0) {
        best = { path: currentPath, ref: node, size: JSON.stringify(node).length };
      }
      return best;
    }
    if (!isPlainObject(node)) return null;
    for (const [k, v] of Object.entries(node)) {
      if (k === 'truncatedArrays') continue;
      const cand = findLargestTruncatableArray(v, currentPath.concat(k), seen, state, depth + 1);
      if (cand && (!best || cand.size > best.size)) {
        best = cand;
      }
    }
    return best;
  } finally {
    seen.delete(node);
  }
}

function setNestedField(root, pathParts, value) {
  let cur = root;
  for (let i = 0; i < pathParts.length - 1; i += 1) {
    cur = cur[pathParts[i]];
    if (!cur || typeof cur !== 'object') return;
  }
  cur[pathParts[pathParts.length - 1]] = value;
}

/**
 * Scrub all string leaves and enforce hard `<= maxBytes` UTF-8 JSON ceiling.
 * Guarantees valid UTF-8 JSON strictly `<= cap` bytes even on huge multi-byte payloads.
 */
function formatBoundedJson(payload, maxBytes = MAX_STDOUT_JSON_BYTES) {
  const cap = Number.isInteger(maxBytes) && maxBytes >= 256 ? maxBytes : MAX_STDOUT_JSON_BYTES;
  let clean = scrubValue(payload);
  if (!isPlainObject(clean)) {
    clean = { ok: true, value: clean };
  }

  let json = JSON.stringify(clean);
  if (findConnectorSecretViolation(json)) {
    clean = {
      ok: clean.ok !== false,
      command: truncateUtf8(scrubMessage(String(clean.command || 'unknown'), 64) || 'unknown', 64),
      gate: clean.gate ? truncateUtf8(scrubMessage(String(clean.gate), 64), 64) : null,
      redacted: true,
    };
    json = JSON.stringify(clean);
  }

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

  for (const droppable of ['normalized', 'templates', 'invalid', 'errors', 'warnings']) {
    if (working[droppable] !== undefined) {
      delete working[droppable];
      json = JSON.stringify(working);
      if (Buffer.byteLength(json, 'utf8') <= cap) {
        return json;
      }
    }
  }

  const minimal = {
    ok: working.ok !== false,
    command: truncateUtf8(scrubMessage(String(working.command || 'unknown'), 64) || 'unknown', 64),
    gate: working.gate ? truncateUtf8(scrubMessage(String(working.gate), 64), 64) || null : null,
    truncated: true,
    byteCap: cap,
  };
  const minJson = JSON.stringify(minimal);
  if (Buffer.byteLength(minJson, 'utf8') <= cap) {
    return minJson;
  }
  return JSON.stringify({ ok: working.ok !== false, truncated: true });
}

// ---------------------------------------------------------------------------
// 1. Connector Configuration Validator (INV-16, Read-Only, Caps, Enclave)
// ---------------------------------------------------------------------------

function findMutatingToolToken(toolName) {
  const raw = String(toolName || '');
  const tokens = raw
    .replace(/([A-Z]+)([A-Z][a-z])/g, '$1_$2')
    .replace(/([a-z0-9])([A-Z])/g, '$1_$2')
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter(Boolean);

  for (const tok of tokens) {
    if (MUTATING_EXACT_TOKENS.has(tok)) return tok;
    if (MUTATING_PREFIX_RE.test(tok)) return tok;
    if (MUTATING_SUFFIX_RE.test(tok)) return tok;
  }
  return null;
}

function validateEnvVarList(list, fieldName, errors, { required = false } = {}) {
  if (list === undefined) {
    if (required) {
      errors.push({
        code: 'E_INV16_ENV_VARS_REQUIRED',
        field: fieldName,
        message: `${fieldName} must be a non-empty array of env-var names matching ${ENV_VAR_NAME_RE}`,
      });
    }
    return [];
  }
  if (!Array.isArray(list)) {
    errors.push({
      code: 'E_INV16_INVALID_ENV_VAR',
      field: fieldName,
      message: `${fieldName} must be an array of env-var names`,
    });
    return [];
  }
  if (required && list.length === 0) {
    errors.push({
      code: 'E_INV16_ENV_VARS_REQUIRED',
      field: fieldName,
      message: `${fieldName} must contain at least one env-var name`,
    });
    return [];
  }

  const out = [];
  const seen = new Set();
  for (let i = 0; i < list.length; i += 1) {
    const item = list[i];
    const itemField = `${fieldName}[${i}]`;
    if (typeof item !== 'string') {
      errors.push({
        code: 'E_INV16_INVALID_ENV_VAR',
        field: itemField,
        message: `${itemField} must be an uppercase env-var name string`,
      });
      continue;
    }
    const secretHit = findConnectorSecretViolation(item);
    if (secretHit) {
      errors.push({
        code: 'E_INV16_EMBEDDED_SECRET',
        field: itemField,
        message: `INV-16 violation: embedded credential or sensitive value detected (${secretHit}) in ${itemField}`,
      });
      continue;
    }
    if (!ENV_VAR_NAME_RE.test(item)) {
      errors.push({
        code: 'E_INV16_INVALID_ENV_VAR',
        field: itemField,
        message: `INV-16 violation: ${itemField} must match ^[A-Z][A-Z0-9_]{1,63}$ (env-var name only, never a literal value)`,
      });
      continue;
    }
    if (seen.has(item)) {
      errors.push({
        code: 'E_INV16_DUPLICATE_ENV_VAR',
        field: itemField,
        message: `Duplicate env-var name in ${fieldName}`,
      });
      continue;
    }
    seen.add(item);
    out.push(item);
  }
  return out;
}

function validateToolsAllowlist(list, fieldName, errors) {
  if (!Array.isArray(list) || list.length === 0) {
    errors.push({
      code: 'E_INVALID_TOOL_ALLOWLIST',
      field: fieldName,
      message: `${fieldName} must be a non-empty array of read-only tool names`,
    });
    return [];
  }
  if (list.length > MAX_TOOLS_COUNT) {
    errors.push({
      code: 'E_INVALID_TOOL_ALLOWLIST',
      field: fieldName,
      message: `${fieldName} exceeds maximum of ${MAX_TOOLS_COUNT} tools`,
    });
    return [];
  }

  const out = [];
  const seen = new Set();
  for (let i = 0; i < list.length; i += 1) {
    const item = list[i];
    const itemField = `${fieldName}[${i}]`;
    if (typeof item !== 'string' || !TOOL_NAME_RE.test(item)) {
      errors.push({
        code: 'E_INVALID_TOOL_ALLOWLIST',
        field: itemField,
        message: `${itemField} must be a valid tool identifier matching ${TOOL_NAME_RE}`,
      });
      continue;
    }
    const mutatingToken = findMutatingToolToken(item);
    if (mutatingToken) {
      errors.push({
        code: 'E_MUTATING_TOOL',
        field: itemField,
        message: `Read-only tool allowlist rejected mutating tool name (matched "${mutatingToken}")`,
      });
      continue;
    }
    if (seen.has(item)) {
      errors.push({
        code: 'E_INVALID_TOOL_ALLOWLIST',
        field: itemField,
        message: `Duplicate tool name in ${fieldName}`,
      });
      continue;
    }
    seen.add(item);
    out.push(item);
  }
  return out;
}

function scanConfigTree(node, fieldPath, errors, visited, depth = 0, state = { nodes: 0 }) {
  if (state.nodes >= MAX_WALK_NODES) {
    errors.push({
      code: 'E_CONFIG_TOO_LARGE',
      field: fieldPath || '$',
      message: `Connector config exceeds maximum node budget (${MAX_WALK_NODES})`,
    });
    return;
  }
  state.nodes += 1;
  if (depth > MAX_OBJECT_WALK_DEPTH) {
    errors.push({
      code: 'E_CONFIG_TOO_DEEP',
      field: fieldPath || '$',
      message: 'Connector config exceeds maximum object nesting depth',
    });
    return;
  }

  if (typeof node === 'string') {
    if (CONTROL_CHAR_RE.test(node) || stripInvisibleChars(node) !== node) {
      errors.push({
        code: 'E_INVALID_CONTROL_CHAR',
        field: fieldPath || '$',
        message: `Control or invisible obfuscation characters are forbidden in ${fieldPath || 'config'}`,
      });
    }
    const secretHit = findConnectorSecretViolation(node);
    if (secretHit) {
      errors.push({
        code: 'E_INV16_EMBEDDED_SECRET',
        field: fieldPath || '$',
        message: `INV-16 violation: embedded secret, credential, URL, or PII detected (${secretHit}) at ${fieldPath || '$'}`,
      });
    }
    return;
  }

  if (Array.isArray(node)) {
    if (visited.has(node)) return;
    visited.add(node);
    for (let i = 0; i < node.length; i += 1) {
      if (state.nodes >= MAX_WALK_NODES) break;
      scanConfigTree(node[i], `${fieldPath}[${i}]`, errors, visited, depth + 1, state);
    }
    return;
  }

  if (!isPlainObject(node)) return;
  if (!isStrictPlainObject(node)) {
    errors.push({
      code: 'E_INVALID_CONFIG',
      field: fieldPath || '$',
      message: `Config object at ${fieldPath || '$'} must be a plain JSON object without a custom prototype`,
    });
    return;
  }
  if (visited.has(node)) return;
  visited.add(node);

  for (const key of Object.getOwnPropertyNames(node)) {
    const val = node[key];
    const nextPath = fieldPath ? `${fieldPath}.${key}` : key;

    if (FORBIDDEN_PROTO_KEYS.has(key)) {
      errors.push({
        code: 'E_FORBIDDEN_PROTO_KEY',
        field: nextPath,
        message: `Prototype-pollution key "${key}" is forbidden in connector configs`,
      });
      continue;
    }

    if (CONTROL_CHAR_RE.test(key) || stripInvisibleChars(key) !== key) {
      errors.push({
        code: 'E_INVALID_CONTROL_CHAR',
        field: nextPath,
        message: 'Control or invisible characters are forbidden in config property names',
      });
    }

    const keyViolation = findConnectorSecretViolation(key);
    if (keyViolation) {
      errors.push({
        code: 'E_INV16_EMBEDDED_SECRET',
        field: nextPath,
        message: `INV-16 violation: sensitive token detected in config key (${keyViolation})`,
      });
    }

    const compactKey = key.toLowerCase().replace(/[^a-z0-9]+/g, '');
    if (FORBIDDEN_INLINE_CREDENTIAL_KEYS.has(compactKey) && val !== null && val !== undefined) {
      errors.push({
        code: 'E_INV16_INLINE_CREDENTIAL',
        field: nextPath,
        message: `INV-16 violation: inline credential field "${key}" is forbidden; reference env-var names in requiredEnvVars/optionalEnvVars only`,
      });
    }

    // Enforce nested security parity (e.g. Postgres/BigQuery sub-profiles inside sql-warehouse.json).
    if (depth > 0) {
      if (key === 'readOnly' && val !== true) {
        errors.push({
          code: 'E_READONLY_REQUIRED',
          field: nextPath,
          message: `Nested ${nextPath} must be true`,
        });
      }
      if (key === 'enclaveAllowed' && val !== false) {
        errors.push({
          code: 'E_ENCLAVE_POLICY',
          field: nextPath,
          message: `Nested ${nextPath} must be false`,
        });
      }
      if (key === 'fencingTag' && val !== DEFAULT_FENCING_TAG) {
        errors.push({
          code: 'E_INVALID_FENCING_TAG',
          field: nextPath,
          message: `Nested ${nextPath} must be "${DEFAULT_FENCING_TAG}"`,
        });
      }
      if (key === 'requiredEnvVars') {
        validateEnvVarList(val, nextPath, errors, { required: true });
      }
      if (key === 'optionalEnvVars') {
        validateEnvVarList(val, nextPath, errors, { required: false });
      }
      if (key === 'readOnlyToolsAllowlist') {
        validateToolsAllowlist(val, nextPath, errors);
      }
      if (key === 'maxRows' && (!Number.isInteger(val) || val < 1 || val > MAX_ROWS_CEILING)) {
        errors.push({
          code: 'E_MAX_ROWS_EXCEEDED',
          field: nextPath,
          message: `${nextPath} must be an integer between 1 and ${MAX_ROWS_CEILING}`,
        });
      }
      if (
        key === 'maxResponseBytes' &&
        (!Number.isInteger(val) || val < MIN_RESPONSE_BYTES || val > MAX_RESPONSE_BYTES_CEILING)
      ) {
        errors.push({
          code: 'E_MAX_RESPONSE_BYTES_EXCEEDED',
          field: nextPath,
          message: `${nextPath} must be an integer between ${MIN_RESPONSE_BYTES} and ${MAX_RESPONSE_BYTES_CEILING}`,
        });
      }
    }

    if (state.nodes >= MAX_WALK_NODES) break;
    scanConfigTree(val, nextPath, errors, visited, depth + 1, state);
  }
}

function validateGuardrails(guardrails, fieldPath, errors) {
  if (!isStrictPlainObject(guardrails)) {
    errors.push({
      code: 'E_INVALID_GUARDRAIL',
      field: fieldPath,
      message: `${fieldPath} must be a plain JSON object with boolean true guardrails`,
    });
    return;
  }
  const keys = Object.getOwnPropertyNames(guardrails);
  if (keys.length === 0) {
    errors.push({
      code: 'E_INVALID_GUARDRAIL',
      field: fieldPath,
      message: `${fieldPath} must not be empty`,
    });
    return;
  }
  for (const key of keys) {
    if (FORBIDDEN_PROTO_KEYS.has(key)) continue;
    const itemPath = `${fieldPath}.${key}`;
    if (!ALLOWED_GUARDRAIL_KEYS.has(key)) {
      errors.push({
        code: 'E_UNKNOWN_CONFIG_KEY',
        field: itemPath,
        message: `Unknown guardrail property "${key}" at ${itemPath}`,
      });
      continue;
    }
    if (guardrails[key] !== true) {
      errors.push({
        code: 'E_INVALID_GUARDRAIL',
        field: itemPath,
        message: `Guardrail ${itemPath} must be strictly true`,
      });
    }
  }
}

function validateProfiles(profiles, errors) {
  if (!isStrictPlainObject(profiles)) {
    errors.push({
      code: 'E_INVALID_PROFILE',
      field: 'profiles',
      message: 'profiles must be a plain JSON object mapping profile ids to read-only sub-profiles',
    });
    return;
  }
  const keys = Object.getOwnPropertyNames(profiles);
  if (keys.length === 0) {
    errors.push({
      code: 'E_INVALID_PROFILE',
      field: 'profiles',
      message: 'profiles must contain at least one sub-profile when specified',
    });
    return;
  }
  for (const profileId of keys) {
    if (FORBIDDEN_PROTO_KEYS.has(profileId)) continue;
    const pPath = `profiles.${profileId}`;
    if (!CONNECTOR_ID_RE.test(profileId)) {
      errors.push({
        code: 'E_INVALID_PROFILE',
        field: pPath,
        message: `Profile key "${profileId}" must match ${CONNECTOR_ID_RE}`,
      });
    }
    const profile = profiles[profileId];
    if (!isStrictPlainObject(profile)) {
      errors.push({
        code: 'E_INVALID_PROFILE',
        field: pPath,
        message: `${pPath} must be a plain JSON object`,
      });
      continue;
    }

    for (const key of Object.getOwnPropertyNames(profile)) {
      if (FORBIDDEN_PROTO_KEYS.has(key)) continue;
      if (!ALLOWED_PROFILE_KEYS.has(key)) {
        errors.push({
          code: 'E_UNKNOWN_CONFIG_KEY',
          field: `${pPath}.${key}`,
          message: `Unknown sub-profile property "${key}" at ${pPath}.${key}`,
        });
      }
    }

    if (profile.displayName !== undefined) {
      if (
        typeof profile.displayName !== 'string' ||
        !profile.displayName.trim() ||
        profile.displayName.length > 120
      ) {
        errors.push({
          code: 'E_INVALID_DISPLAY_NAME',
          field: `${pPath}.displayName`,
          message: `${pPath}.displayName must be a non-empty string (<= 120 chars)`,
        });
      }
    }

    if (profile.readOnly !== true) {
      errors.push({
        code: 'E_READONLY_REQUIRED',
        field: `${pPath}.readOnly`,
        message: `${pPath}.readOnly must be strictly true`,
      });
    }

    if (profile.enclaveAllowed !== false) {
      errors.push({
        code: 'E_ENCLAVE_POLICY',
        field: `${pPath}.enclaveAllowed`,
        message: `${pPath}.enclaveAllowed must be strictly false`,
      });
    }

    const pReq = validateEnvVarList(profile.requiredEnvVars, `${pPath}.requiredEnvVars`, errors, {
      required: true,
    });
    const pOpt = validateEnvVarList(profile.optionalEnvVars, `${pPath}.optionalEnvVars`, errors, {
      required: false,
    });
    const pReqSet = new Set(pReq);
    for (const v of pOpt) {
      if (pReqSet.has(v)) {
        errors.push({
          code: 'E_INV16_DUPLICATE_ENV_VAR',
          field: `${pPath}.optionalEnvVars`,
          message: `${pPath}.optionalEnvVars must not duplicate entries in requiredEnvVars`,
        });
      }
    }

    validateToolsAllowlist(profile.readOnlyToolsAllowlist, `${pPath}.readOnlyToolsAllowlist`, errors);

    if (
      profile.maxRows !== undefined &&
      (!Number.isInteger(profile.maxRows) || profile.maxRows < 1 || profile.maxRows > MAX_ROWS_CEILING)
    ) {
      errors.push({
        code: 'E_MAX_ROWS_EXCEEDED',
        field: `${pPath}.maxRows`,
        message: `${pPath}.maxRows must be an integer between 1 and ${MAX_ROWS_CEILING}`,
      });
    }

    if (
      profile.maxResponseBytes !== undefined &&
      (!Number.isInteger(profile.maxResponseBytes) ||
        profile.maxResponseBytes < MIN_RESPONSE_BYTES ||
        profile.maxResponseBytes > MAX_RESPONSE_BYTES_CEILING)
    ) {
      errors.push({
        code: 'E_MAX_RESPONSE_BYTES_EXCEEDED',
        field: `${pPath}.maxResponseBytes`,
        message: `${pPath}.maxResponseBytes must be an integer between ${MIN_RESPONSE_BYTES} and ${MAX_RESPONSE_BYTES_CEILING}`,
      });
    }

    if (profile.fencingTag !== undefined && profile.fencingTag !== DEFAULT_FENCING_TAG) {
      errors.push({
        code: 'E_INVALID_FENCING_TAG',
        field: `${pPath}.fencingTag`,
        message: `${pPath}.fencingTag must be "${DEFAULT_FENCING_TAG}"`,
      });
    }

    if (profile.guardrails !== undefined) {
      validateGuardrails(profile.guardrails, `${pPath}.guardrails`, errors);
    }

    if (profile.notes !== undefined && (typeof profile.notes !== 'string' || profile.notes.length > 1000)) {
      errors.push({
        code: 'E_INVALID_NOTES',
        field: `${pPath}.notes`,
        message: `${pPath}.notes must be a string (<= 1000 chars)`,
      });
    }
  }
}

/**
 * Validate a declarative read-only MCP connector configuration against INV-16,
 * strict read-only tool allowlists, row/byte ceilings, and enclave blocking.
 *
 * @param {object} config
 * @param {{ enclave?: boolean }} [options]
 * @returns {{ ok: boolean, valid: boolean, gate: 'PASS'|'HARD_BLOCK', id: string|null, enclaveBlocked: boolean, errors: Array<{code:string,field:string,message:string}>, warnings: string[], normalized: object|null }}
 */
function validateConnectorConfig(config, options = {}) {
  const opts = isPlainObject(options) ? options : {};
  const enclave = opts.enclave === true;
  const errors = [];
  const warnings = [];

  if (!isStrictPlainObject(config)) {
    if (enclave) {
      errors.push({
        code: 'E_ENCLAVE_BLOCKED',
        field: 'enclave',
        message: 'External MCP connectors are blocked when --enclave (CMMC/FinSec/HIPAA) is active',
      });
    }
    errors.push({
      code: 'E_INVALID_CONFIG',
      field: '$',
      message: 'Connector config must be a plain JSON object',
    });
    return {
      ok: false,
      valid: false,
      gate: 'HARD_BLOCK',
      id: null,
      enclaveBlocked: enclave,
      errors,
      warnings,
      normalized: null,
    };
  }

  for (const key of Object.getOwnPropertyNames(config)) {
    if (FORBIDDEN_PROTO_KEYS.has(key)) continue;
    if (!ALLOWED_TOP_LEVEL_KEYS.has(key)) {
      errors.push({
        code: 'E_UNKNOWN_CONFIG_KEY',
        field: key,
        message: `Unknown top-level connector config property "${key}" is not allowed`,
      });
    }
  }

  const rawId = typeof config.id === 'string' && CONNECTOR_ID_RE.test(config.id) ? config.id : null;

  if (config.schemaVersion !== SCHEMA_VERSION) {
    errors.push({
      code: 'E_SCHEMA_VERSION',
      field: 'schemaVersion',
      message: `schemaVersion must be integer ${SCHEMA_VERSION}`,
    });
  }

  if (!rawId) {
    errors.push({
      code: 'E_INVALID_ID',
      field: 'id',
      message: `id must be a non-empty slug matching ${CONNECTOR_ID_RE}`,
    });
  }

  if (
    typeof config.displayName !== 'string' ||
    !config.displayName.trim() ||
    config.displayName.length > 120
  ) {
    errors.push({
      code: 'E_INVALID_DISPLAY_NAME',
      field: 'displayName',
      message: 'displayName must be a non-empty string (<= 120 chars)',
    });
  }

  if (config.readOnly !== true) {
    errors.push({
      code: 'E_READONLY_REQUIRED',
      field: 'readOnly',
      message: 'readOnly must be strictly true for all MeasureUp MCP connectors',
    });
  }

  if (config.enclaveAllowed !== false) {
    errors.push({
      code: 'E_ENCLAVE_POLICY',
      field: 'enclaveAllowed',
      message: 'enclaveAllowed must be strictly false for external MCP connectors',
    });
  }

  if (enclave) {
    errors.push({
      code: 'E_ENCLAVE_BLOCKED',
      field: 'enclave',
      message: 'External MCP connectors are blocked when --enclave (CMMC/FinSec/HIPAA) is active',
    });
  }

  const requiredEnvVars = validateEnvVarList(config.requiredEnvVars, 'requiredEnvVars', errors, {
    required: true,
  });
  const optionalEnvVars = validateEnvVarList(config.optionalEnvVars, 'optionalEnvVars', errors, {
    required: false,
  });
  const reqSet = new Set(requiredEnvVars);
  for (const optVar of optionalEnvVars) {
    if (reqSet.has(optVar)) {
      errors.push({
        code: 'E_INV16_DUPLICATE_ENV_VAR',
        field: 'optionalEnvVars',
        message: 'optionalEnvVars must not duplicate entries in requiredEnvVars',
      });
    }
  }

  const readOnlyToolsAllowlist = validateToolsAllowlist(
    config.readOnlyToolsAllowlist,
    'readOnlyToolsAllowlist',
    errors
  );

  let maxRows = DEFAULT_MAX_ROWS;
  if (config.maxRows !== undefined) {
    if (!Number.isInteger(config.maxRows) || config.maxRows < 1 || config.maxRows > MAX_ROWS_CEILING) {
      errors.push({
        code: 'E_MAX_ROWS_EXCEEDED',
        field: 'maxRows',
        message: `maxRows must be an integer between 1 and ${MAX_ROWS_CEILING}`,
      });
    } else {
      maxRows = config.maxRows;
    }
  }

  let maxResponseBytes = DEFAULT_MAX_RESPONSE_BYTES;
  if (config.maxResponseBytes !== undefined) {
    if (
      !Number.isInteger(config.maxResponseBytes) ||
      config.maxResponseBytes < MIN_RESPONSE_BYTES ||
      config.maxResponseBytes > MAX_RESPONSE_BYTES_CEILING
    ) {
      errors.push({
        code: 'E_MAX_RESPONSE_BYTES_EXCEEDED',
        field: 'maxResponseBytes',
        message: `maxResponseBytes must be an integer between ${MIN_RESPONSE_BYTES} and ${MAX_RESPONSE_BYTES_CEILING} (default ${DEFAULT_MAX_RESPONSE_BYTES})`,
      });
    } else {
      maxResponseBytes = config.maxResponseBytes;
    }
  }

  if (config.fencingTag !== undefined && config.fencingTag !== DEFAULT_FENCING_TAG) {
    errors.push({
      code: 'E_INVALID_FENCING_TAG',
      field: 'fencingTag',
      message: `fencingTag must be "${DEFAULT_FENCING_TAG}"`,
    });
  }

  if (config.notes !== undefined) {
    if (typeof config.notes !== 'string' || config.notes.length > 1000) {
      errors.push({
        code: 'E_INVALID_NOTES',
        field: 'notes',
        message: 'notes must be a string (<= 1000 chars)',
      });
    }
  }

  if (config.guardrails !== undefined) {
    validateGuardrails(config.guardrails, 'guardrails', errors);
  }

  if (config.profiles !== undefined) {
    validateProfiles(config.profiles, errors);
  }

  // Recursive full-object scan for INV-16 secrets, PII, URLs, control chars, and nested policy.
  scanConfigTree(config, '', errors, new WeakSet(), 0);

  // Deduplicate identical errors.
  const dedupedErrors = [];
  const seenErr = new Set();
  for (const err of errors) {
    const key = `${err.code}|${err.field}|${err.message}`;
    if (!seenErr.has(key)) {
      seenErr.add(key);
      dedupedErrors.push({
        code: err.code,
        field: scrubMessage(err.field, 96) || '$',
        message: scrubMessage(err.message, 220),
      });
    }
  }

  const ok = dedupedErrors.length === 0;
  return {
    ok,
    valid: ok,
    gate: ok ? 'PASS' : 'HARD_BLOCK',
    id: rawId,
    enclaveBlocked: enclave,
    errors: dedupedErrors,
    warnings,
    normalized: ok
      ? {
          schemaVersion: SCHEMA_VERSION,
          id: rawId,
          displayName: config.displayName.trim(),
          readOnly: true,
          enclaveAllowed: false,
          requiredEnvVars,
          optionalEnvVars,
          readOnlyToolsAllowlist,
          maxRows,
          maxResponseBytes,
          fencingTag: DEFAULT_FENCING_TAG,
          notes: typeof config.notes === 'string' ? config.notes : '',
        }
      : null,
  };
}

// ---------------------------------------------------------------------------
// 2. Read-Only SQL Validator (Single-Statement SELECT / WITH ... SELECT)
// ---------------------------------------------------------------------------

function tokenizeSql(sql) {
  const tokens = [];
  const errors = [];
  const len = sql.length;
  let i = 0;
  let depth = 0;

  while (i < len) {
    const ch = sql[i];

    // Whitespace
    if (/\s/.test(ch)) {
      i += 1;
      continue;
    }

    // Line comments: -- or #
    if ((ch === '-' && sql[i + 1] === '-') || ch === '#') {
      const start = i;
      i += ch === '-' ? 2 : 1;
      const bodyStart = i;
      while (i < len && sql[i] !== '\n' && sql[i] !== '\r') i += 1;
      const body = sql.slice(bodyStart, i);
      if (FORBIDDEN_SQL_COMMENT_RE.test(body)) {
        errors.push({
          code: 'E_SQL_COMMENT_FORBIDDEN',
          message: 'SQL line comment contains forbidden write keyword or statement delimiter',
          offset: start,
        });
      }
      continue;
    }

    // Block comments: /* ... */ (reject nested comments across dialects, unclosed, and MySQL executable /*!)
    if (ch === '/' && sql[i + 1] === '*') {
      const start = i;
      if (sql[i + 2] === '!') {
        errors.push({
          code: 'E_SQL_EXECUTABLE_COMMENT',
          message: 'Executable SQL comments (/*! ... */) are forbidden',
          offset: start,
        });
      }
      i += 2;
      const bodyStart = i;
      let closed = false;
      while (i < len) {
        if (sql[i] === '/' && sql[i + 1] === '*') {
          errors.push({
            code: 'E_SQL_NESTED_COMMENT',
            message: 'Nested SQL block comments (/* /* ... */ */) are forbidden across SQL dialects',
            offset: i,
          });
          closed = true;
          i = len;
          break;
        }
        if (sql[i] === '*' && sql[i + 1] === '/') {
          i += 2;
          closed = true;
          break;
        }
        i += 1;
      }
      if (!closed) {
        errors.push({
          code: 'E_SQL_UNCLOSED_COMMENT',
          message: 'Unclosed SQL block comment',
          offset: start,
        });
        break;
      }
      if (i <= len && errors.every((e) => e.code !== 'E_SQL_NESTED_COMMENT')) {
        const body = sql.slice(bodyStart, i - 2);
        if (FORBIDDEN_SQL_COMMENT_RE.test(body)) {
          errors.push({
            code: 'E_SQL_COMMENT_FORBIDDEN',
            message: 'SQL block comment contains forbidden write keyword or statement delimiter',
            offset: start,
          });
        }
      }
      continue;
    }

    // Dollar-quoted strings $$...$$ or $tag$...$tag$ (including non-ASCII PostgreSQL tags) are forbidden.
    // Only pure numeric positional placeholders ($1, $2, ...) are allowed.
    if (ch === '$') {
      const rest = sql.slice(i);
      const posParam = rest.match(/^\$[1-9][0-9]*(?=[\s,);=<>!+\-*/]|$)/);
      if (posParam) {
        tokens.push({ type: 'param', value: posParam[0], depth, offset: i });
        i += posParam[0].length;
        continue;
      }
      errors.push({
        code: 'E_SQL_DOLLAR_QUOTE_FORBIDDEN',
        message: 'Dollar-quoted SQL blocks ($$...$$ / $tag$...$tag$) are forbidden in read-only queries',
        offset: i,
      });
      break;
    }

    // Reject dialect-specific escape / Unicode / raw / triple-quoted strings (E'...', U&'...', '''...''', """...""")
    if (
      ((ch === 'U' || ch === 'u') && sql[i + 1] === '&' && (sql[i + 2] === "'" || sql[i + 2] === '"')) ||
      ((ch === 'E' || ch === 'e' || ch === 'R' || ch === 'r' || ch === 'B' || ch === 'b') &&
        (sql[i + 1] === "'" ||
          sql[i + 1] === '"' ||
          ((sql[i + 1] === 'R' || sql[i + 1] === 'r' || sql[i + 1] === 'B' || sql[i + 1] === 'b') &&
            (sql[i + 2] === "'" || sql[i + 2] === '"'))))
    ) {
      errors.push({
        code: 'E_SQL_ESCAPE_STRING_FORBIDDEN',
        message: 'Dialect-specific prefixed or escape SQL string literals are forbidden in read-only queries',
        offset: i,
      });
      break;
    }

    // Single-quoted string literal (strict SQL standard: only '' escapes a quote; reject ''' and backslashes)
    if (ch === "'") {
      const start = i;
      if (sql[i + 1] === "'" && sql[i + 2] === "'") {
        errors.push({
          code: 'E_SQL_ESCAPE_STRING_FORBIDDEN',
          message: 'Triple-quoted SQL string literals are forbidden in read-only queries',
          offset: start,
        });
        break;
      }
      i += 1; // skip opening quote
      let closed = false;
      let hasBackslash = false;
      while (i < len) {
        if (sql[i] === '\\') {
          hasBackslash = true;
          i += 1;
          continue;
        }
        if (sql[i] === "'") {
          if (sql[i + 1] === "'") {
            i += 2;
            continue;
          }
          i += 1;
          closed = true;
          break;
        }
        i += 1;
      }
      if (hasBackslash) {
        errors.push({
          code: 'E_SQL_ESCAPE_STRING_FORBIDDEN',
          message: 'Backslash characters inside SQL string literals are forbidden across SQL dialects',
          offset: start,
        });
      }
      if (!closed) {
        errors.push({
          code: 'E_SQL_UNCLOSED_STRING',
          message: 'Unclosed SQL string literal',
          offset: start,
        });
        break;
      }
      tokens.push({ type: 'string', value: "''", depth, offset: start });
      continue;
    }

    // Double-quoted or backtick-quoted identifier (reject BigQuery triple-quoted """...""")
    if (ch === '"' || ch === '`') {
      const quote = ch;
      const start = i;
      if (quote === '"' && sql[i + 1] === '"' && sql[i + 2] === '"') {
        errors.push({
          code: 'E_SQL_ESCAPE_STRING_FORBIDDEN',
          message: 'Triple-quoted SQL string literals are forbidden in read-only queries',
          offset: start,
        });
        break;
      }
      i += 1;
      let closed = false;
      let ident = '';
      while (i < len) {
        if (sql[i] === '\\') {
          errors.push({
            code: 'E_SQL_ESCAPE_STRING_FORBIDDEN',
            message: 'Backslash characters inside quoted SQL identifiers are forbidden',
            offset: start,
          });
          i += 1;
          continue;
        }
        if (sql[i] === quote) {
          if (sql[i + 1] === quote) {
            ident += quote;
            i += 2;
            continue;
          }
          i += 1;
          closed = true;
          break;
        }
        ident += sql[i];
        i += 1;
      }
      if (!closed) {
        errors.push({
          code: 'E_SQL_UNCLOSED_IDENT',
          message: 'Unclosed quoted SQL identifier',
          offset: start,
        });
        break;
      }
      tokens.push({ type: 'quoted_ident', value: ident, depth, offset: start });
      continue;
    }

    // Parentheses
    if (ch === '(') {
      tokens.push({ type: 'lparen', value: '(', depth, offset: i });
      depth += 1;
      if (depth > MAX_SQL_PAREN_DEPTH) {
        errors.push({
          code: 'E_SQL_MAX_DEPTH',
          message: `SQL parenthesis nesting exceeds maximum depth (${MAX_SQL_PAREN_DEPTH})`,
          offset: i,
        });
        break;
      }
      i += 1;
      continue;
    }
    if (ch === ')') {
      depth -= 1;
      if (depth < 0) {
        errors.push({
          code: 'E_SQL_UNBALANCED_PARENS',
          message: 'Unbalanced closing parenthesis in SQL query',
          offset: i,
        });
        break;
      }
      tokens.push({ type: 'rparen', value: ')', depth, offset: i });
      i += 1;
      continue;
    }

    // Semicolon
    if (ch === ';') {
      tokens.push({ type: 'semicolon', value: ';', depth, offset: i });
      i += 1;
      continue;
    }

    // Comma
    if (ch === ',') {
      tokens.push({ type: 'comma', value: ',', depth, offset: i });
      i += 1;
      continue;
    }

    // Numbers
    if (/[0-9]/.test(ch)) {
      const start = i;
      while (i < len && /[0-9._]/.test(sql[i])) i += 1;
      tokens.push({ type: 'number', value: sql.slice(start, i), depth, offset: start });
      continue;
    }

    // Identifiers / keywords
    if (/[A-Za-z_]/.test(ch)) {
      const start = i;
      while (i < len && /[A-Za-z0-9_$]/.test(sql[i])) i += 1;
      const word = sql.slice(start, i);
      tokens.push({ type: 'word', value: word, upper: word.toUpperCase(), depth, offset: start });
      continue;
    }

    // Other operator / punctuation token
    tokens.push({ type: 'op', value: ch, depth, offset: i });
    i += 1;
  }

  if (depth > 0 && errors.length === 0) {
    errors.push({
      code: 'E_SQL_UNBALANCED_PARENS',
      message: 'Unclosed parenthesis in SQL query',
      offset: len,
    });
  }

  return { tokens, errors };
}

/**
 * Enforce single-statement `SELECT` / `WITH ... SELECT` read-only SQL with top-level `LIMIT <= maxRows`.
 *
 * @param {string} sql
 * @param {{ maxRows?: number, enclave?: boolean }} [options]
 * @returns {{ ok: boolean, valid: boolean, gate: 'PASS'|'HARD_BLOCK', statementType: string|null, limit: number|null, maxRows: number, enclaveBlocked: boolean, errors: Array<{code:string,message:string}> }}
 */
function validateReadOnlySql(sql, options = {}) {
  const opts = isPlainObject(options) ? options : {};
  const enclave = opts.enclave === true;
  const errors = [];

  let maxRows = DEFAULT_MAX_ROWS;
  if (opts.maxRows !== undefined) {
    if (!Number.isInteger(opts.maxRows) || opts.maxRows < 1 || opts.maxRows > MAX_ROWS_CEILING) {
      errors.push({
        code: 'E_SQL_INVALID_MAX_ROWS',
        message: `maxRows must be an integer between 1 and ${MAX_ROWS_CEILING}`,
      });
    } else {
      maxRows = opts.maxRows;
    }
  }

  if (enclave) {
    errors.push({
      code: 'E_ENCLAVE_BLOCKED',
      message: 'External MCP SQL queries are blocked when --enclave (CMMC/FinSec/HIPAA) is active',
    });
  }

  if (typeof sql !== 'string' || !sql.trim()) {
    errors.push({
      code: 'E_SQL_EMPTY',
      message: 'SQL query must be a non-empty string',
    });
    return {
      ok: false,
      valid: false,
      gate: 'HARD_BLOCK',
      statementType: null,
      limit: null,
      maxRows,
      enclaveBlocked: enclave,
      errors,
    };
  }

  if (Buffer.byteLength(sql, 'utf8') > MAX_SQL_BYTES) {
    errors.push({
      code: 'E_SQL_TOO_LARGE',
      message: `SQL query exceeds maximum size of ${MAX_SQL_BYTES} bytes`,
    });
  }

  if (SQL_CONTROL_CHAR_RE.test(sql) || stripInvisibleChars(sql) !== sql) {
    errors.push({
      code: 'E_SQL_CONTROL_CHARS',
      message: 'SQL query must not contain control or invisible/bidi obfuscation characters',
    });
  }

  const { tokens, errors: lexErrors } = tokenizeSql(sql);
  for (const e of lexErrors) {
    errors.push({ code: e.code, message: e.message });
  }

  if (tokens.length === 0) {
    if (errors.length === 0) {
      errors.push({ code: 'E_SQL_EMPTY', message: 'SQL query contains no executable tokens' });
    }
    return {
      ok: false,
      valid: false,
      gate: 'HARD_BLOCK',
      statementType: null,
      limit: null,
      maxRows,
      enclaveBlocked: enclave,
      errors,
    };
  }

  // 1. Reject stacked statements (any semicolon except a single trailing semicolon at depth 0).
  const semicolonIndices = [];
  for (let idx = 0; idx < tokens.length; idx += 1) {
    if (tokens[idx].type === 'semicolon') {
      semicolonIndices.push(idx);
    }
  }
  let effectiveTokens = tokens;
  if (semicolonIndices.length > 0) {
    if (
      semicolonIndices.length === 1 &&
      semicolonIndices[0] === tokens.length - 1 &&
      tokens[semicolonIndices[0]].depth === 0
    ) {
      effectiveTokens = tokens.slice(0, tokens.length - 1);
    } else {
      errors.push({
        code: 'E_SQL_STACKED_STATEMENT',
        message: 'Stacked SQL statements (semicolon separators) are strictly forbidden',
      });
    }
  }

  if (effectiveTokens.length === 0) {
    errors.push({ code: 'E_SQL_EMPTY', message: 'SQL query contains no statement' });
    return {
      ok: false,
      valid: false,
      gate: 'HARD_BLOCK',
      statementType: null,
      limit: null,
      maxRows,
      enclaveBlocked: enclave,
      errors,
    };
  }

  // 2. Enforce first token is SELECT or WITH (and WITH must have top-level SELECT).
  const first = effectiveTokens[0];
  let statementType = null;
  if (first.type === 'word' && (first.upper === 'SELECT' || first.upper === 'WITH')) {
    statementType = first.upper;
  } else {
    errors.push({
      code: 'E_SQL_NOT_SELECT',
      message: 'Only single-statement SELECT or WITH ... SELECT queries are allowed',
    });
  }

  if (statementType === 'WITH') {
    const hasTopLevelSelect = effectiveTokens.some(
      (t, idx) => idx > 0 && t.depth === 0 && t.type === 'word' && t.upper === 'SELECT'
    );
    if (!hasTopLevelSelect) {
      errors.push({
        code: 'E_SQL_NOT_SELECT',
        message: 'WITH CTE query must terminate in a top-level SELECT statement',
      });
    }
  }

  // 3. Reject forbidden write/DDL/DCL/extension/admin keywords & dangerous functions at ANY depth.
  for (let idx = 0; idx < effectiveTokens.length; idx += 1) {
    const tok = effectiveTokens[idx];
    const prev = idx > 0 ? effectiveTokens[idx - 1] : null;
    const next = idx + 1 < effectiveTokens.length ? effectiveTokens[idx + 1] : null;

    if (tok.type === 'word') {
      if (FORBIDDEN_SQL_KEYWORDS.has(tok.upper)) {
        errors.push({
          code: 'E_SQL_FORBIDDEN_KEYWORD',
          message: `Forbidden SQL keyword "${tok.upper}" in read-only query`,
        });
      }

      if (tok.upper === 'SET' && !(prev && prev.type === 'word' && prev.upper === 'CHARACTER')) {
        errors.push({
          code: 'E_SQL_FORBIDDEN_KEYWORD',
          message: 'Forbidden SQL keyword "SET" in read-only query',
        });
      }

      if (tok.upper === 'REPLACE' && next && next.type === 'word' && next.upper === 'INTO') {
        errors.push({
          code: 'E_SQL_FORBIDDEN_KEYWORD',
          message: 'Forbidden SQL statement "REPLACE INTO" in read-only query',
        });
      }

      if (
        tok.upper === 'FOR' &&
        next &&
        next.type === 'word' &&
        (next.upper === 'UPDATE' || next.upper === 'SHARE' || next.upper === 'NO' || next.upper === 'KEY')
      ) {
        errors.push({
          code: 'E_SQL_FORBIDDEN_LOCK',
          message: 'Row-locking FOR UPDATE/SHARE clauses are forbidden in read-only queries',
        });
      }

      if (FORBIDDEN_SQL_FUNCTIONS.has(tok.upper) && next && next.type === 'lparen') {
        errors.push({
          code: 'E_SQL_FORBIDDEN_FUNCTION',
          message: `Server-side privileged SQL function "${tok.upper}" is forbidden`,
        });
      }
    } else if (tok.type === 'quoted_ident' && next && next.type === 'lparen') {
      const identUpper = tok.value.toUpperCase();
      if (FORBIDDEN_SQL_FUNCTIONS.has(identUpper)) {
        errors.push({
          code: 'E_SQL_FORBIDDEN_FUNCTION',
          message: `Server-side privileged SQL function "${identUpper}" is forbidden`,
        });
      }
    }
  }

  // 4. Enforce explicit top-level (depth 0) LIMIT <= maxRows (or FETCH FIRST/NEXT N ROW(S) ONLY).
  let parsedLimit = null;
  let foundLimitClause = false;
  let lastSelectIdx = -1;
  for (let idx = 0; idx < effectiveTokens.length; idx += 1) {
    if (
      effectiveTokens[idx].depth === 0 &&
      effectiveTokens[idx].type === 'word' &&
      effectiveTokens[idx].upper === 'SELECT'
    ) {
      lastSelectIdx = idx;
    }
  }

  if (lastSelectIdx >= 0) {
    for (let idx = lastSelectIdx + 1; idx < effectiveTokens.length; idx += 1) {
      const tok = effectiveTokens[idx];
      if (tok.depth !== 0 || tok.type !== 'word') continue;

      if (tok.upper === 'LIMIT') {
        foundLimitClause = true;
        const n1 = effectiveTokens[idx + 1];
        const comma = effectiveTokens[idx + 2];
        const n2 = effectiveTokens[idx + 3];

        let countTok = null;
        let afterIdx = idx + 2;

        if (n1 && n1.type === 'number' && /^[0-9]+$/.test(n1.value)) {
          if (comma && comma.type === 'comma' && n2 && n2.type === 'number' && /^[0-9]+$/.test(n2.value)) {
            // LIMIT offset, count syntax
            countTok = n2;
            afterIdx = idx + 4;
          } else {
            countTok = n1;
            afterIdx = idx + 2;
          }
        }

        if (!countTok) {
          errors.push({
            code: 'E_SQL_INVALID_LIMIT',
            message: `LIMIT must specify a positive integer literal <= ${maxRows}`,
          });
        } else {
          const val = Number.parseInt(countTok.value, 10);
          if (!Number.isSafeInteger(val) || val < 1) {
            errors.push({
              code: 'E_SQL_INVALID_LIMIT',
              message: `LIMIT must be a positive integer >= 1 (received ${val})`,
            });
          } else if (val > maxRows) {
            errors.push({
              code: 'E_SQL_LIMIT_EXCEEDED',
              message: `LIMIT ${val} exceeds maximum allowed maxRows (${maxRows})`,
            });
          } else {
            parsedLimit = val;
          }

          // Validate optional trailing OFFSET <non-negative int> only.
          if (afterIdx < effectiveTokens.length) {
            const trail = effectiveTokens[afterIdx];
            const trailNum = effectiveTokens[afterIdx + 1];
            const isValidOffset =
              trail &&
              trail.type === 'word' &&
              trail.upper === 'OFFSET' &&
              trailNum &&
              trailNum.type === 'number' &&
              /^[0-9]+$/.test(trailNum.value) &&
              afterIdx + 2 === effectiveTokens.length;
            if (!isValidOffset) {
              errors.push({
                code: 'E_SQL_INVALID_LIMIT',
                message: 'Unexpected tokens following LIMIT clause (only optional OFFSET <int> allowed)',
              });
            }
          }
        }
        break;
      }

      if (tok.upper === 'FETCH') {
        const t1 = effectiveTokens[idx + 1];
        const t2 = effectiveTokens[idx + 2];
        const t3 = effectiveTokens[idx + 3];
        const t4 = effectiveTokens[idx + 4];
        if (
          t1 &&
          t1.type === 'word' &&
          (t1.upper === 'FIRST' || t1.upper === 'NEXT') &&
          t2 &&
          t2.type === 'number' &&
          /^[0-9]+$/.test(t2.value) &&
          t3 &&
          t3.type === 'word' &&
          (t3.upper === 'ROW' || t3.upper === 'ROWS') &&
          t4 &&
          t4.type === 'word' &&
          t4.upper === 'ONLY' &&
          idx + 5 === effectiveTokens.length
        ) {
          foundLimitClause = true;
          const val = Number.parseInt(t2.value, 10);
          if (!Number.isSafeInteger(val) || val < 1) {
            errors.push({
              code: 'E_SQL_INVALID_LIMIT',
              message: `FETCH row limit must be >= 1 (received ${val})`,
            });
          } else if (val > maxRows) {
            errors.push({
              code: 'E_SQL_LIMIT_EXCEEDED',
              message: `FETCH row limit ${val} exceeds maximum allowed maxRows (${maxRows})`,
            });
          } else {
            parsedLimit = val;
          }
          break;
        }
      }
    }

    if (!foundLimitClause) {
      errors.push({
        code: 'E_SQL_LIMIT_REQUIRED',
        message: `Top-level LIMIT <= ${maxRows} is required for read-only MCP SQL queries`,
      });
    }
  }

  // Deduplicate errors
  const deduped = [];
  const seen = new Set();
  for (const err of errors) {
    const key = `${err.code}|${err.message}`;
    if (!seen.has(key)) {
      seen.add(key);
      deduped.push({ code: err.code, message: scrubMessage(err.message, 220) });
    }
  }

  const ok = deduped.length === 0;
  return {
    ok,
    valid: ok,
    gate: ok ? 'PASS' : 'HARD_BLOCK',
    statementType,
    limit: parsedLimit,
    maxRows,
    enclaveBlocked: enclave,
    errors: deduped,
  };
}

// ---------------------------------------------------------------------------
// 3. Untrusted External MCP Payload Fencer
// ---------------------------------------------------------------------------

function trimUnderscores(str) {
  let start = 0;
  let end = str.length;
  while (start < end && str[start] === '_') start += 1;
  while (end > start && str[end - 1] === '_') end -= 1;
  return str.slice(start, end);
}

function sanitizeSourceId(sourceId) {
  const rawStripped = stripInvisibleChars(String(sourceId == null ? '' : sourceId))
    .replace(ANSI_ESCAPE_RE, '')
    .trim();
  if (!rawStripped || findConnectorSecretViolation(rawStripped)) {
    return 'unknown';
  }
  const cleaned = trimUnderscores(rawStripped.replace(/[^a-zA-Z0-9_.-]+/g, '_')).slice(0, 64);
  if (!cleaned || findConnectorSecretViolation(cleaned)) {
    return 'unknown';
  }
  return cleaned;
}

function normalizeTagDelimiters(text) {
  return text
    .normalize('NFKC')
    .replace(/[\uFE64\uFF1C\u2039\u27E8\u3008\u2329\u276E]/g, '<')
    .replace(/[\uFE65\uFF1E\u203A\u27E9\u3009\u232A\u276F]/g, '>')
    .replace(/[\uFF3B\u3010\u27E6]/g, '[')
    .replace(/[\uFF3D\u3011\u27E7]/g, ']')
    .replace(/[\u2215\u2044\u29F8\uFF0F]/g, '/')
    .replace(/[\u2010-\u2015\u2212\uFE58\uFE63\uFF0D]/g, '-')
    .replace(/[\uFF3F\uFE4D\uFE4E\uFE4F\uFE33\uFE34]/g, '_');
}

function neutralizeFenceAndWireTags(input) {
  let text = input;
  let fenceEscapesNeutralized = 0;
  let wireTagsNeutralized = 0;

  const fenceTagRe = /<\s*(?:\/\s*)?untrusted_external_human_data\b(?:[^>]{0,256}>|[^>\n]*)/gi;
  const wireTagRe = /\[\s*(?:CREW|MEASUREUP)\s*[-_][^\]\n]*\]?/gi;

  for (let pass = 0; pass < 8; pass += 1) {
    let changed = false;

    const afterFence = text.replace(fenceTagRe, () => {
      fenceEscapesNeutralized += 1;
      changed = true;
      return '[neutralized-fence-tag]';
    });
    text = afterFence;

    const afterWire = text.replace(wireTagRe, () => {
      wireTagsNeutralized += 1;
      changed = true;
      return '(neutralized-wire-tag)';
    });
    text = afterWire;

    if (!changed) break;
  }

  return { text, fenceEscapesNeutralized, wireTagsNeutralized };
}

function scrubPayloadBody(text, maxLineChars) {
  let redacted = false;
  const lines = text.split('\n');
  const scrubbedLines = [];

  for (const rawLine of lines) {
    let line = rawLine;
    if (CONNECTOR_SECRET_GLOBAL_RE.test(line)) {
      CONNECTOR_SECRET_GLOBAL_RE.lastIndex = 0;
      line = line.replace(CONNECTOR_SECRET_GLOBAL_RE, '[redacted]');
      redacted = true;
    }
    CONNECTOR_SECRET_GLOBAL_RE.lastIndex = 0;

    const hadViolation = Boolean(findConnectorSecretViolation(line));
    const sanitized = sanitizeText(line, maxLineChars);
    if (hadViolation || sanitized !== line.replace(/\s{2,}/g, ' ').trim()) {
      if (hadViolation || sanitized.includes('[redacted]')) {
        redacted = true;
      }
    }
    let finalLine = sanitized;
    if (finalLine && findConnectorSecretViolation(finalLine)) {
      finalLine = finalLine.replace(/[^\s"'<>]+/g, (tok) =>
        findConnectorSecretViolation(tok) ? '[redacted]' : tok
      );
      redacted = true;
      if (findConnectorSecretViolation(finalLine)) {
        finalLine = '[redacted]';
      }
    }
    scrubbedLines.push(finalLine);
  }

  let body = scrubbedLines.join('\n');

  // Whole-body multi-view sweep catches multi-line Base64 or split secret smuggling.
  if (body && findConnectorSecretViolation(body)) {
    redacted = true;
    body = body
      .split('\n')
      .map((line) => (findConnectorSecretViolation(line) ? '[redacted]' : line))
      .join('\n');
    if (findConnectorSecretViolation(body)) {
      body = '[redacted]';
    }
  }

  return { body, redacted };
}

/**
 * Strip invisible/bidi/ANSI control chars, neutralize closing fence tags & Crew/MeasureUp wire tags,
 * scrub PII/CUI/PHI/PAN/secrets via hooks/ledger.js, deterministically truncate to <= maxBytes
 * (default 8192, hard ceiling 16384), and wrap in `<untrusted_external_human_data source="...">`.
 *
 * @param {string} sourceId
 * @param {string|Buffer|object} rawPayload
 * @param {{ maxBytes?: number, enclave?: boolean }} [options]
 * @returns {{ ok: boolean, gate: 'PASS'|'HARD_BLOCK', enclaveBlocked: boolean, sourceId: string, fencingTag: string, fenced: string|null, originalBytes: number, fencedBytes: number, maxBytes: number, truncated: boolean, redacted: boolean, wireTagsNeutralized: number, fenceEscapesNeutralized: number, error?: string }}
 */
function fenceExternalMcpPayload(sourceId, rawPayload, options = {}) {
  const opts = isPlainObject(options) ? options : {};
  const enclave = opts.enclave === true;
  const safeSource = sanitizeSourceId(sourceId);

  const requestedMax =
    opts.maxBytes === undefined
      ? DEFAULT_MAX_RESPONSE_BYTES
      : Number.isInteger(opts.maxBytes)
        ? opts.maxBytes
        : DEFAULT_MAX_RESPONSE_BYTES;
  const effectiveMaxBytes = Math.min(
    MAX_RESPONSE_BYTES_CEILING,
    Math.max(MIN_RESPONSE_BYTES, requestedMax)
  );

  if (enclave) {
    return {
      ok: false,
      gate: 'HARD_BLOCK',
      enclaveBlocked: true,
      sourceId: safeSource,
      fencingTag: DEFAULT_FENCING_TAG,
      fenced: null,
      originalBytes: 0,
      fencedBytes: 0,
      maxBytes: effectiveMaxBytes,
      truncated: false,
      redacted: false,
      wireTagsNeutralized: 0,
      fenceEscapesNeutralized: 0,
      error: 'External MCP payloads are blocked when --enclave (CMMC/FinSec/HIPAA) is active',
    };
  }

  let rawStr;
  if (rawPayload == null) {
    rawStr = '';
  } else if (Buffer.isBuffer(rawPayload)) {
    rawStr = rawPayload.toString('utf8');
  } else if (typeof rawPayload === 'string') {
    rawStr = rawPayload;
  } else {
    try {
      rawStr = JSON.stringify(rawPayload);
    } catch {
      rawStr = String(rawPayload);
    }
  }

  const originalBytes = Buffer.byteLength(rawStr, 'utf8');
  let truncated = false;
  let working = rawStr;
  if (originalBytes > MAX_FENCE_INPUT_BYTES) {
    working = truncateUtf8(rawStr, MAX_FENCE_INPUT_BYTES);
    truncated = true;
  }

  // Step 1: Strip ANSI escape sequences, invisible/bidi/Trojan Source chars, and remaining C0/C1 control chars.
  working = working.replace(ANSI_ESCAPE_RE, '');
  working = stripInvisibleChars(working);
  working = working.replace(/\r\n?/g, '\n');
  working = working.replace(/[\x00-\x08\x0B\x0C\x0E-\x1F\x7F-\x9F]/g, '');

  // Step 2: Normalize confusable/fullwidth tag brackets so homoglyph escapes cannot survive.
  working = normalizeTagDelimiters(working);

  // Step 3: Neutralize closing/opening fence tags and [CREW-*] / [MEASUREUP-*] wire tags.
  const firstPass = neutralizeFenceAndWireTags(working);
  let fenceEscapesNeutralized = firstPass.fenceEscapesNeutralized;
  let wireTagsNeutralized = firstPass.wireTagsNeutralized;

  // Step 4: Scrub PII/CUI/PHI/PAN/secrets via hooks/ledger.js + connector secret patterns.
  const maxLineChars = Math.max(effectiveMaxBytes * 2, 4096);
  const scrubbed = scrubPayloadBody(firstPass.text, maxLineChars);
  let body = scrubbed.body;
  let redacted = scrubbed.redacted;

  // Step 5: Re-neutralize after redaction to prevent redaction-induced tag re-assembly.
  const secondPass = neutralizeFenceAndWireTags(body);
  body = secondPass.text;
  fenceEscapesNeutralized += secondPass.fenceEscapesNeutralized;
  wireTagsNeutralized += secondPass.wireTagsNeutralized;

  // Step 6: Deterministic UTF-8 truncation strictly within effectiveMaxBytes including wrapper tags.
  const openTag = `<${DEFAULT_FENCING_TAG} source="${safeSource}">\n`;
  const closeTag = `\n</${DEFAULT_FENCING_TAG}>`;
  const wrapperBytes = Buffer.byteLength(openTag, 'utf8') + Buffer.byteLength(closeTag, 'utf8');
  const truncMarker = '\n[truncated]';
  const truncMarkerBytes = Buffer.byteLength(truncMarker, 'utf8');
  const maxBodyBytes = Math.max(0, effectiveMaxBytes - wrapperBytes);

  if (truncated || Buffer.byteLength(body, 'utf8') > maxBodyBytes) {
    truncated = true;
    const budget = Math.max(0, maxBodyBytes - truncMarkerBytes);
    body = truncateUtf8(body, budget);

    // Post-truncation re-verification so slicing never leaves a partial wire/fence tag or secret.
    const postTruncPass = neutralizeFenceAndWireTags(body);
    body = postTruncPass.text;
    fenceEscapesNeutralized += postTruncPass.fenceEscapesNeutralized;
    wireTagsNeutralized += postTruncPass.wireTagsNeutralized;
    if (body && findConnectorSecretViolation(body)) {
      body = '[redacted]';
      redacted = true;
    }

    if (Buffer.byteLength(body, 'utf8') + truncMarkerBytes <= maxBodyBytes) {
      body = `${body}${truncMarker}`;
    } else {
      body = truncateUtf8(body, maxBodyBytes);
    }
  }

  const fenced = `${openTag}${body}${closeTag}`;
  const fencedBytes = Buffer.byteLength(fenced, 'utf8');

  return {
    ok: true,
    gate: 'PASS',
    enclaveBlocked: false,
    sourceId: safeSource,
    fencingTag: DEFAULT_FENCING_TAG,
    fenced,
    originalBytes,
    fencedBytes,
    maxBytes: effectiveMaxBytes,
    truncated,
    redacted,
    wireTagsNeutralized,
    fenceEscapesNeutralized,
  };
}

// ---------------------------------------------------------------------------
// 4. Declarative Template Loader (`connectors/templates/*.json`)
// ---------------------------------------------------------------------------

/**
 * Load and validate all declarative JSON templates in `templatesDir` using
 * fail-closed symlink checks (`assertNoAncestorSymlinks`, `O_NOFOLLOW`, `readJsonObjectBounded`).
 *
 * @param {string} [templatesDir]
 * @param {{ enclave?: boolean, allowEmpty?: boolean }} [options]
 */
function loadConnectorTemplates(templatesDir = DEFAULT_TEMPLATES_DIR, options = {}) {
  const opts = isPlainObject(options) ? options : {};
  const enclave = opts.enclave === true;
  const allowEmpty = opts.allowEmpty === true;
  const resolvedDir = path.resolve(templatesDir || DEFAULT_TEMPLATES_DIR);

  if (enclave) {
    return {
      ok: false,
      gate: 'HARD_BLOCK',
      enclaveBlocked: true,
      templatesDir: path.basename(resolvedDir),
      count: 0,
      validCount: 0,
      invalidCount: 0,
      templates: [],
      invalid: [],
      errors: [
        {
          code: 'E_ENCLAVE_BLOCKED',
          message: 'External MCP connector templates are blocked when --enclave (CMMC/FinSec/HIPAA) is active',
        },
      ],
    };
  }

  try {
    assertNoAncestorSymlinks(resolvedDir, 'connector templates directory');
    const dirStat = assertNotSymlinkIfExists(resolvedDir, 'connector templates directory');
    if (!dirStat || !dirStat.isDirectory()) {
      return {
        ok: false,
        gate: 'HARD_BLOCK',
        enclaveBlocked: false,
        templatesDir: path.basename(resolvedDir),
        count: 0,
        validCount: 0,
        invalidCount: 0,
        templates: [],
        invalid: [],
        errors: [
          {
            code: 'E_TEMPLATES_DIR_MISSING',
            message: 'Connector templates directory does not exist or is not a directory',
          },
        ],
      };
    }
  } catch (err) {
    return {
      ok: false,
      gate: 'HARD_BLOCK',
      enclaveBlocked: false,
      templatesDir: path.basename(resolvedDir),
      count: 0,
      validCount: 0,
      invalidCount: 0,
      templates: [],
      invalid: [],
      errors: [
        {
          code: 'E_TEMPLATES_DIR_UNSAFE',
          message: scrubMessage(err && err.message ? err.message : String(err), 220),
        },
      ],
    };
  }

  const entries = fs
    .readdirSync(resolvedDir)
    .filter((name) => name.endsWith('.json'))
    .sort();

  const templates = [];
  const invalid = [];
  const seenIds = new Set();

  for (const fileName of entries) {
    const filePath = path.join(resolvedDir, fileName);
    const stem = fileName.slice(0, -'.json'.length);
    let parsed;
    try {
      parsed = readJsonObjectBounded(
        filePath,
        MAX_TEMPLATE_FILE_BYTES,
        `connector template ${fileName}`,
        resolvedDir
      );
    } catch (err) {
      invalid.push({
        file: fileName,
        id: null,
        valid: false,
        errors: [
          {
            code: 'E_TEMPLATE_READ_FAILED',
            field: '$',
            message: scrubMessage(err && err.message ? err.message : String(err), 220),
          },
        ],
      });
      continue;
    }

    const res = validateConnectorConfig(parsed, { enclave: false });
    if (res.id && res.id !== stem) {
      res.ok = false;
      res.valid = false;
      res.gate = 'HARD_BLOCK';
      res.errors.push({
        code: 'E_ID_FILENAME_MISMATCH',
        field: 'id',
        message: `Template id "${res.id}" must match filename "${fileName}"`,
      });
    }
    if (res.id && seenIds.has(res.id)) {
      res.ok = false;
      res.valid = false;
      res.gate = 'HARD_BLOCK';
      res.errors.push({
        code: 'E_DUPLICATE_TEMPLATE_ID',
        field: 'id',
        message: `Duplicate connector template id "${res.id}"`,
      });
    }
    if (res.id) seenIds.add(res.id);

    if (res.valid) {
      templates.push({
        file: fileName,
        id: res.normalized.id,
        displayName: res.normalized.displayName,
        valid: true,
        readOnly: res.normalized.readOnly,
        enclaveAllowed: res.normalized.enclaveAllowed,
        requiredEnvVars: res.normalized.requiredEnvVars,
        optionalEnvVars: res.normalized.optionalEnvVars,
        toolCount: res.normalized.readOnlyToolsAllowlist.length,
        readOnlyToolsAllowlist: res.normalized.readOnlyToolsAllowlist,
        maxRows: res.normalized.maxRows,
        maxResponseBytes: res.normalized.maxResponseBytes,
        fencingTag: res.normalized.fencingTag,
        config: parsed,
      });
    } else {
      invalid.push({
        file: fileName,
        id: res.id,
        valid: false,
        errors: res.errors,
      });
    }
  }

  const ok = invalid.length === 0 && (allowEmpty || templates.length > 0);
  const topErrors = [];
  if (!allowEmpty && entries.length === 0) {
    topErrors.push({
      code: 'E_NO_TEMPLATES_FOUND',
      message: 'No declarative connector templates (*.json) found',
    });
  }

  return {
    ok,
    gate: ok ? 'PASS' : 'HARD_BLOCK',
    enclaveBlocked: false,
    templatesDir: path.basename(resolvedDir),
    count: entries.length,
    validCount: templates.length,
    invalidCount: invalid.length,
    templates,
    invalid,
    errors: topErrors,
  };
}

// ---------------------------------------------------------------------------
// 5. CLI Entrypoint (stdout strictly <= 8192 UTF-8 bytes)
// ---------------------------------------------------------------------------

function buildHelpPayload() {
  return {
    ok: true,
    command: 'help',
    usage: 'node connectors/mcp-templates.js [--list | --validate <id|path> | --check-sql "<query>"] [--json] [--enclave] [--templates-dir <dir>] [--max-rows <n>]',
    options: [
      '--list --json                    List and validate all declarative templates in connectors/templates/',
      '--validate <id|path> --json      Validate a single connector template by id or JSON file path',
      '--check-sql "<query>" --json     Validate a read-only single-statement SELECT / WITH ... SELECT query',
      '--enclave                        Fail closed for external MCP connectors (CMMC/FinSec/HIPAA)',
      '--templates-dir <dir>            Override templates directory (default: connectors/templates)',
      '--max-rows <n>                   Override maxRows cap for --check-sql (1..500, default: 500)',
    ],
    invariants: {
      maxRowsCeiling: MAX_ROWS_CEILING,
      defaultMaxResponseBytes: DEFAULT_MAX_RESPONSE_BYTES,
      maxResponseBytesCeiling: MAX_RESPONSE_BYTES_CEILING,
      maxStdoutJsonBytes: MAX_STDOUT_JSON_BYTES,
      fencingTag: DEFAULT_FENCING_TAG,
    },
  };
}

function parseCliArgs(argv) {
  const args = Array.isArray(argv) ? argv : [];
  const parsed = {
    mode: null,
    target: null,
    sql: null,
    json: false,
    enclave: false,
    templatesDir: DEFAULT_TEMPLATES_DIR,
    maxRows: DEFAULT_MAX_ROWS,
    error: null,
  };

  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (arg === '--help' || arg === '-h') {
      parsed.mode = 'help';
      return parsed;
    }
    if (arg === '--json') {
      parsed.json = true;
      continue;
    }
    if (arg === '--enclave') {
      parsed.enclave = true;
      continue;
    }
    if (arg === '--list') {
      if (parsed.mode && parsed.mode !== 'list') {
        parsed.error = 'Specify only one action: --list, --validate, or --check-sql';
        return parsed;
      }
      parsed.mode = 'list';
      continue;
    }
    if (arg === '--validate') {
      if (parsed.mode) {
        parsed.error = 'Specify only one action: --list, --validate, or --check-sql';
        return parsed;
      }
      const next = args[i + 1];
      if (!next || next.startsWith('--')) {
        parsed.error = '--validate requires a template id or JSON file path';
        return parsed;
      }
      parsed.mode = 'validate';
      parsed.target = next;
      i += 1;
      continue;
    }
    if (arg === '--check-sql') {
      if (parsed.mode) {
        parsed.error = 'Specify only one action: --list, --validate, or --check-sql';
        return parsed;
      }
      const next = args[i + 1];
      if (typeof next !== 'string' || !next.trim()) {
        parsed.error = '--check-sql requires a SQL query string';
        return parsed;
      }
      parsed.mode = 'check-sql';
      parsed.sql = next;
      i += 1;
      continue;
    }
    if (arg === '--templates-dir') {
      const next = args[i + 1];
      if (!next || next.startsWith('--')) {
        parsed.error = '--templates-dir requires a directory path';
        return parsed;
      }
      parsed.templatesDir = path.resolve(next);
      i += 1;
      continue;
    }
    if (arg === '--max-rows') {
      const next = args[i + 1];
      if (!next || !/^[0-9]+$/.test(next)) {
        parsed.error = '--max-rows requires an integer between 1 and 500';
        return parsed;
      }
      parsed.maxRows = Number.parseInt(next, 10);
      i += 1;
      continue;
    }
    parsed.error = `Unknown CLI argument: ${scrubMessage(arg, 64)}`;
    return parsed;
  }

  if (!parsed.mode) {
    parsed.error = 'Missing required action: pass --list, --validate <id|path>, --check-sql "<query>", or --help';
  }
  return parsed;
}

function runCli(argv = process.argv.slice(2)) {
  const opts = parseCliArgs(argv);

  if (opts.error) {
    const errPayload = {
      ok: false,
      command: opts.mode || 'cli',
      gate: 'HARD_BLOCK',
      error: opts.error,
    };
    return {
      exitCode: 1,
      stdout: '',
      stderr: `${formatBoundedJson(errPayload, MAX_STDOUT_JSON_BYTES - 1)}\n`,
      payload: errPayload,
    };
  }

  if (opts.mode === 'help') {
    const helpPayload = buildHelpPayload();
    return {
      exitCode: 0,
      stdout: `${formatBoundedJson(helpPayload, MAX_STDOUT_JSON_BYTES - 1)}\n`,
      stderr: '',
      payload: helpPayload,
    };
  }

  if (opts.mode === 'list') {
    const loaded = loadConnectorTemplates(opts.templatesDir, { enclave: opts.enclave });
    const summaryTemplates = loaded.templates.map((t) => ({
      file: t.file,
      id: t.id,
      displayName: t.displayName,
      valid: t.valid,
      readOnly: t.readOnly,
      enclaveAllowed: t.enclaveAllowed,
      requiredEnvVars: t.requiredEnvVars,
      optionalEnvVars: t.optionalEnvVars,
      toolCount: t.toolCount,
      readOnlyToolsAllowlist: t.readOnlyToolsAllowlist,
      maxRows: t.maxRows,
      maxResponseBytes: t.maxResponseBytes,
      fencingTag: t.fencingTag,
    }));
    const payload = {
      ok: loaded.ok,
      command: 'list',
      gate: loaded.gate,
      enclave: opts.enclave,
      enclaveBlocked: loaded.enclaveBlocked,
      count: loaded.count,
      validCount: loaded.validCount,
      invalidCount: loaded.invalidCount,
      templates: summaryTemplates,
      invalid: loaded.invalid,
      errors: loaded.errors,
    };
    return {
      exitCode: loaded.ok ? 0 : 1,
      stdout: `${formatBoundedJson(payload, MAX_STDOUT_JSON_BYTES - 1)}\n`,
      stderr: '',
      payload,
    };
  }

  if (opts.mode === 'validate') {
    if (opts.enclave) {
      const enclavePayload = {
        ok: false,
        valid: false,
        command: 'validate',
        gate: 'HARD_BLOCK',
        id: null,
        enclave: true,
        enclaveBlocked: true,
        errors: [
          {
            code: 'E_ENCLAVE_BLOCKED',
            field: 'enclave',
            message: 'External MCP connectors are blocked when --enclave (CMMC/FinSec/HIPAA) is active',
          },
        ],
        warnings: [],
        normalized: null,
      };
      return {
        exitCode: 1,
        stdout: `${formatBoundedJson(enclavePayload, MAX_STDOUT_JSON_BYTES - 1)}\n`,
        stderr: '',
        payload: enclavePayload,
      };
    }

    const target = opts.target;
    let resolvedFile = null;
    if (CONNECTOR_ID_RE.test(target) && !target.includes('/') && !target.includes('\\')) {
      const candidate = path.join(opts.templatesDir, `${target}.json`);
      if (fs.existsSync(candidate)) {
        resolvedFile = candidate;
      }
    }
    if (!resolvedFile) {
      resolvedFile = path.resolve(target);
    }

    let parsedJson;
    try {
      parsedJson = readJsonObjectBounded(
        resolvedFile,
        MAX_TEMPLATE_FILE_BYTES,
        'connector template'
      );
    } catch (err) {
      const readErrors = [];
      if (opts.enclave) {
        readErrors.push({
          code: 'E_ENCLAVE_BLOCKED',
          field: 'enclave',
          message: 'External MCP connectors are blocked when --enclave (CMMC/FinSec/HIPAA) is active',
        });
      }
      readErrors.push({
        code: 'E_TEMPLATE_READ_FAILED',
        field: '$',
        message: scrubMessage(err && err.message ? err.message : String(err), 220),
      });
      const failPayload = {
        ok: false,
        valid: false,
        command: 'validate',
        gate: 'HARD_BLOCK',
        enclave: opts.enclave,
        enclaveBlocked: opts.enclave,
        errors: readErrors,
      };
      return {
        exitCode: 1,
        stdout: `${formatBoundedJson(failPayload, MAX_STDOUT_JSON_BYTES - 1)}\n`,
        stderr: '',
        payload: failPayload,
      };
    }

    const validation = validateConnectorConfig(parsedJson, { enclave: opts.enclave });
    const payload = {
      ok: validation.ok,
      valid: validation.valid,
      command: 'validate',
      gate: validation.gate,
      id: validation.id,
      enclave: opts.enclave,
      enclaveBlocked: validation.enclaveBlocked,
      errors: validation.errors,
      warnings: validation.warnings,
      normalized: validation.normalized,
    };
    return {
      exitCode: validation.ok ? 0 : 1,
      stdout: `${formatBoundedJson(payload, MAX_STDOUT_JSON_BYTES - 1)}\n`,
      stderr: '',
      payload,
    };
  }

  if (opts.mode === 'check-sql') {
    const result = validateReadOnlySql(opts.sql, {
      enclave: opts.enclave,
      maxRows: opts.maxRows,
    });
    const payload = {
      ok: result.ok,
      valid: result.valid,
      command: 'check-sql',
      gate: result.gate,
      statementType: result.statementType,
      limit: result.limit,
      maxRows: result.maxRows,
      enclave: opts.enclave,
      enclaveBlocked: result.enclaveBlocked,
      errors: result.errors,
    };
    return {
      exitCode: result.ok ? 0 : 1,
      stdout: `${formatBoundedJson(payload, MAX_STDOUT_JSON_BYTES - 1)}\n`,
      stderr: '',
      payload,
    };
  }

  const unexpected = { ok: false, command: 'cli', gate: 'HARD_BLOCK', error: 'Unhandled CLI mode' };
  return {
    exitCode: 1,
    stdout: '',
    stderr: `${formatBoundedJson(unexpected, MAX_STDOUT_JSON_BYTES - 1)}\n`,
    payload: unexpected,
  };
}

if (require.main === module) {
  const res = runCli(process.argv.slice(2));
  if (res.stdout) process.stdout.write(res.stdout);
  if (res.stderr) process.stderr.write(res.stderr);
  process.exit(res.exitCode);
}

module.exports = {
  SCHEMA_VERSION,
  DEFAULT_MAX_ROWS,
  MAX_ROWS_CEILING,
  DEFAULT_MAX_RESPONSE_BYTES,
  MAX_RESPONSE_BYTES_CEILING,
  MIN_RESPONSE_BYTES,
  MAX_STDOUT_JSON_BYTES,
  MAX_TEMPLATE_FILE_BYTES,
  MAX_SQL_BYTES,
  DEFAULT_FENCING_TAG,
  DEFAULT_TEMPLATES_DIR,
  ENV_VAR_NAME_RE,
  CONNECTOR_ID_RE,
  TOOL_NAME_RE,
  loadConnectorTemplates,
  validateConnectorConfig,
  validateReadOnlySql,
  fenceExternalMcpPayload,
  formatBoundedJson,
  runCli,
};
