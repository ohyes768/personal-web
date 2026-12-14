"""Shared HTTP contract parity test suite for Python and Go backends.

Uses synthetic vehicles, injectable fixed clocks, and isolated temporary SQLite
databases. Never copies or embeds real coordinates.
"""

from __future__ import annotations

import json
import os
import socket
import sqlite3
import subprocess
import sys
import threading
import time
from dataclasses import dataclass
from datetime import UTC, datetime
from pathlib import Path
from typing import Any
from uuid import uuid4

import httpx
import pytest
import uvicorn

from parking.app import create_app
from parking.store import ParkingStore

REPO_BACKEND = Path(__file__).resolve().parent.parent
GO_DIR = REPO_BACKEND / "go"
GO_TESTSERVER_DIR = GO_DIR / "internal" / "testserver"

API_PREFIX = "/api/parking/v1"
FIXED_NOW_STR = "2026-12-10T10:00:00.123400Z"
FIXED_NOW = datetime(2026, 12, 10, 10, 0, 0, 123400, tzinfo=UTC)
LATER_NOW_STR = "2026-12-10T10:02:00.654321Z"
LATER_NOW = datetime(2026, 12, 10, 10, 2, 0, 654321, tzinfo=UTC)

# Synthetic coordinates only (0-range / generic test points).
SYNTH_LAT = 12.345678
SYNTH_LON = 45.678901
SYNTH_LAT_2 = -23.456789
SYNTH_LON_2 = 98.765432


def _free_port() -> int:
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as sock:
        sock.bind(("127.0.0.1", 0))
        return sock.getsockname()[1]


def _wait_ready(base_url: str, timeout: float = 20.0) -> None:
    deadline = time.monotonic() + timeout
    last_error: Exception | None = None
    while time.monotonic() < deadline:
        try:
            resp = httpx.get(f"{base_url}/healthz", timeout=1.0)
            if resp.status_code == 200:
                return
        except Exception as err:  # noqa: BLE001
            last_error = err
        time.sleep(0.05)
    raise RuntimeError(f"Server at {base_url} did not become ready: {last_error}")


@dataclass
class RunningServer:
    impl: str
    base_url: str
    data_dir: Path
    _stop: Any

    def close(self) -> None:
        self._stop()


def _start_python_server(data_dir: Path, fixed_now: datetime) -> RunningServer:
    port = _free_port()
    app = create_app(data_dir, clock=lambda: fixed_now)
    config = uvicorn.Config(
        app, host="127.0.0.1", port=port, log_level="error", access_log=False
    )
    server = uvicorn.Server(config)
    thread = threading.Thread(target=server.run, daemon=True)
    thread.start()
    base_url = f"http://127.0.0.1:{port}"
    _wait_ready(base_url)

    def stop() -> None:
        server.should_exit = True
        thread.join(timeout=5.0)

    return RunningServer("python", base_url, data_dir, stop)


def _start_go_server(
    data_dir: Path, fixed_now_iso: str, binary: Path
) -> RunningServer:
    port = _free_port()
    env = {
        **os.environ,
        "PARKING_DATA_DIR": str(data_dir),
    }
    proc = subprocess.Popen(
        [
            str(binary),
            "--addr",
            f"127.0.0.1:{port}",
            "--data-dir",
            str(data_dir),
            "--fixed-now",
            fixed_now_iso,
        ],
        env=env,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        text=True,
    )
    base_url = f"http://127.0.0.1:{port}"
    try:
        _wait_ready(base_url)
    except Exception:
        proc.terminate()
        out, err = proc.communicate(timeout=5)
        raise RuntimeError(f"Go testserver failed: stdout={out!r} stderr={err!r}")

    def stop() -> None:
        proc.terminate()
        try:
            proc.wait(timeout=5)
        except subprocess.TimeoutExpired:
            proc.kill()
            proc.wait(timeout=5)

    return RunningServer("go", base_url, data_dir, stop)


@pytest.fixture(scope="module")
def go_testserver_binary(tmp_path_factory: pytest.TempPathFactory) -> Path | None:
    if not GO_TESTSERVER_DIR.is_dir():
        return None
    out_dir = tmp_path_factory.mktemp("go-testserver-bin")
    suffix = ".exe" if sys.platform == "win32" else ""
    binary = out_dir / f"parking-testserver{suffix}"
    env = {**os.environ, "GOPROXY": os.environ.get("GOPROXY", "https://goproxy.cn,direct")}
    subprocess.run(
        ["go", "build", "-o", str(binary), "./internal/testserver"],
        cwd=GO_DIR,
        env=env,
        check=True,
    )
    return binary


