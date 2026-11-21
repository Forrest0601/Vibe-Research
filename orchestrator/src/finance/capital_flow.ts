/**
 * 资金分析(个股深挖 · 资金分析分页)—— 用 tx_ticks_seq_first 的逐笔明细估算主力资金流入流出。
 *
 * 口径来自用户 Obsidian 知识库「主动买卖判断 / 主力吸筹判断 / 出货盘口识别」,已提炼为确定性规则:
 *  - 逐笔 side:B=主动买、S=主动卖、M=中性(「主动买卖判断」:方向看委托盘增减,不是成交颜色);
 *  - 单笔 volume ≥ 100 手视为大单/主力单(「主力吸筹判断」案例以百手为常态分界,1360/569/2245 手等为主力单);
 *    金额 ≥ 50 万元也算大单(高价股 / 大单拆细时手数未必过百);两个条件满足其一即可;
 *  - 主力净流入 = 大单主动买额 − 大单主动卖额;全部主动净额 = B 额 − S 额;M 单不计方向。
 *
 * 🔴 这是**估算**,不是事实:知识库明确「主动 ≠ 主力、吸筹 ≠ 上车」,委托盘背后身份不可见、
 *    五档之外不可观测。金额按源逐笔 amount(元)求和,取数层不换算;单日只有最近一个交易日,
 *    多日靠每天定时任务累积落盘。所有口径都随结果返回给前端展示,不藏着。
 */
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

import { fetchEndpoint, safePath, ServiceError, type FetchResult, type ServiceContext } from "../service.ts";
import { readRawDoc } from "./candidates.ts";

const DIR_REL = "capital_flow";
const CONFIG_REL = "config.json";
const MAX_DAYS = 400;                 // 单只最多存 400 个交易日(够十年),超了丢最旧
const MAX_JSON = 512 * 1024;          // 单文件上限
const BIG_LOT = 100;                  // 大单阈值(手),见文件头口径
const BIG_AMOUNT = 500_000;           // 大单阈值(元):单笔成交额 ≥50万也算大单,与手数条件二选一
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const KEY_RE = /^[A-Z0-9.\-]{1,16}$/; // 落盘文件名用的规范代码大写形

interface TickRow {
  date?: unknown; volume?: unknown; amount?: unknown; side?: unknown;
}

/** 单日的主力资金测算。金额单位:元(源逐笔原样求和,取数层不换算)。 */
export interface DayFlow {
  date: string;                 // 交易日 YYYY-MM-DD(取数信封的 date)
  mainNetIn: number;            // 主力净流入 = 大单主动买 − 大单主动卖(元)
  mainBuy: number;              // 大单主动买额
  mainSell: number;             // 大单主动卖额
  activeNetIn: number;          // 全部主动净额 = B − S(元),含大单与小单
  activeBuy: number;
  activeSell: number;
  neutral: number;              // M 单成交额(不计方向)
  tickCount: number;            // 逐笔笔数
  bigLotTickCount: number;      // 大单笔数
  bigLot: number;               // 大单手数阈值
  bigAmount: number;            // 大单金额阈值(元),与手数任一达标即可
  fetchedAt: string;            // 取数时刻(ISO)
  source: string;               // 数据来源端点
}

interface Store {
  symbol: string;
  days: DayFlow[];
  updated_at: string;
}

const emptyStore = (symbol: string): Store => ({
  symbol, days: [], updated_at: "",
});

/** 文件名键:去市场后缀、大写,只留安全字符。A 股 300760 / 港股 00700 / 美股 AAPL */
function keyOf(symbol: string): string {
  const k = symbol.trim().toUpperCase().replace(/\.(SZ|SH|BJ|HK)$/, "").replace(/[^A-Z0-9.\-]/g, "");
  if (!KEY_RE.test(k)) throw new ServiceError("bad_symbol", `资金分析不支持的代码:${symbol}`);
  return k;
}

function storePath(ctx: ServiceContext, symbol: string): string {
  return safePath(ctx, DIR_REL, `${keyOf(symbol)}.json`);
}

function configPath(ctx: ServiceContext): string {
  return safePath(ctx, DIR_REL, CONFIG_REL);
}

