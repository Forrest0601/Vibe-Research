/**
 * 周期指标:用长周期极端值复核「A 股是不是已经进入熊市底部区域」。
 *
 * 🔴 这里**不是预测**,也不给买卖建议:模型只给了一条触发线,本视图做的是**口径可复算的复核** ——
 *    每个指标怎么算、用的是哪一天的数据、离触发线还有多远,全部随数据一起下发到页面。
 * 🔴 取数只用登记端点,不做任何"凭印象补数":
 *    两市成交额 → `em_market_trend`(逐日 `market_amount_total` / `market_amount_sh`,元);
 *    沪市流通市值 / 成交金额 → `sse_market_overview`(上交所每日概况,沪市合计一行,亿元);
 *    深市流通市值 / 成交金额 → `szse_market_overview`(深交所市场总貌,亿元;新增端点);
 *    恒生指数收盘 → `em_southbound_flow`(港股通每个交易日都带 `hsi_close`;tx_kline 只认 A 股代码,港股走不了);
 *    上证收盘 → `tx_kline`(sh000001,detail 逐根;同时提供 A 股 250 个交易日的日历);
 *    社融存量同比 → `pboc_social_financing_stock`(官方增速,当年 + 上一年两张表);
 *    M2 余额 → `pboc_money_supply`(当年 + 上一年,同比自算,官方口径调整时与公布值有出入);
 *    存款准备金率 → `em_macro_rrr`(东财,历次调整事件);
 *    GDP 现价累计值 → `em_macro_gdp`(东财,当季同比由累计值倒推);
 *    VIX 收盘 → `fred_us_macro`(FRED 的 VIXCLS 日序列,detail 逐观测点)。
 *
 * 目前接入的七项核心指标(触发线由用户在 2026-11-11 给定,不是本产品自己推出来的):
 *   ① 全A换手率 20 日均 ≤ 0.55%(2026-12-07 按用户要求改成全A口径;官方沪深交易所合并口径优先,两融反推只作降级)
 *   ② 恒生指数 250 日乖离率 ≤ −10.6%
 *   ③ 社融存量同比 6 个月变化 ≥ +0.9 个百分点
 *   ④ 大型存款类准备金率 250 个交易日变化 ≤ −1.5 个百分点
 *   ⑤ VIX 最新收盘 ≥ 25.7(2026-12-07 按用户要求从「近 60 日最高」改成最新已公布收盘值)
 *   ⑥ M2 同比 − GDP 现价当季同比 ≥ +8.0 个百分点(2026-12-07 从累计同比改成当季同比,由累计值倒推)
 *   ⑦ 恒指/上证比值 60 日变化 ≥ +14.6 个百分点(2026-12-07 从「涨幅差」改成「比值法」)
 *
 * 🔴 全A换手率现在优先用**官方交易所口径**:沪市每日概况 + 深市市场总貌,按成交额与流通市值合并;
 *    只有官方逐日序列不足或端点缺失时,才降级到「最新官方沪深流通市值 + 两市成交额」、两融反推全A流通市值、沪市单市场 ——
 *    每一档降级都写进 formula/gaps,不把替代口径说成与原图等价。
 * 🔴 GDP当季同比仍是**替代实现口径**:登记端点没有GDP当季同比官方字段,用「累计值倒推当季」实现。
 */
import { fetchEndpoint, ServiceError, type ServiceContext } from "../service.ts";

/** 触发线(模型口径,单位见各项)。改这里就等于改模型的判定标准,别在页面里另写一份。 */
export const TURNOVER_TRIGGER = 0.55;
export const HSI_BIAS_TRIGGER = -10.6;
export const SF_YOY_TRIGGER = 0.9;
export const RRR_TRIGGER = -1.5;
export const VIX_TRIGGER = 25.7;
export const M2_GAP_TRIGGER = 8.0;
export const HSI_SH_TRIGGER = 14.6;
export const TURNOVER_WINDOW = 20;
export const HSI_MA_WINDOW = 250;
export const SF_CHANGE_WINDOW = 6;
export const RRR_WINDOW = 250;
export const VIX_WINDOW = 60;
export const REL_WINDOW = 60;

/**
 * VIX 口径切换(2026-12-07):原「近 60 日收盘最高」= 冲高为底;用户要求改成「最新已公布收盘值」。
 * 保留 VIX_WINDOW 常量只为兼容旧测试/外部引用,新实现不再用它取最高。
 */
export const VIX_USE_LATEST = true;

/** 盘中成交额还会变:缓存最多用 10 分钟(和异动接近度同一档) */
const MAX_AGE_MS = 10 * 60 * 1000;
/** 南向资金要 250 个交易日以上才能算 250 日均线,多取 150 天做缓冲(港股休市日不返回) */
const SOUTHBOUND_PAGE = 420;

export interface Point {
  date: string;
  value: number;
}

export interface CyclesMetric {
  id: "turnover20" | "hsi_bias250" | "sf_yoy_6m" | "rrr_chg_250d" | "vix_spike" | "m2_gdp_gap" | "hsi_sh_rel_60d";
  label: string;
  /** 当前值(单位见 unit) */
  value: number | null;
  unit: string;
  /** 触发线 */
  trigger: number;
  /** 触发方向:lte = 值 ≤ 触发线(跌出来的底),gte = 值 ≥ 触发线(涨/冲出来的底) */
  direction: "lte" | "gte";
  /** 值 ≤(或 ≥)触发线 */
  triggered: boolean | null;
  /** 值对应的交易日 / 观测期 */
  as_of: string | null;
  /** 指标自身序列,画线用 */
  series: Point[];
  /** 只有换手率有:逐日换手率(未平滑),用来对照 20 日均 */
  daily?: Point[];
  /** 只有恒指乖离有:最新收盘与 250 日均线(点) */
  close?: number | null;
  ma?: number | null;
  /** 辅助读数(照抄展示,不参与判定) */
  aux?: { label: string; text: string }[];
  /** 这一项怎么算的(页面照抄,不许改写成别的意思) */
  formula: string;
  source: string;
  gaps: string[];
}

