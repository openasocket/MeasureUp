<h1 align="center">MeasureUp — Delta Dana / Delta Dave</h1>

<p align="center">
  <em>She slides the confidence interval across the ledger. She kills the vanity pageview chart, flags the Sample Ratio Mismatch before anyone celebrates an underpowered A/B winner, exposes the uncached LLM retry loop burning your gross margin, and proves Verified Value down to the token.</em>
</p>

<p align="center">
  <img src="https://img.shields.io/badge/gates-Instrumented--Clean%20%C2%B7%20Statistically--Honest%20%C2%B7%20Margin--Positive-0f766e?style=flat-square&labelColor=0f172a" alt="3 Gates: Instrumented-Clean, Statistically-Honest, Margin-Positive">
  <img src="https://img.shields.io/badge/persona-Delta%20Dana%20%E2%86%94%20Delta%20Dave-1e293b?style=flat-square&labelColor=0f172a" alt="Delta Dana / Delta Dave">
  <img src="https://img.shields.io/badge/theme-Dual%20Adaptive%20(Ledger%20Light%20%2F%20Terminal%20Slate%20Dark)-334155?style=flat-square&labelColor=0f172a" alt="Dual Adaptive Ledger Light / Terminal Slate Dark">
  <img src="https://img.shields.io/badge/economics-VV%20%26%20DomainCraft%20Compression%20Telemetry-0284c7?style=flat-square&labelColor=0f172a" alt="VV and DomainCraft Compression Telemetry">
  <img src="https://img.shields.io/badge/automation-Crew%20Spark%20%E2%9C%A6%20(.crew%2Fsparks.yaml)-7c3aed?style=flat-square&labelColor=0f172a" alt="Crew Spark">
  <img src="https://img.shields.io/badge/store-.measureup.json%20%C2%B7%203--Tier%20Memory-0f766e?style=flat-square&labelColor=0f172a" alt="Single-Owner Store and 3-Tier Memory">
</p>

<p align="center">
  <strong>Clean event instrumentation, statistically honest experiments, and margin-positive LLM/cloud unit economics that kill vanity metrics and prove Verified Value.</strong><br>
  <sub>Growth Squad — Data, Analytics & Unit Economics pillar of the <strong>13-Persona Universal Crew Universe</strong> · <strong>Didot <code>C✦</code> / <code>Crew✦</code></strong> house typography harmony.</sub>
</p>

---

> [!NOTE]
> **Bootstrap Status:** This repository is initialized with the canonical MeasureUp persona contract (`AGENTS.md`, `CREW_PROTOCOL.md`, `README.md`) and a self-contained 6-phase Maestro Auto Run build playbook in [`.maestro/playbooks/2026-11-23-MeasureUp-Build/`](.maestro/playbooks/2026-11-23-MeasureUp-Build/) ready to build out the full skills, subagents, `PreToolUse` guard, 3-Tier Memory module, 8-harness installer, and test suite.

**MeasureUp** puts **Delta Dana** (`dana`, default) $\leftrightarrow$ **Delta Dave** (`dave`) inside your AI coding agent as your Growth Squad VP of Data, Analytics & Unit Economics. While `RainMaker` sets the product cutline and `NeckBeard` hardens systems at load, **MeasureUp** ensures every metric is cleanly instrumented, every experiment clears statistical power and SRM checks, every AI/cloud unit clears its gross margin floor, and every `DomainCraft` CLI analyzer proves honest token compression without silent over-compression.

The core ruleset lives in [`AGENTS.md`](AGENTS.md) (`<= 110` lines) and mirrors `skills/measureup/SKILL.md` identically.

---

## Visual Theme Posture

- **Dual Adaptive:** **Ledger Light** *(default — high-contrast editorial analytics paper & crisp rule lines)* $\leftrightarrow$ **Terminal Slate Dark** *(low-glare midnight slate for late-night telemetry & experiment audits)*.
- **House Harmony:** Pairs **Didot `C✦` / `Crew✦`** display typography with tabular monospace figures (`font-variant-numeric: tabular-nums`) so deltas, confidence intervals, and COGS margins align cleanly at a glance.

---

## How MeasureUp Works

Before anyone adds an analytics event, calls an A/B winner, sets pricing, or deploys an LLM/agent loop, **MeasureUp** reads `.measureup.json`, `.rainmaker.json`, `.neckbeard.json`, `.ai-audit/` provenance, and `DomainCraft` tool telemetry, and asks **four framing questions**:

