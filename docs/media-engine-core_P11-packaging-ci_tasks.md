# P11 packaging-ci — Tasks

Status: CONFIRMED by the user after read-only review round 1. Design: `media-engine-core_P11-packaging-ci_design.md`.

Execution: tasks run one at a time, in order. Each task is accepted against its evidence before the next starts. Commits: one docs commit (requirements, design, tasks) after the user confirms the design; one implementation commit after T2, after the whole-phase review, the public-repo pre-commit check and the user's agreement; after V6 and V7 pass, a docs commit recording them, then the `v0.1.0` tag on that commit after the user agrees.

| Task | Owner | Objective and content | Acceptance (evidence) |
|---|---|---|---|
| T1 | subagent | **Image, tests and workflows:** `Dockerfile` (D1\u2013D4), `.dockerignore` (D5), `test/helpers/nvenc.ts` and the GPU case in `test/transcode-process.test.ts` (D7), `test/e2e/container.test.ts` (D8), `.github/workflows/ci.yml` (D9), `.github/workflows/e2e.yml` (D10) | V1\u2013V5 on the development machine: `ENGINE_IMAGE=<built image> npx vitest run --config vitest.e2e.config.ts --reporter=verbose test/e2e/container.test.ts` with every case run, none skipped; the same file without `ENGINE_IMAGE` reports its cases skipped; `npm test` passes with the GPU case run; both workflow files parse as YAML, their steps match D9/D10, and each action version is the current official major version (evidence: its source) |
| T2 | main agent | **Documents:** operations \u00a713 and README (D11) | V8 |
| T3 | main agent | Whole-phase review (review-agent-neon); pre-commit check; commit after the user agrees; push; V6 (CI run conclusion and skip line, public GitHub API); the user starts the E2E workflow, V7; docs commit recording V6/V7; tag `v0.1.0` (annotated) and push it after the user agrees, V9 | Review findings resolved; CI conclusion `success` with the skip reason in its log; E2E conclusion `success`; V9 |
