'use strict';
// SubagentStart: forward the active MeasureUp (Delta Dana / Delta Dave) ruleset,
// compact .measureup.json store digest (<= 800 tokens), and deviation-driven top-K
// dead-ends & insights from $CREW_CONFIG_DIR (<= 1500 tokens) to spawned child subagents.
// MEASUREUP_SUBAGENTS=0 disables forwarding.

const {
  readInput,
  readLevel,
  readPersona,
  emitContext,
  rules,
  detectCrewEnsemble,
  formatEnsembleRules,
} = require('./lib');
const { readLedger, formatLedgerContext } = require('./ledger');
const { selectMemoriesForTurn, MIN_INJECTION_TOKEN_BUDGET } = require('./memory');

(async () => {
  if (process.env.MEASUREUP_SUBAGENTS === '0') return;
  const input = await readInput();
  const level = readLevel(input.session_id);
  if (level === 'off') return;

  const cwd = input.cwd || process.cwd();
  const cfg = readLedger(cwd);
  const persona = (cfg && cfg.persona) || readPersona(input.session_id);
  const enclave = (cfg && cfg.enclavePosture) || 'commercial';
  const ensembleInfo = detectCrewEnsemble('measureup', cwd, process.env);

  const blocks = [formatEnsembleRules(rules(level, persona), ensembleInfo)];

  try {
    const ledgerDigest = formatLedgerContext(cwd, process.env, {
      isEnsembleLeader: ensembleInfo.isEnsembleLeader,
    });
    if (ledgerDigest) blocks.push(ledgerDigest);
  } catch {
    // Best-effort compact store digest
  }

  try {
    const query = {
      domain: input.domain || 'analytics',
      boundary: input.boundary || '',
      failureSignature: input.failureSignature || '',
      text: [input.prompt, input.agent_name, cfg && cfg.northStarMetric].filter(Boolean).join(' '),
    };
    const mem = selectMemoriesForTurn(query, {
      env: process.env,
      enclave,
      maxTokens: MIN_INJECTION_TOKEN_BUDGET,
    });
    if (mem && mem.text) blocks.push(mem.text);
  } catch {
    // Best-effort bounded subagent memory forwarding
  }

  emitContext('SubagentStart', blocks.join('\n\n'));
})().finally(() => setTimeout(() => process.exit(0), 0));