export interface CyclesResult {
  metrics: CyclesMetric[];
  /** 已触发的指标数 / 能算出来的指标数 */
  triggered_count: number;
  available_count: number;
  /** none = 一项都没触发;partial = 触发了但不是全部;all = 全部触发 */
  signal: "none" | "partial" | "all";
  fetched_at: string | null;
  cached: boolean;
  generated_at: string;
  gaps: string[];
  /**
   * 读法:指标进过触发区不等于底部到了,也不等于之后不会再跌 ——
   * 这条文字由后端给,页面照抄,别只写在提示词里。
   */
  reading: string;
}

export const CYCLES_READING =
  "读法:这些是长周期极端值的复核,不是预测。指标进入触发区,历史上常出现在熊市底部附近,但触发之后指数仍可能继续下跌、"
  + "也可能长时间不触发;模型要求全部核心指标同时触发才算「底部信号」,没算出来的指标这一轮不参与判定。不构成任何买卖建议。";

const round = (v: number, digits = 2) => Math.round(v * 10 ** digits) / 10 ** digits;
const isDate = (v: unknown): v is string => typeof v === "string" && /^\d{4}-\d{2}-\d{2}$/.test(v);
const numOf = (v: unknown): number | null => (typeof v === "number" && Number.isFinite(v) ? v : null);

interface Ev { field?: unknown; value?: unknown; as_of?: unknown; period?: unknown; record_key?: unknown }
interface Env { status?: unknown; evidence?: unknown; extra?: Record<string, unknown> }

function evidenceOf(env: unknown): Ev[] {
  const evs = env && typeof env === "object" ? (env as Env).evidence : undefined;
  return Array.isArray(evs) ? (evs as Ev[]) : [];
}

/** 按 as_of 升序、同日只留第一条(源按日期倒序返回,先出现的才是最新的那条) */
export function pointsOf(evs: Ev[], field: string): Point[] {
  const by = new Map<string, number>();
  for (const e of evs) {
    if (e.field !== field) continue;
    const date = isDate(e.as_of) ? e.as_of : "";
    const v = numOf(e.value);
    if (!date || v === null) continue;
    if (!by.has(date)) by.set(date, v);
  }
  return [...by.entries()].sort((a, b) => a[0].localeCompare(b[0])).map(([date, value]) => ({ date, value }));
}

/** 简单移动平均:前 window-1 个点没有均线,不返回(不拿不足窗的均值冒充) */
export function movingAverage(points: Point[], window: number): Point[] {
  if (window < 1 || points.length < window) return [];
  const out: Point[] = [];
  let sum = 0;
  for (let i = 0; i < points.length; i++) {
    sum += points[i]!.value;
    if (i >= window) sum -= points[i - window]!.value;
    if (i >= window - 1) out.push({ date: points[i]!.date, value: sum / window });
  }
  return out;
}

/**
 * 逐日换手率 = 当日**上证指数成交额** ÷ 沪市流通市值;20 日均 = 最近 20 个交易日换手率的算术平均。
 * 分母只有一个(取最近一个交易日的沪市合计流通市值):逐日流通市值没有登记端点(上交所每日概况一次只查一天),
 * 这一项误差与市值漂移同阶,页面必须一起写出来 —— 不能把换算结果说得比它实际精确。
 */
export function turnoverSeries(amounts: Point[], floatMcap: number | null): { daily: Point[]; ma: Point[] } {
  if (floatMcap === null || !(floatMcap > 0)) return { daily: [], ma: [] };
  const daily = amounts.map((a) => ({ date: a.date, value: round((a.value / floatMcap) * 100, 4) }));
  return { daily, ma: movingAverage(daily, TURNOVER_WINDOW).map((p) => ({ ...p, value: round(p.value, 4) })) };
}

/**
 * 乖离率 = 收盘 ÷ 250 日收盘均线 − 1(按 % 记)。均线是**滚动**的:每个交易日的均线都取它自己往前 250 根,
 * 不是拿一条固定的均线去套整段历史。
 */
export function biasSeries(closes: Point[], window = HSI_MA_WINDOW): { series: Point[]; ma: Point[] } {
  const ma = movingAverage(closes, window);
  if (!ma.length) return { series: [], ma: [] };
  const start = closes.length - ma.length;
  const series = ma.map((m, i) => ({ date: m.date, value: round((closes[start + i]!.value / m.value - 1) * 100, 2) }));
  return { series, ma };
}

/** 触发判定只有一条规则:lte = 值 ≤ 触发线;gte = 值 ≥ 触发线(两类底的极端方向不同) */
export function isTriggered(value: number | null, trigger: number, direction: "lte" | "gte" = "lte"): boolean | null {
  return value === null ? null : direction === "lte" ? value <= trigger : value >= trigger;
}

const f2 = (v: number) => round(v, 2).toFixed(2);

/** 月度序列:宏观证据的 as_of 是取数日,真正的期间在 period(YYYY-MM) → 以「当月 1 日」当坐标 */
export function monthPoints(evs: Ev[], field: string): Point[] {
  const by = new Map<string, number>();
  for (const e of evs) {
    if (e.field !== field) continue;
    const p = typeof e.period === "string" ? e.period : "";
    if (!/^\d{4}-\d{2}$/.test(p)) continue;
    const v = numOf(e.value);
    if (v === null || by.has(p)) continue;
    by.set(p, v);
  }
  return [...by.entries()].sort((a, b) => a[0].localeCompare(b[0])).map(([month, value]) => ({ date: `${month}-01`, value }));
}

/** 月份平移:"2026-10" 往前 6 个月 → "2026-04"(跨年也对) */
export function monthShift(month: string, delta: number): string {
  const m = /^(\d{4})-(\d{2})$/.exec(month);
  if (!m) return month;
  const total = Number(m[1]) * 12 + (Number(m[2]) - 1) + delta;
  return `${Math.floor(total / 12)}-${String((total % 12) + 1).padStart(2, "0")}`;
}

