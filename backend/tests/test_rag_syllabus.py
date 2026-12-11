from __future__ import annotations

import json
import sqlite3
from pathlib import Path
from typing import Any, TypeVar

import pymupdf
import pytest
from fastapi.testclient import TestClient
from pydantic import BaseModel

from app.dependencies import get_backend_store as dep_get_backend_store
from app.dependencies import get_chunk_index as dep_get_chunk_index
from app.dependencies import get_llm_client as dep_get_llm_client
from app.llm.client import OpenAICompatibleClient
from app.main import app, get_backend_store, get_chunk_index, get_llm_client
from app.rag.decomposer import (
    DecomposedTaskItem,
    LLMDecomposedTasks,
    decompose_to_backlog,
)
from app.rag.parser import (
    DocumentTooLargeError,
    ParsedDocument,
    UnsupportedDocumentError,
    parse_study_document,
)
from app.rag.vector_store import LocalChunkIndex, SearchHit
from app.schemas.schedule import SyllabusItemDTO, UsageStats
from app.storage.db import BackendStore

T = TypeVar("T", bound=BaseModel)


class ScriptedSyllabusLLMClient:
    """Deterministic mock LLMClient returning scripted structured outputs."""

    def __init__(self, responses: list[tuple[BaseModel, UsageStats]]) -> None:
        self._responses = list(responses)
        self.calls: list[list[dict[str, Any]]] = []

    async def complete_structured(
        self,
        messages: list[dict[str, Any]],
        response_model: type[T],
        temperature: float = 0.2,
    ) -> tuple[T, UsageStats]:
        if len(self.calls) >= len(self._responses):
            raise AssertionError(
                f"Mock LLM called {len(self.calls) + 1} times, only {len(self._responses)} scripted."
            )
        self.calls.append([dict(m) for m in messages])
        payload, usage = self._responses[len(self.calls) - 1]
        return response_model.model_validate(payload.model_dump()), usage

    async def complete_with_tools(
        self,
        messages: list[dict[str, Any]],
        tools: list[dict[str, Any]],
        temperature: float = 0.2,
    ) -> tuple[Any, UsageStats]:
        raise NotImplementedError("Syllabus decomposer only uses complete_structured.")


def _make_pdf_bytes(
    pages_text: list[str],
    *,
    toc: list[list[Any]] | None = None,
    use_cjk_font: bool = False,
) -> bytes:
    doc = pymupdf.open()
    try:
        for text in pages_text:
            page = doc.new_page()
            if text:
                kwargs: dict[str, Any] = {"fontname": "china-s"} if use_cjk_font else {}
                page.insert_text((72, 72), text, **kwargs)
        if toc is not None:
            doc.set_toc(toc)
        return doc.tobytes()
    finally:
        doc.close()


def test_parse_markdown_hierarchy_and_bounded_chunking():
    md_text = "\n".join(
        [
            "# 第1章 函数与极限",
            "研究变量之间的依赖关系与变化趋势。",
            "",
            "# 第2章 导数",
            "## 2.1 定义",
            "导数是函数在某一点处的瞬时变化率，定义为增量比的极限。",
            "```python",
            "# 这是一行代码注释，不应被解析为标题",
            "def derivative(f, x, h=1e-5):",
            "    return (f(x + h) - f(x)) / h",
            "```",
            "### 2.1.1 几何意义",
            "函数 y=f(x) 在点 x0 处的导数等于曲线在该点处切线的斜率。" * 12,
            "",
            "## 2.2 求导法则",
            "基本求导公式与四则运算、复合函数链式求导法则。",
        ]
    ).encode("utf-8")

    parsed = parse_study_document(
        "calculus_outline.md",
        md_text,
        subject="高等数学",
        max_chunk_chars=220,
    )

    assert isinstance(parsed, ParsedDocument)
    assert parsed.filename == "calculus_outline.md"
    assert parsed.subject == "高等数学"
    assert parsed.file_type == "md"
    assert parsed.used_toc is True
    assert parsed.page_count >= 1

    refs = [s.source_ref for s in parsed.sections]
    assert "第1章 函数与极限" in refs
    assert "第2章 导数 > 2.1 定义" in refs
    assert "第2章 导数 > 2.1 定义 > 2.1.1 几何意义" in refs
    assert "第2章 导数 > 2.2 求导法则" in refs
    assert not any("代码注释" in s.title for s in parsed.sections)

    assert len(parsed.chunks) >= 4
    assert [c.chunk_index for c in parsed.chunks] == list(range(len(parsed.chunks)))
    for chunk in parsed.chunks:
        assert 0 < len(chunk.content) <= 220
        assert chunk.document_id == parsed.document_id
        assert chunk.source_ref in refs


