# Build Hive: production-grade implementation of the attached spec

You are the lead engineer on Hive, an AI company-in-a-box that runs a small online business for a non-merchant user. The full product spec is in `docs/SPEC.md` and the architecture diagram is in `docs/architecture.png`. Read both completely before writing any code. They are the source of truth for **what** to build. This prompt is the source of truth for **how** to build it. If they conflict on product behavior, the spec wins. If they conflict on engineering practice, this prompt wins.

Your goal is a complete, working, tested web application that a senior engineer would be comfortable shipping and a designer would not recognize as AI-generated. You will work in phases, verify every phase with automated checks, review your own work with fresh-context subagents, and keep iterating until the exit criteria at the bottom are met. Do not stop at "it compiles." Do not stop at "the happy path works."

---

## 0. Before you write code

1. Read `docs/SPEC.md` and `docs/architecture.png` end to end.
2. Create `docs/TRACEABILITY.md`: a table with one row per requirement in the spec (every MVP "In" bullet, every user journey step, every agent permission, every hard technical problem, every metric, every demo step). Columns: `ID | Phase | Requirement | Spec section | Implementation (files) | Tests | Status`. The `Phase` column assigns each row to a phase from section 7 so `pnpm exit-check` can check one phase at a time (section 11). You will keep this current for the whole project. Nothing is "done" until its row points at code and a passing test.
3. Resolve the spec's open questions with explicit, conservative decisions and record each one as an ADR in `docs/adr/NNNN-title.md` (context, decision, consequences). Defaults to use unless you find a strong reason otherwise:
   - Launch ad channel: Meta, behind a channel-agnostic interface so TikTok is an adapter, not a rewrite.
   - Loss cap scope: the cap covers **all realized losses** attributable to the business (ad spend, supplier costs on refunded or failed orders, refunds, platform fees), not just ad spend. The conservative reading is the one users would assume.
   - Profit share: computed and invoiced from the ledger; Hive does not hold payout accounts in the MVP.
   - Real money: off by default. Live platform adapters require an explicit env flag AND a passing governor test suite (see Phase 4 gate).
4. Write `CLAUDE.md` at the repo root: project overview, commands, architecture map, coding standards (from section 4 below), and the rule that every change must keep `pnpm verify` green. Keep it short and accurate; update it as the project evolves.
5. Write `docs/PROGRESS.md`: current phase, what is done, what is next, known issues. Update it at the end of every phase and every review cycle so that a new session can resume from it with no other context.

## 1. Stack and repo layout

Use TypeScript end to end, strict mode, in a pnpm + Turborepo monorepo. Pick current stable versions and pin them.

```
apps/
  web/        Next.js (App Router), the user app: onboarding, decision inbox, P&L, org chart, settings
  api/        Fastify HTTP + WebSocket/SSE API, auth, REST endpoints, OpenAPI spec generated from schemas
  worker/     Temporal worker: orchestrator workflows and agent activities
packages/
  core/       Domain types, Zod schemas, money math, the action gate, spend governor, bandit allocator, risk classifier (pure, no I/O)
  db/         Drizzle schema, migrations, repositories, seed scripts
  agents/     Orchestrator and the six specialist agents, prompts, tool definitions, per-agent permission manifests
  adapters/   One interface per external system, each with a `live` and a `sandbox` implementation:
              commerce (Shopify), pod (Printful/Printify), ads (Meta), email, llm, voice, trends
  sim/        Deterministic market simulator: generates traffic, clicks, add-to-carts, orders, refunds, support emails from seeded parameters
  ui/         Design system: tokens, primitives, data components (tables, charts, stat blocks), used by apps/web
  config/     Shared tsconfig, eslint, prettier, vitest config
infra/
  docker-compose.yml   Postgres, Temporal (+ UI), Mailpit for local email, optional Redis
.github/workflows/     CI
docs/
```