/** 社融存量同比的 N 个月变化:同一张表口径里,本月同比 − N 个月前同比(个月按日历月,缺月就不算) */
export function sfYoyChange(yoy: Point[], window = SF_CHANGE_WINDOW): Point[] {
  const by = new Map(yoy.map((p) => [p.date.slice(0, 7), p.value]));
  const out: Point[] = [];
  for (const p of yoy) {
    const month = p.date.slice(0, 7);
    const prev = by.get(monthShift(month, -window));
    if (prev !== undefined) out.push({ date: `${month}-01`, value: round(p.value - prev, 2) });
  }
  return out;
}

/** 准备金率是事件序列:现值 − 250 个交易日前的现值(交易日历来自上证日线)。boundary 交易日之前没有调整记录就算不出来 */
export function rrrChange(events: Point[], tradeDates: string[], window = RRR_WINDOW): { value: number | null; boundary: string | null; rateNow: number | null; rateThen: number | null; series: Point[] } {
  const series = [...events].sort((a, b) => a.date.localeCompare(b.date));
  if (!series.length || tradeDates.length < window) return { value: null, boundary: null, rateNow: null, rateThen: null, series };
  const boundary = tradeDates[tradeDates.length - window]!;
  const now = series[series.length - 1]!;
  const then = [...series].reverse().find((e) => e.date <= boundary);
  if (!then) return { value: null, boundary, rateNow: now.value, rateThen: null, series };
  return { value: round(now.value - then.value, 2), boundary, rateNow: now.value, rateThen: then.value, series };
}

/** 窗口最高:现仅作 VIX 的辅助读数(旧「冲高为底」口径),不参与触发判定;不满窗不给,不拿短窗冒充 */
export function windowMax(points: Point[], window: number): { max: Point | null; series: Point[] } {
  if (points.length < window) return { max: null, series: points };
  const slice = points.slice(-window);
  return { max: slice.reduce((m, p) => (p.value > m.value ? p : m), slice[0]!), series: points };
}

/** M2 同比:本月余额 ÷ 去年同月余额 − 1(官方口径调整时与公布值有出入,误差写进口径) */
export function m2Yoy(balances: Point[]): Point[] {
  const by = new Map(balances.map((p) => [p.date.slice(0, 7), p.value]));
  const out: Point[] = [];
  for (const p of balances) {
    const month = p.date.slice(0, 7);
    const prev = by.get(monthShift(month, -12));
    if (prev !== undefined && prev > 0) out.push({ date: `${month}-01`, value: round((p.value / prev - 1) * 100, 2) });
  }
  return out;
}

/** 「2026年第1-3季度」→ 该季度末所在月 "2026-09";解析不了返回 null */
export function quarterEndMonth(period: string): string | null {
  const m = /^(\d{4})年第(?:\d+-)?(\d+)季度$/.exec(period);
  return m ? `${m[1]}-${String(Number(m[2]) * 3).padStart(2, "0")}` : null;
}

/** M2 − GDP 增速差序列:每个 GDP 季度,用该季度末月份的 M2 同比减 GDP 当季同比;M2 缺月就跳过那一期 */
export function m2GdpGap(m2yoy: Point[], gdp: { period: string; yoy: number | null }[]): Point[] {
  const by = new Map(m2yoy.map((p) => [p.date.slice(0, 7), p.value]));
  const out: Point[] = [];
  for (const g of gdp) {
    const month = quarterEndMonth(g.period);
    const m2 = month ? by.get(month) : undefined;
    if (m2 !== undefined && g.yoy !== null) out.push({ date: `${month}-01`, value: round(m2 - g.yoy, 2) });
  }
  return out;
}

/**
 * GDP 现价当季同比(%)—— 替代口径:登记端点只给现价累计值(gdp_cum)与累计同比,没有官方当季同比字段。
 * 当季值 = 本季累计 − 上季累计(同一年内);当季同比 = 本季当季值 ÷ 去年同季当季值 − 1。
 * 需要去年同季的两期累计值才倒推得出,任一缺失就跳过该季,不拿累计同比冒充当季同比。
 *
 * @param rows 每季的现价累计值,period 形如 "2026年第1-3季度"
 */
export function gdpQuarterYoy(rows: { period: string; cum: number | null }[]): { period: string; yoy: number }[] {
  const by = new Map<string, { year: number; endQ: number; cum: number }>();
  for (const r of rows) {
    const q = /^(\d{4})年第(?:1-)?([1-4])季度$/.exec(r.period);
    if (!q || r.cum === null || !Number.isFinite(r.cum)) continue;
    const key = `${q[1]}-Q${q[2]}`;
    if (!by.has(key)) by.set(key, { year: Number(q[1]), endQ: Number(q[2]), cum: r.cum });
  }
  /** 某年某季的当季值:Q1 就是累计值,Q2..Q4 = 本季累计 − 上季累计 */
  const quarterValue = (year: number, endQ: number): number | null => {
    if (endQ === 1) return by.get(`${year}-Q1`)?.cum ?? null;
    const cur = by.get(`${year}-Q${endQ}`)?.cum;
    const prev = by.get(`${year}-Q${endQ - 1}`)?.cum;
    return cur !== undefined && prev !== undefined ? cur - prev : null;
  };
  const out: { period: string; yoy: number }[] = [];
  for (const r of rows) {
    const q = /^(\d{4})年第(?:1-)?([1-4])季度$/.exec(r.period);
    if (!q) continue;
    const year = Number(q[1]);
    const endQ = Number(q[2]);
    const cur = quarterValue(year, endQ);
    const prev = quarterValue(year - 1, endQ);
    // 当季值必须为正(现价 GDP 倒推可能因口径调整出现负数,那种情况不拿去算同比)
    if (cur === null || prev === null || !(prev > 0) || !(cur > 0)) continue;
    out.push({ period: r.period, yoy: round((cur / prev - 1) * 100, 2) });
  }
  return out;
}

/**
 * 恒指/上证比值法序列:比值 = 恒指收盘 ÷ 上证收盘(共同交易日),
 * 60 日变化 = 当前比值 ÷ 60 个交易日前比值 − 1(%)。
 * 与旧的「涨幅差法」不同:比值法衡量的是「1 点上证能换多少恒指」的变化,分母口径更稳定。
 */