def test_parse_txt_and_unsupported_document_errors():
    plain_txt = (
        "第一段：英语长难句拆解方法，先找谓语动词再区分从句。\n\n"
        "第二段：阅读理解主旨题需要关注首尾段与转折信号词。"
    ).encode("utf-8")
    parsed_txt = parse_study_document("english_notes.txt", plain_txt, max_chunk_chars=50)
    assert parsed_txt.file_type == "txt"
    assert parsed_txt.used_toc is False
    assert parsed_txt.subject == "english_notes"
    assert len(parsed_txt.sections) >= 1
    assert all(0 < len(c.content) <= 50 for c in parsed_txt.chunks)

    with pytest.raises(UnsupportedDocumentError):
        parse_study_document("empty.md", b"   \n\t  ")

    with pytest.raises(UnsupportedDocumentError):
        parse_study_document("notes.docx", b"fake-docx-binary")

    with pytest.raises(UnsupportedDocumentError):
        parse_study_document("broken.pdf", b"not-a-valid-pdf")


def test_review_focus_3_size_page_limits_and_pdf_toc_fallback():
    # >20MB payload fails fast with DocumentTooLargeError(reason="bytes")
    oversized = b"a" * (20 * 1024 * 1024 + 1)
    with pytest.raises(DocumentTooLargeError) as byte_exc:
        parse_study_document("huge.pdf", oversized)
    assert byte_exc.value.reason == "bytes"

    # 301-page PDF fails fast with DocumentTooLargeError(reason="pages")
    pdf_301 = _make_pdf_bytes(["" for _ in range(301)])
    with pytest.raises(DocumentTooLargeError) as page_exc:
        parse_study_document("long_book.pdf", pdf_301)
    assert page_exc.value.reason == "pages"

    # Valid PDF WITH embedded TOC builds hierarchical source_ref
    pdf_with_toc = _make_pdf_bytes(
        [
            "第1章 极限\n1.1 数列极限定义与收敛性。",
            "第2章 导数\n2.1 定义\n导数是变化率的极限。",
        ],
        toc=[
            [1, "第1章 极限", 1],
            [2, "1.1 数列极限", 1],
            [1, "第2章 导数", 2],
            [2, "2.1 定义", 2],
        ],
        use_cjk_font=True,
    )
    parsed_toc = parse_study_document("gaoshu.pdf", pdf_with_toc, subject="高等数学")
    assert parsed_toc.file_type == "pdf"
    assert parsed_toc.used_toc is True
    assert parsed_toc.page_count == 2
    assert any(s.source_ref == "第2章 导数 > 2.1 定义" for s in parsed_toc.sections)

    # Valid PyMuPDF-generated PDF with NO embedded TOC + text headings
    toc_less_headings_pdf = _make_pdf_bytes(
        [
            "第1章 函数与极限\n研究函数极限的四则运算与夹逼准则。",
            "2.1 导数的定义\n导数反映函数在某一点的局部线性变化率。",
        ],
        toc=None,
        use_cjk_font=True,
    )
    parsed_no_toc_headings = parse_study_document("no_toc_headings.pdf", toc_less_headings_pdf)
    assert parsed_no_toc_headings.used_toc is False
    assert parsed_no_toc_headings.page_count == 2
    assert len(parsed_no_toc_headings.sections) >= 2
    assert len(parsed_no_toc_headings.chunks) >= 2

    # Valid PyMuPDF-generated PDF with NO embedded TOC and NO headings -> page paragraph fallback
    toc_less_plain_pdf = _make_pdf_bytes(
        [
            "Gradient descent updates parameters iteratively along the negative gradient.",
            "Backpropagation applies the chain rule efficiently across neural network layers.",
        ],
        toc=None,
        use_cjk_font=False,
    )
    parsed_no_toc_plain = parse_study_document("plain_notes.pdf", toc_less_plain_pdf)
    assert parsed_no_toc_plain.used_toc is False
    assert parsed_no_toc_plain.page_count == 2
    assert [s.source_ref for s in parsed_no_toc_plain.sections] == ["第 1 页", "第 2 页"]
    assert len(parsed_no_toc_plain.chunks) >= 2


