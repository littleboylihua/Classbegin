"""Evaluation metrics, cost estimation, and Markdown report rendering for ClassBegin AI Engine."""

from __future__ import annotations

import math
from typing import Literal

from pydantic import BaseModel, Field

CATEGORY_ORDER: tuple[str, ...] = (
    "standard_8h_plan",
    "extreme_duration_cascade",
    "scope_day_only_vs_template",
    "conflict_self_repair",
    "syllabus_decomposition",
    "ambiguous_clarification",
)

CATEGORY_LABELS: dict[str, str] = {
    "standard_8h_plan": "标准 8 节排课 (standard_8h_plan)",
    "extreme_duration_cascade": "极端课时级联 (extreme_duration_cascade)",
    "scope_day_only_vs_template": "作用域隔离 (scope_day_only_vs_template)",
    "conflict_self_repair": "冲突自修复 (conflict_self_repair)",
    "syllabus_decomposition": "大纲 RAG 拆解 (syllabus_decomposition)",
    "ambiguous_clarification": "歧义澄清拒改 (ambiguous_clarification)",
}

# Approximate USD price per 1M tokens: (prompt_per_1m, completion_per_1m)
_MODEL_PRICING_PER_1M: dict[str, tuple[float, float]] = {
    "deepseek-chat": (0.27, 1.10),
    "deepseek-reasoner": (0.55, 2.19),
    "qwen-plus": (0.40, 1.20),
    "qwen-max": (1.60, 6.40),
    "qwen-turbo": (0.15, 0.45),
    "gpt-4o-mini": (0.15, 0.60),
    "gpt-4o": (2.50, 10.00),
    "claude-3-5-sonnet": (3.00, 15.00),
}
_DEFAULT_PRICING_PER_1M: tuple[float, float] = (0.27, 1.10)


class CaseEvalResult(BaseModel):
    """Telemetry and assertion outcomes for one evaluated benchmark case."""

    case_id: str
    category: str
    task_type: Literal["planner", "chat_edit", "syllabus"]
    schema_valid: bool
    passed_at_1: bool
    passed_at_repair: bool
    tool_expected: int = 0
    tool_matched: int = 0
    latency_ms: float = 0.0
    total_tokens: int = 0
    estimated_cost_usd: float = 0.0
    passed: bool
    repair_attempts: int = 0
    error: str | None = None


class EvalSummary(BaseModel):
    """Aggregated evaluation summary for a single model across all evaluated cases."""

    model_name: str
    mode: Literal["mock", "live"]
    total_cases: int
    passed_cases: int
    schema_valid_rate: float
    pass_at_1_rate: float
    pass_at_repair_rate: float
    tool_accuracy: float
    p50_latency_ms: float
    p95_latency_ms: float
    avg_tokens: float
    total_estimated_cost_usd: float
    by_category: dict[str, dict[str, float | int]] = Field(default_factory=dict)


def estimate_cost_usd(
    model_name: str,
    prompt_tokens: int,
    completion_tokens: int,
) -> float:
    """Estimate USD cost from prompt/completion token counts using reference model rates."""
    normalized = model_name.strip().lower()
    in_rate, out_rate = _DEFAULT_PRICING_PER_1M
    for prefix, rates in _MODEL_PRICING_PER_1M.items():
        if normalized == prefix or normalized.startswith(f"{prefix}-"):
            in_rate, out_rate = rates
            break

    safe_prompt = max(0, int(prompt_tokens))
    safe_completion = max(0, int(completion_tokens))
    cost = (safe_prompt * in_rate + safe_completion * out_rate) / 1_000_000.0
    return round(cost, 6)


def _percentile(sorted_values: list[float], q: float) -> float:
    """Compute linear-interpolated quantile q in [0, 1] on pre-sorted values."""
    if not sorted_values:
        return 0.0
    if len(sorted_values) == 1:
        return round(sorted_values[0], 2)

    pos = (len(sorted_values) - 1) * q
    low_idx = math.floor(pos)
    high_idx = math.ceil(pos)
    if low_idx == high_idx:
        return round(sorted_values[low_idx], 2)
    weight = pos - low_idx
    interpolated = sorted_values[low_idx] * (1.0 - weight) + sorted_values[high_idx] * weight
    return round(interpolated, 2)


