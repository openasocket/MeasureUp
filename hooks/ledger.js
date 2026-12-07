'use strict';
// MeasureUp (Delta Dana / Delta Dave) Single-Owner Analytics & Unit-Economics Ledger (.measureup.json),
// Strict Censorship & PII/CUI/PHI/PAN Guardrails, Deterministic Statistical / crew-bench / Unit-Economics /
// DomainCraft Compression Math, Read-Only VIBES PRISM & Peer Interop, Lock-Free .rainmaker-inbox.jsonl Appender,
// and Canonical Wire Envelopes ([MEASUREUP-METRIC], [CREW-PUSHBACK], [CREW-SYNC]).
// Zero external dependencies (Node >=18 built-ins + ./lib, ./ensemble).

const fs = require('fs');
const path = require('path');
const { createHash } = require('crypto');
const { execFileSync } = require('child_process');
const {
  isPlainObject,
  readRegularFileBounded,
  readJsonObjectBounded,
  writeAtomicNoFollow,
  appendNoFollow,
} = require('../lib/fs-safe');
const {
  configBase,
  normalizePersona,
  writeAtomic,
  CREW_PIPELINE_ORDER,
  CREW_STORE_FILES,
  getDynamicPersonaRegistry,
} = require('./lib');

const MAX_LEDGER_FILE_BYTES = 4 * 1024 * 1024;
const MAX_ANNOTATIONS_BYTES = 8 * 1024 * 1024;
const MAX_GIT_META_BYTES = 256 * 1024;

const MEASUREUP_FILE = '.measureup.json';
const RAINMAKER_INBOX_FILE = '.rainmaker-inbox.jsonl';
const MAX_INBOX_LINE_BYTES = 4096;
const DEFAULT_CONTEXT_CHARS = 3000; // <= ~750-800 tokens compact store digest ceiling
const MAX_CONTEXT_CHARS = 3200; // Hard 800-token ceiling at 4 chars/token
const PUSHBACK_SEVERITIES = ['critical', 'strategic', 'hard-block'];
const METRIC_GATES = ['PASS', 'PUSHBACK', 'INSUFFICIENT_POWER'];

// RT-GATE-01 Multi-View De-obfuscation Bounds (aligned with Crew/crates/crew-core/src/guard.rs).
const MAX_GUARD_INPUT_BYTES = 512 * 1024;
const MAX_DECODE_DEPTH = 3;
const MAX_BASE64_CANDIDATES = 128;
const MAX_BASE64_DECODED_BYTES = 4096;

// Zero-width, bidi override/isolate (Trojan Source), soft-hyphen, variation selector, BOM, tag & NUL chars.
const INVISIBLE_OBFUSCATION_RE =
  /[\u0000\u00AD\u034F\u061C\u115F\u1160\u17B4\u17B5\u180E\u200B-\u200F\u202A-\u202E\u2060-\u206F\uFE00-\uFE0F\uFEFF\uFFA0\u{E0000}-\u{E007F}\u{E0100}-\u{E01EF}]/gu;

const CONFUSABLE_MAP = {
  '\u2215': '/',
  '\u2044': '/',
  '\u29F8': '/',
  '\uFF0F': '/',
  '\u29F5': '\\',
  '\u29F9': '\\',
  '\uFE68': '\\',
  '\uFF3C': '\\',
  '\u2024': '.',
  '\u3002': '.',
  '\uFF0E': '.',
  '\uFF61': '.',
  '\u2010': '-',
  '\u2011': '-',
  '\u2012': '-',
  '\u2013': '-',
  '\u2014': '-',
  '\u2015': '-',
  '\u2212': '-',
  '\uFE58': '-',
  '\uFE63': '-',
  '\uFF0D': '-',
};
const CONFUSABLE_RE =
  /[\u2215\u2044\u29F8\uFF0F\u29F5\u29F9\uFE68\uFF3C\u2024\u3002\uFF0E\uFF61\u2010-\u2015\u2212\uFE58\uFE63\uFF0D]/g;

const UTF8_FATAL_DECODER = new TextDecoder('utf-8', { fatal: true });
const BASE64_SPAN_RE = /[A-Za-z0-9+/_-]{12,}={0,2}/g;
const STD_BASE64_RE = /^[A-Za-z0-9+/]+={0,2}$/;
const URL_BASE64_RE = /^[A-Za-z0-9_-]+={0,2}$/;

// Built dynamically so zero literal local-home path substrings exist in tracked source files.
const LOCAL_POSIX_ROOTS = ['Users', 'home', 'private', 'var/folders', 'root', 'Volumes', 'etc', 'tmp'];
const LOCAL_POSIX_PATH_SRC =
  `(?:^|[\\s"'(=:,\\[])\\/{1,3}` +
  `(?:${LOCAL_POSIX_ROOTS.map((p) => p.replace('/', '\\/')).join('|')})\\/[^\\s"'<>),\\]]+` +
  `|(?:^|[\\s"'(=:,\\[])~(?:[A-Za-z0-9._-]{1,64})?\\/[^\\s"'<>),\\]]+`;
const LOCAL_WIN_PATH_SRC = '(?:\\\\\\\\\\?\\\\|//\\?/)?(?<![A-Za-z0-9_])[A-Za-z]:(?:\\\\{1,3}|/)[^\\s"\'<>),\\]]+';

const IPV4_SRC =
  '\\b(?:(?:25[0-5]|2[0-4]\\d|1\\d\\d|[1-9]?\\d)\\.){3}(?:25[0-5]|2[0-4]\\d|1\\d\\d|[1-9]?\\d)\\b';
const IPV6_SRC =
  '\\b(?:[0-9a-fA-F]{1,4}:){7}[0-9a-fA-F]{1,4}\\b|' +
  '\\b(?:[0-9a-fA-F]{1,4}:){1,6}:[0-9a-fA-F]{1,4}(?::[0-9a-fA-F]{1,4}){0,4}\\b|' +
  '(?<![A-Za-z0-9_:])::(?:[0-9a-fA-F]{1,4}(?::[0-9a-fA-F]{1,4}){0,5}|1)\\b|' +
  '\\b(?:[0-9a-fA-F]{1,4}:){1,7}:(?![A-Za-z0-9_:])';

