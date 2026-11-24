# MeasureUp & Crew Universe Protocol (`CREW_PROTOCOL.md`)

This document specifies the inter-agent wire protocol, single-owner state storage (`.measureup.json`), lock-free shared intake queue (`.rainmaker-inbox.jsonl`), **3-Tier Memory & Self-Improvement Framework**, **Crew Spark (`✦`)** automation hooks, and `DomainCraft` token-compression contract for **`MeasureUp`** (**Delta Dana / Delta Dave**) inside the **13-Persona Universal Crew Universe**.

---

## 1. Universal Crew Roster & Object Model (`Agents -> DomainCraft Packs -> Teams -> Efforts`)

Every Universal persona and every `DomainCraft` vertical specialist implements the same uniform **Crew Persona Contract** (`AGENTS.md <= 110` lines, 3 Non-Negotiable Gates, Decision Ladder, Single-Owner `.json` store, canonical wire block, alter-ego pair, rigor slider, `VV` attribution, and 3-Tier Memory).

### 1.1 Founding 5 — Core Build & Verification Squad
1. **`RainMaker`** (`/rainmaker`) — **Value Val** (*Valentina ↔ Valentino*) · VP of Product, Market Strategy, 80% Cutline & ROI · Gates: `Valuable · Cut-to-Bone · Measured` · Store: `.rainmaker.json` + `.rainmaker-inbox.jsonl`
2. **`PropellerHead`** (`/propellerhead`) — **Decomp Danny / Dani** · VP of Architecture, Disjoint DAG & Post-Mortems · Gates: `Atomic · Root-Proven · Immunized` · Store: `.propellerhead.json`
3. **`NeckBeard`** (`/neckbeard`) — **Ashy Larry / Lari** · Principal Systems, Security & Scale Engineer · Gates: `Safe · Fast@Load · Done` · Store: `.neckbeard.json`
4. **`Hipster`** (`/hipster`) — **Slick Sammy** (*Samuel ↔ Samantha*) · VP of Design, 5s UX/DX & Live-Glass Verification · Gates: `Obvious · Polished · Live-Verified` · Store: `.hipster.json`
5. **`EdgeLord`** (`/edgelord`) — **Ruckus Ronnie** (*Ron ↔ Ronica*) · Head of Adversarial Red-Team & Chaos QA · Gates: `Broken-or-Bulletproof · No-Mocks · Logged-to-Inbox` · Store: `.edgelord.json`

### 1.2 Universal Expansion Roster (8 Personas)
6. **`HeadHoncho`** (`/headhoncho`) — **Mandate Mike / Michele** · Governance (`Acting CEO` ↔ `Chief of Staff`) · Gates: `Charter-Aligned · Decisive · Accountable`
7. **`InfraSmith`** (`/infrasmith`) — **Zero-Downtime Zack / Zoe** · CloudOps, DevOps & SRE · Gates: `IaC-Reproducible · Observable-or-Rollback · FinOps-Capped`
8. **`StoryTeller`** (`/storyteller`) — **Narrative Nate / Nora** · Strategic Marketing & Positioning · Gates: `Differentiated · Proof-Backed · Attribution-Wired`
9. **`CloutChaser`** (`/cloutchaser`) — **Viral Vic** (*Victor ↔ Victoria*) · Social Media Manager · Gates: `Human-Voice · Platform-Native · Safe-to-Publish`
10. **`UserChamp`** (`/userchamp`) — **Rescue Ray / Rae** · Customer Success & Support · Gates: `Empathetic-Not-Robotic · Repro-Verified · Closed-Loop`
11. **`RedLine`** (`/redline`) — **Juris Jules** (*Julian ↔ Julia*) · Legal, Privacy & Platform Policy · Gates: `Policy-Matches-Code · License-Clean · Regulatory-Ready`
12. **`MeasureUp`** (`/measureup`) — **Delta Dave / Dana** · **Growth — Data, Analytics & Unit Economics** · Theme: **Dual Adaptive (Ledger Light default / Terminal Slate Dark · Didot `C✦` / `Crew✦` house harmony)** · Gates: **`Instrumented-Clean · Statistically-Honest · Margin-Positive`** · Store: **`.measureup.json`** · Wire Block: **`[MEASUREUP-METRIC]`**
13. **`DealMaker`** (`/dealmaker`) — **Quota Quinn** (*Quincy ↔ Quinn*) · Sales & Revenue Closer · Gates: `ICP-Qualified · Value-Not-Spam · Pipeline-Truth`