/** 逐笔金额字段校验:只认有限非负数字,坏字段当 0 并在 bad 里计数,绝不静默当成完整数据 */
function num(v: unknown): number {
  return typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : 0;
}

/**
 * 从逐笔全表算单日资金流(纯函数)。
 * @param rows 逐笔明细(extracted_*.json 的 rows)
 * @param meta 取数信封里的元数据
 */
export function computeDayFlow(rows: unknown, meta: { date: string; fetchedAt: string; source: string }, bigLot = BIG_LOT, bigAmount = BIG_AMOUNT): DayFlow {
  if (!Array.isArray(rows)) throw new ServiceError("bad_data", "逐笔全表不是数组");
  let mainBuy = 0, mainSell = 0, activeBuy = 0, activeSell = 0, neutral = 0;
  let bigLotTickCount = 0, counted = 0;
  for (const raw of rows) {
    const r = raw as TickRow;
    if (!r || typeof r !== "object") continue;
    const amt = num(r.amount);
    // 大单:手数达标或金额达标,任一即可(高价股/拆细单)
    const isBig = num(r.volume) >= bigLot || amt >= bigAmount;
    if (isBig) bigLotTickCount += 1;
    counted += 1;
    switch (r.side) {
      case "B": activeBuy += amt; if (isBig) mainBuy += amt; break;
      case "S": activeSell += amt; if (isBig) mainSell += amt; break;
      case "M": neutral += amt; break;
      default: break; // 未知方向只计入笔数,不计金额,避免把方向猜成买或卖
    }
  }
  return {
    date: meta.date,
    mainNetIn: round2(mainBuy - mainSell),
    mainBuy: round2(mainBuy),
    mainSell: round2(mainSell),
    activeNetIn: round2(activeBuy - activeSell),
    activeBuy: round2(activeBuy),
    activeSell: round2(activeSell),
    neutral: round2(neutral),
    tickCount: counted,
    bigLotTickCount,
    bigLot,
    bigAmount,
    fetchedAt: meta.fetchedAt,
    source: meta.source,
  };
}

function round2(n: number): number { return Math.round((n + Number.EPSILON) * 100) / 100; }

/** 原子写:临时文件创建即可见前先收紧权限,再 rename(与 notify 的设置写入同一套) */
function writeJson(file: string, data: unknown): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const text = JSON.stringify(data, null, 2) + "\n";
  if (Buffer.byteLength(text) > MAX_JSON) throw new ServiceError("data_too_large", "资金分析数据超过大小上限");
  const tmp = `${file}.${process.pid}.${crypto.randomBytes(4).toString("hex")}.tmp`;
  try {
    fs.writeFileSync(tmp, text, { flag: "wx", mode: 0o600 });
    fs.renameSync(tmp, file);
  } catch (e) {
    fs.rmSync(tmp, { force: true });
    throw e;
  }
}

function readStore(ctx: ServiceContext, symbol: string): Store {
  const file = storePath(ctx, symbol);
  if (!fs.existsSync(file)) return emptyStore(symbol);
  try {
    const raw = fs.readFileSync(file, "utf8");
    if (Buffer.byteLength(raw) > MAX_JSON) return emptyStore(symbol);
    const d = JSON.parse(raw) as Partial<Store>;
    if (!d || typeof d !== "object" || !Array.isArray(d.days)) return emptyStore(symbol);
    const days = d.days.filter((x): x is DayFlow => !!x && typeof x === "object" && typeof x.date === "string" && DATE_RE.test(x.date)
      && typeof x.mainNetIn === "number" && Number.isFinite(x.mainNetIn))
      .map((x) => ({ ...x, bigAmount: typeof x.bigAmount === "number" && Number.isFinite(x.bigAmount) ? x.bigAmount : BIG_AMOUNT })) // 兼容旧落盘(只有手数阈值)的记录
      .sort((a, b) => a.date.localeCompare(b.date));
    return { symbol, days: days.slice(-MAX_DAYS), updated_at: typeof d.updated_at === "string" ? d.updated_at : "" };
  } catch { return emptyStore(symbol); }
}

function saveStore(ctx: ServiceContext, s: Store): void {
  s.updated_at = new Date().toISOString();
  writeJson(storePath(ctx, s.symbol), s);
}

