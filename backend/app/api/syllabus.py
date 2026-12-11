"""Syllabus upload, backlog retrieval, and task completion status API endpoints."""

from __future__ import annotations

import anyio
from fastapi import APIRouter, Depends, File, Form, HTTPException, Query, UploadFile
from pydantic import BaseModel

from app.config import Settings, get_settings
from app.dependencies import get_backend_store, get_chunk_index, get_llm_client
from app.llm.client import LLMClient, OpenAICompatibleClient
from app.rag.decomposer import decompose_to_backlog
from app.rag.parser import (
    DocumentTooLargeError,
    UnsupportedDocumentError,
    parse_study_document,
)
from app.rag.vector_store import LocalChunkIndex
from app.schemas.schedule import SyllabusItemDTO, SyllabusItemStatus, UsageStats
from app.storage.db import BackendStore

router = APIRouter(prefix="/api/v1/syllabus", tags=["syllabus"])

_UPLOAD_READ_CHUNK_BYTES = 1024 * 1024


class SyllabusDocumentDTO(BaseModel):
    """Persisted metadata for an uploaded study syllabus document."""

    id: str
    filename: str
    subject: str
    page_count: int
    chunk_count: int
    created_at: int


class SyllabusUploadResponse(BaseModel):
    """Response returned after parsing, indexing, decomposing, and storing a syllabus upload."""

    document: SyllabusDocumentDTO
    items: list[SyllabusItemDTO]
    used_toc: bool
    chunk_count: int
    usage: UsageStats


class SyllabusListResponse(BaseModel):
    """Response payload for `GET /api/v1/syllabus`."""

    documents: list[SyllabusDocumentDTO]
    items: list[SyllabusItemDTO]


class UpdateSyllabusStatusRequest(BaseModel):
    """Request payload for `PATCH /api/v1/syllabus/{item_id}`."""

    status: SyllabusItemStatus


async def _read_bounded_upload(file: UploadFile, max_bytes: int) -> bytes:
    """Read uploaded bytes up to `max_bytes`, failing fast with HTTP 413 if exceeded."""
    chunks: list[bytes] = []
    total_read = 0
    while True:
        piece = await file.read(_UPLOAD_READ_CHUNK_BYTES)
        if not piece:
            break
        total_read += len(piece)
        if total_read > max_bytes:
            raise HTTPException(
                status_code=413,
                detail=f"Uploaded file exceeds maximum allowed size of {max_bytes} bytes.",
            )
        chunks.append(piece)
    return b"".join(chunks)


def _resolve_effective_llm_client(llm_client: LLMClient | None) -> LLMClient | None:
    """Use deterministic offline decomposition when OpenAI API key is unconfigured."""
    if isinstance(llm_client, OpenAICompatibleClient):
        sdk_client = getattr(llm_client, "_client", None)
        if getattr(sdk_client, "api_key", None) == "not-configured":
            return None
    return llm_client


@router.post("/upload", response_model=SyllabusUploadResponse)
async def upload_syllabus(
    file: UploadFile = File(...),
    subject: str | None = Form(None),
    lesson_minutes: int = Form(50, ge=15, le=180),
    settings: Settings = Depends(get_settings),
    store: BackendStore = Depends(get_backend_store),
    chunk_index: LocalChunkIndex = Depends(get_chunk_index),
    llm_client: LLMClient = Depends(get_llm_client),
) -> SyllabusUploadResponse:
    """Parse an uploaded study document, index chunks, and persist decomposed backlog tasks."""
    content = await _read_bounded_upload(file, settings.max_upload_bytes)
    filename = file.filename or "study_material.txt"

    try:
        parsed = await anyio.to_thread.run_sync(
            lambda: parse_study_document(
                filename=filename,
                content=content,
                max_bytes=settings.max_upload_bytes,
                max_pages=settings.max_pdf_pages,
                subject=subject,
            )
        )
    except DocumentTooLargeError as exc:
        http_status = 413 if exc.reason == "bytes" else 422
        raise HTTPException(status_code=http_status, detail=str(exc)) from exc
    except UnsupportedDocumentError as exc:
        raise HTTPException(status_code=422, detail=str(exc)) from exc

    chunk_count = await anyio.to_thread.run_sync(chunk_index.index_document, parsed)
    effective_llm = _resolve_effective_llm_client(llm_client)
    try:
        backlog_items, usage = await decompose_to_backlog(
            parsed,
            lesson_minutes=lesson_minutes,
            llm_client=effective_llm,
            chunk_index=chunk_index,
        )

        doc_record = await anyio.to_thread.run_sync(
            lambda: store.create_syllabus_document(
                doc_id=parsed.document_id,
                filename=parsed.filename,
                subject=parsed.subject,
                page_count=parsed.page_count,
                chunk_count=chunk_count,
                items=backlog_items,
            )
        )
        persisted_items = await anyio.to_thread.run_sync(
            lambda: store.list_syllabus_items(document_id=parsed.document_id)
        )
    except Exception:
        await anyio.to_thread.run_sync(chunk_index.delete_document, parsed.document_id)
        raise

    return SyllabusUploadResponse(
        document=SyllabusDocumentDTO.model_validate(doc_record),
        items=persisted_items,
        used_toc=parsed.used_toc,
        chunk_count=chunk_count,
        usage=usage,
    )


@router.get("", response_model=SyllabusListResponse)
def list_syllabus(
    document_id: str | None = Query(default=None),
    status: SyllabusItemStatus | None = Query(default=None),
    store: BackendStore = Depends(get_backend_store),
) -> SyllabusListResponse:
    """List uploaded syllabus documents and backlog items with optional filters."""
    documents = [
        SyllabusDocumentDTO.model_validate(doc)
        for doc in store.list_syllabus_documents()
    ]
    items = store.list_syllabus_items(document_id=document_id, status=status)
    return SyllabusListResponse(documents=documents, items=items)


@router.patch("/{item_id}", response_model=SyllabusItemDTO)
def update_syllabus_item(
    item_id: str,
    request: UpdateSyllabusStatusRequest,
    store: BackendStore = Depends(get_backend_store),
) -> SyllabusItemDTO:
    """Update a syllabus backlog item's status (`pending`, `scheduled`, `completed`)."""
    updated = store.update_syllabus_item_status(item_id, request.status)
    if updated is None:
        raise HTTPException(status_code=404, detail=f"Syllabus item {item_id!r} not found.")
    return updated