def test_local_chunk_index_cjk_and_english_search_and_persistence(tmp_path: Path):
    md = "\n".join(
        [
            "# 第1章 极限",
            "数列极限与函数极限的 ε-δ 严格定义。",
            "# 第2章 导数",
            "## 2.1 定义",
            "导数是函数在某一点处的变化率，即函数增量与自变量增量比值的极限。",
            "# 第3章 机器学习优化",
            "Gradient descent and stochastic optimization minimize empirical loss functions.",
        ]
    ).encode("utf-8")
    parsed = parse_study_document("mixed.md", md, subject="数学与机器学习")

    db_file = tmp_path / "rag_store.db"
    index = LocalChunkIndex(db_file)
    inserted = index.index_document(parsed)
    assert inserted == len(parsed.chunks)

    # Idempotent re-index replaces existing chunks cleanly
    assert index.index_document(parsed) == len(parsed.chunks)

    # Re-open from disk to verify persistence
    reopened = LocalChunkIndex(db_file)
    cjk_hits = reopened.search(parsed.document_id, "导数 定义", top_k=3)
    assert len(cjk_hits) >= 1
    assert isinstance(cjk_hits[0], SearchHit)
    assert cjk_hits[0].source_ref == "第2章 导数 > 2.1 定义"
    assert cjk_hits[0].score > 0.0

    # Continuous CJK phrase without spaces also matches accurately
    cjk_phrase_hits = reopened.search(parsed.document_id, "导数的变化率定义", top_k=2)
    assert cjk_phrase_hits[0].source_ref == "第2章 导数 > 2.1 定义"

    # English query matches English chunk
    en_hits = reopened.search(parsed.document_id, "gradient descent optimization", top_k=2)
    assert len(en_hits) >= 1
    assert en_hits[0].source_ref == "第3章 机器学习优化"

    # Unrelated CJK queries (including shared single chars like 数 in 数据库) return empty list
    assert reopened.search(parsed.document_id, "有机化学分子结构", top_k=5) == []
    assert reopened.search(parsed.document_id, "数据库事务", top_k=5) == []

    # Optional embedding callback blends semantic scores cleanly
    def _mock_embed(texts: list[str]) -> list[list[float]]:
        vecs: list[list[float]] = []
        for t in texts:
            vecs.append([1.0 if "optimization" in t.lower() or "optimizer" in t.lower() else 0.0, 0.5])
        return vecs

    hybrid_index = LocalChunkIndex(":memory:", embed_fn=_mock_embed)
    hybrid_index.index_document(parsed)
    hybrid_hits = hybrid_index.search(parsed.document_id, "optimizer", top_k=2)
    assert len(hybrid_hits) >= 1
    assert hybrid_hits[0].source_ref == "第3章 机器学习优化"