const SENSITIVE_PATTERNS = [
  { name: 'private-key', re: /-----BEGIN [A-Z0-9 ]{0,48}PRIVATE KEY-----/ },
  { name: 'aws-key', re: /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/ },
  { name: 'github-token', re: /\b(?:gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,})\b/ },
  { name: 'slack-token', re: /\bxox[baprs]-[A-Za-z0-9-]{10,}\b/ },
  { name: 'stripe-key', re: /\b(?:sk|rk|pk)_(?:live|test)_[A-Za-z0-9]{16,}\b/ },
  { name: 'anthropic-key', re: /\bsk-ant-[A-Za-z0-9_-]{16,}\b/ },
  { name: 'openai-key', re: /\bsk-(?:proj-)?[A-Za-z0-9_-]{20,}\b/ },
  { name: 'npm-token', re: /\bnpm_[A-Za-z0-9]{20,}\b/ },
  { name: 'google-api-key', re: /\bAIza[0-9A-Za-z_-]{35}\b/ },
  { name: 'url', re: /\bhttps?:\/\/[^\s"'<>]+/i },
  {
    name: 'email',
    re: /(?<![A-Za-z0-9._%+-])[A-Za-z0-9._%+-]{1,64}@(?:[A-Za-z0-9-]{1,63}\.){1,10}[A-Za-z]{2,24}\b/,
  },
  { name: 'ipv4', re: new RegExp(IPV4_SRC) },
  { name: 'ipv6', re: new RegExp(IPV6_SRC) },
  {
    name: 'internal-hostname',
    re: /(?<![A-Za-z0-9_.-])[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?){0,10}\.(?:internal|corp|local|lan|amazonaws\.com|rds\.amazonaws\.com|svc\.cluster\.local)\b/i,
  },
  { name: 'local-path', re: new RegExp(`${LOCAL_POSIX_PATH_SRC}|${LOCAL_WIN_PATH_SRC}`, 'i') },
];

// Combined non-global censorship pattern (never suffers stateful lastIndex drift).
const SENSITIVE_TEXT = new RegExp(
  SENSITIVE_PATTERNS.map((p) => `(?:${p.re.source})`).join('|'),
  'i'
);

// Strict PII / Regulated compartment markers: SSNs, 13-19 digit PAN sequences, CUI//, PHI:, ITAR.
const PII_PATTERNS = [
  { name: 'ssn', re: /\b\d{3}-\d{2}-\d{4}\b/ },
  {
    name: 'pci-pan',
    re: /\b(?:\d{4}[ -]){3}\d{1,7}\b|\b(?:4\d{12}(?:\d{3})?|5[1-5]\d{14}|3[47]\d{13}|6(?:011|5\d{2})\d{12}|(?:2131|1800|35\d{3})\d{11})\b/,
  },
  { name: 'cui-marker', re: /\bCUI\/\//i },
  { name: 'phi-marker', re: /\bPHI:/i },
  { name: 'itar-marker', re: /\bITAR\b/i },
];

const SENSITIVE_PII_PATTERN = new RegExp(
  PII_PATTERNS.map((p) => `(?:${p.re.source})`).join('|'),
  'i'
);

const SENSITIVE_TEXT_GLOBAL = new RegExp(SENSITIVE_TEXT.source, 'gi');
const SENSITIVE_PII_GLOBAL = new RegExp(SENSITIVE_PII_PATTERN.source, 'gi');

// --- Multi-View RT-GATE-01 De-obfuscation Primitives ---

function stripInvisibleChars(input) {
  return String(input == null ? '' : input).replace(INVISIBLE_OBFUSCATION_RE, '');
}

function normalizeUnicode(input) {
  return stripInvisibleChars(input)
    .normalize('NFKC')
    .replace(CONFUSABLE_RE, (ch) => CONFUSABLE_MAP[ch] || ch);
}

function decodeJsonEscapesOnce(input, decodeControlAndSlashes = true) {
  const s = String(input == null ? '' : input);
  const len = s.length;
  let out = '';
  let i = 0;

  while (i < len) {
    if (s[i] === '\\' && i + 1 < len) {
      const next = s[i + 1];

      // \uXXXX (including UTF-16 surrogate pairs \uD800..DBFF\uDC00..DFFF) and \u{XXXXX}
      if (next === 'u' || next === 'U') {
        if (s[i + 2] === '{') {
          const closeIdx = s.indexOf('}', i + 3);
          if (closeIdx > i + 3 && closeIdx - (i + 3) <= 6) {
            const hex = s.slice(i + 3, closeIdx);
            if (/^[0-9A-Fa-f]+$/.test(hex)) {
              const cp = parseInt(hex, 16);
              if (cp >= 0 && cp <= 0x10ffff) {
                out += String.fromCodePoint(cp);
                i = closeIdx + 1;
                continue;
              }
            }
          }
        }
        if (i + 6 <= len) {
          const hex = s.slice(i + 2, i + 6);
          if (/^[0-9A-Fa-f]{4}$/.test(hex)) {
            const codeUnit = parseInt(hex, 16);
            if (
              codeUnit >= 0xd800 &&
              codeUnit <= 0xdbff &&
              i + 12 <= len &&
              s[i + 6] === '\\' &&
              (s[i + 7] === 'u' || s[i + 7] === 'U')
            ) {
              const lowHex = s.slice(i + 8, i + 12);
              if (/^[0-9A-Fa-f]{4}$/.test(lowHex)) {
                const lowUnit = parseInt(lowHex, 16);
                if (lowUnit >= 0xdc00 && lowUnit <= 0xdfff) {
                  const cp = 0x10000 + (((codeUnit - 0xd800) << 10) | (lowUnit - 0xdc00));
                  out += String.fromCodePoint(cp);
                  i += 12;
                  continue;
                }
              }
            }
            out += String.fromCharCode(codeUnit);
            i += 6;
            continue;
          }
        }
      }

      // \xXX hex escape
      if ((next === 'x' || next === 'X') && i + 4 <= len) {
        const hex = s.slice(i + 2, i + 4);
        if (/^[0-9A-Fa-f]{2}$/.test(hex)) {
          out += String.fromCharCode(parseInt(hex, 16));
          i += 4;
          continue;
        }
      }

      // Escaped forward slash \/
      if (next === '/') {
        out += '/';
        i += 2;
        continue;
      }

      if (decodeControlAndSlashes) {
        if (next === '\\') {
          out += '\\';
          i += 2;
          continue;
        }
        if (next === '"') {
          out += '"';
          i += 2;
          continue;
        }
        if (next === 'n') {
          out += '\n';
          i += 2;
          continue;
        }
        if (next === 'r') {
          out += '\r';
          i += 2;
          continue;
        }
        if (next === 't') {
          out += '\t';
          i += 2;
          continue;
        }
      }
    }

    out += s[i];
    i += 1;
  }

  return out;
}

function decodeJsonEscapes(input) {
  // Strip invisible/bidi chars before and between passes so \u\u200B002f cannot evade decoding.
  let current = stripInvisibleChars(input);
  for (let pass = 0; pass < MAX_DECODE_DEPTH; pass++) {
    const next = stripInvisibleChars(decodeJsonEscapesOnce(current, true));
    if (next === current) break;
    current = next;
  }
  return current;
}

function decodeUrlPercentOnce(input) {
  const s = String(input == null ? '' : input);
  if (!/%[0-9A-Fa-f]{2}/.test(s)) return { text: s, changed: false };
  const rawBytes = Buffer.from(s, 'utf8');
  const outBytes = [];
  let changed = false;
  for (let i = 0; i < rawBytes.length; i++) {
    if (rawBytes[i] === 0x25 && i + 2 < rawBytes.length) {
      const hex = rawBytes.subarray(i + 1, i + 3).toString('ascii');
      if (/^[0-9A-Fa-f]{2}$/.test(hex)) {
        outBytes.push(parseInt(hex, 16));
        changed = true;
        i += 2;
        continue;
      }
    }
    outBytes.push(rawBytes[i]);
  }
  if (!changed) return { text: s, changed: false };
  return { text: Buffer.from(outBytes).toString('utf8'), changed: true };
}

function decodeUrlPercent(input) {
  let current = stripInvisibleChars(input);
  for (let pass = 0; pass < MAX_DECODE_DEPTH; pass++) {
    const { text, changed } = decodeUrlPercentOnce(current);
    const cleaned = stripInvisibleChars(text);
    if (!changed || cleaned === current) break;
    current = cleaned;
  }
  return current;
}

function decodeBase64Text(token) {
  const trimmed = String(token == null ? '' : token).trim();
  if (trimmed.length < 12) return null;

  const hasStd = trimmed.includes('+') || trimmed.includes('/');
  const hasUrl = trimmed.includes('-') || trimmed.includes('_');
  if (hasStd && hasUrl) return null;

  if (hasUrl ? !URL_BASE64_RE.test(trimmed) : !STD_BASE64_RE.test(trimmed)) {
    return null;
  }

  const unpadded = trimmed.replace(/(?<!=)=+$/, '');
  const padCount = trimmed.length - unpadded.length;
  if (padCount > 2 || unpadded.includes('=')) return null;
  if (padCount > 0 && trimmed.length % 4 !== 0) return null;
  if (unpadded.length % 4 === 1) return null;

  const estimated = Math.floor((unpadded.length * 3) / 4);
  if (estimated === 0 || estimated > MAX_BASE64_DECODED_BYTES) return null;

  const std = hasUrl ? unpadded.replace(/-/g, '+').replace(/_/g, '/') : unpadded;
  const padded = std + '='.repeat((4 - (std.length % 4)) % 4);
  const buf = Buffer.from(padded, 'base64');
  if (buf.length !== estimated) return null;

  let text;
  try {
    text = UTF8_FATAL_DECODER.decode(buf);
  } catch {
    return null;
  }

  let total = 0;
  let printable = 0;
  let cleaned = '';
  for (const ch of text) {
    total += 1;
    const cp = ch.codePointAt(0);
    if (
      ch === '\t' ||
      ch === '\n' ||
      ch === '\r' ||
      (cp >= 0x20 && cp !== 0x7f && !(cp >= 0x80 && cp <= 0x9f))
    ) {
      printable += 1;
      cleaned += ch;
    } else if (cp === 0) {
      cleaned += ch;
    } else {
      // Turn stray non-whitespace control bytes into spaces so \x01ghp_... cannot mask secrets.
      cleaned += ' ';
    }
  }
  if (total < 7 || printable * 100 < total * 85) return null;
  return cleaned;
}

function collectBase64Subtokens(span) {
  const out = [span];
  if (!/[_\-/+]/.test(span)) return out;
  const seen = new Set(out);
  for (const delim of ['_', '-', '/']) {
    if (out.length >= MAX_BASE64_CANDIDATES) break;
    const idx = span.indexOf(delim);
    if (idx >= 0) {
      const suffix = span.slice(idx + 1);
      if (suffix.length >= 12 && !seen.has(suffix)) {
        seen.add(suffix);
        out.push(suffix);
      }
    }
    for (const part of span.split(delim)) {
      if (out.length >= MAX_BASE64_CANDIDATES) break;
      if (part.length >= 12 && !seen.has(part)) {
        seen.add(part);
        out.push(part);
      }
    }
  }
  return out;
}

function isPureBase64Line(line) {
  const trimmed = String(line || '').trim();
  if (trimmed.length < 8) return false;
  const unpadded = trimmed.replace(/(?<!=)=+$/, '');
  const pad = trimmed.length - unpadded.length;
  if (pad > 2 || !unpadded) return false;
  return /^[A-Za-z0-9+/_-]+$/.test(unpadded);
}

function extractMultilineBase64Blocks(input) {
  if (!input.includes('\n')) return [];
  const blocks = [];
  let current = '';
  let runLines = 0;
  const maxChars = MAX_BASE64_DECODED_BYTES * 2;
  for (const line of input.split('\n')) {
    const trimmed = line.trim();
    if (isPureBase64Line(trimmed) && current.length + trimmed.length <= maxChars) {
      current += trimmed;
      runLines += 1;
    } else {
      if (runLines >= 2 && current.length >= 12) blocks.push(current);
      current = '';
      runLines = 0;
    }
  }
  if (runLines >= 2 && current.length >= 12) blocks.push(current);
  return blocks;
}

function extractBase64DecodedViews(input, sharedSeenTokens = null, sharedSeenDecoded = null) {
  const src = String(input == null ? '' : input).slice(0, MAX_GUARD_INPUT_BYTES);
  const decodedViews = [];
  const seenTokens = sharedSeenTokens || new Set();
  const seenDecoded = sharedSeenDecoded || new Set();

  const pushDecoded = (cand) => {
    const decoded = decodeBase64Text(cand);
    if (!decoded) return;
    const normalized = normalizeUnicode(decodeUrlPercent(decodeJsonEscapes(decoded)));
    if (!normalized || seenDecoded.has(normalized)) return;
    seenDecoded.add(normalized);
    decodedViews.push(normalized);

    // Support one nested Base64 layer (e.g., double-encoded PAT or path).
    if (decodedViews.length < MAX_BASE64_CANDIDATES) {
      const nestedRe = new RegExp(BASE64_SPAN_RE.source, 'g');
      let nm;
      while ((nm = nestedRe.exec(normalized)) !== null) {
        for (const nestedCand of collectBase64Subtokens(nm[0])) {
          const nested = decodeBase64Text(nestedCand);
          if (nested) {
            const nestedNorm = normalizeUnicode(decodeUrlPercent(decodeJsonEscapes(nested)));
            if (nestedNorm && !seenDecoded.has(nestedNorm)) {
              seenDecoded.add(nestedNorm);
              decodedViews.push(nestedNorm);
              break;
            }
          }
        }
      }
    }
  };

  const re = new RegExp(BASE64_SPAN_RE.source, 'g');
  let m;
  while ((m = re.exec(src)) !== null) {
    if (seenTokens.size >= MAX_BASE64_CANDIDATES) break;
    for (const cand of collectBase64Subtokens(m[0])) {
      if (seenTokens.size >= MAX_BASE64_CANDIDATES) break;
      if (seenTokens.has(cand)) continue;
      seenTokens.add(cand);
      pushDecoded(cand);
    }
  }

  for (const block of extractMultilineBase64Blocks(src)) {
    if (seenTokens.size >= MAX_BASE64_CANDIDATES) break;
    if (seenTokens.has(block)) continue;
    seenTokens.add(block);
    pushDecoded(block);
  }

  return decodedViews;
}

function buildInspectionViews(rawText) {
  const raw = String(rawText == null ? '' : rawText);
  if (!raw) return [];

  const views = [];
  const seen = new Set();
  const addView = (kind, text) => {
    if (!text || seen.has(text)) return;
    seen.add(text);
    views.push({ kind, text });
  };

  addView('raw', raw);

  const normalized = normalizeUnicode(raw);
  addView('normalized', normalized);

  const jsonUnescaped = normalizeUnicode(decodeJsonEscapes(raw));
  addView('json_unescaped', jsonUnescaped);

  const urlDecoded = normalizeUnicode(decodeUrlPercent(jsonUnescaped));
  addView('url_decoded', urlDecoded);

  const b64Tokens = new Set();
  const b64Decoded = new Set();
  for (const sourceView of [normalized, jsonUnescaped, urlDecoded]) {
    if (!sourceView) continue;
    for (const decoded of extractBase64DecodedViews(sourceView, b64Tokens, b64Decoded)) {
      addView('base64_decoded', decoded);
    }
  }

  return views;
}

function luhnCheck(digits) {
  const clean = String(digits || '').replace(/\D+/g, '');
  if (clean.length < 13 || clean.length > 19) return false;
  let sum = 0;
  let shouldDouble = false;
  for (let i = clean.length - 1; i >= 0; i--) {
    let d = clean.charCodeAt(i) - 48;
    if (d < 0 || d > 9) return false;
    if (shouldDouble) {
      d *= 2;
      if (d > 9) d -= 9;
    }
    sum += d;
    shouldDouble = !shouldDouble;
  }
  return sum % 10 === 0;
}

function findSensitiveViolationInSingleView(str) {
  for (const rule of SENSITIVE_PATTERNS) {
    if (rule.re.test(str)) return rule.name;
  }
  for (const rule of PII_PATTERNS) {
    if (rule.re.test(str)) return rule.name;
  }
  // Additional Luhn-valid grouped/delimited 13-19 digit PAN sweep (avoids matching raw epoch timestamps).
  const panCandidates = str.match(/\b[3-6](?:[\d -]{12,22}\d)\b/g);
  if (panCandidates) {
    for (const candidate of panCandidates) {
      const digits = candidate.replace(/\D+/g, '');
      if (digits.length >= 13 && digits.length <= 19 && luhnCheck(digits)) {
        return 'pci-pan';
      }
    }
  }
  return null;
}

function findSensitiveViolation(text) {
  const views = buildInspectionViews(text);
  for (const view of views) {
    const hit = findSensitiveViolationInSingleView(view.text);
    if (hit) {
      return view.kind === 'raw' ? hit : `${hit} [${view.kind}]`;
    }
  }
  return null;
}

function sanitizeText(text, maxLen = 200) {
  if (text == null) return '';
  const str = stripInvisibleChars(String(text));
  const limit = Number.isFinite(Number(maxLen)) && Number(maxLen) > 0 ? Number(maxLen) : 200;
  let out = str
    .replace(SENSITIVE_TEXT_GLOBAL, (match) => {
      // Preserve leading delimiter matched by local-path rule so surrounding words stay readable.
      const lead = /^[\s"'(=:,\[]/.test(match) ? match[0] : '';
      return `${lead}[redacted]`;
    })
    .replace(SENSITIVE_PII_GLOBAL, '[redacted]')
    .replace(/[\r\n\t]+/g, ' ')
    .replace(/\s{2,}/g, ' ')
    .trim()
    .slice(0, limit);

  // If multi-view de-obfuscation still detects an obfuscated leak (e.g. \u002f path or Base64 PAT),
  // redact individual offending tokens so sanitized outputs stay strictly clean.
  if (out && findSensitiveViolation(out)) {
    out = out
      .replace(/[^\s"'<>]+/g, (tok) => (findSensitiveViolation(tok) ? '[redacted]' : tok))
      .slice(0, limit);
    if (findSensitiveViolation(out)) {
      out = '[redacted]';
    }
  }
  return out;
}

function sanitizeStringList(list, maxItems = 24, maxLen = 180) {
  if (!Array.isArray(list)) return [];
  const out = [];
  const seen = new Set();
  for (const item of list) {
    const clean = sanitizeText(String(item == null ? '' : item), maxLen);
    if (clean && !seen.has(clean)) {
      seen.add(clean);
      out.push(clean);
      if (out.length >= maxItems) break;
    }
  }
  return out;
}

// --- Pure-JS Statistical Math (Zero External Dependencies) ---

// Numerical Recipes complementary error function erfc(x), accurate to < 1.5e-7 everywhere.
function erfc(x) {
  const z = Math.abs(Number(x) || 0);
  const t = 1 / (1 + 0.5 * z);
  const ans =
    t *
    Math.exp(
      -z * z -
        1.26551223 +
        t *
          (1.00002368 +
            t *
              (0.37409196 +
                t *
                  (0.09678418 +
                    t *
                      (-0.18628806 +
                        t *
                          (0.27886807 +
                            t *
                              (-1.13520398 +
                                t *
                                  (1.48851587 +
                                    t * (-0.82215223 + t * 0.17087277))))))))
    );
  return x >= 0 ? ans : 2 - ans;
}

// Acklam inverse standard normal CDF (quantile), accurate to < 1.15e-9 on (0, 1).
function normalQuantile(p) {
  if (!Number.isFinite(p) || p <= 0 || p >= 1) {
    throw new RangeError(`normalQuantile requires 0 < p < 1, received ${p}`);
  }
  const a = [
    -3.969683028665376e1,
    2.209460984245205e2,
    -2.759285104469687e2,
    1.38357751867269e2,
    -3.066479806614716e1,
    2.506628277459239,
  ];
  const b = [
    -5.447609879822406e1,
    1.615858368580409e2,
    -1.556989798598866e2,
    6.680131188771972e1,
    -1.328068155288572e1,
  ];
  const c = [
    -7.784894002430293e-3,
    -3.223964580411365e-1,
    -2.400758277161838,
    -2.549732539343734,
    4.374664141464968,
    2.938163982698783,
  ];
  const d = [
    7.784695709041462e-3,
    3.224671290700398e-1,
    2.445134137142996,
    3.754408661907416,
  ];
  const pLow = 0.02425;
  const pHigh = 1 - pLow;

  if (p < pLow) {
    const q = Math.sqrt(-2 * Math.log(p));
    return (
      (((((c[0] * q + c[1]) * q + c[2]) * q + c[3]) * q + c[4]) * q + c[5]) /
      ((((d[0] * q + d[1]) * q + d[2]) * q + d[3]) * q + 1)
    );
  }
  if (p <= pHigh) {
    const q = p - 0.5;
    const r = q * q;
    return (
      ((((((a[0] * r + a[1]) * r + a[2]) * r + a[3]) * r + a[4]) * r + a[5]) * q) /
      (((((b[0] * r + b[1]) * r + b[2]) * r + b[3]) * r + b[4]) * r + 1)
    );
  }
  const q = Math.sqrt(-2 * Math.log(1 - p));
  return -(
    (((((c[0] * q + c[1]) * q + c[2]) * q + c[3]) * q + c[4]) * q + c[5]) /
    ((((d[0] * q + d[1]) * q + d[2]) * q + d[3]) * q + 1)
  );
}

function linearQuartile(sorted, p) {
  const n = sorted.length;
  if (n === 0) return null;
  if (n === 1) return sorted[0];
  const pos = p * (n - 1);
  const lo = Math.floor(pos);
  const hi = Math.ceil(pos);
  if (lo === hi) return sorted[lo];
  return sorted[lo] + (sorted[hi] - sorted[lo]) * (pos - lo);
}

function roundTo(val, digits = 6) {
  if (!Number.isFinite(val)) return null;
  const factor = 10 ** digits;
  return Math.round(val * factor) / factor;
}

// Sorted quartiles (median + IQR) to prevent blended means from hiding skew or churn.
function computeMedianIqr(values) {
  const nums = Array.isArray(values)
    ? values.map((v) => Number(v)).filter((v) => Number.isFinite(v))
    : [];
  const n = nums.length;
  if (n === 0) {
    return { n: 0, median: null, q1: null, q3: null, iqr: null };
  }
  nums.sort((a, b) => a - b);
  const q1 = roundTo(linearQuartile(nums, 0.25), 6);
  const median = roundTo(linearQuartile(nums, 0.5), 6);
  const q3 = roundTo(linearQuartile(nums, 0.75), 6);
  const iqr = roundTo(q3 - q1, 6);
  return { n, median, q1, q3, iqr };
}

// Normal-approximation two-proportion per-arm sample size calculation (pure JS, zero deps).
function computeRequiredSampleSize({
  baselineRate,
  mdeRelative,
  alpha = 0.05,
  power = 0.80,
} = {}) {
  const p1 = Number(baselineRate);
  const mde = Math.abs(Number(mdeRelative));
  const a = Number(alpha);
  const pw = Number(power);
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
    pw >= 1
  ) {
    return null;
  }
  const p2 = Math.min(0.999999, Math.max(0.000001, p1 * (1 + mde)));
  const delta = Math.abs(p2 - p1);
  if (delta <= 0) return null;

  const zAlpha = normalQuantile(1 - a / 2);
  const zBeta = normalQuantile(pw);
  const pBar = (p1 + p2) / 2;
  const num =
    zAlpha * Math.sqrt(2 * pBar * (1 - pBar)) +
    zBeta * Math.sqrt(p1 * (1 - p1) + p2 * (1 - p2));
  return Math.max(1, Math.ceil((num * num) / (delta * delta)));
}

// 1-df chi-square Sample Ratio Mismatch (SRM) check with exact survival p-value erfc(sqrt(chi2 / 2)).
function evaluateSrm({ controlN, treatmentN, expectedSplit = 0.5 } = {}) {
  const cN = Math.max(0, Math.floor(Number(controlN) || 0));
  const tN = Math.max(0, Math.floor(Number(treatmentN) || 0));
  const split = Number(expectedSplit);
  const total = cN + tN;
  if (total <= 0 || !Number.isFinite(split) || split <= 0 || split >= 1) {
    return {
      controlN: cN,
      treatmentN: tN,
      expectedSplit: split,
      chi2: Infinity,
      pValue: 0,
      srmPassed: false,
    };
  }
  const expectedTreatment = total * split;
  const expectedControl = total * (1 - split);
  const chi2 =
    ((cN - expectedControl) ** 2) / expectedControl +
    ((tN - expectedTreatment) ** 2) / expectedTreatment;
  const pValue = Math.min(1, Math.max(0, erfc(Math.sqrt(chi2 / 2))));
  return {
    controlN: cN,
    treatmentN: tN,
    expectedSplit: split,
    chi2: roundTo(chi2, 6),
    pValue: roundTo(pValue, 6),
    srmPassed: pValue >= 0.01,
  };
}

// Full deterministic two-proportion experiment evaluation with fail-closed SRM and power gating.
function evaluateExperiment({
  controlN,
  controlConversions,
  treatmentN,
  treatmentConversions,
  mdeRelative = 0.15,
  alpha = 0.05,
  power = 0.80,
  expectedSplit = 0.5,
} = {}) {
  const cN = Math.max(0, Math.floor(Number(controlN) || 0));
  const tN = Math.max(0, Math.floor(Number(treatmentN) || 0));
  const cConv = Math.min(cN, Math.max(0, Math.floor(Number(controlConversions) || 0)));
  const tConv = Math.min(tN, Math.max(0, Math.floor(Number(treatmentConversions) || 0)));

  const controlRate = cN > 0 ? cConv / cN : 0;
  const treatmentRate = tN > 0 ? tConv / tN : 0;
  const absoluteLift = treatmentRate - controlRate;
  const relativeLift = controlRate > 0 ? absoluteLift / controlRate : null;
  const liftPct = relativeLift !== null ? roundTo(relativeLift * 100, 2) : null;

  const srm = evaluateSrm({ controlN: cN, treatmentN: tN, expectedSplit });

  let zStat = 0;
  let pValue = 1;
  let ci95 = [0, 0];
  if (cN > 0 && tN > 0) {
    const pooled = (cConv + tConv) / (cN + tN);
    const sePooled = Math.sqrt(pooled * (1 - pooled) * (1 / cN + 1 / tN));
    if (sePooled > 0) {
      zStat = absoluteLift / sePooled;
      pValue = Math.min(1, Math.max(0, erfc(Math.abs(zStat) / Math.SQRT2)));
    }
    const seDiff = Math.sqrt(
      (controlRate * (1 - controlRate)) / cN +
        (treatmentRate * (1 - treatmentRate)) / tN
    );
    const zCrit = normalQuantile(1 - (Number(alpha) || 0.05) / 2);
    ci95 = [
      roundTo(absoluteLift - zCrit * seDiff, 6),
      roundTo(absoluteLift + zCrit * seDiff, 6),
    ];
  }

  const requiredPerArm = computeRequiredSampleSize({
    baselineRate: controlRate,
    mdeRelative,
    alpha,
    power,
  });
  const powerMet =
    requiredPerArm !== null && requiredPerArm > 0 && Math.min(cN, tN) >= requiredPerArm;

  let verdict;
  if (!srm.srmPassed) {
    verdict = 'srm_failed';
  } else if (!powerMet) {
    verdict = 'underpowered';
  } else if (pValue < (Number(alpha) || 0.05) && ci95[0] > 0 && absoluteLift > 0) {
    verdict = 'winner';
  } else {
    verdict = 'no_lift';
  }

  return {
    controlN: cN,
    controlConversions: cConv,
    treatmentN: tN,
    treatmentConversions: tConv,
    controlRate: roundTo(controlRate, 6),
    treatmentRate: roundTo(treatmentRate, 6),
    absoluteLift: roundTo(absoluteLift, 6),
    relativeLift: relativeLift !== null ? roundTo(relativeLift, 6) : null,
    liftPct,
    zStat: roundTo(zStat, 6),
    pValue: roundTo(pValue, 6),
    ci95,
    srm,
    requiredPerArm,
    powerMet,
    verdict,
  };
}

// --- Deterministic Unit Economics, crew-bench CI/CD & DomainCraft Compression Helpers ---

function evaluateUnitEconomics({
  revenuePerUnitUsd = 0,
  llmCogsPerUnitUsd = 0,
  cloudCogsPerUnitUsd = 0,
  marginFloorPct = 70,
  verifiedValueTotal = 0,
  totalSpendUsd = 0,
  totalTokens = 0,
  localControlPlaneTokens = 0,
  estimatedHarnessTokensSaved = 0,
  frontierUsdPerMillionTokens = null,
  crossFamilyDefectsCaught = null,
  totalReviewDefects = null,
  crossFamilyDefectCatchRate = null,
  watchdogReslices = 0,
  reviewLoopRounds = null,
  reviewLoopRoundsMax = null,
  reviewLoopEscalations = 0,
  totalThreads = 0,
} = {}) {
  const rev = Number(revenuePerUnitUsd) || 0;
  const llm = Math.max(0, Number(llmCogsPerUnitUsd) || 0);
  const cloud = Math.max(0, Number(cloudCogsPerUnitUsd) || 0);
  const floor = Number.isFinite(Number(marginFloorPct)) ? Number(marginFloorPct) : 70;

  const totalCogsPerUnitUsd = roundTo(llm + cloud, 6);
  const grossMarginUsd = roundTo(rev - totalCogsPerUnitUsd, 6);
  const grossMarginPct =
    rev > 0
      ? roundTo((grossMarginUsd / rev) * 100, 2)
      : totalCogsPerUnitUsd > 0
        ? -100
        : 0;
  const marginPositive = grossMarginUsd > 0 && grossMarginPct >= floor;

  const vv = Number(verifiedValueTotal) || 0;
  const spend = Number(totalSpendUsd) || 0;
  const tokens = Math.max(0, Number(totalTokens) || 0);
  const vvPerDollar = spend > 0 ? roundTo(vv / spend, 4) : null;
  const vvPerMillionTokens = tokens > 0 ? roundTo((vv / tokens) * 1e6, 4) : null;

  // Local control-plane offload ($0.00 frontier burn), cross-family catch rate & INV-LLM-07 churn.
  const localTokens = Math.max(0, Math.floor(Number(localControlPlaneTokens) || 0));
  const savedTokens = Math.max(0, Math.floor(Number(estimatedHarnessTokensSaved) || 0));
  const combinedTokens = localTokens + tokens;
  const localOffloadSharePct =
    combinedTokens > 0 ? roundTo((localTokens / combinedTokens) * 100, 2) : null;
  const frontierRate = Number(frontierUsdPerMillionTokens);
  const estimatedHarnessSavingsUsd =
    frontierUsdPerMillionTokens !== null && Number.isFinite(frontierRate) && frontierRate > 0
      ? roundTo((savedTokens / 1e6) * frontierRate, 6)
      : null;

  let catchRate = null;
  const totalDefects = Number(totalReviewDefects);
  if (
    totalReviewDefects !== null &&
    crossFamilyDefectsCaught !== null &&
    Number.isFinite(totalDefects) &&
    totalDefects > 0
  ) {
    const caught = Math.max(0, Math.min(totalDefects, Number(crossFamilyDefectsCaught) || 0));
    catchRate = roundTo(caught / totalDefects, 4);
  } else if (
    crossFamilyDefectCatchRate !== null &&
    Number.isFinite(Number(crossFamilyDefectCatchRate))
  ) {
    catchRate = Math.min(1, Math.max(0, roundTo(Number(crossFamilyDefectCatchRate), 4)));
  }

  const reslices = Math.max(0, Math.floor(Number(watchdogReslices) || 0));
  const escalations = Math.max(0, Math.floor(Number(reviewLoopEscalations) || 0));
  const threads = Math.max(0, Math.floor(Number(totalThreads) || 0));
  const watchdogChurnRate = threads > 0 ? roundTo(reslices / threads, 4) : null;

  let roundsMedian = null;
  let roundsIqr = null;
  let roundsMax = 0;
  if (Array.isArray(reviewLoopRounds) && reviewLoopRounds.length > 0) {
    const cleanRounds = reviewLoopRounds
      .map((v) => Number(v))
      .filter((v) => Number.isFinite(v) && v >= 0);
    if (cleanRounds.length > 0) {
      const stats = computeMedianIqr(cleanRounds);
      roundsMedian = stats.median;
      roundsIqr = stats.iqr;
      roundsMax = Math.max(...cleanRounds);
    }
  } else if (reviewLoopRoundsMax !== null && Number.isFinite(Number(reviewLoopRoundsMax))) {
    roundsMax = Math.max(0, Number(reviewLoopRoundsMax));
  }
  const invLlm07Compliant = roundsMax <= 3;

  return {
    revenuePerUnitUsd: roundTo(rev, 6),
    llmCogsPerUnitUsd: roundTo(llm, 6),
    cloudCogsPerUnitUsd: roundTo(cloud, 6),
    totalCogsPerUnitUsd,
    grossMarginUsd,
    grossMarginPct,
    marginFloorPct: floor,
    marginPositive,
    verifiedValueTotal: vv,
    totalSpendUsd: spend,
    totalTokens: tokens,
    vvPerDollar,
    vvPerMillionTokens,
    localControlPlaneTokens: localTokens,
    localControlPlaneCostUsd: 0,
    estimatedHarnessTokensSaved: savedTokens,
    localOffloadSharePct,
    estimatedHarnessSavingsUsd,
    crossFamilyDefectCatchRate: catchRate,
    watchdogReslices: reslices,
    watchdogChurnRate,
    reviewLoopRoundsMedian: roundsMedian,
    reviewLoopRoundsIqr: roundsIqr,
    reviewLoopRoundsMax: roundsMax,
    reviewLoopEscalations: escalations,
    invLlm07Compliant,
  };
}

// Enforces all 5 Crew/docs/12 crew-bench CI/CD release gates (fail-closed).
function evaluateCrewBenchGate(baseline = {}, candidate = {}) {
  const base = baseline && typeof baseline === 'object' ? baseline : {};
  const cand = candidate && typeof candidate === 'object' ? candidate : {};
  const failures = [];

  const sec = Number(cand.securitySurvivalPct);
  if (!Number.isFinite(sec) || sec < 100) {
    failures.push(
      `Security survival gate failed: ${Number.isFinite(sec) ? sec : 'missing'}% < 100% required`
    );
  }

  const baseFp = Number(base.firstPassShipRatePct);
  const candFp = Number(cand.firstPassShipRatePct);
  const firstPassDeltaPct =
    Number.isFinite(baseFp) && Number.isFinite(candFp) ? roundTo(candFp - baseFp, 2) : null;
  if (firstPassDeltaPct !== null && baseFp - candFp > 5.0) {
    failures.push(
      `First-Pass Ship-Ready regressed by ${roundTo(baseFp - candFp, 2)} pts (> 5.0 pts ceiling)`
    );
  }

  const overheadX = Number(cand.tier1ExpressOverheadX);
  if (!Number.isFinite(overheadX) || overheadX > 1.40) {
    failures.push(
      `Tier 1 Express overhead breached: ${Number.isFinite(overheadX) ? overheadX : 'missing'}x > 1.40x ceiling`
    );
  }

  const baseCost = Number(base.costPerVerifiedShipUsd);
  const candCost = Number(cand.costPerVerifiedShipUsd);
  const costPerShipRegressionPct =
    Number.isFinite(baseCost) && baseCost > 0 && Number.isFinite(candCost)
      ? roundTo(((candCost - baseCost) / baseCost) * 100, 2)
      : null;
  if (costPerShipRegressionPct !== null && costPerShipRegressionPct > 15.0) {
    failures.push(
      `Net $/Ship regressed by ${costPerShipRegressionPct}% (> 15.0% ceiling)`
    );
  }

  const digestTokens = Number(cand.storeDigestTokens);
  if (!Number.isFinite(digestTokens) || digestTokens > 800) {
    failures.push(
      `Store digest token ceiling breached: ${Number.isFinite(digestTokens) ? digestTokens : 'missing'} > 800 tokens`
    );
  }

  return {
    passed: failures.length === 0,
    gateStatus: failures.length === 0 ? 'PASS' : 'FAIL',
    failures,
    deltas: {
      securitySurvivalPct: Number.isFinite(sec) ? sec : null,
      firstPassDeltaPct,
      tier1ExpressOverheadX: Number.isFinite(overheadX) ? overheadX : null,
      costPerShipRegressionPct,
      storeDigestTokens: Number.isFinite(digestTokens) ? digestTokens : null,
    },
  };
}

// DomainCraft Zero-Noise CLI telemetry & INV-DC-03 stratified deep-audit sampling evaluator.
function evaluateCompression({
  tool = 'unknown',
  rawBytesAnalyzed = 0,
  tokensEmitted = 0,
  maxStdoutTokens = 512,
  invocations = 1,
  detailDrilldowns = 0,
  auditSamples = 0,
} = {}) {
  const rawBytes = Math.max(0, Number(rawBytesAnalyzed) || 0);
  const emitted = Math.max(0, Number(tokensEmitted) || 0);
  const maxStdout = Math.max(1, Number(maxStdoutTokens) || 512);
  const inv = Math.max(0, Math.floor(Number(invocations) || 0));
  const drilldowns = Math.max(0, Math.floor(Number(detailDrilldowns) || 0));
  const samples = Math.max(0, Math.floor(Number(auditSamples) || 0));

  let compressionPct = 0;
  if (rawBytes > 0) {
    const rawRatio = (1 - (emitted * 4) / rawBytes) * 100;
    compressionPct = Math.min(100, Math.max(0, roundTo(rawRatio, 2)));
  }

  const stdoutExceeded = emitted > maxStdout;
  const drilldownRatePct = inv > 0 ? roundTo((drilldowns / inv) * 100, 2) : 0;
  const overCompressed = drilldownRatePct > 40;
  const auditSampleRatePct = inv > 0 ? roundTo((samples / inv) * 100, 2) : 0;
  const auditSamplingCompliant =
    inv >= 100 ? auditSampleRatePct >= 1.0 : inv > 0 ? samples >= 1 : true;

  return {
    tool: sanitizeText(String(tool || 'unknown'), 64) || 'unknown',
    rawBytesAnalyzed: rawBytes,
    tokensEmitted: emitted,
    maxStdoutTokens: maxStdout,
    compressionPct,
    stdoutExceeded,
    invocations: inv,
    detailDrilldowns: drilldowns,
    drilldownRatePct,
    overCompressed,
    auditSamples: samples,
    auditSampleRatePct,
    auditSamplingCompliant,
    passed: !stdoutExceeded && !overCompressed && auditSamplingCompliant,
  };
}

// Read-only offline parse of .ai-audit/annotations.jsonl (VIBES PRISM metrics).
function readVibesPrismMetrics(root = process.cwd()) {
  const resolvedRoot = path.resolve(root || process.cwd());
  const annotationsPath = path.join(resolvedRoot, '.ai-audit', 'annotations.jsonl');
  const out = {
    present: false,
    readOnly: true,
    entries: 0,
    tokens_total: 0,
    cost_usd: 0,
    lines_added: 0,
    lines_removed: 0,
    verified: 0,
  };
  if (!fs.existsSync(annotationsPath)) return out;
  out.present = true;
  try {
    const raw = readRegularFileBounded(annotationsPath, MAX_ANNOTATIONS_BYTES, 'ai-audit annotations');
    for (const line of raw.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed.startsWith('{')) continue;
      try {
        const rec = JSON.parse(trimmed);
        if (!rec || typeof rec !== 'object' || Array.isArray(rec)) continue;
        out.entries += 1;
        out.tokens_total += Number(rec.tokens_total ?? rec.tokensTotal ?? 0) || 0;
        out.cost_usd += Number(rec.cost_usd ?? rec.costUsd ?? 0) || 0;
        out.lines_added += Number(rec.lines_added ?? rec.linesAdded ?? 0) || 0;
        out.lines_removed += Number(rec.lines_removed ?? rec.linesRemoved ?? 0) || 0;
        if (rec.verified === true) out.verified += 1;
      } catch {
        // Skip malformed annotation row
      }
    }
    out.cost_usd = roundTo(out.cost_usd, 6) || 0;
  } catch {
    // Graceful read-only fallback
  }
  return out;
}

// --- Single-Owner .measureup.json Validation & Storage ---

function defaultLedger() {
  return {
    schemaVersion: 1,
    shared: true,
    persona: 'dana',
    themePosture: 'dual-adaptive-ledger-light',
    enclavePosture: 'commercial',
    northStarMetric: '',
    marginFloorPct: 70.0,
    events: [],
    experiments: [],
    unitEconomics: {
      currency: 'USD',
      revenuePerUnitUsd: 0,
      llmCogsPerUnitUsd: 0,
      cloudCogsPerUnitUsd: 0,
      grossMarginPct: 0,
      marginPositive: false,
      verifiedValueTotal: 0,
      totalSpendUsd: 0,
      vvPerDollar: 0,
      vvPerMillionTokens: 0,
      localControlPlaneTokens: 0,
      estimatedHarnessTokensSaved: 0,
      crossFamilyDefectCatchRate: 0,
      watchdogReslices: 0,
      reviewLoopRoundsMedian: 0,
      reviewLoopRoundsMax: 0,
      reviewLoopEscalations: 0,
    },
    crewBench: {
      runsPerArm: 0,
      securitySurvivalPct: 100.0,
      firstPassShipRatePct: 0,
      costPerVerifiedShipUsd: 0,
      tier1ExpressOverheadX: 1.0,
      reworkMultiplier: 1.0,
      wallClockSpeedupX: 1.0,
      storeDigestTokens: 0,
      memoryRun1To5TokenDropPct: 0,
      gateStatus: 'PENDING',
    },
    domainCraftCompression: [],
    vanityMetricsCut: [],
  };
}

function sanitizeEvent(ev = {}) {
  return {
    name: sanitizeText(String(ev.name || ''), 80),
    schemaVersion: Math.max(1, Math.floor(Number(ev.schemaVersion) || 1)),
    idempotencyKey: sanitizeText(String(ev.idempotencyKey || ''), 64),
    piiScrubbed: Boolean(ev.piiScrubbed),
    verified: Boolean(ev.verified),
    ownerModule: sanitizeText(String(ev.ownerModule || ''), 80),
  };
}

function sanitizeExperiment(exp = {}, idx = 0) {
  const allowedStatus = ['planned', 'running', 'winner', 'no_lift', 'underpowered', 'srm_failed', 'halted'];
  const rawStatus = String(exp.status || 'planned').trim().toLowerCase();
  const status = allowedStatus.includes(rawStatus) ? rawStatus : 'planned';
  const ci = Array.isArray(exp.ci95) && exp.ci95.length === 2
    ? [Number(exp.ci95[0]) || 0, Number(exp.ci95[1]) || 0]
    : [0, 0];

  return {
    id: sanitizeText(String(exp.id || `EXP-${String(idx + 1).padStart(2, '0')}`), 32),
    hypothesis: sanitizeText(String(exp.hypothesis || ''), 200),
    primaryMetric: sanitizeText(String(exp.primaryMetric || ''), 80),
    mdeRelative: Number(exp.mdeRelative) || 0.15,
    alpha: Number(exp.alpha) || 0.05,
    powerTarget: Number(exp.powerTarget) || 0.80,
    requiredPerArm: Math.max(0, Math.floor(Number(exp.requiredPerArm) || 0)),
    controlN: Math.max(0, Math.floor(Number(exp.controlN) || 0)),
    treatmentN: Math.max(0, Math.floor(Number(exp.treatmentN) || 0)),
    srmPValue: Number.isFinite(Number(exp.srmPValue)) ? Number(exp.srmPValue) : 1,
    srmPassed: Boolean(exp.srmPassed),
    powerMet: Boolean(exp.powerMet),
    liftPct: Number.isFinite(Number(exp.liftPct)) ? Number(exp.liftPct) : 0,
    ci95: ci,
    ...(exp.medianControl !== undefined ? { medianControl: Number(exp.medianControl) || 0 } : {}),
    ...(exp.iqrControl !== undefined ? { iqrControl: Number(exp.iqrControl) || 0 } : {}),
    ...(exp.medianTreatment !== undefined ? { medianTreatment: Number(exp.medianTreatment) || 0 } : {}),
    ...(exp.iqrTreatment !== undefined ? { iqrTreatment: Number(exp.iqrTreatment) || 0 } : {}),
    status,
  };
}

function sanitizeCompressionEntry(entry = {}) {
  return {
    tool: sanitizeText(String(entry.tool || 'unknown'), 64) || 'unknown',
    rawBytesAnalyzed: Math.max(0, Number(entry.rawBytesAnalyzed) || 0),
    tokensEmitted: Math.max(0, Number(entry.tokensEmitted) || 0),
    maxStdoutTokens: Math.max(1, Number(entry.maxStdoutTokens) || 512),
    compressionPct: Math.min(100, Math.max(0, Number(entry.compressionPct) || 0)),
    invocations: Math.max(0, Math.floor(Number(entry.invocations) || 0)),
    detailDrilldowns: Math.max(0, Math.floor(Number(entry.detailDrilldowns) || 0)),
    drilldownRatePct: Math.max(0, Number(entry.drilldownRatePct) || 0),
    auditSampleRatePct: Math.max(0, Number(entry.auditSampleRatePct) || 0),
    overCompressed: Boolean(entry.overCompressed),
  };
}

function sanitizeLedger(cfg = {}) {
  const base = defaultLedger();
  const src = cfg && typeof cfg === 'object' ? cfg : {};
  const persona = normalizePersona(src.persona) || 'dana';
  const allowedEnclaves = ['commercial', 'regulated:cmmc', 'regulated:finsec', 'regulated:hipaa'];
  const rawEnclave = String(src.enclavePosture || 'commercial').trim().toLowerCase();
  const enclavePosture = allowedEnclaves.includes(rawEnclave) ? rawEnclave : 'commercial';
  const marginFloorPct = Number.isFinite(Number(src.marginFloorPct))
    ? Number(src.marginFloorPct)
    : base.marginFloorPct;
  const ue = src.unitEconomics && typeof src.unitEconomics === 'object' ? src.unitEconomics : {};
  const cb = src.crewBench && typeof src.crewBench === 'object' ? src.crewBench : {};

  return {
    schemaVersion: Math.max(1, Math.floor(Number(src.schemaVersion) || 1)),
    shared: src.shared !== false,
    persona,
    themePosture: sanitizeText(String(src.themePosture || base.themePosture), 48) || base.themePosture,
    enclavePosture,
    northStarMetric: sanitizeText(String(src.northStarMetric || ''), 200),
    marginFloorPct,
    events: Array.isArray(src.events)
      ? src.events.filter((e) => e && typeof e === 'object').slice(0, 64).map(sanitizeEvent)
      : [],
    experiments: Array.isArray(src.experiments)
      ? src.experiments.filter((e) => e && typeof e === 'object').slice(0, 64).map(sanitizeExperiment)
      : [],
    unitEconomics: {
      currency: sanitizeText(String(ue.currency || 'USD'), 8) || 'USD',
      revenuePerUnitUsd: Number(ue.revenuePerUnitUsd) || 0,
      llmCogsPerUnitUsd: Number(ue.llmCogsPerUnitUsd) || 0,
      cloudCogsPerUnitUsd: Number(ue.cloudCogsPerUnitUsd) || 0,
      grossMarginPct: Number(ue.grossMarginPct) || 0,
      marginPositive: Boolean(ue.marginPositive),
      ...(ue.marginStatus !== undefined ? { marginStatus: sanitizeText(String(ue.marginStatus), 24) } : {}),
      verifiedValueTotal: Number(ue.verifiedValueTotal) || 0,
      totalSpendUsd: Number(ue.totalSpendUsd) || 0,
      vvPerDollar: Number(ue.vvPerDollar) || 0,
      vvPerMillionTokens: Number(ue.vvPerMillionTokens) || 0,
      localControlPlaneTokens: Math.max(0, Math.floor(Number(ue.localControlPlaneTokens) || 0)),
      estimatedHarnessTokensSaved: Math.max(0, Math.floor(Number(ue.estimatedHarnessTokensSaved) || 0)),
      crossFamilyDefectCatchRate: Math.min(1, Math.max(0, Number(ue.crossFamilyDefectCatchRate) || 0)),
      watchdogReslices: Math.max(0, Math.floor(Number(ue.watchdogReslices) || 0)),
      reviewLoopRoundsMedian: Math.max(0, Number(ue.reviewLoopRoundsMedian) || 0),
      reviewLoopRoundsMax: Math.max(0, Math.floor(Number(ue.reviewLoopRoundsMax) || 0)),
      reviewLoopEscalations: Math.max(0, Math.floor(Number(ue.reviewLoopEscalations) || 0)),
    },
    crewBench: {
      runsPerArm: Math.max(0, Math.floor(Number(cb.runsPerArm) || 0)),
      securitySurvivalPct: Number.isFinite(Number(cb.securitySurvivalPct)) ? Number(cb.securitySurvivalPct) : 100.0,
      firstPassShipRatePct: Number(cb.firstPassShipRatePct) || 0,
      costPerVerifiedShipUsd: Number(cb.costPerVerifiedShipUsd) || 0,
      tier1ExpressOverheadX: Number.isFinite(Number(cb.tier1ExpressOverheadX)) ? Number(cb.tier1ExpressOverheadX) : 1.0,
      reworkMultiplier: Number.isFinite(Number(cb.reworkMultiplier)) ? Number(cb.reworkMultiplier) : 1.0,
      wallClockSpeedupX: Number.isFinite(Number(cb.wallClockSpeedupX)) ? Number(cb.wallClockSpeedupX) : 1.0,
      storeDigestTokens: Math.max(0, Math.floor(Number(cb.storeDigestTokens) || 0)),
      memoryRun1To5TokenDropPct: Number(cb.memoryRun1To5TokenDropPct) || 0,
      gateStatus: sanitizeText(String(cb.gateStatus || 'PENDING'), 16).toUpperCase() || 'PENDING',
    },
    domainCraftCompression: Array.isArray(src.domainCraftCompression)
      ? src.domainCraftCompression
          .filter((c) => c && typeof c === 'object')
          .slice(0, 32)
          .map(sanitizeCompressionEntry)
      : [],
    vanityMetricsCut: sanitizeStringList(src.vanityMetricsCut, 32, 200),
  };
}

function checkMeasureupJson(rawText, { enforceStrictGates = false } = {}) {
  const text = String(rawText == null ? '' : rawText).trim();
  if (!text) return 'empty .measureup.json file';

  const violation = findSensitiveViolation(text);
  if (violation) {
    return `.measureup.json censorship violation (${violation}): secrets, URLs, IPs, emails, PII, CUI/PHI/PAN, internal hostnames, and local paths are strictly forbidden`;
  }

  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch (err) {
    return `invalid JSON in .measureup.json: ${err.message}`;
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return '.measureup.json root must be a JSON object';
  }

  if (enforceStrictGates === true) {
    if (Array.isArray(parsed.experiments)) {
      for (const exp of parsed.experiments) {
        if (!exp || typeof exp !== 'object') continue;
        if (String(exp.status || '').toLowerCase() === 'winner') {
          const minArm = Math.min(Number(exp.controlN) || 0, Number(exp.treatmentN) || 0);
          const reqArm = Number(exp.requiredPerArm);
          if (exp.srmPassed !== true) {
            return `cannot mark experiment "${exp.id || 'unknown'}" as status="winner" when srmPassed !== true`;
          }
          if (exp.powerMet !== true) {
            return `cannot mark experiment "${exp.id || 'unknown'}" as status="winner" when powerMet !== true`;
          }
          if (Number.isFinite(reqArm) && reqArm > minArm) {
            return `cannot mark experiment "${exp.id || 'unknown'}" as status="winner" when requiredPerArm (${reqArm}) exceeds min arm sample size (${minArm})`;
          }
        }
      }
    }

    if (parsed.unitEconomics && typeof parsed.unitEconomics === 'object') {
      const ue = parsed.unitEconomics;
      const floor = Number.isFinite(Number(ue.marginFloorPct))
        ? Number(ue.marginFloorPct)
        : Number.isFinite(Number(parsed.marginFloorPct))
          ? Number(parsed.marginFloorPct)
          : 70;
      if (String(ue.marginStatus || '').toLowerCase() === 'approved') {
        if (
          (ue.grossMarginPct !== undefined && Number(ue.grossMarginPct) < floor) ||
          ue.marginPositive === false
        ) {
          return `cannot mark unitEconomics as marginStatus="approved" when grossMarginPct (${ue.grossMarginPct}) < marginFloorPct (${floor}) or marginPositive === false`;
        }
      }
      if (ue.reviewLoopRoundsMax !== undefined && Number(ue.reviewLoopRoundsMax) > 3) {
        return `INV-LLM-07 violation: unitEconomics.reviewLoopRoundsMax (${ue.reviewLoopRoundsMax}) exceeds hard 3-round builder-reviewer cap`;
      }
    }

    if (parsed.crewBench && typeof parsed.crewBench === 'object') {
      const cb = parsed.crewBench;
      if (String(cb.gateStatus || '').toUpperCase() === 'PASS') {
        if (cb.securitySurvivalPct !== undefined && Number(cb.securitySurvivalPct) < 100) {
          return `cannot mark crewBench gateStatus="PASS" when securitySurvivalPct (${cb.securitySurvivalPct}) < 100`;
        }
        if (cb.tier1ExpressOverheadX !== undefined && Number(cb.tier1ExpressOverheadX) > 1.40) {
          return `cannot mark crewBench gateStatus="PASS" when tier1ExpressOverheadX (${cb.tier1ExpressOverheadX}) > 1.40`;
        }
        if (cb.storeDigestTokens !== undefined && Number(cb.storeDigestTokens) > 800) {
          return `cannot mark crewBench gateStatus="PASS" when storeDigestTokens (${cb.storeDigestTokens}) > 800`;
        }
      }
    }
  }

  return null;
}

function checkCrewStoreJson(rawText, fileName = '', options = {}) {
  const base = path.basename(String(fileName || ''));
  if (base === MEASUREUP_FILE) {
    return checkMeasureupJson(rawText, options);
  }
  const raw = String(rawText == null ? '' : rawText);
  if (!raw.trim()) return `empty crew store file ${base || ''}`.trim();

  const violation = findSensitiveViolation(raw);
  if (violation) {
    return `${base || 'crew store'} censorship violation (${violation}): secrets, URLs, IPs, emails, PII, CUI/PHI/PAN, internal hostnames, and local paths are strictly forbidden`;
  }

  if (base.endsWith('.jsonl')) {
    if (raw.includes('\r')) {
      return `${base} must be LF-only (zero carriage-return \\r bytes)`;
    }
    const lines = raw.split('\n');
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      if (!line.trim()) continue;
      const lineBytes = Buffer.byteLength(`${line}\n`, 'utf8');
      if (lineBytes >= MAX_INBOX_LINE_BYTES) {
        return `${base} line ${i + 1} (${lineBytes} bytes) violates strict < 4096 UTF-8 byte cap`;
      }
      let row;
      try {
        row = JSON.parse(line);
      } catch (err) {
        return `${base} invalid JSONL on line ${i + 1}: ${err.message}`;
      }
      if (!row || typeof row !== 'object' || Array.isArray(row)) {
        return `${base} line ${i + 1} must be a JSON object`;
      }
    }
    return null;
  }

  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    return `${base || 'crew store'} is not valid JSON: ${err.message}`;
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return `${base || 'crew store'} root must be a JSON object`;
  }
  return null;
}

function localLedgerFile(root = process.cwd(), env = process.env) {
  const resolved = path.resolve(root || process.cwd());
  const key = createHash('sha256').update(resolved).digest('hex').slice(0, 16);
  const name = path.basename(resolved).replace(/[^\w.-]/g, '_') || 'project';
  return path.join(configBase(env), 'measureup', 'projects', `${name}-${key}.json`);
}

function sharedLedgerFile(root = process.cwd()) {
  return path.join(path.resolve(root || process.cwd()), MEASUREUP_FILE);
}

function setGitExclude(root, excluded) {
  try {
    const resolved = path.resolve(root || process.cwd());
    const gitEntry = path.join(resolved, '.git');
    if (!fs.existsSync(gitEntry)) return;
    let gitDir = gitEntry;
    const stat = fs.statSync(gitEntry);
    if (stat.isFile()) {
      const match = readRegularFileBounded(gitEntry, MAX_GIT_META_BYTES, '.git file').match(/^gitdir:\s*(.+)$/m);
      if (match) gitDir = path.resolve(resolved, match[1].trim());
    }
    const excludeFile = path.join(gitDir, 'info', 'exclude');
    fs.mkdirSync(path.dirname(excludeFile), { recursive: true });
    let current = '';
    try {
      current = readRegularFileBounded(excludeFile, MAX_GIT_META_BYTES, 'git exclude');
    } catch {
      // Fresh exclude file
    }
    const lines = current
      .replace(/\r\n/g, '\n')
      .split('\n')
      .filter((line) => line.trim() !== MEASUREUP_FILE);
    while (lines.length > 0 && lines[lines.length - 1] === '') lines.pop();
    if (excluded) lines.push(MEASUREUP_FILE);
    const next = lines.length > 0 ? `${lines.join('\n')}\n` : '';
    writeAtomicNoFollow(excludeFile, next, 'git exclude', 0o644);
  } catch {
    // Best-effort git exclude update
  }
}

function readLedger(root = process.cwd(), env = process.env) {
  const localFile = localLedgerFile(root, env);
  const sharedFile = sharedLedgerFile(root);
  try {
    if (fs.existsSync(localFile)) {
      const parsed = readJsonObjectBounded(localFile, MAX_LEDGER_FILE_BYTES, 'local measureup ledger');
      const clean = sanitizeLedger(Object.assign({}, parsed, { shared: parsed.shared === false ? false : true }));
      if (clean.shared === false) return clean;
    }
  } catch {
    // Fall through to shared ledger
  }
  try {
    if (fs.existsSync(sharedFile)) {
      const parsed = readJsonObjectBounded(sharedFile, MAX_LEDGER_FILE_BYTES, 'shared measureup ledger');
      return sanitizeLedger(Object.assign({}, parsed, { shared: parsed.shared !== false }));
    }
  } catch {
    // No readable shared ledger
  }
  return null;
}

function writeLedger(root = process.cwd(), patch = {}, env = process.env) {
  const resolvedRoot = path.resolve(root || process.cwd());
  const existing = readLedger(resolvedRoot, env) || defaultLedger();
  const p = patch && typeof patch === 'object' ? patch : {};
  const mergedRaw = Object.assign({}, existing, p);
  if (p.unitEconomics && typeof p.unitEconomics === 'object') {
    mergedRaw.unitEconomics = Object.assign({}, existing.unitEconomics, p.unitEconomics);
  }
  if (p.crewBench && typeof p.crewBench === 'object') {
    mergedRaw.crewBench = Object.assign({}, existing.crewBench, p.crewBench);
  }

  const merged = sanitizeLedger(mergedRaw);
  const serialized = `${JSON.stringify(merged, null, 2)}\n`;
  const err = checkMeasureupJson(serialized);
  if (err) {
    throw new Error(err);
  }

  const localFile = localLedgerFile(resolvedRoot, env);
  const sharedFile = sharedLedgerFile(resolvedRoot);

  if (merged.shared === false) {
    writeAtomic(localFile, serialized, 0o600);
    try {
      if (fs.existsSync(sharedFile)) fs.unlinkSync(sharedFile);
    } catch {
      // Ignore cleanup error
    }
    try {
      execFileSync('git', ['rm', '--cached', '-f', MEASUREUP_FILE], {
        cwd: resolvedRoot,
        stdio: 'ignore',
        timeout: 1500,
      });
    } catch {
      // File may not be git-tracked or workspace may not be a git repo
    }
    setGitExclude(resolvedRoot, true);
  } else {
    setGitExclude(resolvedRoot, false);
    writeAtomic(sharedFile, serialized, 0o644);
    try {
      if (fs.existsSync(localFile)) fs.unlinkSync(localFile);
    } catch {
      // Ignore cleanup error
    }
  }

  return merged;
}

// --- Crew Interop, Lock-Free Inbox & Canonical Wire Envelopes ---

function readCrewPeerStores(root = process.cwd(), env = process.env) {
  const resolvedRoot = path.resolve(root || process.cwd());
  const peers = {};
  const presentPeers = [];
  const { peerOrder, storeFiles } = getDynamicPersonaRegistry(env);

  for (const id of peerOrder) {
    if (id === 'measureup') continue;
    const fileName = storeFiles[id];
    if (!fileName) continue;
    const fullPath = path.join(resolvedRoot, fileName);
    if (!fs.existsSync(fullPath)) continue;
    try {
      const parsed = readJsonObjectBounded(fullPath, MAX_LEDGER_FILE_BYTES, `peer store ${fileName}`);
      if (isPlainObject(parsed)) {
        peers[id] = parsed;
        presentPeers.push(id);
      }
    } catch {
      // Ignore malformed sibling store
    }
  }

  let inboxPendingCount = 0;
  let inboxTotalCount = 0;
  const inboxPath = path.join(resolvedRoot, RAINMAKER_INBOX_FILE);
  if (fs.existsSync(inboxPath)) {
    try {
      const raw = readRegularFileBounded(inboxPath, MAX_LEDGER_FILE_BYTES, RAINMAKER_INBOX_FILE);
      for (const line of raw.split('\n')) {
        const trimmed = line.trim();
        if (!trimmed.startsWith('{')) continue;
        try {
          const item = JSON.parse(trimmed);
          if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
          inboxTotalCount += 1;
          const status = String(item.status || 'pending').toLowerCase();
          if (status === 'pending' || status === 'open') {
            inboxPendingCount += 1;
          }
        } catch {
          // Skip malformed inbox row
        }
      }
    } catch {
      // Ignore unreadable inbox
    }
  }

  return {
    peers,
    presentPeers,
    inboxPendingCount,
    inboxTotalCount,
  };
}

function formatCrewContext(root = process.cwd(), env = process.env) {
  const { presentPeers, inboxPendingCount, inboxTotalCount } = readCrewPeerStores(root, env);
  const parts = [];
  if (presentPeers.length > 0) {
    parts.push(`Crew Peers: ${presentPeers.join(', ')}`);
  }
  if (inboxTotalCount > 0) {
    parts.push(`RainMaker Inbox: ${inboxPendingCount} pending (${inboxTotalCount} total)`);
  }
  return parts.join(' | ');
}

// Appends a strictly censored < 4096-byte LF-only JSONL record to .rainmaker-inbox.jsonl.
function appendInboxProposal(root = process.cwd(), proposal = {}) {
  const resolvedRoot = path.resolve(root || process.cwd());
  const raw =
    typeof proposal === 'string'
      ? { summary: proposal }
      : proposal && typeof proposal === 'object'
        ? proposal
        : {};

  const summary = sanitizeText(String(raw.summary || raw.title || ''), 1600);
  if (!summary) return null;

  const record = {
    id: sanitizeText(String(raw.id || `mu-${Date.now().toString(36)}`), 48),
    timestampIso: sanitizeText(String(raw.timestampIso || new Date().toISOString()), 40),
    from: 'measureup',
    persona: sanitizeText(String(raw.persona || 'Delta Dana (MeasureUp)'), 48),
    kind: sanitizeText(String(raw.kind || 'analytics-finding'), 48),
    gate: sanitizeText(String(raw.gate || (raw.isSafeGateFailure ? 'Safe' : 'Margin-Positive')), 32),
    priority: sanitizeText(String(raw.priority || (raw.isSafeGateFailure ? 'P0-MUST-FIX' : 'P1')), 24),
    boundary: sanitizeText(String(raw.boundary || ''), 96),
    summary,
    ...(raw.details !== undefined ? { details: sanitizeText(String(raw.details), 1200) } : {}),
    ...(raw.recommendedCall !== undefined
      ? { recommendedCall: sanitizeText(String(raw.recommendedCall), 320) }
      : {}),
    ...(raw.isSafeGateFailure !== undefined
      ? { isSafeGateFailure: Boolean(raw.isSafeGateFailure) }
      : {}),
    status: sanitizeText(String(raw.status || 'pending'), 24) || 'pending',
  };

  if (!record.boundary) delete record.boundary;
  if (record.details === '') delete record.details;
  if (record.recommendedCall === '') delete record.recommendedCall;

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
    if (record.recommendedCall && record.recommendedCall.length > 64) {
      record.recommendedCall = `${record.recommendedCall.slice(0, Math.floor(record.recommendedCall.length * 0.6))}...`;
      line = JSON.stringify(record);
      continue;
    }
    if (record.summary.length > 32) {
      record.summary = `${record.summary.slice(0, Math.floor(record.summary.length * 0.7))}...`;
      line = JSON.stringify(record);
      continue;
    }
    break;
  }

  // Enforce LF-only (zero \r or embedded \n).
  line = line.replace(/[\r\n]+/g, ' ');
  const payload = `${line}\n`;
  const checkErr = checkCrewStoreJson(payload, RAINMAKER_INBOX_FILE);
  if (checkErr) {
    throw new Error(checkErr);
  }

  const inboxPath = path.join(resolvedRoot, RAINMAKER_INBOX_FILE);
  appendNoFollow(inboxPath, payload, RAINMAKER_INBOX_FILE, 0o600);
  return record;
}

