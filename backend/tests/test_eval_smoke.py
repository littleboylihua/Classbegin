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
