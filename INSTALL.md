# Install MeasureUp

MeasureUp (**Delta Dana / Delta Dave**) installs across all 9 Crew-compatible AI coding harnesses with zero external runtime dependencies and registers its drop-in persona descriptor in the unified Crew registry.

Not using one of the 9 harnesses below? Most agents read [`AGENTS.md`](AGENTS.md): copy it into your project root, or point your agent at [`skills/measureup/SKILL.md`](skills/measureup/SKILL.md).

## Prerequisites

- **Node.js `>= 18`** (zero external runtime or dev dependencies; standard built-ins only)
- **Operating Systems:** macOS, Linux, and Windows
- Ensure `node` is on your non-interactive shell `PATH` so Claude Code, Cursor, and Pi/OpenCode lifecycle hooks execute cleanly

## One-Command Cross-Platform Multi-Harness Installer

Auto-detects installed harnesses on your machine, syncs the current MeasureUp release without clobbering sibling Crew plugins, prunes superseded cache versions, and registers MeasureUp in `$CREW_CONFIG_DIR/registry/`:

```bash
node scripts/install-all.js
# or:
npm run sync
# or (via package.json bin alias):
measureup-sync
```

### Installer CLI Flags

| Flag | Description |
| :--- | :--- |
| `--dry-run` | Inspect detected harnesses, registry paths, and planned actions without mutating disk. |
| `--json` | Emit machine-readable JSON output for automation and CI smoke checks. |
| `--pull` | Opt-in fast-forward update (`git pull --ff-only`) before syncing; runs only on a clean `main` branch with an `origin` remote. |
| `--no-pull` | Explicitly skip `git pull` and remote harness CLI pull/install commands, syncing the local checkout only. |
| `--no-hooks` | Managed standby install (also via `CREW_MANAGED_INSTALL=1`): syncs plugin caches and manifests while skipping eager per-persona hook wiring (`enabledPlugins["measureup@measureup"] = false` on Claude Code; omits standalone `hooks/cursor-adapter.js` entries on Cursor). |
| `--harness <id[,id...]>` | Limit sync to specific harness(es). Accepts comma-separated IDs and/or repeated flags (alias: `--harnesses`). Valid IDs: `claude`, `codex`, `copilot`, `grok`, `antigravity`, `gemini`, `pi`, `opencode`, `cursor`. Unselected harnesses are left completely untouched; invalid or empty values fail closed with exit code `1`. |
| `--mirror-skills` | Opt back in to mirroring standalone skill copies under `~/.<harness>/skills/measureup*` on the 5 plugin-native harnesses (`claude`, `codex`, `grok`, `antigravity`, `cursor`). By default, those harnesses **prune** duplicate standalone `measureup*` skill folders so slash commands and skills are not listed twice. |
| `--antigravity-mode=<skills\|agents>` | Set Antigravity billing posture (`skills` = default `1x` quota mode; `agents` = reversible `4x` custom-agent rollback). Requires `=` syntax and accepts aliases (`skills`/`skill`/`1x`/`off`/`disabled`/`false`/`0` or `agents`/`agent`/`custom`/`4x`/`on`/`enabled`/`true`/`1`). Overrides `CREW_ANTIGRAVITY_MODE`. |
| `--antigravity-skills` | Shorthand for `--antigravity-mode=skills` (default `1x` quota mode). Moves installed `agents/` to `agents.disabled/`, updates installed `plugin.json` / `.cursor-plugin/plugin.json` so no dangling `"agents"` entry remains, and writes a fenced rule block in `~/.gemini/GEMINI.md`. |
| `--antigravity-agents` | Shorthand for `--antigravity-mode=agents` (reversible `4x` rollback). Restores `agents.disabled/` back to `agents/`, restores manifest `"agents"` references, and removes the fenced rule block from `~/.gemini/GEMINI.md`. |
| `--sloptimize[=auto\|enabled\|disabled]` / `--no-sloptimize` | Persist SlopTimize (`st`) token-savings policy to `$XDG_CONFIG_HOME/measureup/config.json` (default `~/.config/measureup/config.json`). |
| `--graph-nav[=auto\|enabled\|disabled]` / `--no-graph-nav` | Persist CrewGraph (`crew-graph`) graph-navigation policy to `$XDG_CONFIG_HOME/measureup/config.json` (default `~/.config/measureup/config.json`). |
| `-h`, `--help` | Print installer usage and exit. |

