import assert from "node:assert/strict";
import test from "node:test";

import { withRenderer, textOf } from "./helpers/render.ts";
import { fmtMoney, flowColor, type FlowDay } from "../src/verticals/finance/lib/capitalFlow.ts";

test("金额格式:万/亿口径与正负号", () => {
  assert.equal(fmtMoney(63808919), "+6380.89 万");
  assert.equal(fmtMoney(-120000000), "-1.20 亿");
  assert.equal(fmtMoney(500), "+500");
  assert.equal(fmtMoney(0), "0");
  assert.equal(fmtMoney(Number.NaN), "—");
});

test("净额配色:A 股红涨绿跌 —— 净流入红、净流出绿", () => {
  assert.equal(flowColor(100), "text-danger");
  assert.equal(flowColor(-100), "text-success");
  assert.equal(flowColor(0), "text-muted-foreground");
});

test("资金流水表:日期、金额、逐笔数都看得见,口径与颜色正确", async () => {
  await withRenderer(async (r) => {
    const mod = await r.load("/src/verticals/finance/components/CapitalFlowPanel.tsx");
    const days: FlowDay[] = [
      { date: "2026-11-20", mainNetIn: 63808919, mainBuy: 158174634, mainSell: 94365715,
        activeNetIn: 249705661, activeBuy: 775922380, activeSell: 526216719, neutral: 342899481,
        tickCount: 4479, bigLotTickCount: 106, bigLot: 100, bigAmount: 500000, fetchedAt: "t", source: "tx_ticks_seq_first" },
      { date: "2026-11-19", mainNetIn: -23000000, mainBuy: 5000000, mainSell: 28000000,
        activeNetIn: -30000000, activeBuy: 10000000, activeSell: 40000000, neutral: 0,
        tickCount: 3000, bigLotTickCount: 40, bigLot: 100, bigAmount: 500000, fetchedAt: "t", source: "tx_ticks_seq_first" },
    ];
    const html = r.html(mod.FlowTable, { days });
    const text = textOf(html);
    assert.match(text, /2026-11-20/);
    assert.match(text, /2026-11-19/);
    assert.match(text, /\+6380\.89 万/);
    assert.match(text, /-2300\.00 万/);
    assert.match(text, /4479/);
    // 净流入红、净流出绿:颜色类要出现在对应单元格
    assert.match(html, /text-danger[^>]*>\+6380\.89 万/);
    assert.match(html, /text-success[^>]*>-2300\.00 万/);
  });
});
