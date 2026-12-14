#!/usr/bin/env python3
"""Isolated NAS benchmark comparing Python vs Go family-parking-backend.

Follows go-plan.md Step 4:
- Independent Compose project (family-parking-bench), isolated named volumes,
  internal-only bridge network (no public ports, no production volume/network).
- Identical synthetic SQLite dataset copies seeded into each implementation.
- Real container healthchecks enabled on both services.
- Per round:
    1) Warmup (default 300s / 5m) with light 9:1 traffic
    2) Idle   (default 600s / 10m) with docker stats sampled every 5s
    3) Load   (default 300s / 5m) at 2 req/s, 9:1 read:write via identical script
- Containers and volumes recreated for 3 rounds (default --rounds 3).
"""

from __future__ import annotations

import argparse
import json
import math
import os
import re
import sqlite3
import statistics
import subprocess
import sys
import tempfile
import threading
import time
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

PROJECT = "family-parking-bench"
COMPOSE_FILE = "docker-compose.bench.yml"
HELPER_IMAGE = "python:3.12-slim"

SYNTHETIC_VEHICLES = [
    ("00000000-0000-4000-8000-000000000001", "合成测试车-A", 1765353500_000000),
    ("00000000-0000-4000-8000-000000000002", "合成测试车-B", 1765353600_000000),
    ("00000000-0000-4000-8000-000000000003", "合成测试车-C", 1765353700_000000),
]