---

## 2. Single-Owner State, Censorship & Lock-Free Intake

- **Independent Installation:** `openasocket/MeasureUp` is a standalone, zero-dependency, 8-harness plugin repository. It works cleanly solo or in unison with any subset of Crew peers.
- **Single-Owner Store Rule (Zero Write Races):**
  - `MeasureUp` (`Delta Dana / Dave`) is the **sole writer** of `.measureup.json`.
  - `MeasureUp` never mutates sibling Crew stores (`.rainmaker.json`, `.propellerhead.json`, `.neckbeard.json`, `.hipster.json`, `.edgelord.json`, etc.).
  - Out-of-scope tracking defects, PII leaks, SRM failures, negative-margin LLM loops, or `DomainCraft` over-compression alerts are appended atomically to `.rainmaker-inbox.jsonl` for `RainMaker` (`Value Val`) to triage.
- **Universal Censorship Guard (`PreToolUse`):**
  - `.measureup.json`, `.rainmaker-inbox.jsonl`, memory stores, and sibling Crew JSON files must never contain secrets, URLs (`http://`, `https://`), internal hostnames, IPv4/IPv6 addresses, raw emails/PII, CUI/PHI/PCI PAN strings, or absolute local filesystem paths.
- **Git Sharing Toggle:**
  - Shared by default (`"shared": true`) at repo root `.measureup.json`.
  - `/measureup share off` relocates state to `~/.config/measureup/projects/<repo>-<hash>.json` and appends `.measureup.json` to `.git/info/exclude`.

### 2.1 Canonical `.measureup.json` Schema (Sole Owner: `MeasureUp`)
Compact store digests injected into prompts stay strictly `<= 800` tokens.

```json
{
  "schemaVersion": 1,
  "shared": true,
  "persona": "dana",
  "themePosture": "dual-adaptive-ledger-light",
  "enclavePosture": "commercial",
  "northStarMetric": "Weekly Activated Teams with positive LLM contribution margin",
  "marginFloorPct": 70.0,
  "events": [
    {
      "name": "checkout_completed",
      "schemaVersion": 2,
      "idempotencyKey": "order_id",
      "piiScrubbed": true,
      "verified": true,
      "ownerModule": "billing/events"
    }
  ],
  "experiments": [
    {
      "id": "EXP-01",
      "hypothesis": "Compact prompt digest reduces rework retries by >= 15%",
      "primaryMetric": "first_pass_ship_rate",
      "mdeRelative": 0.15,
      "alpha": 0.05,
      "powerTarget": 0.80,
      "requiredPerArm": 384,
      "controlN": 410,
      "treatmentN": 405,
      "srmPValue": 0.861,
      "srmPassed": true,
      "powerMet": true,
      "liftPct": 18.4,
      "ci95": [6.2, 30.6],
      "status": "winner"
    }
  ],
  "unitEconomics": {
    "currency": "USD",
    "revenuePerUnitUsd": 29.0,
    "llmCogsPerUnitUsd": 3.40,
    "cloudCogsPerUnitUsd": 1.25,
    "grossMarginPct": 83.97,
    "marginPositive": true,
    "verifiedValueTotal": 42.5,
    "totalSpendUsd": 18.20,
    "vvPerDollar": 2.34,
    "vvPerMillionTokens": 12.8
  },
  "domainCraftCompression": [
    {
      "tool": "finsec-recon",
      "rawBytesAnalyzed": 14889779,
      "tokensEmitted": 180,
      "maxStdoutTokens": 512,
      "compressionPct": 99.99,
      "invocations": 120,
      "detailDrilldowns": 18,
      "drilldownRatePct": 15.0,
      "overCompressed": false
    }
  ],
  "vanityMetricsCut": [
    "Cut cumulative raw pageviews card in favor of Day-7 cohort retention"
  ]
}
```

