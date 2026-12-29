"""TMSF plates nominate communities. The position decides final coverage."""

import json
import threading
from types import SimpleNamespace

import pytest

from scripts import fetch_tmsf_binjiang_communities as listing
from src.services import directory_collection as collection
from src.services import tmsf_fetcher, tmsf_property_type
from src.services.collection_pipeline import KEY, RULE
from src.services.community_registry import CommunityRegistry
from src.services.directory_policy import KEY as FLOW_KEY
from src.services.directory_policy import VERSION
from src.services.directory_position import batch_targets, position_one
from src.services.directory_workflow import inventory, synchronize
from src.services.refresh import _still_collectible, collectible_plans


def test_community_list_candidates_keep_source_plate(monkeypatch):
    rows = [
        {"communityid": i, "communityname": "小区", "arearmk": area, "areaname": "北干"}
        for i, area in enumerate(
            [
                "滨江 长河",
                "萧山 钱江世纪城",
                "萧山区",
                "萧山 城厢",
                "萧山 湘湖",
                "萧山 闻堰",
                "萧山 开发区",
                "萧山 宁围",
                "萧山 义桥",
                "上城 北干",
            ]
        )
    ]
    monkeypatch.setattr(
        listing,
        "fetch_html",
        lambda *a, **k: "var data_newCommunitylist = " + json.dumps(rows),
    )
    items = listing.fetch_binjiang_communities()
    assert {c.subdistrict for c in items} == {
        "长河",
        "钱江世纪城",
        "北干",
        "城厢",
        "湘湖",
        "闻堰",
        "开发区",
        "宁围",
    }
    assert all(c.district == "萧山" for c in items if c.subdistrict != "长河")


@pytest.mark.parametrize("mode", ["all", "retry_failed", "continue"])
def test_collection_keeps_district_without_opening_all_projects(monkeypatch, mode):
    def row(sid, plate, kind="community"):
        return {
            "source": "tmsf",
            "source_id": sid,
            "source_kind": kind,
            "name": "花园" + sid,
            "district": "萧山区",
            "subdistrict": plate,
            "property_type_error": "timeout",
        }

    existing = {
        (r["source_kind"], r["source_id"]): r
        for r in [row("1", "北干"), row("2", "义桥"), row("3", "萧山科技城", "project")]
    }
    monkeypatch.setattr(
        listing,
        "fetch_binjiang_communities",
        lambda: [
            SimpleNamespace(
                community_id=sid,
                community_name=r["name"],
                community_alias="",
                district=r["district"],
                subdistrict=r["subdistrict"],
                source_url="",
            )
            for (kind, sid), r in existing.items()
            if kind == "community"
        ],
    )
    monkeypatch.setattr(collection, "pause", lambda _: None)
    monkeypatch.setattr(
        tmsf_fetcher,
        "TmsfClient",
        lambda: SimpleNamespace(close=lambda: None, fetch_text=lambda *_: ""),
    )
    monkeypatch.setattr(
        tmsf_property_type, "parse_project_index", lambda _: [{"districtname": "萧山"}]
    )
    monkeypatch.setattr(
        tmsf_property_type,
        "fetch_community_facts",
        lambda *_: {
            "property_type": "住宅",
            "address": "金城路1号",
            "listing_count": 5,
            "market_state": "second_hand",
        },
    )
    rows = list(
        collection.tmsf_names(
            threading.Event(),
            lambda *_: False,
            existing,
            retry_failed=mode != "all",
            resume=mode == "continue",
        )
    )
    assert {r["source_id"] for r in rows} == {"1"}
    assert rows[-1]["district"] == "萧山" and rows[-1]["subdistrict"] == "北干"
    assert rows[-1]["_property_type_result"] == "succeeded"


@pytest.mark.parametrize("pipeline", [True, False])
def test_location_required_for_admission_and_refresh(tmp_path, pipeline):
    store = CommunityRegistry(tmp_path / "community_registry.sqlite3")
    with store.db() as db:
        db.execute("INSERT INTO meta VALUES (?,?)", (FLOW_KEY, VERSION))
        if pipeline:
            db.execute("INSERT INTO meta VALUES (?,?)", (KEY, RULE))
    store.ingest(
        {
            "source": "tmsf",
            "source_id": "1",
            "name": "测试花园",
            "district": "萧山",
            "subdistrict": "宁围",
            "property_type": "住宅",
            "address": "萧山区金城路1号",
            "listing_count": 5,
            "market_state": "second_hand",
        }
    )
    assert synchronize(store, tmp_path) == 1
    (row,) = inventory(store, tmp_path)
    cid = row["community_id"]
    assert row["admission_state"] != "admitted" and row["coverage_street"] is None
    assert batch_targets(store)[0]["community_id"] == cid
    assert not collectible_plans(tmp_path)

    class Client:
        def search_name(self, name, district, *args, **kwargs):
            assert district == "萧山"
            return [
                {
                    "id": "p",
                    "name": name,
                    "adname": "萧山区",
                    "typecode": "120302",
                    "address": "萧山区金城路1号",
                    "location": "120.246,30.238",
                }
            ], 1

    position_one(store, tmp_path, cid, Client())
    (row,) = inventory(store, tmp_path)
    assert row["coverage_street"] == "盈丰" and row["subdistrict"] == "宁围"
    assert row["admission_state"] == "admitted"
    assert collectible_plans(tmp_path)[0]["sources"] == ["1"]
    assert _still_collectible(tmp_path, cid, "1")
    with store.db() as db:
        payload = json.loads(
            db.execute("SELECT payload FROM communities WHERE id=?", (cid,)).fetchone()[
                0
            ]
        )
        payload.update(longitude=120.28, latitude=30.245)
        db.execute(
            "UPDATE communities SET payload=? WHERE id=?", (json.dumps(payload), cid)
        )
    assert not _still_collectible(tmp_path, cid, "1")
    assert not collectible_plans(tmp_path)
    assert inventory(store, tmp_path)[0]["admission_state"] != "admitted"
    assert len(store.communities()) == 1
