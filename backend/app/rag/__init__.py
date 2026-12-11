"""Structure-aware document parsing, local SQLite chunk index, and syllabus task decomposition."""

from app.rag.decomposer import (
    DecomposedTaskItem,
    LLMDecomposedTasks,
    decompose_to_backlog,
)
from app.rag.parser import (
    DocumentChunk,
    DocumentSection,
    DocumentTooLargeError,
    ParsedDocument,
    UnsupportedDocumentError,
    parse_study_document,
)
from app.rag.vector_store import LocalChunkIndex, SearchHit

__all__ = [
    "DecomposedTaskItem",
    "DocumentChunk",
    "DocumentSection",
    "DocumentTooLargeError",
    "LLMDecomposedTasks",
    "LocalChunkIndex",
    "ParsedDocument",
    "SearchHit",
    "UnsupportedDocumentError",
    "decompose_to_backlog",
    "parse_study_document",
]
