'use strict';

const fs = require('node:fs');
const path = require('node:path');
const {
  assertNotSymlinkIfExists,
  assertNoAncestorSymlinks,
  assertNoSymlinksInTree,
  readRegularFileBounded,
  readJsonObjectBounded,
  writeAtomicNoFollow,
  safeCopyTree,
} = require('../lib/fs-safe');

const SKILLS_ALIASES = new Set(['skills', 'skill', '1x', 'off', 'disabled', 'false', '0']);
const AGENTS_ALIASES = new Set(['agents', 'agent', 'custom', '4x', 'on', 'enabled', 'true', '1']);

const FENCE_START = '<!-- crew-antigravity-1x:start -->';
const FENCE_END = '<!-- crew-antigravity-1x:end -->';
const MAX_GEMINI_MD_BYTES = 1024 * 1024;
const MAX_MANIFEST_BYTES = 256 * 1024;

function normalizeAntigravityMode(raw, flagName = '--antigravity-mode', opts = {}) {
  const requireValue = Boolean(opts && opts.requireValue);
  if (raw === undefined || raw === null) {
    if (requireValue) {
      throw new Error(`Invalid ${flagName}: expected skills or agents`);
    }
    return 'skills';
  }
  const normalized = String(raw).trim().toLowerCase();
  if (!normalized) {
    if (requireValue) {
      throw new Error(`Invalid ${flagName}: expected skills or agents`);
    }
    return 'skills';
  }
  if (SKILLS_ALIASES.has(normalized)) return 'skills';
  if (AGENTS_ALIASES.has(normalized)) return 'agents';
  throw new Error(`Invalid ${flagName}: expected skills or agents`);
}

function resolveAntigravityMode(options = {}, env = process.env) {
  const opts = options && typeof options === 'object' ? options : {};
  const effectiveEnv = env && typeof env === 'object' ? env : process.env;

  if (
    opts.antigravityMode !== undefined &&
    opts.antigravityMode !== null &&
    String(opts.antigravityMode).trim() !== ''
  ) {
    return normalizeAntigravityMode(opts.antigravityMode, '--antigravity-mode');
  }

  if (
    effectiveEnv.CREW_ANTIGRAVITY_MODE !== undefined &&
    effectiveEnv.CREW_ANTIGRAVITY_MODE !== null &&
    String(effectiveEnv.CREW_ANTIGRAVITY_MODE).trim() !== ''
  ) {
    return normalizeAntigravityMode(effectiveEnv.CREW_ANTIGRAVITY_MODE, 'CREW_ANTIGRAVITY_MODE');
  }

  return 'skills';
}

function assertDirOrAbsent(targetPath, label) {
  const st = assertNotSymlinkIfExists(targetPath, label);
  if (st && !st.isDirectory()) {
    throw new Error(`Expected directory for ${label}: ${targetPath}`);
  }
  return st;
}

function syncAntigravityManifestAgents(pluginDir, resolvedMode) {
  const agentsDir = path.join(pluginDir, 'agents');
  assertNoAncestorSymlinks(agentsDir, 'Antigravity agents');
  const agentsSt = assertDirOrAbsent(agentsDir, 'Antigravity agents');
  const shouldExposeAgents = resolvedMode === 'agents' && Boolean(agentsSt && agentsSt.isDirectory());

  const manifestPaths = [
    path.join(pluginDir, 'plugin.json'),
    path.join(pluginDir, '.cursor-plugin', 'plugin.json'),
  ];
  let changed = false;

  for (const manifestPath of manifestPaths) {
    assertNoAncestorSymlinks(manifestPath, 'Antigravity manifest');
    const st = assertNotSymlinkIfExists(manifestPath, 'Antigravity manifest');
    if (!st) continue;
    if (!st.isFile()) {
      throw new Error(`Expected regular file for Antigravity manifest: ${manifestPath}`);
    }
    const manifest = readJsonObjectBounded(manifestPath, MAX_MANIFEST_BYTES, 'Antigravity manifest');
    if (!shouldExposeAgents) {
      if (Object.prototype.hasOwnProperty.call(manifest, 'agents')) {
        delete manifest.agents;
        writeAtomicNoFollow(
          manifestPath,
          JSON.stringify(manifest, null, 2) + '\n',
          'Antigravity manifest',
          0o600
        );
        changed = true;
      }
    } else if (manifest.agents !== './agents') {
      manifest.agents = './agents';
      writeAtomicNoFollow(
        manifestPath,
        JSON.stringify(manifest, null, 2) + '\n',
        'Antigravity manifest',
        0o600
      );
      changed = true;
    }
  }

  return changed;
}

