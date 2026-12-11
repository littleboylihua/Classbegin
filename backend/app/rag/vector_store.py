"""Local SQLite chunk persistence and CJK/English TF-IDF retrieval index."""

from __future__ import annotations

import math
import re
import sqlite3
import threading
from collections import Counter
from collections.abc import Callable, Iterator
from contextlib import contextmanager
from pathlib import Path

from pydantic import BaseModel

from app.rag.parser import DocumentChunk, ParsedDocument

_ASCII_WORD_RE = re.compile(r"[a-z0-9]+")
_CJK_RUN_RE = re.compile(r"[\u4e00-\u9fff]+")

EmbedFn = Callable[[list[str]], list[list[float]]]


class SearchHit(BaseModel):
    """Ranked chunk returned from `LocalChunkIndex.search`."""

    chunk_id: str
    document_id: str
    source_ref: str
    content: str
    score: float


def _tokenize_weighted(text: str) -> dict[str, float]:
    """Extract ASCII words and CJK bigrams/unigrams with term weights."""
    lowered = text.lower()
    weights: dict[str, float] = Counter()

    for word in _ASCII_WORD_RE.findall(lowered):
        weights[f"en:{word}"] += 1.0

    for run in _CJK_RUN_RE.findall(lowered):
        if len(run) == 1:
            weights[f"uni:{run}"] += 1.0
            continue
        for i in range(len(run) - 1):
            weights[f"bi:{run[i : i + 2]}"] += 1.0

    return dict(weights)


def _merge_weighted_terms(
    primary: dict[str, float],
    secondary: dict[str, float],
    secondary_scale: float = 1.5,
) -> dict[str, float]:
    merged = dict(primary)
    for token, weight in secondary.items():
        merged[token] = merged.get(token, 0.0) + weight * secondary_scale
    return merged


def _cosine_similarity(vec_a: list[float], vec_b: list[float]) -> float:
    if len(vec_a) != len(vec_b):
        raise ValueError(
            f"Embedding vector dimensions must match, got {len(vec_a)} and {len(vec_b)}."
        )
    dot = sum(a * b for a, b in zip(vec_a, vec_b))
    norm_a = math.sqrt(sum(a * a for a in vec_a))
    norm_b = math.sqrt(sum(b * b for b in vec_b))
    if norm_a == 0.0 or norm_b == 0.0:
        return 0.0
    return dot / (norm_a * norm_b)


