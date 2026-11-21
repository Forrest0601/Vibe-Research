"""腾讯当日逐笔成交——「序号为主」校验的放宽版(独立于生成文件 astock_ported.py)。

为什么单独一份:`astock_ported.py` 由 `datasources/port_astock.py` 从上游 SKILL.md 生成,
文件头明确「勿手改」;而上游 `tencent_ticks` 把「序号倒退」和「时间倒退」合成一条硬校验。
腾讯跨页边界的时间戳偶有秒级回拨(实测 300760:第 2 页末 seq=209 09:40:30 → 第 3 页首
seq=210 09:40:27),非交易时段取上一交易日逐笔会稳定失败。本模块复制原函数的主流程,
**唯一差别**是把时间回拨从「判失败」改为「记录到 frame.attrs.time_backtracks」——
序号连续性仍是硬校验。

其余防御(北交所 / 指数拒绝、无成交拒绝、成交额与快照核对、盘后 complete 三态)与上游
一字未差,避免放宽时序的同时放宽了数据完整性。raw 落盘沿用 `_v39_http → _vra_rec`,
证据契约与 tx_ticks 一致。
"""
from __future__ import annotations

import time

from sources import astock_ported as P
from sources import mappers_astock as M


@P._v39_contract
def tencent_ticks_seq_first(code):
    """腾讯逐笔成交(序号优先校验)— 最近一个交易日的全部成交明细,沪深个股与 ETF。

    一行一笔:date / code / time / seq / price / change / volume(手) / amount(元) /
    side(B 主动买 · S 主动卖 · M 中性)。约 3 秒一笔的分笔,不是 Level-2 逐笔。
    与 `astock_ported.tencent_ticks` 唯一差别:跨页时间回拨只记录、不判失败。
    """
    prefix, ticker = P.get_prefix(code), P.norm_ticker(code)
    if prefix == "bj":
        raise ValueError("腾讯逐笔不支持北交所（返回空）；北交所日线见 §1.3 tdx_daily_package")
    if (prefix, ticker[:3]) in (("sh", "000"), ("sz", "399")):
        raise ValueError(f"{prefix}{ticker} 是指数，没有逐笔成交")
    symbol = prefix + ticker
    day, clock, amount_before, after_hours_before = P._tencent_qt_snapshot(symbol)
    if amount_before == 0:
        raise ValueError(f"{symbol} 在 {day} 没有成交（停牌、尚未开盘或集合竞价未撮合）")
    rows, missing, time_backtracks = [], [], []
    for page in range(P._TICK_MAX_PAGES):
        records = P._tencent_tick_page(symbol, page)
        if records is None:
            break
        for r in records:
            expected = rows[-1]["seq"] + 1 if rows else 0
            # 序号是权威判据:倒退 / 重复一律失败,与上游一致。
            if r["seq"] < expected:
                raise RuntimeError(f"腾讯逐笔 {symbol} 序号倒退（第 {page} 页 {r['seq']} < 期望 {expected}），结果不可信")
            # 唯一放宽点:时间回拨(常见于跨页边界)只记录,不判失败。
            if rows and r["time"] < rows[-1]["time"]:
                time_backtracks.append({"page": page, "seq": r["seq"], "time": r["time"],
                                        "prev_seq": rows[-1]["seq"], "prev_time": rows[-1]["time"]})
            if r["seq"] > expected:
                if r["time"] <= P._TICK_SESSION_END:
                    raise RuntimeError(f"腾讯逐笔 {symbol} 缺序号 {expected}–{r['seq'] - 1}（{r['time']} 之前，第 {page} 页），"
                                       "腾讯该页缓存不完整，稍后重试")
                missing.extend(range(expected, r["seq"]))
            rows.append(r)
        time.sleep(0.1)
    else:
        raise RuntimeError(f"腾讯逐笔 {symbol} 翻到第 {P._TICK_MAX_PAGES} 页仍未结束，格式可能已变")
    if not rows:
        if clock < "092500":
            raise ValueError(f"{symbol} 集合竞价尚未撮合（{clock}），还没有逐笔")
        raise RuntimeError(f"{symbol} 在 {day} 成交 {amount_before:.0f} 元，腾讯逐笔却为空："
                           "开盘前腾讯可能已清空上一交易日的明细，否则是接口变了")
    day_after, clock_after, amount_after, after_hours_after = P._tencent_qt_snapshot(symbol)
    if day_after != day:
        raise RuntimeError(f"取数期间交易日从 {day} 变成 {day_after}，请重试")
    session = sum(r["amount"] for r in rows if r["time"] <= P._TICK_SESSION_END)
    # 两次快照成交额相同说明取数期间没有新成交（收盘后 / 午休 / 停牌），此时连续竞价段逐笔合计应与当日成交额相符
    if amount_after == amount_before and abs(session - amount_before) > amount_before * 0.001 + 1000:
        raise RuntimeError(f"腾讯逐笔 {symbol} 连续竞价段成交额 {session:.0f} 元，与行情快照 {amount_before:.0f} 元对不上，"
                           "逐笔可能不全")
    after_hours = [r["amount"] for r in rows if r["time"] > P._TICK_SESSION_END]
    complete = None
    if missing:
        complete = False
    elif (amount_after == amount_before and after_hours_before is not None
          and after_hours_after == after_hours_before and clock >= "153100"):
        complete = abs(sum(after_hours) - after_hours_before) <= len(after_hours) + 1
    frame = P._v39_frame(rows, "tencent", f"{P.TENCENT_TICK_URL}?appn=detail&action=data&c={symbol}",
                         ["time", "seq", "price", "change", "volume", "amount", "side"])
    frame.insert(0, "date", day)
    frame.insert(1, "code", symbol)
    frame.attrs["missing_seq"] = missing
    frame.attrs["complete"] = complete
    frame.attrs["time_backtracks"] = time_backtracks
    return frame


def tencent_ticks_seq_first_map(result, ctx):
    """证据形状与 tx_ticks 完全一致;extra 里补时间回拨明细与校验口径。"""
    mapped = M.tencent_ticks_map(result, ctx)
    backtracks = (getattr(result, "attrs", {}) or {}).get("time_backtracks") or []
    extra = mapped.setdefault("extra", {})
    if backtracks:
        extra["time_backtracks"] = backtracks
        extra["validation"] = "sequence-primary:时间回拨只记录不判失败"
    return mapped
