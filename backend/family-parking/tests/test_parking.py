from concurrent.futures import ThreadPoolExecutor
from datetime import UTC, datetime
from uuid import uuid4

import pytest
from fastapi.testclient import TestClient

BASE = "/api/parking/v1/vehicles"
NOW = datetime(2026, 12, 10, 10, tzinfo=UTC)


@pytest.fixture
def service(tmp_path):
    from parking.app import create_app
    from parking.store import ParkingStore

    store = ParkingStore(tmp_path)
    car = store.add_vehicle("家用车")
    app = create_app(tmp_path, clock=lambda: NOW)
    return store, car, TestClient(app)


def report(second=0, **changes):
    return {
        "report_id": str(uuid4()),
        "latitude": 31.23,
        "longitude": 121.47,
        "captured_at": f"2026-12-10T09:59:{second:02}Z",
        **changes,
    }


def write(client, car, body):
    return client.put(f"{BASE}/{car.vehicle_id}/latest-parking", json=body)


def test_get_write_reopen_and_vehicle_isolation(service, tmp_path):
    from parking.app import create_app

    store, car, client = service
    other = store.add_vehicle("备用车")
    assert client.get("/healthz").status_code == 200
    assert client.get(BASE).json()["vehicles"][0]["latest_parking"] is None
    body = report(note="B2 车位")
    response = write(client, car, body)
    assert response.status_code == 200
    assert response.json()["outcome"] == "applied"
    assert response.headers["cache-control"] == "no-store"
    restarted = TestClient(create_app(tmp_path))
    assert (
        restarted.get(f"{BASE}/{car.vehicle_id}").json()["latest_parking"]["note"]
        == "B2 车位"
    )
    assert restarted.get(f"{BASE}/{other.vehicle_id}").json()["latest_parking"] is None
    assert restarted.get(BASE).headers["cache-control"] == "no-store"
    missing = uuid4()
    assert client.get(f"{BASE}/{missing}").status_code == 404
    assert client.put(f"{BASE}/{missing}/latest-parking", json=body).status_code == 404


def test_retries_and_out_of_order_comparison(service):
    _, car, client = service
    earlier = report(1)
    later = report(2, captured_at="2026-12-10T17:59:02+08:00")
    first = write(client, car, later).json()
    assert first["latest_parking"]["report_id"] == later["report_id"]
    same_instant = {**later, "captured_at": "2026-12-10T09:59:02.000000000Z"}
    assert write(client, car, same_instant).json()["outcome"] == "duplicate"
    assert write(client, car, {**later, "note": "changed"}).status_code == 409
    for older in (earlier, report(2)):
        result = write(client, car, older).json()
        assert result == {**first, "outcome": "stale"}


def test_concurrent_updates_keep_newest(service):
    _, car, client = service
    submissions = [report(second) for second in (5, 2, 14, 3, 9)]
    with ThreadPoolExecutor(max_workers=5) as executor:
        codes = list(
            executor.map(lambda body: write(client, car, body).status_code, submissions)
        )
    assert codes == [200] * 5
    winner = client.get(f"{BASE}/{car.vehicle_id}").json()["latest_parking"]
    assert winner["report_id"] == submissions[2]["report_id"]


@pytest.mark.parametrize(
    "changes",
    [
        {"latitude": 91},
        {"longitude": -181},
        {"latitude": "NaN"},
        {"latitude": True},
        {"captured_at": "2026-12-10T09:59:00"},
        {"captured_at": "2026-12-10 09:59:00Z"},
        {"captured_at": "2026-12-10T09:59:00+08:60"},
        {"captured_at": "2026-12-10T10:05:00.000001Z"},
        {"captured_at": 1796896740},
        {"note": "a" * 201},
    ],
)
def test_rejects_invalid_reports(service, changes):
    _, car, client = service
    assert write(client, car, report(**changes)).status_code == 422
    assert client.get(f"{BASE}/{car.vehicle_id}").json()["latest_parking"] is None


def test_unreadable_database_fails_health_check(service, tmp_path):
    _, _, client = service
    (tmp_path / "parking.sqlite3").write_bytes(b"invalid database")
    assert client.get("/healthz").status_code == 503
