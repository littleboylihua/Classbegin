"""LLM-assisted and deterministic offline syllabus task decomposer."""

from __future__ import annotations

import json
import math
import uuid
from typing import Any

from pydantic import BaseModel, Field, model_validator

from app.llm.client import LLMClient
from app.rag.parser import DocumentChunk, DocumentSection, ParsedDocument
from app.rag.vector_store import LocalChunkIndex
from app.schemas.schedule import SyllabusItemDTO, UsageStats


class DecomposedTaskItem(BaseModel):
    """Single study-unit task proposed by the syllabus decomposer LLM."""

    title: str
    subject: str = ""
    estimated_lessons: int = Field(default=1, ge=1)
    source_ref: str = ""


class LLMDecomposedTasks(BaseModel):
    """Structured LLM output containing decomposed syllabus study tasks."""

    tasks: list[DecomposedTaskItem] = Field(default_factory=list)

    @model_validator(mode="before")
    @classmethod
    def _normalize_container(cls, data: Any) -> Any:
        if isinstance(data, list):
            return {"tasks": data}
        if isinstance(data, dict) and "tasks" not in data and "items" in data:
            return {**data, "tasks": data["items"]}
        return data


def _select_leaf_sections(sections: list[DocumentSection]) -> list[DocumentSection]:
    selected: list[DocumentSection] = []
    for idx, section in enumerate(sections):
        has_child = idx + 1 < len(sections) and sections[idx + 1].level > section.level
        if not has_child or len(section.content.strip()) >= 80:
            selected.append(section)
    return selected or list(sections)


def _snap_source_ref(
    candidate: str,
    sections: list[DocumentSection],
    fallback_idx: int,
) -> str:
    if not sections:
        return candidate.strip() or "学习资料"

    cleaned = candidate.strip()
    valid_refs = [sec.source_ref for sec in sections]
    if cleaned in valid_refs:
        return cleaned

    if cleaned:
        for sec in sections:
            if cleaned == sec.title.strip():
                return sec.source_ref
        for sec in sections:
            if cleaned in sec.source_ref or sec.source_ref in cleaned or sec.title in cleaned:
                return sec.source_ref

    return valid_refs[fallback_idx % len(valid_refs)]


def _partition_sections_evenly(
    sections: list[DocumentSection],
    max_groups: int,
) -> list[list[DocumentSection]]:
    """Partition consecutive sections into `<= max_groups` balanced non-empty groups."""
    total = len(sections)
    if total <= max_groups:
        return [[sec] for sec in sections]
    groups: list[list[DocumentSection]] = []
    for idx in range(max_groups):
        start = (idx * total) // max_groups
        end = ((idx + 1) * total) // max_groups
        if end > start:
            groups.append(sections[start:end])
    return groups


def _collect_section_excerpts(
    sec: DocumentSection,
    doc_id: str,
    chunks_by_section: dict[str, list[DocumentChunk]],
    chunk_index: LocalChunkIndex | None,
) -> list[str]:
    """Return up to 2 compact excerpts for a dense section without cross-section bleed."""
    if len(sec.content.strip()) <= 400:
        return []
    section_chunks = chunks_by_section.get(sec.section_id, [])
    if chunk_index is not None and len(section_chunks) > 2:
        hits = chunk_index.search(
            doc_id,
            sec.title or sec.source_ref,
            top_k=2,
            section_id=sec.section_id,
        )
        excerpts = [hit.content.strip()[:200] for hit in hits if hit.content.strip()]
        if excerpts:
            return excerpts
    if len(section_chunks) > 1:
        picked = [section_chunks[0], section_chunks[-1]]
        return [c.content.strip()[:200] for c in picked if c.content.strip()]
    return []


def _build_section_summaries(
    doc: ParsedDocument,
    chunk_index: LocalChunkIndex | None,
    *,
    max_sections: int = 50,
) -> list[dict[str, Any]]:
    candidates = _select_leaf_sections(doc.sections)
    chunks_by_section: dict[str, list[DocumentChunk]] = {}
    for chunk in doc.chunks:
        chunks_by_section.setdefault(chunk.section_id, []).append(chunk)

    groups = _partition_sections_evenly(candidates, max_sections)
    summaries: list[dict[str, Any]] = []
    for group in groups:
        if len(group) == 1:
            sec = group[0]
            retrieved_excerpts = _collect_section_excerpts(
                sec,
                doc.document_id,
                chunks_by_section,
                chunk_index,
            )
            entry: dict[str, Any] = {
                "source_ref": sec.source_ref,
                "title": sec.title,
                "char_count": len(sec.content),
                "excerpt": sec.content.strip()[:200],
            }
            if sec.page_start is not None:
                entry["page_start"] = sec.page_start
                entry["page_end"] = sec.page_end
            if retrieved_excerpts:
                entry["retrieved_chunks"] = retrieved_excerpts
            summaries.append(entry)
            continue

        first, last = group[0], group[-1]
        excerpt_parts = [
            s.content.strip()[:90]
            for s in (first, last)
            if s.content.strip()
        ]
        group_entry: dict[str, Any] = {
            "source_ref": first.source_ref,
            "title": f"{first.title.strip()} ~ {last.title.strip()}",
            "included_source_refs": [s.source_ref for s in group],
            "char_count": sum(len(s.content) for s in group),
            "excerpt": " | ".join(excerpt_parts)[:220],
        }
        if first.page_start is not None or last.page_end is not None:
            group_entry["page_start"] = first.page_start
            group_entry["page_end"] = last.page_end
        summaries.append(group_entry)
    return summaries