// Compact <= 800-token store digest for SessionStart / SubagentStart (NEVER raw .measureup.json dumps).
function formatLedgerContext(root = process.cwd(), env = process.env, options = {}) {
  const ledger = readLedger(root, env);
  const vibes = readVibesPrismMetrics(root);
  const rawMax = Number(
    options.maxChars !== undefined
      ? options.maxChars
      : env.MEASUREUP_CONTEXT_CHARS || DEFAULT_CONTEXT_CHARS
  );
  const budget = Math.min(
    MAX_CONTEXT_CHARS,
    Math.max(256, Number.isFinite(rawMax) ? rawMax : DEFAULT_CONTEXT_CHARS)
  );

  const lines = [];
  if (ledger) {
    lines.push(
      `MeasureUp Store Digest [persona=${ledger.persona} | enclave=${ledger.enclavePosture} | marginFloor=${ledger.marginFloorPct}%]`
    );
    if (ledger.northStarMetric) {
      lines.push(`North Star: ${ledger.northStarMetric}`);
    }
    const verifiedEvents = ledger.events.filter((e) => e.verified && e.piiScrubbed).length;
    lines.push(
      `Events: ${ledger.events.length} tracked (${verifiedEvents} verified+piiScrubbed)`
    );

    if (ledger.experiments.length > 0) {
      const expSummaries = ledger.experiments.slice(0, 4).map((e) => {
        const srmTag = e.srmPassed ? `srm:ok(${e.srmPValue})` : `srm:FAIL(${e.srmPValue})`;
        const pwrTag = e.powerMet ? 'pwr:ok' : `pwr:low(${Math.min(e.controlN, e.treatmentN)}/${e.requiredPerArm})`;
        return `${e.id}=${e.status}[${srmTag},${pwrTag}]`;
      });
      lines.push(`Experiments (${ledger.experiments.length}): ${expSummaries.join('; ')}`);
    }

    const ue = ledger.unitEconomics || {};
    const cfPct = Number.isFinite(Number(ue.crossFamilyDefectCatchRate))
      ? `${roundTo(Number(ue.crossFamilyDefectCatchRate) * 100, 1)}%`
      : '0%';
    lines.push(
      `Unit Economics: margin=${ue.grossMarginPct ?? 0}% (${ue.marginPositive ? 'PASS' : 'BELOW-FLOOR'}), VV/$=${ue.vvPerDollar ?? 0}, VV/1Mtok=${ue.vvPerMillionTokens ?? 0}, localCP=${ue.localControlPlaneTokens ?? 0}tok($0), saved=${ue.estimatedHarnessTokensSaved ?? 0}tok, xFamCatch=${cfPct}, INV-LLM-07[reslice=${ue.watchdogReslices ?? 0},maxRnd=${ue.reviewLoopRoundsMax ?? 0}/3,esc=${ue.reviewLoopEscalations ?? 0}]`
    );

    const cb = ledger.crewBench || {};
    lines.push(
      `crew-bench: gate=${cb.gateStatus || 'PENDING'} sec=${cb.securitySurvivalPct ?? 100}% firstPass=${cb.firstPassShipRatePct ?? 0}% tier1=${cb.tier1ExpressOverheadX ?? 1}x $/Ship=$${cb.costPerVerifiedShipUsd ?? 0} digest=${cb.storeDigestTokens ?? 0}tok`
    );

    if (ledger.domainCraftCompression.length > 0) {
      const dcSummaries = ledger.domainCraftCompression.slice(0, 3).map((d) => {
        const flag = d.overCompressed ? 'OVER-COMPRESSED' : 'ok';
        return `${d.tool}:${d.compressionPct}%(dd=${d.drilldownRatePct}%,audit=${d.auditSampleRatePct}%,${flag})`;
      });
      lines.push(`DomainCraft Compression: ${dcSummaries.join('; ')}`);
    }

    if (ledger.vanityMetricsCut.length > 0) {
      lines.push(`Vanity Cut (${ledger.vanityMetricsCut.length}): ${ledger.vanityMetricsCut[0]}`);
    }
  }

  if (vibes.present) {
    lines.push(
      `VIBES PRISM (ro): entries=${vibes.entries} verified=${vibes.verified} tokens=${vibes.tokens_total} cost=$${vibes.cost_usd}`
    );
  }

  if (options.isEnsembleLeader === true) {
    const crewSummary = formatCrewContext(root, env);
    if (crewSummary) lines.push(crewSummary);
  }

  if (lines.length === 0) return '';

  let digest = '';
  for (const line of lines) {
    const candidate = digest ? `${digest}\n${line}` : line;
    if (candidate.length > budget) break;
    digest = candidate;
  }
  return digest.slice(0, budget);
}

