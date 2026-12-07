// MeasureUp (Delta Dana / Delta Dave) native plugin for OpenCode & Kilo Code.
// Mounts all 6 MeasureUp skills, registers /measureup and /measureup-memory commands,
// and injects ensemble-aware MeasureUp rules, compact .measureup.json store digest (<= 800 tok),
// and deviation-driven $CREW_CONFIG_DIR 3-Tier Memory digest (<= 2000 tok).

import { createRequire } from 'node:module';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const pluginDir = path.dirname(fileURLToPath(import.meta.url));
const require = createRequire(import.meta.url);
const {
  defaultLevel,
  defaultPersona,
  normalizeLevel,
  rules,
  detectCrewEnsemble,
  formatEnsembleRules,
} = require('../../hooks/lib.js');
const { handleSubcommand, parseCommand } = require('../../hooks/prompt.js');
const { readLedger, formatLedgerContext } = require('../../hooks/ledger.js');
const {
  selectMemoriesForTurn,
  DEFAULT_INJECTION_TOKEN_BUDGET,
} = require('../../hooks/memory.js');
const { readRegularFileBounded } = require('../../lib/fs-safe.js');

let sessionLevel = defaultLevel();

export function assembleContextPayload(workspaceRoot = process.cwd(), env = process.env) {
  if (!sessionLevel || sessionLevel === 'off') return '';
  const cfg = readLedger(workspaceRoot, env);
  const persona = (cfg && cfg.persona) || defaultPersona(env);
  const enclave = (cfg && cfg.enclavePosture) || 'commercial';
  const ensembleInfo = detectCrewEnsemble('measureup', workspaceRoot, env);

  const blocks = [formatEnsembleRules(rules(sessionLevel, persona), ensembleInfo)];

  try {
    const ledgerDigest = formatLedgerContext(workspaceRoot, env, {
      isEnsembleLeader: ensembleInfo.isEnsembleLeader,
    });
    if (ledgerDigest) blocks.push(ledgerDigest);
  } catch {
    // Best-effort compact store digest
  }

  try {
    const mem = selectMemoriesForTurn(
      {
        domain: 'analytics',
        text: (cfg && cfg.northStarMetric) || '',
      },
      {
        env,
        enclave,
        maxTokens: DEFAULT_INJECTION_TOKEN_BUDGET,
      }
    );
    if (mem && mem.text) blocks.push(mem.text);
  } catch {
    // Best-effort bounded $CREW_CONFIG_DIR memory digest
  }

  return blocks.join('\n\n');
}

export function loadBundledSkills() {
  const rootSkillsDir = path.resolve(pluginDir, '../../skills');
  try {
    return fs
      .readdirSync(rootSkillsDir, { withFileTypes: true })
      .filter((ent) => ent.isDirectory())
      .sort((a, b) => a.name.localeCompare(b.name))
      .map((ent) => {
        const skillPath = path.join(rootSkillsDir, ent.name, 'SKILL.md');
        if (!fs.existsSync(skillPath)) return null;
        const raw = readRegularFileBounded(skillPath, 256 * 1024, `skill ${ent.name}`, rootSkillsDir);
        return {
          id: ent.name,
          name: ent.name,
          description: `MeasureUp skill (${ent.name})`,
          path: skillPath,
          content: raw.replace(/^---[\s\S]*?---\s*/, '').trim(),
        };
      })
      .filter(Boolean);
  } catch {
    return [];
  }
}

export default {
  id: 'measureup',

  async setup(hostCtx) {
    const skills = loadBundledSkills();
    if (hostCtx?.skill?.transform) {
      await hostCtx.skill.transform((registry) => {
        for (const s of skills) registry.add(s);
      });
    }

    if (hostCtx?.command?.transform) {
      await hostCtx.command.transform((registry) => {
        registry.add({
          name: 'measureup',
          description:
            'Manage MeasureUp level (lite|full|paranoid|off), Delta Dana/Dave persona, northstar, margin-floor, experiments, crew-bench, compression, and git sharing',
          execute: async ({ prompt } = {}) => {
            const rawText = (prompt && prompt.text) || '';
            const parsed = parseCommand(`/measureup ${rawText}`.trim());
            if (typeof parsed === 'string') {
              const normalized = normalizeLevel(parsed);
              if (normalized) {
                sessionLevel = normalized;
                return `MEASUREUP level set to ${sessionLevel}.`;
              }
              if (parsed === 'on') {
                sessionLevel = sessionLevel === 'off' ? 'full' : sessionLevel;
                return `MEASUREUP active at level ${sessionLevel}.`;
              }
              return `MEASUREUP: unknown subcommand "${rawText}".`;
            }
            if (parsed && typeof parsed === 'object') {
              return handleSubcommand(parsed, process.cwd(), process.env);
            }
            return '';
          },
        });

        registry.add({
          name: 'measureup-memory',
          description:
            'Inspect, pin, edit, forget, or reset MeasureUp unified $CREW_CONFIG_DIR 3-Tier Memory entries',
          execute: async ({ prompt } = {}) => {
            const rawText = (prompt && prompt.text) || '';
            const parsed = parseCommand(`/measureup-memory ${rawText}`.trim());
            if (parsed && typeof parsed === 'object') {
              return handleSubcommand(parsed, process.cwd(), process.env);
            }
            return '';
          },
        });
      });
    }

    const appendSystemContext = (evt) => {
      const payload = assembleContextPayload(process.cwd(), process.env);
      if (payload && Array.isArray(evt?.system)) {
        evt.system.push({ type: 'text', text: payload });
      }
    };

    if (hostCtx?.session?.hook) {
      await hostCtx.session.hook('context', appendSystemContext);
      await hostCtx.session.hook('compaction', appendSystemContext);
    }
  },

  async server() {
    return {
      config: async (cfg) => {
        cfg.skills = cfg.skills || {};
        cfg.skills.paths = cfg.skills.paths || [];
        const rootSkillsDir = path.resolve(pluginDir, '../../skills');
        if (!cfg.skills.paths.includes(rootSkillsDir)) {
          cfg.skills.paths.push(rootSkillsDir);
        }
      },
      'experimental.chat.system.transform': async (_req, res) => {
        const payload = assembleContextPayload(process.cwd(), process.env);
        if (!payload || !res || !Array.isArray(res.system)) return;
        if (res.system.length > 0) {
          res.system[res.system.length - 1] += `\n\n${payload}`;
        } else {
          res.system.push(payload);
        }
      },
    };
  },
};