Examples:

```bash
# Preview all detected harnesses without writing files
node scripts/install-all.js --dry-run

# Sync only Claude Code and Cursor
node scripts/install-all.js --harness claude,cursor

# Opt in to git pull --ff-only on clean main before syncing
node scripts/install-all.js --pull

# Revert Antigravity to native custom plugin agents (4x quota)
node scripts/install-all.js --harness antigravity --antigravity-agents

# Keep standalone mirrored skills alongside plugin-native skills
node scripts/install-all.js --mirror-skills
```

### Default Standalone-Skill Pruning vs. `--mirror-skills`

Plugin-native harnesses load MeasureUp's 6 skills directly from the installed plugin directory (`skills/measureup*`). Keeping separate copies in standalone skill directories causes duplicate slash commands and cluttered skill pickers. By default, `scripts/install-all.js` prunes stale standalone `measureup*` skill directories across the **5 plugin-native harnesses** — `claude` (`~/.claude/skills/`), `codex` (`~/.codex/skills/`), `grok` (`~/.grok/skills/`), `antigravity` (`~/.gemini/skills/`), and `cursor` (`~/.cursor/skills/`) — while leaving sibling personas untouched. Pass `--mirror-skills` if your workflow explicitly depends on standalone skill mirrors.

### Antigravity `1x` Skills Mode vs. `4x` Agents Mode

Antigravity applies a 4x quota billing multiplier when invoking custom plugin subagents. To protect quota by default, MeasureUp installs on Antigravity in `skills` (`1x`) mode:

1. Moves installed `~/.gemini/config/plugins/measureup/agents/` to `agents.disabled/`.
2. Updates installed `plugin.json` (and `.cursor-plugin/plugin.json` when present) so no dangling `"agents"` reference remains.
3. Writes an idempotent fenced rule block (`<!-- crew-antigravity-1x:start -->` ... `<!-- crew-antigravity-1x:end -->`) in `~/.gemini/GEMINI.md`.

To roll back to native custom plugin agents (`4x`), run `node scripts/install-all.js --harness antigravity --antigravity-agents` or set `CREW_ANTIGRAVITY_MODE=agents`.

## 9-Harness & Crew Registry Matrix

| # | Target | Installed Destinations | Key Manifests / Files |
| :-: | :--- | :--- | :--- |
| 1 | **Claude Code** (`claude`) | `~/.claude/plugins/`, `~/.claude/settings.json` | `.claude-plugin/plugin.json`, `hooks/claude-hooks.json` |
| 2 | **OpenAI Codex** (`codex`) | `~/.codex/plugins/`, `~/.codex/config.toml` | `.codex-plugin/plugin.json`, `skills/*/agents/openai.yaml` |
| 3 | **GitHub Copilot CLI** (`copilot`) | `~/.copilot/installed-plugins/` (CLI-managed) + `~/.copilot/plugins/measureup/` (local sync) | `.github/plugin/plugin.json`, `.github/copilot-instructions.md` |
| 4 | **Grok CLI** (`grok`) | `~/.grok/installed-plugins/`, `~/.grok/config.toml` (`[plugins].enabled`) | `.grok-plugin/marketplace.json` |
| 5 | **Antigravity CLI** (`antigravity`) | `~/.gemini/config/plugins/measureup/`, `~/.gemini/GEMINI.md` | `plugin.json` (`1x` skills mode default) |
| 6 | **Gemini CLI** (`gemini`) | `~/.gemini/extensions/measureup/` | `gemini-extension.json` (`contextFileName: "AGENTS.md"`) |
| 7 | **Pi / Oh My Pi** (`pi`) | `~/.pi/agent/extensions/measureup/`, `~/.omp/agent/extensions/measureup/` | `package.json` (`"pi"` entry), `pi-extension/index.js` |
| 8 | **OpenCode / Kilo Code** (`opencode`) | `~/.config/opencode/measureup/` + `~/.config/opencode/plugins/measureup.mjs` (ESM re-export shim) | `.opencode/plugins/measureup.mjs` |
| 9 | **Cursor** (`cursor`) | `~/.cursor/plugins/measureup/`, `~/.cursor/rules/measureup.mdc`, `~/.cursor/agents/`, `~/.cursor/hooks.json` | `.cursor-plugin/plugin.json`, `rules/measureup.mdc`, `hooks/cursor-adapter.js` |
| 10 | **Crew Registry** | `$CREW_CONFIG_DIR/registry/personas/measureup.json`, `$CREW_CONFIG_DIR/registry/presence.jsonl` | [`crew-persona.json`](crew-persona.json) (`installerTargets` & `tooling` validated and stripped for Rust `#[serde(deny_unknown_fields)]`; `<4096B` LF-only JSONL presence log) |