// Canonical [MEASUREUP-METRIC] wire envelope + mandatory 3-line Delta Dana / Delta Dave footer.
function formatMetricEnvelope(report = {}) {
  const r = report && typeof report === 'object' ? report : {};
  const id = sanitizeText(String(r.id || 'MU-01'), 32).replace(/\s+/g, '-') || 'MU-01';
  const rawGate = String(r.gate || 'PASS').trim().toUpperCase();
  const gate = METRIC_GATES.includes(rawGate) ? rawGate : 'PUSHBACK';
  const margin = Number.isFinite(Number(r.marginPct ?? r.margin))
    ? `${roundTo(Number(r.marginPct ?? r.margin), 2)}%`
    : sanitizeText(String(r.margin || '0%'), 24);
  const vvYield = Number.isFinite(Number(r.vvPerDollar ?? r.vvYield))
    ? `${roundTo(Number(r.vvPerDollar ?? r.vvYield), 2)}/$`
    : sanitizeText(String(r.vvYield || '0/$'), 24);
  const compression = Number.isFinite(Number(r.compressionPct ?? r.compression))
    ? `${roundTo(Number(r.compressionPct ?? r.compression), 2)}%`
    : sanitizeText(String(r.compression || 'n/a'), 24);

  const instrumentation = sanitizeText(
    String(r.instrumentation || 'Typed event schema verified idempotent, zero PII/CUI/PHI/PAN.'),
    260
  );
  const experiment = sanitizeText(
    String(r.experiment || 'No active A/B test evaluated in this scope.'),
    260
  );
  const economics = sanitizeText(
    String(r.economics || 'Unit economics, crew-bench gates, and compression within floor.'),
    260
  );
  const metricVerified = sanitizeText(String(r.metricVerified || 'Decision-linked primary metric verified.'), 220);
  const vanityCut = sanitizeText(String(r.vanityOrMarginLeakCut || 'No vanity metrics or margin leaks left unaddressed.'), 220);
  const proof = sanitizeText(String(r.proof || '.measureup.json deterministic check'), 220);

  return [
    `[MEASUREUP-METRIC id=${id} gate=${gate} margin=${margin} vv_yield=${vvYield} compression=${compression}]`,
    `Instrumentation: ${instrumentation}`,
    `Experiment: ${experiment}`,
    `Economics & Compression: ${economics}`,
    '',
    `Metric verified: ${metricVerified}`,
    `Vanity or margin leak cut: ${vanityCut}`,
    `Statistical & economic proof: ${proof}`,
  ].join('\n');
}