export function ratioChange(hsi: Point[], sh: Point[], window = REL_WINDOW): { series: Point[]; ratioNow: number | null; ratioBase: number | null; baseDate: string | null } {
  const b = new Map(sh.map((p) => [p.date, p.value]));
  const aligned: Point[] = [];
  for (const p of hsi) {
    const v = b.get(p.date);
    if (v !== undefined && v > 0) aligned.push({ date: p.date, value: p.value / v });
  }
  if (aligned.length <= window) return { series: [], ratioNow: null, ratioBase: null, baseDate: null };
  const series: Point[] = [];
  for (let i = window; i < aligned.length; i++) {
    const base = aligned[i - window]!.value;
    if (base > 0) series.push({ date: aligned[i]!.date, value: round((aligned[i]!.value / base - 1) * 100, 2) });
  }
  const last = series[series.length - 1];
  return {
    series,
    ratioNow: round(aligned[aligned.length - 1]!.value, 4),
    ratioBase: round(aligned[aligned.length - 1 - window]!.value, 4),
    baseDate: last ? aligned[aligned.length - 1 - window]!.date : null,
  };
}

export interface AmountsRead { amounts: Point[]; openBar: boolean }

/**
 * 成交额序列(默认两市合计;换手率用 `market_amount_sh` 取上证自己那一份)。盘中的最后一根没收完,
 * 参与 20 日均会把均值压低 —— 信封里出现 `market_amount_ma20_prior`(= 不含今天那根的均值)就说明
 * 最后一根是今天且还没收完,把它剔掉。
 */
export function amountsOf(evs: Ev[], field = "market_amount_total"): AmountsRead {
  const amounts = pointsOf(evs, field);
  const openBar = amounts.length > 0 && evs.some((e) => e.field === "market_amount_ma20_prior");
  return { amounts: openBar ? amounts.slice(0, -1) : amounts, openBar };
}

/**
 * 全A流通市值(元)—— 替代口径:登记端点没有全A流通市值官方字段,
 * 用「全市场融资余额(元) ÷ 融资余额占流通市值比(%) × 100」反推。
 * 两融是全市场口径(沪深京,与两市成交额分母更接近),占比来自两融端点最新一天。
 * 任一项缺失 / 占比 ≤ 0 都返回 null,不拿 0 顶上,也不拿沪市市值冒充全A。
 */
export function allAFloatMcapOf(evs: Ev[]): { value: number | null; date: string | null } {
  const bal = evs.find((e) => e.field === "market_financing_balance" && numOf(e.value) !== null);
  const pct = evs.find((e) => e.field === "market_financing_float_pct" && numOf(e.value) !== null);
  const date = isDate(bal?.as_of) ? (bal.as_of as string) : null;
  if (!bal || !pct) return { value: null, date };
  const ratio = numOf(pct.value);
  const balance = numOf(bal.value);
  if (balance === null || ratio === null || !(ratio > 0)) return { value: null, date };
  const value = (balance / ratio) * 100;
  return { value: value > 0 ? value : null, date };
}

/**
 * 沪市流通市值(元)。上交所每日概况按产品行给(01 主板 A 股 / 02 B 股 / 03 科创板 / 17 合计),
 * 优先用合计行;只有分板块时才加总(含 B 股,和上证综指「沪市全部股票」的口径对齐)。
 * 🔴 源单位是亿元,这里换成元 —— 成交额证据是元,单位不统一会把换手率算错 1 亿倍。
 */
export function shFloatMcapOf(evs: Ev[]): { value: number | null; date: string | null } {
  const rows = evs.filter((e) => e.field === "sse_float_market_value");
  const total = numOf(rows.find((e) => e.record_key === "sse|17")?.value);
  const parts = rows.filter((e) => e.record_key !== "sse|17");
  const sum = parts.reduce((acc, e) => acc + (numOf(e.value) ?? 0), 0);
  const yi = total ?? (parts.length ? sum : null);
  const date = rows.map((e) => e.as_of).find(isDate) ?? null;
  return { value: yi === null || !(yi > 0) ? null : yi * 1e8, date };
}

/** 官方交易所证据按日期取数:同日若有合计行(record_key)优先,否则取第一条。单位沿用源(亿元),不在这里换算。 */
function officialPointsOf(evs: Ev[], field: string, preferRecordKey?: string): Point[] {
  const preferred = new Map<string, number>();
  const fallback = new Map<string, number>();
  for (const e of evs) {
    if (e.field !== field) continue;
    const date = isDate(e.as_of) ? e.as_of : "";
    const v = numOf(e.value);
    if (!date || v === null) continue;
    if (preferRecordKey && e.record_key === preferRecordKey) preferred.set(date, v);
    else if (!fallback.has(date)) fallback.set(date, v);
  }
  const by = new Map([...fallback, ...preferred]);
  return [...by.entries()].sort((a, b) => a[0].localeCompare(b[0])).map(([date, value]) => ({ date, value }));
}

/** 深市流通市值(元)。深交所市场总貌单位是亿元,这里换成元,和成交额证据对齐。 */
export function szseFloatMcapOf(evs: Ev[]): { value: number | null; date: string | null } {
  const pts = officialPointsOf(evs, "szse_float_market_value");
  const last = pts[pts.length - 1];
  return { value: last && last.value > 0 ? last.value * 1e8 : null, date: last?.date ?? null };
}

/**
 * 沪深交易所官方流通市值合计(元)。优先用沪市合计行 + 深市深圳市场 tab1;
 * 任一侧缺失返回 null。两侧日期不一致时 value 仍给出,但 date 返回 null,主流程会写 gap,不冒充同一天口径。
 */
export function officialFullAFloatMcapOf(
  sseEvs: Ev[],
  szseEvs: Ev[],
): { value: number | null; date: string | null; sseDate: string | null; szseDate: string | null } {
  const sse = shFloatMcapOf(sseEvs);
  const szse = szseFloatMcapOf(szseEvs);
  const value = sse.value !== null && szse.value !== null ? sse.value + szse.value : null;
  const date = sse.date && szse.date && sse.date === szse.date ? sse.date : null;
  return { value: value !== null && value > 0 ? value : null, date, sseDate: sse.date, szseDate: szse.date };
}

