#!/usr/bin/env python3
"""Isolated Docker operational drills for family-parking-backend Go refactor.

Validates every operational acceptance item from go-plan.md using completely
isolated temporary volumes and an internal Docker network (never touches
production family-parking-data, family-parking-qr, app-net, or running prod):
  1. Empty volume initialization + 10001:10001 ownership on /data & /output
  2. Container restart persistence
  3. Vehicle add + QR generation + QR reprint byte-identical check
  4. Corrupted DB healthcheck failure (exit 1, HTTP 503)
  5. PARKING_REQUIRE_EXISTING_DB=1 safety guard on empty volume
  6. Online backup + integrity/FK verify + restore into brand-new volume
  7. Cross-language DB roundtrip inside real Docker containers (Python -> Go -> Python)
  8. Rollback drill (Go -> Python on same volume preserving Go writes)
  9. Android-format HTTP contract verification against live Go container
"""

from __future__ import annotations

import json
import subprocess
import sys
import time
import uuid
from datetime import datetime, timezone
from pathlib import Path

GO_IMAGE = "family-parking-bench-go:latest"
PY_IMAGE = "family-parking-bench-python:latest"
HELPER_IMAGE = "python:3.12-slim"
NET = "family-parking-drill-net"


def run(cmd: list[str], check: bool = True) -> subprocess.CompletedProcess[str]:
    return subprocess.run(cmd, text=True, capture_output=True, check=check)


def http_in_net(method: str, host: str, path: str, body: dict | None = None) -> tuple[int, dict[str, str], str]:
    code = r"""
import http.client, json, sys
method, host, path, body_s = sys.argv[1:5]
conn = http.client.HTTPConnection(host, 8113, timeout=5)
headers = {}
data = None
if body_s:
    data = body_s.encode("utf-8")
    headers["Content-Type"] = "application/json"
conn.request(method, path, body=data, headers=headers)
resp = conn.getresponse()
raw = resp.read().decode("utf-8")
hdrs = {k.lower(): v for k, v in resp.getheaders()}
print(json.dumps({"status": resp.status, "headers": hdrs, "body": raw}))
"""
    proc = run(
        [
            "docker",
            "run",
            "--rm",
            "--network",
            NET,
            HELPER_IMAGE,
            "python",
            "-c",
            code,
            method,
            host,
            path,
            json.dumps(body) if body is not None else "",
        ]
    )
    res = json.loads(proc.stdout.strip())
    return res["status"], res["headers"], res["body"]


def wait_container_health(name: str, expect_ok: bool = True, timeout: float = 30.0) -> None:
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        proc = run(["docker", "exec", name, "/parking", "healthcheck"], check=False)
        if expect_ok and proc.returncode == 0:
            return
        if not expect_ok and proc.returncode != 0:
            return
        time.sleep(0.5)
    raise RuntimeError(f"Container {name} healthcheck expect_ok={expect_ok} timed out")


def wait_python_ready(name: str, timeout: float = 30.0) -> None:
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        proc = run(
            [
                "docker",
                "exec",
                name,
                "python",
                "-c",
                "import urllib.request; urllib.request.urlopen('http://127.0.0.1:8113/healthz', timeout=2)",
            ],
            check=False,
        )
        if proc.returncode == 0:
            return
        time.sleep(0.5)
    raise RuntimeError(f"Python container {name} did not become ready")