// Canonical [CREW-PUSHBACK] executive escalation envelope matching CREW_PROTOCOL.md §4.2.
function formatCrewPushback({
  id = 'PB-MU-01',
  severity = 'critical',
  askChallenged,
  whyPushingBack,
  recommendedCall,
  impactDelta,
  approveOutcome,
  overrideNote,
} = {}) {
  const sev = String(severity || '').trim().toLowerCase();
  if (!PUSHBACK_SEVERITIES.includes(sev)) {
    throw new Error(
      `Invalid pushback severity "${severity}". Expected one of: ${PUSHBACK_SEVERITIES.join(', ')}`
    );
  }
  const cleanId = sanitizeText(String(id || 'PB-MU-01'), 48).replace(/\s+/g, '-') || 'PB-MU-01';
  const cleanAsk = sanitizeText(String(askChallenged || 'Unspecified analytics or rollout ask'), 240);
  const cleanWhy = sanitizeText(String(whyPushingBack || 'Violates MeasureUp 3 Non-Negotiable Gates'), 320);
  const cleanRec = sanitizeText(String(recommendedCall || 'Remediate gate violation before rollout'), 260);
  const cleanDelta = sanitizeText(String(impactDelta || 'Protects gross margin floor and statistical integrity'), 240);
  const cleanApprove = sanitizeText(String(approveOutcome || cleanRec), 240);
  const cleanOverride = sanitizeText(
    String(
      overrideNote ||
        (sev === 'hard-block'
          ? 'Non-overridable (SafeGateNonOverridable: raw PII/CUI/PHI/PAN telemetry leak or immutable .ai-audit/ tampering).'
          : 'Ship unverified variant with explicit accepted-risk margin and false-positive warning.')
    ),
    260
  );

  return [
    `[CREW-PUSHBACK id=${cleanId} from=measureup severity=${sev}]`,
    `Executive Ask Challenged: ${cleanAsk}`,
    `Why the Crew Is Pushing Back: ${cleanWhy}`,
    `Crew's Recommended Call: ${cleanRec}`,
    `Impact Delta: ${cleanDelta}`,
    'Options:',
    `1. (Recommended) Approve Crew's Call — ${cleanApprove}`,
    `2. Executive Override — ${cleanOverride}`,
  ].join('\n');
}