LOAD_SCRIPT = r"""
import http.client
import json
import math
import sys
import threading
import time
import urllib.parse
import uuid
from datetime import datetime, timezone

targets = json.loads(sys.argv[1])
duration_s = float(sys.argv[2])
rps = float(sys.argv[3])
vehicle_ids = json.loads(sys.argv[4])

interval = 1.0 / rps
total_reqs = max(1, int(round(duration_s * rps)))

def percentile(sorted_vals, pct):
    if not sorted_vals:
        return 0.0
    k = (len(sorted_vals) - 1) * (pct / 100.0)
    f = math.floor(k)
    c = math.ceil(k)
    if f == c:
        return sorted_vals[int(k)]
    return sorted_vals[f] + (sorted_vals[c] - sorted_vals[f]) * (k - f)

results = {}
lock = threading.Lock()

def worker(name, host_port):
    host, port_s = host_port.split(":")
    port = int(port_s)
    latencies_ms = []
    unexpected_errors = []
    counts = {"read_list": 0, "read_single": 0, "write_applied": 0, "write_duplicate": 0, "write_stale": 0}
    last_write_payload = None
    last_write_vid = vehicle_ids[0]
    start = time.monotonic()

    for i in range(total_reqs):
        due = start + i * interval
        now = time.monotonic()
        if due > now:
            time.sleep(due - now)

        is_write = (i % 10 == 9)
        t0 = time.perf_counter()
        conn = http.client.HTTPConnection(host, port, timeout=5.0)
        try:
            if not is_write:
                if (i % 2) == 0:
                    path = "/api/parking/v1/vehicles"
                    kind = "read_list"
                else:
                    vid = vehicle_ids[i % len(vehicle_ids)]
                    path = f"/api/parking/v1/vehicles/{vid}"
                    kind = "read_single"
                conn.request("GET", path)
                resp = conn.getresponse()
                body = resp.read()
                dt_ms = (time.perf_counter() - t0) * 1000.0
                latencies_ms.append(dt_ms)
                counts[kind] += 1
                if resp.status != 200 or resp.getheader("Cache-Control") != "no-store":
                    unexpected_errors.append(f"i={i} {kind} status={resp.status} cc={resp.getheader('Cache-Control')}")
                else:
                    json.loads(body)
            else:
                write_idx = i // 10
                vid = vehicle_ids[write_idx % len(vehicle_ids)]
                if write_idx % 5 == 3 and last_write_payload is not None:
                    # Retry duplicate of previous write
                    vid = last_write_vid
                    payload = last_write_payload
                    expected_outcome = "duplicate"
                    kind = "write_duplicate"
                elif write_idx % 5 == 4:
                    # Out-of-order stale write (10 minutes in past)
                    ts = datetime.fromtimestamp(time.time() - 600, tz=timezone.utc).strftime("%Y-%m-%dT%H:%M:%S.%fZ")
                    payload = {
                        "report_id": str(uuid.uuid4()),
                        "latitude": 10.0 + (write_idx % 5) * 0.01,
                        "longitude": 20.0 + (write_idx % 5) * 0.01,
                        "captured_at": ts,
                        "note": f"合成旧报-{write_idx}",
                    }
                    expected_outcome = "stale"
                    kind = "write_stale"
                else:
                    ts = datetime.fromtimestamp(time.time(), tz=timezone.utc).strftime("%Y-%m-%dT%H:%M:%S.%fZ")
                    payload = {
                        "report_id": str(uuid.uuid4()),
                        "latitude": 12.34 + (write_idx % 10) * 0.001,
                        "longitude": 45.67 + (write_idx % 10) * 0.001,
                        "captured_at": ts,
                        "note": f"合成上报-{write_idx}",
                    }
                    last_write_payload = payload
                    last_write_vid = vid
                    expected_outcome = "applied"
                    kind = "write_applied"

                raw = json.dumps(payload).encode("utf-8")
                conn.request(
                    "PUT",
                    f"/api/parking/v1/vehicles/{vid}/latest-parking",
                    body=raw,
                    headers={"Content-Type": "application/json"},
                )
                resp = conn.getresponse()
                body = resp.read()
                dt_ms = (time.perf_counter() - t0) * 1000.0
                latencies_ms.append(dt_ms)
                counts[kind] += 1
                if resp.status != 200 or resp.getheader("Cache-Control") != "no-store":
                    unexpected_errors.append(f"i={i} {kind} status={resp.status} body={body[:120]!r}")
                else:
                    parsed = json.loads(body)
                    if parsed.get("outcome") not in ("applied", "duplicate", "stale"):
                        unexpected_errors.append(f"i={i} {kind} bad outcome={parsed.get('outcome')!r}")
                    elif expected_outcome == "duplicate" and parsed.get("outcome") != "duplicate":
                        unexpected_errors.append(f"i={i} expected duplicate got {parsed.get('outcome')!r}")
        except Exception as exc:
            dt_ms = (time.perf_counter() - t0) * 1000.0
            latencies_ms.append(dt_ms)
            unexpected_errors.append(f"i={i} exc={exc}")
        finally:
            conn.close()

    latencies_ms.sort()
    with lock:
        results[name] = {
            "total_requests": len(latencies_ms),
            "counts": counts,
            "unexpected_errors": len(unexpected_errors),
            "sample_errors": unexpected_errors[:5],
            "latency_p50_ms": round(percentile(latencies_ms, 50), 3),
            "latency_p95_ms": round(percentile(latencies_ms, 95), 3),
            "latency_p99_ms": round(percentile(latencies_ms, 99), 3),
            "latency_max_ms": round(latencies_ms[-1], 3) if latencies_ms else 0.0,
        }

threads = [threading.Thread(target=worker, args=(k, v)) for k, v in targets.items()]
for t in threads:
    t.start()
for t in threads:
    t.join()

print(json.dumps(results))
"""


def run_cmd(cmd: list[str], cwd: Path, check: bool = True) -> subprocess.CompletedProcess[str]:
    return subprocess.run(cmd, cwd=cwd, text=True, capture_output=True, check=check)


def compose(cwd: Path, *args: str, check: bool = True) -> subprocess.CompletedProcess[str]:
    return run_cmd(["docker", "compose", "-p", PROJECT, "-f", COMPOSE_FILE, *args], cwd=cwd, check=check)