/**
 * 官方沪深交易所逐日换手率:每天 = (沪市成交金额 + 深市成交金额) ÷ (沪市流通市值 + 深市流通市值)。
 * 四个源字段单位都是亿元,比值直接相消;20 日均 = 最近 20 个交易日算术平均。
 * 只有四列在同一天都齐才产出该日,不补齐、不拿另一天市值顶。
 */
export function officialExchangeTurnoverSeries(
  sseEvs: Ev[],
  szseEvs: Ev[],
  tradeDates: string[],
): { daily: Point[]; ma: Point[] } {
  const sseAmount = new Map(officialPointsOf(sseEvs, "sse_trade_amount", "sse|17").map((p) => [p.date, p.value]));
  const sseMcap = new Map(officialPointsOf(sseEvs, "sse_float_market_value", "sse|17").map((p) => [p.date, p.value]));
  const szseAmount = new Map(officialPointsOf(szseEvs, "szse_trade_amount").map((p) => [p.date, p.value]));
  const szseMcap = new Map(officialPointsOf(szseEvs, "szse_float_market_value").map((p) => [p.date, p.value]));
  const dates = tradeDates.length
    ? tradeDates
    : [...new Set([...sseAmount.keys(), ...sseMcap.keys(), ...szseAmount.keys(), ...szseMcap.keys()])].sort();
  const daily: Point[] = [];
  for (const date of dates) {
    const sa = sseAmount.get(date);
    const sm = sseMcap.get(date);
    const za = szseAmount.get(date);
    const zm = szseMcap.get(date);
    if (sa === undefined || sm === undefined || za === undefined || zm === undefined) continue;
    if (!(sa > 0) || !(sm > 0) || !(za > 0) || !(zm > 0)) continue;
    daily.push({ date, value: round(((sa + za) / (sm + zm)) * 100, 4) });
  }
  return { daily, ma: movingAverage(daily, TURNOVER_WINDOW).map((p) => ({ ...p, value: round(p.value, 4) })) };
}