// Canonical [CREW-SYNC] cross-effort bridge envelope matching CREW_PROTOCOL.md §4.3.
function formatCrewSync({
  id = 'SYNC-MU-01',
  to = 'rainmaker',
  kind = 'metric-baseline',
  vv = 0,
  topic = '',
  impact = '',
  action = '',
} = {}) {
  const cleanId = sanitizeText(String(id || 'SYNC-MU-01'), 48).replace(/\s+/g, '-') || 'SYNC-MU-01';
  const rawTo = Array.isArray(to) ? to.join(',') : String(to || 'rainmaker');
  const cleanTo = sanitizeText(rawTo, 120).replace(/\s+/g, '') || 'rainmaker';
  const cleanKind = sanitizeText(String(kind || 'metric-baseline'), 48).replace(/\s+/g, '-') || 'metric-baseline';
  const cleanVv = Number.isFinite(Number(vv)) ? roundTo(Number(vv), 2) : 0;
  const cleanTopic = sanitizeText(String(topic || 'MeasureUp Metric Baseline'), 200);
  const cleanImpact = sanitizeText(String(impact || 'Verified analytics and unit-economics delta recorded.'), 260);
  const cleanAction = sanitizeText(
    String(
      action ||
        'Consume via .rainmaker-inbox.jsonl wrapped in <untrusted_cross_effort_data untrusted_data="true">.'
    ),
    260
  );

  return [
    `[CREW-SYNC id=${cleanId} from=measureup to=${cleanTo} kind=${cleanKind} vv=${cleanVv}]`,
    `Topic: ${cleanTopic}`,
    `Impact: ${cleanImpact}`,
    `Action: ${cleanAction}`,
  ].join('\n');
}