def _aggregate_bucket(results: list[CaseEvalResult]) -> dict[str, float | int]:
    total = len(results)
    if total == 0:
        return {
            "total": 0,
            "passed": 0,
            "schema_valid_rate": 0.0,
            "pass_at_1_rate": 0.0,
            "pass_at_repair_rate": 0.0,
            "tool_accuracy": 0.0,
            "p50_latency_ms": 0.0,
            "p95_latency_ms": 0.0,
            "avg_tokens": 0.0,
            "estimated_cost_usd": 0.0,
            "repair_attempts": 0,
        }

    passed = sum(1 for r in results if r.passed)
    schema_valid_count = sum(1 for r in results if r.schema_valid)
    pass_1_count = sum(1 for r in results if r.passed_at_1)
    pass_repair_count = sum(1 for r in results if r.passed_at_repair)
    tool_expected = sum(r.tool_expected for r in results)
    tool_matched = sum(r.tool_matched for r in results)
    latencies = sorted(max(0.0, float(r.latency_ms)) for r in results)
    total_tokens = sum(r.total_tokens for r in results)
    total_cost = round(sum(r.estimated_cost_usd for r in results), 6)
    repair_attempts = sum(r.repair_attempts for r in results)

    tool_accuracy = (tool_matched / tool_expected) if tool_expected > 0 else 1.0
    return {
        "total": total,
        "passed": passed,
        "schema_valid_rate": round(schema_valid_count / total, 4),
        "pass_at_1_rate": round(pass_1_count / total, 4),
        "pass_at_repair_rate": round(pass_repair_count / total, 4),
        "tool_accuracy": round(tool_accuracy, 4),
        "p50_latency_ms": _percentile(latencies, 0.50),
        "p95_latency_ms": _percentile(latencies, 0.95),
        "avg_tokens": round(total_tokens / total, 2),
        "estimated_cost_usd": total_cost,
        "repair_attempts": repair_attempts,
    }


def compute_eval_summary(
    model_name: str,
    mode: Literal["mock", "live"],
    results: list[CaseEvalResult],
) -> EvalSummary:
    """Compute overall and per-category evaluation metrics from case results."""
    overall = _aggregate_bucket(results)

    grouped: dict[str, list[CaseEvalResult]] = {}
    for res in results:
        grouped.setdefault(res.category, []).append(res)

    ordered_categories = [c for c in CATEGORY_ORDER if c in grouped]
    for c in sorted(grouped.keys()):
        if c not in ordered_categories:
            ordered_categories.append(c)

    by_category = {
        category: _aggregate_bucket(grouped[category]) for category in ordered_categories
    }

    return EvalSummary(
        model_name=model_name,
        mode=mode,
        total_cases=int(overall["total"]),
        passed_cases=int(overall["passed"]),
        schema_valid_rate=float(overall["schema_valid_rate"]),
        pass_at_1_rate=float(overall["pass_at_1_rate"]),
        pass_at_repair_rate=float(overall["pass_at_repair_rate"]),
        tool_accuracy=float(overall["tool_accuracy"]),
        p50_latency_ms=float(overall["p50_latency_ms"]),
        p95_latency_ms=float(overall["p95_latency_ms"]),
        avg_tokens=float(overall["avg_tokens"]),
        total_estimated_cost_usd=float(overall["estimated_cost_usd"]),
        by_category=by_category,
    )


def _fmt_pct(rate: float) -> str:
    return f"{rate * 100:.1f}%"


