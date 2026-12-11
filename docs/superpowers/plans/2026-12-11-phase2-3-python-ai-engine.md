# Phase 2 & 3: Python FastAPI AI Engine, Eval Suite & Mobile AI Integration Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Build the standalone Python FastAPI AI engine (deterministic schedule verifier, LangGraph `Plan → Verify → Repair` scheduler, sandboxed Tool Calling editor, structure-aware PDF/MD/TXT RAG syllabus backlog, weekly reflection agent, and 30+ case Pytest Eval suite) and integrate it into the React Native app with SSE streaming, Diff preview, undo snapshots, and offline graceful degradation.

**Architecture:** The Python backend (`backend/`) runs locally on Windows at zero server cost and talks to any OpenAI-compatible LLM via `.env`. It owns uploaded study documents, parsed syllabus task pools (`syllabus_documents`/`syllabus_items`), local vector chunks, and multi-turn chat sessions, while **never mutating mobile SQLite directly**: every planning, editing, or reflection workflow runs inside an in-memory dry-run sandbox, passes a pure-Python deterministic verifier (with ≤3 self-repair retries), and emits a validated `SchedulePlanProposal` (Diff) over REST/SSE for mobile preview and transactional confirmation.

**Tech Stack:** Python 3.11+, FastAPI, Uvicorn, Pydantic v2, `openai` Python SDK, `langgraph`, `pymupdf` (`fitz`), local SQLite (`sqlite3`), local vector search (Chroma or `sqlite-vec` with deterministic keyword/TOC fallback), `pytest`, React Native TypeScript AI client.

**Spec:** `docs/superpowers/specs/2026-12-11-self-study-bell-app-design.md`

## Global Constraints

- Zero fixed server cost: runs locally on Windows via Uvicorn; LLM configured through OpenAI-compatible `base_url` + `api_key` + `model` in `backend/.env` (never hardcoded).
- Data Ownership: Mobile SQLite is authoritative for schedule/attendance/snapshots; Python backend owns uploaded files, syllabus backlog, vector chunks, and chat sessions.
- Deterministic Safety Gate: Every `SchedulePlanProposal` must pass pure-Python validation (`0 <= start_min < end_min <= 1440`, zero overlap, valid `slot_index`, protected routines intact, target hours met) with at most `3` self-repair retries before failing cleanly.
- RAG Limits: Support short outlines (1–10 pages) and full study PDFs up to `20 MB` / `300` pages via TOC/heading-aware chunking with `source_ref` provenance.
- Eval Suite: `30–50` test cases computing `Schema 合规率`, `Pass@1`, `Pass@Repair`, `Tool Calling 参数准确率`, `P50/P95 延迟`, and `Token 成本`, runnable in deterministic mock mode (CI) and live multi-model mode.
- Mobile Offline Resilience: `/api/v1/health` failure gracefully disables AI entry points without degrading offline timetable/bell features; applying any AI proposal writes a `schedule_snapshots` backup first.

## Review Focus

1. **LLM repair exhaustion:** When the LLM keeps emitting overlapping time blocks or non-existent `slot_index` across all `3` self-repair retries, `planner_graph` must stop cleanly and return structured error details rather than looping infinitely or returning an unvalidated proposal. (Pinned in Task 3)
2. **Sandbox isolation & `day_only` scope in Tool Calling:** Natural-language edits like "把周三早读缩到 25 分钟" on a shared Mon–Fri template must clone only Wednesday (`scope="day_only"`) in the dry-run sandbox without touching other weekdays or mutating persisted state prior to mobile confirmation. (Pinned in Task 4)
3. **Oversized or TOC-less PDF uploads:** Uploads exceeding `20 MB` or `300` pages must fail fast with HTTP `413`/`422`; PDFs lacking an embedded TOC must gracefully fall back to heading/paragraph chunking instead of crashing. (Pinned in Task 5)
4. **Low-data weekly reflection:** Passing `0` attendance logs (or 1 partial day) to `/api/v1/reflection/weekly` must return exact deterministic stats (`total_logged: 0`) and a clean low-data guidance response without hallucinating lateness patterns. (Pinned in Task 6)
5. **Mobile offline degradation & snapshot-first AI apply:** If `/api/v1/health` fails/times out, mobile marks AI offline while keeping local screens functional; confirming an AI `SchedulePlanProposal` always saves a `schedule_snapshots` backup before committing new assignments/blocks. (Pinned in Task 8)