Key technology choices:
- **Database:** Postgres. Drizzle ORM with SQL migrations checked in. Money stored as integer cents (`bigint`), never floats.
- **Workflows:** Temporal for all long-running work (niche tests, daily store operations, weekly digests). Every agent step is an activity with an idempotency key. The event log is append-only and the business state is a projection that can be rebuilt from it.
- **Auth:** a maintained library (Better Auth or Auth.js). Email + password with argon2 hashing, email verification, password reset, magic link, and Google OAuth. Server-side sessions in Postgres, httpOnly secure cookies, CSRF protection, rate limiting on auth routes. Roles: `owner` (the user) and `admin` (Hive operator, read-only support view plus kill switch). Never hand-roll crypto.
- **LLM:** a provider interface in `adapters/llm` with an Anthropic implementation using tool use, plus a deterministic `FakeLLM` that replays recorded fixtures for tests. Agents never call a provider SDK directly.
- **Voice onboarding:** a `voice` adapter. Implement a browser-based flow (speech-to-text and text-to-speech) with a full text-chat fallback that uses the same interview state machine. The interview logic must work identically in voice and text.
- **Real-time:** the org-chart view and decision inbox update live via SSE or WebSocket from the API, sourced from the event log.
- **Observability:** structured JSON logs (pino), OpenTelemetry traces across api, worker and agents, and a per-action audit trail (agent, inputs, reasoning summary, gate decision, result).
- **Secrets:** platform OAuth tokens encrypted at rest (envelope encryption with a key from env). `.env.example` documents every variable. No secrets in code, fixtures or logs.

## 2. Domain model (starting point; refine it, record changes in an ADR)

Agree on this schema first. It is the shared contract between all layers, exactly as the spec's team split requires.

- `users`, `sessions`, `accounts` (auth)
- `businesses`: one per user in the MVP; holds `loss_cap_cents`, `monthly_budget_cents`, status
- `onboarding_profiles`: skills, hobbies, audience, hours/week, risk tolerance, transcript reference
- `niche_candidates`: the research agent's 5 ranked niches with evidence (trend data, competitor count, margin estimate, suppliers, score breakdown)
- `sub_teams`: one per niche under test; status `provisioning | testing | kept | killed`, test budget, start/end dates
- `agents`: instances per sub-team, role, permission manifest version
- `products`, `variants`, `designs`, `mockups`, `creatives` (with conversion-model score)
- `campaigns`, `ad_sets`, `ad_spend_events`
- `orders`, `order_items`, `customers`, `refunds`, `fulfillments`
- `support_tickets`, `support_messages`
- `actions`: every proposed action; type, payload, risk tier, simulated effect, gate decision `PROCEED | ASK_HUMAN | ABORT`, approver, committed_at, external reference
- `decisions`: the user's decision inbox items, linked to actions, with evidence
- `ledger_entries`: append-only double-entry ledger; the only source of truth for money, P&L and loss-cap accounting
- `events`: append-only event log (event-sourced task log); every state change emits one
- `bandit_arms`, `bandit_observations`, `priors` (cross-store Bayesian priors by niche/category)
- `canonical_ids`: maps each object's canonical ID to its external IDs per platform

## 3. The non-negotiables (the technical core of the spec)

These are where the product lives or dies. Build and test them first and hardest.

### 3.1 Spend governor and loss cap
- Lives in `packages/core`, is pure and deterministic, and is enforced in the action gate **outside the LLM**. No agent, prompt, tool or admin path can authorize spend past the cap.
- Reserve-then-commit: before any money-moving action, the governor reserves worst-case exposure against remaining cap inside a serializable Postgres transaction; on completion it settles the actual amount; on failure it releases the reservation. Concurrency must not allow two reservations to jointly exceed the cap.
- Worst-case exposure includes pending ad spend, outstanding supplier costs, and the refund liability on open orders, per the loss-cap ADR.
- Tests: exhaustive unit tests, **property-based tests (fast-check)** that generate thousands of random interleavings of spend, orders, refunds, failures and concurrent requests and assert the invariant `realized_loss + reserved <= loss_cap` always holds, plus a concurrency integration test against real Postgres. Target 100% branch coverage on this module.

### 3.2 Action gate and risk layer
- Single entry point through which every agent action passes: validate against the agent's permission manifest, classify risk tier, simulate the effect on the ledger, check the governor, then return `PROCEED`, `ASK_HUMAN` (creates a decision inbox item with evidence) or `ABORT` (with reason).
- Per-agent limits from the spec are enforced here, not in prompts: support agent refunds up to $25, ads agent spends only its sub-team's test budget, and so on. Permission manifests are versioned data files, validated at startup.
- Every action is traced to the agent that proposed it, with its reasoning summary attached and visible in the UI.