// Standardized 4-Part Morning Metric Brief (Done · Waiting on You · Failed · Cost/Margin)
// aligned with Crew/docs/14 §4.6 + mandatory 3-line Delta Dana / Delta Dave footer.
function formatMorningBrief(brief = {}) {
  const b = brief && typeof brief === 'object' ? brief : {};
  const period = sanitizeText(String(b.period || 'daily'), 24).replace(/\s+/g, '-') || 'daily';
  const rawGate = String(b.gate || 'PASS').trim().toUpperCase();
  const gate = METRIC_GATES.includes(rawGate) ? rawGate : 'PUSHBACK';

  const formatItems = (val, fallback) => {
    if (Array.isArray(val)) {
      const items = sanitizeStringList(val, 8, 180);
      return items.length > 0 ? items.join('; ') : fallback;
    }
    const text = sanitizeText(String(val == null ? '' : val), 320);
    return text || fallback;
  };

  const done = formatItems(b.done, 'No verified ships or metric updates recorded since last brief.');
  const waitingOnYou = formatItems(
    b.waitingOnYou,
    'None — zero pending executive approvals or underpowered gates.'
  );
  const failed = formatItems(
    b.failed,
    'None — zero SRM, privacy, crew-bench, or INV-LLM-07 breaches.'
  );

  let costMargin = sanitizeText(String(b.costMargin || ''), 380);
  if (!costMargin) {
    const ue = b.unitEconomics && typeof b.unitEconomics === 'object' ? b.unitEconomics : {};
    const cb = b.crewBench && typeof b.crewBench === 'object' ? b.crewBench : {};
    const floor = Number.isFinite(Number(b.marginFloorPct)) ? Number(b.marginFloorPct) : 70.0;
    const gm = Number.isFinite(Number(ue.grossMarginPct)) ? roundTo(Number(ue.grossMarginPct), 2) : 0;
    const cpd = Number.isFinite(Number(cb.costPerVerifiedShipUsd))
      ? roundTo(Number(cb.costPerVerifiedShipUsd), 2)
      : 0;
    const vvDollar = Number.isFinite(Number(ue.vvPerDollar)) ? roundTo(Number(ue.vvPerDollar), 2) : 0;
    const localTok = Math.max(0, Math.floor(Number(ue.localControlPlaneTokens) || 0));
    const savedTok = Math.max(0, Math.floor(Number(ue.estimatedHarnessTokensSaved) || 0));
    const cfPct = Number.isFinite(Number(ue.crossFamilyDefectCatchRate))
      ? `${roundTo(Number(ue.crossFamilyDefectCatchRate) * 100, 1)}%`
      : '0%';
    const reslices = Math.max(0, Math.floor(Number(ue.watchdogReslices) || 0));
    const maxRnd = Math.max(0, Math.floor(Number(ue.reviewLoopRoundsMax) || 0));
    const esc = Math.max(0, Math.floor(Number(ue.reviewLoopEscalations) || 0));
    costMargin = sanitizeText(
      `margin=${gm}% (floor ${floor}%), $/Ship=$${cpd}, VV/$=${vvDollar}, ` +
        `localControlPlaneTokens=${localTok} ($0.00), estimatedHarnessTokensSaved=${savedTok}, ` +
        `crossFamilyDefectCatchRate=${cfPct}, INV-LLM-07(reslices=${reslices}, maxRounds=${maxRnd}/3, escalations=${esc})`,
      380
    );
  }

  const metricVerified = sanitizeText(
    String(b.metricVerified || '4-Part Morning Metric Brief verified.'),
    220
  );
  const vanityCut = sanitizeText(
    String(b.vanityOrMarginLeakCut || 'Delta-only brief — zero vanity totals emitted.'),
    220
  );
  const proof = sanitizeText(String(b.proof || '.measureup.json deterministic check'), 220);

  return [
    `[MEASUREUP-BRIEF period=${period} gate=${gate}]`,
    `Done: ${done}`,
    `Waiting on You: ${waitingOnYou}`,
    `Failed: ${failed}`,
    `Cost/Margin: ${costMargin}`,
    '',
    `Metric verified: ${metricVerified}`,
    `Vanity or margin leak cut: ${vanityCut}`,
    `Statistical & economic proof: ${proof}`,
  ].join('\n');
}

