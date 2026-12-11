from __future__ import annotations

import json
import subprocess
import sys
from pathlib import Path

import pytest

REQUIRED_CATEGORIES = {
    "standard_8h_plan",
    "extreme_duration_cascade",
    "scope_day_only_vs_template",
    "conflict_self_repair",
    "syllabus_decomposition",
    "ambiguous_clarification",
}


def test_eval_dataset_has_36_cases_across_all_6_categories():
    dataset_path = Path(__file__).resolve().parents[1] / "evals" / "dataset.json"
    assert dataset_path.exists(), f"Missing dataset at {dataset_path}"

    raw_cases = json.loads(dataset_path.read_text(encoding="utf-8"))
    assert isinstance(raw_cases, list)
    assert len(raw_cases) >= 30
    assert len(raw_cases) == 36

    seen_ids: set[str] = set()
    category_counts: dict[str, int] = {}
    for case in raw_cases:
        case_id = case["id"]
        assert isinstance(case_id, str) and case_id.strip()
        assert case_id not in seen_ids, f"Duplicate case id: {case_id}"
        seen_ids.add(case_id)

        category = case["category"]
        assert category in REQUIRED_CATEGORIES
        category_counts[category] = category_counts.get(category, 0) + 1

        task_type = case["task_type"]
        assert task_type in {"planner", "chat_edit", "syllabus"}
        if task_type == "syllabus":
            assert isinstance(case.get("document_markdown"), str) and case["document_markdown"].strip()
            assert isinstance(case.get("subject"), str) and case["subject"].strip()
        else:
            assert isinstance(case.get("prompt"), str) and case["prompt"].strip()

        assert isinstance(case.get("constraints"), dict)
        assert isinstance(case.get("expected"), dict)

    assert set(category_counts.keys()) == REQUIRED_CATEGORIES
    assert all(count == 6 for count in category_counts.values()), category_counts


@pytest.mark.asyncio
async def test_run_eval_suite_mock_produces_multi_model_summaries_and_triggers_repair():
    from evals.metrics import EvalSummary, render_markdown_report
    from evals.runner import run_eval_suite

    summaries = await run_eval_suite(mode="mock", models=["mock-v1", "mock-v2"])
    assert len(summaries) == 2
    assert [s.model_name for s in summaries] == ["mock-v1", "mock-v2"]

    for summary in summaries:
        assert isinstance(summary, EvalSummary)
        assert summary.mode == "mock"
        assert summary.total_cases == 36
        assert summary.passed_cases == 36
        assert summary.schema_valid_rate == pytest.approx(1.0)
        assert 0.0 < summary.pass_at_1_rate < summary.pass_at_repair_rate <= 1.0
        assert summary.tool_accuracy == pytest.approx(1.0)
        assert summary.p50_latency_ms > 0.0
        assert summary.p95_latency_ms >= summary.p50_latency_ms
        assert summary.avg_tokens > 0.0
        assert summary.total_estimated_cost_usd > 0.0
        assert set(summary.by_category.keys()) == REQUIRED_CATEGORIES

        repair_stats = summary.by_category["conflict_self_repair"]
        assert repair_stats["total"] == 6
        assert repair_stats["passed"] == 6
        assert repair_stats["repair_attempts"] >= 5
        assert repair_stats["pass_at_repair_rate"] > repair_stats["pass_at_1_rate"]

        cascade_stats = summary.by_category["extreme_duration_cascade"]
        assert cascade_stats["repair_attempts"] >= 1

    report = render_markdown_report(summaries)
    assert "mock-v1" in report
    assert "mock-v2" in report
    for label in (
        "Schema 合规率",
        "Pass@1",
        "Pass@Repair",
        "Tool Calling 参数准确率",
        "P50 / P95 延迟",
        "平均 Token 与估算成本",
    ):
        assert label in report
    for category in REQUIRED_CATEGORIES:
        assert category in report


