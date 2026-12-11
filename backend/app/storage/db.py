"""SQLite session and syllabus backlog storage for the local AI engine."""

from __future__ import annotations

import sqlite3
import threading
import time
import uuid
from collections.abc import Iterator, Sequence
from contextlib import contextmanager
from pathlib import Path
from typing import Any

from app.schemas.schedule import SyllabusItemDTO, SyllabusItemStatus

VALID_SYLLABUS_STATUSES: frozenset[str] = frozenset({"pending", "scheduled", "completed"})


def _validate_syllabus_status(status: str) -> None:
    if status not in VALID_SYLLABUS_STATUSES:
        raise ValueError(
            f"Invalid syllabus status {status!r}; expected one of {sorted(VALID_SYLLABUS_STATUSES)}."
        )


def _normalize_syllabus_item(
    raw: SyllabusItemDTO | dict[str, Any],
    document_id: str,
    default_order: int,
) -> SyllabusItemDTO:
    data = raw.model_dump() if isinstance(raw, SyllabusItemDTO) else dict(raw)
    data["document_id"] = document_id
    if not data.get("id"):
        data["id"] = f"syl_{uuid.uuid4().hex[:12]}"
    if "sort_order" not in data or data["sort_order"] is None:
        data["sort_order"] = default_order
    return SyllabusItemDTO.model_validate(data)


def _row_to_syllabus_item(row: sqlite3.Row) -> SyllabusItemDTO:
    return SyllabusItemDTO(
        id=row["id"],
        document_id=row["document_id"],
        title=row["title"],
        subject=row["subject"],
        estimated_lessons=row["estimated_lessons"],
        source_ref=row["source_ref"],
        status=row["status"],
        sort_order=row["sort_order"],
    )