def _seed_ordered_vehicles(data_dir: Path) -> list[str]:
    """Insert synthetic vehicles directly with deterministic timestamps and IDs."""
    ParkingStore(data_dir)
    db_path = data_dir / "parking.sqlite3"
    v_early = "00000000-0000-4000-8000-000000000003"
    v_tie_a = "00000000-0000-4000-8000-000000000001"
    v_tie_b = "00000000-0000-4000-8000-000000000002"
    with sqlite3.connect(db_path) as conn:
        conn.executemany(
            "INSERT INTO vehicles (vehicle_id, display_name, created_at) VALUES (?, ?, ?)",
            [
                (v_tie_b, "合成车B", 1765353600_000000),
                (v_early, "合成车早", 1765353500_000000),
                (v_tie_a, "合成车A", 1765353600_000000),
            ],
        )
    return [v_early, v_tie_a, v_tie_b]


def _start_impl(
    impl: str,
    data_dir: Path,
    fixed_now: datetime,
    fixed_now_iso: str,
    go_binary: Path | None,
) -> RunningServer:
    if impl == "python":
        return _start_python_server(data_dir, fixed_now)
    assert go_binary is not None
    return _start_go_server(data_dir, fixed_now_iso, go_binary)


def _assert_validation_array(resp: httpx.Response, forbidden_substrings: list[str] = ()) -> None:
    assert resp.status_code == 422, resp.text
    body = resp.json()
    assert isinstance(body, dict) and "detail" in body
    assert isinstance(body["detail"], list), f"Expected array detail, got: {body}"
    assert len(body["detail"]) >= 1
    for item in body["detail"]:
        assert isinstance(item, dict)
        assert set(item.keys()) == {"loc", "msg", "type"}
        assert isinstance(item["loc"], list)
        assert isinstance(item["msg"], str)
        assert isinstance(item["type"], str)
    raw = resp.text
    for forbidden in forbidden_substrings:
        assert forbidden not in raw, f"Validation error leaked {forbidden!r}: {raw}"


def _active_impls(go_binary: Path | None) -> list[str]:
    impls = ["python"]
    if go_binary is not None:
        impls.append("go")
    return impls


def test_empty_list_healthz_and_ordering(tmp_path: Path, go_testserver_binary: Path | None) -> None:
    snapshots: dict[str, dict[str, Any]] = {}
    for impl in _active_impls(go_testserver_binary):
        empty_dir = tmp_path / f"{impl}-empty"
        srv = _start_impl(impl, empty_dir, FIXED_NOW, FIXED_NOW_STR, go_testserver_binary)
        try:
            hz = httpx.get(f"{srv.base_url}/healthz")
            assert hz.status_code == 200
            assert hz.json() == {"status": "ok"}

            empty_resp = httpx.get(f"{srv.base_url}{API_PREFIX}/vehicles")
            assert empty_resp.status_code == 200
            assert empty_resp.headers.get("cache-control") == "no-store"
            assert empty_resp.json() == {"vehicles": []}
        finally:
            srv.close()

        seeded_dir = tmp_path / f"{impl}-seeded"
        expected_order = _seed_ordered_vehicles(seeded_dir)
        srv = _start_impl(impl, seeded_dir, FIXED_NOW, FIXED_NOW_STR, go_testserver_binary)
        try:
            list_resp = httpx.get(f"{srv.base_url}{API_PREFIX}/vehicles")
            assert list_resp.status_code == 200
            assert list_resp.headers.get("cache-control") == "no-store"
            payload = list_resp.json()
            assert [v["vehicle_id"] for v in payload["vehicles"]] == expected_order
            for v in payload["vehicles"]:
                assert set(v.keys()) == {"vehicle_id", "display_name", "latest_parking"}
                assert v["latest_parking"] is None

            single_resp = httpx.get(f"{srv.base_url}{API_PREFIX}/vehicles/{expected_order[0]}")
            assert single_resp.status_code == 200
            assert single_resp.headers.get("cache-control") == "no-store"
            assert single_resp.json() == payload["vehicles"][0]

            missing_id = "00000000-0000-4000-8000-000000000099"
            not_found = httpx.get(f"{srv.base_url}{API_PREFIX}/vehicles/{missing_id}")
            assert not_found.status_code == 404
            assert not_found.json() == {"detail": "Vehicle not found."}

            bad_id = httpx.get(f"{srv.base_url}{API_PREFIX}/vehicles/not-a-uuid")
            _assert_validation_array(bad_id)

            snapshots[impl] = {
                "list": payload,
                "single": single_resp.json(),
                "not_found": not_found.json(),
            }
        finally:
            srv.close()

    if "go" in snapshots:
        assert snapshots["go"] == snapshots["python"]