def test_metrics_computation_and_cli_smoke(tmp_path: Path, monkeypatch: pytest.MonkeyPatch):
    from evals.metrics import CaseEvalResult, compute_eval_summary, render_markdown_report
    from evals.runner import main

    empty_summary = compute_eval_summary("empty-model", "mock", [])
    assert empty_summary.total_cases == 0
    assert empty_summary.schema_valid_rate == 0.0
    assert empty_summary.p95_latency_ms == 0.0

    sample_results = [
        CaseEvalResult(
            case_id="c1",
            category="standard_8h_plan",
            task_type="planner",
            schema_valid=True,
            passed_at_1=True,
            passed_at_repair=True,
            tool_expected=0,
            tool_matched=0,
            latency_ms=10.0,
            total_tokens=200,
            estimated_cost_usd=0.001,
            passed=True,
            repair_attempts=0,
        ),
        CaseEvalResult(
            case_id="c2",
            category="conflict_self_repair",
            task_type="planner",
            schema_valid=True,
            passed_at_1=False,
            passed_at_repair=True,
            tool_expected=0,
            tool_matched=0,
            latency_ms=30.0,
            total_tokens=400,
            estimated_cost_usd=0.002,
            passed=True,
            repair_attempts=1,
        ),
        CaseEvalResult(
            case_id="c3",
            category="scope_day_only_vs_template",
            task_type="chat_edit",
            schema_valid=False,
            passed_at_1=False,
            passed_at_repair=False,
            tool_expected=2,
            tool_matched=1,
            latency_ms=20.0,
            total_tokens=300,
            estimated_cost_usd=0.0015,
            passed=False,
            repair_attempts=0,
            error="bad schema",
        ),
    ]
    summary = compute_eval_summary("unit-model", "live", sample_results)
    assert summary.total_cases == 3
    assert summary.passed_cases == 2
    assert summary.schema_valid_rate == pytest.approx(2 / 3, abs=1e-4)
    assert summary.pass_at_1_rate == pytest.approx(1 / 3, abs=1e-4)
    assert summary.pass_at_repair_rate == pytest.approx(2 / 3, abs=1e-4)
    assert summary.tool_accuracy == pytest.approx(0.5)
    assert summary.p50_latency_ms == pytest.approx(20.0)
    assert summary.p95_latency_ms >= summary.p50_latency_ms
    assert summary.avg_tokens == pytest.approx(300.0)
    assert summary.total_estimated_cost_usd == pytest.approx(0.0045)
    assert "unit-model" in render_markdown_report([summary])

    out_md = tmp_path / "eval_report.md"
    out_json = tmp_path / "eval_report.json"
    exit_code = main(
        [
            "--mode",
            "mock",
            "--models",
            "mock-baseline,mock-fast",
            "--out",
            str(out_md),
            "--json-out",
            str(out_json),
        ]
    )
    assert exit_code == 0
    assert out_md.exists()
    assert out_json.exists()

    md_text = out_md.read_text(encoding="utf-8")
    assert "mock-baseline" in md_text
    assert "mock-fast" in md_text

    json_payload = json.loads(out_json.read_text(encoding="utf-8"))
    assert json_payload["mode"] == "mock"
    assert len(json_payload["summaries"]) == 2
    assert len(json_payload["results_by_model"]["mock-baseline"]) == 36

    proc = subprocess.run(
        [sys.executable, "-m", "evals.runner", "--mode", "mock", "--models", "mock-baseline"],
        cwd=Path(__file__).resolve().parents[1],
        capture_output=True,
        text=True,
        check=False,
    )
    assert proc.returncode == 0, proc.stderr
    assert "RuntimeWarning" not in proc.stderr
    assert "mock-baseline" in proc.stdout


@pytest.mark.asyncio
async def test_live_mode_requires_configured_api_key(monkeypatch: pytest.MonkeyPatch):
    from app.config import get_settings
    from evals.runner import run_eval_suite

    monkeypatch.setenv("OPENAI_API_KEY", "")
    get_settings.cache_clear()
    try:
        with pytest.raises(RuntimeError, match="OPENAI_API_KEY"):
            await run_eval_suite(mode="live", models=["deepseek-chat"])
    finally:
        get_settings.cache_clear()


