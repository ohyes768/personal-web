"""Auction area evidence. History without a district predates Xiaoshan support."""

import re

from src.core.boundary import XIAOSHAN_BORDER_BOUNDARIES, xiaoshan_street
from src.core.coverage import street_address_matches

DISTRICTS = {"330108": "滨江", "330109": "萧山"}
_AREAS = re.compile(r"(上城|拱墅|西湖|滨江|萧山|余杭|临平|钱塘|富阳|临安)区")


def district_of(row):
    return (row.get("district") or "滨江").strip().removesuffix("区")


def point_street(row):
    if row.get("coordinate_conflict") or row.get("coordinate_system") != "gcj02":
        return None
    return xiaoshan_street(row.get("longitude"), row.get("latitude"))


def home_street(home):
    if home.get("admission_state", "admitted") != "admitted" or home.get(
        "coordinate_conflict"
    ):
        return None
    # The directory projection also considers the separate historical coordinate file.
    if (
        home.get("admission_state") == "admitted"
        and home.get("coverage_street") in XIAOSHAN_BORDER_BOUNDARIES
    ):
        return home["coverage_street"]
    return point_street(home)


def fits(row, home=None):
    """An explicit conflicting district, street or GCJ-02 point always wins over a name."""
    district = district_of(row)
    if district not in DISTRICTS.values() or (
        home is not None and district_of(home) != district
    ):
        return False
    address = row.get("address") or ""
    if any(area != district for area in _AREAS.findall(address)):
        return False
    if district == "滨江":
        return True
    point = point_street(row)
    if row.get("coordinate_system") == "gcj02" and not point:
        return False
    street = point
    if home is not None:
        target = home_street(home)
        if not target or (point and target != point):
            return False
        street = target
    return bool(street) and street_address_matches(address, street, point_street=point)


def targets(registry, communities):
    """Keep existing Binjiang matching. XS needs current admission and verified location."""
    if not registry:
        return [c for c in communities if district_of(c) == "滨江" or home_street(c)]
    from src.services.directory_workflow import admitted

    return [c for c in communities if district_of(c) == "滨江"] + [
        c
        for c in admitted(registry, registry.path.parent)
        if district_of(c) == "萧山" and home_street(c)
    ]


def check_binding(registry, db, record, master):
    """Recompute the XS admission in the transaction that publishes the binding."""
    import json

    from src.services.community_admission import (
        _project_views,
        property_facts,
        read_coordinates,
    )
    from src.services.directory_policy import enabled

    if district_of(record) == district_of(master) == "萧山":
        cid = master["community_id"]
        members = [
            registry._source(r)
            for r in db.execute(
                "SELECT * FROM sources WHERE cid=? AND status='matched'", (cid,)
            )
        ]
        decision = db.execute(
            "SELECT payload FROM community_admission WHERE cid=?", (cid,)
        ).fetchone()
        admissions = {cid: json.loads(decision[0])} if decision else {}
        root = registry.path.parent
        (master,) = _project_views(
            registry,
            [master],
            members,
            admissions,
            enabled(db),
            property_facts(root),
            read_coordinates(root),
            (),
        )
    if not fits(record, master):
        raise ValueError("法拍与目标小区区域不一致，或目标不在已收录的萧山接壤街道内")
