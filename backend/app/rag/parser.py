"""Structure-aware study material parser for PDF, Markdown, and plain text files."""

from __future__ import annotations

import math
import re
import uuid
from dataclasses import dataclass
from pathlib import Path
from typing import Literal

import pymupdf
from pydantic import BaseModel, Field

DEFAULT_MAX_UPLOAD_BYTES = 20 * 1024 * 1024
DEFAULT_MAX_PDF_PAGES = 300
DEFAULT_MAX_CHUNK_CHARS = 800

_MD_HEADING_RE = re.compile(r"^\s{0,3}(#{1,6})\s+(.+?)\s*$")
_FENCE_RE = re.compile(r"^\s{0,3}(`{3,}|~{3,})")
_CN_CHAPTER_RE = re.compile(
    r"^第[零一二三四五六七八九十百千0-9]+[章篇部单元讲回](?:[\s:：\.\-—]+\S.*|\s*)$"
)
_CN_SECTION_RE = re.compile(
    r"^(?:第[零一二三四五六七八九十百千0-9]+[节小节课时](?:[\s:：\.\-—]+\S.*|\s*)|[一二三四五六七八九十]+、\s*\S.*)$"
)
_EN_CHAPTER_RE = re.compile(
    r"^(?:Chapter|Unit|Part|Module|Lesson|Week|Lecture)\s+(?:[IVXLCDM]+|\d+(?:\.\d+)?)(?:[\s:.\-—]+\S.*|\s*)$",
    re.IGNORECASE,
)
_MULTI_NUM_HEADING_RE = re.compile(r"^(\d+(?:\.\d+)+)\s+(\S.*)$")
_SENTENCE_END_CHARS = frozenset("。！？.!?；;，,")
_SPLIT_DELIMITERS = ("。", "！", "？", "\n", ". ", "! ", "? ", "；", ";", "，", ", ", " ")


class DocumentTooLargeError(ValueError):
    """Raised when an uploaded study document exceeds byte-size or PDF page limits."""

    def __init__(
        self,
        message: str,
        *,
        reason: Literal["bytes", "pages"],
        actual: int | None = None,
        limit: int | None = None,
    ) -> None:
        super().__init__(message)
        self.reason: Literal["bytes", "pages"] = reason
        self.actual = actual
        self.limit = limit


class UnsupportedDocumentError(ValueError):
    """Raised when an uploaded document is empty, malformed, or uses an unsupported format."""


class DocumentSection(BaseModel):
    """Logical section extracted from document headings, PDF TOC, or page/paragraph fallback."""

    section_id: str
    level: int = Field(ge=1)
    title: str
    source_ref: str
    content: str
    page_start: int | None = None
    page_end: int | None = None


class DocumentChunk(BaseModel):
    """Bounded text chunk preserving parent section provenance for local retrieval."""

    chunk_id: str
    document_id: str
    section_id: str
    source_ref: str
    content: str
    chunk_index: int = Field(ge=0)


class ParsedDocument(BaseModel):
    """Structured parse output with outline hierarchy and bounded retrieval chunks."""

    document_id: str
    filename: str
    subject: str
    file_type: Literal["pdf", "md", "txt"]
    page_count: int = Field(ge=1)
    used_toc: bool
    sections: list[DocumentSection]
    chunks: list[DocumentChunk]


@dataclass
class _DraftSection:
    level: int
    title: str
    source_ref: str
    content: str
    page_start: int | None = None
    page_end: int | None = None


@dataclass
class _TocEntry:
    level: int
    title: str
    page_num: int
    source_ref: str


def _normalize_newlines(text: str) -> str:
    return text.replace("\r\n", "\n").replace("\r", "\n")


def _decode_text_bytes(content: bytes) -> str:
    for encoding in ("utf-8-sig", "utf-8", "gb18030"):
        try:
            return content.decode(encoding)
        except UnicodeDecodeError:
            continue
    raise UnsupportedDocumentError("Unable to decode text document as UTF-8 or GB18030.")