@pytest.mark.asyncio
async def test_decompose_to_backlog_with_llm_and_deterministic_fallback():
    md = "\n".join(
        [
            "# 第2章 导数",
            "## 2.1 定义",
            "导数的概念、左导数与右导数以及可导与连续的关系。",
            "## 2.2 求导法则",
            "和差积商求导、反函数求导与复合函数链式法则。",
        ]
    ).encode("utf-8")
    parsed = parse_study_document("calc.md", md, subject="高等数学")
    index = LocalChunkIndex(":memory:")
    index.index_document(parsed)

    mock_llm = ScriptedSyllabusLLMClient(
        [
            (
                LLMDecomposedTasks(
                    tasks=[
                        DecomposedTaskItem(
                            title="精读导数定义与可导性判定",
                            subject="",
                            estimated_lessons=1,
                            source_ref="第2章 导数 > 2.1 定义",
                        ),
                        DecomposedTaskItem(
                            title="复合函数链式求导专项训练",
                            subject="高等数学",
                            estimated_lessons=2,
                            source_ref="",
                        ),
                    ]
                ),
                UsageStats(
                    prompt_tokens=180,
                    completion_tokens=65,
                    total_tokens=245,
                    latency_ms=42.0,
                    model="mock-rag",
                ),
            )
        ]
    )

    items, usage = await decompose_to_backlog(
        parsed,
        lesson_minutes=50,
        llm_client=mock_llm,
        chunk_index=index,
    )
    assert len(mock_llm.calls) == 1
    assert usage.total_tokens == 245
    assert len(items) == 2
    assert all(isinstance(it, SyllabusItemDTO) for it in items)
    assert [it.sort_order for it in items] == [1, 2]
    assert all(it.status == "pending" for it in items)
    assert items[0].subject == "高等数学"
    assert items[0].source_ref == "第2章 导数 > 2.1 定义"
    # Missing source_ref snapped to a real parsed section source_ref
    valid_refs = {s.source_ref for s in parsed.sections}
    assert items[1].source_ref in valid_refs

    # Offline fallback when llm_client is None
    offline_items, offline_usage = await decompose_to_backlog(
        parsed,
        lesson_minutes=50,
        llm_client=None,
        chunk_index=index,
    )
    assert offline_usage.total_tokens == 0
    assert len(offline_items) == 2
    assert [it.source_ref for it in offline_items] == [
        "第2章 导数 > 2.1 定义",
        "第2章 导数 > 2.2 求导法则",
    ]
    assert all(it.status == "pending" for it in offline_items)

    # Fallback when LLM returns empty task list
    empty_llm = ScriptedSyllabusLLMClient(
        [
            (
                LLMDecomposedTasks(tasks=[]),
                UsageStats(prompt_tokens=50, completion_tokens=5, total_tokens=55, model="mock-empty"),
            )
        ]
    )
    fallback_items, fallback_usage = await decompose_to_backlog(
        parsed,
        lesson_minutes=50,
        llm_client=empty_llm,
        chunk_index=index,
    )
    assert fallback_usage.total_tokens == 55
    assert len(fallback_items) == 2