def render_markdown_report(summaries: list[EvalSummary]) -> str:
    """Render a side-by-side GitHub-flavored Markdown comparison report across models."""
    if not summaries:
        return "# ClassBegin AI Engine Evaluation Report\n\nNo evaluation summaries to display.\n"

    modes = ", ".join(dict.fromkeys(s.mode for s in summaries))
    max_cases = max(s.total_cases for s in summaries)
    lines: list[str] = [
        "# ClassBegin AI Engine Evaluation Report",
        "",
        f"- **Mode**: `{modes}`"
        + (" (offline zero-spend simulation; cost estimated at reference rates)" if modes == "mock" else ""),
        f"- **Dataset Size**: {max_cases} cases",
        f"- **Models**: {', '.join(f'`{s.model_name}`' for s in summaries)}",
        "",
        "## 模型综合对比 (Model Comparison)",
        "",
    ]

    header_cols = ["评估指标 (Metric)", *(f"`{s.model_name}`" for s in summaries)]
    lines.append("| " + " | ".join(header_cols) + " |")
    lines.append("| " + " | ".join(["---", *("---:" for _ in summaries)]) + " |")

    metric_rows: list[tuple[str, list[str]]] = [
        (
            "断言通过率 (Passed Cases)",
            [
                f"{s.passed_cases}/{s.total_cases} ({_fmt_pct(s.passed_cases / s.total_cases if s.total_cases else 0.0)})"
                for s in summaries
            ],
        ),
        (
            "Schema 合规率",
            [_fmt_pct(s.schema_valid_rate) for s in summaries],
        ),
        (
            "Pass@1",
            [_fmt_pct(s.pass_at_1_rate) for s in summaries],
        ),
        (
            "Pass@Repair",
            [_fmt_pct(s.pass_at_repair_rate) for s in summaries],
        ),
        (
            "Tool Calling 参数准确率",
            [_fmt_pct(s.tool_accuracy) for s in summaries],
        ),
        (
            "P50 / P95 延迟",
            [f"{s.p50_latency_ms:.2f} ms / {s.p95_latency_ms:.2f} ms" for s in summaries],
        ),
        (
            "平均 Token 与估算成本",
            [
                f"{s.avg_tokens:.1f} tok / ${s.total_estimated_cost_usd:.6f}"
                for s in summaries
            ],
        ),
    ]

    for label, values in metric_rows:
        lines.append("| " + " | ".join([label, *values]) + " |")

    lines.extend(["", "## 分类评测明细 (Per-Category Breakdown)", ""])

    all_categories: list[str] = []
    for c in CATEGORY_ORDER:
        if any(c in s.by_category for s in summaries):
            all_categories.append(c)
    for s in summaries:
        for c in s.by_category:
            if c not in all_categories:
                all_categories.append(c)

    for summary in summaries:
        lines.extend(
            [
                f"### `{summary.model_name}` ({summary.mode})",
                "",
                "| 评测类别 (Category) | 通过数 | Schema 合规率 | Pass@1 | Pass@Repair | Tool 准确率 | 修复次数 | P50 / P95 延迟 | 平均 Token / 成本 |",
                "| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |",
            ]
        )
        for cat in all_categories:
            bucket = summary.by_category.get(cat)
            if bucket is None:
                continue
            cat_label = CATEGORY_LABELS.get(cat, cat)
            lines.append(
                "| "
                + " | ".join(
                    [
                        cat_label,
                        f"{int(bucket['passed'])}/{int(bucket['total'])}",
                        _fmt_pct(float(bucket["schema_valid_rate"])),
                        _fmt_pct(float(bucket["pass_at_1_rate"])),
                        _fmt_pct(float(bucket["pass_at_repair_rate"])),
                        _fmt_pct(float(bucket["tool_accuracy"])),
                        str(int(bucket["repair_attempts"])),
                        f"{float(bucket['p50_latency_ms']):.2f} / {float(bucket['p95_latency_ms']):.2f} ms",
                        f"{float(bucket['avg_tokens']):.1f} tok / ${float(bucket['estimated_cost_usd']):.6f}",
                    ]
                )
                + " |"
            )
        lines.append("")

    return "\n".join(lines).rstrip() + "\n"
