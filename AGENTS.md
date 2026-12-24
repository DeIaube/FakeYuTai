# AGENTS.md — Bike Around Yutai (bike-around-yutai)

## 1. Swarm Collaboration & Execution Rules (Hard User Constraints)

- **Role & Autonomy**: The primary agent acts as the **Primary `/root` Leader** and drives work continuously to full completion by delegating implementation, data processing, visual QA, and refactoring tasks through the user-authorized permanent **3-Tier Swarm Architecture** below.
- **3-Tier Swarm Architecture (User-Authorized Permanent Charter, Wave 12 quota upgrade)** (`1 Primary /root Leader -> 6 Resident Gemini-N 新 Managers [5 Execution Division Managers GEMINI-N-Mgr-1 .. GEMINI-N-Mgr-5 + 1 Independent Acceptance Gatekeeper GEMINI-N-Accept-6] -> Up to 20 Resident DS-claude Specialists per Gemini-N 新 Manager = 120 Resident Specialists (100 Execution + 20 Acceptance), up to 126 simultaneous subagents total`):
  - **Tier 0 — Primary `/root` Leader (Dispatcher / Integrator)**: Decomposes project-wide waves into strictly disjoint division domains, coordinates the 6 Resident Gemini-N 新 Managers (5 Execution Division Managers + 1 Independent Acceptance Gatekeeper `GEMINI-N-Accept-6`), integrates cross-division results, and oversees final completion. Never performs direct coding or file-editing work in `/root`.
  - **Tier 1 — 6 Resident `Gemini-N 新` Managers (5 Execution Division Managers `GEMINI-N-Mgr-1` .. `GEMINI-N-Mgr-5` + 1 Independent Acceptance Gatekeeper `GEMINI-N-Accept-6`)**:
    - All **6 Resident `Gemini-N 新` Managers** are spawned via `delegate_task` with `providerInstanceId: "codex_ark_alert"`, `driverKind: "codex"`, `model: "ep-20261207195845-7lfd4"`, `options: { reasoningEffort: "high" }`.
    - `GEMINI-N-Accept-6` serves as the dedicated independent `dist/` production build & 22-shot `audit:bot` visual QA acceptance gatekeeper, and does not execute feature implementation work.
    - Each Division Manager owns an exclusive, strictly disjoint file-lock domain, acts purely as a **division-level dispatcher/verifier** (never editing files directly, never calling `view_image` in manager threads), and is reused across waves via `t3_thread_send`.
  - **Tier 2 — Up to 120 Resident `DS-claude` Specialists (Up to 20 Slots per `Gemini-N 新` Manager: 100 Execution + 20 Acceptance)**:
    - Spawned via `delegate_task` with `providerInstanceId: "claudeAgent"`, `driverKind: "claudeAgent"`, `model: "deepseek-v4.1-flash-1214"`, `options: { effort: "high" }` (or `{ effort: "xhigh" }`), `mode: "async"`, `isolation: "shared"`.
    - Each `Gemini-N 新` Manager commands up to **20 fixed-slot Resident `DS-claude` Specialists** (`6 × 20 = 120` total: `100` Execution + `20` Acceptance), dispatched in staggered sub-batches of `<= 5` at a time and reused across waves via `t3_thread_send` on their exact `%3A`-encoded `childThreadId`, with one crisp, strictly disjoint file lock per specialist.
- **Pure Leader / Dispatcher Role (Hard User Constraint)**:
  - The `/root` leader is **LEADER / DISPATCHER / INTEGRATOR ONLY**: decompose work, write crisp briefs, assign disjoint file locks, and integrate/verify results.
  - Do NOT execute coding work, data processing, builds, or QA directly in the leader thread — delegate those tasks to **Tier-1 Gemini Division Managers** (which dispatch **Tier-2 DS-claude Specialists**).
  - Tier-1 Gemini Division Managers are equally **pure dispatcher/verifiers** for their division domain — no direct file edits (and no `view_image`) in manager threads either.
- **Staggered Batch Dispatch — Anti-Freeze Rule (Hard User Constraint)**:
  - Do NOT burst-spawn **20–30+ `delegate_task` calls in a single LLM turn / RPC burst** — this stalls generation and IPC.
  - Dispatch large swarms in **staggered sub-batches of `<= 5` `delegate_task` / `t3_thread_send` dispatches per turn/batch**, waiting for a batch to complete or freeing slots before launching the next.
  - Keep **strict disjoint file locks across ALL active specialists** (including specialists from different batches and different divisions that may overlap in time).