def test_put_contract_timestamps_dedup_stale_conflict_and_restart(
    tmp_path: Path, go_testserver_binary: Path | None
) -> None:
    snapshots: dict[str, dict[str, Any]] = {}
    rid_zero = "11111111-1111-4111-8111-111111111111"
    rid_first = "22222222-2222-4222-8222-222222222222"
    rid_stale_older = "33333333-3333-4333-8333-333333333333"
    rid_stale_tie = "44444444-4444-4444-8444-444444444444"
    rid_newer = "55555555-5555-4555-8555-555555555555"
    rid_boundary = "66666666-6666-4666-8666-666666666666"
    rid_missing = "77777777-7777-4777-8777-777777777777"
    missing_vehicle = "00000000-0000-4000-8000-000000000099"

    for impl in _active_impls(go_testserver_binary):
        data_dir = tmp_path / f"{impl}-put"
        ids = _seed_ordered_vehicles(data_dir)
        car_id = ids[0]
        other_id = ids[1]

        srv1 = _start_impl(impl, data_dir, FIXED_NOW, FIXED_NOW_STR, go_testserver_binary)
        try:
            # 1. Zero coordinates & omitted note -> explicit null note; whole seconds -> Z
            r_zero = httpx.put(
                f"{srv1.base_url}{API_PREFIX}/vehicles/{car_id}/latest-parking",
                json={
                    "report_id": rid_zero,
                    "latitude": 0,
                    "longitude": 0,
                    "captured_at": "2026-12-10T09:50:00Z",
                },
            )
            assert r_zero.status_code == 200
            assert r_zero.headers.get("cache-control") == "no-store"
            j_zero = r_zero.json()
            assert j_zero["outcome"] == "applied"
            assert j_zero["latest_parking"]["note"] is None
            assert j_zero["latest_parking"]["captured_at"] == "2026-12-10T09:50:00Z"
            assert j_zero["latest_parking"]["received_at"] == FIXED_NOW_STR

            # 2. Lowercase t/z + >6 fractional digits -> truncated to UTC microseconds
            r_first = httpx.put(
                f"{srv1.base_url}{API_PREFIX}/vehicles/{car_id}/latest-parking",
                json={
                    "report_id": rid_first,
                    "latitude": SYNTH_LAT,
                    "longitude": SYNTH_LON,
                    "captured_at": "2026-12-10t09:55:02.123456999z",
                    "note": "合成车位-B2",
                },
            )
            assert r_first.status_code == 200
            j_first = r_first.json()
            assert j_first["outcome"] == "applied"
            assert j_first["latest_parking"]["captured_at"] == "2026-12-10T09:55:02.123456Z"
            assert j_first["latest_parking"]["received_at"] == FIXED_NOW_STR
            assert j_first["latest_parking"]["note"] == "合成车位-B2"

            # 3. Unknown valid vehicle UUID -> 404 string detail
            r_404 = httpx.put(
                f"{srv1.base_url}{API_PREFIX}/vehicles/{missing_vehicle}/latest-parking",
                json={
                    "report_id": rid_missing,
                    "latitude": SYNTH_LAT,
                    "longitude": SYNTH_LON,
                    "captured_at": "2026-12-10T09:55:00Z",
                },
            )
            assert r_404.status_code == 404
            assert r_404.json() == {"detail": "Vehicle not found."}
        finally:
            srv1.close()

        # Reopen with a LATER clock to prove duplicate/stale do NOT refresh received_at!
        srv2 = _start_impl(impl, data_dir, LATER_NOW, LATER_NOW_STR, go_testserver_binary)
        try:
            # 4. Duplicate with equivalent timezone offset (+08:00) and trailing fractional zeros
            r_dup = httpx.put(
                f"{srv2.base_url}{API_PREFIX}/vehicles/{car_id}/latest-parking",
                json={
                    "report_id": rid_first,
                    "latitude": SYNTH_LAT,
                    "longitude": SYNTH_LON,
                    "captured_at": "2026-12-10T17:55:02.123456000+08:00",
                    "note": "合成车位-B2",
                },
            )
            assert r_dup.status_code == 200
            assert r_dup.headers.get("cache-control") == "no-store"
            j_dup = r_dup.json()
            assert j_dup == {"outcome": "duplicate", "latest_parking": j_first["latest_parking"]}
            assert j_dup["latest_parking"]["received_at"] == FIXED_NOW_STR

            # 5. Conflict: same report_id, different content (note null vs string)
            r_conflict = httpx.put(
                f"{srv2.base_url}{API_PREFIX}/vehicles/{car_id}/latest-parking",
                json={
                    "report_id": rid_first,
                    "latitude": SYNTH_LAT,
                    "longitude": SYNTH_LON,
                    "captured_at": "2026-12-10T09:55:02.123456Z",
                    "note": None,
                },
            )
            assert r_conflict.status_code == 409
            assert r_conflict.json() == {
                "detail": "Report ID was already used with different content."
            }

            # 6. Stale: earlier captured_at AND identical captured_at with different report_id
            r_stale_1 = httpx.put(
                f"{srv2.base_url}{API_PREFIX}/vehicles/{car_id}/latest-parking",
                json={
                    "report_id": rid_stale_older,
                    "latitude": SYNTH_LAT_2,
                    "longitude": SYNTH_LON_2,
                    "captured_at": "2026-12-10T09:55:02.123455Z",
                    "note": "更早",
                },
            )
            r_stale_2 = httpx.put(
                f"{srv2.base_url}{API_PREFIX}/vehicles/{car_id}/latest-parking",
                json={
                    "report_id": rid_stale_tie,
                    "latitude": SYNTH_LAT_2,
                    "longitude": SYNTH_LON_2,
                    "captured_at": "2026-12-10T09:55:02.123456Z",
                    "note": "同时刻不同ID",
                },
            )
            assert r_stale_1.status_code == 200
            assert r_stale_2.status_code == 200
            assert r_stale_1.json() == {"outcome": "stale", "latest_parking": j_first["latest_parking"]}
            assert r_stale_2.json() == {"outcome": "stale", "latest_parking": j_first["latest_parking"]}

            # 7. Exact +5m ahead is allowed (LATER_NOW + 5m) and 200 Unicode runes note allowed
            note_200 = "停" * 100 + "🚗" * 100
            assert len(note_200) == 200
            r_exact_5m = httpx.put(
                f"{srv2.base_url}{API_PREFIX}/vehicles/{car_id}/latest-parking",
                json={
                    "report_id": rid_boundary,
                    "latitude": -90,
                    "longitude": 180,
                    "captured_at": "2026-12-10T10:07:00.654321Z",
                    "note": note_200,
                },
            )
            assert r_exact_5m.status_code == 200
            j_exact_5m = r_exact_5m.json()
            assert j_exact_5m["outcome"] == "applied"
            assert j_exact_5m["latest_parking"]["received_at"] == LATER_NOW_STR

            # 8. +5m0s.000001 ahead is rejected with 422 STRING detail
            r_future = httpx.put(
                f"{srv2.base_url}{API_PREFIX}/vehicles/{car_id}/latest-parking",
                json={
                    "report_id": rid_newer,
                    "latitude": SYNTH_LAT,
                    "longitude": SYNTH_LON,
                    "captured_at": "2026-12-10T10:07:00.654322Z",
                },
            )
            assert r_future.status_code == 422
            assert r_future.json() == {
                "detail": "Capture time is more than 5 minutes ahead of the server."
            }

            # 9. Resubmitting previously replaced rid_zero is NOT a 409 (no global dedup), just stale
            r_old_replaced = httpx.put(
                f"{srv2.base_url}{API_PREFIX}/vehicles/{car_id}/latest-parking",
                json={
                    "report_id": rid_zero,
                    "latitude": 1.0,
                    "longitude": 2.0,
                    "captured_at": "2026-12-10T09:50:00Z",
                    "note": "different-after-replaced",
                },
            )
            assert r_old_replaced.status_code == 200
            assert r_old_replaced.json()["outcome"] == "stale"

            # 10. Other vehicle unaffected
            r_other = httpx.get(f"{srv2.base_url}{API_PREFIX}/vehicles/{other_id}")
            assert r_other.status_code == 200
            assert r_other.json()["latest_parking"] is None

            # 11. Full vehicles list after updates
            r_all = httpx.get(f"{srv2.base_url}{API_PREFIX}/vehicles")
            assert r_all.status_code == 200

            snapshots[impl] = {
                "zero": j_zero,
                "first": j_first,
                "dup": j_dup,
                "conflict": r_conflict.json(),
                "stale_1": r_stale_1.json(),
                "stale_2": r_stale_2.json(),
                "exact_5m": j_exact_5m,
                "future": r_future.json(),
                "old_replaced": r_old_replaced.json(),
                "all": r_all.json(),
            }
        finally:
            srv2.close()

    if "go" in snapshots:
        assert snapshots["go"] == snapshots["python"]


