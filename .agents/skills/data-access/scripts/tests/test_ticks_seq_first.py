"""tx_ticks_seq_first:序号优先的放宽版逐笔。离线测试跨页时间回拨放行 / 序号倒退仍拒 / 证据形状。"""
from __future__ import annotations

import sys
from pathlib import Path
from types import SimpleNamespace

import pandas as pd
import pytest

SCRIPTS = Path(__file__).resolve().parents[1]
REPO = SCRIPTS.parents[3]
sys.path.insert(0, str(SCRIPTS))
from sources import _http  # noqa: E402
from sources import astock_ported as P  # noqa: E402
from sources import ticks_seq_first as T  # noqa: E402


def _tick(seq, clock, amount=1000.0):
    return {"seq": seq, "time": clock, "price": 10.0, "change": 0.0, "volume": 1,
            "amount": amount, "side": "B"}


def _patch_feed(monkeypatch, pages, amount=1000.0):
    """假行情:两次快照成交额一致(收盘态),再按 pages 给逐笔页。"""
    snap = ("2026-11-20", "153500", amount, None)
    monkeypatch.setattr(P, "_tencent_qt_snapshot", lambda symbol: snap)
    monkeypatch.setattr(P, "_tencent_tick_page", lambda symbol, page: pages.get(page))
    monkeypatch.setattr(T.time, "sleep", lambda _s: None)


def test_cross_page_time_backtrack_allowed_and_recorded(monkeypatch):
    """第 1 页末 09:40:30(seq=1)、第 2 页首 09:40:27(seq=2):时间回拨但序号连续 → 放行并记录。"""
    _patch_feed(monkeypatch, {
        0: [_tick(0, "09:40:00"), _tick(1, "09:40:30")],
        1: [_tick(2, "09:40:27"), _tick(3, "09:40:33")],
    }, amount=4000.0)
    frame = T.tencent_ticks_seq_first("300760")
    assert list(frame["seq"]) == [0, 1, 2, 3]
    assert frame.attrs["time_backtracks"] == [
        {"page": 1, "seq": 2, "time": "09:40:27", "prev_seq": 1, "prev_time": "09:40:30"}
    ]
    assert frame.attrs["missing_seq"] == []


def test_seq_backtrack_still_failed(monkeypatch):
    """序号倒退(2 → 1)仍是硬失败,不能被放宽。"""
    _patch_feed(monkeypatch, {
        0: [_tick(0, "09:40:00"), _tick(1, "09:40:30"), _tick(2, "09:40:31")],
        1: [_tick(1, "09:40:33")],  # 跨页序号从 2 倒退到 1
    }, amount=4000.0)
    with pytest.raises(RuntimeError, match="序号倒退"):
        T.tencent_ticks_seq_first("300760")


def test_gap_in_session_still_failed(monkeypatch):
    """连续竞价段缺序号仍是硬失败(防腾讯页缓存不完整)。"""
    _patch_feed(monkeypatch, {
        0: [_tick(0, "09:40:00"), _tick(3, "09:40:30")],
    }, amount=3000.0)
    with pytest.raises(RuntimeError, match="缺序号"):
        T.tencent_ticks_seq_first("300760")


def test_mapper_keeps_tx_ticks_shape_and_exposes_backtracks(tmp_path):
    frame = pd.DataFrame({
        "date": ["2026-11-20"] * 2, "code": ["sz300760"] * 2,
        "time": ["09:40:30", "09:40:27"], "seq": [1, 2],
        "price": [10.0, 10.1], "change": [0.0, 0.1], "volume": [1, 2],
        "amount": [1000.0, 2000.0], "side": ["B", "S"],
    })
    frame.attrs.update(complete=None, missing_seq=[],
                       time_backtracks=[{"page": 1, "seq": 2, "time": "09:40:27",
                                         "prev_seq": 1, "prev_time": "09:40:30"}])
    ctx = {"script": "tx_ticks_seq_first", "symbol": "300760", "market": "SZ", "source": "tencent",
           "endpoint": "tencent ticks (seq-first)", "as_of": None, "args": {},
           "ep": {"id": "tx_ticks_seq_first"}}
    with _http.capture(str(tmp_path), "tencent", "ep") as cap:
        cap.record(b"transport", "json", "https://example.invalid/t")
        ctx["raw_ref"], ctx["raws"] = cap.last_raw_ref, cap.raws
        res = T.tencent_ticks_seq_first_map(frame, ctx)
    fields = {e["field"]: e["value"] for e in res["evidence"]}
    assert fields["tick_count"] == 2 and fields["tick_last_amount"] == 2000.0  # 与 tx_ticks 同形状
    assert res["extra"]["time_backtracks"][0]["seq"] == 2
    assert "sequence-primary" in res["extra"]["validation"]
    assert res["status"] == "partial"  # 盘中/15:31 前未核对 → 同 tx_ticks 的三态


def test_registry_entry_points_to_new_module():
    reg = __import__("json").loads((REPO / "datasources" / "registry.json").read_text(encoding="utf-8"))
    ep = next(e for e in reg["endpoints"] if e["id"] == "tx_ticks_seq_first")
    assert ep["module"] == "ticks_seq_first" and ep["function"] == "tencent_ticks_seq_first"
    assert ep["mapper_module"] == "ticks_seq_first" and ep["mapper"] == "tencent_ticks_seq_first_map"
    assert ep["stages"] == {} and ep["enabled"] is True
