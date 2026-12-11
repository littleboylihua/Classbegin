"""OpenAI-compatible async LLM client with structured output, tool calling, and usage tracking."""

from __future__ import annotations

import inspect
import json
import re
import time
from typing import Any, Protocol, TypeVar

from openai import AsyncOpenAI, BadRequestError
from pydantic import BaseModel, Field

from app.schemas.schedule import UsageStats

T = TypeVar("T", bound=BaseModel)

_UNCONFIGURED_API_KEYS: frozenset[str] = frozenset(
    {"", "not-configured", "sk-your-api-key-here"}
)

_CODE_FENCE_RE = re.compile(
    r"^\s*```(?:json)?\s*\n?(.*?)\n?\s*```\s*$",
    re.DOTALL | re.IGNORECASE,
)


class ToolCallDTO(BaseModel):
    """Normalized function tool invocation emitted by an LLM turn."""

    id: str
    name: str
    arguments: dict[str, Any]


class ToolTurnResponse(BaseModel):
    """Result of a tool-calling LLM completion turn."""

    content: str | None = None
    tool_calls: list[ToolCallDTO] = Field(default_factory=list)


def merge_usage(acc: UsageStats, step: UsageStats) -> UsageStats:
    """Accumulate token and latency statistics across multi-step LLM calls."""
    step_total = step.total_tokens or (step.prompt_tokens + step.completion_tokens)
    return UsageStats(
        prompt_tokens=acc.prompt_tokens + step.prompt_tokens,
        completion_tokens=acc.completion_tokens + step.completion_tokens,
        total_tokens=acc.total_tokens + step_total,
        latency_ms=round(acc.latency_ms + step.latency_ms, 2),
        model=step.model or acc.model,
    )


class LLMClient(Protocol):
    """Protocol implemented by live and mock LLM clients across planner, editor, RAG, and evals."""

    async def complete_structured(
        self,
        messages: list[dict[str, Any]],
        response_model: type[T],
        temperature: float = 0.2,
    ) -> tuple[T, UsageStats]:
        """Generate a response validated against `response_model`."""
        ...

    async def complete_with_tools(
        self,
        messages: list[dict[str, Any]],
        tools: list[dict[str, Any]],
        temperature: float = 0.2,
    ) -> tuple[ToolTurnResponse, UsageStats]:
        """Generate assistant text and/or OpenAI-style function tool calls."""
        ...


def _strip_json_fences(raw: str) -> str:
    """Remove surrounding Markdown code fences if a provider wrapped JSON in ```json ... ```."""
    stripped = raw.strip()
    match = _CODE_FENCE_RE.match(stripped)
    if match:
        return match.group(1).strip()
    return stripped


def _parse_tool_arguments(raw_args: Any) -> dict[str, Any]:
    """Parse tool call arguments from JSON string or dict into a plain dictionary."""
    if isinstance(raw_args, dict):
        return raw_args
    if raw_args is None:
        return {}
    if isinstance(raw_args, str):
        text = _strip_json_fences(raw_args)
        if not text:
            return {}
        parsed = json.loads(text)
        if not isinstance(parsed, dict):
            raise ValueError(f"Tool arguments must decode to a JSON object, got {type(parsed).__name__}")
        return parsed
    raise ValueError(f"Unsupported tool arguments type: {type(raw_args).__name__}")