## Per-Harness Install Notes

### 1. Claude Code

```bash
claude plugin marketplace add openasocket/MeasureUp
claude plugin install measureup@measureup
# or: node scripts/install-all.js --harness claude
```

Loads [`.claude-plugin/plugin.json`](.claude-plugin/plugin.json) and [`hooks/claude-hooks.json`](hooks/claude-hooks.json) for `SessionStart`, `SubagentStart`, `UserPromptSubmit`, and `PreToolUse` enforcement, and enables `measureup@measureup` in `~/.claude/settings.json` (or `false` under `--no-hooks` / `CREW_MANAGED_INSTALL=1`). When `CLAUDE_CONFIG_DIR` is unset, `scripts/install-all.js` automatically discovers and syncs all valid non-symlink sibling `~/.claude-*` profiles alongside `~/.claude`, links `@~/.claude/CLAUDE.md` on secondary profiles (opt-out via `CREW_CLAUDE_NO_IMPORT=1`) while stripping duplicate managed Crew blocks to prevent double token burn, and prunes superseded cache versions under each profile's `plugins/cache/measureup/`. When `CLAUDE_CONFIG_DIR` is explicitly set, only that profile root is synced.

### 2. OpenAI Codex

```bash
codex plugin marketplace add openasocket/MeasureUp
codex plugin add measureup@measureup
# or: node scripts/install-all.js --harness codex
```

Syncs [`.codex-plugin/plugin.json`](.codex-plugin/plugin.json) and all 6 skills (`skills/*/agents/openai.yaml`) into `~/.codex/plugins/` and updates `~/.codex/config.toml` (`[marketplaces.measureup]` and `[plugins."measureup@measureup"]`) while preserving sibling entries. Also runs safe legacy `features.multi_agent` migration via Codex `app-server` ([`scripts/codex-config.js`](scripts/codex-config.js)) when needed.

### 3. GitHub Copilot CLI

```bash
copilot plugin marketplace add openasocket/MeasureUp
copilot plugin install measureup@measureup
# or: node scripts/install-all.js --harness copilot
```

Loads [`.github/plugin/plugin.json`](.github/plugin/plugin.json) via Copilot CLI-managed `~/.copilot/installed-plugins/` plus local sync into `~/.copilot/plugins/measureup/`, registering all 6 skills alongside [`AGENTS.md`](AGENTS.md) and [`.github/copilot-instructions.md`](.github/copilot-instructions.md).

### 4. Grok CLI

```bash
grok plugin install openasocket/MeasureUp --trust
# or: node scripts/install-all.js --harness grok
```

Syncs [`.grok-plugin/marketplace.json`](.grok-plugin/marketplace.json) into `~/.grok/installed-plugins` and idempotently merges `"measureup"` into `[plugins].enabled` in `~/.grok/config.toml` without clobbering sibling plugins or other TOML tables.

### 5. Antigravity CLI

```bash
agy plugin install https://github.com/openasocket/MeasureUp
# or: node scripts/install-all.js --harness antigravity
```

Installs MeasureUp into `~/.gemini/config/plugins/measureup/` using root [`plugin.json`](plugin.json), applies `1x` skills mode by default (`agents/` -> `agents.disabled/` plus fenced `~/.gemini/GEMINI.md` rule), and supports reversible `--antigravity-agents` rollback.

### 6. Gemini CLI

