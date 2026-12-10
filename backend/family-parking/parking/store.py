import os
import sqlite3
from contextlib import closing
from dataclasses import dataclass
from datetime import UTC, datetime, timedelta
from pathlib import Path
from typing import Literal
from uuid import UUID, uuid4

EPOCH = datetime(1970, 1, 1, tzinfo=UTC)
MICROSECOND = timedelta(microseconds=1)

SCHEMA = """
CREATE TABLE IF NOT EXISTS vehicles (
    vehicle_id TEXT PRIMARY KEY,
    display_name TEXT NOT NULL,
    created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS latest_parking (
    vehicle_id TEXT PRIMARY KEY REFERENCES vehicles(vehicle_id),
    report_id TEXT NOT NULL,
    latitude REAL NOT NULL,
    longitude REAL NOT NULL,
    captured_at INTEGER NOT NULL,
    received_at INTEGER NOT NULL,
    note TEXT
);
"""
SELECT_VEHICLES = """
SELECT v.vehicle_id, v.display_name, v.created_at,
       p.report_id, p.latitude, p.longitude, p.captured_at, p.received_at, p.note
FROM vehicles AS v
LEFT JOIN latest_parking AS p ON p.vehicle_id = v.vehicle_id
"""


class VehicleNotFound(Exception):
    pass


class ReportConflict(Exception):
    pass


@dataclass(frozen=True)
class Report:
    report_id: UUID
    latitude: float
    longitude: float
    captured_at: datetime
    note: str | None = None


@dataclass(frozen=True)
class ParkingPosition:
    report: Report
    received_at: datetime


@dataclass(frozen=True)
class Vehicle:
    vehicle_id: UUID
    display_name: str
    created_at: datetime
    latest_parking: ParkingPosition | None = None


def data_directory() -> Path:
    return Path(os.environ.get("PARKING_DATA_DIR", "data"))


def _microseconds(instant: datetime) -> int:
    return (instant - EPOCH) // MICROSECOND


def _instant(microseconds: int) -> datetime:
    return EPOCH + timedelta(microseconds=microseconds)


def _vehicle(row: sqlite3.Row) -> Vehicle:
    position = None
    if row["report_id"] is not None:
        report = Report(
            report_id=UUID(row["report_id"]),
            latitude=row["latitude"],
            longitude=row["longitude"],
            captured_at=_instant(row["captured_at"]),
            note=row["note"],
        )
        position = ParkingPosition(report, _instant(row["received_at"]))
    return Vehicle(
        UUID(row["vehicle_id"]),
        row["display_name"],
        _instant(row["created_at"]),
        position,
    )


class ParkingStore:
    def __init__(self, directory: Path):
        directory.mkdir(parents=True, exist_ok=True)
        self.path = directory / "parking.sqlite3"
        with closing(self._connect()) as connection:
            connection.executescript(SCHEMA)

    def _connect(self) -> sqlite3.Connection:
        connection = sqlite3.connect(self.path, timeout=5)
        connection.row_factory = sqlite3.Row
        connection.execute("PRAGMA foreign_keys = ON")
        return connection

    def check(self) -> None:
        with closing(self._connect()) as connection:
            connection.execute(SELECT_VEHICLES + " LIMIT 1").fetchone()

    def add_vehicle(self, display_name: str) -> Vehicle:
        name = display_name.strip()
        if not 1 <= len(name) <= 80:
            raise ValueError("Vehicle name must contain 1 to 80 characters.")
        vehicle = Vehicle(uuid4(), name, datetime.now(UTC))
        with closing(self._connect()) as connection, connection:
            connection.execute(
                "INSERT INTO vehicles (vehicle_id, display_name, created_at) VALUES (?, ?, ?)",
                (
                    str(vehicle.vehicle_id),
                    vehicle.display_name,
                    _microseconds(vehicle.created_at),
                ),
            )
        return vehicle

    def list_vehicles(self) -> list[Vehicle]:
        with closing(self._connect()) as connection:
            rows = connection.execute(
                SELECT_VEHICLES + " ORDER BY v.created_at, v.vehicle_id"
            )
            return [_vehicle(row) for row in rows]

    def get_vehicle(self, vehicle_id: UUID) -> Vehicle:
        with closing(self._connect()) as connection:
            return self._get(connection, vehicle_id)

    @staticmethod
    def _get(connection: sqlite3.Connection, vehicle_id: UUID) -> Vehicle:
        row = connection.execute(
            SELECT_VEHICLES + " WHERE v.vehicle_id = ?", (str(vehicle_id),)
        ).fetchone()
        if row is None:
            raise VehicleNotFound
        return _vehicle(row)

    def report_position(
        self, vehicle_id: UUID, report: Report, received_at: datetime
    ) -> tuple[Literal["applied", "duplicate", "stale"], ParkingPosition]:
        with closing(self._connect()) as connection, connection:
            connection.execute("BEGIN IMMEDIATE")
            current = self._get(connection, vehicle_id).latest_parking
            if current is not None:
                if report.report_id == current.report.report_id:
                    if report != current.report:
                        raise ReportConflict
                    return "duplicate", current
                if report.captured_at <= current.report.captured_at:
                    return "stale", current

            connection.execute(
                """
                INSERT INTO latest_parking
                    (vehicle_id, report_id, latitude, longitude, captured_at, received_at, note)
                VALUES (?, ?, ?, ?, ?, ?, ?)
                ON CONFLICT(vehicle_id) DO UPDATE SET
                    report_id = excluded.report_id,
                    latitude = excluded.latitude,
                    longitude = excluded.longitude,
                    captured_at = excluded.captured_at,
                    received_at = excluded.received_at,
                    note = excluded.note
                """,
                (
                    str(vehicle_id),
                    str(report.report_id),
                    report.latitude,
                    report.longitude,
                    _microseconds(report.captured_at),
                    _microseconds(received_at),
                    report.note,
                ),
            )
            return "applied", ParkingPosition(report, received_at)