function applyAntigravityPluginMode(pluginDir, mode = 'skills') {
  const resolvedMode = normalizeAntigravityMode(mode, 'mode');
  assertNoAncestorSymlinks(pluginDir, 'Antigravity pluginDir');
  const pluginSt = assertDirOrAbsent(pluginDir, 'Antigravity pluginDir');
  if (!pluginSt) {
    return {
      mode: resolvedMode,
      changed: false,
      pluginDir,
    };
  }

  const agentsDir = path.join(pluginDir, 'agents');
  const disabledDir = path.join(pluginDir, 'agents.disabled');

  const agentsSt = assertDirOrAbsent(agentsDir, 'Antigravity agents');
  const disabledSt = assertDirOrAbsent(disabledDir, 'Antigravity agents.disabled');
  assertNoSymlinksInTree(agentsDir, 'Antigravity agents');
  assertNoSymlinksInTree(disabledDir, 'Antigravity agents.disabled');

  let dirChanged = false;
  if (resolvedMode === 'skills') {
    if (agentsSt) {
      if (disabledSt) {
        assertNoSymlinksInTree(disabledDir, 'Antigravity agents.disabled');
        fs.rmSync(disabledDir, { recursive: true, force: true });
      }
      safeCopyTree(agentsDir, disabledDir, 'Antigravity agents');
      fs.rmSync(agentsDir, { recursive: true, force: true });
      dirChanged = true;
    }
  } else if (disabledSt) {
    // resolvedMode === 'agents'
    if (agentsSt) {
      assertNoSymlinksInTree(disabledDir, 'Antigravity agents.disabled');
      fs.rmSync(disabledDir, { recursive: true, force: true });
    } else {
      safeCopyTree(disabledDir, agentsDir, 'Antigravity agents.disabled');
      fs.rmSync(disabledDir, { recursive: true, force: true });
    }
    dirChanged = true;
  }

  const manifestChanged = syncAntigravityManifestAgents(pluginDir, resolvedMode);

  return {
    mode: resolvedMode,
    changed: dirChanged || manifestChanged,
    pluginDir,
    agentsDir,
    disabledDir,
  };
}

function buildAntigravity1xRuleBlock() {
  return [
    FENCE_START,
    '# Crew Antigravity 1x Skills Mode',
    '',
    '- Never use `define_subagent` or custom plugin agents on Antigravity (avoids the 4x quota billing multiplier).',
    '- Use inline skills or built-in `research` / `self` subagents instead, reading `~/.gemini/config/plugins/<persona>/agents.disabled/<role>.md` or `~/.gemini/config/plugins/<persona>/skills/<skill>/SKILL.md`.',
    '- Revert to native custom plugin agents anytime by re-running the installer with `--antigravity-mode=agents`.',
    FENCE_END,
  ].join('\n');
}

function syncAntigravityGlobalRule(home, mode = 'skills') {
  const resolvedMode = normalizeAntigravityMode(mode, 'mode');
  const geminiDir = path.join(home, '.gemini');
  const geminiMdPath = path.join(geminiDir, 'GEMINI.md');

  assertNoAncestorSymlinks(geminiMdPath, 'GEMINI.md');
  const dirSt = assertDirOrAbsent(geminiDir, '.gemini directory');
  const fileSt = assertNotSymlinkIfExists(geminiMdPath, 'GEMINI.md');
  if (fileSt && !fileSt.isFile()) {
    throw new Error(`Expected regular file for GEMINI.md: ${geminiMdPath}`);
  }

  const existing = fileSt
    ? readRegularFileBounded(geminiMdPath, MAX_GEMINI_MD_BYTES, 'GEMINI.md')
    : null;
  const startIdx = existing ? existing.indexOf(FENCE_START) : -1;
  const endIdx = startIdx !== -1 ? existing.indexOf(FENCE_END, startIdx) : -1;

  if (resolvedMode === 'agents') {
    if (existing === null || startIdx === -1 || endIdx === -1) {
      return { mode: resolvedMode, changed: false, path: geminiMdPath };
    }
    const beforeTrimmed = existing.slice(0, startIdx).replace(/\s+$/, '');
    const afterTrimmed = existing.slice(endIdx + FENCE_END.length).replace(/^\s+/, '');
    let next;
    if (!beforeTrimmed && !afterTrimmed) {
      next = '';
    } else if (!beforeTrimmed) {
      next = afterTrimmed.endsWith('\n') ? afterTrimmed : `${afterTrimmed}\n`;
    } else if (!afterTrimmed) {
      next = `${beforeTrimmed}\n`;
    } else {
      const normalizedAfter = afterTrimmed.endsWith('\n') ? afterTrimmed : `${afterTrimmed}\n`;
      next = `${beforeTrimmed}\n\n${normalizedAfter}`;
    }
    if (next === existing) {
      return { mode: resolvedMode, changed: false, path: geminiMdPath };
    }
    writeAtomicNoFollow(geminiMdPath, next, 'GEMINI.md', 0o600);
    return { mode: resolvedMode, changed: true, path: geminiMdPath };
  }

  // resolvedMode === 'skills'
  const ruleBlock = buildAntigravity1xRuleBlock();
  let next;
  if (existing === null || existing.trim() === '') {
    next = `${ruleBlock}\n`;
  } else if (startIdx !== -1 && endIdx !== -1) {
    const before = existing.slice(0, startIdx);
    const after = existing.slice(endIdx + FENCE_END.length);
    next = `${before}${ruleBlock}${after}`;
    if (!next.endsWith('\n')) next += '\n';
  } else {
    next = `${existing.replace(/\s+$/, '')}\n\n${ruleBlock}\n`;
  }

  if (!dirSt) {
    fs.mkdirSync(geminiDir, { recursive: true, mode: 0o700 });
  }
  if (existing !== null && next === existing) {
    return { mode: resolvedMode, changed: false, path: geminiMdPath };
  }
  writeAtomicNoFollow(geminiMdPath, next, 'GEMINI.md', 0o600);
  return { mode: resolvedMode, changed: true, path: geminiMdPath };
}

module.exports = {
  FENCE_START,
  FENCE_END,
  normalizeAntigravityMode,
  resolveAntigravityMode,
  applyAntigravityPluginMode,
  syncAntigravityGlobalRule,
};