class LocalChunkIndex:
    """Thread-safe SQLite-backed chunk store and deterministic offline retriever."""

    def __init__(
        self,
        db_path: str | Path = ":memory:",
        *,
        embed_fn: EmbedFn | None = None,
    ) -> None:
        raw_path = str(db_path)
        self._is_memory = raw_path == ":memory:"
        if self._is_memory:
            self.db_path = ":memory:"
        else:
            resolved = Path(db_path)
            resolved.parent.mkdir(parents=True, exist_ok=True)
            self.db_path = str(resolved)
        self._embed_fn = embed_fn
        self._lock = threading.RLock()
        self._memory_conn: sqlite3.Connection | None = None
        self.init_db()

    @contextmanager
    def _connection(self) -> Iterator[sqlite3.Connection]:
        with self._lock:
            if self._is_memory:
                if self._memory_conn is None:
                    self._memory_conn = sqlite3.connect(":memory:", check_same_thread=False)
                conn = self._memory_conn
            else:
                conn = sqlite3.connect(self.db_path, timeout=30.0, check_same_thread=False)

            conn.row_factory = sqlite3.Row
            try:
                yield conn
                conn.commit()
            except Exception:
                conn.rollback()
                raise
            finally:
                if not self._is_memory:
                    conn.close()

    def close(self) -> None:
        """Close the persistent in-memory SQLite connection when applicable."""
        with self._lock:
            if self._memory_conn is not None:
                self._memory_conn.close()
                self._memory_conn = None

    def init_db(self) -> None:
        """Create `rag_chunks` table and lookup index idempotently."""
        with self._connection() as conn:
            conn.executescript(
                """
                CREATE TABLE IF NOT EXISTS rag_chunks (
                    chunk_id TEXT PRIMARY KEY,
                    document_id TEXT NOT NULL,
                    section_id TEXT NOT NULL,
                    source_ref TEXT NOT NULL,
                    content TEXT NOT NULL,
                    chunk_index INTEGER NOT NULL
                );

                CREATE INDEX IF NOT EXISTS idx_rag_chunks_doc
                    ON rag_chunks (document_id, chunk_index);

                CREATE INDEX IF NOT EXISTS idx_rag_chunks_doc_section
                    ON rag_chunks (document_id, section_id, chunk_index);
                """
            )

    def delete_document(self, doc_id: str) -> int:
        """Delete all persisted chunks for `doc_id` and return removed row count."""
        with self._connection() as conn:
            cursor = conn.execute(
                "DELETE FROM rag_chunks WHERE document_id = ?",
                (doc_id,),
            )
            return int(cursor.rowcount or 0)

    def index_document(self, doc: ParsedDocument) -> int:
        """Idempotently replace and persist all chunks for `doc.document_id`."""
        with self._connection() as conn:
            conn.execute(
                "DELETE FROM rag_chunks WHERE document_id = ?",
                (doc.document_id,),
            )
            if doc.chunks:
                conn.executemany(
                    """
                    INSERT INTO rag_chunks (
                        chunk_id, document_id, section_id, source_ref, content, chunk_index
                    ) VALUES (?, ?, ?, ?, ?, ?)
                    """,
                    [
                        (
                            chunk.chunk_id,
                            chunk.document_id,
                            chunk.section_id,
                            chunk.source_ref,
                            chunk.content,
                            chunk.chunk_index,
                        )
                        for chunk in doc.chunks
                    ],
                )
        return len(doc.chunks)

    def get_chunks(
        self,
        doc_id: str,
        *,
        section_id: str | None = None,
    ) -> list[DocumentChunk]:
        """Load persisted chunks for `doc_id` (optionally scoped to `section_id`) ordered by `chunk_index`."""
        with self._connection() as conn:
            if section_id is not None:
                rows = conn.execute(
                    """
                    SELECT chunk_id, document_id, section_id, source_ref, content, chunk_index
                    FROM rag_chunks
                    WHERE document_id = ? AND section_id = ?
                    ORDER BY chunk_index ASC, rowid ASC
                    """,
                    (doc_id, section_id),
                ).fetchall()
            else:
                rows = conn.execute(
                    """
                    SELECT chunk_id, document_id, section_id, source_ref, content, chunk_index
                    FROM rag_chunks
                    WHERE document_id = ?
                    ORDER BY chunk_index ASC, rowid ASC
                    """,
                    (doc_id,),
                ).fetchall()
        return [
            DocumentChunk(
                chunk_id=row["chunk_id"],
                document_id=row["document_id"],
                section_id=row["section_id"],
                source_ref=row["source_ref"],
                content=row["content"],
                chunk_index=row["chunk_index"],
            )
            for row in rows
        ]

    def search(
        self,
        doc_id: str,
        query: str,
        top_k: int = 5,
        section_id: str | None = None,
    ) -> list[SearchHit]:
        """Rank chunks for `doc_id` (optionally scoped to `section_id`) by CJK+English TF-IDF cosine similarity."""
        if top_k <= 0 or not query or not query.strip():
            return []

        chunks = self.get_chunks(doc_id, section_id=section_id)
        if not chunks:
            return []

        query_terms = _tokenize_weighted(query)
        if not query_terms and self._embed_fn is None:
            return []

        doc_terms_list = [
            _merge_weighted_terms(
                _tokenize_weighted(chunk.content),
                _tokenize_weighted(chunk.source_ref),
                secondary_scale=1.5,
            )
            for chunk in chunks
        ]

        num_docs = len(doc_terms_list)
        df: Counter[str] = Counter()
        for terms in doc_terms_list:
            for token in terms:
                df[token] += 1

        def _idf(token: str) -> float:
            return math.log((num_docs + 1.0) / (df.get(token, 0) + 1.0)) + 1.0

        query_vec = {
            token: (1.0 + math.log(tf)) * _idf(token)
            for token, tf in query_terms.items()
            if tf > 0.0
        }
        query_norm = math.sqrt(sum(val * val for val in query_vec.values()))
        if query_norm == 0.0 and self._embed_fn is None:
            return []

        embed_scores: list[float] | None = None
        if self._embed_fn is not None:
            vectors = self._embed_fn([query, *[c.content for c in chunks]])
            if len(vectors) == len(chunks) + 1:
                q_emb = vectors[0]
                embed_scores = [
                    max(0.0, _cosine_similarity(q_emb, c_emb))
                    for c_emb in vectors[1:]
                ]

        scored_hits: list[tuple[float, int, DocumentChunk]] = []
        for idx, (chunk, terms) in enumerate(zip(chunks, doc_terms_list)):
            chunk_vec = {
                token: (1.0 + math.log(tf)) * _idf(token)
                for token, tf in terms.items()
                if tf > 0.0
            }
            chunk_norm = math.sqrt(sum(val * val for val in chunk_vec.values()))
            if chunk_norm == 0.0 or query_norm == 0.0:
                lexical_score = 0.0
            else:
                dot = sum(
                    q_val * chunk_vec[token]
                    for token, q_val in query_vec.items()
                    if token in chunk_vec
                )
                lexical_score = dot / (query_norm * chunk_norm)

            if embed_scores is not None:
                final_score = 0.5 * lexical_score + 0.5 * embed_scores[idx]
            else:
                final_score = lexical_score

            if final_score > 0.0:
                scored_hits.append((final_score, chunk.chunk_index, chunk))

        scored_hits.sort(key=lambda entry: (-entry[0], entry[1]))
        return [
            SearchHit(
                chunk_id=chunk.chunk_id,
                document_id=chunk.document_id,
                source_ref=chunk.source_ref,
                content=chunk.content,
                score=round(score, 6),
            )
            for score, _, chunk in scored_hits[:top_k]
        ]