def _resolve_file_type(filename: str) -> Literal["pdf", "md", "txt"]:
    suffix = Path(filename).suffix.lower()
    if suffix in {".md", ".markdown"}:
        return "md"
    if suffix == ".txt":
        return "txt"
    if suffix == ".pdf":
        return "pdf"
    raise UnsupportedDocumentError(
        f"Unsupported document type {suffix or '(no extension)'!r}; supported: .pdf, .md, .txt."
    )


def _resolve_subject(filename: str, subject: str | None) -> str:
    if subject and subject.strip():
        return subject.strip()
    stem = Path(filename).stem.strip()
    return stem or "学习资料"


def _push_heading(stack: list[tuple[int, str]], level: int, title: str) -> str:
    while stack and stack[-1][0] >= level:
        stack.pop()
    stack.append((level, title))
    return " > ".join(item_title for _, item_title in stack)


def _match_plain_heading(line: str) -> tuple[int, str] | None:
    stripped = line.strip()
    if not stripped:
        return None

    md_match = _MD_HEADING_RE.match(stripped)
    if md_match:
        title = re.sub(r"(?:^|\s)#+$", "", md_match.group(2)).strip()
        if title:
            return len(md_match.group(1)), title

    if len(stripped) > 80 or stripped[-1] in _SENTENCE_END_CHARS:
        return None

    if len(stripped) <= 60 and _CN_CHAPTER_RE.match(stripped):
        return 1, stripped
    if len(stripped) <= 60 and _CN_SECTION_RE.match(stripped):
        return 2, stripped
    if _EN_CHAPTER_RE.match(stripped):
        return 1, stripped

    num_match = _MULTI_NUM_HEADING_RE.match(stripped)
    if num_match and len(stripped) <= 70:
        level = min(6, num_match.group(1).count(".") + 1)
        return level, stripped

    return None


def _build_paragraph_sections(
    text: str,
    *,
    max_section_chars: int,
    label_prefix: str = "第",
    label_suffix: str = "部分",
) -> list[_DraftSection]:
    paragraphs = [p.strip() for p in re.split(r"\n\s*\n+", text) if p.strip()]
    if not paragraphs:
        paragraphs = [text.strip()]

    target_limit = max(200, max_section_chars * 2)
    groups: list[str] = []
    current_parts: list[str] = []
    current_len = 0
    for para in paragraphs:
        added_len = len(para) + (2 if current_parts else 0)
        if current_parts and current_len + added_len > target_limit:
            groups.append("\n\n".join(current_parts))
            current_parts = [para]
            current_len = len(para)
        else:
            current_parts.append(para)
            current_len += added_len
    if current_parts:
        groups.append("\n\n".join(current_parts))

    sections: list[_DraftSection] = []
    for idx, body in enumerate(groups, start=1):
        title = f"{label_prefix} {idx} {label_suffix}".strip()
        sections.append(_DraftSection(level=1, title=title, source_ref=title, content=body))
    return sections


def _parse_markdown_sections(text: str, max_chunk_chars: int) -> tuple[list[_DraftSection], bool]:
    lines = text.split("\n")
    stack: list[tuple[int, str]] = []
    sections: list[_DraftSection] = []
    current_level = 1
    current_title = "引言"
    current_ref = "引言"
    current_lines: list[str] = []
    found_heading = False
    in_fence = False
    fence_char = ""
    fence_len = 0

    for line in lines:
        fence_match = _FENCE_RE.match(line)
        if fence_match:
            marker = fence_match.group(1)
            if not in_fence:
                in_fence = True
                fence_char = marker[0]
                fence_len = len(marker)
            elif marker[0] == fence_char and len(marker) >= fence_len:
                in_fence = False
                fence_char = ""
                fence_len = 0
            current_lines.append(line)
            continue

        if not in_fence:
            heading_match = _MD_HEADING_RE.match(line)
            if heading_match:
                title = re.sub(r"(?:^|\s)#+$", "", heading_match.group(2)).strip()
                if title:
                    body = "\n".join(current_lines).strip()
                    if found_heading or body:
                        sections.append(
                            _DraftSection(
                                level=current_level,
                                title=current_title,
                                source_ref=current_ref,
                                content=body,
                            )
                        )
                    found_heading = True
                    current_level = len(heading_match.group(1))
                    current_title = title
                    current_ref = _push_heading(stack, current_level, title)
                    current_lines = []
                    continue

        current_lines.append(line)

    tail_body = "\n".join(current_lines).strip()
    if found_heading:
        sections.append(
            _DraftSection(
                level=current_level,
                title=current_title,
                source_ref=current_ref,
                content=tail_body,
            )
        )
        return sections, True

    return _build_paragraph_sections(text, max_section_chars=max_chunk_chars), False