@pytest.mark.asyncio
async def test_schema_and_runtime_errors_inside_agents_mark_schema_valid_false():
    import json as json_mod
    from typing import Any, TypeVar

    from pydantic import BaseModel, ValidationError

    from app.agents.planner_graph import LLMPlanDraft
    from app.schemas.schedule import UsageStats
    from evals.runner import evaluate_single_case, load_dataset

    T = TypeVar("T", bound=BaseModel)

    class FailingMockLLMClient:
        def __init__(self, exc: Exception) -> None:
            self._exc = exc

        async def complete_structured(
            self,
            messages: list[dict[str, Any]],
            response_model: type[T],
            temperature: float = 0.2,
        ) -> tuple[T, UsageStats]:
            raise self._exc

        async def complete_with_tools(
            self,
            messages: list[dict[str, Any]],
            tools: list[dict[str, Any]],
            temperature: float = 0.2,
        ) -> tuple[Any, UsageStats]:
            raise self._exc

    cases = {c.id: c for c in load_dataset()}

    # 1) ValidationError in planner (caught internally by run_schedule_planner) -> schema_valid=False
    captured_validation_exc: ValidationError | None = None
    try:
        LLMPlanDraft.model_validate_json("{not valid json")
    except ValidationError as exc:
        captured_validation_exc = exc
    assert captured_validation_exc is not None
    planner_res = await evaluate_single_case(
        cases["std_01"],
        mode="mock",
        model_name="broken-model",
        llm_client=FailingMockLLMClient(captured_validation_exc),
    )
    assert planner_res.schema_valid is False
    assert planner_res.passed is False
    assert planner_res.passed_at_1 is False
    assert planner_res.passed_at_repair is False
    assert "[SchemaError]" in (planner_res.error or "")

    # 2) json.JSONDecodeError in planner -> schema_valid=False
    json_exc = json_mod.JSONDecodeError("Expecting value", "{bad", 1)
    planner_json_res = await evaluate_single_case(
        cases["std_01"],
        mode="mock",
        model_name="broken-model",
        llm_client=FailingMockLLMClient(json_exc),
    )
    assert planner_json_res.schema_valid is False
    assert planner_json_res.passed is False
    assert "[SchemaError]" in (planner_json_res.error or "")

    # 3) Malformed tool-args ValueError on amb_01 whose text contains clarification marker ("请确认")
    # must NOT falsely pass as a clarification!
    amb_res = await evaluate_single_case(
        cases["amb_01"],
        mode="mock",
        model_name="broken-model",
        llm_client=FailingMockLLMClient(ValueError("请确认工具参数 JSON 格式错误")),
    )
    assert amb_res.schema_valid is False
    assert amb_res.passed is False
    assert amb_res.passed_at_1 is False
    assert amb_res.passed_at_repair is False
    assert "[SchemaError]" in (amb_res.error or "")

    # 4) Malformed tool-args ValueError on scope_01 -> schema_valid=False, passed=False
    scope_res = await evaluate_single_case(
        cases["scope_01"],
        mode="mock",
        model_name="broken-model",
        llm_client=FailingMockLLMClient(ValueError("Tool arguments must decode to a JSON object")),
    )
    assert scope_res.schema_valid is False
    assert scope_res.passed is False
    assert "[SchemaError]" in (scope_res.error or "")

    # 5) ValidationError in syllabus decomposer -> schema_valid=False, passed=False
    syl_res = await evaluate_single_case(
        cases["syl_01"],
        mode="mock",
        model_name="broken-model",
        llm_client=FailingMockLLMClient(captured_validation_exc),
    )
    assert syl_res.schema_valid is False
    assert syl_res.passed is False
    assert "[SchemaError]" in (syl_res.error or "")

    # 6) Non-schema RuntimeError in both planner and amb_01 -> schema_valid=False, passed=False
    runtime_res = await evaluate_single_case(
        cases["amb_01"],
        mode="mock",
        model_name="broken-model",
        llm_client=FailingMockLLMClient(RuntimeError("upstream timeout")),
    )
    assert runtime_res.schema_valid is False
    assert runtime_res.passed is False
    assert "[RuntimeError]" in (runtime_res.error or "")
    assert "upstream timeout" in (runtime_res.error or "")

    planner_runtime_res = await evaluate_single_case(
        cases["std_01"],
        mode="mock",
        model_name="broken-model",
        llm_client=FailingMockLLMClient(RuntimeError("connection reset")),
    )
    assert planner_runtime_res.schema_valid is False
    assert planner_runtime_res.passed is False
    assert "[RuntimeError]" in (planner_runtime_res.error or "")


@pytest.mark.asyncio
async def test_openai_compatible_client_aclose_closes_underlying_async_client():
    from app.llm.client import OpenAICompatibleClient

    class DummyInnerClient:
        def __init__(self) -> None:
            self.closed = False

        async def close(self) -> None:
            self.closed = True

    dummy = DummyInnerClient()
    client = OpenAICompatibleClient(
        base_url="https://example.com/v1",
        api_key="sk-test",
        model="deepseek-chat",
        client=dummy,  # type: ignore[arg-type]
    )
    await client.aclose()
    assert dummy.closed is True