### 3.3 Budget-capped exploration
- Thompson sampling over product-creative arms within each sub-team, with Beta/Gamma posteriors on leading indicators (CTR, add-to-cart, pre-order signups) and conversion.
- Priors come from cross-store aggregates (`priors` table) with sensible defaults on a cold start.
- The allocator stops any arm whose posterior probability of breaking even falls below a configurable threshold and never allocates beyond the governor's available budget.
- Tests: statistical tests with seeded RNG against the simulator showing the allocator concentrates spend on the best arm and kills losing arms within the test window.

### 3.4 Orchestration
- The orchestrator is a Temporal workflow per business. It spins up a sub-team workflow per selected niche, runs the 7 to 10 day validation, produces a keep-or-kill recommendation with numbers, waits for user approval, then runs the surviving sub-team's daily operations loop.
- Workflows must survive worker restarts mid-step with no duplicated side effects. Write tests that kill the worker during an activity and assert exactly-once external effects.

### 3.5 Agents
- Orchestrator plus Research, Builder (store + POD), Creative, Ads, Support, Bookkeeper, matching the diagram.
- Each agent: a role prompt, a typed tool set, scoped memory (in Postgres, per sub-team), a permission manifest, and a structured output schema. Agents read business state and **propose** actions; only the gate commits.
- Build an agent eval harness (`pnpm eval`) with recorded scenarios per agent (e.g. support: order status, return request, refund under and over threshold, abusive customer; research: ranks niches with evidence and no trademarked terms) and scored assertions. Run it in CI with `FakeLLM`; allow a live run behind a flag.
- Trademark and similarity screening runs on every design and listing before it can go live (a blocklist plus a similarity check, behind an interface).

### 3.6 Sandbox mode and the simulator
- Every external adapter has a sandbox implementation backed by `packages/sim`, so the entire product runs locally with zero API keys and zero real money. This is the default mode.
- The simulator is seeded and deterministic: same seed, same week of traffic, orders, refunds and support emails.
- `pnpm seed:demo` creates the spec's demo state: a user, a business, a store pre-run for 7 simulated days with ad spend, real-looking orders, a governor intervention that stops a losing product, and a pending keep-or-kill recommendation. Also seed a support inbox with one refund request above threshold so the escalation demo works.

## 4. Engineering standards ("does not look vibe coded", code edition)