def _parse_txt_sections(text: str, max_chunk_chars: int) -> list[_DraftSection]:
    lines = text.split("\n")
    stack: list[tuple[int, str]] = []
    sections: list[_DraftSection] = []
    current_level = 1
    current_title = "引言"
    current_ref = "引言"
    current_lines: list[str] = []
    found_heading = False

    for line in lines:
        heading = _match_plain_heading(line)
        if heading is not None:
            body = "\n".join(current_lines).strip()
            if found_heading or body:
                sections.append(
                    _DraftSection(
                        level=current_level,
                        title=current_title,
                        source_ref=current_ref,
                        content=body,
                    )
                )
            found_heading = True
            current_level, current_title = heading
            current_ref = _push_heading(stack, current_level, current_title)
            current_lines = []
        else:
            current_lines.append(line)

    tail_body = "\n".join(current_lines).strip()
    if found_heading:
        sections.append(
            _DraftSection(
                level=current_level,
                title=current_title,
                source_ref=current_ref,
                content=tail_body,
            )
        )
        return sections

    return _build_paragraph_sections(text, max_section_chars=max_chunk_chars)


def _slice_same_page_toc_entries(
    page_text: str,
    entries_on_page: list[_TocEntry],
) -> list[str]:
    """Slice a single page's text across multiple TOC entries that start on that page."""
    if len(entries_on_page) == 1:
        return [page_text.strip()]

    positions: list[int | None] = []
    search_from = 0
    for entry in entries_on_page:
        idx = page_text.find(entry.title, search_from)
        positions.append(idx if idx != -1 else None)
        if idx != -1:
            search_from = idx + len(entry.title)

    first_matched_idx = next(
        (idx for idx, pos in enumerate(positions) if pos is not None),
        None,
    )
    unmatched_assigned = False
    results: list[str] = []

    for idx, entry in enumerate(entries_on_page):
        start_pos = positions[idx]
        next_pos = None
        for look_ahead in range(idx + 1, len(entries_on_page)):
            if positions[look_ahead] is not None:
                next_pos = positions[look_ahead]
                break

        has_child_next = (
            idx + 1 < len(entries_on_page)
            and entries_on_page[idx + 1].level > entry.level
        )
        if start_pos is not None:
            end_pos = next_pos if next_pos is not None else len(page_text)
            snippet = page_text[start_pos:end_pos].strip()
            if has_child_next:
                # Remove standalone parent heading line when child immediately follows on same page.
                body_lines = snippet.splitlines()
                snippet = "" if len(body_lines) <= 1 else "\n".join(body_lines[1:]).strip()
            results.append(snippet)
            continue

        if has_child_next:
            results.append("")
        elif not unmatched_assigned:
            unmatched_assigned = True
            if first_matched_idx is None:
                results.append(page_text.strip())
            elif idx < first_matched_idx:
                prefix_end = positions[first_matched_idx] or 0
                results.append(page_text[:prefix_end].strip())
            else:
                # Matched entries already cover this page; avoid duplicating the full page.
                results.append("")
        else:
            results.append("")
    return results