```bash
gemini extensions install https://github.com/openasocket/MeasureUp
# or: node scripts/install-all.js --harness gemini
```

Installs into `~/.gemini/extensions/measureup/` using [`gemini-extension.json`](gemini-extension.json), which sets `contextFileName` to [`AGENTS.md`](AGENTS.md) and discovers all 6 skills under `skills/`.

### 7. Pi (`pi`) & Oh My Pi (`omp`)

```bash
pi install .
# or: node scripts/install-all.js --harness pi
```

Installs [`pi-extension/index.js`](pi-extension/index.js) via the `"pi"` entry in [`package.json`](package.json) into `~/.pi/agent/extensions/measureup/` (and `~/.omp/agent/extensions/measureup/` when Oh My Pi is present), registering MeasureUp commands and live turn context.

### 8. OpenCode & Kilo Code

```bash
node scripts/install-all.js --harness opencode
```

Copies the filtered MeasureUp bundle into `~/.config/opencode/measureup/` and atomically writes an ESM re-export shim (`export * from '../measureup/.opencode/plugins/measureup.mjs'`) as a regular file (not a symlink) at `~/.config/opencode/plugins/measureup.mjs`, so OpenCode and Kilo Code inject the active ruleset and register all 6 skills.

### 9. Cursor

```bash
node scripts/install-all.js --harness cursor
```

Copies the MeasureUp plugin bundle (including `skills/` and `lib/fs-safe.js`) into `~/.cursor/plugins/measureup/`, installs the lazy MDC rule [`rules/measureup.mdc`](rules/measureup.mdc) into `~/.cursor/rules/measureup.mdc`, copies subagents into `~/.cursor/agents/`, idempotently merges `sessionStart`, `subagentStart`, `beforeSubmitPrompt`, and `preToolUse` entries into `~/.cursor/hooks.json` via `hooks/cursor-adapter.js` without touching sibling personas or user hooks, and prunes stale standalone `~/.cursor/skills/measureup*` copies by default unless `--mirror-skills` is passed.

### 10. Crew Registry Drop-In Presence & `"tooling"` Discovery

