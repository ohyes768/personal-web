import re
import sqlite3
from collections.abc import Callable
from datetime import UTC, datetime, timedelta
from pathlib import Path
from typing import Annotated, Literal
from uuid import UUID

from fastapi import APIRouter, FastAPI, HTTPException, Request, Response
from fastapi.exceptions import RequestValidationError
from fastapi.responses import JSONResponse
from pydantic import BaseModel, Field, field_validator

from parking.store import (
    ParkingPosition,
    ParkingStore,
    Report,
    ReportConflict,
    Vehicle,
    VehicleNotFound,
    data_directory,
)

API_PREFIX = "/api/parking/v1"
RFC3339 = re.compile(
    r"[0-9]{4}-[0-9]{2}-[0-9]{2}[Tt][0-9]{2}:[0-9]{2}:[0-9]{2}"
    r"(?:\.[0-9]+)?(?:[Zz]|[+-](?:[01][0-9]|2[0-3]):[0-5][0-9])"
)


class ReportInput(BaseModel):
    report_id: UUID
    latitude: Annotated[float, Field(strict=True, ge=-90, le=90, allow_inf_nan=False)]
    longitude: Annotated[
        float, Field(strict=True, ge=-180, le=180, allow_inf_nan=False)
    ]
    captured_at: datetime
    note: Annotated[str, Field(max_length=200)] | None = None

    @field_validator("captured_at", mode="before")
    @classmethod
    def parse_capture_time(cls, value: object) -> datetime:
        if not isinstance(value, str) or not RFC3339.fullmatch(value):
            raise ValueError("Capture time must use RFC 3339 with a timezone.")
        try:
            return datetime.fromisoformat(value.upper()).astimezone(UTC)
        except (ValueError, OverflowError) as error:
            raise ValueError("Invalid capture time.") from error


class ParkingView(BaseModel):
    report_id: UUID
    latitude: float
    longitude: float
    captured_at: datetime
    received_at: datetime
    note: str | None

    @classmethod
    def from_position(cls, position: ParkingPosition) -> "ParkingView":
        report = position.report
        return cls(
            report_id=report.report_id,
            latitude=report.latitude,
            longitude=report.longitude,
            captured_at=report.captured_at,
            received_at=position.received_at,
            note=report.note,
        )


class VehicleView(BaseModel):
    vehicle_id: UUID
    display_name: str
    latest_parking: ParkingView | None

    @classmethod
    def from_vehicle(cls, vehicle: Vehicle) -> "VehicleView":
        position = vehicle.latest_parking
        return cls(
            vehicle_id=vehicle.vehicle_id,
            display_name=vehicle.display_name,
            latest_parking=ParkingView.from_position(position) if position else None,
        )


class VehiclesView(BaseModel):
    vehicles: list[VehicleView]


class SubmitView(BaseModel):
    outcome: Literal["applied", "duplicate", "stale"]
    latest_parking: ParkingView


def utc_now() -> datetime:
    return datetime.now(UTC)


def create_app(
    directory: Path | None = None, *, clock: Callable[[], datetime] = utc_now
) -> FastAPI:
    store = ParkingStore(directory if directory is not None else data_directory())
    app = FastAPI(title="Family Parking")
    router = APIRouter(prefix=API_PREFIX)

    @app.exception_handler(RequestValidationError)
    async def invalid_request(
        _request: Request, error: RequestValidationError
    ) -> JSONResponse:
        detail = [
            {"loc": item["loc"], "msg": item["msg"], "type": item["type"]}
            for item in error.errors()
        ]
        return JSONResponse({"detail": detail}, status_code=422)

    @app.get("/healthz", include_in_schema=False)
    def health() -> dict[str, str]:
        try:
            store.check()
        except sqlite3.Error as error:
            raise HTTPException(503, "Parking database unavailable.") from error
        return {"status": "ok"}

    @router.get("/vehicles")
    def vehicles(response: Response) -> VehiclesView:
        response.headers["Cache-Control"] = "no-store"
        return VehiclesView(
            vehicles=[VehicleView.from_vehicle(car) for car in store.list_vehicles()]
        )

    @router.get("/vehicles/{vehicle_id}")
    def vehicle(vehicle_id: UUID, response: Response) -> VehicleView:
        try:
            car = store.get_vehicle(vehicle_id)
        except VehicleNotFound as error:
            raise HTTPException(404, "Vehicle not found.") from error
        response.headers["Cache-Control"] = "no-store"
        return VehicleView.from_vehicle(car)

    @router.put("/vehicles/{vehicle_id}/latest-parking")
    def submit(
        vehicle_id: UUID, payload: ReportInput, response: Response
    ) -> SubmitView:
        received_at = clock()
        if payload.captured_at - received_at > timedelta(minutes=5):
            raise HTTPException(
                422, "Capture time is more than 5 minutes ahead of the server."
            )
        try:
            outcome, position = store.report_position(
                vehicle_id, Report(**payload.model_dump()), received_at
            )
        except VehicleNotFound as error:
            raise HTTPException(404, "Vehicle not found.") from error
        except ReportConflict as error:
            raise HTTPException(
                409, "Report ID was already used with different content."
            ) from error
        response.headers["Cache-Control"] = "no-store"
        return SubmitView(
            outcome=outcome, latest_parking=ParkingView.from_position(position)
        )

    app.include_router(router)
    return app
