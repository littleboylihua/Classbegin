# ClassBegin — Offline-First Self-Study Bell App & Python AI Scheduling Engine

[中文](README.md) | [English](README_EN.md)

[![Backend Tests](https://img.shields.io/badge/Backend%20Pytest-60%20passed-2ea44f)](#testing--evaluation)
[![Mobile Tests](https://img.shields.io/badge/Mobile%20Jest-50%20passed-2ea44f)](#testing--evaluation)
[![TypeScript](https://img.shields.io/badge/TypeScript-strict%200%20errors-3178c6)](#testing--evaluation)
[![AI Evals](https://img.shields.io/badge/AI%20Eval%20Suite-36%20cases-8957e5)](#automated-ai-evaluation-suite)

---

## 1. Overview & Motivation

Self-learners studying alone often struggle with two intertwined problems: **maintaining a disciplined daily rhythm** without school bells, and **breaking down dense exam syllabi or textbooks into realistic 50-minute lessons** that adapt when plans slip.

**ClassBegin** combines an **offline-first mobile timetable & school-bell client** with a decoupled **Python FastAPI AI engine**:
- **Mobile Client (`mobile/` — React Native + Expo Dev Build + TypeScript + SQLite)**: Runs 100% offline with zero server dependency. Features a fully customizable **9-segment daily routine** (wake-up, breakfast, morning reading, morning classes, lunch, nap, afternoon classes, dinner, evening self-study), **50-minute lessons + 10-minute breaks (8 lessons/day default)**, a repeating Mon–Sun timetable, live classroom countdown & check-in, and OS-level Android exact-alarm bell notifications.
- **Python AI Engine (`backend/` — FastAPI + LangGraph + Structure-Aware RAG + Pytest Evals)**: Runs locally at zero fixed server cost via any OpenAI-compatible provider (DeepSeek, Qwen, OpenAI, Ollama). Implements **constraint-verified schedule planning with self-repair**, **sandboxed Tool Calling natural-language edits**, **structure-aware PDF/Markdown RAG syllabus decomposition**, **deterministic-first weekly reflection**, and a **36-case automated evaluation suite**.

---

## 2. System Architecture

```mermaid
flowchart TB
    subgraph Mobile["Mobile App (React Native + Expo Dev Build + TypeScript, Offline-First)"]
        UI["5 Screens\nClassroom Board / Weekly Timetable / Schedule Editor / Stats / AI Assistant & Diff Modal"]
        Engine["Pure TS Schedule Engine\nValidation / Duration Cascade / 48h Rolling Bell Queue"]
        Bell["Native Bell Bridge\n@notifee/react-native (Android AlarmManager + 4 custom WAV channels)\n+ expo-av foreground dedupe + Android 14+ inexact fallback & permission checks"]
        DB[("Mobile SQLite (Source of Truth)\nTemplates / Weekly Assignments / Attendance / Undo Snapshots / Preferences")]
        Sync["AI Sync Client\ncamelCase↔snake_case Serializers / Chunk-Safe SSE + UTF-8 Decoder\nOffline Health Probe / Snapshot-First Atomic Apply"]
    end

    subgraph Backend["Python AI Engine (FastAPI + Python 3.12 + LangGraph)"]
        API["FastAPI Layer (REST + SSE)\nPooled LLM Client + Lifespan Shutdown"]
        RAG["Structure-Aware RAG\nPDF/MD/TXT TOC & Heading Chunker (≤20MB / 300 pages)\nSQLite CJK+English TF-IDF Cosine Index / 50m Syllabus Backlog"]
        Agent["Scheduling & Editing Agents\nLangGraph: Plan → Deterministic Verifier → Self-Repair (≤3 retries)\n+ Sandboxed Tool Calling Editor"]
        Reflect["Weekly Reflection Agent\nDeterministic Python Metrics + Low-Data Anti-Hallucination Guard (<3 logs)"]
        PyStore[("Backend SQLite Workspace\nSyllabus Backlog / Multi-Turn Chat Sessions / RAG Chunk Index")]
        Eval["36-Case Automated Eval Suite\nObservingLLMClient Telemetry / Multi-Model Benchmark Runner"]
    end

    LLM["OpenAI-Compatible LLM API\nDeepSeek / Qwen / OpenAI / Ollama"]

    UI --> Engine --> DB
    Engine --> Bell
    UI --> Sync --> DB
    Sync -- "LAN HTTP/SSE (Optional; offline core unaffected)" --> API
    API --> RAG & Agent & Reflect
    RAG & Agent --> PyStore
    Agent & Reflect & RAG --> LLM
    Eval --> Agent & RAG
```

---

## 3. Key AI & Systems Engineering Highlights

### 3.1 Deterministic Safety Gate + LangGraph Self-Repair (`Plan → Verify → Repair`)
- **Problem**: Unconstrained LLMs frequently hallucinate overlapping time ranges, non-existent lesson slot IDs, or drop protected routine blocks (lunch/nap).
- **Solution**:
  - [`planner_graph.py`](backend/app/agents/planner_graph.py) orchestrates a bounded LangGraph state machine (`plan → verify → repair`, max `3` retries). Drafts are applied inside a deep-copied [`ScheduleSandbox`](backend/app/engine/sandbox.py) and validated by a pure-Python sweep-line verifier ([`verifier.py`](backend/app/engine/verifier.py)).
  - Structured `ValidationViolation` payloads are fed back to the model for targeted repair; exhausted retries fail cleanly with `proposal=None` rather than emitting corrupted schedules.
  - **Human-in-the-Loop + Atomic Undo**: The backend never writes mobile SQLite directly. Every proposal is reviewed in [`ScheduleDiffModal.tsx`](mobile/src/components/ScheduleDiffModal.tsx), re-validated locally on device, backed up into `schedule_snapshots`, and committed atomically ([`useAppStore.ts`](mobile/src/store/useAppStore.ts)) with one-tap Undo.

### 3.2 Sandboxed Tool Calling & Shared Template Scope Isolation (`template` vs `day_only`)
- 7 atomic tools ([`editor_tools.py`](backend/app/agents/editor_tools.py)) execute exclusively inside an in-memory sandbox, including Chinese subject abbreviation matching (e.g., `"高数"` → `"高等数学"`).
- Editing one weekday on a shared template (e.g., shortening Wednesday morning reading) automatically clones a dedicated day template (`scope="day_only"`) without mutating other weekdays. Slot reductions preserve assignments by `slot_index` and surface overflow courses persistently in the timetable UI instead of cascade-deleting data.
- Bounded tool loops (`max_tool_steps = 6`) reject incomplete/exhausted runs instead of emitting half-applied proposals ([`chat_editor.py`](backend/app/agents/chat_editor.py)).

### 3.3 Structure-Aware RAG & 50-Minute Syllabus Backlog
- Streaming upload validation rejects payloads `> 20 MB` (`413`) and PDFs `> 300 pages` (`422`) before heavy extraction ([`api/syllabus.py`](backend/app/api/syllabus.py), [`parser.py`](backend/app/rag/parser.py)).
- Extracts PDF TOC trees or Markdown heading hierarchies into `source_ref` trails (`Chapter > Section`), falls back cleanly on TOC-less PDFs, and evenly partitions `> 50`-section textbooks so tail chapters are never truncated ([`decomposer.py`](backend/app/rag/decomposer.py)).
- [`LocalChunkIndex`](backend/app/rag/vector_store.py) provides deterministic SQLite-backed CJK bigram + English TF-IDF cosine retrieval scoped by `section_id` (with an optional embedding hook), offloading sync I/O via `anyio.to_thread.run_sync` and cleaning up orphan chunks on failure.
- Confirming a schedule proposal on mobile automatically transitions referenced pending backlog items to `scheduled` ([`AiAssistantScreen.tsx`](mobile/src/screens/AiAssistantScreen.tsx)).

### 3.4 Deterministic-First Weekly Reflection
- [`reflection.py`](backend/app/agents/reflection.py) computes attendance rates, on-time rates, best/worst slots, and overloaded subjects deterministically in Python before calling the LLM, short-circuiting into `low_data_mode` when `< 3` logs exist to eliminate fabricated behavioral insights.

### 3.5 Offline-First Mobile Reliability
- Pure TypeScript 48-hour rolling bell queue ([`bellQueue.ts`](mobile/src/domain/bellQueue.ts)) handles Sunday `23:55` week-boundary rollovers and persisted holiday mute (`app_preferences`).
- Bundles 4 CC0 synthesized WAV school bells via an Expo config plugin ([`withBellSounds.js`](mobile/plugins/withBellSounds.js)), gracefully falls back to inexact triggers when Android 14+ `SCHEDULE_EXACT_ALARM` is not yet granted ([`bellScheduler.ts`](mobile/src/services/bellScheduler.ts)), skips stale timestamps, and prevents foreground double-ringing.

---

## 4. Automated AI Evaluation Suite

Located in [`backend/evals/`](backend/evals/), the benchmark suite contains **36 realistic Chinese self-study test cases** (6 categories × 6 cases):
`standard_8h_plan`, `extreme_duration_cascade`, `scope_day_only_vs_template`, `conflict_self_repair`, `syllabus_decomposition`, and `ambiguous_clarification`.

An [`ObservingLLMClient`](backend/evals/runner.py) telemetry proxy intercepts underlying `ValidationError` / `JSONDecodeError` / runtime exceptions even when agents handle errors internally, ensuring `Schema Valid Rate` is never inflated.

### Offline Deterministic Baseline (`--mode mock`)

| Metric | `mock-baseline` | Notes |
| :--- | ---: | :--- |
| Passed Cases | **36/36 (100.0%)** | All 6 categories passing |
| Schema Valid Rate | **100.0%** | Measured via `ObservingLLMClient` |
| Pass@1 | **80.6%** | `conflict_self_repair` injects first-attempt violations |
| Pass@Repair | **97.2%** | 35/36 repaired cleanly; 1 intentional unrecoverable guard |
| Tool Calling Accuracy | **100.0%** | Verifies tool selection & `scope` parameters |
| P50 / P95 Latency | **3.54 ms / 9.51 ms** | Engine overhead without network |

### Live Multi-Model Comparison (`--mode live`)
> After configuring an OpenAI-compatible key in `backend/.env`, run:
> ```powershell
> cd backend
> .\.venv\Scripts\python.exe -m evals.runner --mode live --models deepseek-chat,qwen-plus --out ..\docs\eval-report-live.md --json-out ..\docs\eval-report-live.json
> ```

---

## 5. Testing & Quickstart

### Backend (FastAPI + Pytest + Evals)

```powershell
cd backend
python -m venv .venv
.\.venv\Scripts\pip.exe install -e ".[dev]"
Copy-Item .env.example .env

# Run 60 backend unit & integration tests
.\.venv\Scripts\pytest.exe -v

# Run 36-case offline eval suite
.\.venv\Scripts\python.exe -m evals.runner --mode mock --models mock-baseline

# Start local API server (Swagger at http://127.0.0.1:8000/docs)
.\.venv\Scripts\uvicorn.exe app.main:app --host 0.0.0.0 --port 8000 --reload
```

### Mobile (React Native + Jest + TypeScript)

```powershell
cd mobile
npm install

# Run 50 Jest tests (sql.js real SQLite) & strict typecheck
npm test
npx tsc --noEmit

# Build Android Development Build (requires Android Studio / JDK / adb)
npx expo prebuild --platform android
npx expo run:android
```

---

## 6. Architecture & Planning Docs
- System & Product Design Spec: [docs/superpowers/specs/2026-12-11-self-study-bell-app-design.md](docs/superpowers/specs/2026-12-11-self-study-bell-app-design.md)
- Phase 1 Implementation Plan: [docs/superpowers/plans/2026-12-11-phase1-mobile-offline-core.md](docs/superpowers/plans/2026-12-11-phase1-mobile-offline-core.md)
- Phase 2 & 3 Implementation Plan: [docs/superpowers/plans/2026-12-11-phase2-3-python-ai-engine.md](docs/superpowers/plans/2026-12-11-phase2-3-python-ai-engine.md)