def test_validation_422_and_healthz_503(
    tmp_path: Path, go_testserver_binary: Path | None
) -> None:
    sentinel_lat = 77.654321
    sentinel_note = "SECRET_LOCATION_TOKEN"
    valid_base = {
        "report_id": str(uuid4()),
        "latitude": SYNTH_LAT,
        "longitude": SYNTH_LON,
        "captured_at": "2026-12-10T09:59:00Z",
    }
    invalid_bodies: list[dict[str, Any]] = [
        {**valid_base, "latitude": 90.0001},
        {**valid_base, "latitude": -90.0001},
        {**valid_base, "longitude": 180.0001},
        {**valid_base, "longitude": -180.0001},
        {**valid_base, "latitude": None},
        {**valid_base, "longitude": None},
        {**valid_base, "latitude": True},
        {**valid_base, "longitude": False},
        {**valid_base, "latitude": "12.34"},
        {**valid_base, "longitude": "45.67"},
        {**valid_base, "latitude": "NaN"},
        {k: v for k, v in valid_base.items() if k != "latitude"},
        {k: v for k, v in valid_base.items() if k != "longitude"},
        {k: v for k, v in valid_base.items() if k != "report_id"},
        {k: v for k, v in valid_base.items() if k != "captured_at"},
        {**valid_base, "report_id": "bad-uuid"},
        {**valid_base, "report_id": None},
        {**valid_base, "captured_at": "2026-12-10T09:59:00"},
        {**valid_base, "captured_at": "2026-12-10 09:59:00Z"},
        {**valid_base, "captured_at": "2026-12-10T09:59:00+08:60"},
        {**valid_base, "captured_at": "2026-02-29T00:00:00Z"},
        {**valid_base, "captured_at": 1796896740},
        {**valid_base, "captured_at": None},
        {**valid_base, "latitude": sentinel_lat, "note": sentinel_note + "x" * 200},
        {**valid_base, "note": "停" * 201},
        {**valid_base, "note": 12345},
    ]

    for impl in _active_impls(go_testserver_binary):
        data_dir = tmp_path / f"{impl}-invalid"
        ids = _seed_ordered_vehicles(data_dir)
        car_id = ids[0]
        srv = _start_impl(impl, data_dir, FIXED_NOW, FIXED_NOW_STR, go_testserver_binary)
        try:
            for payload in invalid_bodies:
                resp = httpx.put(
                    f"{srv.base_url}{API_PREFIX}/vehicles/{car_id}/latest-parking",
                    json=payload,
                )
                _assert_validation_array(
                    resp,
                    forbidden_substrings=[str(sentinel_lat), sentinel_note],
                )

            # Invalid JSON syntax & non-object JSON
            r_malformed = httpx.put(
                f"{srv.base_url}{API_PREFIX}/vehicles/{car_id}/latest-parking",
                content="{bad json",
                headers={"Content-Type": "application/json"},
            )
            _assert_validation_array(r_malformed, forbidden_substrings=["{bad json"])

            r_array = httpx.put(
                f"{srv.base_url}{API_PREFIX}/vehicles/{car_id}/latest-parking",
                content=json.dumps([1, 2, 3]),
                headers={"Content-Type": "application/json"},
            )
            _assert_validation_array(r_array)

            # Invalid path UUID on PUT
            r_bad_path = httpx.put(
                f"{srv.base_url}{API_PREFIX}/vehicles/not-a-uuid/latest-parking",
                json=valid_base,
            )
            _assert_validation_array(r_bad_path)

            # None of the invalid requests wrote anything
            check_car = httpx.get(f"{srv.base_url}{API_PREFIX}/vehicles/{car_id}")
            assert check_car.status_code == 200
            assert check_car.json()["latest_parking"] is None

            # Corrupt database -> /healthz returns 503 string detail
            (data_dir / "parking.sqlite3").write_bytes(b"invalid database")
            r_bad_db = httpx.get(f"{srv.base_url}/healthz")
            assert r_bad_db.status_code == 503
            assert r_bad_db.json() == {"detail": "Parking database unavailable."}
        finally:
            srv.close()
