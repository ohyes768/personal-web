import json

from fastapi.testclient import TestClient


def test_add_and_reprint(tmp_path, monkeypatch, capsys):
    from parking.app import create_app
    from parking.manage import main

    monkeypatch.setenv("PARKING_DATA_DIR", str(tmp_path / "data"))
    output = tmp_path / "vehicle.png"
    assert main(["add", "--name", "家用车", "--qr", str(output)]) == 0
    vehicle_id = json.loads(capsys.readouterr().out)["vehicle_id"]
    downloaded = tmp_path / "reprint.png"
    assert main(["qr", "--vehicle-id", vehicle_id, "--out", str(downloaded)]) == 0
    assert output.read_bytes().startswith(b"\x89PNG\r\n\x1a\n")
    assert downloaded.read_bytes() == output.read_bytes()
    response = TestClient(create_app(tmp_path / "data")).get("/api/parking/v1/vehicles")
    assert response.json()["vehicles"][0]["vehicle_id"] == vehicle_id


def test_print_failure_keeps_id_for_reprint(tmp_path, monkeypatch, capsys):
    from parking import manage

    monkeypatch.setenv("PARKING_DATA_DIR", str(tmp_path / "data"))
    output = tmp_path / "vehicle.png"
    save_qr = manage.save_qr

    def failed_save(vehicle_id, path):
        raise OSError("disk write failed")

    with monkeypatch.context() as patches:
        patches.setattr(manage, "save_qr", failed_save)
        assert manage.main(["add", "--name", "家用车", "--qr", str(output)]) == 1
    captured = capsys.readouterr()
    vehicle_id = json.loads(captured.out)["vehicle_id"]
    assert "disk write failed" in captured.err
    assert manage.save_qr is save_qr
    assert manage.main(["qr", "--vehicle-id", vehicle_id, "--out", str(output)]) == 0
    assert output.is_file()