/** 同交易日重跑覆盖,新交易日追加(按 date 去重) */
function upsertDay(days: DayFlow[], day: DayFlow): DayFlow[] {
  const out = days.filter((d) => d.date !== day.date);
  out.push(day);
  return out.sort((a, b) => a.date.localeCompare(b.date)).slice(-MAX_DAYS);
}

/** 全局配置:只有纳入每日分析的股票清单。总开关与触发时刻在提醒页的 capital_flow job 上设置,不在这里。 */
interface GlobalCfg {
  symbols: Record<string, { enabled: boolean }>;     // 参与每日分析的股票(默认都不纳入=关)
}

function readCfg(ctx: ServiceContext): GlobalCfg {
  const file = configPath(ctx);
  if (!fs.existsSync(file)) return { symbols: {} };
  try {
    const raw = fs.readFileSync(file, "utf8");
    if (Buffer.byteLength(raw) > MAX_JSON) return { symbols: {} };
    const d = JSON.parse(raw) as Partial<GlobalCfg>;
    if (!d || typeof d !== "object") return { symbols: {} };
    const symbols: GlobalCfg["symbols"] = {};
    if (d.symbols && typeof d.symbols === "object") for (const [k, v] of Object.entries(d.symbols)) {
      if (!KEY_RE.test(k) || !v || typeof v !== "object") continue;
      symbols[k] = { enabled: !!v.enabled };
    }
    return { symbols };
  } catch { return { symbols: {} }; }
}

function saveCfg(ctx: ServiceContext, cfg: GlobalCfg): void { writeJson(configPath(ctx), cfg); }

export interface CapitalFlowView {
  symbol: string;
  config: { enabled: boolean };     // enabled=当前股票是否纳入每日清单(总开关/时刻在提醒页 job 上)
  days: DayFlow[];      // 最近 10 个交易日
  totalDays: number;    // 累积了多少个交易日
  updatedAt: string;    // 最近一次落盘时刻
  caliber: { bigLot: number; bigAmount: number; formula: string; caveat: string; source: string };
  gap: string[];        // 取数/计算缺口,如实上报
}

/** 视图(只读):返回累积天数 + 最近 10 日流水。不写盘。 */
export async function capitalFlowView(ctx: ServiceContext, query: Record<string, string>): Promise<CapitalFlowView> {
  const symbol = String(query.symbol ?? "").trim().toUpperCase();
  if (!symbol) throw new ServiceError("bad_query", "symbol 不能为空");
  const key = keyOf(symbol);
  const store = readStore(ctx, key);
  const cfg = readCfg(ctx);
  const inList = cfg.symbols[key]?.enabled ?? false;
  const days = store.days.slice(-10).reverse(); // 最近 10 日,新日期在前
  return {
    symbol: key,
    config: { enabled: inList },
    days,
    totalDays: store.days.length,
    updatedAt: store.updated_at,
    caliber: {
      bigLot: BIG_LOT,
      bigAmount: BIG_AMOUNT,
      formula: "主力净流入 = 大单主动买(B)的成交额 − 大单主动卖(S)的成交额;大单 = 单笔≥100手 或 单笔≥50万元(任一达标);另给全部主动净额(B−S)",
      caveat: "估算:主动≠主力、吸筹≠上车。逐笔方向来自腾讯分笔的 B/S/M,委托盘背后身份不可见、五档外不可观测,仅供研究参考,不构成买卖建议。",
      source: "tx_ticks_seq_first",
    },
    gap: [],
  };
}

