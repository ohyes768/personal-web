"""Auction ingestion and durable association stay within the same district."""

import threading

import pytest

from src.services import auction_fetcher, auction_history, directory_collection
from src.services.auction_refresh import collect_auctions
from src.services.auction_store import read_store
from src.services.community_directory import prepare_directory
from src.services.directory_policy import KEY, VERSION
from src.services.directory_workflow import auction_tasks, decide_auction

HOME = {
    "community_name": "金色花园",
    "community_id": "xs",
    "district": "萧山",
    "coordinate_system": "gcj02",
    "longitude": 120.265,
    "latitude": 30.168,
}
OTHER = {"community_name": "金色花园", "community_id": "bj", "district": "滨江"}
POINT = {"coordinate_system": "gcj02", "longitude": 120.265, "latitude": 30.168}
YINGFENG_POINT = {"coordinate_system": "gcj02", "longitude": 120.246, "latitude": 30.238}
YINGFENG_HOME = {**HOME, "community_id": "yf", **YINGFENG_POINT}
OUTSIDE = {"coordinate_system": "gcj02", "longitude": 120.28, "latitude": 30.245}


def detail(**kwargs):
    return {
        "auction_id": "1",
        "object_id": "10",
        "area_code": 330109,
        "second_class": "residence",
        "object_title": "萧山区金色花园1幢",
        "object_address": "萧山区北干街道金城路1号",
        "cell_name": "金色花园",
        "auction_status": "done",
        **kwargs,
    }


def test_auction_bounds_and_same_name():
    normalize = auction_fetcher.normalize_auction
    assert normalize(detail(), [OTHER]) is None
    assert normalize(detail(), [OTHER, HOME])["community_id"] == "xs"
    assert normalize(detail(**POINT), [])["district"] == "萧山区"
    assert normalize(detail(**OUTSIDE), [HOME]) is None
    assert normalize(detail(object_address="萧山区宁围街道金城路1号"), [HOME]) is None
    assert normalize(detail(object_address="滨江区金城路1号"), [HOME]) is None
    assert normalize(detail(), [{**HOME, "admission_state": "excluded"}]) is None
    assert normalize(detail(), [HOME, {**HOME, "community_id": "other"}]) is None


def test_yingfeng_point_allows_legacy_ningwei_address_only():
    normalize = auction_fetcher.normalize_auction
    legacy = detail(object_address="萧山区宁围街道市心北路1号", **YINGFENG_POINT)
    unmatched = normalize(legacy, [])
    assert unmatched is not None and unmatched["district"] == "萧山区"
    matched = normalize(legacy, [YINGFENG_HOME])
    assert matched is not None and matched["community_id"] == "yf"
    # Without a verified 盈丰 point, a 宁围 address cannot match an 盈丰 home.
    assert normalize(detail(object_address="萧山区宁围街道市心北路1号"), [YINGFENG_HOME]) is None
    # Other out-of-scope streets remain rejected even when the point is in 盈丰.
    assert normalize(detail(object_address="萧山区蜀山街道市心北路1号", **YINGFENG_POINT), [YINGFENG_HOME]) is None
    # A 宁围 address with a point in another covered street (北干) remains rejected.
    assert normalize(detail(object_address="萧山区宁围街道金城路1号", **POINT), [HOME]) is None


def test_detail_exposes_the_upstream_point_as_gcj02():
    # The upstream detail only carries location_xy "lng,lat"; without it every
    # Xiaoshan row would need a uniquely named home and the rest would be lost.
    class Session:
        def __init__(self, location): self.location = location
        def get(self, *args, **kwargs):
            session = self

            class Response:
                def raise_for_status(self): pass
                def json(self): return {'status': 200, 'data': {'auction_id': 1, 'location_xy': session.location}}
            return Response()
        def close(self): pass

    def client(location):
        return auction_fetcher.AuctionClient(session=Session(location), attempts=1)

    assert {k: v for k, v in client('120.265,30.168').detail('1').items() if k in POINT} == POINT
    for missing in ('', None, '120.265', 'x,y', '0,0'):
        assert 'longitude' not in client(missing).detail('1')


def test_history_without_registry_filters_legacy_mappings(tmp_path, monkeypatch):
    monkeypatch.setattr(auction_history, "MAPPING_PATH", tmp_path / "mapping.json")
    row = auction_fetcher.normalize_auction(detail(), [HOME])
    mapped = auction_history.associate_records([row], [HOME, OTHER], {})
    assert [(r["community_id"], r["coverage_street"]) for r in mapped] == [
        ("xs", "北干")
    ]
    wrong = {("laipai", "asset_id", "10"): "bj"}
    assert not auction_history.associate_records([row], [HOME, OTHER], wrong)
    assert not auction_history.associate_records([row], [{**HOME, **OUTSIDE}], {})


class Client:
    def list_page(self, page):
        return {
            "count": 2,
            "list": [{"auction_id": aid, "area_code": 330109} for aid in ("1", "2")],
        }

    def detail(self, aid):
        return detail(auction_id=aid, **({} if aid == "1" else OUTSIDE))

    def close(self):
        pass


def test_directory_discovery_preserves_district(monkeypatch):
    monkeypatch.setattr(auction_fetcher, "AuctionClient", Client)
    monkeypatch.setattr(directory_collection, "pause", lambda cancel: None)
    (source,) = directory_collection.laipai_names(
        threading.Event(), lambda *_: False, communities=[HOME]
    )
    assert source["district"] == "萧山" and source["auction_ids"] == ["1"]


def test_refresh_and_manual_binding_recheck_admission_and_district(
    tmp_path, monkeypatch
):
    path = tmp_path / "auction_records.json"
    monkeypatch.setattr(auction_history, "MAPPING_PATH", tmp_path / "mapping.json")
    registry = prepare_directory(tmp_path)
    for home in [
        HOME,
        OTHER,
        {**HOME, **OUTSIDE, "community_id": "outside", "community_name": "区外花园"},
    ]:
        row = dict(home)
        name = row.pop("community_name")
        master = registry.create(name, address=home["district"] + "区测试路1号", **row)
        src = registry.ingest(
            {
                "source": "tmsf",
                "source_id": master["community_id"],
                "name": name,
                "district": master["district"],
                "address": master["address"],
                "property_type": "住宅",
                "market_state": "second_hand",
                "listing_count": 4,
            }
        )
        registry.associate(src["id"], master["community_id"])
    with registry.db() as db:
        db.execute("INSERT OR REPLACE INTO meta VALUES (?,?)", (KEY, VERSION))
    res = collect_auctions(
        path, client=Client(), communities=registry.communities(), delay=0
    )
    assert res["saved"] == 1
    (row,) = read_store(path)["records"]
    assert row["district"] == "萧山区"
    (task,) = auction_tasks(registry, tmp_path)
    assert [c["community_id"] for c in task["candidates"]] == ["xs"]
    for target in ["bj", "outside"]:
        with pytest.raises(ValueError):
            decide_auction(
                registry,
                tmp_path,
                task["id"],
                revision=task["revision"],
                action="bind",
                community_id=target,
            )
    decide_auction(
        registry,
        tmp_path,
        task["id"],
        revision=task["revision"],
        action="bind",
        community_id="xs",
    )
    mappings = auction_history.load_mappings(
        auction_history.MAPPING_PATH, registry.communities()
    )
    (resolved,) = auction_history.associate_records(
        [row], registry.communities(), mappings
    )
    assert resolved["community_id"] == "xs" and resolved["coverage_street"] == "北干"