- **Unlimited Tokens — Aggressive Swarm Parallelism**:
  - Tokens are **unlimited**. Do NOT throttle parallelism to save tokens.
  - Up to **126 simultaneous subagents** are authorized whenever independent subtasks exist — **120 permanent resident specialist slots (100 Execution + 20 Acceptance) + 6 resident `Gemini-N 新` managers** — reached via staggered `<= 5` batches, never a single burst.
  - Maximize speed by decomposing work into crisp, **strictly disjoint file locks** so agents run concurrently with zero overlapping edits.
- **Strict Model / Provider Constraint**:
  - **ONLY** authorized models/providers are:
    - **6 Resident `Gemini-N 新` Tier-1 Managers (`GEMINI-N-Mgr-1` .. `GEMINI-N-Mgr-5` + `GEMINI-N-Accept-6`)** via `delegate_task` / `t3_thread_send` (`providerInstanceId: "codex_ark_alert"`, `driverKind: "codex"`, `model: "ep-20261207195845-7lfd4"`, `options: { reasoningEffort: "high" }`).
    - **Tier-2 `DS-claude` specialists** via `delegate_task` / `t3_thread_send` (`providerInstanceId: "claudeAgent"`, `driverKind: "claudeAgent"`, `model: "deepseek-v4.1-flash-1214"`, `options: { effort: "high" }` or `{ effort: "xhigh" }`, `mode: "async"`, `isolation: "shared"`).
  - **NEVER** spawn native subagents (`spawn_agent`) or any other provider/model unless the user explicitly overrides this rule.
- **Orchestration Discipline**:
  - Never poll `task_status` on still-running tasks; wait for completion wake messages and read finished results via `task_status` / `t3_thread_read`.
  - Keep every delegate's file-lock scope explicit and non-overlapping.

## 2. Streetview Data Freshness Rule (Hard User Constraint)

- **Always use the newest available streetview capture**:
  - Whenever querying Baidu Panorama (`mapsv0.bdimg.com`), ALWAYS inspect `sdata.TimeLine` and select the capture with the **maximum `TimeLine` / `Date`** (YYYYMM / YYYYMMDD).
  - Never use an older epoch (e.g., `2016-03/04`) for any building facade or reference where a newer capture (`2021-07` or newer) exists.
  - Verified Yutai citywide ceiling (4,214 stations audited): **2021-07-05/06** covers 观鱼大街, 建设路, 孝贤大道 + 湖陵二路北段 (孝贤广场 → 县政府), and 湖凌三路 (572 core stations). Only corridors south of 西支河 and 鱼新一路 have `2016-03/04` as their sole available capture.
  - Always record `captureDate` / `capture_date` in `public/assets/facades/facade-manifest.json`.
- **Full-City Baidu + AMap 1:1 Real Streetview Reconstruction Mandate (Hard User Constraint)**:
  - Across all main corridors of Yutai county seat, prioritize **real Baidu Panorama + Baidu Map / AMap streetview-derived facades, real Yutai shop/institution POIs & signage, and real 2021-07 county-seat road cross-sections** over generic procedural placeholders.
  - Reconstruct real motor lanes, white solid motor/non-motor dividers, wide bike lanes with bicycle ground icons, real center dividers / double-yellow lines, and authentic sidewalk paving from the latest verified streetview captures (subject to the `sdata.TimeLine` maximum-date freshness rule above: `2021-07-05/06` core ceiling; `2016-03/04` only where no newer capture exists).

## 3. Host Environment & Verification Standards

- Workspace root: `/Users/bytedance/project/bike-around-yutai` (Apple Silicon Metal GPU).
- Prepend `export PATH="/opt/homebrew/bin:$PATH"` before invoking `node` or `pnpm` (`node >= 22`, `pnpm 10+`).
- Python virtualenv: `.venv/bin/python` (Python 3.13+).
- Quality bar:
  - `pnpm exec tsc --noEmit` -> 0 errors.
  - `pnpm run build` -> clean production bundle.
  - `pnpm run smoke:webgl` -> PASS on hardware Apple Metal WebGL2, 0 console/page errors.
  - `pnpm run audit:bot` -> target **60 FPS** (`p95 <= 18 ms`), 0 stuck events, 0 console/page errors, and visually inspect generated screenshots before declaring any visual overhaul complete.