def create_seed_db(path: Path) -> None:
    if path.exists():
        path.unlink()
    conn = sqlite3.connect(path)
    try:
        conn.execute("PRAGMA foreign_keys = ON")
        conn.executescript(
            """
            CREATE TABLE IF NOT EXISTS vehicles (
                vehicle_id TEXT PRIMARY KEY,
                display_name TEXT NOT NULL,
                created_at INTEGER NOT NULL
            );
            CREATE TABLE IF NOT EXISTS latest_parking (
                vehicle_id TEXT PRIMARY KEY REFERENCES vehicles(vehicle_id) ON DELETE CASCADE,
                report_id TEXT NOT NULL,
                latitude REAL NOT NULL,
                longitude REAL NOT NULL,
                captured_at INTEGER NOT NULL,
                received_at INTEGER NOT NULL,
                note TEXT
            );
            """
        )
        conn.executemany(
            "INSERT INTO vehicles (vehicle_id, display_name, created_at) VALUES (?, ?, ?)",
            SYNTHETIC_VEHICLES,
        )
        now_us = int(time.time() * 1_000_000) - 3600_000_000
        conn.execute(
            """
            INSERT INTO latest_parking (
                vehicle_id, report_id, latitude, longitude, captured_at, received_at, note
            ) VALUES (?, ?, ?, ?, ?, ?, ?)
            """,
            (
                SYNTHETIC_VEHICLES[0][0],
                "11111111-1111-4111-8111-111111111111",
                12.345678,
                45.678901,
                now_us,
                now_us + 1_000_000,
                "合成初始车位",
            ),
        )
        conn.commit()
    finally:
        conn.close()


def seed_volume(volume_name: str, seed_db: Path, cwd: Path) -> None:
    run_cmd(["docker", "volume", "create", volume_name], cwd=cwd)
    run_cmd(
        [
            "docker",
            "run",
            "--rm",
            "-v",
            f"{volume_name}:/data",
            "-v",
            f"{seed_db.parent}:/seed:ro",
            HELPER_IMAGE,
            "sh",
            "-c",
            f"cp /seed/{seed_db.name} /data/parking.sqlite3 && chown -R 10001:10001 /data && chmod 0755 /data && chmod 0644 /data/parking.sqlite3",
        ],
        cwd=cwd,
    )


def wait_healthy(container_id: str, cwd: Path, timeout_s: float = 90.0) -> None:
    deadline = time.monotonic() + timeout_s
    while time.monotonic() < deadline:
        proc = run_cmd(
            ["docker", "inspect", "--format", "{{.State.Health.Status}}", container_id],
            cwd=cwd,
            check=False,
        )
        status = proc.stdout.strip()
        if status == "healthy":
            return
        if status == "unhealthy":
            logs = run_cmd(["docker", "logs", "--tail", "30", container_id], cwd=cwd, check=False)
            raise RuntimeError(f"Container {container_id} became unhealthy:\n{logs.stdout}\n{logs.stderr}")
        time.sleep(1.0)
    raise RuntimeError(f"Container {container_id} did not become healthy within {timeout_s}s")


def parse_mem_mib(raw: str) -> float:
    usage = raw.split("/")[0].strip()
    m = re.match(r"^([0-9]+(?:\.[0-9]+)?)\s*([A-Za-z]+)$", usage)
    if not m:
        raise ValueError(f"Cannot parse memory string: {raw!r}")
    val = float(m.group(1))
    unit = m.group(2)
    scale = {
        "B": 1.0 / (1024 * 1024),
        "KiB": 1.0 / 1024,
        "MiB": 1.0,
        "GiB": 1024.0,
        "kB": 1000.0 / (1024 * 1024),
        "MB": (1000.0 * 1000.0) / (1024 * 1024),
        "GB": (1000.0**3) / (1024 * 1024),
    }
    if unit not in scale:
        raise ValueError(f"Unknown memory unit {unit!r} in {raw!r}")
    return val * scale[unit]


def parse_cpu_pct(raw: str) -> float:
    return float(raw.strip().rstrip("%"))


