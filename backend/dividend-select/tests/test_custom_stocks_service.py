"""
CustomStocksService 单元测试
覆盖：CRUD、原子持久化、前导零保留、非主板拒绝、损坏恢复、删除幂等
"""
import json
from pathlib import Path

import pytest

from src.services.custom_stocks_service import CustomStocksService


@pytest.fixture
def svc(tmp_path: Path) -> CustomStocksService:
    return CustomStocksService(file_path=tmp_path / "custom_stocks.json")


class TestAdd:
    def test_add_single_and_persist(self, svc: CustomStocksService, tmp_path: Path):
        results, data = svc.add_batch([
            {"code": "600519", "name": "贵州茅台", "exchange": "沪市主板"}
        ])
        assert results[0]["status"] == "added"
        assert data["codes"] == ["600519"]

        # 原子持久化：立即落盘
        on_disk = json.loads((tmp_path / "custom_stocks.json").read_text(encoding="utf-8"))
        assert on_disk["codes"] == ["600519"]
        assert on_disk["items"][0]["name"] == "贵州茅台"
        assert on_disk["items"][0]["added_at"]

    def test_zfill_preserves_leading_zero(self, svc: CustomStocksService):
        results, _ = svc.add_batch([{"code": "000858", "name": "五粮液"}])
        assert results[0]["status"] == "added"
        assert svc.codes() == ["000858"]
        assert svc.has("858") is True  # zfill(6) 等价查询

    def test_invalid_codes_rejected(self, svc: CustomStocksService):
        for bad in ("858", "60051a", "", "6005199", "60 05 19"):
            results, _ = svc.add_batch([{"code": bad}])
            assert results[0]["status"] == "failed", bad
        assert svc.codes() == []

    def test_non_main_board_rejected(self, svc: CustomStocksService):
        """创业板/科创板/北交所一律拒绝并给出明确原因"""
        cases = {
            "300750": "创业板",
            "301111": "创业板",
            "688981": "科创板",
            "832000": "沪深主板",
            "430047": "沪深主板",
        }
        for code, reason_part in cases.items():
            results, _ = svc.add_batch([{"code": code}])
            assert results[0]["status"] == "failed", code
            assert reason_part in results[0]["error"], code
        assert svc.codes() == []

    def test_duplicate_is_idempotent(self, svc: CustomStocksService):
        svc.add_batch([{"code": "600519"}])
        results, _ = svc.add_batch([{"code": "600519"}])
        assert results[0]["status"] == "already_exists"
        assert svc.codes() == ["600519"]

    def test_batch_dedup_within_request(self, svc: CustomStocksService):
        results, _ = svc.add_batch([{"code": "600519"}, {"code": "600519"}])
        statuses = [r["status"] for r in results]
        assert statuses.count("added") == 1
        assert svc.codes() == ["600519"]


class TestRemove:
    def test_remove_idempotent(self, svc: CustomStocksService):
        svc.add_batch([{"code": "600519"}])
        assert svc.remove("600519") is True
        assert svc.remove("600519") is False
        assert svc.codes() == []

    def test_remove_persists(self, svc: CustomStocksService, tmp_path: Path):
        svc.add_batch([{"code": "600519"}, {"code": "000858"}])
        svc.remove("600519")
        on_disk = json.loads((tmp_path / "custom_stocks.json").read_text(encoding="utf-8"))
        assert on_disk["codes"] == ["000858"]


class TestUpdateMeta:
    def test_backfill_name(self, svc: CustomStocksService):
        svc.add_batch([{"code": "600519"}])
        svc.update_meta("600519", name="贵州茅台", exchange="沪市主板")
        item = svc.item("600519")
        assert item["name"] == "贵州茅台"
        assert item["exchange"] == "沪市主板"

    def test_update_meta_missing_is_noop(self, svc: CustomStocksService):
        # 不存在不报错（静默忽略）
        svc.update_meta("999999", name="x")


class TestRecovery:
    def test_corrupt_file_backed_up_and_reinitialized(self, tmp_path: Path):
        p = tmp_path / "custom_stocks.json"
        p.write_text("not valid json", encoding="utf-8")
        svc = CustomStocksService(file_path=p)
        assert svc.codes() == []
        assert p.exists()  # 已重新初始化为合法结构
        backups = list(tmp_path.glob(".custom_stocks.json.corrupt-*"))
        assert len(backups) == 1

    def test_missing_fields_backfilled(self, tmp_path: Path):
        p = tmp_path / "custom_stocks.json"
        p.write_text(json.dumps({"version": 1}), encoding="utf-8")
        svc = CustomStocksService(file_path=p)
        assert svc.codes() == []
        assert svc.get_all()["items"] == []