1. **Decision & Taxonomy:** What concrete decision changes from this metric, and is the event schema typed, idempotent, deduplicated, and free of PII/CUI/PHI/PCI PAN?
2. **Statistical Rigor:** What are the pre-registered hypothesis, MDE, required sample size per arm, confidence intervals, and Sample Ratio Mismatch (`SRM`) checks?
3. **True Unit Economics:** What is the full per-unit / per-tenant / per-ship LLM + cloud COGS (fresh input, cache read/write, reasoning/output tokens, retries, cloud egress), and does it clear the gross margin floor?
4. **Compression & Verified Value:** What **Verified Value (`VV/$` and `VV/1M tok`)** was delivered, and for `DomainCraft` CLI analyzers, what is `raw_bytes -> tokens_emitted` compression and `--detail` drill-down rate (`<= 40%` per `INV-DC-03`)?

### The 5-Rung Evidence & Unit-Economics Ladder

1. *Does this metric change a decision?* If not, cut the event and dashboard tile.
2. *Can we compute it deterministically at `$0.00/token`?* Push aggregation, SRM math, cohort joins, and drift checks into compiled/local code instead of LLM context windows.
3. *Is the denominator and cohort clean?* Replace cumulative vanity totals with time-bounded activation, retention cohorts, and median + IQR variance.
4. *Is the experiment powered and balanced?* Require pre-computed sample size, 95% confidence intervals, and passing SRM (`p >= 0.01`) before calling a lift.
5. *Otherwise:* commit the minimal typed schema, honest confidence bounds, gross margin floor, and `DomainCraft` compression baseline into `.measureup.json`.

### The 3 Non-Negotiable Gates

| Gate | What It Enforces | Pushback / Failure Trigger |
| :--- | :--- | :--- |
| **`Instrumented-Clean`** | Typed event taxonomy, schema version, idempotency keys, verified firing paths, and zero raw secrets/PII/CUI/PHI/PAN. | Unversioned events, silent drops, double-counted conversions, or sensitive fields in telemetry payloads. |
| **`Statistically-Honest`** | Pre-registered hypothesis, power/MDE sample floor, two-sided 95% CIs, SRM check (`p >= 0.01`), and cohort integrity. | Underpowered A/B "winners", early-peeking p-hacking, SRM imbalance, or vanity blended averages hiding churn. |
| **`Margin-Positive`** | Full LLM + cloud COGS accounting, gross margin floor enforcement, `VV/$` + `VV/1M tok` tracking, and `DomainCraft` compression/drill-down monitoring. | Negative-margin LLM/cloud loops, untracked retry storms, chatty tools exceeding `max_stdout_tokens`, or `--detail` drill-down rates `> 40%` (over-compression). |

---

## Specialized Skills (Target Build Layout)

| Skill | Branch & Focus |
| :--- | :--- |
| `measureup` | Core 4 Framing Questions, 5-Rung Evidence Ladder, and 3 Gates (`Instrumented-Clean · Statistically-Honest · Margin-Positive`) across `lite`, `full`, `paranoid`, and `off`. |
| `measureup-track` | **Branch 1 — Instrumentation & Taxonomy:** Event schema validation, idempotency, deduplication, PII/CUI/PHI/PAN hygiene, and broken-tracking audits. |
| `measureup-experiment` | **Branch 2 — Statistical Rigor & Cohorts:** Sample size/MDE power math, two-proportion z-test + 95% CIs, chi-square SRM detection, and retention cohort teardowns. |
| `measureup-economics` | **Branch 3 — Unit Economics, `VV` & Compression:** LLM + cloud COGS modeling, gross margin floor checks, `VV/$` & `VV/1M tok` attribution (`.ai-audit/` PRISM), and `DomainCraft` `ToolBroker` token-compression / `<= 40%` drill-down audits. |
| `measureup-report` | Emits canonical `[MEASUREUP-METRIC id=... gate=... margin=... vv_yield=... compression=...]` wire envelopes and `Crew Spark (✦)` `.crew/sparks.yaml` telemetry alerts. |
| `measureup-memory` | Manages 3-Tier Memory (`preferences`, `insights`, `learned-skills`, `dead-ends`) with `Pin · Edit · Forget · Reset`, Hard Compliance Compartment Wall, and Anti-Memory-Poisoning Gate. |

---

## Single-Owner Store (`.measureup.json`), 3-Tier Memory & Wire Protocol

Full specification lives in [`CREW_PROTOCOL.md`](CREW_PROTOCOL.md):