def sample_docker_stats(
    containers: dict[str, str],
    duration_s: float,
    interval_s: float,
    cwd: Path,
    stop_event: threading.Event | None = None,
) -> dict[str, list[dict[str, float]]]:
    id_to_name = {cid: name for name, cid in containers.items()}
    samples: dict[str, list[dict[str, float]]] = {name: [] for name in containers}
    cids = list(containers.values())
    start = time.monotonic()
    tick = 0
    while True:
        elapsed = time.monotonic() - start
        if duration_s > 0 and elapsed >= duration_s:
            break
        if stop_event is not None and stop_event.is_set():
            break
        proc = run_cmd(
            [
                "docker",
                "stats",
                "--no-stream",
                "--format",
                "{{.ID}}\t{{.MemUsage}}\t{{.CPUPerc}}",
                *cids,
            ],
            cwd=cwd,
        )
        for line in proc.stdout.strip().splitlines():
            parts = line.split("\t")
            if len(parts) != 3:
                continue
            cid_prefix, mem_raw, cpu_raw = parts
            matched = None
            for cid, name in id_to_name.items():
                if cid.startswith(cid_prefix) or cid_prefix.startswith(cid[:12]):
                    matched = name
                    break
            if matched is None:
                continue
            samples[matched].append(
                {
                    "t_s": round(time.monotonic() - start, 2),
                    "mem_mib": round(parse_mem_mib(mem_raw), 4),
                    "cpu_pct": round(parse_cpu_pct(cpu_raw), 4),
                }
            )
        tick += 1
        next_due = start + tick * interval_s
        while time.monotonic() < next_due:
            if stop_event is not None and stop_event.is_set():
                return samples
            if duration_s > 0 and (time.monotonic() - start) >= duration_s:
                return samples
            time.sleep(min(0.25, max(0.0, next_due - time.monotonic())))
    return samples


def summarize_stats(rows: list[dict[str, float]]) -> dict[str, Any]:
    mems = [r["mem_mib"] for r in rows]
    cpus = [r["cpu_pct"] for r in rows]
    if not mems:
        return {"samples": 0}
    return {
        "samples": len(mems),
        "mem_median_mib": round(statistics.median(mems), 3),
        "mem_peak_mib": round(max(mems), 3),
        "mem_min_mib": round(min(mems), 3),
        "cpu_median_pct": round(statistics.median(cpus), 3),
        "cpu_peak_pct": round(max(cpus), 3),
    }


def run_load_in_network(
    network_name: str,
    duration_s: float,
    rps: float,
    cwd: Path,
) -> dict[str, Any]:
    targets = {"python": "parking-python:8113", "go": "parking-go:8113"}
    vids = [v[0] for v in SYNTHETIC_VEHICLES]
    proc = run_cmd(
        [
            "docker",
            "run",
            "--rm",
            "--network",
            network_name,
            HELPER_IMAGE,
            "python",
            "-c",
            LOAD_SCRIPT,
            json.dumps(targets),
            str(duration_s),
            str(rps),
            json.dumps(vids),
        ],
        cwd=cwd,
    )
    return json.loads(proc.stdout.strip().splitlines()[-1])


def image_info(image: str, cwd: Path) -> dict[str, Any]:
    proc = run_cmd(
        ["docker", "image", "inspect", "--format", "{{.Id}}\t{{.Size}}\t{{.Created}}", image],
        cwd=cwd,
    )
    img_id, size_b, created = proc.stdout.strip().split("\t")
    return {
        "image": image,
        "id": img_id,
        "size_bytes": int(size_b),
        "size_mib": round(int(size_b) / (1024 * 1024), 2),
        "created": created,
    }


