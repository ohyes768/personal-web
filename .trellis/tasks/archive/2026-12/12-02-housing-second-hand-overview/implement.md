# 滨江二手房全览 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Deliver the approved second-hand housing overview.

**Architecture:** A read-only FastAPI endpoint composes directory, price and rent snapshots. Next.js consumes the result in an isolated view.

**Tech Stack:** Python, FastAPI, pytest, TypeScript, React, Next.js.

- [x] Add `backend/housing-map/tests/test_second_hand_overview.py`: fixtures covering missing months, distinct release dates, zero counts, equal-weight aggregation and missing rent. Four API tests reproduced 404 before implementation.
- [x] Implement `backend/housing-map/src/services/second_hand_overview.py` and connect `backend/housing-map/src/api/routes.py`. Windows full backend suite: `PYTHONUTF8=1 .venv/Scripts/python.exe -m pytest tests/ --basetemp=.pytest-tmp-second-hand-final -q --tb=short` → 1,376 passed. An initial registry compatibility regression was fixed: code that bypasses the registry constructor remains writable by default.
- [x] Add `apps/housing-map/src/components/community/SecondHandOverview.tsx` and connect the existing market tab in `apps/housing-map/src/app/page.tsx`. `node --test tests/*.test.cjs` → 207 passed; `npm run lint` and `BUILD_EXPORT=1 npm run build` (including TypeScript) passed.
- [x] Review final cross-layer diff and check no map/dashboard behavior changes. Follow-up fixes: Shanghai capture dates, approved tab label, and independent signed-count retention on partial refresh. No data migration or deployment.
- [x] After review fixes: frontend 207 tests + lint + TypeScript/static build passed. Backend 69 focused tests passed. Latest full Windows suite: 1,377 passed, one timeout in `test_job_file_updates_per_seed_with_next_community`; isolated rerun with its rental-refresh suite and the overview suite: 27 passed. Local seed has no admitted second-hand communities; empty state checked with local snapshot, populated data checked with fixtures.
