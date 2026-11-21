/** 个股深挖「资金分析」分页(result 类型与后端 capital_flow.ts 对齐)。金额单位:元。 */

export interface FlowDay {
  date: string;              // 交易日 YYYY-MM-DD
  mainNetIn: number;         // 主力净流入(元),正=净流入(红),负=净流出(绿)
  mainBuy: number;           // 大单主动买额
  mainSell: number;          // 大单主动卖额
  activeNetIn: number;       // 全部主动净额(元)
  activeBuy: number;
  activeSell: number;
  neutral: number;           // 中性单成交额(不计方向)
  tickCount: number;
  bigLotTickCount: number;
  bigLot: number;            // 大单手数阈值
  bigAmount: number;         // 大单金额阈值(元),与手数任一达标即可
  fetchedAt: string;
  source: string;
}

export interface CapitalFlowResult {
  symbol: string;
  config: { enabled: boolean };     // 当前股票是否纳入每日清单(总开关/时刻在提醒页的 job 上)
  days: FlowDay[];           // 最近 10 个交易日,新日期在前
  totalDays: number;         // 累积了多少个交易日
  updatedAt: string;
  caliber: { bigLot: number; bigAmount: number; formula: string; caveat: string; source: string };
  gap: string[];
}

/** 元 → 万元(保留两位)。A 股习惯用万/亿显示资金额,页面统一用这个口径。 */
export function fmtMoney(yuan: number): string {
  if (!Number.isFinite(yuan)) return "—";
  const abs = Math.abs(yuan);
  const sign = yuan > 0 ? "+" : yuan < 0 ? "-" : "";
  if (abs >= 1e8) return `${sign}${(abs / 1e8).toFixed(2)} 亿`;
  if (abs >= 1e4) return `${sign}${(abs / 1e4).toFixed(2)} 万`;
  return `${sign}${abs.toFixed(0)}`;
}

/** 净额的涨跌色:A 股红涨绿跌 —— 净流入红(danger)、净流出绿(success)。 */
export function flowColor(net: number): string {
  return net > 0 ? "text-danger" : net < 0 ? "text-success" : "text-muted-foreground";
}
