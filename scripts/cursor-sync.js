'use strict';
// Cross-platform Cursor IDE / CLI sync helper (scripts/cursor-sync.js).
// Zero external dependencies, zero shell interpolation, fail-closed symlink checks,
// bounded O_NOFOLLOW reads, atomic sibling-temp writes, and idempotent multi-persona
// merging into ~/.cursor/hooks.json.

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {
  isPlainObject,
  assertNotSymlinkIfExists,
  assertNoAncestorSymlinks,
  assertNoSymlinksInTree,
  readJsonObjectBounded,
  writeAtomicNoFollow,
  safeCopyFile,
  safeCopyTree,
} = require('../lib/fs-safe');

const MAX_HOOKS_BYTES = 1024 * 1024;
const UNSAFE_ADAPTER_PATH_RE = /["\r\n\0%`$]/;

const CURSOR_EVENTS = [
  { event: 'sessionStart' },
  { event: 'subagentStart' },
  { event: 'beforeSubmitPrompt' },
  { event: 'preToolUse', matcher: 'Write|Edit|MultiEdit|StrReplace|Shell|Bash' },
];

const DEFAULT_CURSOR_SYNC_ITEMS = [
  'AGENTS.md',
  'README.md',
  'package.json',
  'crew-persona.json',
  '.cursor-plugin',
  'rules',
  'skills',
  'agents',
  'hooks',
  'lib',
  'assets',
];

function validateCursorAdapterPath(adapterPath) {
  if (typeof adapterPath !== 'string' || !adapterPath.trim()) {
    throw new Error('Invalid Cursor adapterPath: expected non-empty path');
  }
  if (UNSAFE_ADAPTER_PATH_RE.test(adapterPath) || /\\$/.test(adapterPath)) {
    throw new Error(`Unsafe Cursor adapter path rejected: ${JSON.stringify(adapterPath.slice(0, 120))}`);
  }
  return adapterPath;
}

function resolveCursorRoot(home, env = process.env) {
  if (env && env.CURSOR_CONFIG_DIR && String(env.CURSOR_CONFIG_DIR).trim()) {
    return path.resolve(String(env.CURSOR_CONFIG_DIR).trim());
  }
  return path.join(home || os.homedir(), '.cursor');
}

function findCursorBinary(env = process.env) {
  const isWin = process.platform === 'win32';
  const home = (env && (env.HOME || env.USERPROFILE)) || os.homedir();
  const pathSep = isWin ? ';' : ':';
  const rawDirs = ((env && env.PATH) || '').split(pathSep).filter(Boolean);
  const extraDirs = isWin
    ? [path.join(home, 'AppData', 'Local', 'Programs', 'cursor', 'resources', 'app', 'bin')]
    : ['/usr/local/bin', '/opt/homebrew/bin', path.join(home, '.local', 'bin')];
  const dirs = [...new Set([...rawDirs, ...extraDirs])];
  const names = isWin
    ? ['cursor.cmd', 'cursor.exe', 'cursor-agent.cmd', 'cursor-agent.exe']
    : ['cursor', 'cursor-agent'];
  for (const dir of dirs) {
    for (const name of names) {
      const candidate = path.join(dir, name);
      try {
        if (!fs.statSync(candidate).isFile()) continue;
        if (!isWin) {
          fs.accessSync(candidate, fs.constants.X_OK);
        }
        return candidate;
      } catch {
        /* next */
      }
    }
  }
  return null;
}

function mergeCursorHooksJson(existing, pluginId, pluginDir) {
  if (existing !== undefined && existing !== null && !isPlainObject(existing)) {
    throw new Error('Invalid Cursor hooks.json: expected a JSON object');
  }
  const base = existing ? { ...existing } : {};
  if (base.hooks !== undefined && !isPlainObject(base.hooks)) {
    throw new Error('Invalid Cursor hooks.json: expected "hooks" to be a JSON object');
  }
  base.version = 1;
  const hooks = base.hooks ? { ...base.hooks } : {};
  const adapterPath = validateCursorAdapterPath(path.join(pluginDir, 'hooks', 'cursor-adapter.js'));
  const marker = `/${pluginId}/hooks/cursor-adapter.js`;
  const winMarker = `\\${pluginId}\\hooks\\cursor-adapter.js`;

  for (const spec of CURSOR_EVENTS) {
    const prev = Array.isArray(hooks[spec.event]) ? hooks[spec.event] : [];
    const filtered = prev.filter((item) => {
      if (!item || typeof item !== 'object') return true;
      const cmd = String(item.command || '');
      return !cmd.includes(marker) && !cmd.includes(winMarker) && item._crewPersona !== pluginId;
    });
    const entry = {
      command: `node "${adapterPath}" ${spec.event}`,
      timeout: 10,
    };
    if (spec.matcher) entry.matcher = spec.matcher;
    filtered.push(entry);
    hooks[spec.event] = filtered;
  }

  base.hooks = hooks;
  return base;
}

function stripCursorHooksJson(existing, pluginId) {
  if (existing !== undefined && existing !== null && !isPlainObject(existing)) {
    throw new Error('Invalid Cursor hooks.json: expected a JSON object');
  }
  const base = existing ? { ...existing } : {};
  if (base.hooks !== undefined && !isPlainObject(base.hooks)) {
    throw new Error('Invalid Cursor hooks.json: expected "hooks" to be a JSON object');
  }
  if (!base.hooks) return { next: base, changed: false };
  const hooks = { ...base.hooks };
  const marker = `/${pluginId}/hooks/cursor-adapter.js`;
  const winMarker = `\\${pluginId}\\hooks\\cursor-adapter.js`;
  let changed = false;

  for (const spec of CURSOR_EVENTS) {
    if (!Array.isArray(hooks[spec.event])) continue;
    const prev = hooks[spec.event];
    const filtered = prev.filter((item) => {
      if (!item || typeof item !== 'object') return true;
      const cmd = String(item.command || '');
      return !cmd.includes(marker) && !cmd.includes(winMarker) && item._crewPersona !== pluginId;
    });
    if (filtered.length !== prev.length) {
      changed = true;
      hooks[spec.event] = filtered;
    }
  }
  base.hooks = hooks;
  return { next: base, changed };
}

function syncCursorHarness({
  rootDir,
  pluginId,
  version,
  env = process.env,
  home,
  dryRun = false,
  syncItems = [],
  mirrorSkills = false,
  noHooks = false,
}) {
  const resolvedHome = home || (env && (env.HOME || env.USERPROFILE)) || os.homedir();
  const cursorRoot = resolveCursorRoot(resolvedHome, env);
  const binPath = findCursorBinary(env);
  const hasDir = fs.existsSync(cursorRoot);

  if (!binPath && !hasDir) {
    return {
      harness: 'Cursor',
      id: 'cursor',
      detected: false,
      status: 'skipped',
      pruned: [],
      mirroredSkills: [],
      targets: [],
      copiedCount: 0,
      action: 'skipped (not installed)',
    };
  }

  if (dryRun) {
    return {
      harness: 'Cursor',
      id: 'cursor',
      detected: true,
      binary: binPath || cursorRoot,
      status: 'would-sync',
      pruned: [],
      mirroredSkills: [],
      targets: [cursorRoot],
      copiedCount: 0,
      action: `would sync plugin, rules, agents & hooks${mirrorSkills ? ' (+ mirror skills)' : ''} -> v${version}`,
    };
  }

  assertNoAncestorSymlinks(cursorRoot, 'cursor root');
  assertNotSymlinkIfExists(cursorRoot, 'cursor root');
  fs.mkdirSync(cursorRoot, { recursive: true });

  const pluginsDir = path.join(cursorRoot, 'plugins');
  const pluginDest = path.join(pluginsDir, pluginId);
  assertNoAncestorSymlinks(pluginDest, 'cursor plugin dir');
  assertNotSymlinkIfExists(pluginsDir, 'cursor plugins dir');
  assertNoSymlinksInTree(pluginDest, 'cursor plugin dir');
  fs.mkdirSync(pluginDest, { recursive: true });

  const items = syncItems.length > 0 ? syncItems : DEFAULT_CURSOR_SYNC_ITEMS;
  let copiedCount = 0;
  for (const item of items) {
    const src = path.join(rootDir, item);
    if (!fs.existsSync(src)) continue;
    safeCopyTree(src, path.join(pluginDest, item), `cursor plugin item (${item})`);
    copiedCount += 1;
  }

  // Standalone skills under ~/.cursor/skills/<skill-name>:
  // Default (mirrorSkills=false): prune stale standalone MeasureUp skill dirs since plugin bundle provides them.
  // Opt-in (mirrorSkills=true): mirror MeasureUp skill dirs safely into ~/.cursor/skills/<skill-name>.
  const pruned = [];
  const mirroredSkills = [];
  const srcSkills = path.join(rootDir, 'skills');
  if (fs.existsSync(srcSkills)) {
    const skillSlugs = fs
      .readdirSync(srcSkills, { withFileTypes: true })
      .filter((ent) => ent.isDirectory() && fs.existsSync(path.join(srcSkills, ent.name, 'SKILL.md')))
      .map((ent) => ent.name);

    const destSkills = path.join(cursorRoot, 'skills');
    if (mirrorSkills) {
      assertNoAncestorSymlinks(destSkills, 'cursor skills dir');
      assertNotSymlinkIfExists(destSkills, 'cursor skills dir');
      fs.mkdirSync(destSkills, { recursive: true });
      for (const slug of skillSlugs) {
        const target = path.join(destSkills, slug);
        safeCopyTree(path.join(srcSkills, slug), target, `cursor skill dir (${slug})`);
        mirroredSkills.push(target);
      }
    } else {
      const destSkillsSt = assertNotSymlinkIfExists(destSkills, 'cursor skills dir');
      if (destSkillsSt && destSkillsSt.isDirectory()) {
        assertNoAncestorSymlinks(destSkills, 'cursor skills dir');
        for (const slug of skillSlugs) {
          const target = path.join(destSkills, slug);
          const targetSt = assertNotSymlinkIfExists(target, `cursor skill dir (${slug})`);
          if (targetSt) {
            assertNoSymlinksInTree(target, `cursor skill dir (${slug})`);
            fs.rmSync(target, { recursive: true, force: true });
            pruned.push(target);
          }
        }
      }
    }
  }

  // Sync agents into ~/.cursor/agents/
  const srcAgents = path.join(rootDir, 'agents');
  if (fs.existsSync(srcAgents)) {
    const destAgents = path.join(cursorRoot, 'agents');
    assertNoAncestorSymlinks(destAgents, 'cursor agents dir');
    assertNoSymlinksInTree(destAgents, 'cursor agents dir');
    fs.mkdirSync(destAgents, { recursive: true });
    for (const ent of fs.readdirSync(srcAgents, { withFileTypes: true })) {
      if (!ent.isFile() || !ent.name.endsWith('.md')) continue;
      const target = path.join(destAgents, ent.name);
      safeCopyFile(path.join(srcAgents, ent.name), target, `cursor agent file (${ent.name})`);
    }
  }

  // Sync Cursor MDC rule into ~/.cursor/rules/<pluginId>.mdc
  const srcRules = path.join(rootDir, 'rules');
  if (fs.existsSync(srcRules)) {
    const destRules = path.join(cursorRoot, 'rules');
    assertNoAncestorSymlinks(destRules, 'cursor rules dir');
    assertNoSymlinksInTree(destRules, 'cursor rules dir');
    fs.mkdirSync(destRules, { recursive: true });
    for (const ent of fs.readdirSync(srcRules, { withFileTypes: true })) {
      if (!ent.isFile() || !ent.name.endsWith('.mdc')) continue;
      const target = path.join(destRules, ent.name);
      safeCopyFile(path.join(srcRules, ent.name), target, `cursor rule file (${ent.name})`);
    }
  }

  // Idempotently merge Cursor hooks into ~/.cursor/hooks.json (preserving sibling personas & user hooks).
  // Fail closed on corrupted or non-object hooks.json rather than silently overwriting user hooks.
  const hooksFile = path.join(cursorRoot, 'hooks.json');
  assertNoAncestorSymlinks(hooksFile, 'cursor hooks.json');
  const hooksSt = assertNotSymlinkIfExists(hooksFile, 'cursor hooks.json');
  const skipHooks = Boolean(
    noHooks || String((env && env.CREW_MANAGED_INSTALL) || '').trim() === '1'
  );
  if (skipHooks) {
    if (hooksSt) {
      const existingHooks = readJsonObjectBounded(hooksFile, MAX_HOOKS_BYTES, 'cursor hooks.json');
      const stripped = stripCursorHooksJson(existingHooks, pluginId);
      if (stripped.changed) {
        writeAtomicNoFollow(
          hooksFile,
          JSON.stringify(stripped.next, null, 2) + '\n',
          'cursor hooks.json',
          0o600
        );
      }
    }
  } else {
    let existingHooks = {};
    if (hooksSt) {
      existingHooks = readJsonObjectBounded(hooksFile, MAX_HOOKS_BYTES, 'cursor hooks.json');
    }
    const mergedHooks = mergeCursorHooksJson(existingHooks, pluginId, pluginDest);
    writeAtomicNoFollow(
      hooksFile,
      JSON.stringify(mergedHooks, null, 2) + '\n',
      'cursor hooks.json',
      0o600
    );
  }

  const suffixParts = [];
  if (mirroredSkills.length > 0) suffixParts.push(`mirrored ${mirroredSkills.length} skill(s)`);
  if (pruned.length > 0) suffixParts.push(`pruned ${pruned.length} standalone skill(s)`);
  const suffix = suffixParts.length > 0 ? ` · ${suffixParts.join(' · ')}` : '';
  const hooksLabel = skipHooks ? 'rules & agents (no-hooks)' : 'rules, agents & hooks';

  return {
    harness: 'Cursor',
    id: 'cursor',
    detected: true,
    binary: binPath || cursorRoot,
    status: 'synced',
    pruned,
    mirroredSkills,
    targets: [pluginDest],
    copiedCount,
    action: `synced plugin, ${hooksLabel} -> v${version}${suffix}`,
  };
}

module.exports = {
  CURSOR_EVENTS,
  DEFAULT_CURSOR_SYNC_ITEMS,
  validateCursorAdapterPath,
  resolveCursorRoot,
  findCursorBinary,
  mergeCursorHooksJson,
  stripCursorHooksJson,
  syncCursorHarness,
};