def _build_pdf_toc_sections(
    page_texts: list[str],
    raw_toc: list[list[object]],
) -> list[_DraftSection]:
    stack: list[tuple[int, str]] = []
    entries: list[_TocEntry] = []
    page_count = len(page_texts)

    for row in raw_toc:
        if len(row) < 3:
            continue
        try:
            level = max(1, int(row[0]))
            title = str(row[1]).strip()
            page_num = int(row[2])
        except (TypeError, ValueError):
            continue
        if not title or page_num < 1 or page_num > page_count:
            continue
        source_ref = _push_heading(stack, level, title)
        entries.append(
            _TocEntry(level=level, title=title, page_num=page_num, source_ref=source_ref)
        )

    if not entries:
        return []

    # Group entries by start page and allocate disjoint page ranges in ascending page order
    # so out-of-order / non-monotonic bookmarks never duplicate pages.
    groups_by_page: dict[int, list[tuple[int, _TocEntry]]] = {}
    for entry_idx, entry in enumerate(entries):
        groups_by_page.setdefault(entry.page_num, []).append((entry_idx, entry))

    sorted_pages = sorted(groups_by_page.keys())
    entry_slices: list[tuple[str, int, int]] = [("", 1, 1)] * len(entries)

    for pos, start_page in enumerate(sorted_pages):
        next_page = (
            sorted_pages[pos + 1] if pos + 1 < len(sorted_pages) else page_count + 1
        )
        end_page = max(start_page, next_page - 1)
        group_items = groups_by_page[start_page]
        same_page_slices = _slice_same_page_toc_entries(
            page_texts[start_page - 1],
            [entry for _, entry in group_items],
        )
        trailing_pages_text = "\n\n".join(
            p.strip() for p in page_texts[start_page:end_page] if p.strip()
        )
        non_parent_indices = [
            local_idx
            for local_idx, (_, entry) in enumerate(group_items)
            if not (
                local_idx + 1 < len(group_items)
                and group_items[local_idx + 1][1].level > entry.level
            )
        ]
        trailing_owner_idx = (
            non_parent_indices[-1] if non_parent_indices else len(group_items) - 1
        )

        for local_idx, (entry_idx, _) in enumerate(group_items):
            content_parts = (
                [same_page_slices[local_idx]] if same_page_slices[local_idx] else []
            )
            local_end = start_page
            if local_idx == trailing_owner_idx:
                if trailing_pages_text:
                    content_parts.append(trailing_pages_text)
                local_end = end_page
            entry_slices[entry_idx] = (
                "\n\n".join(content_parts).strip(),
                start_page,
                local_end,
            )

    sections: list[_DraftSection] = []
    first_page = sorted_pages[0]
    if first_page > 1:
        preface = "\n\n".join(
            p.strip() for p in page_texts[: first_page - 1] if p.strip()
        )
        if preface:
            sections.append(
                _DraftSection(
                    level=1,
                    title="前言",
                    source_ref="前言",
                    content=preface,
                    page_start=1,
                    page_end=first_page - 1,
                )
            )

    for entry_idx, entry in enumerate(entries):
        content, p_start, p_end = entry_slices[entry_idx]
        sections.append(
            _DraftSection(
                level=entry.level,
                title=entry.title,
                source_ref=entry.source_ref,
                content=content,
                page_start=p_start,
                page_end=p_end,
            )
        )

    return sections