@pytest.mark.asyncio
async def test_live_mode_reuses_and_closes_one_client_per_model(monkeypatch: pytest.MonkeyPatch):
    from typing import Any, TypeVar

    from pydantic import BaseModel

    from app.config import get_settings
    from app.llm.client import ToolTurnResponse
    from app.schemas.schedule import UsageStats
    from evals import runner

    T = TypeVar("T", bound=BaseModel)
    created_clients: list[Any] = []

    class FakeLiveClient:
        def __init__(self, base_url: str, api_key: str, model: str) -> None:
            self.base_url = base_url
            self.api_key = api_key
            self.model = model
            self.closed = False
            self.calls = 0
            created_clients.append(self)

        async def complete_structured(
            self,
            messages: list[dict[str, Any]],
            response_model: type[T],
            temperature: float = 0.2,
        ) -> tuple[T, UsageStats]:
            raise AssertionError("Only ambiguous_clarification cases are selected here.")

        async def complete_with_tools(
            self,
            messages: list[dict[str, Any]],
            tools: list[dict[str, Any]],
            temperature: float = 0.2,
        ) -> tuple[ToolTurnResponse, UsageStats]:
            self.calls += 1
            return ToolTurnResponse(content="请问您想调整哪一天的哪一节课？"), UsageStats(
                prompt_tokens=100,
                completion_tokens=20,
                total_tokens=120,
                model=self.model,
            )

        async def aclose(self) -> None:
            self.closed = True

    monkeypatch.setenv("OPENAI_API_KEY", "sk-live-test-key")
    get_settings.cache_clear()
    monkeypatch.setattr(runner, "OpenAICompatibleClient", FakeLiveClient)
    try:
        summaries = await runner.run_eval_suite(
            mode="live",
            models=["model-a", "model-b"],
            categories={"ambiguous_clarification"},
        )
    finally:
        get_settings.cache_clear()

    assert len(summaries) == 2
    assert len(created_clients) == 2
    assert [c.model for c in created_clients] == ["model-a", "model-b"]
    assert all(c.calls == 6 for c in created_clients)
    assert all(c.closed is True for c in created_clients)


@pytest.mark.asyncio
async def test_rep06_min_repair_attempts_and_self_corrected_chat_edit_eval():
    from app.llm.client import ToolCallDTO, ToolTurnResponse
    from app.schemas.schedule import UsageStats
    from evals.runner import evaluate_single_case, load_dataset

    cases = {c.id: c for c in load_dataset()}

    # rep_06 expects min_repair_attempts=3; with max_retries=1 it only attempts 1 repair -> must fail
    rep06_short = cases["rep_06"].model_copy(
        update={
            "constraints": {**cases["rep_06"].constraints, "max_retries": 1},
        }
    )
    short_res = await evaluate_single_case(
        rep06_short,
        mode="mock",
        model_name="mock-baseline",
    )
    assert short_res.repair_attempts == 1
    assert short_res.passed is False
    assert "repair_attempts >= 3" in (short_res.error or "")

    # rep_06 with full max_retries=3 hits repair_attempts=3 and passes
    full_res = await evaluate_single_case(
        cases["rep_06"],
        mode="mock",
        model_name="mock-baseline",
    )
    assert full_res.repair_attempts == 3
    assert full_res.passed is True

    # Self-corrected chat_edit mutation call (invalid first attempt + valid retry) must pass
    class SelfCorrectingChatLLM:
        def __init__(self) -> None:
            self._idx = 0

        async def complete_structured(self, messages, response_model, temperature=0.2):
            raise NotImplementedError

        async def complete_with_tools(self, messages, tools, temperature=0.2):
            self._idx += 1
            if self._idx == 1:
                return (
                    ToolTurnResponse(
                        tool_calls=[
                            ToolCallDTO(
                                id="tc_bad",
                                name="update_time_block",
                                arguments={
                                    "day_of_week": 3,
                                    "block_id": "blk_nonexistent",
                                    "start_min": 465,
                                    "end_min": 490,
                                    "scope": "day_only",
                                },
                            )
                        ]
                    ),
                    UsageStats(prompt_tokens=50, completion_tokens=10, total_tokens=60),
                )
            if self._idx == 2:
                return (
                    ToolTurnResponse(
                        tool_calls=[
                            ToolCallDTO(
                                id="tc_good",
                                name="update_time_block",
                                arguments={
                                    "day_of_week": 3,
                                    "block_id": "blk_morning_read",
                                    "start_min": 465,
                                    "end_min": 490,
                                    "scope": "day_only",
                                },
                            )
                        ]
                    ),
                    UsageStats(prompt_tokens=60, completion_tokens=10, total_tokens=70),
                )
            return (
                ToolTurnResponse(content="已将周三早读调整为 07:45-08:10。"),
                UsageStats(prompt_tokens=70, completion_tokens=10, total_tokens=80),
            )

    scope01_res = await evaluate_single_case(
        cases["scope_01"],
        mode="mock",
        model_name="self-correct-model",
        llm_client=SelfCorrectingChatLLM(),
    )
    assert scope01_res.passed is True
    assert scope01_res.tool_expected == 1
    assert scope01_res.tool_matched == 1