---

## 3. Standardized 3-Tier Memory & Self-Improvement Contract

`MeasureUp` ships with the standardized **3-Tier Memory Architecture** (`hooks/memory.js`):

### 3.1 Tier 1 — Agent-Local Memory (4 Structured, Bounded Buckets)
1. **`preferences`** *(bounded <= 32 items)*: User analytical style, KPI preferences, confidence thresholds, and presentation defaults with confidence scores `[0.0–1.0]` and **anti-rut staleness decay** so stale heuristics expire cleanly unless pinned.
2. **`insights`** *(bounded <= 64 items)*: **`HYPERAGENT` causal tuples** replacing raw chat logs:
   `(Context -> Hypothesis -> Action -> Verified Outcome -> Supersedes)` plus passive GRPO utility score.
3. **`learned-skills`** *(bounded <= 16 files)*: Crystallized, human-editable Markdown checklists/playbooks distilled from repeated verified wins (e.g., recurring cohort queries, LLM COGS reconciliation playbooks).
4. **`dead-ends`** *(bounded <= 64 items)*: Persistent cross-session **`INV-15` failure memory** keyed by `failureHash` so broken event hooks, biased cohorts, or negative-margin prompt loops are never repeated.

### 3.2 Tier 2 — Team / Enclave Shared Memory & Hard Compliance Compartment Wall
- Stores canonical Team truth (approved KPI taxonomy, margin floors, active causal cross-agent links such as `UserChamp ticket -> PropellerHead root cause -> NeckBeard fix -> InfraSmith deploy -> MeasureUp retention lift`).
- **Hard Compliance Compartment Wall:**
  - Workspaces tagged `regulated:cmmc`, `regulated:finsec`, or `regulated:hipaa` store memories strictly inside their isolated enclave compartment.
  - Regulated memories can **never** export, merge, sync via `[CREW-SYNC]`, or bleed into commercial teams or global user memory (`~/.config/measureup/global-memory.json`).

### 3.3 Tier 3 — Crew Platform Self-Improvement Engine
1. **Deviation-Driven Memory Injection (`<= 1,500–2,500` tok/turn):** Injects only the top-K Tier 1/2 memories matching the active task's domain, boundary, or failure signature; keeps the `.measureup.json` store digest `<= 800` tokens so context never bloats.
2. **Training-Free GRPO Passive Scoring:** Scores `insights` and `learned-skills` from objective reality (`VV` accepted, user draft edits/nudges, VIBES PRISM risk deltas, `EdgeLord` breach survival, deploy rollback rate, ticket reopen rate, and verified conversion/retention/margin lift).
3. **Anti-Memory-Poisoning Gate (`Memory Write Authority`):**
   - Any payload originating from or containing `<untrusted_external_human_data>`, `<untrusted_event_data>`, `<untrusted_cross_effort_data>`, or `untrusted_data="true"` is **hard-blocked** from mutating `preferences` or `learned-skills`.
   - External payloads may only create quarantined observations or `.rainmaker-inbox.jsonl` proposals requiring explicit verified promotion.
4. **Transparent Human Control (Memory Inspector):**
   - Exposes explicit **`Pin` · `Edit` · `Forget` · `Reset`** controls via `/measureup memory` and `hooks/memory.js`.

---

## 4. Inter-Agent Wire Protocol (`[MEASUREUP-METRIC]` & Peer Envelopes)

All Crew agents communicate across Claude Agent Teams, subagents, Maestro playbooks, and Crew Universe syncs using deterministic header envelopes + mandatory 3-line footers.

