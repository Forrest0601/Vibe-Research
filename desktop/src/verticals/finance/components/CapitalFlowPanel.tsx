// 个股深挖「资金分析」分页:纳入开关 + 主力资金流入流出(最近 10 个交易日)。
// 数据来自后端 view/capital_flow:tx_ticks_seq_first 逐笔 → 主动买卖/大单口径估算。
// 总开关与每天触发时刻在「提醒」页的 capital_flow job 上设置;这里只管当前这只是否纳入清单(默认关)。
// 🔴 A 股红涨绿跌:净流入红(text-danger)、净流出绿(text-success)。
import { useCallback, useEffect, useState } from "react";
import { Activity, RefreshCw, Loader2 } from "lucide-react";
import { cn } from "@/lib/utils";
import { GlassCard } from "@/components/ui/GlassCard";
import { backend, ApiError } from "@/lib/backend";
import { fmtMoney, flowColor, type CapitalFlowResult, type FlowDay } from "@/lib/capitalFlow";

function Switch({ on, label, disabled, onChange }: { on: boolean; label: string; disabled?: boolean; onChange: (v: boolean) => void }) {
  return (
    <button type="button" role="switch" aria-checked={on} aria-label={label} disabled={disabled}
      onClick={() => onChange(!on)}
      className="inline-flex shrink-0 items-center disabled:cursor-not-allowed disabled:opacity-50">
      <span aria-hidden="true" className={cn("relative inline-flex h-5 w-9 items-center rounded-full border transition-colors",
        on ? "border-primary bg-primary" : "border-muted-foreground/40 bg-muted")}>
        <span className={cn("h-3.5 w-3.5 rounded-full bg-white shadow-sm transition-transform",
          on ? "translate-x-[18px]" : "translate-x-[3px]")} />
      </span>
    </button>
  );
}