def main() -> int:
    suffix = uuid.uuid4().hex[:8]
    v_go_data = f"fp-drill-go-data-{suffix}"
    v_go_qr = f"fp-drill-go-qr-{suffix}"
    v_restore_data = f"fp-drill-restore-data-{suffix}"
    v_empty_guard = f"fp-drill-empty-guard-{suffix}"
    v_roundtrip = f"fp-drill-roundtrip-{suffix}"
    v_roundtrip_qr = f"fp-drill-roundtrip-qr-{suffix}"
    volumes = [v_go_data, v_go_qr, v_restore_data, v_empty_guard, v_roundtrip, v_roundtrip_qr]
    containers = [
        f"fp-drill-go-{suffix}",
        f"fp-drill-restore-{suffix}",
        f"fp-drill-py-{suffix}",
        f"fp-drill-go-rt-{suffix}",
        f"fp-drill-py-rb-{suffix}",
    ]

    try:
        run(["docker", "network", "create", "--internal", NET], check=False)
        for v in volumes:
            run(["docker", "volume", "create", v])

        # 1. Empty volume init + permissions + healthcheck
        print("[1/8] Empty volume initialization & 10001:10001 permission check...", flush=True)
        c_go = containers[0]
        run(
            [
                "docker",
                "run",
                "-d",
                "--name",
                c_go,
                "--network",
                NET,
                "-v",
                f"{v_go_data}:/data",
                "-v",
                f"{v_go_qr}:/output",
                GO_IMAGE,
            ]
        )
        wait_container_health(c_go, expect_ok=True)
        st, hdrs, body = http_in_net("GET", c_go, "/api/parking/v1/vehicles")
        assert st == 200 and hdrs.get("cache-control") == "no-store" and json.loads(body) == {"vehicles": []}, (st, body)
        perm_check = run(
            [
                "docker",
                "run",
                "--rm",
                "-v",
                f"{v_go_data}:/data:ro",
                "-v",
                f"{v_go_qr}:/output:ro",
                HELPER_IMAGE,
                "python",
                "-c",
                "import os; print(os.stat('/data').st_uid, os.stat('/data').st_gid, os.stat('/output').st_uid, os.stat('/output').st_gid, os.stat('/data/parking.sqlite3').st_uid)",
            ]
        ).stdout.strip()
        assert perm_check == "10001 10001 10001 10001 10001", f"unexpected ownership: {perm_check}"
        print(f"    OK (ownership={perm_check})", flush=True)

        # 2. Vehicle add + QR + reprint + restart persistence
        print("[2/8] Vehicle add, QR reprint byte-parity, and restart persistence...", flush=True)
        add_proc = run(
            ["docker", "exec", c_go, "/parking", "add", "--name", "演练合成车", "--qr", "/output/car.png"]
        )
        car_id = json.loads(add_proc.stdout.strip())["vehicle_id"]
        run(["docker", "exec", c_go, "/parking", "qr", "--vehicle-id", car_id, "--out", "/output/reprint.png"])
        qr_cmp = run(
            [
                "docker",
                "run",
                "--rm",
                "-v",
                f"{v_go_qr}:/output:ro",
                HELPER_IMAGE,
                "python",
                "-c",
                "from pathlib import Path; a=Path('/output/car.png').read_bytes(); b=Path('/output/reprint.png').read_bytes(); assert a.startswith(b'\\x89PNG\\r\\n\\x1a\\n') and a==b and len(a)>200; print(len(a))",
            ]
        ).stdout.strip()

        # Submit Android-format PUT, duplicate retry, stale out-of-order, 409, 404, 422
        print("[3/8] Android-format HTTP contract E2E (applied, duplicate, stale, 409, 404, 422)...", flush=True)
        rid1 = str(uuid.uuid4())
        now_str = datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%S.%fZ")
        old_str = "2025-01-01T00:00:00Z"
        p1 = {"report_id": rid1, "latitude": 12.345678, "longitude": 45.678901, "captured_at": now_str, "note": "合成车位-A1"}
        st, _, b = http_in_net("PUT", c_go, f"/api/parking/v1/vehicles/{car_id}/latest-parking", p1)
        assert st == 200 and json.loads(b)["outcome"] == "applied", (st, b)
        applied_pos = json.loads(b)["latest_parking"]

        st, _, b = http_in_net("PUT", c_go, f"/api/parking/v1/vehicles/{car_id}/latest-parking", p1)
        assert st == 200 and json.loads(b)["outcome"] == "duplicate" and json.loads(b)["latest_parking"] == applied_pos, (st, b)

        p_stale = {"report_id": str(uuid.uuid4()), "latitude": 1.0, "longitude": 2.0, "captured_at": old_str, "note": None}
        st, _, b = http_in_net("PUT", c_go, f"/api/parking/v1/vehicles/{car_id}/latest-parking", p_stale)
        assert st == 200 and json.loads(b)["outcome"] == "stale" and json.loads(b)["latest_parking"] == applied_pos, (st, b)

        p_conflict = {**p1, "note": "冲突备注"}
        st, _, b = http_in_net("PUT", c_go, f"/api/parking/v1/vehicles/{car_id}/latest-parking", p_conflict)
        assert st == 409 and json.loads(b) == {"detail": "Report ID was already used with different content."}, (st, b)

        st, _, b = http_in_net("GET", c_go, f"/api/parking/v1/vehicles/{uuid.uuid4()}")
        assert st == 404 and json.loads(b) == {"detail": "Vehicle not found."}, (st, b)

        st, _, b = http_in_net(
            "PUT",
            c_go,
            f"/api/parking/v1/vehicles/{car_id}/latest-parking",
            {"report_id": str(uuid.uuid4()), "latitude": 77.654321, "longitude": 999.0, "captured_at": now_str},
        )
        assert st == 422 and isinstance(json.loads(b)["detail"], list) and "77.654321" not in b, (st, b)

        # Restart container and confirm data persists
        run(["docker", "restart", c_go])
        wait_container_health(c_go, expect_ok=True)
        st, _, b = http_in_net("GET", c_go, f"/api/parking/v1/vehicles/{car_id}")
        assert st == 200 and json.loads(b)["latest_parking"] == applied_pos, (st, b)
        print(f"    OK (qr_bytes={qr_cmp}, restart persisted)", flush=True)

        # 4. Backup & restore into brand-new isolated volume
        print("[4/8] Online backup + integrity/FK verification + restore into fresh volume...", flush=True)
        bk_proc = run(["docker", "exec", c_go, "/parking", "backup", "--out", "/output/backup.sqlite3"])
        bk_json = json.loads(bk_proc.stdout.strip())
        assert bk_json["vehicles"] == 1 and bk_json["integrity_check"] == "ok" and bk_json["foreign_key_check"] == "ok", bk_json
        run(
            [
                "docker",
                "run",
                "--rm",
                "-v",
                f"{v_go_qr}:/output:ro",
                "-v",
                f"{v_restore_data}:/data",
                HELPER_IMAGE,
                "sh",
                "-c",
                "cp /output/backup.sqlite3 /data/parking.sqlite3 && chown -R 10001:10001 /data && chmod 0644 /data/parking.sqlite3",
            ]
        )
        c_restore = containers[1]
        run(
            [
                "docker",
                "run",
                "-d",
                "--name",
                c_restore,
                "--network",
                NET,
                "-e",
                "PARKING_REQUIRE_EXISTING_DB=1",
                "-v",
                f"{v_restore_data}:/data",
                GO_IMAGE,
            ]
        )
        wait_container_health(c_restore, expect_ok=True)
        st, _, b = http_in_net("GET", c_restore, f"/api/parking/v1/vehicles/{car_id}")
        assert st == 200 and json.loads(b)["latest_parking"] == applied_pos, (st, b)
        print(f"    OK ({bk_json})", flush=True)

        # 5. Corrupted DB fails healthcheck & /healthz -> 503
        print("[5/8] Corrupted DB healthcheck failure (exit 1 & HTTP 503)...", flush=True)
        run(
            [
                "docker",
                "run",
                "--rm",
                "-v",
                f"{v_restore_data}:/data",
                HELPER_IMAGE,
                "sh",
                "-c",
                "printf 'corrupt-db' > /data/parking.sqlite3 && chown 10001:10001 /data/parking.sqlite3",
            ]
        )
        wait_container_health(c_restore, expect_ok=False)
        st, _, b = http_in_net("GET", c_restore, "/healthz")
        assert st == 503 and json.loads(b) == {"detail": "Parking database unavailable."}, (st, b)
        print("    OK (503 & healthcheck exit 1)", flush=True)

        # 6. PARKING_REQUIRE_EXISTING_DB=1 refuses to create empty DB on missing file
        print("[6/8] PARKING_REQUIRE_EXISTING_DB=1 guard on empty volume...", flush=True)
        guard_proc = run(
            [
                "docker",
                "run",
                "--rm",
                "-e",
                "PARKING_REQUIRE_EXISTING_DB=1",
                "-v",
                f"{v_empty_guard}:/data",
                GO_IMAGE,
            ],
            check=False,
        )
        assert guard_proc.returncode != 0, "Expected non-zero exit when DB missing with PARKING_REQUIRE_EXISTING_DB=1"
        exists_check = run(
            [
                "docker",
                "run",
                "--rm",
                "-v",
                f"{v_empty_guard}:/data:ro",
                HELPER_IMAGE,
                "python",
                "-c",
                "import os; print(os.path.exists('/data/parking.sqlite3'))",
            ]
        ).stdout.strip()
        assert exists_check == "False", "Must not create empty DB when PARKING_REQUIRE_EXISTING_DB=1"
        print("    OK (refused startup, no empty DB created)", flush=True)

        # 7 & 8. Cross-language Docker container roundtrip & rollback drill: Python -> Go -> Python
        print("[7/8] Container DB roundtrip: Python create -> Go read/update...", flush=True)
        c_py = containers[2]
        run(
            [
                "docker",
                "run",
                "-d",
                "--name",
                c_py,
                "--network",
                NET,
                "-v",
                f"{v_roundtrip}:/data",
                "-v",
                f"{v_roundtrip_qr}:/output",
                PY_IMAGE,
            ]
        )
        wait_python_ready(c_py)
        py_add = run(
            ["docker", "exec", c_py, "python", "-m", "parking.manage", "add", "--name", "跨语言演练车", "--qr", "/output/py.png"]
        )
        rt_car_id = json.loads(py_add.stdout.strip())["vehicle_id"]
        ts1 = datetime.fromtimestamp(time.time() - 60, tz=timezone.utc).strftime("%Y-%m-%dT%H:%M:%S.%fZ")
        rid_py = str(uuid.uuid4())
        st, _, b = http_in_net(
            "PUT",
            c_py,
            f"/api/parking/v1/vehicles/{rt_car_id}/latest-parking",
            {"report_id": rid_py, "latitude": 11.11, "longitude": 22.22, "captured_at": ts1, "note": "Python写入"},
        )
        assert st == 200 and json.loads(b)["outcome"] == "applied", (st, b)
        py_pos_1 = json.loads(b)["latest_parking"]
        run(["docker", "rm", "-f", c_py])

        # Start Go container on same volume (with PARKING_REQUIRE_EXISTING_DB=1)
        c_go_rt = containers[3]
        run(
            [
                "docker",
                "run",
                "-d",
                "--name",
                c_go_rt,
                "--network",
                NET,
                "-e",
                "PARKING_REQUIRE_EXISTING_DB=1",
                "-v",
                f"{v_roundtrip}:/data",
                "-v",
                f"{v_roundtrip_qr}:/output",
                GO_IMAGE,
            ]
        )
        wait_container_health(c_go_rt, expect_ok=True)
        st, _, b = http_in_net("GET", c_go_rt, f"/api/parking/v1/vehicles/{rt_car_id}")
        assert st == 200 and json.loads(b)["display_name"] == "跨语言演练车" and json.loads(b)["latest_parking"] == py_pos_1, (st, b)

        ts2 = datetime.fromtimestamp(time.time() - 30, tz=timezone.utc).strftime("%Y-%m-%dT%H:%M:%S.%fZ")
        rid_go = str(uuid.uuid4())
        st, _, b = http_in_net(
            "PUT",
            c_go_rt,
            f"/api/parking/v1/vehicles/{rt_car_id}/latest-parking",
            {"report_id": rid_go, "latitude": 33.33, "longitude": 44.44, "captured_at": ts2, "note": "Go更新"},
        )
        assert st == 200 and json.loads(b)["outcome"] == "applied", (st, b)
        go_pos = json.loads(b)["latest_parking"]
        run(["docker", "rm", "-f", c_go_rt])

        # 8. Rollback: reopen with Python container, preserve Go write, accept next write
        print("[8/8] Rollback drill: Go stopped -> Python reopens same volume & updates...", flush=True)
        c_py_rb = containers[4]
        run(
            [
                "docker",
                "run",
                "-d",
                "--name",
                c_py_rb,
                "--network",
                NET,
                "-v",
                f"{v_roundtrip}:/data",
                "-v",
                f"{v_roundtrip_qr}:/output",
                PY_IMAGE,
            ]
        )
        wait_python_ready(c_py_rb)
        st, _, b = http_in_net("GET", c_py_rb, f"/api/parking/v1/vehicles/{rt_car_id}")
        assert st == 200 and json.loads(b)["latest_parking"] == go_pos, (st, b)

        ts3 = datetime.fromtimestamp(time.time(), tz=timezone.utc).strftime("%Y-%m-%dT%H:%M:%S.%fZ")
        rid_py2 = str(uuid.uuid4())
        st, _, b = http_in_net(
            "PUT",
            c_py_rb,
            f"/api/parking/v1/vehicles/{rt_car_id}/latest-parking",
            {"report_id": rid_py2, "latitude": 55.55, "longitude": 66.66, "captured_at": ts3, "note": "回退后Python继续写入"},
        )
        assert st == 200 and json.loads(b)["outcome"] == "applied", (st, b)
        print("    OK (Python -> Go -> Python roundtrip & rollback passed)", flush=True)
        print("\nALL 8 ISOLATED OPS DRILLS PASSED.", flush=True)
        return 0
    finally:
        for c in containers:
            run(["docker", "rm", "-f", c], check=False)
        for v in volumes:
            run(["docker", "volume", "rm", "-f", v], check=False)
        run(["docker", "network", "rm", NET], check=False)


if __name__ == "__main__":
    raise SystemExit(main())
