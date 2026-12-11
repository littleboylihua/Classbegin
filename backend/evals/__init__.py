"""Automated AI Engine evaluation dataset, metrics, and multi-model report runner."""

from __future__ import annotations

from typing import Any

from evals.metrics import (
    CaseEvalResult,
    EvalSummary,
    compute_eval_summary,
    estimate_cost_usd,
    render_markdown_report,
)

__all__ = [
    "CaseEvalResult",
    "EvalCase",
    "EvalMockLLMClient",
    "EvalSummary",
    "compute_eval_summary",
    "estimate_cost_usd",
    "load_dataset",
    "render_markdown_report",
    "run_eval_suite",
]


def __getattr__(name: str) -> Any:
    # Lazily expose runner symbols so `python -m evals.runner` avoids runpy sys.modules warning.
    if name in {"EvalCase", "EvalMockLLMClient", "load_dataset", "run_eval_suite"}:
        from evals import runner

        return getattr(runner, name)
    raise AttributeError(f"module {__name__!r} has no attribute {name!r}")
