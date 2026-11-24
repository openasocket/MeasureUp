'use strict';
// SessionStart: load MeasureUp (Delta Dana / Delta Dave) ruleset for the session's active level and persona,
// adapt for Singleton vs. 13-Persona Crew Ensemble mode, append compact .measureup.json store digest
// (<= 800 tokens — NEVER raw .json dumps, emitting Crew Peers only when Ensemble Leader),
// and append deviation-driven Tier 1/2 memory digest from $CREW_CONFIG_DIR (<= 2000 tokens, ceiling <= 2500).

const {
  readInput,
  readLevel,
  writeLevel,
  readPersona,
  emitContext,
  rules,
  detectCrewEnsemble,
  formatEnsembleRules,
} = require('./lib');
const { readLedger, formatLedgerContext } = require('./ledger');
const { selectMemoriesForTurn, DEFAULT_INJECTION_TOKEN_BUDGET } = require('./memory');

(async () => {
  const input = await readInput();
  const level = readLevel(input.session_id);
  try {
    writeLevel(input.session_id, level);
  } catch {
    // Best-effort session state persistence
  }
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
      text: [input.prompt, cfg && cfg.northStarMetric].filter(Boolean).join(' '),
    };
    const mem = selectMemoriesForTurn(query, {
      env: process.env,
      enclave,
      maxTokens: DEFAULT_INJECTION_TOKEN_BUDGET,
    });
    if (mem && mem.text) blocks.push(mem.text);
  } catch {
    // Best-effort bounded memory injection
  }

  emitContext('SessionStart', blocks.join('\n\n'));
})().finally(() => setTimeout(() => process.exit(0), 0));