def main() -> int:
    parser = argparse.ArgumentParser(description="Python vs Go isolated NAS benchmark")
    parser.add_argument("--rounds", type=int, default=3)
    parser.add_argument("--warmup-seconds", type=int, default=300)
    parser.add_argument("--idle-seconds", type=int, default=600)
    parser.add_argument("--load-seconds", type=int, default=300)
    parser.add_argument("--sample-interval", type=float, default=5.0)
    parser.add_argument("--load-rps", type=float, default=2.0)
    parser.add_argument("--warmup-rps", type=float, default=1.0)
    parser.add_argument("--out-json", type=Path, required=True)
    args = parser.parse_args()

    cwd = Path(__file__).resolve().parent.parent
    print(f"[{datetime.now(timezone.utc).isoformat()}] Building images in {cwd}...", flush=True)
    compose(cwd, "build")

    meta = {
        "started_at": datetime.now(timezone.utc).isoformat(),
        "rounds": args.rounds,
        "warmup_seconds": args.warmup_seconds,
        "idle_seconds": args.idle_seconds,
        "load_seconds": args.load_seconds,
        "sample_interval_seconds": args.sample_interval,
        "load_rps": args.load_rps,
        "images": {
            "python": image_info("family-parking-bench-python:latest", cwd),
            "go": image_info("family-parking-bench-go:latest", cwd),
        },
        "host_uname": run_cmd(["uname", "-a"], cwd=cwd).stdout.strip(),
        "docker_version": run_cmd(["docker", "version", "--format", "{{.Server.Version}}"], cwd=cwd).stdout.strip(),
    }

    round_results: list[dict[str, Any]] = []

    with tempfile.TemporaryDirectory(prefix="family-parking-seed-") as tmpdir:
        seed_db = Path(tmpdir) / "seed.sqlite3"
        create_seed_db(seed_db)

        try:
            for r in range(1, args.rounds + 1):
                print(f"\n=== Round {r}/{args.rounds}: recreating containers & volumes ===", flush=True)
                compose(cwd, "down", "-v", "--remove-orphans", check=False)

                seed_volume(f"{PROJECT}_bench-python-data", seed_db, cwd)
                seed_volume(f"{PROJECT}_bench-go-data", seed_db, cwd)

                compose(cwd, "up", "-d", "--force-recreate")

                py_cid = compose(cwd, "ps", "-q", "parking-python").stdout.strip()
                go_cid = compose(cwd, "ps", "-q", "parking-go").stdout.strip()
                containers = {"python": py_cid, "go": go_cid}
                network_name = f"{PROJECT}_bench-net"

                print(f"Waiting for healthchecks (python={py_cid[:12]}, go={go_cid[:12]})...", flush=True)
                wait_healthy(py_cid, cwd)
                wait_healthy(go_cid, cwd)
                print("Both containers healthy.", flush=True)

                # Phase 1: Warmup
                print(f"Round {r} Phase 1/3: Warmup {args.warmup_seconds}s ({args.warmup_rps} rps, 9:1)...", flush=True)
                warmup_stop = threading.Event()
                warmup_stats_holder: dict[str, Any] = {}

                def _warmup_sampler() -> None:
                    warmup_stats_holder["raw"] = sample_docker_stats(
                        containers, args.warmup_seconds + 30, args.sample_interval, cwd, warmup_stop
                    )

                wt = threading.Thread(target=_warmup_sampler)
                wt.start()
                warmup_http = run_load_in_network(network_name, args.warmup_seconds, args.warmup_rps, cwd)
                warmup_stop.set()
                wt.join()
                warmup_stats = {k: summarize_stats(v) for k, v in warmup_stats_holder["raw"].items()}
                print(f"Round {r} Warmup done: {json.dumps(warmup_stats)}", flush=True)

                # Phase 2: Idle
                print(f"Round {r} Phase 2/3: Idle {args.idle_seconds}s (sampling every {args.sample_interval}s)...", flush=True)
                idle_raw = sample_docker_stats(containers, args.idle_seconds, args.sample_interval, cwd)
                idle_stats = {k: summarize_stats(v) for k, v in idle_raw.items()}
                print(f"Round {r} Idle done: {json.dumps(idle_stats)}", flush=True)

                # Phase 3: Load (2 req/s, 9:1 read:write)
                print(f"Round {r} Phase 3/3: Load {args.load_seconds}s ({args.load_rps} rps, 9:1)...", flush=True)
                load_stop = threading.Event()
                load_stats_holder: dict[str, Any] = {}

                def _load_sampler() -> None:
                    load_stats_holder["raw"] = sample_docker_stats(
                        containers, args.load_seconds + 30, args.sample_interval, cwd, load_stop
                    )

                lt = threading.Thread(target=_load_sampler)
                lt.start()
                load_http = run_load_in_network(network_name, args.load_seconds, args.load_rps, cwd)
                load_stop.set()
                lt.join()
                load_stats = {k: summarize_stats(v) for k, v in load_stats_holder["raw"].items()}
                print(f"Round {r} Load stats: {json.dumps(load_stats)}", flush=True)
                print(f"Round {r} Load HTTP:  {json.dumps(load_http)}", flush=True)

                # Confirm still healthy after load
                wait_healthy(py_cid, cwd, timeout_s=15.0)
                wait_healthy(go_cid, cwd, timeout_s=15.0)

                round_results.append(
                    {
                        "round": r,
                        "warmup": {"stats": warmup_stats, "http": warmup_http},
                        "idle": {"stats": idle_stats},
                        "load": {"stats": load_stats, "http": load_http},
                    }
                )
        finally:
            print("\nCleaning up isolated benchmark containers and volumes...", flush=True)
            compose(cwd, "down", "-v", "--remove-orphans", check=False)

    def agg(phase: str, impl: str, field: str) -> float:
        vals = [rr[phase]["stats"][impl][field] for rr in round_results]
        return round(statistics.median(vals), 3)

    def agg_peak(phase: str, impl: str, field: str) -> float:
        vals = [rr[phase]["stats"][impl][field] for rr in round_results]
        return round(max(vals), 3)

    def agg_http(impl: str, field: str) -> float:
        vals = [rr["load"]["http"][impl][field] for rr in round_results]
        return round(statistics.median(vals), 3)

    py_idle_med = agg("idle", "python", "mem_median_mib")
    go_idle_med = agg("idle", "go", "mem_median_mib")
    idle_delta = round(py_idle_med - go_idle_med, 3)
    idle_save_pct = round((idle_delta / py_idle_med) * 100.0, 2) if py_idle_med > 0 else 0.0

    py_load_med = agg("load", "python", "mem_median_mib")
    go_load_med = agg("load", "go", "mem_median_mib")
    load_delta = round(py_load_med - go_load_med, 3)
    load_save_pct = round((load_delta / py_load_med) * 100.0, 2) if py_load_med > 0 else 0.0

    summary = {
        "idle": {
            "python_mem_median_mib": py_idle_med,
            "python_mem_peak_mib": agg_peak("idle", "python", "mem_peak_mib"),
            "python_cpu_median_pct": agg("idle", "python", "cpu_median_pct"),
            "go_mem_median_mib": go_idle_med,
            "go_mem_peak_mib": agg_peak("idle", "go", "mem_peak_mib"),
            "go_cpu_median_pct": agg("idle", "go", "cpu_median_pct"),
            "mem_saved_mib": idle_delta,
            "mem_saved_pct": idle_save_pct,
            "meets_lte_15mib": go_idle_med <= 15.0,
            "meets_gte_50pct_reduction": idle_save_pct >= 50.0,
        },
        "load": {
            "python_mem_median_mib": py_load_med,
            "python_mem_peak_mib": agg_peak("load", "python", "mem_peak_mib"),
            "python_cpu_median_pct": agg("load", "python", "cpu_median_pct"),
            "python_latency_p95_ms": agg_http("python", "latency_p95_ms"),
            "python_unexpected_errors": sum(rr["load"]["http"]["python"]["unexpected_errors"] for rr in round_results),
            "go_mem_median_mib": go_load_med,
            "go_mem_peak_mib": agg_peak("load", "go", "mem_peak_mib"),
            "go_cpu_median_pct": agg("load", "go", "cpu_median_pct"),
            "go_latency_p95_ms": agg_http("go", "latency_p95_ms"),
            "go_unexpected_errors": sum(rr["load"]["http"]["go"]["unexpected_errors"] for rr in round_results),
            "mem_saved_mib": load_delta,
            "mem_saved_pct": load_save_pct,
        },
    }

    report = {
        "meta": meta,
        "finished_at": datetime.now(timezone.utc).isoformat(),
        "rounds": round_results,
        "summary": summary,
    }
    args.out_json.parent.mkdir(parents=True, exist_ok=True)
    args.out_json.write_text(json.dumps(report, indent=2, ensure_ascii=False), encoding="utf-8")
    print("\n=== SUMMARY ===", flush=True)
    print(json.dumps(summary, indent=2, ensure_ascii=False), flush=True)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