export async function cyclesIndex(
  ctx: ServiceContext,
  query: Record<string, string>,
  signal: AbortSignal,
  now = new Date(),
): Promise<CyclesResult> {
  if (query.refresh !== undefined && query.refresh !== "1") throw new ServiceError("bad_query", "refresh 只能是 1");
  const consistency = query.refresh === "1"
    ? { mode: "fresh" as const }
    : { mode: "prefer_cache" as const, max_age_ms: MAX_AGE_MS };
  const gaps: string[] = [];
  const fetchedAt: string[] = [];
  let cached = false;

  const pull = async (endpoint: string, args?: Record<string, unknown>, symbol?: string) => {
    try {
      const r = await fetchEndpoint(ctx, { endpoint, symbol, args, consistency, signal });
      fetchedAt.push(r.fetched_at);
      cached ||= r.cached;
      const env = r.envelope as Env;
      if (env?.status === "failed") {
        const why = typeof (env as { reason?: unknown }).reason === "string" ? String((env as { reason?: unknown }).reason) : "上游没回数据";
        gaps.push(`${endpoint} 没取到:${why.slice(0, 80)}`);
        return null;
      }
      return env;
    } catch (e) {
      if (signal.aborted) throw e;
      gaps.push(`${endpoint} 没取到:${e instanceof Error ? e.message.slice(0, 80) : String(e).slice(0, 80)}`);
      return null;
    }
  };

  const year = now.getFullYear();
  /** 中国时区(UTC+8)的今天;盘中的最后一根 K 线还没定,别让它混进 60 日涨幅和交易日历 */
  const cn = new Date(now.getTime() + 8 * 3600 * 1000);
  const cnToday = cn.toISOString().slice(0, 10);
  const cnIntraday = cn.getUTCHours() < 16 || (cn.getUTCHours() === 16 && cn.getUTCMinutes() < 5);
  const dropLiveBar = (points: Point[]): Point[] => (cnIntraday ? points.filter((p) => p.date < cnToday) : points);

  const [trend, sse, szse, margin, south, sfCur, sfPrev, moneyCur, moneyPrev, rrrEnv, gdpEnv, vixEnv, shK] = await Promise.all([
    pull("em_market_trend", { days: 120 }),
    pull("sse_market_overview", {}),
    pull("szse_market_overview", {}),
    pull("em_market_margin", { days: 60 }),
    pull("em_southbound_flow", { channel: "all", page_size: SOUTHBOUND_PAGE }),
    pull("pboc_social_financing_stock", { year }),
    pull("pboc_social_financing_stock", { year: year - 1 }),
    pull("pboc_money_supply", { year }),
    pull("pboc_money_supply", { year: year - 1 }),
    pull("em_macro_rrr", { limit: 100 }),
    pull("em_macro_gdp", { limit: 40 }),
    pull("fred_us_macro", { series: "VIXCLS", start: `${year - 1}-01-01`, detail: true }),
    pull("tx_kline", { count: 270, detail: true }, "sh000001"),
  ]);

  // ── ① 全A换手率 20 日均(官方沪深交易所口径优先)──
  const turnoverGaps: string[] = [];
  let turnover: CyclesMetric = {
    id: "turnover20", label: "全A换手率 20 日均", value: null, unit: "%", trigger: TURNOVER_TRIGGER, direction: "lte", triggered: null,
    as_of: null, series: [], daily: [],
    formula: "全A换手率 = (沪市成交金额 + 深市成交金额) ÷ (沪市流通市值 + 深市流通市值);20 日均 = 最近 20 个交易日算术平均",
    source: "沪市每日概况(sse_market_overview);深市市场总貌(szse_market_overview)",
    gaps: turnoverGaps,
  };
  const sseEvs = evidenceOf(sse);
  const szseEvs = evidenceOf(szse);
  const officialMcap = officialFullAFloatMcapOf(sseEvs, szseEvs);
  const allA = allAFloatMcapOf(evidenceOf(margin));
  if (!szse) turnoverGaps.push("深交所市场总貌这一轮没取到,官方沪深合并口径不可用");

  if (trend) {
    const totalRead = amountsOf(evidenceOf(trend), "market_amount_total");
    const shRead = amountsOf(evidenceOf(trend), "market_amount_sh");
    const openBar = totalRead.openBar || shRead.openBar;
    if (openBar) turnoverGaps.push("今天这一根成交额还没收完,没算进序列(均值取到上一个交易日)");
    const amounts = totalRead.amounts;
    const shAmounts = shRead.amounts;
    const official = officialExchangeTurnoverSeries(sseEvs, szseEvs, amounts.map((p) => p.date));

    // ①-a 官方逐日口径:沪深交易所自己的成交额与流通市值逐日对齐,这是当前最硬的全A口径
    if (official.ma.length) {
      const last = official.ma[official.ma.length - 1]!;
      turnover = {
        ...turnover, value: round(last.value, 2), as_of: last.date, series: official.ma, daily: official.daily,
        triggered: isTriggered(round(last.value, 2), TURNOVER_TRIGGER),
      };
    }
    // ①-b 官方分母 + 两市成交额序列:逐日官方流通市值不足 20 天时的降级,必须写清楚不是逐日官方口径
    else if (officialMcap.value !== null && officialMcap.value > 0 && amounts.length) {
      turnover.formula = "换手率 = 沪深两市当日成交额(em_market_trend) ÷ 沪深交易所最新流通市值合计(sse_market_overview + szse_market_overview);20 日均 = 最近 20 个交易日算术平均;分母不是逐日官方值";
      turnover.source = "成交额:沪深两市合计(em_market_trend 的 market_amount_total);流通市值:上交所每日概况 + 深交所市场总貌";
      turnoverGaps.push(official.daily.length
        ? `沪深官方逐日四列只对齐 ${official.daily.length} 个交易日,不够 ${TURNOVER_WINDOW} 日均线;改用最新官方流通市值做分母,不是逐日官方口径`
        : "沪深官方逐日成交额/流通市值没有落在同一交易日,改用最新官方流通市值做分母,不是逐日官方口径");
      if (officialMcap.date === null) {
        turnoverGaps.push(`沪深官方流通市值日期不一致(沪 ${officialMcap.sseDate ?? "—"} / 深 ${officialMcap.szseDate ?? "—"}),合并分母只作降级用`);
      }
      const { daily, ma } = turnoverSeries(amounts, officialMcap.value);
      if (!ma.length) {
        turnoverGaps.push(`两市成交额只有 ${daily.length} 个交易日,不够 ${TURNOVER_WINDOW} 日均线`);
      } else {
        const last = ma[ma.length - 1]!;
        turnover = {
          ...turnover, value: round(last.value, 2), as_of: last.date, series: ma, daily,
          triggered: isTriggered(round(last.value, 2), TURNOVER_TRIGGER),
        };
      }
    }
    // ①-c 两融反推全A流通市值:老口径,官方沪深端点都不可用时兜底
    else if (allA.value !== null && allA.value > 0 && amounts.length) {
      turnover.formula = "换手率 = 沪深两市当日成交额 ÷ 全A流通市值(融资余额 ÷ 融资余额占流通市值比反推);20 日均 = 最近 20 个交易日算术平均";
      turnover.source = "成交额:沪深两市合计(em_market_trend 的 market_amount_total);全A流通市值:全市场融资余额 ÷ 融资余额占流通市值比(em_market_margin)";
      turnover.formula += `;融资余额约 ${(allA.value / 1e12).toFixed(1)} 万亿元反推(${allA.date ?? "最近一个交易日"}),逐日市值漂移没有还原`;
      turnoverGaps.push("官方沪深交易所口径不可用,退回两融反推全A流通市值 —— 不是官方交易所口径");
      const { daily, ma } = turnoverSeries(amounts, allA.value);
      if (!ma.length) {
        turnoverGaps.push(`两市成交额只有 ${daily.length} 个交易日,不够 ${TURNOVER_WINDOW} 日均线`);
      } else {
        const last = ma[ma.length - 1]!;
        turnover = {
          ...turnover, value: round(last.value, 2), as_of: last.date, series: ma, daily,
          triggered: isTriggered(round(last.value, 2), TURNOVER_TRIGGER),
        };
      }
    }
    // ①-d 沪市单市场:最后兜底,明说不是全A
    else {
      const shMcap = shFloatMcapOf(sseEvs);
      turnover.formula = "换手率 = 上证指数当日成交额 ÷ 沪市流通市值(沪市单市场替代口径);20 日均 = 最近 20 个交易日换手率的算术平均";
      turnover.source = "成交额:上证指数逐日成交额(em_market_trend 的 market_amount_sh);流通市值:上交所每日概况(sse_market_overview,沪市合计)";
      if (shMcap.value !== null) turnover.formula += `;分母取 ${shMcap.date ?? "最近一个交易日"} 沪市流通市值约 ${(shMcap.value / 1e12).toFixed(1)} 万亿元`;
      turnoverGaps.push("官方沪深交易所口径与两融反推都不可用,退回沪市单市场口径 —— 不是全A,不可与原图全等价");
      const { daily, ma } = turnoverSeries(shAmounts, shMcap.value);
      if (!daily.length) {
        turnoverGaps.push(sse ? "沪市流通市值没取到,换手率没算" : "上交所概况没取到,拿不到流通市值,换手率没算");
      } else if (!ma.length) {
        turnoverGaps.push(`上证成交额只有 ${daily.length} 个交易日,不够 ${TURNOVER_WINDOW} 日均线`);
      } else {
        const last = ma[ma.length - 1]!;
        turnover = {
          ...turnover, value: round(last.value, 2), as_of: last.date, series: ma, daily,
          triggered: isTriggered(round(last.value, 2), TURNOVER_TRIGGER),
        };
      }
    }
  } else {
    turnoverGaps.push("成交额没取到,换手率这一项这一轮算不出来");
  }

  // ── ② 恒指 250 日乖离率 ──
  const biasGaps: string[] = [];
  let bias: CyclesMetric = {
    id: "hsi_bias250", label: "恒生指数 250 日乖离率", value: null, unit: "%", trigger: HSI_BIAS_TRIGGER, direction: "lte", triggered: null,
    as_of: null, series: [], close: null, ma: null,
    formula: "乖离率 = 恒生指数收盘 ÷ 250 日收盘均线 − 1(每个交易日的均线取它自己往前 250 根)",
    source: "恒指收盘:东财南向资金每日成交里的恒指点位(em_southbound_flow)", gaps: biasGaps,
  };
  if (south) {
    const closes = pointsOf(evidenceOf(south), "hsi_close");
    const { series, ma } = biasSeries(closes);
    if (!series.length) {
      biasGaps.push(`恒指收盘只有 ${closes.length} 个交易日,不够 ${HSI_MA_WINDOW} 日均线`);
    } else {
      const last = series[series.length - 1]!;
      const lastMa = ma[ma.length - 1]!;
      bias = {
        ...bias, value: last.value, as_of: last.date, series,
        close: round(closes[closes.length - 1]!.value, 2), ma: round(lastMa.value, 2),
        triggered: isTriggered(last.value, HSI_BIAS_TRIGGER),
      };
      const low = series.reduce((m, p) => (p.value < m.value ? p : m), series[0]!);
      biasGaps.push(`窗口内最低 ${f2(low.value)}%(${low.date},序列起于 ${series[0]!.date})`);
    }
  } else {
    biasGaps.push("恒指收盘没取到(南向资金端点这一轮没回),乖离率算不出来");
  }

  // ── ③ 社融存量同比 6 个月变化 ──
  const sfGaps: string[] = [];
  let sf: CyclesMetric = {
    id: "sf_yoy_6m", label: "社融存量同比 6 个月变化", value: null, unit: "百分点", trigger: SF_YOY_TRIGGER, direction: "gte", triggered: null,
    as_of: null, series: [], gaps: sfGaps,
    formula: "官方社融存量同比增速(人民银行存量统计表)本月值 − 6 个月前值;6 个月按日历月",
    source: "人民银行社融存量统计表(pboc_social_financing_stock,当年 + 上一年)",
  };
  if (sfCur && sfPrev) {
    const yoy = [...monthPoints(evidenceOf(sfPrev), "social_financing_stock_yoy"), ...monthPoints(evidenceOf(sfCur), "social_financing_stock_yoy")];
    const series = sfYoyChange(yoy);
    if (!series.length) {
      sfGaps.push(`同比序列只有 ${yoy.length} 个月,不足 ${SF_CHANGE_WINDOW + 1} 个月,6 个月变化算不出来`);
    } else {
      const last = series[series.length - 1]!;
      sf = {
        ...sf, value: last.value, as_of: last.date, series,
        triggered: isTriggered(last.value, SF_YOY_TRIGGER, "gte"),
        aux: [
          { label: "最新", text: `${f2(yoy[yoy.length - 1]!.value)}%(${yoy[yoy.length - 1]!.date.slice(0, 7)})` },
          { label: "6 个月前", text: `${f2(yoy[yoy.length - 1 - SF_CHANGE_WINDOW]!.value)}%(${yoy[yoy.length - 1 - SF_CHANGE_WINDOW]!.date.slice(0, 7)})` },
        ],
      };
    }
  } else {
    sfGaps.push("社融存量表没取到(当年或上一年),这一项算不出来");
  }

  // ── ④ 大型存款类准备金率 250 个交易日变化 ──
  const rrrGaps: string[] = [];
  let rrr: CyclesMetric = {
    id: "rrr_chg_250d", label: "存款准备金率 250 日变化(大型)", value: null, unit: "百分点", trigger: RRR_TRIGGER, direction: "lte", triggered: null,
    as_of: null, series: [], gaps: rrrGaps,
    formula: "大型存款类金融机构现行准备金率 − 250 个交易日前的现行准备金率(准备金率按调整事件步进,交易日历取自上证日线)",
    source: "东财 datacenter 存款准备金率调整表(em_macro_rrr);上证日线(tx_kline)",
  };
  const shCloses = shK ? dropLiveBar(pointsOf(evidenceOf(shK), "kline_close")) : [];
  if (rrrEnv && shCloses.length >= RRR_WINDOW) {
    const events = pointsOf(evidenceOf(rrrEnv), "rrr_rate_big");
    const { value, boundary, rateNow, rateThen, series } = rrrChange(events, shCloses.map((p) => p.date));
    if (value === null || rateThen === null || rateNow === null) {
      rrrGaps.push(`调整事件只有 ${events.length} 次、或 ${boundary} 之前没有记录,250 日变化算不出来`);
    } else {
      rrr = {
        ...rrr, value, as_of: series[series.length - 1]!.date, series,
        triggered: isTriggered(value, RRR_TRIGGER, "lte"),
        aux: [
          { label: "现行", text: `${f2(rateNow)}%(生效 ${series[series.length - 1]!.date})` },
          { label: `${RRR_WINDOW} 个交易日前`, text: `${f2(rateThen)}%(截至 ${boundary})` },
        ],
      };
    }
  } else {
    rrrGaps.push(rrrEnv
      ? `上证日线只有 ${shCloses.length} 根,凑不齐 ${RRR_WINDOW} 个交易日的日历`
      : "准备金率调整表没取到,这一项算不出来");
  }

  // ── ⑤ VIX 最新收盘(2026-12-07 从「近 60 日最高」改成最新已公布收盘值)──
  const vixGaps: string[] = [];
  let vix: CyclesMetric = {
    id: "vix_spike", label: "VIX 最新收盘", value: null, unit: "点", trigger: VIX_TRIGGER, direction: "gte", triggered: null,
    as_of: null, series: [], gaps: vixGaps,
    formula: "VIX 最新已公布收盘值(不用盘中值);2026-12-07 由「近 60 日最高」改为最新值,窗口最高仅作辅助读数",
    source: "FRED 的 VIXCLS 日序列(fred_us_macro)",
  };
  if (vixEnv) {
    const closes = pointsOf(evidenceOf(vixEnv), "us_vix_close");
    if (!closes.length) {
      vixGaps.push("VIX 收盘序列为空,这一项算不出来");
    } else {
      const latest = closes[closes.length - 1]!;
      const { max } = windowMax(closes, Math.min(VIX_WINDOW, closes.length));
      const aux: { label: string; text: string }[] = [];
      if (max) aux.push({ label: `近 ${VIX_WINDOW} 日最高(旧口径)`, text: `${f2(max.value)}(${max.date})` });
      vix = {
        ...vix, value: round(latest.value, 2), as_of: latest.date, series: closes,
        triggered: isTriggered(round(latest.value, 2), VIX_TRIGGER, "gte"),
        aux,
      };
    }
  } else {
    vixGaps.push("VIX 序列没取到(FRED 这一轮没回),这一项算不出来");
  }

  // ── ⑥ M2 同比 − GDP 现价当季同比(2026-12-07 从累计同比改成当季同比)──
  const gapGaps: string[] = [];
  let gap: CyclesMetric = {
    id: "m2_gdp_gap", label: "M2 同比 − GDP 当季同比", value: null, unit: "百分点", trigger: M2_GAP_TRIGGER, direction: "gte", triggered: null,
    as_of: null, series: [], gaps: gapGaps,
    formula: "M2 同比(月末余额 ÷ 去年同月余额 − 1,自算)− GDP 现价当季同比;GDP 当季为替代口径:本季累计 − 上季累计,再除以去年同季当季值",
    source: "人民银行货币供应量表(pboc_money_supply,当年 + 上一年);东财 GDP 现价季度累计(em_macro_gdp)",
  };
  if (moneyCur && moneyPrev && gdpEnv) {
    const m2yoy = m2Yoy([...monthPoints(evidenceOf(moneyPrev), "m2_balance"), ...monthPoints(evidenceOf(moneyCur), "m2_balance")]);
    // 现价累计值(亿元)→ 当季同比(替代口径);同季度只留一条
    const cumRows = evidenceOf(gdpEnv)
      .filter((e) => e.field === "gdp_cum" && typeof e.period === "string")
      .map((e) => ({ period: e.period as string, cum: numOf(e.value) }))
      .filter((r, i, arr) => arr.findIndex((x) => x.period === r.period) === i)
      .sort((a, b) => (quarterEndMonth(a.period) ?? "").localeCompare(quarterEndMonth(b.period) ?? ""));
    const gdpQ = gdpQuarterYoy(cumRows);
    const series = m2GdpGap(m2yoy, gdpQ);
    if (!series.length) {
      gapGaps.push(`M2 同比只有 ${m2yoy.length} 个月,或 GDP 当季同比倒推不出来(缺去年同季累计值),增速差算不出来`);
    } else {
      const last = series[series.length - 1]!;
      const lastM2 = m2yoy[m2yoy.length - 1]!;
      const lastGdp = gdpQ[gdpQ.length - 1]!;
      gap = {
        ...gap, value: last.value, as_of: last.date, series,
        triggered: isTriggered(last.value, M2_GAP_TRIGGER, "gte"),
        aux: [
          { label: "M2 同比", text: `${f2(lastM2.value)}%(${lastM2.date.slice(0, 7)})` },
          { label: "GDP 当季同比(倒推)", text: `${f2(lastGdp.yoy)}%(${lastGdp.period})` },
        ],
      };
      gapGaps.push("M2 同比由余额自算、GDP 当季同比由累计值倒推,均与官方公布口径可能有出入");
    }
  } else {
    gapGaps.push("货币供应量表或 GDP 表没取到,这一项算不出来");
  }

  // ── ⑦ 恒指/上证比值 60 日变化(2026-12-07 从「涨幅差」改成比值法)──
  const relGaps: string[] = [];
  let rel: CyclesMetric = {
    id: "hsi_sh_rel_60d", label: "恒指/上证比值 60 日变化", value: null, unit: "百分点", trigger: HSI_SH_TRIGGER, direction: "gte", triggered: null,
    as_of: null, series: [], gaps: relGaps,
    formula: `比值 = 恒指收盘 ÷ 上证收盘(取共同交易日);60 日变化 = 当前比值 ÷ ${REL_WINDOW} 个交易日前比值 − 1;恒指相对走强为底`,
    source: "恒指收盘:南向资金每日成交(em_southbound_flow);上证日线:腾讯 K 线(tx_kline)",
  };
  const hsiCloses = south ? dropLiveBar(pointsOf(evidenceOf(south), "hsi_close")) : [];
  if (hsiCloses.length > REL_WINDOW && shCloses.length > REL_WINDOW) {
    const { series, ratioNow, ratioBase, baseDate } = ratioChange(hsiCloses, shCloses);
    if (!series.length) {
      relGaps.push(`两个指数的重叠交易日不足 ${REL_WINDOW + 1} 天,比值 60 日变化算不出来`);
    } else {
      const last = series[series.length - 1]!;
      rel = {
        ...rel, value: last.value, as_of: last.date, series,
        triggered: isTriggered(last.value, HSI_SH_TRIGGER, "gte"),
        aux: [
          { label: "当前比值", text: ratioNow !== null ? f2(ratioNow) : "—" },
          { label: `${REL_WINDOW} 日前比值`, text: `${ratioBase !== null ? f2(ratioBase) : "—"}${baseDate ? `(${baseDate})` : ""}` },
        ],
      };
    }
  } else {
    relGaps.push(`恒指收盘 ${hsiCloses.length} 根 / 上证收盘 ${shCloses.length} 根,都不够 ${REL_WINDOW} 日比值`);
  }

  const metrics = [turnover, bias, sf, rrr, vix, gap, rel];
  const available = metrics.filter((m) => m.value !== null);
  const triggered = available.filter((m) => m.triggered === true);
  const stage: CyclesResult["signal"] = triggered.length === 0 ? "none" : triggered.length === available.length ? "all" : "partial";
  if (available.length < metrics.length) gaps.push(`${metrics.length} 项里有 ${metrics.length - available.length} 项这一轮没算出来,结论只能按算出来的那几项看`);

  return {
    metrics,
    triggered_count: triggered.length,
    available_count: available.length,
    signal: stage,
    fetched_at: fetchedAt.length ? fetchedAt.sort()[fetchedAt.length - 1]! : null,
    cached,
    generated_at: now.toISOString(),
    gaps,
    reading: CYCLES_READING,
  };
}