def _build_pdf_fallback_sections(page_texts: list[str]) -> list[_DraftSection]:
    stack: list[tuple[int, str]] = []
    sections: list[_DraftSection] = []
    found_heading = False
    current_level = 1
    current_title = "第 1 页"
    current_ref = "第 1 页"
    current_page_start = 1
    current_page_end = 1
    current_lines: list[str] = []

    for page_num, page_text in enumerate(page_texts, start=1):
        if not page_text.strip():
            continue
        for line in page_text.split("\n"):
            heading = _match_plain_heading(line)
            if heading is not None:
                body = "\n".join(current_lines).strip()
                if found_heading or body:
                    sections.append(
                        _DraftSection(
                            level=current_level,
                            title=current_title,
                            source_ref=current_ref,
                            content=body,
                            page_start=current_page_start,
                            page_end=current_page_end,
                        )
                    )
                found_heading = True
                current_level, current_title = heading
                current_ref = _push_heading(stack, current_level, current_title)
                current_page_start = page_num
                current_page_end = page_num
                current_lines = []
            else:
                if not found_heading and not current_lines:
                    current_page_start = page_num
                    current_title = f"第 {page_num} 页"
                    current_ref = current_title
                current_page_end = page_num
                current_lines.append(line)

    if found_heading:
        sections.append(
            _DraftSection(
                level=current_level,
                title=current_title,
                source_ref=current_ref,
                content="\n".join(current_lines).strip(),
                page_start=current_page_start,
                page_end=current_page_end,
            )
        )
        return sections

    # Pure prose PDF with no headings: emit one clean section per non-empty page.
    return [
        _DraftSection(
            level=1,
            title=f"第 {page_num} 页",
            source_ref=f"第 {page_num} 页",
            content=page_text.strip(),
            page_start=page_num,
            page_end=page_num,
        )
        for page_num, page_text in enumerate(page_texts, start=1)
        if page_text.strip()
    ]


def _parse_pdf_sections(
    content: bytes,
    *,
    max_pages: int,
) -> tuple[list[_DraftSection], int, bool]:
    try:
        pdf_doc = pymupdf.open(stream=content, filetype="pdf")
    except Exception as exc:
        raise UnsupportedDocumentError(f"Failed to parse PDF document: {exc}") from exc

    with pdf_doc:
        page_count = int(pdf_doc.page_count)
        if page_count == 0:
            raise UnsupportedDocumentError("PDF document contains zero pages.")
        if page_count > max_pages:
            raise DocumentTooLargeError(
                f"PDF document has {page_count} pages, exceeding limit of {max_pages}.",
                reason="pages",
                actual=page_count,
                limit=max_pages,
            )

        page_texts = [
            _normalize_newlines(pdf_doc[i].get_text("text") or "")
            for i in range(page_count)
        ]
        if not any(text.strip() for text in page_texts):
            raise UnsupportedDocumentError("PDF document contains no extractable text.")

        raw_toc = pdf_doc.get_toc(simple=True)
        if raw_toc:
            toc_sections = _build_pdf_toc_sections(page_texts, raw_toc)
            if toc_sections:
                return toc_sections, page_count, True

        return _build_pdf_fallback_sections(page_texts), page_count, False