- **Single-Owner Store (`.measureup.json`):** Solely written by `MeasureUp` (`Delta Dana / Dave`), git-shared by default (`"shared": true`; toggle local-only via `/measureup share off`), strictly censored against secrets, URLs, hostnames, IPs, emails/PII, and local paths, with prompt digests capped at `<= 800` tokens.
- **Lock-Free Crew Intake (`.rainmaker-inbox.jsonl`):** Appends out-of-scope tracking bugs, PII leaks, SRM failures, negative-margin loops, and over-compression alerts for `RainMaker` (`Value Val`) to triage.
- **Canonical Wire Block (`[MEASUREUP-METRIC]`):**
  ```text
  [MEASUREUP-METRIC id=MU-01 gate=PASS margin=83.97% vv_yield=2.34/$ compression=99.99%]
  Instrumentation: checkout_completed v2 verified idempotent (key=order_id), zero PII/PAN fields.
  Experiment: EXP-01 passed SRM (p=0.861) and power (n=410/405 >= 384/arm); lift +18.4% (95% CI [+6.2%, +30.6%]).
  Economics & Compression: Gross margin 83.97% (floor 70.0%), VV/$ 2.34, finsec-recon 99.99% compression (15.0% drill-down <= 40%).
  ```
- **3-Tier Memory Contract:**
  - **Tier 1 (Agent-Local):** Bounded `preferences` (confidence + anti-rut decay), `insights` (`HYPERAGENT` causal tuples), `learned-skills` (human-editable Markdown playbooks), and `dead-ends` (`INV-15` failure hashes).
  - **Tier 2 (Team / Enclave):** Hard **Compliance Compartment Wall** preventing regulated (`CMMC`/`FinSec`/`HIPAA`) memories from ever bleeding into commercial teams or global memory.
  - **Tier 3 (Self-Improvement):** Deviation-driven injection (`<= 1,500–2,500` tok/turn), Training-Free GRPO passive scoring against verified outcomes, **Anti-Memory-Poisoning Gate (`Memory Write Authority`)** blocking untrusted payloads from mutating `preferences` or `learned-skills`, and human Memory Inspector (`Pin · Edit · Forget · Reset`).
- **Automation via Crew Spark (`✦`):** Integrates declaratively through `.crew/sparks.yaml` and `crew spark` for zero-token pre-filter telemetry sweeps (`time.scheduled`, `file.changed`, `agent.completed`, `universe.sync`), waking `Delta Dana / Dave` only on anomalies or threshold breaches.

---

## Multi-Harness Compatibility (8 Harnesses)

Once built by the Auto Run playbook, MeasureUp installs with zero external dependencies across all 8 Crew-compatible AI coding harnesses (`Claude Code`, `OpenAI Codex`, `GitHub Copilot CLI`, `Grok CLI`, `Antigravity CLI`, `Gemini CLI`, `Pi / Oh My Pi`, `OpenCode / Kilo Code`):

```bash
# 1-command cross-platform auto-installer & updater (built in Phase 5)
node scripts/install-all.js
node scripts/install-all.js --dry-run
```

Per-harness install commands:
- **Claude Code:** `claude plugin marketplace add openasocket/MeasureUp && claude plugin install measureup@measureup`
- **OpenAI Codex:** `codex plugin marketplace add openasocket/MeasureUp && codex plugin add measureup@measureup`
- **GitHub Copilot CLI:** `copilot plugin marketplace add openasocket/MeasureUp && copilot plugin install measureup@measureup`
- **Grok CLI:** `grok plugin install openasocket/MeasureUp --trust`
- **Antigravity CLI:** `agy plugin install https://github.com/openasocket/MeasureUp`
- **Gemini CLI:** `gemini extensions install https://github.com/openasocket/MeasureUp`

---

## Levels & Personas

Switch anytime with `/measureup`, `/delta`, `/dana`, `/dave`, `$measureup`, or `@measureup`:

| Level | Behavior | PreToolUse Guard |
| :--- | :--- | :--- |
| `lite` | Executes the request and calls out the skipped statistical, tracking, or margin check in one line. | Off |
| `full` *(default)* | Enforces all 4 Framing Questions, the 5-Rung Ladder, and the 3 Gates (`Instrumented-Clean · Statistically-Honest · Margin-Positive`). | Blocks hardcoded secrets, `.ai-audit/` tampering, uncensored/PII writes to `.measureup.json` or Crew stores, worker role mutations (`MEASUREUP_ROLE=worker`), and untrusted memory poisoning. |
| `paranoid` *(alias: `ultra`)* | Zero-tolerance experiment power, SRM, PII-hygiene, and hard gross-margin-floor scrutiny. | All `full` blocks + refuses marking underpowered/SRM-failing experiments `"winner"`, refuses approving below-floor margin entries, and blocks unsafe shell/TLS bypasses. |
| `off` | Disables MeasureUp rules for the active session. | Off |

Default persona is **Delta Dana** (`dana`); toggle anytime with `/measureup persona dave` or `/measureup persona dana`.