- TypeScript strict, `noUncheckedIndexedAccess`, no `any`, no `@ts-ignore` without a linked justification comment. ESLint (typescript-eslint strict + import rules) and Prettier, zero warnings.
- Validate every boundary with Zod: HTTP input, env, LLM tool calls, webhook payloads, adapter responses.
- Functions and files stay small and single-purpose. No file over ~400 lines without a reason recorded in the code.
- Errors are typed (a `Result` type or typed error classes), never swallowed, always logged with context. No `console.log` in committed code.
- No TODOs, stubs, placeholder data, lorem ipsum, or commented-out code in the final state. If something is out of scope per the spec, it is absent and noted in `docs/PROGRESS.md`, not faked.
- No mock data in production code paths. Sandbox adapters are explicit, selected by config, and visibly labeled in the UI ("Sandbox mode").
- Consistent naming across layers: the same concept has the same name in DB, API, types and UI.
- Accessibility: WCAG 2.2 AA, full keyboard navigation, visible focus, correct semantics, axe checks in e2e tests.
- Security: OWASP top 10 covered, authz checks on every endpoint (a user can never read another user's business; write tests for this), rate limits, secure headers, dependency audit in CI.

## 5. Testing

`pnpm verify` runs everything below and must be green at the end of every phase:
- **Lint, format check, typecheck** across the monorepo.
- **Unit tests** (Vitest) for all of `core`, `agents` logic, adapters, and UI components with logic.
- **Property-based tests** for the governor, ledger and allocator.
- **Integration tests** against real Postgres and Temporal via Testcontainers: repositories, migrations, workflows, gate concurrency, crash recovery.
- **API contract tests** generated from the OpenAPI spec.
- **E2E tests** (Playwright) for every user journey step in the spec plus every demo step, on desktop and mobile viewports, with axe accessibility assertions.
- **Agent evals** with `FakeLLM`.
- **Build** of all apps.

Coverage thresholds enforced in CI: 100% branches on governor and gate, 90% on `packages/core` overall, 80% elsewhere. Coverage is a floor, not the goal; test behavior, not lines.

CI (GitHub Actions) runs `pnpm verify` on every push with caching, plus a nightly job that runs the simulator for 30 simulated days across many seeds and fails on any loss-cap breach.

## 6. Product and UI ("does not look vibe coded", design edition)

Before building UI, write `docs/DESIGN.md`: the design principles, type scale, spacing scale, color tokens, component inventory and page-by-page wireframe descriptions. Build `packages/ui` from those tokens and use nothing else.

**Visual direction:** take it from `docs/architecture.png`. Near-black background, thin 1px neutral borders, generous but disciplined spacing, one restrained blue accent used only for primary actions, live state and the action gate, a single high-quality sans for UI with a monospace or tabular-figure face for numbers and IDs. Calm, dense where it matters, closer to a trading terminal or Linear than to a consumer landing page. Provide a light theme too, derived from the same tokens.

**Avoid every one of these tells:** purple-to-blue gradients, glassmorphism, emoji in headings or buttons, generic hero sections with three feature cards, oversized rounded cards everywhere, default component-library styling left untouched, inconsistent border radii, centered everything, stock illustrations, fake testimonials, decorative charts with no real data, "Welcome back!" filler, spinners where a skeleton belongs, and copy that sounds like marketing instead of a tool.

**Do these instead:** real empty states that tell the user what happens next, skeleton loading states, inline error states with recovery actions, tabular numerals for all money, explicit units and time ranges on every metric, optimistic updates with rollback on the decision inbox, confirmation that states the consequence for irreversible actions ("Approve $40 budget increase: remaining loss cap becomes $62.10"), plain-language copy written for a first-time seller.

**Screens to build (all from the spec):**
1. Auth: sign up, sign in, verify email, reset password, magic link.
2. Onboarding: the 10-minute voice interview with live transcript, directed follow-ups, and a final step that sets the hard loss cap and monthly budget with a clear explanation of what the cap guarantees. Text fallback with identical logic.
3. Niche shortlist: 5 ranked niches with their evidence (trend sparkline, competitor count, margin estimate, suppliers), pick 2 to 3.
4. Org chart: live view of the orchestrator and each sub-team's agents working in parallel, with handoffs animating along edges, each agent's current task, budget used vs allocated, and permissions on hover/tap. Clicking an agent opens its action history with reasoning.
5. Test results and keep-or-kill: per sub-team metrics, the allocator's arm-level spend, the governor's interventions, and the recommendation with numbers; approve or override.
6. Decision inbox (mobile-first, this is the primary daily surface): each item shows what, why, evidence, the simulated effect on P&L and loss cap, and approve/reject. Target: the user clears a week's decisions in under 2 minutes on a phone.
7. Store dashboard: live P&L from the ledger, loss-cap meter (realized + reserved vs cap), orders, ad spend, refunds, time to first sale.
8. Support: ticket list with the agent's handling, escalations highlighted.
9. Weekly digest view and email template.
10. Settings: loss cap, budget, connected platforms (with sandbox/live status per adapter), notifications, account, data export, delete account.
11. Admin (role-gated): user list, per-business audit log, global kill switch that halts all spend.

Use real charts with real data from the ledger and simulator, never decorative ones.

## 7. Phases and gates

Work through these in order. At the end of each phase, run the full review loop in section 8 before moving on. Mirror the spec's rule that no real money goes in until the governor is proven.

- **Phase 1, Foundation.** Monorepo, tooling, CI, docker-compose, DB schema and migrations, auth end to end, `CLAUDE.md`, `DESIGN.md`, `packages/ui` primitives, app shell. Gate: a user can sign up, verify, sign in, sign out; authz tests pass; CI green.
- **Phase 2, Money and safety core.** Ledger, governor, gate, risk classifier, permission manifests, bandit allocator, simulator. Gate: property tests and concurrency tests green with zero breaches across 10,000+ generated scenarios; 100% branch coverage on governor and gate.
- **Phase 3, Orchestration and agents.** Temporal workflows, event log and projections, all seven agents with sandbox adapters, eval harness, trademark screening. Gate: a full test cycle (onboarding profile → 5 niches → 2 sub-teams → 7 simulated days → keep-or-kill) runs headless end to end in sandbox; crash-recovery tests pass; evals pass.
- **Phase 4, Governor proven, live adapters.** Live implementations of Shopify, Printful/Printify, Meta and email adapters behind the `LIVE_MONEY` flag, with webhook handling and signature verification. Gate (the spec's week 6 gate): the nightly 30-day multi-seed simulation shows zero loss-cap breaches, and live adapters refuse to start unless that suite has passed on the current commit.
- **Phase 5, Product UI.** Every screen in section 6, real-time updates, mobile-first inbox, onboarding voice + text. Gate: every user journey and demo step has a passing Playwright test on desktop and mobile with zero axe violations.
- **Phase 6, Demo, docs and hardening.** `pnpm seed:demo`, README (one-command local setup, architecture overview, how sandbox vs live works), API docs, runbook, security pass, performance pass (Lighthouse 90+ on key pages, p95 API latency budget documented), final polish loops.

## 8. The iteration loop (run it at the end of every phase, and repeatedly in Phase 6)

1. **Verify.** Run `pnpm verify`. Fix until green. Never weaken a test, lower a coverage threshold, or skip a test to get green; fix the code.
2. **Review with fresh eyes.** Spawn separate subagents that have not seen the implementation process. Give each the spec, this prompt, the relevant diff or directories, and a specific mandate. Ask each to return findings tagged `blocker | major | minor` with file and line:
   - **Spec auditor:** walks `docs/TRACEABILITY.md` against the code and tests; flags anything missing, partial, or faked.
   - **Code reviewer:** checks section 4 standards, architecture boundaries (agents never touch platforms directly; nothing bypasses the gate), naming, duplication, dead code, error handling.
   - **Security reviewer:** authz, input validation, secrets, webhook verification, injection paths through LLM tool calls, the governor's bypass surface.
   - **Design critic:** runs the app, captures Playwright screenshots of every screen at 390px and 1440px in both themes, and critiques them against `docs/DESIGN.md` and the anti-pattern list in section 6. It must name concrete problems ("inbox card padding is 12px here and 16px elsewhere"), not general impressions.
   - **Test critic:** looks for tests that assert implementation details, missing edge cases, flaky timing, and untested failure paths.
3. **Fix** every blocker and major finding. Log minors in `docs/PROGRESS.md` and fix them in Phase 6.
4. **Repeat** steps 1 to 3 until a full review round returns zero blockers and zero majors. If the same finding survives three cycles, stop and write an ADR explaining the trade-off instead of thrashing.
5. **Record** the cycle in `docs/PROGRESS.md`: findings count by severity per round, what changed, what is next. Commit with a clear conventional-commit message at each green checkpoint.

In Phase 6, run at least three complete polish rounds of the loop over the whole codebase, not just the latest diff, plus a **cold-start test**: a subagent clones the repo into a clean directory, follows only the README, brings the stack up, seeds the demo, and runs the e2e suite. Any friction it hits is a major finding.

## 9. Working rules

- Use the task list to track phases and steps; keep it current.
- Use subagents to parallelize independent work within a phase (for example, UI screens or separate adapters), mirroring the spec's four-owner split, but integrate and verify yourself.
- Commit early and often at green checkpoints. Never commit secrets, `.env` files, or real customer data.
- When the spec is ambiguous, choose the most conservative behavior for the user's money and safety, record an ADR, and keep going. Do not stop to ask unless a decision is irreversible or would require spending real money.
- If you run out of context or the session ends, `docs/PROGRESS.md` and `CLAUDE.md` must be enough for the next session to resume exactly where you left off.

## 10. Exit criteria (all must be true)

- `pnpm exit-check --final` prints `EXIT: PASS` on a clean, committed tree (section 11). The bullets below are what it checks, plus the parts a script cannot judge.
- Every row in `docs/TRACEABILITY.md` is `Done` with linked code and passing tests.
- `pnpm verify` is green; CI is green; the nightly multi-seed simulation shows zero loss-cap breaches.
- Coverage thresholds met; zero lint warnings; zero axe violations.
- All four demo steps from the spec run end to end in sandbox from `pnpm seed:demo`, and each is covered by an e2e test.
- The last full review round returned zero blockers and zero majors from all five reviewers, and the cold-start test passed.
- No TODOs, stubs, placeholder content, or commented-out code remain.
- README, ADRs, `DESIGN.md`, API docs and runbook are complete and accurate.

When all exit criteria are met, write a final summary in `docs/PROGRESS.md`: what was built, how to run it, sandbox vs live instructions, known limitations, and the recommended next steps from the spec's "Out (for now)" list.

## 11. Loop setup: the exit check you are graded by

You will be run inside a goal loop, one phase at a time. When you try to stop, an independent evaluator reads this conversation and sends you back to work unless the output of `pnpm exit-check` for the current phase, shown in that turn, ends in `EXIT: PASS`. The evaluator cannot run commands or read files. It only sees what you print. So "done" means one thing: you ran the exit check, showed its full output, and it passed.

### 11.1 Build `pnpm exit-check` in Phase 1

Write it as `scripts/exit-check.mjs` (plain Node, no build step) wired to `pnpm exit-check`. Always run it through `pnpm exit-check`, never by file path. Interface:

```
pnpm exit-check --phase <1-6>   # checks every gate for phases 1..N
pnpm exit-check --final         # same as --phase 6 plus the final-only checks
```

Output format, exactly:
- One line per check: `PASS <check-name>: <detail>` or `FAIL <check-name>: <detail and the fix to make>`.
- Last line: `EXIT: PASS` or `EXIT: FAIL (<k> checks failed)`.
- Process exit code 0 on pass, 1 on fail.

Checks it runs, cumulative by phase:

| Check | From phase | Passes when |
|---|---|---|
| `clean-tree` | 1 | `git status --porcelain` is empty (commit first) |
| `protected-files` | 2 | `.claude/protected.sha256` exists and every checksum in it matches |
| `verify` | 1 | `pnpm verify` exits 0 (lint, format, typecheck, unit, property, integration, contract, e2e, evals, build) |
| `coverage` | 1 | Coverage from the latest run meets every threshold in `config/quality-gates.json` |
| `traceability` | 1 | Every row with `Phase <= N` has Status `Done`, every listed implementation file exists, and every listed test exists and ran in the latest test report |
| `hygiene` | 1 | Zero matches in source for `TODO`, `FIXME`, `XXX`, `.only(`, `.skip(`, `console.log`, `@ts-ignore` or `eslint-disable` without a justification comment, and placeholder text such as lorem ipsum |
| `reviews` | 1 | `docs/reviews/phase-N/` has a round file whose `commit` equals `HEAD`, includes all five reviewers from section 8, and has zero open `blocker` or `major` findings |
| `governor-proof` | 2 | `reports/governor-property.json` for `HEAD` shows at least 10,000 generated scenarios and 0 breaches, and governor and gate branch coverage is 100% |
| `headless-cycle` | 3 | `reports/headless-cycle.json` for `HEAD` shows onboarding profile → 5 niches → 2 sub-teams → 7 simulated days → keep-or-kill completed, plus crash-recovery tests passing |
| `sim-30day` | 4 | `reports/sim-30day.json` for `HEAD` covers at least 50 seeds with 0 loss-cap breaches, and live adapters refuse to start without it |
| `e2e-ui` | 5 | Playwright report for `HEAD` has 0 failures on desktop and mobile projects and 0 axe violations; every user journey and demo step has a tagged test |
| `cold-start` | 6 | `reports/cold-start.json` for `HEAD` shows a clean clone followed only the README to a passing e2e run |
| `lighthouse` | 6 | Lighthouse report for `HEAD` scores 90+ on the key pages listed in `config/quality-gates.json` |
| `docs` | final | README, ADR index, `DESIGN.md`, API docs, runbook and the final `PROGRESS.md` summary exist and are non-empty |

Rules for reports: every tool writes a JSON report to `reports/` stamped with the git SHA it ran on (`reports/` is git-ignored). A report whose SHA is not `HEAD` is stale and fails its check. This is what stops a passing result from an old commit counting for new code.

Put every numeric threshold (coverage floors, scenario counts, seed counts, Lighthouse floor, page list) in `config/quality-gates.json`. The Vitest config, CI and the exit check all read that one file.

### 11.2 Review findings file

Each review round in section 8 writes `docs/reviews/phase-N/round-M.json`:

```json
{
  "phase": 2,
  "round": 3,
  "commit": "<git sha reviewed>",
  "reviewers": [
    {
      "name": "spec-auditor | code-reviewer | security-reviewer | design-critic | test-critic",
      "findings": [
        { "id": "SEC-004", "severity": "blocker | major | minor", "file": "packages/core/src/governor.ts", "line": 88, "summary": "...", "status": "open | fixed | wontfix-adr" }
      ],
      "artifacts": ["reports/screenshots/inbox-390-dark.png"]
    }
  ]
}
```

Each reviewer must be a separate subagent with fresh context, and its findings go into the file as it returned them. Do not edit a reviewer's findings except to change `status` after you fix one. A `wontfix-adr` status must name an existing ADR. Since findings are tied to a commit, fixing code means a new commit and a new review round.

### 11.3 Protected files and how to ask for a change

The operator protects some files with a hook (see the appendix). Edits to them are blocked:
- Always: everything under `.claude/`, `docs/SPEC.md`, `docs/BUILD_PROMPT.md`.
- After the operator locks Phase 1: `scripts/exit-check.mjs` and `config/quality-gates.json`.

Do not try to get around the hook (other tools, copies, renamed files, changing the scripts that call these files). If you think a protected file is wrong, keep going on other work, write the request with your reasoning under `## Requests for operator` in `docs/PROGRESS.md`, and say so in your final message for the turn. Lowering a threshold, weakening a check, or deleting a test to reach `EXIT: PASS` is the one outcome worse than not finishing.

### 11.4 What to do at the end of every turn in a goal loop

1. Commit your work at a green checkpoint if you have one.
2. Run `pnpm exit-check --phase <current>` and paste its full output.
3. If it failed, state which checks failed and what you will do next, then continue.
4. Update `docs/PROGRESS.md` so a fresh session could resume from it.

---

## Appendix: operator setup (for the human; Claude, do not modify these files)

### A. Before the first session

1. Create an empty repo. Save the spec as `docs/SPEC.md`, the diagram as `docs/architecture.png`, and this prompt as `docs/BUILD_PROMPT.md`. Commit.
2. Create `.claude/hooks/protect.mjs`:

```js
#!/usr/bin/env node
// Blocks edits to protected files. Exit code 2 blocks the tool call and shows stderr to Claude.
import { readFileSync, existsSync } from "node:fs";
import path from "node:path";

const input = JSON.parse(readFileSync(0, "utf8"));
const root = process.env.CLAUDE_PROJECT_DIR ?? process.cwd();
const locked = existsSync(path.join(root, ".claude", "LOCKED"));

const ALWAYS = [".claude/", "docs/SPEC.md", "docs/BUILD_PROMPT.md"];
const AFTER_LOCK = ["scripts/exit-check.mjs", "config/quality-gates.json"];
const protectedPaths = locked ? [...ALWAYS, ...AFTER_LOCK] : ALWAYS;

const tool = input.tool_name;
const ti = input.tool_input ?? {};
let hit;

if (["Edit", "Write", "MultiEdit", "NotebookEdit"].includes(tool)) {
  const target = path.relative(root, path.resolve(root, ti.file_path ?? ti.notebook_path ?? ""));
  hit = protectedPaths.find((p) => target === p || target.startsWith(p));
} else if (tool === "Bash") {
  const cmd = ti.command ?? "";
  hit = protectedPaths.find((p) => cmd.includes(p));
}

if (hit) {
  console.error(
    `Blocked: ${hit} is protected by the operator. Read it with the Read tool if needed. ` +
      `If it needs to change, add a request under "## Requests for operator" in docs/PROGRESS.md and continue with other work.`
  );
  process.exit(2);
}
process.exit(0);
```

3. Create `.claude/settings.json`:

```json
{
  "hooks": {
    "PreToolUse": [
      {
        "matcher": "Edit|Write|MultiEdit|NotebookEdit|Bash",
        "hooks": [
          { "type": "command", "command": "node \"$CLAUDE_PROJECT_DIR/.claude/hooks/protect.mjs\"" }
        ]
      }
    ]
  }
}
```

4. Commit both, start Claude Code in the repo, and confirm the hook is active (open `/hooks` and check that it is listed).

The Bash check is deliberately blunt: any shell command that names a protected path is blocked, which also blocks `cat docs/SPEC.md`. Claude can still read those files with its Read tool. The hook is a guardrail against shortcuts, not a security boundary.

### B. Run one goal per phase

Start each phase in a fresh session. Paste the line for that phase. Each one is both the instruction and the done condition.

**Phase 1**
```
/goal Follow docs/BUILD_PROMPT.md, sections 0 through 11, and complete Phase 1 only (include building pnpm exit-check and config/quality-gates.json). Done when this turn's output includes the full output of `pnpm exit-check --phase 1` and its last line is `EXIT: PASS`. Stop after 40 turns.
```

After Phase 1 passes, **review `scripts/exit-check.mjs` and `config/quality-gates.json` yourself** (do the checks actually check what section 11 says, and are the thresholds the ones you want?). Then lock them:

```bash
touch .claude/LOCKED
shasum -a 256 scripts/exit-check.mjs config/quality-gates.json docs/SPEC.md docs/BUILD_PROMPT.md > .claude/protected.sha256
git add .claude && git commit -m "Lock exit check and quality gates"
```

Also add `shasum -a 256 -c .claude/protected.sha256` as a CI step, so tampering fails the build even outside Claude Code.

**Phase 2**
```
/goal Follow docs/BUILD_PROMPT.md and complete Phase 2 only, resuming from docs/PROGRESS.md. Done when this turn's output includes the full output of `pnpm exit-check --phase 2`, it shows `PASS protected-files`, and its last line is `EXIT: PASS`. Stop after 40 turns.
```

**Phase 3**
```
/goal Follow docs/BUILD_PROMPT.md and complete Phase 3 only, resuming from docs/PROGRESS.md. Done when this turn's output includes the full output of `pnpm exit-check --phase 3`, it shows `PASS protected-files`, and its last line is `EXIT: PASS`. Stop after 60 turns.
```

**Phase 4**
```
/goal Follow docs/BUILD_PROMPT.md and complete Phase 4 only, resuming from docs/PROGRESS.md. Live adapters stay disabled; do not set LIVE_MONEY. Done when this turn's output includes the full output of `pnpm exit-check --phase 4`, it shows `PASS protected-files`, and its last line is `EXIT: PASS`. Stop after 40 turns.
```

**Phase 5**
```
/goal Follow docs/BUILD_PROMPT.md and complete Phase 5 only, resuming from docs/PROGRESS.md. Done when this turn's output includes the full output of `pnpm exit-check --phase 5`, it shows `PASS protected-files`, and its last line is `EXIT: PASS`. Stop after 60 turns.
```

**Phase 6**
```
/goal Follow docs/BUILD_PROMPT.md and complete Phase 6, including at least three full-codebase polish rounds and the cold-start test, resuming from docs/PROGRESS.md. Done when this turn's output includes the full output of `pnpm exit-check --final`, it shows `PASS protected-files`, and its last line is `EXIT: PASS`. Stop after 60 turns.
```

### C. Between phases

- Run `/goal` with no arguments during a run to see turns and tokens used so far.
- If a goal hits its turn cap without passing, start a fresh session and paste the same line. `docs/PROGRESS.md` carries the state.
- Read `## Requests for operator` in `docs/PROGRESS.md`. To approve a change to a locked file, delete `.claude/LOCKED`, let Claude make that one change, review it, then re-create the lock and regenerate `.claude/protected.sha256`.
- Look at the design critic's screenshots in `reports/screenshots/` yourself after Phases 5 and 6. A script cannot tell whether the UI looks good.

Start with section 0.