Every non-dry-run install syncs `engine/`, `connectors/`, and `hooks/` (including [`hooks/tooling.js`](hooks/tooling.js)) alongside MeasureUp's skills and rules, validates optional repo-relative `"tooling"` metadata in [`crew-persona.json`](crew-persona.json) (rejecting absolute paths, `..` traversal, symlinks, or missing repo targets), atomically writes MeasureUp's descriptor to `$CREW_CONFIG_DIR/registry/personas/measureup.json` (stripping both `installerTargets` and `tooling` so Rust's `#[serde(deny_unknown_fields)]` parses it cleanly while repo [`crew-persona.json`](crew-persona.json) retains discovery metadata), and appends one sanitized, `< 4096`-byte LF-only JSONL presence event to `$CREW_CONFIG_DIR/registry/presence.jsonl`.

## Local Deterministic Engines, Optional CLI Tools & Offline Datasets

MeasureUp's core Node.js engines run with zero external npm dependencies (`<= 8 KiB` scrubbed JSON stdout; full CSV/JSON tables written to `.local/` or a contained `--out` path via `O_NOFOLLOW`):

- **[`engine/stats-margin.js`](engine/stats-margin.js):** `power-srm` (sample size, 95% CI, chi-square SRM `p >= 0.01`, O'Brien-Fleming `--looks <k>/<K>`, Crew Foundry `ab_power_srm_calc` WASM bridge with `--local-only` JS fallback), `cuped` (paired variance reduction), `cohort` (Day-1/7/30 retention + median/IQR via local DuckDB `-readonly` or `--pure-js` fallback), `cogs` (full LLM + cloud waterfall, cache-write/retry bleed, `$0.00` local control-plane, read-only `.ai-audit/` & Crew SQLite ledger), and `bench-audit` (3-arm paired `crew-bench`, `INV-LLM-07` churn, `DomainCraft` compression / `INV-DC-03`, and `--spark-delta` `NO_CHANGE` filter).
- **[`engine/track-audit.js`](engine/track-audit.js):** `scan-code <path>` and `audit-events <jsonl>` for Gate 1 (`Instrumented-Clean`) Typed Event Contract checks, silent-drop empty `catch {}` / React `useEffect` double-fire detection, and non-overridable `HARD_BLOCK` PII/CUI/PHI/PAN/secret leak auditing with redacted `< 4096B` `.rainmaker-inbox.jsonl` `P0-MUST-FIX` proposals (`--emit-inbox`).

### Optional Local Analytics CLI Installer (`scripts/install-tools.js`)

MeasureUp **never** auto-installs external binaries. Invoke [`scripts/install-tools.js`](scripts/install-tools.js) explicitly to check or install optional local analytics CLIs across macOS, Linux, and Windows (`shell: false` everywhere, zero `curl | sh` / `wget | sh`, scrubbed loader/shell env vars, `<= 8 KiB` JSON stdout):

```bash
# Inspect installed vs. missing tools (no disk mutation)
node scripts/install-tools.js --check --json
# or: npm run check:tools

# Preview exact install plan across all categories
node scripts/install-tools.js --dry-run --category all --json

# Install core local analytics CLIs (duckdb, jq)
node scripts/install-tools.js --category core

# Install isolated Python stats stack (uv, scipy, statsmodels) without sudo
node scripts/install-tools.js --category python-stats --no-sudo

# Install standalone 25-language code-graph binary (openasocket/crew-graph; defers to crew-flashmob if installed)
node scripts/install-tools.js --category graph

# Target specific tool IDs
node scripts/install-tools.js --tools duckdb,jq,crew-graph
```

| Flag | Description |
| :--- | :--- |
| `--check`, `--list` | Report installed vs. missing tool status without installing. |
| `--dry-run` | Preview the exact OS install plan without mutating disk. |
| `--category <csv>` | Filter tool catalog by category: `core` (`duckdb`, `jq`), `python-stats` (`uv`, `scipy`, `statsmodels` in an isolated `uv` venv), `graph` (`crew-graph` from `https://github.com/openasocket/crew-graph` via SHA-256-verified prebuilt release or `cargo` fallback), or `all`. |
| `--tools <csv>` | Select specific tool IDs (`duckdb`, `jq`, `uv`, `scipy`, `statsmodels`, `crew-graph`). |
| `--platform <darwin\|linux\|win32>` | Override OS target for inspection or `--dry-run` planning. |
| `--arch <arm64\|x64>` | Override CPU architecture for `crew-graph` prebuilt release inspection or `--dry-run` planning. |
| `--no-sudo` | Skip Linux root package managers and restrict to user-space installers only. |
| `--fail-fast` | Abort immediately on the first failed tool installation. |
| `--json` | Emit compact machine-readable JSON summary (`<= 8 KiB`). |

### Offline Pricing Datasets & `--enclave` Behavior

[`engine/pricing-store.js`](engine/pricing-store.js) loads offline multi-provider LLM and cloud pricing from `$CREW_CONFIG_DIR/datasets/litellm-model-pricing/` and `$CREW_CONFIG_DIR/datasets/cloud-pricing/` with fail-closed SHA-256 verification and `O_NOFOLLOW` containment (falling back to compact built-in catalogs when offline before sync):

```bash
# Populate offline pricing datasets while online (optional)
crew datasets sync --dataset litellm-model-pricing
crew datasets sync --dataset cloud-pricing
```

- **Enclave isolation (`--enclave`):** For `CMMC`, `FinSec`, and `HIPAA` workspaces, passing `--enclave` to `engine/stats-margin.js` or `connectors/mcp-templates.js` forbids outbound network I/O, blocks DuckDB `INSTALL`/`LOAD`/writable `ATTACH`/HTTP/S3 URIs, forwards `--enclave` to read-only local `crew datasets query` calls, and fails closed on all external MCP connectors.

### Read-Only MCP Connector Templates (`connectors/templates/`)

Declarative read-only analytics and billing templates live in [`connectors/templates/`](connectors/templates/) and are validated locally via [`connectors/mcp-templates.js`](connectors/mcp-templates.js) (`npm run connectors:validate`):

| Template | File | Required Env Vars (`INV-16` Env-Var-Only Auth) |
| :--- | :--- | :--- |
| **PostHog** | [`connectors/templates/posthog.json`](connectors/templates/posthog.json) | `POSTHOG_API_KEY`, `POSTHOG_PROJECT_ID` |
| **Amplitude** | [`connectors/templates/amplitude.json`](connectors/templates/amplitude.json) | `AMPLITUDE_API_KEY`, `AMPLITUDE_SECRET_KEY` |
| **Mixpanel** | [`connectors/templates/mixpanel.json`](connectors/templates/mixpanel.json) | `MIXPANEL_SERVICE_ACCOUNT_USER`, `MIXPANEL_SERVICE_ACCOUNT_SECRET`, `MIXPANEL_PROJECT_ID` |
| **Stripe Billing** | [`connectors/templates/stripe-billing.json`](connectors/templates/stripe-billing.json) | `STRIPE_READONLY_KEY` |
| **Postgres / BigQuery** | [`connectors/templates/sql-warehouse.json`](connectors/templates/sql-warehouse.json) | `POSTGRES_READONLY_DSN`, `BIGQUERY_PROJECT_ID`, `GOOGLE_APPLICATION_CREDENTIALS` |

Every template enforces `readOnly: true`, `enclaveAllowed: false`, `maxRows <= 500`, `maxResponseBytes <= 8192`, `INV-16` env-var-only credentials (never embedded in JSON or committed to git), and `<untrusted_external_human_data>` payload fencing. Validate templates or read-only SQL queries before execution:

```bash
node connectors/mcp-templates.js --list --json
node connectors/mcp-templates.js --validate stripe-billing --json
node connectors/mcp-templates.js --check-sql "SELECT cohort_day, COUNT(*) FROM events GROUP BY 1 LIMIT 100" --json
```

### Tooling Policy Parity (`hooks/tooling.js`)

[`hooks/tooling.js`](hooks/tooling.js) provides shared tri-state (`auto | enabled | disabled`) policy resolution for SlopTimize (`st`) and CrewGraph (`crew-graph`, with read-only legacy `.propellerhead-graph/graph.json` and `rustygraphify-out/graph.json` fallbacks), Option A solo-to-CrewFlashMob graph ownership deferral via `$CREW_CONFIG_DIR/graph-owner.json`, bounded `O_NOFOLLOW` prompt lazy-loading (`sloptimize.md`, `graph-navigation.md`), PATH binary validation, and `$XDG_CONFIG_HOME/measureup/config.json` persistence — while guaranteeing `0`-byte hook output during standalone standby sessions.

## Activation & Standby Behavior

In standalone sessions, MeasureUp starts in **silent standby** (zero context bytes injected on `SessionStart`, zero interference on ordinary prompts) until activated:

- **One-shot task:** `/measureup <prompt>` (or `/delta <prompt>`, `/dana <prompt>`, `/dave <prompt>`) — activates MeasureUp and its `PreToolUse` guard for that turn only, then returns to standby on the next ordinary prompt.
- **Session enable / disable:** `/measureup on` | `/measureup off` | `/measureup lite|full|paranoid|ultra` | `/measureup status`.
- **Whole-Crew toggle:** `/crew on` | `/crew off` | `/crew status` — enables relevance-gated lazy hydration across all installed Crew personas.
- **Persona & store controls:** `/measureup persona dana|dave` (or `/dana`, `/dave`), `/measureup share on|off`, `/measureup-track`, `/measureup-experiment`, `/measureup-economics`, `/measureup-report`, `/measureup-memory`.

## Environment Variables

| Variable | Default | Purpose |
| :--- | :--- | :--- |
| `MEASUREUP_LEVEL` | `full` *(when active)* | Explicit session level override (`lite`, `full`, `paranoid` / `ultra`, `off`). Non-`off` values also auto-activate MeasureUp. |
| `MEASUREUP_PERSONA` | `dana` | Default alter ego (`dana` for Delta Dana, `dave` for Delta Dave). |
| `MEASUREUP_AUTO_ACTIVATE` | `0` | Set to `1` to opt out of silent standby and activate MeasureUp automatically on `SessionStart`. |
| `MEASUREUP_GUARD` | `1` | Set to `0` to disable the `PreToolUse` security, ownership, PII, and memory-poisoning guard. |
| `MEASUREUP_GATEKEEPER` | `0` | Set to `1` to enforce `paranoid`-level experiment power, SRM, and margin-floor blocks even at `full`. |
| `MEASUREUP_SUBAGENTS` | `1` | Set to `0` to disable forwarding MeasureUp rules and bounded memory to spawned subagents. |
| `MEASUREUP_ROLE` | unset | Set to `worker` for read-only worker subagents that are blocked from mutating `.measureup.json`. |
| `MEASUREUP_ALLOW_PEER_WRITE` | unset | Set to `1` only for trusted multi-agent orchestrators permitted to bypass sibling Crew store write blocks. |
| `MEASUREUP_CONTEXT_CHARS` | `3000` | Maximum character ceiling (`>= 256`, `<= ~800` tokens default) for compact `.measureup.json` store digest injection. |
| `MEASUREUP_STATE_DIR` | OS temp per-UID dir | Override per-session state directory for hooks. |
| `CREW_CONFIG_DIR` | `~/.config/crew` | Unified Crew root for `registry/`, 3-tier `memory/`, and compliance `enclaves/`. |
| `CREW_HARNESS` | auto-detected | Explicit runtime harness identifier override (`claude`, `codex`, `copilot`, `grok`, `antigravity`, `gemini`, `pi`, `opencode`, `cursor`, `crew`). |
| `CREW_SESSION_STATE_DIR` | `$CREW_CONFIG_DIR/session-state` or OS temp | Override shared Crew standby/activation session-state directory. |
| `CREW_ANTIGRAVITY_MODE` | `skills` | Antigravity quota mode (`skills` = `1x` default, `agents` = `4x` custom plugin agents). |
| `CREW_ACTIVE_PERSONA` / `CREW_SOLO_PERSONA` | unset | Activate only the named persona when launched via Crew Studio or an orchestrator. |
| `CREW_ENABLED` / `CREW_EAGER_LOAD` | `0` | Set `CREW_ENABLED=1` for relevance-gated Crew mode on startup, or `CREW_EAGER_LOAD=1` for upfront loading. |
| `CREW_SLOPTIMIZE_MODE` | `auto` | Tri-state SlopTimize (`st`) policy (`auto`, `enabled`, `disabled`). |
| `CREW_SLOPTIMIZE_PROMPT` | unset | Path to lazy-loaded `sloptimize.md` prompt instructions when SlopTimize is active. |
| `CREW_GRAPH_NAVIGATION_MODE` | `auto` | Tri-state CrewGraph (`crew-graph`) graph-navigation policy (`auto`, `enabled`, `disabled`). |
| `CREW_GRAPH_NAVIGATION_PROMPT` | unset | Path to lazy-loaded `graph-navigation.md` prompt instructions when Graph Navigation is active. |
| `ST_DISABLED` | unset | Set to `1` to disable SlopTimize (`st`) command prefixing cleanly. |
| `SLOP_SERVER_URL` | unset | Optional SlopTimize server endpoint checked when resolving remote graph/tooling availability. |
| `CREW_GIT_TRAILERS` | `1` | Set to `0` to omit the single-line `Crew:` git commit trailer. |
| `CLAUDE_CONFIG_DIR` | `~/.claude` | Override Claude Code configuration root (when set, installer syncs only that profile; hooks resolve it first with read-only fallback to `~/.claude`). |
| `CREW_CLAUDE_NO_IMPORT` | `0` | Set to `1` to opt out of auto-linking `@~/.claude/CLAUDE.md` on secondary `~/.claude-*` profiles. |
| `CREW_MANAGED_INSTALL` | `0` | Set to `1` (or pass `--no-hooks`) for CrewFlashMob-managed standby installation without eager per-persona hook wiring. |
| `CODEX_HOME` | `~/.codex` | Override OpenAI Codex configuration root (`plugins/`, `skills/`, `config.toml`). |
| `CURSOR_CONFIG_DIR` | `~/.cursor` | Override Cursor configuration root. |
| `XDG_CONFIG_HOME` | `~/.config` | Base directory for `$XDG_CONFIG_HOME/measureup/config.json` (default `~/.config/measureup/config.json`). |