def _deterministic_fallback_items(
    doc: ParsedDocument,
    lesson_minutes: int,
) -> list[SyllabusItemDTO]:
    selected = _select_leaf_sections(doc.sections)
    if not selected:
        return [
            SyllabusItemDTO(
                id=f"syl_{uuid.uuid4().hex[:12]}",
                document_id=doc.document_id,
                title=doc.subject,
                subject=doc.subject,
                estimated_lessons=1,
                source_ref=doc.filename,
                status="pending",
                sort_order=1,
            )
        ]

    chars_per_lesson = max(400, int(1500 * (lesson_minutes / 50.0)))
    max_items = 40
    if len(selected) <= max_items:
        groups = [[sec] for sec in selected]
    else:
        batch_size = math.ceil(len(selected) / max_items)
        groups = [
            selected[i : i + batch_size] for i in range(0, len(selected), batch_size)
        ]

    items: list[SyllabusItemDTO] = []
    for order, group in enumerate(groups, start=1):
        first, last = group[0], group[-1]
        total_chars = sum(max(1, len(sec.content.strip())) for sec in group)
        estimated_lessons = max(1, min(6, math.ceil(total_chars / chars_per_lesson)))
        title = (
            first.title.strip() or first.source_ref.strip()
            if len(group) == 1
            else f"{first.title.strip()} ~ {last.title.strip()}"
        )
        items.append(
            SyllabusItemDTO(
                id=f"syl_{uuid.uuid4().hex[:12]}",
                document_id=doc.document_id,
                title=title or doc.subject,
                subject=doc.subject,
                estimated_lessons=estimated_lessons,
                source_ref=first.source_ref,
                status="pending",
                sort_order=order,
            )
        )
    return items


async def decompose_to_backlog(
    doc: ParsedDocument,
    lesson_minutes: int = 50,
    llm_client: LLMClient | None = None,
    *,
    chunk_index: LocalChunkIndex | None = None,
) -> tuple[list[SyllabusItemDTO], UsageStats]:
    """Decompose a parsed study document into `lesson_minutes`-sized `SyllabusItemDTO` backlog tasks."""
    if lesson_minutes <= 0:
        raise ValueError("lesson_minutes must be positive.")

    if llm_client is None:
        return _deterministic_fallback_items(doc, lesson_minutes), UsageStats()

    section_summaries = _build_section_summaries(doc, chunk_index)
    available_refs = [sec.source_ref for sec in doc.sections]
    messages = [
        {
            "role": "system",
            "content": (
                "You are ClassBegin's study-syllabus planner. "
                f"Decompose the study material into concrete {lesson_minutes}-minute study tasks. "
                "Each task must have a clear actionable title, subject, estimated_lessons (>= 1), "
                "and an exact source_ref copied from available_source_refs."
            ),
        },
        {
            "role": "user",
            "content": json.dumps(
                {
                    "filename": doc.filename,
                    "subject": doc.subject,
                    "lesson_minutes": lesson_minutes,
                    "used_toc": doc.used_toc,
                    "available_source_refs": available_refs,
                    "sections": section_summaries,
                },
                ensure_ascii=False,
            ),
        },
    ]

    raw_output, usage = await llm_client.complete_structured(messages, LLMDecomposedTasks)
    validated_items: list[SyllabusItemDTO] = []
    for raw_task in raw_output.tasks:
        clean_title = raw_task.title.strip()
        if not clean_title:
            continue
        clean_subject = raw_task.subject.strip() or doc.subject
        snapped_ref = _snap_source_ref(
            raw_task.source_ref,
            doc.sections,
            len(validated_items),
        )
        validated_items.append(
            SyllabusItemDTO(
                id=f"syl_{uuid.uuid4().hex[:12]}",
                document_id=doc.document_id,
                title=clean_title,
                subject=clean_subject,
                estimated_lessons=max(1, int(raw_task.estimated_lessons)),
                source_ref=snapped_ref,
                status="pending",
                sort_order=len(validated_items) + 1,
            )
        )

    if not validated_items:
        return _deterministic_fallback_items(doc, lesson_minutes), usage

    return validated_items, usage