---

## File Structure

- `backend/pyproject.toml`, `backend/.env.example`, `backend/app/config.py`: Dependencies, settings loader (`OPENAI_BASE_URL`, `OPENAI_API_KEY`, `OPENAI_MODEL`, `DATA_DIR`).
- `backend/app/schemas/schedule.py`: Pydantic v2 contracts mirroring mobile SQLite models (`ScheduleTemplateDTO`, `TimeBlockDTO`, `WeeklyAssignmentDTO`, `AttendanceLogDTO`, `ScheduleSnapshotDTO`, `ScheduleDiffOp`, `SchedulePlanProposal`, `ValidationViolation`).
- `backend/app/llm/client.py`: OpenAI-compatible async wrapper supporting structured output, tool calling, token/latency tracking, and clean mock injection for tests/evals.
- `backend/app/engine/verifier.py`: Pure-Python `verify_schedule_state` deterministic hard-constraint validator.
- `backend/app/engine/sandbox.py`: In-memory dry-run `ScheduleSandbox` implementing atomic mutations (`update_time_block`, `batch_update_class_duration`, `assign_course`, `swap_courses`, `clear_slot`) with `template` vs `day_only` cloning and diff generation.
- `backend/app/storage/db.py`: Backend SQLite store for `syllabus_documents`, `syllabus_items`, `chat_sessions`, `chat_messages`.
- `backend/app/agents/planner_graph.py`: LangGraph `plan -> verify -> repair` (max 3 retries) workflow producing `SchedulePlanProposal` + SSE progress events.
- `backend/app/agents/editor_tools.py`, `backend/app/agents/chat_editor.py`: Tool schemas bound to `ScheduleSandbox` + multi-turn Tool Calling loop.
- `backend/app/rag/parser.py`, `backend/app/rag/vector_store.py`, `backend/app/rag/decomposer.py`: Structure-aware PDF/MD/TXT parser (≤20MB / ≤300 pages, TOC + heading fallback), local chunk index, and 50-minute syllabus backlog decomposer.
- `backend/app/agents/reflection.py`: Deterministic attendance aggregator + LLM reflection & next-week adjustment proposal generator.
- `backend/app/api/schedule.py`, `backend/app/api/syllabus.py`, `backend/app/api/reflection.py`, `backend/app/main.py`: FastAPI routers for all Spec Section 7.2 endpoints.
- `backend/evals/dataset.json`, `backend/evals/metrics.py`, `backend/evals/runner.py`: 36-case Eval suite with mock & live multi-model Markdown/JSON report generation.
- `mobile/src/services/aiClient.ts`, `mobile/src/components/ScheduleDiffModal.tsx`, `mobile/src/screens/AiAssistantScreen.tsx`: Mobile SSE/REST client, Diff confirmation & undo integration, syllabus pool viewer, and weekly reflection UI.

---

### Task 1: Backend Scaffolding, Pydantic Contracts & OpenAI-Compatible Client

**Files:**
- Create: `backend/pyproject.toml`
- Create: `backend/.env.example`
- Create: `backend/app/config.py`
- Create: `backend/app/schemas/schedule.py`
- Create: `backend/app/llm/client.py`
- Create: `backend/app/main.py`
- Test: `backend/tests/test_health_and_schemas.py`

**Interfaces:**
- Consumes: Spec Section 7.1 & 7.2 field definitions
- Produces:
  - `Settings` in `backend/app/config.py`
  - All Pydantic DTOs (`ScheduleStateDTO`, `SchedulePlanProposal`, `ValidationViolation`, `EditScope`) in `backend/app/schemas/schedule.py`
  - `LLMClient` protocol + `OpenAICompatibleClient` (`complete_structured`, `complete_with_tools`, returning `(result, UsageStats)`) in `backend/app/llm/client.py`
  - `GET /api/v1/health` returning `{"status": "ok", "model": str}` in `backend/app/main.py`

- [ ] **Step 1: Write the failing test in `backend/tests/test_health_and_schemas.py`**