class OpenAICompatibleClient:
    """Async OpenAI SDK wrapper targeting any OpenAI-compatible chat completions endpoint."""

    def __init__(
        self,
        base_url: str,
        api_key: str,
        model: str,
        client: AsyncOpenAI | None = None,
    ) -> None:
        self.base_url = base_url
        self.model = model
        self._api_key = (api_key or "").strip()
        # Use a non-empty placeholder when api_key is unset so local initialization never raises.
        self._client = client or AsyncOpenAI(
            base_url=base_url,
            api_key=self._api_key or "not-configured",
        )

    @property
    def is_configured(self) -> bool:
        """Return True when a non-placeholder API key is configured."""
        return bool(self._api_key) and self._api_key.lower() not in _UNCONFIGURED_API_KEYS

    def _build_usage_stats(self, response: Any, elapsed_ms: float) -> UsageStats:
        usage = getattr(response, "usage", None)
        prompt_tokens = int(getattr(usage, "prompt_tokens", 0) or 0) if usage else 0
        completion_tokens = int(getattr(usage, "completion_tokens", 0) or 0) if usage else 0
        raw_total = int(getattr(usage, "total_tokens", 0) or 0) if usage else 0
        total_tokens = raw_total or (prompt_tokens + completion_tokens)
        model_name = getattr(response, "model", None) or self.model
        return UsageStats(
            prompt_tokens=prompt_tokens,
            completion_tokens=completion_tokens,
            total_tokens=total_tokens,
            latency_ms=round(elapsed_ms, 2),
            model=model_name,
        )

    async def complete_structured(
        self,
        messages: list[dict[str, Any]],
        response_model: type[T],
        temperature: float = 0.2,
    ) -> tuple[T, UsageStats]:
        schema_json = json.dumps(response_model.model_json_schema(), ensure_ascii=False)
        schema_instruction = {
            "role": "system",
            "content": (
                "Return ONLY valid JSON matching this JSON Schema (no markdown fences or extra prose):\n"
                f"{schema_json}"
            ),
        }
        request_messages = [schema_instruction, *messages]

        started = time.perf_counter()
        try:
            response = await self._client.chat.completions.create(
                model=self.model,
                messages=request_messages,
                temperature=temperature,
                response_format={"type": "json_object"},
            )
        except BadRequestError as exc:
            # Some OpenAI-compatible gateways reject response_format={"type": "json_object"}; retry without it.
            if "response_format" not in str(exc).lower():
                raise
            response = await self._client.chat.completions.create(
                model=self.model,
                messages=request_messages,
                temperature=temperature,
            )

        elapsed_ms = (time.perf_counter() - started) * 1000.0
        choices = getattr(response, "choices", None) or []
        if not choices:
            raise ValueError("LLM response returned empty choices.")
        raw_content = choices[0].message.content or ""
        cleaned = _strip_json_fences(raw_content)
        parsed = response_model.model_validate_json(cleaned)
        return parsed, self._build_usage_stats(response, elapsed_ms)

    async def complete_with_tools(
        self,
        messages: list[dict[str, Any]],
        tools: list[dict[str, Any]],
        temperature: float = 0.2,
    ) -> tuple[ToolTurnResponse, UsageStats]:
        kwargs: dict[str, Any] = {
            "model": self.model,
            "messages": messages,
            "temperature": temperature,
        }
        if tools:
            kwargs["tools"] = tools

        started = time.perf_counter()
        response = await self._client.chat.completions.create(**kwargs)
        elapsed_ms = (time.perf_counter() - started) * 1000.0
        choices = getattr(response, "choices", None) or []
        if not choices:
            raise ValueError("LLM response returned empty choices.")
        message = choices[0].message
        raw_tool_calls = getattr(message, "tool_calls", None) or []
        parsed_calls = [
            ToolCallDTO(
                id=tc.id,
                name=tc.function.name,
                arguments=_parse_tool_arguments(tc.function.arguments),
            )
            for tc in raw_tool_calls
        ]
        turn = ToolTurnResponse(
            content=getattr(message, "content", None),
            tool_calls=parsed_calls,
        )
        return turn, self._build_usage_stats(response, elapsed_ms)

    async def aclose(self) -> None:
        """Close the underlying AsyncOpenAI HTTP client connection pool."""
        close_fn = getattr(self._client, "close", None)
        if callable(close_fn):
            result = close_fn()
            if inspect.isawaitable(result):
                await result