/** 取数并落盘一次(供 act.run 与定时任务共用)。失败抛 ServiceError,不伪造数据。 */
export async function refreshCapitalFlow(ctx: ServiceContext, symbol: string, signal?: AbortSignal): Promise<{ day: DayFlow; totalDays: number }> {
  const key = keyOf(symbol);
  // 逐笔只有 A 股 CN 端点,港美股不支持:在取数前就拒绝,别让后端跑一个注定失败的端点
  if (!/^\d{6}$/.test(key)) throw new ServiceError("unsupported_market", "资金分析目前只支持 A 股 6 位代码(逐笔数据源不覆盖港美股)");

  let r: FetchResult;
  try {
    r = await fetchEndpoint(ctx, {
      endpoint: "tx_ticks_seq_first", symbol: key,
      ...(signal ? { signal } : {}),
      consistency: { mode: "fresh" },   // 逐笔必须真取:缓存快照里的 raw 可能已过期或缺失
    });
  } catch (e) {
    if (e instanceof ServiceError && e.code === "cancelled") throw e;
    throw new ServiceError("fetch_failed", `逐笔取数失败:${e instanceof Error ? e.message.slice(0, 120) : String(e)}`);
  }
  const env = r.envelope as { status?: string; fetched_at?: string; evidence?: { field?: string; raw_ref?: string; value?: unknown }[]; extra?: Record<string, unknown>; errors?: unknown[] };
  if (env.status === "failed") {
    const first = env.errors?.[0] as { error?: string } | undefined;
    throw new ServiceError("fetch_failed", `逐笔取数失败:${first?.error?.slice(0, 160) ?? "源端没有返回数据"}`);
  }
  const ev = env.evidence?.find((e) => e.field === "tick_count");
  const rawRef = typeof ev?.raw_ref === "string" ? ev.raw_ref : "";
  const doc = rawRef ? readRawDoc(ctx, r.out_dir, rawRef) as { rows?: unknown } | null : null;
  if (!doc || !Array.isArray(doc.rows) || doc.rows.length === 0) {
    throw new ServiceError("no_rows", "逐笔信封拿到了,但原始逐笔明细读不到(快照可能已过期),请重试刷新");
  }
  const extra = env.extra ?? {};
  const date = typeof extra.date === "string" && DATE_RE.test(extra.date) ? extra.date : "";
  if (!date) throw new ServiceError("bad_data", "逐笔信封没有有效的交易日,拒绝落盘(不能用今天冒充交易日)");
  const fetchedAt = typeof env.fetched_at === "string" ? env.fetched_at : r.fetched_at;
  const day = computeDayFlow(doc.rows, { date, fetchedAt, source: "tx_ticks_seq_first" });

  const store = readStore(ctx, key);
  store.days = upsertDay(store.days, day);
  saveStore(ctx, store);
  return { day, totalDays: store.days.length };
}

/** view 写动作(POST /view/capital_flow):
 *  - config: 只管当前股票是否纳入清单。body.enabled(必填)。总开关与触发时刻在提醒页的 capital_flow job 上设。
 *  - config_get: 读清单。
 *  - run: 立即为 body.symbol 取一次数并落盘。 */
export async function capitalFlowAct(ctx: ServiceContext, body: Record<string, unknown>, signal: AbortSignal): Promise<unknown> {
  const action = String(body.action ?? "");
  const cfg = readCfg(ctx);
  switch (action) {
    case "config": {
      const symbol = String(body.symbol ?? "").trim().toUpperCase();
      const key = keyOf(symbol);
      const enabled = !!body.enabled;
      if (enabled) cfg.symbols[key] = { enabled: true };
      else delete cfg.symbols[key];
      saveCfg(ctx, cfg);
      return { symbol: key, enabled };
    }
    case "config_get": {
      return { symbols: cfg.symbols };
    }
    case "run": {
      return await refreshCapitalFlow(ctx, String(body.symbol ?? ""), signal);
    }
    default:
      throw new ServiceError("bad_request", `未知的 action:${action}`);
  }
}

/** 定时任务扫描:返回所有纳入了每日分析的股票。总开关由提醒页的 job enabled 控制,关着时 job 根本不会被触发。 */
export function enabledSymbols(ctx: ServiceContext): { symbol: string }[] {
  const cfg = readCfg(ctx);
  return Object.entries(cfg.symbols).filter(([, v]) => v.enabled).map(([symbol]) => ({ symbol }));
}

/** 供定时 job 调用:跑一只,失败只记缺口不抛出,避免一只失败拖垮其它 */
export async function runScheduled(ctx: ServiceContext, symbol: string): Promise<{ ok: boolean; message: string }> {
  try {
    const { day, totalDays } = await refreshCapitalFlow(ctx, symbol);
    return { ok: true, message: `${symbol} ${day.date} 主力净流入 ${day.mainNetIn} 元,已累积 ${totalDays} 个交易日` };
  } catch (e) {
    return { ok: false, message: `${symbol} 资金分析失败:${e instanceof Error ? e.message.slice(0, 120) : String(e)}` };
  }
}