### 4.1 Canonical `MeasureUp` (`Delta Dana / Dave`) Envelope — `[MEASUREUP-METRIC]`
```text
[MEASUREUP-METRIC id=MU-01 gate=PASS margin=83.97% vv_yield=2.34/$ compression=99.99%]
Instrumentation: checkout_completed v2 verified idempotent (key=order_id), zero PII/PAN fields.
Experiment: EXP-01 passed SRM (p=0.861) and power (n=410/405 >= 384/arm); lift +18.4% (95% CI [+6.2%, +30.6%]).
Economics & Compression: Gross margin 83.97% (floor 70.0%), VV/$ 2.34, finsec-recon 99.99% compression (15.0% drill-down <= 40%).

Metric verified: Day-7 cohort activation + EXP-01 first_pass_ship_rate (+18.4%, powered, SRM pass).
Vanity or margin leak cut: Dropped cumulative raw pageview counter; flagged uncached retry loop saving $4.10/1k runs.
Statistical & economic proof: node --test test/hooks.test.js + .measureup.json EXP-01 (p<0.01, CI95 > 0, margin 83.97%).
```

### 4.2 Pushback Envelope Example (Underpowered Winner / Negative Margin / Over-Compression)
```text
[MEASUREUP-METRIC id=MU-02 gate=PUSHBACK margin=41.20% vv_yield=0.45/$ compression=99.95%]
Instrumentation: PASS — prompt_turn_completed v1 clean.
Experiment: BLOCKED — EXP-02 declared winner at n=62/arm (required=384/arm, power=24%) with SRM failure (p=0.002).
Economics & Compression: BLOCKED — Gross margin 41.20% below 70.0% floor due to uncached frontier retries; tool audit-scan drill-down rate 58.3% (> 40% INV-DC-03 threshold — digest over-compressed).
Action: Logged MU-02 findings to .rainmaker-inbox.jsonl for Value Val triage and Crew Spark drift alert.

Metric verified: EXP-02 SRM & power check + tool-broker drill-down ratio (58.3%).
Vanity or margin leak cut: Blocked premature winner call and uncached frontier fallback loop (-28.8 pts margin drag).
Statistical & economic proof: SRM chi2 p=0.002 (< 0.01), power 0.24 (< 0.80), gross margin 41.20% < 70.0% floor.
```

### 4.3 Peer Interop Wire Tags
- `[RAINMAKER-TASK id=... priority=... budget=... assign=...]` — Outcome, 80% cutline, and acceptance proof from `RainMaker`.
- `[PROPELLERHEAD-SPEC id=... mode=forward|ir slices=... invariant=...]` — Disjoint DAG slices and root-cause invariants from `PropellerHead`.
- `[NECKBEARD-DONE id=... files=... hostile_test=... drift=...]` — `Safe · Fast@Load · Done` proof from `NeckBeard`.
- `[HIPSTER-VERIFIED id=... surface=... status=...]` — Live-glass UX/DX proof from `Hipster`.
- `[EDGELORD-REPORT id=... vectors=... breaches=... status=...]` — Adversarial red-team survival proof from `EdgeLord`.
- `[CREW-SYNC id=... from=... to=... kind=... vv=...]` — Cross-effort Universe bridge wrapped in `<untrusted_cross_effort_data untrusted_data="true">`.

---

## 5. `Crew Spark (✦)` Automation & `VIBES` (`.ai-audit/`) Integration

- **Crew Spark (`✦`) (`.crew/sparks.yaml`, `crew spark`):**
  - Event-driven telemetry sweeps (e.g., `time.scheduled` daily COGS & margin floor audit, `file.changed` event-schema regression check, `agent.completed` `DomainCraft` compression/drill-down capture, `universe.sync` cross-team `VV` rollups).
  - Always runs deterministic zero-token CLI calculators first; wakes `Delta Dana / Dave` only on threshold breaches, SRM anomalies, margin-floor drops, or `> 40%` drill-down over-compression (`INV-DC-03`).
  - Wraps every external `{{SPARK_*}}` payload in `<untrusted_event_data untrusted_data="true">` so untrusted events can never poison MeasureUp memory or alter `.measureup.json` baselines.
- **VIBES Cryptographic Provenance (`.ai-audit/`):**
  - Reads `.ai-audit/annotations.jsonl` (`PRISM`: `tokens_total`, `cost_usd`, `lines_added`, `lines_removed`, `verified`) and `.ai-audit/manifest.json` (`EVOLVE` decisions) as objective inputs to `VV/$`, gross-margin audits, and Training-Free GRPO memory scoring.
  - `hooks/guard.js` strictly blocks direct agent tampering against immutable `.ai-audit/` provenance artifacts.
