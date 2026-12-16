from __future__ import annotations

import sqlite3
import unittest
from contextlib import closing, contextmanager
from pathlib import Path
from typing import Iterator
from uuid import uuid4

import set_server_share_config as module


@contextmanager
def temporary_db_path() -> Iterator[Path]:
    root = Path("output") / "test-tmp"
    root.mkdir(parents=True, exist_ok=True)
    db_path = root / f"{uuid4().hex}.db"
    try:
        yield db_path
    finally:
        db_path.unlink(missing_ok=True)


class SetServerShareConfigTests(unittest.TestCase):
    def test_server_order_uses_timestamp_safe_null_sort(self) -> None:
        order_by = module._latest_server_config_order_by({"id", "updated_at"})

        self.assertEqual(order_by, "updated_at DESC NULLS LAST, id DESC")
        self.assertNotIn("''", order_by)

    def test_server_order_without_updated_at_uses_id(self) -> None:
        order_by = module._latest_server_config_order_by({"id"})

        self.assertEqual(order_by, "id DESC")

    def test_empty_server_table_only_needs_explicit_id_without_database_default(self) -> None:
        self.assertTrue(module._needs_initial_config_id({"default": None, "autoincrement": False}))
        self.assertFalse(module._needs_initial_config_id({"default": "nextval('server_share_config_id_seq')"}))
        self.assertFalse(module._needs_initial_config_id({"identity": {"always": True}}))
        self.assertFalse(module._needs_initial_config_id({"autoincrement": True}))

    def test_updates_latest_config_row(self) -> None:
        with temporary_db_path() as db_path:
            self._create_database(db_path)

            result = module.set_server_share_config_sqlite(db_path)

            self.assertEqual(result["status"], "completed")
            self.assertEqual(result["configId"], 2)
            self.assertEqual(result["previous"]["targetVersion"], "Ver.3.5.0J")
            self.assertEqual(result["current"]["targetVersion"], "Ver.3.6.0A")
            self.assertEqual(result["current"]["dateFrom"], "2026-12-16")
            self.assertEqual(result["current"]["dateTo"], "2026-12-16")
            with closing(sqlite3.connect(db_path)) as connection:
                rows = connection.execute(
                    """
                    SELECT id, target_version, date_from, date_to, include_solo, include_battle_festival
                    FROM server_share_config
                    ORDER BY id
                    """
                ).fetchall()

            self.assertEqual(
                rows,
                [
                    (1, "Ver.old", "2026-05-01", "2026-05-31", 0, 0),
                    (2, "Ver.3.6.0A", "2026-12-16", "2026-12-16", 0, 0),
                ],
            )

    def test_inserts_config_when_table_is_empty(self) -> None:
        with temporary_db_path() as db_path:
            with closing(sqlite3.connect(db_path)) as connection:
                with connection:
                    connection.execute(
                        """
                        CREATE TABLE server_share_config (
                          id INTEGER PRIMARY KEY,
                          schema_version TEXT NOT NULL,
                          target_version TEXT NOT NULL,
                          date_from TEXT NOT NULL,
                          date_to TEXT NOT NULL,
                          include_solo INTEGER NOT NULL,
                          include_battle_festival INTEGER NOT NULL,
                          high_ranker_rank INTEGER NOT NULL,
                          report_formats_json TEXT NOT NULL,
                          reports_json TEXT NOT NULL,
                          created_at TEXT NOT NULL,
                          updated_at TEXT NOT NULL
                        )
                        """
                    )

            result = module.set_server_share_config_sqlite(db_path, date_to="2026-12-18")

            self.assertEqual(result["updatedRows"], 1)
            with closing(sqlite3.connect(db_path)) as connection:
                row = connection.execute(
                    """
                    SELECT schema_version, target_version, date_from, date_to, high_ranker_rank
                    FROM server_share_config
                    """
                ).fetchone()
            self.assertEqual(row, ("share_v1", "Ver.3.6.0A", "2026-12-16", "2026-12-18", 100))

    def test_does_not_downgrade_newer_current_version(self) -> None:
        with temporary_db_path() as db_path:
            self._create_database(db_path)
            module.set_server_share_config_sqlite(db_path, date_to="2026-12-18")

            result = module.set_server_share_config_sqlite(
                db_path,
                target_version="Ver.3.5.0J",
                date_from="2026-10-08",
            )

            self.assertEqual(result["status"], "skipped")
            self.assertEqual(result["reason"], "current target version is newer")
            self.assertEqual(result["updatedRows"], 0)
            with closing(sqlite3.connect(db_path)) as connection:
                row = connection.execute(
                    """
                    SELECT target_version, date_from, date_to
                    FROM server_share_config
                    WHERE id = 2
                    """
                ).fetchone()
            self.assertEqual(row, ("Ver.3.6.0A", "2026-12-16", "2026-12-18"))

    def test_default_does_not_overwrite_a_later_release(self) -> None:
        with temporary_db_path() as db_path:
            self._create_database(db_path)
            newer = module.set_server_share_config_sqlite(
                db_path, target_version="Ver.3.6.0B", date_from="2027-01-01"
            )
            for options in ({}, {"target_version": ""}, {"target_version": "  "}):
                with self.subTest(options=options):
                    result = module.set_server_share_config_sqlite(db_path, **options)
                    self.assertEqual(result["status"], "skipped")
                    self.assertEqual(result["updatedRows"], 0)
                    self.assertEqual(result["current"], newer["current"])

            forced = module.set_server_share_config_sqlite(db_path, force=True)
            self.assertEqual(forced["current"]["targetVersion"], "Ver.3.6.0A")

    def _create_database(self, db_path: Path) -> None:
        with closing(sqlite3.connect(db_path)) as connection:
            with connection:
                connection.execute(
                    """
                    CREATE TABLE server_share_config (
                      id INTEGER PRIMARY KEY,
                      schema_version TEXT NOT NULL,
                      target_version TEXT NOT NULL,
                      date_from TEXT NOT NULL,
                      date_to TEXT NOT NULL,
                      include_solo INTEGER NOT NULL,
                      include_battle_festival INTEGER NOT NULL,
                      high_ranker_rank INTEGER NOT NULL,
                      report_formats_json TEXT NOT NULL,
                      reports_json TEXT NOT NULL,
                      created_at TEXT NOT NULL,
                      updated_at TEXT NOT NULL
                    )
                    """
                )
                connection.executemany(
                    """
                    INSERT INTO server_share_config (
                      id,
                      schema_version,
                      target_version,
                      date_from,
                      date_to,
                      include_solo,
                      include_battle_festival,
                      high_ranker_rank,
                      report_formats_json,
                      reports_json,
                      created_at,
                      updated_at
                    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                    """,
                    [
                        (
                            1,
                            "share_v1",
                            "Ver.old",
                            "2026-05-01",
                            "2026-05-31",
                            0,
                            0,
                            100,
                            '["md","csv"]',
                            '["overview"]',
                            "2026-05-01T00:00:00Z",
                            "2026-05-31T00:00:00Z",
                        ),
                        (
                            2,
                            "share_v1",
                            "Ver.3.5.0J",
                            "2026-10-08",
                            "2026-10-17",
                            1,
                            1,
                            50,
                            '["md"]',
                            '["overview"]',
                            "2026-10-08T00:00:00Z",
                            "2026-10-17T00:00:00Z",
                        ),
                    ],
                )


if __name__ == "__main__":
    unittest.main()