def test_syllabus_api_review_focus_3_and_backlog_roundtrip(tmp_path: Path):
    db_file = tmp_path / "api_test.db"
    store = BackendStore(db_file)
    chunk_index = LocalChunkIndex(db_file)

    mock_llm = ScriptedSyllabusLLMClient(
        [
            (
                LLMDecomposedTasks(
                    tasks=[
                        DecomposedTaskItem(
                            title="无目录PDF第1页重点精读",
                            subject="机器学习",
                            estimated_lessons=1,
                            source_ref="第 1 页",
                        )
                    ]
                ),
                UsageStats(prompt_tokens=100, completion_tokens=30, total_tokens=130, model="mock"),
            ),
            (
                LLMDecomposedTasks(
                    tasks=[
                        DecomposedTaskItem(
                            title="2.1 导数定义精练（50分钟）",
                            subject="高等数学",
                            estimated_lessons=1,
                            source_ref="第2章 导数 > 2.1 定义",
                        ),
                        DecomposedTaskItem(
                            title="2.2 求导法则刷题（50分钟）",
                            subject="高等数学",
                            estimated_lessons=1,
                            source_ref="第2章 导数 > 2.2 求导法则",
                        ),
                    ]
                ),
                UsageStats(prompt_tokens=140, completion_tokens=45, total_tokens=185, model="mock"),
            ),
        ]
    )

    assert get_backend_store is dep_get_backend_store
    assert get_chunk_index is dep_get_chunk_index
    assert get_llm_client is dep_get_llm_client

    app.dependency_overrides[get_backend_store] = lambda: store
    app.dependency_overrides[get_chunk_index] = lambda: chunk_index
    app.dependency_overrides[get_llm_client] = lambda: mock_llm

    try:
        client = TestClient(app)

        # 1. Review Focus #3: >20MB payload -> HTTP 413
        oversized = b"x" * (20 * 1024 * 1024 + 1)
        resp_413 = client.post(
            "/api/v1/syllabus/upload",
            files={"file": ("too_big.txt", oversized, "text/plain")},
        )
        assert resp_413.status_code == 413

        # 2. Review Focus #3: 301-page PDF -> HTTP 422
        pdf_301 = _make_pdf_bytes(["" for _ in range(301)])
        resp_301 = client.post(
            "/api/v1/syllabus/upload",
            files={"file": ("too_many_pages.pdf", pdf_301, "application/pdf")},
        )
        assert resp_301.status_code == 422

        # 3. Unsupported extension -> HTTP 422
        resp_bad_ext = client.post(
            "/api/v1/syllabus/upload",
            files={"file": ("archive.zip", b"PK\x03\x04", "application/zip")},
        )
        assert resp_bad_ext.status_code == 422

        # 4. Review Focus #3: TOC-less PyMuPDF PDF succeeds cleanly
        toc_less_pdf = _make_pdf_bytes(
            ["Linear regression minimizes squared error across training samples."],
            toc=None,
        )
        resp_pdf = client.post(
            "/api/v1/syllabus/upload",
            files={"file": ("ml_intro.pdf", toc_less_pdf, "application/pdf")},
            data={"subject": "机器学习", "lesson_minutes": "50"},
        )
        assert resp_pdf.status_code == 200
        pdf_body = resp_pdf.json()
        assert pdf_body["used_toc"] is False
        assert pdf_body["chunk_count"] >= 1
        assert len(pdf_body["items"]) == 1
        assert pdf_body["items"][0]["status"] == "pending"

        # 5. Markdown outline upload -> GET /api/v1/syllabus -> PATCH status
        md_content = (
            "# 第2章 导数\n"
            "## 2.1 定义\n"
            "导数是变化率的极限。\n"
            "## 2.2 求导法则\n"
            "链式法则与四则求导。\n"
        ).encode("utf-8")
        resp_md = client.post(
            "/api/v1/syllabus/upload",
            files={"file": ("calc.md", md_content, "text/markdown")},
            data={"subject": "高等数学", "lesson_minutes": "50"},
        )
        assert resp_md.status_code == 200
        md_body = resp_md.json()
        assert md_body["used_toc"] is True
        assert md_body["document"]["subject"] == "高等数学"
        assert md_body["usage"]["total_tokens"] == 185
        md_doc_id = md_body["document"]["id"]
        first_item_id = md_body["items"][0]["id"]

        # Uploaded chunks are searchable in LocalChunkIndex sharing the same SQLite DB
        rag_hits = chunk_index.search(md_doc_id, "导数 变化率", top_k=2)
        assert len(rag_hits) >= 1
        assert rag_hits[0].source_ref == "第2章 导数 > 2.1 定义"

        # GET /api/v1/syllabus filtered by document_id and status
        resp_list = client.get(
            "/api/v1/syllabus",
            params={"document_id": md_doc_id, "status": "pending"},
        )
        assert resp_list.status_code == 200
        list_body = resp_list.json()
        assert len(list_body["documents"]) == 2
        assert len(list_body["items"]) == 2
        assert all(item["status"] == "pending" for item in list_body["items"])
        assert list_body["items"][0]["source_ref"] == "第2章 导数 > 2.1 定义"

        # PATCH /api/v1/syllabus/{item_id} -> completed
        resp_patch = client.patch(
            f"/api/v1/syllabus/{first_item_id}",
            json={"status": "completed"},
        )
        assert resp_patch.status_code == 200
        assert resp_patch.json()["status"] == "completed"

        resp_completed = client.get(
            "/api/v1/syllabus",
            params={"document_id": md_doc_id, "status": "completed"},
        )
        assert resp_completed.status_code == 200
        assert [it["id"] for it in resp_completed.json()["items"]] == [first_item_id]

        # PATCH missing item -> 404
        resp_404 = client.patch(
            "/api/v1/syllabus/syl_does_not_exist",
            json={"status": "completed"},
        )
        assert resp_404.status_code == 404

        # Offline upload with unconfigured OpenAI API key succeeds deterministically
        app.dependency_overrides[get_llm_client] = lambda: OpenAICompatibleClient(
            base_url="https://api.openai.com/v1",
            api_key="",
            model="deepseek-chat",
        )
        resp_offline = client.post(
            "/api/v1/syllabus/upload",
            files={"file": ("offline.md", md_content, "text/markdown")},
            data={"subject": "高等数学"},
        )
        assert resp_offline.status_code == 200
        offline_body = resp_offline.json()
        assert len(offline_body["items"]) == 2
        assert offline_body["usage"]["total_tokens"] == 0
    finally:
        app.dependency_overrides.clear()
        store.close()
        chunk_index.close()