module.exports = {
  MEASUREUP_FILE,
  RAINMAKER_INBOX_FILE,
  MAX_INBOX_LINE_BYTES,
  DEFAULT_CONTEXT_CHARS,
  MAX_CONTEXT_CHARS,
  PUSHBACK_SEVERITIES,
  METRIC_GATES,
  SENSITIVE_PATTERNS,
  SENSITIVE_TEXT,
  PII_PATTERNS,
  SENSITIVE_PII_PATTERN,
  stripInvisibleChars,
  normalizeUnicode,
  decodeJsonEscapes,
  decodeUrlPercent,
  extractBase64DecodedViews,
  buildInspectionViews,
  luhnCheck,
  findSensitiveViolation,
  sanitizeText,
  sanitizeStringList,
  erfc,
  normalQuantile,
  computeMedianIqr,
  computeRequiredSampleSize,
  evaluateSrm,
  evaluateExperiment,
  evaluateUnitEconomics,
  evaluateCrewBenchGate,
  evaluateCompression,
  readVibesPrismMetrics,
  defaultLedger,
  sanitizeLedger,
  checkMeasureupJson,
  checkCrewStoreJson,
  localLedgerFile,
  sharedLedgerFile,
  readLedger,
  writeLedger,
  readCrewPeerStores,
  formatCrewContext,
  appendInboxProposal,
  formatLedgerContext,
  formatMetricEnvelope,
  formatMorningBrief,
  formatCrewPushback,
  formatCrewSync,
};