```python
from fastapi.testclient import TestClient
from app.main import app
from app.schemas.schedule import TimeBlockDTO, SchedulePlanProposal

def test_health_endpoint():
    client = TestClient(app)
    resp = client.get("/api/v1/health")
    assert resp.status_code == 200
    body = resp.json()
    assert body["status"] == "ok"
    assert "model" in body

def test_time_block_dto_rejects_out_of_bounds():
    import pytest
    with pytest.raises(Exception):
        TimeBlockDTO(
            id="b1", template_id="t1", section_group="wakeup",
            block_type="routine", title="起床", start_min=1500, end_min=1520, sort_order=1,
        )
```

- [ ] **Step 2: Run test to verify it fails**

Run: `cd backend; pytest tests/test_health_and_schemas.py -v`
Expected: FAIL with `ModuleNotFoundError`.

- [ ] **Step 3: Implement scaffolding, `config.py`, `schemas/schedule.py`, `llm/client.py`, and `main.py`**

Set up `pyproject.toml` (`fastapi`, `uvicorn`, `pydantic>=2`, `pydantic-settings`, `openai`, `langgraph`, `pymupdf`, `python-multipart`, `pytest`, `httpx`). Define DTOs matching mobile SQLite schema fields and `OpenAICompatibleClient` capturing prompt/completion tokens and elapsed latency.

- [ ] **Step 4: Run test to verify it passes**

Run: `cd backend; pytest tests/test_health_and_schemas.py -v`
Expected: PASS.

- [ ] **Step 5: Commit**

```powershell
git add backend/
git commit -m "feat(backend): scaffold FastAPI AI engine, Pydantic schemas, and OpenAI-compatible client"
```

---

### Task 2: Deterministic Schedule Verifier & Dry-Run Sandbox

**Files:**
- Create: `backend/app/engine/verifier.py`
- Create: `backend/app/engine/sandbox.py`
- Test: `backend/tests/test_verifier_and_sandbox.py`

**Interfaces:**
- Consumes: `ScheduleStateDTO`, `TimeBlockDTO`, `WeeklyAssignmentDTO`, `ValidationViolation`, `ScheduleDiffOp` from `backend/app/schemas/schedule.py`
- Produces:
  - `verify_schedule_state(state: ScheduleStateDTO, protected_groups: set[str] | None = None, target_daily_lessons: int | None = None) -> list[ValidationViolation]`
  - `ScheduleSandbox(initial_state: ScheduleStateDTO)` with methods: `inspect_schedule(day_of_week)`, `update_time_block(day_of_week, block_id, start_min, end_min, scope, bell_enabled)`, `batch_update_class_duration(day_of_week, duration_min, break_min, scope)`, `assign_course(day_of_week, slot_index, subject, task_detail, source_ref, syllabus_item_id, color_hex)`, `swap_courses(day_a, slot_a, day_b, slot_b)`, `clear_slot(day_of_week, slot_index)`, `build_proposal(summary: str, reasoning: str) -> SchedulePlanProposal`

- [ ] **Step 1: Write the failing tests in `backend/tests/test_verifier_and_sandbox.py`**

Test:
- `verify_schedule_state` returns empty list on valid default 9-segment 8-lesson schedule; returns `OVERLAP`, `INVALID_RANGE`, `INVALID_SLOT_INDEX`, `MISSING_PROTECTED_ROUTINE`, and `LESSON_COUNT_MISMATCH` on respective violations.
- `ScheduleSandbox.update_time_block(..., day_of_week=3, scope="day_only")` clones Wednesday's template without mutating Mon/Tue/Thu/Fri and keeps `initial_state` unmodified.
- `ScheduleSandbox.build_proposal(...)` produces accurate diff operations and passes `verify_schedule_state`.

- [ ] **Step 2: Run test to verify it fails**

Run: `cd backend; pytest tests/test_verifier_and_sandbox.py -v`
Expected: FAIL with `ModuleNotFoundError`.

- [ ] **Step 3: Implement `backend/app/engine/verifier.py` and `backend/app/engine/sandbox.py`**

Deep-copy `initial_state` inside `ScheduleSandbox` so dry-run operations never mutate inputs; mirror mobile's `day_only` template cloning and `slot_index` preservation semantics identically.

- [ ] **Step 4: Run test to verify it passes**

Run: `cd backend; pytest tests/test_verifier_and_sandbox.py -v`
Expected: PASS.

- [ ] **Step 5: Commit**