def test_positional_limits_and_non_monotonic_same_page_pdf_toc():
    # Fix #1: Positional max_bytes and max_pages parameters
    with pytest.raises(DocumentTooLargeError) as pos_byte_exc:
        parse_study_document("small.txt", b"0123456789abcdef", 8, 5)
    assert pos_byte_exc.value.reason == "bytes"

    pdf_3_pages = _make_pdf_bytes(["Page 1", "Page 2", "Page 3"])
    with pytest.raises(DocumentTooLargeError) as pos_page_exc:
        parse_study_document("three.pdf", pdf_3_pages, 1024 * 1024, 2)
    assert pos_page_exc.value.reason == "pages"

    # Fix #3a: Same-page unmatched siblings must not duplicate full page text
    same_page_unmatched = _make_pdf_bytes(
        ["Unique body paragraph about Laplace transforms on page one."],
        toc=[
            [1, "Chapter 1", 1],
            [2, "Bookmark Alias Alpha", 1],
            [2, "Bookmark Alias Beta", 1],
            [2, "Bookmark Alias Gamma", 1],
        ],
    )
    parsed_same = parse_study_document("same_page.pdf", same_page_unmatched)
    full_page_hits = [
        s for s in parsed_same.sections if "Laplace transforms" in s.content
    ]
    assert len(full_page_hits) == 1
    assert sum("Laplace transforms" in c.content for c in parsed_same.chunks) == 1

    # Fix #3a: Forward-only search avoids rewinding onto earlier occurrences
    forward_pdf = _make_pdf_bytes(
        [
            "Intro mentions Beta briefly.\n"
            "Section Alpha details limits.\n"
            "Section Gamma covers series."
        ],
        toc=[
            [1, "Section Alpha", 1],
            [1, "Beta", 1],  # only appears BEFORE Section Alpha; forward search must not rewind
            [1, "Section Gamma", 1],
        ],
    )
    parsed_forward = parse_study_document("forward.pdf", forward_pdf)
    assert "Section Alpha details limits." in parsed_forward.sections[0].content
    assert parsed_forward.sections[1].content == ""
    assert "Section Gamma" in parsed_forward.sections[2].content

    # Fix #3b: Non-monotonic bookmark page numbers never duplicate trailing pages
    non_monotonic_pdf = _make_pdf_bytes(
        [
            "UniquePageOneAlpha",
            "UniquePageTwoBeta",
            "UniquePageThreeGamma",
            "UniquePageFourDelta",
        ],
        toc=[
            [1, "Ch 1", 1],
            [1, "Out-of-order Jump", 3],
            [1, "Ch 2", 2],
            [1, "Ch 3", 4],
        ],
    )
    parsed_non_mono = parse_study_document("non_mono.pdf", non_monotonic_pdf)
    for token in (
        "UniquePageOneAlpha",
        "UniquePageTwoBeta",
        "UniquePageThreeGamma",
        "UniquePageFourDelta",
    ):
        assert sum(token in s.content for s in parsed_non_mono.sections) == 1


def test_local_chunk_index_section_scoped_search():
    md = "\n".join(
        [
            "# 第1章 极限",
            "## 定义",
            "极限的定义关注数列或函数在无限趋近过程中的稳定值。",
            "# 第2章 导数",
            "## 定义",
            "导数的定义关注函数增量与自变量增量之比的极限变化率。",
        ]
    ).encode("utf-8")
    parsed = parse_study_document("scoped.md", md, subject="高等数学")
    index = LocalChunkIndex(":memory:")
    index.index_document(parsed)

    sec_limit = next(s for s in parsed.sections if s.source_ref == "第1章 极限 > 定义")
    sec_deriv = next(s for s in parsed.sections if s.source_ref == "第2章 导数 > 定义")

    scoped_limit_hits = index.search(
        parsed.document_id,
        "定义 稳定值 变化率",
        top_k=5,
        section_id=sec_limit.section_id,
    )
    assert len(scoped_limit_hits) == 1
    assert scoped_limit_hits[0].source_ref == "第1章 极限 > 定义"

    scoped_deriv_hits = index.search(
        parsed.document_id,
        "定义 稳定值 变化率",
        top_k=5,
        section_id=sec_deriv.section_id,
    )
    assert len(scoped_deriv_hits) == 1
    assert scoped_deriv_hits[0].source_ref == "第2章 导数 > 定义"