/** 流入流出表(纯展示,便于界面测试直接喂数据)。净流入红、净流出绿:A 股口径。 */
export function FlowTable({ days }: { days: FlowDay[] }) {
  return (
    <div className="overflow-x-auto">
      <table className="w-full text-sm">
        <thead>
          <tr className="border-b border-border text-left text-xs text-muted-foreground">
            <th className="py-1.5 pr-3 font-medium">日期</th>
            <th className="py-1.5 pr-3 text-right font-medium">主力净流入</th>
            <th className="py-1.5 pr-3 text-right font-medium">大单买 / 卖</th>
            <th className="py-1.5 pr-3 text-right font-medium">全部主动净额</th>
            <th className="py-1.5 text-right font-medium">逐笔数</th>
          </tr>
        </thead>
        <tbody className="font-mono">
          {days.map((d) => (
            <tr key={d.date} className="border-b border-border/40 last:border-0">
              <td className="py-1.5 pr-3">{d.date}</td>
              <td className={cn("py-1.5 pr-3 text-right font-medium", flowColor(d.mainNetIn))}>{fmtMoney(d.mainNetIn)}</td>
              <td className="py-1.5 pr-3 text-right text-muted-foreground">
                {fmtMoney(d.mainBuy)} / {fmtMoney(d.mainSell)}
              </td>
              <td className={cn("py-1.5 pr-3 text-right", flowColor(d.activeNetIn))}>{fmtMoney(d.activeNetIn)}</td>
              <td className="py-1.5 text-right text-muted-foreground">{d.tickCount}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

export function CapitalFlowPanel({ symbol }: { symbol: string }) {
  const [data, setData] = useState<CapitalFlowResult | null>(null);
  const [err, setErr] = useState("");
  const [busy, setBusy] = useState(false);

  const load = useCallback(() => {
    if (!symbol) { setData(null); return; }
    let off = false;
    setErr("");
    backend.capitalFlow(symbol).then(
      (r) => { if (!off) setData(r); },
      (e) => { if (!off) setErr(e instanceof ApiError ? e.message : String(e)); },
    );
    return () => { off = true; };
  }, [symbol]);

  useEffect(() => {
    const cancel = load();
    return () => { cancel?.(); };
  }, [load]);

  /** 只改当前股票是否纳入清单。总开关与触发时刻在提醒页。 */
  const saveEnabled = async (enabled: boolean) => {
    if (!symbol) return;
    setErr("");
    try {
      await backend.capitalFlowAct({ action: "config", symbol, enabled });
      const r = await backend.capitalFlow(symbol);
      setData(r);
    } catch (e) {
      setErr(e instanceof ApiError ? e.message : String(e));
    }
  };

  const runNow = async () => {
    if (!symbol || busy) return;
    setBusy(true); setErr("");
    try {
      await backend.capitalFlowAct({ action: "run", symbol });
      const r = await backend.capitalFlow(symbol);
      setData(r);
    } catch (e) {
      setErr(e instanceof ApiError ? e.message : String(e));
    } finally { setBusy(false); }
  };

  if (!symbol) {
    return (
      <GlassCard className="mb-4">
        <h3 className="mb-2 font-semibold">资金分析</h3>
        <p className="text-sm text-muted-foreground">先在页头选一只 A 股股票，再来看它的主力资金流入流出。</p>
      </GlassCard>
    );
  }

  const included = !!data?.config.enabled;
  return (
    <GlassCard className="mb-4">
      <div className="mb-3 flex items-center gap-2">
        <Activity className="h-4 w-4 text-primary" />
        <h3 className="font-semibold">资金分析<span className="ml-1.5 font-normal text-muted-foreground">· {symbol}</span></h3>
        {data && <span className="ml-auto rounded-full bg-muted/50 px-2 py-0.5 text-[11px] text-muted-foreground">已累积 {data.totalDays} 个交易日</span>}
      </div>

      {/* 单一开关:当前股票是否纳入每日分析(默认关)。总开关 + 触发时刻在提醒页的 capital_flow job。 */}
      <div className="mb-3 flex flex-wrap items-center gap-x-5 gap-y-2 rounded-lg border border-border/60 px-3 py-2.5">
        <label className="flex items-center gap-2">
          <Switch on={included} label="把这只加入资金分析清单"
            onChange={(v) => void saveEnabled(v)} />
          <span className="text-sm">分析这只股票</span>
        </label>
        <button onClick={() => void runNow()} disabled={busy}
          className="ml-auto inline-flex items-center gap-1.5 rounded-lg border border-border px-3 py-1.5 text-xs hover:bg-muted/40 disabled:opacity-50">
          {busy ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <RefreshCw className="h-3.5 w-3.5" />}
          立即刷新
        </button>
      </div>
      <p className="mb-3 text-xs leading-relaxed text-muted-foreground">
        打开开关后，每个交易日自动取当日逐笔、估算主力净流入并落盘（默认关闭）。自动分析的总开关和触发时刻在「提醒」页的「资金分析」任务里设置。
      </p>

      {err && <p role="alert" className="mb-2 text-xs text-destructive">{err}</p>}

      {/* 主力资金流入流出:最近 10 个交易日,新日期在前 */}
      {data && data.days.length > 0 ? (
        <FlowTable days={data.days} />
      ) : (
        <p className="text-sm text-muted-foreground">
          {data ? "还没有资金流水。打开上面的开关纳入这只股票，到点自动取数；也可以点「立即刷新」现在取一次。" : "正在读取资金分析数据…"}
        </p>
      )}

      {/* 口径与免责:知识库明确「主动≠主力、吸筹≠上车」,必须随结果展示,不能只给个数字 */}
      {data && (
        <div className="mt-3 rounded-lg bg-muted/30 px-3 py-2 text-xs leading-relaxed text-muted-foreground">
          <p><b className="text-foreground">口径</b>：{data.caliber.formula}</p>
          <p className="mt-1"><b className="text-foreground">说明</b>：{data.caliber.caveat}</p>
          <p className="mt-1">数据来自 {data.caliber.source}；大单 = 单笔 ≥ {data.caliber.bigLot} 手 或 ≥ {fmtMoney(data.caliber.bigAmount).replace("+", "")}（任一达标）。金额单位：元（页面按万/亿显示）。</p>
        </div>
      )}
    </GlassCard>
  );
}
