import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

import "../src/finance/register_tasks.ts";
import type { ServiceContext } from "../src/service.ts";
import {
  computeDayFlow, capitalFlowView, capitalFlowAct, enabledSymbols,
} from "../src/finance/capital_flow.ts";

const signal = new AbortController().signal;

function ctx(): ServiceContext {
  const repo = path.resolve(import.meta.dirname, "..", "..");
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "vr-capital-"));
  return { repoRoot: repo, dataRoot: path.join(root, ".local"), python: "python3", node: process.execPath };
}

const tick = (over: Record<string, unknown> = {}) => ({
  date: "2026-11-20", time: "10:00:00", seq: 1, price: 10, change: 0,
  volume: 10, amount: 1000, side: "B", ...over,
});

test("computeDayFlow:主动买卖分方向、大单≈主力、中性单不计方向", () => {
  const rows = [
    tick({ volume: 200, amount: 20000, side: "B" }),  // 手数达标的大单主动买
    tick({ volume: 150, amount: 15000, side: "S" }),  // 手数达标的大单主动卖
    tick({ volume: 50, amount: 5000, side: "B" }),    // 小单主动买
    tick({ volume: 30, amount: 3000, side: "M" }),    // 中性
    tick({ volume: 300, amount: 99999, side: "X" }),  // 未知方向:只计笔数,不计金额
  ];
  const d = computeDayFlow(rows, { date: "2026-11-20", fetchedAt: "t", source: "tx" });
  assert.equal(d.mainBuy, 20000);
  assert.equal(d.mainSell, 15000);
  assert.equal(d.mainNetIn, 5000);           // 大单买 - 大单卖
  assert.equal(d.activeBuy, 25000);          // 含小单
  assert.equal(d.activeSell, 15000);
  assert.equal(d.activeNetIn, 10000);
  assert.equal(d.neutral, 3000);
  assert.equal(d.tickCount, 5);
  assert.equal(d.bigLotTickCount, 3);        // 200/150/300 手三笔大单
  assert.equal(d.bigLot, 100);
  assert.equal(d.bigAmount, 500000);
});

test("computeDayFlow:金额≥50万也算大单(手数不足百手的高价股/拆细单)", () => {
  const rows = [
    tick({ volume: 12, amount: 600000, side: "B" }),  // 手数不足但金额60万 → 大单买
    tick({ volume: 8, amount: 500000, side: "S" }),   // 正好50万 → 大单卖(阈值含等于)
    tick({ volume: 10, amount: 499999, side: "B" }),  // 49.99万 → 小单买
  ];
  const d = computeDayFlow(rows, { date: "2026-11-20", fetchedAt: "t", source: "tx" });
  assert.equal(d.bigLotTickCount, 2);        // 60万、50万两笔
  assert.equal(d.mainBuy, 600000);
  assert.equal(d.mainSell, 500000);
  assert.equal(d.mainNetIn, 100000);
  assert.equal(d.activeBuy, 600000 + 499999); // 全部主动仍含那笔小单
});

test("computeDayFlow:金额坏字段当 0、不静默当完整;空表不报错", () => {
  const d = computeDayFlow([
    tick({ volume: 200, amount: "oops" }),
    tick({ volume: 200, amount: -1 }),
    tick({ volume: 200, amount: 5000, side: "B" }),
  ], { date: "2026-11-20", fetchedAt: "t", source: "tx" });
  assert.equal(d.mainNetIn, 5000);
  assert.equal(d.mainBuy, 5000);
  const empty = computeDayFlow([], { date: "2026-11-20", fetchedAt: "t", source: "tx" });
  assert.equal(empty.tickCount, 0);
  assert.equal(empty.mainNetIn, 0);
});

test("config:纳入 / 移出清单;默认关,开关只管这一只", async () => {
  const c = ctx();
  // 没配置过 → 默认关,清单为空
  assert.deepEqual(enabledSymbols(c), []);
  const before = await capitalFlowView(c, { symbol: "300760" }) as { config: Record<string, unknown> };
  assert.equal(before.config.enabled, false);
  assert.deepEqual(Object.keys(before.config), ["enabled"]); // 不再回传 at / globalEnabled

  await capitalFlowAct(c, { action: "config", symbol: "300760", enabled: true }, signal);
  assert.deepEqual(enabledSymbols(c), [{ symbol: "300760" }]);
  const view = await capitalFlowView(c, { symbol: "300760" }) as { config: Record<string, unknown> };
  assert.equal(view.config.enabled, true);

  await capitalFlowAct(c, { action: "config", symbol: "300760", enabled: false }, signal);
  assert.deepEqual(enabledSymbols(c), []);
});

test("没有落盘数据时 view 返回空清单与累积 0,不伪造", async () => {
  const c = ctx();
  const v = await capitalFlowView(c, { symbol: "300760" }) as { days: unknown[]; totalDays: number };
  assert.deepEqual(v.days, []);
  assert.equal(v.totalDays, 0);
});

test("港美股直接拒绝(逐笔端点不覆盖),不跑注定失败的取数", async () => {
  const c = ctx();
  await assert.rejects(
    capitalFlowAct(c, { action: "run", symbol: "AAPL" }, signal),
    /只支持 A 股/,
  );
});
