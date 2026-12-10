import argparse
import json
import sqlite3
import sys
from pathlib import Path
from tempfile import NamedTemporaryFile
from uuid import UUID

import qrcode

from parking.store import ParkingStore, VehicleNotFound, data_directory


def save_qr(vehicle_id: UUID, path: Path) -> None:
    image = qrcode.make(f"family-parking:v1:{vehicle_id}")
    with NamedTemporaryFile(dir=path.parent, suffix=".png", delete=False) as handle:
        temporary = Path(handle.name)
    try:
        image.save(temporary)
        temporary.replace(path)
    finally:
        temporary.unlink(missing_ok=True)


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(
        description="Register vehicles and print their QR codes."
    )
    commands = parser.add_subparsers(dest="command", required=True)
    add = commands.add_parser("add")
    add.add_argument("--name", required=True)
    add.add_argument("--qr", required=True, type=Path)
    qr = commands.add_parser("qr")
    qr.add_argument("--vehicle-id", required=True, type=UUID)
    qr.add_argument("--out", required=True, type=Path)
    args = parser.parse_args(argv)

    path = args.qr if args.command == "add" else args.out
    try:
        # Confirm the directory can accept a temporary image before registering a vehicle.
        with NamedTemporaryFile(dir=path.parent):
            pass
        if path.is_dir():
            raise IsADirectoryError(path)
        store = ParkingStore(data_directory())
        if args.command == "add":
            vehicle = store.add_vehicle(args.name)
        else:
            vehicle = store.get_vehicle(args.vehicle_id)
        print(json.dumps({"vehicle_id": str(vehicle.vehicle_id)}))
        save_qr(vehicle.vehicle_id, path)
    except VehicleNotFound:
        print("Vehicle not found.", file=sys.stderr)
        return 1
    except (OSError, ValueError, sqlite3.Error) as error:
        print(str(error), file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