def _slice_oversized_segment(segment: str, max_chunk_chars: int) -> list[str]:
    pieces: list[str] = []
    remaining = segment.strip()
    overlap = min(80, max_chunk_chars // 6) if max_chunk_chars >= 40 else 0

    while len(remaining) > max_chunk_chars:
        window = remaining[:max_chunk_chars]
        split_at = -1
        min_break = max(1, max_chunk_chars // 3)
        for delim in _SPLIT_DELIMITERS:
            idx = window.rfind(delim)
            if idx >= min_break:
                candidate = idx + len(delim)
                if candidate <= max_chunk_chars:
                    split_at = max(split_at, candidate)

        if split_at <= 0:
            split_at = max_chunk_chars

        piece = remaining[:split_at].strip()
        if piece:
            pieces.append(piece)

        advance = split_at
        if overlap > 0 and split_at > overlap:
            advance = split_at - overlap
        remaining = remaining[advance:].strip()

    if remaining:
        pieces.append(remaining)
    return pieces


def _split_text_into_chunks(text: str, max_chunk_chars: int) -> list[str]:
    cleaned = text.strip()
    if not cleaned:
        return []
    if len(cleaned) <= max_chunk_chars:
        return [cleaned]

    paragraphs = [p.strip() for p in re.split(r"\n\s*\n+", cleaned) if p.strip()]
    chunks: list[str] = []
    buffer_parts: list[str] = []
    buffer_len = 0

    for para in paragraphs:
        if len(para) > max_chunk_chars:
            if buffer_parts:
                chunks.append("\n\n".join(buffer_parts))
                buffer_parts = []
                buffer_len = 0
            chunks.extend(_slice_oversized_segment(para, max_chunk_chars))
            continue

        added_len = len(para) + (2 if buffer_parts else 0)
        if buffer_parts and buffer_len + added_len > max_chunk_chars:
            chunks.append("\n\n".join(buffer_parts))
            buffer_parts = [para]
            buffer_len = len(para)
        else:
            buffer_parts.append(para)
            buffer_len += added_len

    if buffer_parts:
        chunks.append("\n\n".join(buffer_parts))

    return chunks


def parse_study_document(
    filename: str,
    content: bytes,
    max_bytes: int = DEFAULT_MAX_UPLOAD_BYTES,
    max_pages: int = DEFAULT_MAX_PDF_PAGES,
    *,
    subject: str | None = None,
    max_chunk_chars: int = DEFAULT_MAX_CHUNK_CHARS,
) -> ParsedDocument:
    """Parse `.pdf`, `.md`, or `.txt` study material into sections and bounded chunks."""
    if max_bytes <= 0:
        raise ValueError("max_bytes must be positive.")
    if max_pages <= 0:
        raise ValueError("max_pages must be positive.")
    if max_chunk_chars <= 0:
        raise ValueError("max_chunk_chars must be positive.")

    if len(content) > max_bytes:
        raise DocumentTooLargeError(
            f"Document size {len(content)} bytes exceeds limit of {max_bytes} bytes.",
            reason="bytes",
            actual=len(content),
            limit=max_bytes,
        )
    if not content:
        raise UnsupportedDocumentError("Uploaded document is empty.")

    file_type = _resolve_file_type(filename)
    resolved_subject = _resolve_subject(filename, subject)
    document_id = f"doc_{uuid.uuid4().hex[:12]}"

    if file_type == "pdf":
        draft_sections, page_count, used_toc = _parse_pdf_sections(
            content,
            max_pages=max_pages,
        )
    else:
        text = _normalize_newlines(_decode_text_bytes(content))
        if not text.strip():
            raise UnsupportedDocumentError("Uploaded document contains no readable text.")
        page_count = max(1, math.ceil(len(text) / 2000))
        if file_type == "md":
            draft_sections, used_toc = _parse_markdown_sections(text, max_chunk_chars)
        else:
            draft_sections = _parse_txt_sections(text, max_chunk_chars)
            used_toc = False

    sections = [
        DocumentSection(
            section_id=f"{document_id}_sec_{idx}",
            level=draft.level,
            title=draft.title,
            source_ref=draft.source_ref,
            content=draft.content,
            page_start=draft.page_start,
            page_end=draft.page_end,
        )
        for idx, draft in enumerate(draft_sections, start=1)
    ]

    chunks: list[DocumentChunk] = []
    chunk_index = 0
    for idx, section in enumerate(sections):
        has_child = idx + 1 < len(sections) and sections[idx + 1].level > section.level
        if not section.content.strip():
            if has_child:
                continue
            pieces = [section.source_ref[:max_chunk_chars]]
        else:
            pieces = _split_text_into_chunks(section.content, max_chunk_chars)

        for piece in pieces:
            chunks.append(
                DocumentChunk(
                    chunk_id=f"{document_id}_chk_{chunk_index}",
                    document_id=document_id,
                    section_id=section.section_id,
                    source_ref=section.source_ref,
                    content=piece,
                    chunk_index=chunk_index,
                )
            )
            chunk_index += 1

    return ParsedDocument(
        document_id=document_id,
        filename=filename,
        subject=resolved_subject,
        file_type=file_type,
        page_count=page_count,
        used_toc=used_toc,
        sections=sections,
        chunks=chunks,
    )