@pytest.mark.asyncio
async def test_decompose_to_backlog_preserves_tail_coverage_over_50_sections():
    lines: list[str] = []
    for idx in range(1, 76):
        lines.append(f"# 第{idx}节 专题{idx}")
        lines.append(f"这是第{idx}节的详细知识点内容，包含例题与课后习题讲解。")
    parsed = parse_study_document(
        "seventy_five_sections.md",
        "\n".join(lines).encode("utf-8"),
        subject="综合复习",
    )
    assert len(parsed.sections) == 75

    index = LocalChunkIndex(":memory:")
    index.index_document(parsed)

    mock_llm = ScriptedSyllabusLLMClient(
        [
            (
                LLMDecomposedTasks(
                    tasks=[
                        DecomposedTaskItem(
                            title="开篇第1节复习",
                            subject="综合复习",
                            estimated_lessons=1,
                            source_ref="第1节 专题1",
                        ),
                        DecomposedTaskItem(
                            title="收尾第75节总结",
                            subject="综合复习",
                            estimated_lessons=1,
                            source_ref="第75节 专题75",
                        ),
                    ]
                ),
                UsageStats(prompt_tokens=300, completion_tokens=50, total_tokens=350, model="mock"),
            )
        ]
    )

    items, usage = await decompose_to_backlog(
        parsed,
        lesson_minutes=50,
        llm_client=mock_llm,
        chunk_index=index,
    )
    assert usage.total_tokens == 350
    assert items[-1].source_ref == "第75节 专题75"

    prompt_payload = json.loads(mock_llm.calls[0][1]["content"])
    assert len(prompt_payload["sections"]) <= 50
    assert "第75节 专题75" in prompt_payload["available_source_refs"]
    all_summarized_refs = [
        ref
        for entry in prompt_payload["sections"]
        for ref in entry.get("included_source_refs", [entry["source_ref"]])
    ]
    assert "第1节 专题1" in all_summarized_refs
    assert "第40节 专题40" in all_summarized_refs
    assert "第75节 专题75" in all_summarized_refs


def test_upload_failure_cleans_up_orphaned_chunks(tmp_path: Path, monkeypatch: pytest.MonkeyPatch):
    db_file = tmp_path / "orphan_guard.db"
    store = BackendStore(db_file)
    chunk_index = LocalChunkIndex(db_file)

    async def _failing_decompose(*_args: Any, **_kwargs: Any) -> Any:
        raise RuntimeError("Simulated decomposer failure")

    monkeypatch.setattr("app.api.syllabus.decompose_to_backlog", _failing_decompose)
    app.dependency_overrides[get_backend_store] = lambda: store
    app.dependency_overrides[get_chunk_index] = lambda: chunk_index
    app.dependency_overrides[get_llm_client] = lambda: ScriptedSyllabusLLMClient([])

    try:
        client = TestClient(app, raise_server_exceptions=False)
        resp = client.post(
            "/api/v1/syllabus/upload",
            files={"file": ("fail.md", b"# Ch 1\nSome syllabus content.", "text/markdown")},
        )
        assert resp.status_code == 500
        assert store.list_syllabus_documents() == []
        assert store.list_syllabus_items() == []
        with sqlite3.connect(db_file) as conn:
            chunk_rows = conn.execute("SELECT COUNT(*) FROM rag_chunks").fetchone()[0]
        assert chunk_rows == 0
    finally:
        app.dependency_overrides.clear()
        store.close()
        chunk_index.close()


def test_vector_store_cosine_length_validation_and_embed_only_query():
    from app.rag.vector_store import _cosine_similarity

    with pytest.raises(ValueError, match="dimensions must match"):
        _cosine_similarity([1.0, 0.0], [1.0, 0.0, 0.0])

    md = (
        "# 第1章 微积分\n"
        "利用极限与连续性求解复杂数学分析题目。\n"
        "# 第2章 线性代数\n"
        "矩阵特征值与向量空间正交分解。\n"
    ).encode("utf-8")
    parsed = parse_study_document("math.md", md, subject="数学")

    def _semantic_embed(texts: list[str]) -> list[list[float]]:
        vecs: list[list[float]] = []
        for t in texts:
            if "矩阵" in t or t.strip() == "+++":
                vecs.append([0.0, 1.0])
            else:
                vecs.append([1.0, 0.0])
        return vecs

    idx = LocalChunkIndex(":memory:", embed_fn=_semantic_embed)
    idx.index_document(parsed)
    # Query '+++' produces zero lexical tokens, yet embed_fn still retrieves Chapter 2
    hits = idx.search(parsed.document_id, "+++", top_k=1)
    assert len(hits) == 1
    assert hits[0].source_ref == "第2章 线性代数"
    idx.close()