```powershell
git add backend/app/engine/ backend/tests/test_verifier_and_sandbox.py
git commit -m "feat(backend): add deterministic schedule verifier and dry-run sandbox"
```

---

### Task 3: LangGraph `Plan → Verify → Repair` Scheduler & SSE Endpoint

**Files:**
- Create: `backend/app/agents/planner_graph.py`
- Create: `backend/app/api/schedule.py`
- Modify: `backend/app/main.py` (register `schedule` router)
- Test: `backend/tests/test_planner_graph.py`

**Interfaces:**
- Consumes: `LLMClient`, `ScheduleStateDTO`, `SchedulePlanProposal`, `verify_schedule_state`, `ScheduleSandbox`
- Produces:
  - `run_schedule_planner(state, goal, syllabus_items, llm_client, max_retries=3) -> AsyncIterator[PlannerStreamEvent]`
  - `POST /api/v1/schedule/generate` (SSE stream yielding `stage`, `violation`, `proposal`, or `error` events)

- [ ] **Step 1: Write the failing tests in `backend/tests/test_planner_graph.py`**

Using a scripted mock `LLMClient`:
- Case 1 (Pass@1): First LLM response is valid → completes in 1 attempt with `repair_attempts == 0` and valid `SchedulePlanProposal`.
- Case 2 (Pass@Repair): First LLM response emits an invalid `slot_index = 99` → Verifier catches it → second attempt fixes it → succeeds with `repair_attempts == 1`.
- Case 3 (**Review Focus #1**): LLM emits overlapping/invalid plans on initial call + all `3` retries → graph halts cleanly with `status == "failed"`, `repair_attempts == 3`, non-empty `violations`, and `proposal is None`.
- Case 4 (SSE API): `POST /api/v1/schedule/generate` streams `text/event-stream` with final `proposal` JSON event.

- [ ] **Step 2: Run test to verify it fails**

Run: `cd backend; pytest tests/test_planner_graph.py -v`
Expected: FAIL with `ModuleNotFoundError`.

- [ ] **Step 3: Implement `planner_graph.py` and `POST /api/v1/schedule/generate` in `api/schedule.py`**

Build a LangGraph `StateGraph` with nodes `plan`, `verify`, `repair`, and conditional edge (`valid -> END`, `invalid & retries < 3 -> repair`, `retries >= 3 -> END`). Emit structured SSE events at each node transition.

- [ ] **Step 4: Run test to verify it passes**

Run: `cd backend; pytest tests/test_planner_graph.py -v`
Expected: PASS.

- [ ] **Step 5: Commit**

```powershell
git add backend/app/agents/planner_graph.py backend/app/api/schedule.py backend/app/main.py backend/tests/test_planner_graph.py
git commit -m "feat(backend): add LangGraph Plan-Verify-Repair schedule planner with SSE streaming"
```

---

### Task 4: Sandboxed Tool Calling Natural-Language Editor & Session Store

**Files:**
- Create: `backend/app/storage/db.py`
- Create: `backend/app/agents/editor_tools.py`
- Create: `backend/app/agents/chat_editor.py`
- Modify: `backend/app/api/schedule.py` (add `POST /api/v1/schedule/chat-edit`)
- Test: `backend/tests/test_chat_editor.py`

**Interfaces:**
- Consumes: `ScheduleSandbox`, `verify_schedule_state`, `LLMClient`
- Produces:
  - `BackendStore` in `backend/app/storage/db.py` (`init_db`, `save_chat_message`, `get_chat_history`, plus syllabus tables for Task 5)
  - `EDITOR_TOOL_SCHEMAS` and `execute_editor_tool(name, args, sandbox)` in `backend/app/agents/editor_tools.py`
  - `run_chat_edit(session_id, user_message, state, llm_client, store) -> AsyncIterator[ChatEditStreamEvent]`
  - `POST /api/v1/schedule/chat-edit` (SSE)

- [ ] **Step 1: Write the failing tests in `backend/tests/test_chat_editor.py`**

Test with mock `LLMClient` returning tool-call sequences:
- **Review Focus #2**: User sends `"把周三下午第三节换成刷算法，早读缩到 25 分钟"` → LLM invokes `assign_course(day_of_week=3, slot_index=6, subject="算法刷题", ...)` and `update_time_block(day_of_week=3, ..., scope="day_only")` → sandbox clones Wednesday only, verifies zero violations, returns `SchedulePlanProposal` leaving Mon/Tue/Thu/Fri untouched, and persists turn in `BackendStore` for follow-up turns.
- Multi-turn memory: Follow-up message in same `session_id` receives prior history from `BackendStore`.

- [ ] **Step 2: Run test to verify it fails**

Run: `cd backend; pytest tests/test_chat_editor.py -v`
Expected: FAIL with `ModuleNotFoundError`.

- [ ] **Step 3: Implement `storage/db.py`, `editor_tools.py`, `chat_editor.py`, and `/api/v1/schedule/chat-edit`**

Define OpenAI tool JSON schemas for `inspect_schedule`, `update_time_block`, `batch_update_class_duration`, `assign_course`, `swap_courses`, `clear_slot`, and `pull_syllabus_tasks`. Run tool loop (max 6 tool steps), validate final sandbox state with `verify_schedule_state`, and stream text reply + validated `SchedulePlanProposal`.

- [ ] **Step 4: Run test to verify it passes**

Run: `cd backend; pytest tests/test_chat_editor.py -v`
Expected: PASS.

- [ ] **Step 5: Commit**

```powershell
git add backend/app/storage/ backend/app/agents/editor_tools.py backend/app/agents/chat_editor.py backend/app/api/schedule.py backend/tests/test_chat_editor.py
git commit -m "feat(backend): add sandboxed Tool Calling timetable editor and chat session store"
```

---

### Task 5: Structure-Aware RAG Pipeline & Syllabus Backlog API

**Files:**
- Create: `backend/app/rag/parser.py`
- Create: `backend/app/rag/vector_store.py`
- Create: `backend/app/rag/decomposer.py`
- Create: `backend/app/api/syllabus.py`
- Modify: `backend/app/main.py` (register `syllabus` router)
- Test: `backend/tests/test_rag_syllabus.py`

**Interfaces:**
- Consumes: `BackendStore`, `LLMClient`
- Produces:
  - `parse_study_document(filename: str, content: bytes, max_bytes=20*1024*1024, max_pages=300) -> ParsedDocument` in `parser.py`
  - `LocalChunkIndex` (`index_document`, `search(doc_id, query, top_k=5)`) in `vector_store.py`
  - `decompose_to_backlog(doc: ParsedDocument, lesson_minutes: int, llm_client: LLMClient) -> list[SyllabusItemDTO]` in `decomposer.py`
  - `POST /api/v1/syllabus/upload`, `GET /api/v1/syllabus`, `PATCH /api/v1/syllabus/{item_id}` in `api/syllabus.py`

- [ ] **Step 1: Write the failing tests in `backend/tests/test_rag_syllabus.py`**

Test:
- Markdown outline parsing extracts chapter tree (`H1/H2/H3`) and produces `source_ref` strings (`"第2章 导数 > 2.1 定义"`).
- **Review Focus #3**: Uploading a payload >20MB or a synthetic 301-page PDF fails fast with `DocumentTooLargeError` (HTTP `413`/`422`); uploading a valid PyMuPDF-generated PDF with **no embedded TOC** falls back to paragraph/heading chunking without error.
- `POST /api/v1/syllabus/upload` → `GET /api/v1/syllabus` returns persisted `pending` 50-minute backlog items → `PATCH /api/v1/syllabus/{item_id}` updates status to `completed`.

- [ ] **Step 2: Run test to verify it fails**

Run: `cd backend; pytest tests/test_rag_syllabus.py -v`
Expected: FAIL with `ModuleNotFoundError`.

- [ ] **Step 3: Implement `parser.py`, `vector_store.py`, `decomposer.py`, and `api/syllabus.py`**

Extract PyMuPDF TOC (`doc.get_toc()`) or Markdown headings first; fall back cleanly to paragraph-window chunking when TOC is absent; persist chunks in local index (Chroma or SQLite FTS/embedding store with deterministic local fallback so unit tests run offline without external embedding keys); decompose chapters into 50-minute backlog tasks linked to `source_ref`.

- [ ] **Step 4: Run test to verify it passes**

Run: `cd backend; pytest tests/test_rag_syllabus.py -v`
Expected: PASS.

- [ ] **Step 5: Commit**

```powershell
git add backend/app/rag/ backend/app/api/syllabus.py backend/app/main.py backend/tests/test_rag_syllabus.py
git commit -m "feat(backend): add structure-aware RAG document parser, vector index, and syllabus backlog API"
```

---

### Task 6: Weekly Attendance Aggregation & Self-Discipline Reflection Agent

**Files:**
- Create: `backend/app/agents/reflection.py`
- Create: `backend/app/api/reflection.py`
- Modify: `backend/app/main.py` (register `reflection` router)
- Test: `backend/tests/test_reflection.py`

**Interfaces:**
- Consumes: `AttendanceLogDTO`, `ScheduleStateDTO`, `SchedulePlanProposal`, `LLMClient`, `verify_schedule_state`
- Produces:
  - `aggregate_attendance_metrics(logs: list[AttendanceLogDTO]) -> AttendanceMetricsDTO`
  - `generate_weekly_reflection(logs, state, llm_client) -> WeeklyReflectionResponse`
  - `POST /api/v1/reflection/weekly`

- [ ] **Step 1: Write the failing tests in `backend/tests/test_reflection.py`**

Test:
- `aggregate_attendance_metrics` accurately computes overall completion rate, on-time rate, per-subject completion rate, and worst-performing `slot_index` (e.g., slot 4 afternoon slump).
- **Review Focus #4**: Calling `POST /api/v1/reflection/weekly` with `logs=[]` returns `metrics.total_logged == 0`, `low_data_mode == True`, `adjustment_proposal is None`, and never calls LLM with fabricated stats.
- With 14 realistic logs showing afternoon slot 4 missed 4/5 times, returns validated `WeeklyReflectionResponse` with an optional `SchedulePlanProposal` verified by `verify_schedule_state`.

- [ ] **Step 2: Run test to verify it fails**

Run: `cd backend; pytest tests/test_reflection.py -v`
Expected: FAIL with `ModuleNotFoundError`.

- [ ] **Step 3: Implement `reflection.py` and `api/reflection.py`**

Compute all numeric statistics deterministically in Python first; short-circuit cleanly when `len(logs) < 3` (`low_data_mode = True`); otherwise pass aggregated metrics + user notes to LLM and validate any proposed next-week schedule tweak via `ScheduleSandbox` + `verify_schedule_state`.

- [ ] **Step 4: Run test to verify it passes**

Run: `cd backend; pytest tests/test_reflection.py -v`
Expected: PASS.

- [ ] **Step 5: Commit**

```powershell
git add backend/app/agents/reflection.py backend/app/api/reflection.py backend/app/main.py backend/tests/test_reflection.py
git commit -m "feat(backend): add deterministic attendance aggregation and weekly reflection agent"
```

---

### Task 7: Automated 30+ Case Pytest Eval Suite & Multi-Model Report Runner

**Files:**
- Create: `backend/evals/dataset.json` (36 labeled test cases across 6 categories)
- Create: `backend/evals/metrics.py`
- Create: `backend/evals/runner.py`
- Test: `backend/tests/test_eval_smoke.py`

**Interfaces:**
- Consumes: `run_schedule_planner`, `run_chat_edit`, `decompose_to_backlog`, `verify_schedule_state`
- Produces:
  - `EvalSummary` (`schema_valid_rate`, `pass_at_1_rate`, `pass_at_repair_rate`, `tool_accuracy`, `p50_latency_ms`, `p95_latency_ms`, `avg_tokens`)
  - CLI runner `python -m evals.runner --mode mock|live --models ... --out report.md`

- [ ] **Step 1: Write the failing test in `backend/tests/test_eval_smoke.py`**

Assert `dataset.json` contains `>= 30` valid cases covering all 6 categories (`standard_8h_plan`, `extreme_duration_cascade`, `scope_day_only_vs_template`, `conflict_self_repair`, `syllabus_decomposition`, `ambiguous_clarification`), and running `run_eval_suite(mode="mock")` produces a complete `EvalSummary` and renders a Markdown comparison table with all 5 required metrics.

- [ ] **Step 2: Run test to verify it fails**

Run: `cd backend; pytest tests/test_eval_smoke.py -v`
Expected: FAIL with `ModuleNotFoundError`.

- [ ] **Step 3: Author `dataset.json` (36 cases), `metrics.py`, and `runner.py`**

Author 36 realistic Chinese self-study test cases (kaoyan, CS interview prep, IELTS, programming bootcamp) with deterministic assertions (expected tool names, expected `scope`, constraint checks, repair triggers) and build `runner.py` to output side-by-side Markdown + JSON reports for single or multiple models.

- [ ] **Step 4: Run full backend test suite including Eval smoke run**

Run: `cd backend; pytest -v`
Expected: All backend unit, integration, and eval smoke tests PASS.

- [ ] **Step 5: Commit**

```powershell
git add backend/evals/ backend/tests/test_eval_smoke.py
git commit -m "feat(backend): add 36-case AI Eval suite and multi-model report runner"
```

---

### Task 8: Mobile AI Client Integration (Health Probe, SSE Chat/Planner, Diff Preview & Undo)

**Files:**
- Create: `mobile/src/services/aiClient.ts`
- Create: `mobile/src/components/ScheduleDiffModal.tsx`
- Create: `mobile/src/screens/AiAssistantScreen.tsx`
- Modify: `mobile/src/store/useAppStore.ts` (add `aiOnline`, `probeAiHealth()`, `applyAiProposal(proposal)`)
- Modify: `mobile/App.tsx` (wire `AI 助手` tab)
- Test: `mobile/__tests__/services/aiClient.test.ts`

**Interfaces:**
- Consumes: Backend REST/SSE endpoints (`/api/v1/health`, `/api/v1/syllabus/upload`, `/api/v1/syllabus`, `/api/v1/schedule/generate`, `/api/v1/schedule/chat-edit`, `/api/v1/reflection/weekly`); `useAppStore` & `ScheduleRepository` from Phase 1
- Produces: Complete end-to-end mobile + AI workflow with offline fallback, Diff confirmation, and one-tap Undo.

- [ ] **Step 1: Write the failing tests in `mobile/__tests__/services/aiClient.test.ts`**

Test:
- **Review Focus #5a (Offline fallback)**: When `fetch('/api/v1/health')` rejects or times out, `probeAiHealth()` sets `aiOnline = false` without throwing and leaves local schedule/bell actions intact.
- **Review Focus #5b (Snapshot-first atomic apply)**: `applyAiProposal(proposal)` runs local `validateTimeBlocks`, saves a `schedule_snapshots` record with reason `"AI 修改前自动备份"`, applies the new blocks/assignments in SQLite, and triggers `syncBellQueue`; calling `undoLastSnapshot()` restores exact pre-AI state.
- SSE parser handles chunked `event: proposal\ndata: {...}\n\n` frames cleanly.

- [ ] **Step 2: Run test to verify it fails**

Run: `cd mobile; npm test -- __tests__/services/aiClient.test.ts`
Expected: FAIL with module not found.

- [ ] **Step 3: Implement `aiClient.ts`, `ScheduleDiffModal.tsx`, `AiAssistantScreen.tsx`, and wire `useAppStore.ts` + `App.tsx`**

- `aiClient.ts`: Implements typed REST + SSE clients and explicit camelCase (`mobile/src/domain/types.ts`) ↔ snake_case (Python Pydantic DTOs) serialization/deserialization helpers so mobile and backend contracts stay strictly aligned.
- `AiAssistantScreen`: Shows live connection badge (gracefully disabled with "AI 引擎未连接，离线课表与打铃正常使用" banner when offline), 3 sub-views: **自然语言排课/调课对话（流式 SSE）**、**大纲任务池上传与管理**、**本周自律复盘**。
- `ScheduleDiffModal`: Highlights added/changed/moved courses and modified time blocks before user clicks "确认应用（自动备份可撤销）".

- [ ] **Step 4: Run full test suites across both subsystems**

Run: `cd mobile; npm test; npx tsc --noEmit` and `cd backend; pytest -v`
Expected: Every test in both `mobile/` and `backend/` PASSES with zero TypeScript errors.

- [ ] **Step 5: Commit**

```powershell
git add mobile/src/services/aiClient.ts mobile/src/components/ScheduleDiffModal.tsx mobile/src/screens/AiAssistantScreen.tsx mobile/src/store/useAppStore.ts mobile/App.tsx mobile/__tests__/services/aiClient.test.ts
git commit -m "feat(mobile): integrate Python AI engine with SSE streaming, Diff preview, and offline fallback"
```