class BackendStore:
    """Thread-safe SQLite repository for multi-turn chat sessions and syllabus backlogs."""

    def __init__(self, db_path: str | Path) -> None:
        raw_path = str(db_path)
        self._is_memory = raw_path == ":memory:"
        if self._is_memory:
            self.db_path = ":memory:"
        else:
            resolved = Path(db_path)
            resolved.parent.mkdir(parents=True, exist_ok=True)
            self.db_path = str(resolved)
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
                conn = sqlite3.connect(self.db_path, check_same_thread=False)

            conn.row_factory = sqlite3.Row
            conn.execute("PRAGMA foreign_keys = ON;")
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
        """Create chat session and syllabus tables idempotently."""
        with self._connection() as conn:
            conn.executescript(
                """
                CREATE TABLE IF NOT EXISTS chat_sessions (
                    id TEXT PRIMARY KEY,
                    created_at INTEGER NOT NULL,
                    updated_at INTEGER NOT NULL
                );

                CREATE TABLE IF NOT EXISTS chat_messages (
                    id TEXT PRIMARY KEY,
                    session_id TEXT NOT NULL REFERENCES chat_sessions(id) ON DELETE CASCADE,
                    role TEXT NOT NULL,
                    content TEXT NOT NULL,
                    created_at INTEGER NOT NULL
                );

                CREATE INDEX IF NOT EXISTS idx_chat_messages_session_created
                    ON chat_messages (session_id, created_at);

                CREATE TABLE IF NOT EXISTS syllabus_documents (
                    id TEXT PRIMARY KEY,
                    filename TEXT NOT NULL,
                    subject TEXT NOT NULL,
                    page_count INTEGER NOT NULL DEFAULT 0,
                    chunk_count INTEGER NOT NULL DEFAULT 0,
                    created_at INTEGER NOT NULL
                );

                CREATE TABLE IF NOT EXISTS syllabus_items (
                    id TEXT PRIMARY KEY,
                    document_id TEXT NOT NULL REFERENCES syllabus_documents(id) ON DELETE CASCADE,
                    title TEXT NOT NULL,
                    subject TEXT NOT NULL,
                    estimated_lessons INTEGER NOT NULL DEFAULT 1,
                    source_ref TEXT NOT NULL,
                    status TEXT NOT NULL DEFAULT 'pending',
                    sort_order INTEGER NOT NULL DEFAULT 0
                );

                CREATE INDEX IF NOT EXISTS idx_syllabus_items_doc_status
                    ON syllabus_items (document_id, status, sort_order);
                """
            )

    def save_chat_message(
        self,
        session_id: str,
        role: str,
        content: str,
        now_ms: int | None = None,
    ) -> str:
        """Persist a chat turn message and upsert its session timestamps."""
        clean_session = session_id.strip()
        clean_role = role.strip()
        if not clean_session:
            raise ValueError("session_id must be non-empty.")
        if not clean_role:
            raise ValueError("role must be non-empty.")

        ts = int(now_ms) if now_ms is not None else int(time.time() * 1000)
        message_id = f"msg_{uuid.uuid4().hex[:12]}"
        with self._connection() as conn:
            conn.execute(
                """
                INSERT INTO chat_sessions (id, created_at, updated_at)
                VALUES (?, ?, ?)
                ON CONFLICT(id) DO UPDATE SET updated_at = excluded.updated_at
                """,
                (clean_session, ts, ts),
            )
            conn.execute(
                """
                INSERT INTO chat_messages (id, session_id, role, content, created_at)
                VALUES (?, ?, ?, ?, ?)
                """,
                (message_id, clean_session, clean_role, content, ts),
            )
        return message_id

    def get_chat_history(self, session_id: str, limit: int = 20) -> list[dict[str, str]]:
        """Return up to `limit` most recent messages for `session_id` in chronological order."""
        clean_session = session_id.strip()
        if not clean_session or limit <= 0:
            return []
        with self._connection() as conn:
            rows = conn.execute(
                """
                SELECT role, content
                FROM (
                    SELECT role, content, created_at, rowid
                    FROM chat_messages
                    WHERE session_id = ?
                    ORDER BY created_at DESC, rowid DESC
                    LIMIT ?
                )
                ORDER BY created_at ASC, rowid ASC
                """,
                (clean_session, limit),
            ).fetchall()
        return [{"role": str(row["role"]), "content": str(row["content"])} for row in rows]

    def _insert_syllabus_items(
        self,
        conn: sqlite3.Connection,
        document_id: str,
        items: Sequence[SyllabusItemDTO | dict[str, Any]],
    ) -> list[SyllabusItemDTO]:
        normalized = [
            _normalize_syllabus_item(item, document_id=document_id, default_order=idx)
            for idx, item in enumerate(items, start=1)
        ]
        conn.executemany(
            """
            INSERT INTO syllabus_items (
                id, document_id, title, subject, estimated_lessons, source_ref, status, sort_order
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
            """,
            [
                (
                    item.id,
                    item.document_id,
                    item.title,
                    item.subject,
                    item.estimated_lessons,
                    item.source_ref,
                    item.status,
                    item.sort_order,
                )
                for item in normalized
            ],
        )
        return normalized

    def create_syllabus_document(
        self,
        filename: str,
        subject: str,
        page_count: int = 0,
        chunk_count: int = 0,
        items: Sequence[SyllabusItemDTO | dict[str, Any]] | None = None,
        doc_id: str | None = None,
        created_at: int | None = None,
    ) -> dict[str, Any]:
        """Insert a parsed syllabus document and optional backlog items transactionally."""
        actual_doc_id = doc_id or f"doc_{uuid.uuid4().hex[:12]}"
        ts = int(created_at) if created_at is not None else int(time.time() * 1000)

        with self._connection() as conn:
            conn.execute(
                """
                INSERT INTO syllabus_documents (
                    id, filename, subject, page_count, chunk_count, created_at
                ) VALUES (?, ?, ?, ?, ?, ?)
                """,
                (actual_doc_id, filename, subject, page_count, chunk_count, ts),
            )
            if items:
                self._insert_syllabus_items(conn, actual_doc_id, items)

        return {
            "id": actual_doc_id,
            "filename": filename,
            "subject": subject,
            "page_count": page_count,
            "chunk_count": chunk_count,
            "created_at": ts,
        }

    def add_syllabus_items(
        self,
        document_id: str,
        items: Sequence[SyllabusItemDTO | dict[str, Any]],
    ) -> list[SyllabusItemDTO]:
        """Append syllabus backlog items under an existing `document_id`."""
        if not items:
            return []
        with self._connection() as conn:
            return self._insert_syllabus_items(conn, document_id, items)

    def list_syllabus_documents(self) -> list[dict[str, Any]]:
        """List uploaded syllabus documents sorted newest-first."""
        with self._connection() as conn:
            rows = conn.execute(
                """
                SELECT id, filename, subject, page_count, chunk_count, created_at
                FROM syllabus_documents
                ORDER BY created_at DESC, rowid DESC
                """
            ).fetchall()
        return [dict(row) for row in rows]

    def list_syllabus_items(
        self,
        document_id: str | None = None,
        status: SyllabusItemStatus | None = None,
    ) -> list[SyllabusItemDTO]:
        """List syllabus backlog items filtered optionally by document and/or status."""
        clauses: list[str] = []
        params: list[Any] = []
        if document_id is not None:
            clauses.append("document_id = ?")
            params.append(document_id)
        if status is not None:
            _validate_syllabus_status(status)
            clauses.append("status = ?")
            params.append(status)

        where_sql = f"WHERE {' AND '.join(clauses)}" if clauses else ""
        query = f"""
            SELECT id, document_id, title, subject, estimated_lessons, source_ref, status, sort_order
            FROM syllabus_items
            {where_sql}
            ORDER BY sort_order ASC, rowid ASC
        """
        with self._connection() as conn:
            rows = conn.execute(query, params).fetchall()
        return [_row_to_syllabus_item(row) for row in rows]

    def update_syllabus_item_status(
        self,
        item_id: str,
        status: SyllabusItemStatus,
    ) -> SyllabusItemDTO | None:
        """Update status for `item_id` and return the refreshed DTO, or None if missing."""
        _validate_syllabus_status(status)
        with self._connection() as conn:
            cursor = conn.execute(
                "UPDATE syllabus_items SET status = ? WHERE id = ?",
                (status, item_id),
            )
            if cursor.rowcount == 0:
                return None
            row = conn.execute(
                """
                SELECT id, document_id, title, subject, estimated_lessons, source_ref, status, sort_order
                FROM syllabus_items
                WHERE id = ?
                """,
                (item_id,),
            ).fetchone()
        return _row_to_syllabus_item(row) if row is not None else None
