import { useEffect, useMemo, useRef, useState } from "react";
import type { ReactNode } from "react";
import { api } from "./api";
import type {
  DetectedAgent,
  DriveInfo,
  DrivesPayload,
  Measure,
  MigrateReport,
  Plan,
  Progress,
  PurgeItem,
  Snapshot,
} from "./types";
import { agentState, human } from "./types";
import { AddDirDialog, Confirm, Sidebar, Toast, type ToastItem } from "./components";
import { AgentIcon } from "./icons";
import { classHintL, stateLabelL, t, useLang } from "./i18n";

/** 迁移步骤的展示顺序（与 Rust `Progress.step` 对应）。 */
const STEP_ORDER = ["copying", "verifying", "snapshotting", "linking", "verifying-link"];

function stepOrderFor(method?: string): string[] {
  if (method === "env") {
    return ["copying", "verifying", "snapshotting", "env", "verifying-link"];
  }
  if (method === "launch_arg") {
    return ["copying", "verifying", "snapshotting", "launch-arg", "verifying-link"];
  }
  return STEP_ORDER;
}

function methodLabel(method?: string, envVar?: string | null): string {
  if (method === "env") return `环境变量 ${envVar ?? ""}`.trim();
  if (method === "launch_arg") return "启动参数 --user-data-dir";
  return "目录联接";
}

const STEP_LABEL: Record<string, string> = {
  copying: "复制",
  verifying: "校验",
  snapshotting: "快照",
  linking: "建联接",
  env: "设变量",
  "launch-arg": "改快捷方式",
  "verifying-link": "验证",
  done: "完成",
};

type Tab = "overview" | "snapshots" | "history";

export default function App() {
  useLang(); // 语言切换时整个界面重渲染
  // ---- 数据
  const [agents, setAgents] = useState<DetectedAgent[]>([]);
  const [drives, setDrives] = useState<DrivesPayload | null>(null);
  const [snaps, setSnaps] = useState<Snapshot[]>([]);

  // ---- 选择
  const [sel, setSel] = useState<string | null>(null);
  const [destRoot, setDestRoot] = useState("");
  const [tab, setTab] = useState<Tab>("overview");

  // ---- 计划 / 执行
  const [plan, setPlan] = useState<Plan | null>(null);
  const [planErr, setPlanErr] = useState<string | null>(null);
  const [planning, setPlanning] = useState(false);
  const [running, setRunning] = useState(false);
  const [progress, setProgress] = useState<Progress | null>(null);
  const [report, setReport] = useState<MigrateReport | null>(null);
  const [log, setLog] = useState<string[]>([]);
  const [rolling, setRolling] = useState(false);
  const [repairing, setRepairing] = useState(false);
  const [settingEnv, setSettingEnv] = useState(false);
  const [purging, setPurging] = useState(false);
  /** 正在结束某个 Agent 的进程（「运行状态」旁边的按钮）。 */
  const [closing, setClosing] = useState(false);
  /** 正在改 / 还原快捷方式的启动参数。 */
  const [argWorking, setArgWorking] = useState(false);
  /** 精确统计结果（只对当前选中的 Agent；列表里的数是「扫到上限」的下限）。 */
  const [exact, setExact] = useState<{
    id: string;
    total: Measure;
    paths: { resolved: string; bytes: number; files: number }[];
  } | null>(null);
  const [measuring, setMeasuring] = useState(false);
  /** 迁移成功后顺带设置官方重定位环境变量（联接 + 变量双保险）。 */
  const [withEnv, setWithEnv] = useState(false);
  const [history, setHistory] = useState<{
    items: {
      type?: string;
      ts: string;
      agent: string;
      src?: string;
      dest?: string;
      ok?: boolean;
      error?: string | null;
      rolledBack?: boolean;
      snapshot?: string | null;
      var?: string;
      action?: string;
      detail?: string;
    }[];
    path: string;
  } | null>(null);
  const [allHistory, setAllHistory] = useState(false);

  // ---- 界面
  const [scanning, setScanning] = useState(true);
  const [toasts, setToasts] = useState<ToastItem[]>([]);
  const [confirm, setConfirm] = useState<{
    title: string;
    body: ReactNode;
    okText: string;
    danger?: boolean;
    onOk: () => void;
    extra?: { text: string; onOk: () => void };
  } | null>(null);
  /** 「添加任意目录」弹窗是否打开。 */
  const [adding, setAdding] = useState(false);
  const [ver, setVer] = useState<{ app: string; core: string } | null>(null);

  const toastSeq = useRef(0);
  function toast(msg: string, detail?: string, err = false) {
    const id = ++toastSeq.current;
    setToasts((t) => [...t, { id, msg, detail, err }]);
    setTimeout(() => setToasts((t) => t.filter((x) => x.id !== id)), 4200);
  }

  const cur = useMemo(() => agents.find((a) => a.id === sel) ?? null, [agents, sel]);

  // ---------------------------------------------------------------- 首屏

  useEffect(() => {
    void api.version().then(setVer).catch(() => {});
    void api.drives().then((d) => {
      setDrives(d);
      if (d.defaultDestRoot) setDestRoot((v) => v || d.defaultDestRoot!);
    });
    void refreshSnapshots();
    void refreshHistory(allHistory);
    void refreshAgents(true);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  /** 先拿「不量体积」的快速结果渲染首屏，再后台补体积。 */
  async function refreshAgents(twoPhase: boolean) {
    setScanning(true);
    try {
      const fast = await api.detect(false);
      setAgents(fast);
      // `?agent=<id>` 只在演示/调样式时用（Tauri 里没有 query，不影响正常路径）
      const q = new URLSearchParams(window.location.search).get("agent");
      setSel((s) => s ?? q ?? fast.find((a) => a.detected)?.id ?? fast[0]?.id ?? null);
      if (twoPhase) {
        const full = await api.detect(true);
        setAgents(full);
      }
    } catch (e) {
      toast("检测失败", String(e), true);
    } finally {
      setScanning(false);
    }
  }

  async function refreshSnapshots() {
    try {
      setSnaps(await api.snapshots());
    } catch {
      /* 快照读不到不影响主流程 */
    }
  }

  async function refreshHistory(all = false) {
    try {
      setHistory(await api.history(all));
    } catch {
      /* 历史读不到不影响主流程 */
    }
  }

  /** 清空迁移历史（只删日志文件，动作/数据都不动）。 */
  async function doClearHistory() {
    try {
      const n = await api.clearHistory();
      toast(t("toastHistoryCleared"), t("toastHistoryClearedSub", { n }));
      await refreshHistory(allHistory);
    } catch (e) {
      toast(t("toastClearFailed"), String(e), true);
    }
  }

  async function refreshDrives() {
    try {
      const d = await api.drives();
      setDrives(d);
    } catch {
      /* 忽略 */
    }
  }

  // ---------------------------------------------------------------- 计划

  useEffect(() => {
    if (!sel || !destRoot) {
      setPlan(null);
      return;
    }
    let alive = true;
    setPlanning(true);
    setPlanErr(null);
    // 换 Agent 时旧计划必须先作废 —— 否则界面上会出现「豆包」配「Trae 的落点」
    setPlan(null);
    api
      .plan(sel, destRoot)
      .then((p) => alive && setPlan(p))
      .catch((e) => {
        if (!alive) return;
        setPlan(null);
        setPlanErr(String(e));
      })
      .finally(() => alive && setPlanning(false));
    return () => {
      alive = false;
    };
  }, [sel, destRoot, agents]);

  // ---------------------------------------------------------------- 迁移

  async function doMigrate() {
    if (!sel || !destRoot) return;
    setRunning(true);
    setReport(null);
    setProgress(null);
    setLog([]);

    const un = await api.onProgress((p) => {
      setProgress(p);
      setLog((l) => [...l.slice(-200), `${p.step.padEnd(14)} ${p.detail}`]);
    });

    try {
      const r = await api.migrateAgent(sel, destRoot, withEnv);
      setReport(r);
      if (r.ok) {
        toast(t("toastMigrated"), `${r.src} → ${r.dest}`);
      } else if (r.error?.includes("已取消")) {
        // 取消不是失败 —— 文案要区分开
        toast("已取消", r.error ?? "");
      } else if (r.rolledBack) {
        toast(t("toastMigrateFailed"), r.error ?? "", true);
      } else {
        toast(t("toastMigrateErr"), r.error ?? "", true);
      }
    } catch (e) {
      toast(t("toastMigrateAbnormal"), String(e), true);
    } finally {
      un();
      setRunning(false);
      setProgress(null);
      await refreshAgents(false);
      await refreshSnapshots();
      await refreshDrives();
      await refreshHistory(allHistory);
    }
  }

  async function doRollback(id: string) {
    setRolling(true);
    try {
      const msg = await api.rollback(id);
      toast(t("toastRolledBack"), msg);
      await refreshAgents(false);
      await refreshSnapshots();
    } catch (e) {
      toast(t("toastRollbackFailed"), String(e), true);
    } finally {
      setRolling(false);
    }
  }

  async function doDeleteSnapshot(path: string, permanent: boolean) {
    try {
      const r = await api.deleteSnapshot(path, permanent);
      toast(
        permanent ? t("toastDeleted") : t("toastTrashed"),
        `回收 ${r.freedText}${permanent ? "" : "（可在系统回收站还原）"}`,
      );
      await refreshSnapshots();
      await refreshDrives();
    } catch (e) {
      toast(t("toastDeleteFailed"), String(e), true);
    }
  }

  /** 修复模式：目标数据还在但链接坏了/丢了，只重建链接不复制数据。 */
  async function doRepair(id: string) {
    setRepairing(true);
    try {
      const root = destRoot || drives?.defaultDestRoot || "";
      const r = await api.repair(id, root);
      toast(t("toastRepairDone"), `[${r.action}] ${r.detail}`);
      await refreshAgents(false);
    } catch (e) {
      toast(t("toastRepairFailed"), String(e), true);
    } finally {
      setRepairing(false);
    }
  }

  /** 结束进程 —— 解决「明明关了还说在跑」：按注册表的进程名精确收，后台服务不碰。 */
  async function doClose(id: string) {
    setClosing(true);
    try {
      const r = await api.closeAgent(id);
      if (r.killed.length > 0) {
        toast(t("toastClosed"), r.killed.join("、"));
      } else if (r.failed.length > 0) {
        toast(
          t("toastCloseFailed"),
          r.failed.map((f) => `${f.name}：${f.reason}`).join("；"),
          true,
        );
      } else {
        toast(t("toastCloseNone"), "");
      }
    } catch (e) {
      toast(t("toastCloseFailed"), String(e), true);
    } finally {
      setClosing(false);
      // 重扫一次：把「已经退出的」从运行状态里摘掉
      await refreshAgents(false);
    }
  }

  /** 切换选中的 Agent（换人时把只属于上一个 Agent 的临时状态清掉）。 */
  function selectAgent(id: string) {
    setSel(id);
    setTab("overview");
    setReport(null);
    setLog([]);
    setProgress(null);
    // 精确统计只对上一个 Agent 有意义，切走就作废
    setExact(null);
    setMeasuring(false);
  }

  /** 添加任意文件夹为自定义目录（不在内置列表里的 Agent 也能用目录联接迁移）。 */
  async function doAddDir(path: string, name?: string) {
    const def = await api.addCustomDir(path, name); // 出错直接抛给弹窗显示
    setAdding(false);
    await refreshAgents(false);
    selectAgent(def.id);
    toast(t("toastDirAdded"), def.name);
    void refreshAgents(true); // 后台补体积（大目录不阻塞刚添加完的反馈）
  }

  /** 移除自定义目录 —— 只改 custom.toml，数据与已建立的联接不动。 */
  async function doRemoveCustom(id: string) {
    try {
      const removed = await api.removeCustomDir(id);
      toast(removed ? t("toastCustomRemoved") : t("toastCustomRemoveFailed"), nameOf(id), !removed);
      if (removed && sel === id) {
        setSel(null);
        setTab("overview");
      }
      await refreshAgents(false);
    } catch (e) {
      toast(t("toastCustomRemoveFailed"), String(e), true);
    }
  }

  async function doRestoreArg(id: string) {
    setArgWorking(true);
    try {
      const r = await api.restoreLaunchArgs(id);
      toast(t("toastArgRestored"), `${r.restored} 个 · ${r.backup}`);
      await refreshAgents(false);
    } catch (e) {
      toast(t("toastArgRestoreFailed"), String(e), true);
    } finally {
      setArgWorking(false);
    }
  }

  /** 清理缓存 —— 先取「将被清理」的清单（只读），确认后再动手。 */
  async function askPurge(id: string) {
    const a = agents.find((x) => x.id === id);
    if (a && a.running.length > 0) {
      toast(t("purgeRunning"), a.running.join(", "), true);
      return;
    }

    let items: PurgeItem[] = [];
    try {
      items = (await api.purgeAgent(id, true)).items;
    } catch (e) {
      toast(t("toastPurgeFailed"), String(e), true);
      return;
    }
    if (items.length === 0) {
      toast(t("purgeNothing"), id, true);
      return;
    }

    const live = items.filter((i) => i.action !== "skip");
    const total = live.reduce((s, i) => s + i.bytes, 0);

    setConfirm({
      title: t("purgeTitle"),
      okText: t("purgeOk"),
      danger: true,
      body: (
        <>
          <div className="rows">
            {items.map((i) => (
              <Row
                key={i.path}
                k={i.label}
                v={
                  <>
                    <span className="mono">{i.path}</span>
                    {i.action === "skip" ? (
                      <span className="badge b-gray">{t("purgeSkipTag")}</span>
                    ) : (
                      <span className="badge b-warn">{human(i.bytes)}</span>
                    )}
                    {i.note && (
                      <div style={{ color: "var(--muted)", marginTop: 2 }}>{i.note}</div>
                    )}
                  </>
                }
              />
            ))}
          </div>
          {live.length > 0 && (
            <div className="note warn" style={{ marginTop: 10 }}>
              <b>{t("purgeTotal", { size: human(total) })}</b>
              <div style={{ marginTop: 4 }}>{t("purgeWarn")}</div>
            </div>
          )}
        </>
      ),
      onOk: () => void doPurge(id),
    });
  }

  async function doPurge(id: string) {
    setPurging(true);
    try {
      const r = await api.purgeAgent(id);
      toast(
        t("toastPurged"),
        r.ok
          ? `${r.freedText} → 回收站` + (r.problems.length ? `（${r.problems.length} 项跳过）` : "")
          : r.problems.join("；"),
        !r.ok,
      );
      // 清完必须重扫：目录没了 → detected=false → 落回「未安装」
      await refreshAgents(true);
      await refreshDrives();
      await refreshHistory(allHistory);
    } catch (e) {
      toast(t("toastPurgeFailed"), String(e), true);
    } finally {
      setPurging(false);
    }
  }

  /** 用环境变量重定位（官方支持的 Agent 才有此入口）。 */
  async function doSetEnv(id: string) {
    setSettingEnv(true);
    try {
      const root = destRoot || drives?.defaultDestRoot || null;
      const msg = await api.setEnv(id, root || null, false);
      toast(t("toastEnvSet"), msg);
      await refreshHistory(allHistory);
    } catch (e) {
      toast(t("toastEnvFailed"), String(e), true);
    } finally {
      setSettingEnv(false);
    }
  }

  /** 精确统计（不设上限）—— 列表里的数是「扫到上限为止」的下限，点一下拿准数。 */
  async function doMeasure(id: string) {
    setMeasuring(true);
    try {
      const r = await api.measureAgent(id);
      setExact({ id, total: r.total, paths: r.paths });
      toast(
        t("toastMeasured"),
        `${human(r.total.bytes)} · ${r.total.files.toLocaleString()} 个文件`,
      );
    } catch (e) {
      toast(t("toastMeasureFailed"), String(e), true);
    } finally {
      setMeasuring(false);
    }
  }

  // ---------------------------------------------------------------- 确认框

  const askRoot = () => destRoot || drives?.defaultDestRoot || "";

  function askClose(id: string) {
    const a = agents.find((x) => x.id === id);
    setConfirm({
      title: t("closeTitle"),
      okText: t("closeOk"),
      danger: true,
      body: (
        <>
          会强制结束 <b>{a?.name ?? id}</b> 的这些进程：
          <div className="mono" style={{ margin: "8px 0" }}>
            {(a?.running ?? []).join("、")}
          </div>
          <div className="note warn">
            未保存的内容会丢。这是<b>强杀</b>（taskkill /F /T），
            {a?.ignored?.length
              ? `不计入运行的进程（${a.ignored.join("、")}）不会被动。`
              : "后台服务不会被动。"}
          </div>
        </>
      ),
      onOk: () => void doClose(id),
    });
  }

  // ---------------------------------------------------------------- 渲染

  const nameOf = (id: string) => agents.find((a) => a.id === id)?.name ?? id;
  const curState = cur ? agentState(cur) : null;

  return (
    <div className="app">
      <Sidebar
        agents={agents}
        selected={sel}
        scanning={scanning}
        onPick={selectAgent}
        onRescan={() => {
          void refreshAgents(true);
          void refreshSnapshots();
        }}
        onAddDir={() => setAdding(true)}
        version={ver?.app}
      />

      <div className="main">
        <div className="mainhead">
          <div className="hwrap">
            {cur ? (
              <header className="topbar">
                <div className="heroicon">
                  <AgentIcon id={cur.id} name={cur.name} size={30} radius={8} />
                </div>
                <div className="herotext">
                  <h1>
                    {cur.name}
                    <span className={`pill ${pillOf(agentState(cur))}`}>
                      {stateLabelL(agentState(cur))}
                    </span>
                    {cur.category === "cache" && (
                      <span className="pill gray">{t("cacheTag")}</span>
                    )}
                    {cur.custom && <span className="pill gray">{t("customTag")}</span>}
                  </h1>
                  <p>
                    {agentState(cur) === "orphan"
                      ? t("orphanSub")
                      : cur.custom
                        ? t("customHint")
                        : classHintL(cur.class)}{" "}
                    · {kindLabel(cur.kind)} ·{" "}
                    {t("dirsDetected", { n: cur.paths.filter((p) => p.kind !== "missing").length })}
                  </p>
                </div>
                <div className="topactions">
                  {cur.running.length > 0 && (
                    <>
                      <span className="pill warn">
                        <span className="pulse" />
                        {t("runningBadge", { list: cur.running.join(", ") })}
                      </span>
                      <button className="btn sm" disabled={closing} onClick={() => askClose(cur.id)}>
                        {closing ? t("closing") : t("closeBtn")}
                      </button>
                    </>
                  )}
                </div>
              </header>
            ) : (
              <header className="topbar">
                <div className="herotext">
                  <h1>{t("pickAgent")}</h1>
                  <p>{t("pickHint")}</p>
                </div>
              </header>
            )}

            {cur && (
              <div className="tabs">
                <button
                  className={`tab${tab === "overview" ? " on" : ""}`}
                  onClick={() => setTab("overview")}
                >
                  {t("tabOverview")}
                </button>
                <button
                  className={`tab${tab === "snapshots" ? " on" : ""}`}
                  onClick={() => setTab("snapshots")}
                >
                  {t("tabSnapshots")}
                  {snaps.length > 0 && <span className="count">{snaps.length}</span>}
                </button>
                <button
                  className={`tab${tab === "history" ? " on" : ""}`}
                  onClick={() => setTab("history")}
                >
                  {t("tabHistory")}
                  {(history?.items.length ?? 0) > 0 && (
                    <span className="count">{history!.items.length}</span>
                  )}
                </button>
              </div>
            )}
          </div>
        </div>

        <div className="body">
          <div className="wrap">
            {!cur ? (
              <div className="panel">
                <div className="empty">{t("empty")}</div>
              </div>
            ) : (
              <>
                {tab === "overview" && (
                  <>
                    <OverviewPanel
                      a={cur}
                      exact={exact?.id === cur.id ? exact : null}
                      measuring={measuring}
                      onMeasure={(id) => void doMeasure(id)}
                      repairing={repairing}
                      onRepair={(id) => {
                        const a = agents.find((x) => x.id === id);
                        setConfirm({
                          title: t("repairTitle"),
                          okText: t("repairOk"),
                          body: (
                            <>
                              会把 <span className="mono">{a?.name ?? id}</span> 的坏链接删掉，
                              重新指向 <span className="mono">{destRoot || "目标位置"}</span> 下的数据目录。
                              <b>只重建链接，不动任何数据</b>，修复前请先退出该应用。
                            </>
                          ),
                          onOk: () => void doRepair(id),
                        });
                      }}
                      settingEnv={settingEnv}
                      onSetEnv={(id) => {
                        const a = agents.find((x) => x.id === id);
                        if (!a?.envRelocate) return;
                        setConfirm({
                          title: "用环境变量重定位？",
                          okText: "设置",
                          body: (
                            <>
                              会设置用户级环境变量{" "}
                              <span className="mono">
                                {a.envRelocate.env} = {askRoot()}/{id}
                              </span>
                              ，重启应用后生效。
                              <div className="note warn" style={{ marginTop: 8 }}>
                                这是<b>持久的系统变更</b>（可在{" "}
                                <span className="mono">acm env {id} --unset</span> 撤销）；
                                同一程序有多个版本时会互相踩数据 —— 那种情况请继续用联接方式迁移。
                              </div>
                            </>
                          ),
                          onOk: () => void doSetEnv(id),
                        });
                      }}
                      argWorking={argWorking}
                      onRestoreArg={(id) => void doRestoreArg(id)}
                      purging={purging}
                      onPurge={(id) => void askPurge(id)}
                      onRemoveCustom={(id) => {
                        const a = agents.find((x) => x.id === id);
                        setConfirm({
                          title: t("removeCustomTitle"),
                          okText: t("removeCustomOk"),
                          danger: true,
                          body: (
                            <>
                              会把 <span className="mono">{a?.name ?? id}</span>{" "}
                              从自定义目录列表里移除（删掉{" "}
                              <span className="mono">custom.toml</span> 里的这一条）。
                              <div className="note warn" style={{ marginTop: 8 }}>
                                不会删除任何数据，也不会改动已经建立的目录联接 ——
                                想还原数据请先「回滚」；想继续管理它，重新添加同一个文件夹即可。
                              </div>
                            </>
                          ),
                          onOk: () => void doRemoveCustom(id),
                        });
                      }}
                    />

                    {curState === "free" && (
                      <MigratePanel
                        a={cur}
                        drives={drives}
                        destRoot={destRoot}
                        onDestRoot={setDestRoot}
                        plan={plan}
                        planErr={planErr}
                        planning={planning}
                        onOpen={(p) =>
                          void api
                            .openPath(p)
                            .catch((e) => toast(t("toastCantOpen"), String(e), true))
                        }
                        running={running}
                        progress={progress}
                        report={report}
                        log={log}
                        onCancel={() => {
                          void api
                            .cancelMigrate()
                            .then(() => toast("已请求取消", "复制中的部分会保留，重跑可续传"))
                            .catch((e) => toast("取消失败", String(e), true));
                        }}
                        onRun={() => {
                          if (!plan || plan.blockers.length) return;
                          // 最优解由 plan.method 自动决定：迁移会搬数据 + 按方式收尾（env / 启动参数 / 联接）
                          setConfirm({
                            title: t("migrateTitle"),
                            danger: false,
                            okText: t("startMigrate"),
                            body: (
                              <>
                                <div className="rows">
                                  <Row k="源" v={<span className="mono">{plan.src}</span>} />
                                  <Row k="目标" v={<span className="mono">{plan.dest}</span>} />
                                  <Row
                                    k="方式"
                                    v={
                                      <span className="pill ok">
                                        {methodLabel(plan.method, plan.envVar)}
                                      </span>
                                    }
                                  />
                                  <Row k="占用" v={human(plan.srcMeasure.bytes)} />
                                  <Row
                                    k="快照"
                                    v={<span className="mono">{plan.snapshotPrefix}&lt;时间戳&gt;</span>}
                                  />
                                </div>
                                <div className="note info" style={{ marginTop: 10 }}>
                                  {t("confirmOrder")}
                                </div>
                              </>
                            ),
                            onOk: () => void doMigrate(),
                          });
                        }}
                        withEnv={withEnv}
                        setWithEnv={setWithEnv}
                      />
                    )}
                  </>
                )}

                {tab === "snapshots" && (
                  <SnapshotPanel
                    snaps={snaps}
                    nameOf={nameOf}
                    rolling={rolling}
                    onRollback={(id) => {
                      const a = agents.find((x) => x.id === id);
                      setConfirm({
                        title: t("rollbackTitle"),
                        okText: t("rollbackOk"),
                        body: (
                          <>
                            会把 <span className="mono">{a?.name ?? id}</span> 的联接摘掉、快照改回原名。
                            只有在应用里确认数据异常时才需要这么做。
                          </>
                        ),
                        onOk: () => void doRollback(id),
                      });
                    }}
                    onDelete={(s) =>
                      setConfirm({
                        title: t("deleteTitle"),
                        okText: t("deleteOk"),
                        danger: true,
                        extra: {
                          text: t("trashExtra"),
                          onOk: () => void doDeleteSnapshot(s.path, false),
                        },
                        body: (
                          <>
                            <div className="rows">
                              <Row k="快照" v={<span className="mono">{s.path}</span>} />
                              <Row
                                k="占用"
                                v={`${human(s.measure.bytes)} · ${s.measure.files} 文件`}
                              />
                            </div>
                            <div className="note danger" style={{ marginTop: 10 }}>
                              {t("deleteWarn")}
                            </div>
                          </>
                        ),
                        onOk: () => void doDeleteSnapshot(s.path, true),
                      })
                    }
                  />
                )}

                {tab === "history" && (
                  <HistoryPanel
                    history={history}
                    nameOf={nameOf}
                    showAll={allHistory}
                    onToggleAll={() => {
                      const next = !allHistory;
                      setAllHistory(next);
                      void refreshHistory(next);
                    }}
                    onClear={() =>
                      setConfirm({
                        title: t("clearHistoryTitle"),
                        okText: t("clearHistory"),
                        body: (
                          <>
                            会把 <span className="mono">{history?.path}</span> 整个删掉（
                            <b>{history?.items.length ?? 0}</b> 条记录，含测试遗留的假记录）。
                            <div className="note warn" style={{ marginTop: 8 }}>
                              只删「查账日志」—— 已经迁移好的数据、联接和快照都<b>不受影响</b>。
                            </div>
                          </>
                        ),
                        onOk: () => void doClearHistory(),
                      })
                    }
                  />
                )}
              </>
            )}
          </div>
        </div>
      </div>

      {adding && <AddDirDialog onCancel={() => setAdding(false)} onSubmit={doAddDir} />}

      {confirm && (
        <Confirm
          title={confirm.title}
          okText={confirm.okText}
          danger={confirm.danger}
          extra={confirm.extra}
          onCancel={() => setConfirm(null)}
          onOk={() => {
            const f = confirm.onOk;
            setConfirm(null);
            f();
          }}
        >
          {confirm.body}
        </Confirm>
      )}

      <Toast items={toasts} />
    </div>
  );
}

// ---------------------------------------------------------------- 小工具

function Row({ k, v }: { k: string; v: ReactNode }) {
  return (
    <div className="row">
      <div className="k">{k}</div>
      <div className="v">{v}</div>
    </div>
  );
}

function pillOf(s: ReturnType<typeof agentState>): string {
  return s === "moved" ? "ok" : s === "orphan" ? "warn" : "gray";
}

/** 把注册表里的 kind 换成好读的短标签。 */
function kindLabel(k: string): string {
  if (k === "cli") return "CLI";
  if (k === "electron") return "Electron";
  if (k === "generic") return "通用";
  return k;
}

function KV({ k, v }: { k: string; v: ReactNode }) {
  return (
    <div className="kv">
      <div className="k">{k}</div>
      <div className="v">{v}</div>
    </div>
  );
}

// ---------------------------------------------------------------- 概览

function OverviewPanel({
  a,
  exact,
  measuring,
  onMeasure,
  repairing,
  onRepair,
  settingEnv,
  onSetEnv,
  argWorking,
  onRestoreArg,
  purging,
  onPurge,
  onRemoveCustom,
}: {
  a: DetectedAgent;
  exact: { total: Measure; paths: { resolved: string; bytes: number; files: number }[] } | null;
  measuring: boolean;
  onMeasure: (id: string) => void;
  repairing: boolean;
  onRepair: (id: string) => void;
  settingEnv: boolean;
  onSetEnv: (id: string) => void;
  argWorking: boolean;
  onRestoreArg: (id: string) => void;
  purging: boolean;
  onPurge: (id: string) => void;
  onRemoveCustom: (id: string) => void;
}) {
  const st = agentState(a);
  const shown = a.paths.filter((p) => p.kind !== "missing");
  const size = exact?.total ?? a.total;
  const strategies = a.strategy;
  const relocMethod = shown.find((p) => p.relocated)?.relocateMethod ?? null;
  const targets = shown
    .map((p) => p.linkTarget ?? p.relocateDest ?? null)
    .filter((x): x is string => !!x);

  return (
    <section className="panel">
      <div className="ovtop">
        <div className="bigsize">
          <div className="num">
            {a.total.files === 0 && !a.detected
              ? "—"
              : `${exact ? "" : a.total.capped ? "≥" : ""}${human(size.bytes)}`}
          </div>
          <div className="meta">
            <span>{size.files.toLocaleString()}{t("filesUnit")}</span>
            <span>·</span>
            <span>{shown.length} 个目录</span>
            {onMeasure && a.detected && (
              <button
                className="linkbtn"
                disabled={measuring}
                title={t("measureTip")}
                onClick={() => onMeasure(a.id)}
              >
                {measuring ? t("measuring") : exact ? t("sizeExact") : t("measureExact")}
              </button>
            )}
            {!exact && a.total.capped && (
              <span className="capnote">{t("sizeCapped")}</span>
            )}
          </div>
        </div>

        <div className="method">
          <div className="mk">{t("rowStrategy")}</div>
          <div className="mv">
            <span className={`pill ${strategies.kind === "junction" ? "gray" : "ok"}`}>
              {strategies.label}
            </span>
            {strategies.detail && <span className="mono mdetail">{strategies.detail}</span>}
          </div>
          <div className="mnote">{strategies.note}</div>
          {strategies.alternatives.length > 0 && (
            <div className="malt">
              {t("methodAlt", { list: strategies.alternatives.join(" / ") })}
            </div>
          )}
          {strategies.kind === "launch_arg" && (
            <div className="mact">
              <button
                className="linkbtn"
                disabled={argWorking}
                onClick={() => onRestoreArg(a.id)}
                title={t("argRestore")}
              >
                {argWorking ? t("argWorking") : t("argRestoreFull")}
              </button>
            </div>
          )}
        </div>
      </div>

      <div className="paths">
        {shown.length === 0 ? (
          <span style={{ color: "var(--muted)", fontSize: 12.5 }}>{t("noPaths")}</span>
        ) : (
          shown.map((p, i) => {
            const ex = exact?.paths.find((x) => x.resolved === p.resolved);
            const m = ex ? { bytes: ex.bytes, files: ex.files } : p.measure;
            return (
              <div key={p.resolved} className="pathrow">
                {p.relocated ? (
                  <span className="pill ok">
                    {p.relocateMethod === "env" ? t("relocEnv") : t("relocArg")}
                  </span>
                ) : p.isLink ? (
                  p.linkBroken ? (
                    <span className="pill danger">{t("linkBroken")}</span>
                  ) : (
                    <span className="pill ok">{t("linkOk")}</span>
                  )
                ) : (
                  <span className="pill gray">{t("realDir")}</span>
                )}
                <span className="p">{p.resolved}</span>
                {p.relocated && p.relocateDest && (
                  <span className="ps mono">→ {p.relocateDest}</span>
                )}
                {shown.length > 1 && (
                  <span className="pill gray">{i === 0 ? t("pathMove") : t("pathStay")}</span>
                )}
                {(p.kind === "dir" || p.relocated) && m.bytes > 0 && (
                  <span className="ps">
                    {human(m.bytes)} · {m.files.toLocaleString()}
                    {t("filesUnit")}
                  </span>
                )}
              </div>
            );
          })
        )}
      </div>

      {st === "moved" && (
        <div className="note ok" style={{ marginTop: 12 }}>
          {relocMethod
            ? t("movedNoteReloc", {
                method: relocMethod === "env" ? t("relocEnv") : t("relocArg"),
              })
            : t("movedNote")}
        </div>
      )}
      {st === "absent" && (
        <div className="note info" style={{ marginTop: 12 }}>
          {t("absentNote")}
        </div>
      )}
      {a.brokenLinks.length > 0 && (
        <div className="note danger" style={{ marginTop: 12 }}>
          <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
            <span style={{ flex: 1, minWidth: 200 }}>{t("brokenCount", { n: a.brokenLinks.length })}</span>
            <button
              className="btn sm dangerghost"
              disabled={repairing}
              onClick={() => onRepair(a.id)}
            >
              {repairing ? t("repairing") : t("repairBtn")}
            </button>
          </div>
          <div className="mono" style={{ marginTop: 6, opacity: 0.85 }}>
            {a.brokenLinks.map((b) => (
              <div key={b.path}>
                {b.path} → {b.target ?? "?"}
              </div>
            ))}
          </div>
        </div>
      )}

      {st === "orphan" && (
        <div className="orphanbar">
          <div className="note warn" style={{ flex: "1 1 260px" }}>
            {t("orphanNote")}
          </div>
          {a.detected && (
            <button
              className="btn dangerSolid"
              disabled={purging || a.running.length > 0}
              onClick={() => onPurge(a.id)}
            >
              {purging ? t("purging") : t("purgeBtn")}
            </button>
          )}
        </div>
      )}

      <details className="adv">
        <summary>{t("advDetails")}</summary>
        <div className="advbody">
          {targets.length > 0 && (
            <KV
              k={t("rowTarget")}
              v={<span className="mono">{targets.join("、")}</span>}
            />
          )}
          {a.updaters.length > 0 && (
            <KV k={t("rowUpdater")} v={<span className="mono">{a.updaters.join("、")}</span>} />
          )}
          {a.envRelocate && st !== "absent" && (
            <KV
              k={t("badgeEnv")}
              v={
                <>
                  <span className="mono">{a.envRelocate.env}</span>{" "}
                  <button
                    className="btn sm"
                    disabled={settingEnv}
                    onClick={() => onSetEnv(a.id)}
                  >
                    {settingEnv ? t("envSetting") : t("envBtn")}
                  </button>
                  <div style={{ color: "var(--muted)", fontSize: 11.5, marginTop: 4 }}>
                    {t("envNote")}
                    {a.envRelocate.note ? ` —— ${a.envRelocate.note}` : ""}
                  </div>
                </>
              }
            />
          )}
          {a.ignored.length > 0 && (
            <KV
              k={t("rowRunning")}
              v={
                <span style={{ color: "var(--muted)", fontSize: 11.5 }}>
                  {t("ignoredProcs", { list: a.ignored.join(", ") })}
                </span>
              }
            />
          )}
          {a.note && <KV k={t("rowNote")} v={a.note} />}
          {st !== "orphan" && a.detected && (
            <div className="purgebar">
              <span className="hint">
                {a.running.length > 0 ? t("purgeRunning") : t("purgeHint")}
              </span>
              <button
                className="btn sm dangerghost"
                disabled={purging || a.running.length > 0}
                onClick={() => onPurge(a.id)}
              >
                {purging ? t("purging") : t("purgeBtn")}
              </button>
            </div>
          )}
          {a.custom && (
            <div className="purgebar">
              <span className="hint">{t("removeCustomHint")}</span>
              <button
                className="btn sm dangerghost"
                onClick={() => onRemoveCustom(a.id)}
              >
                {t("removeCustomBtn")}
              </button>
            </div>
          )}
        </div>
      </details>
    </section>
  );
}

// ---------------------------------------------------------------- 目标盘

function isSelected(d: DriveInfo, destRoot: string): boolean {
  if (!destRoot) return false;
  if (d.letter.includes("\\")) {
    return destRoot.slice(0, 2).toUpperCase() === d.letter.slice(0, 2).toUpperCase();
  }
  const m = d.letter.replace(/[\\/]+$/, "");
  return destRoot === m || destRoot.startsWith(m + "/");
}

function deriveRootOf(d: DriveInfo, cur: string): string {
  // 换位置时把原来的最后一段（一般就是 `AgentCache`）带过去，省得用户重打。
  const leaf = cur.split(/[\\/]/).filter(Boolean).pop() ?? "AgentCache";
  const sep = d.letter.includes("\\") ? "\\" : "/";
  return d.letter.replace(/[\\/]+$/, "") + sep + leaf;
}

function DriveBtn({ d, on, onPick }: { d: DriveInfo; on: boolean; onPick: () => void }) {
  const full = d.usedPercent >= 92;
  return (
    <button
      className={`drive${on ? " on" : ""}${full ? " full" : ""}`}
      onClick={onPick}
      title={d.isSystem ? "系统盘，不建议往这里写" : undefined}
    >
      <span className="dtop">
        <b>{d.letter}</b>
        <span className="dmeta">{t("driveFreeText", { n: d.freeText })}</span>
        {(d.isDefaultTarget || d.isSystem) && (
          <span className={`dtag${d.isSystem ? " muted" : ""}`}>
            {d.isSystem ? "系统盘" : "推荐"}
          </span>
        )}
      </span>
      <span className="dbar">
        <i style={{ width: `${d.usedPercent}%` }} />
      </span>
    </button>
  );
}

// ---------------------------------------------------------------- 迁移

function MigratePanel({
  a,
  drives,
  destRoot,
  onDestRoot,
  plan,
  planErr,
  planning,
  onOpen,
  running,
  progress,
  report,
  log,
  onRun,
  onCancel,
  withEnv,
  setWithEnv,
}: {
  a: DetectedAgent;
  drives: DrivesPayload | null;
  destRoot: string;
  onDestRoot: (v: string) => void;
  plan: Plan | null;
  planErr: string | null;
  planning: boolean;
  onOpen: (p: string) => void;
  running: boolean;
  progress: Progress | null;
  report: MigrateReport | null;
  log: string[];
  onRun: () => void;
  onCancel: () => void;
  withEnv: boolean;
  setWithEnv: (v: boolean) => void;
}) {
  const can = !!plan && plan.blockers.length === 0 && !running;
  const method = plan?.method ?? report?.method ?? a.strategy.kind;
  const isEnv = method === "env";
  const isArg = method === "launch_arg";

  const doneSteps = new Set(
    (report?.steps ?? []).filter((s) => s.ok).map((s) => nameToStep(s.name)),
  );
  const nowStep = progress?.step ?? "";

  return (
    <section className="panel">
      <div className="phead">
        <h2>{t("destTitle")}</h2>
        <span className="sub">{t("destSub")}</span>
      </div>

      {!drives ? (
        <div className="hintline">
          <span className="spin" />
          {t("readingDisks")}
        </div>
      ) : (
        <>
          <div className="drives">
            {drives.drives.map((d) => (
              <DriveBtn
                key={d.letter}
                d={d}
                on={isSelected(d, destRoot)}
                onPick={() => onDestRoot(deriveRootOf(d, destRoot))}
              />
            ))}
          </div>

          <div className="destrow">
            <span className="klabel">{t("rowDestPath")}</span>
            <div className="field">
              <input
                type="text"
                value={destRoot}
                onChange={(e) => onDestRoot(e.target.value)}
                placeholder="例如 E:\AgentCache"
              />
              <button
                className="btn sm"
                onClick={() => drives.defaultDestRoot && onDestRoot(drives.defaultDestRoot)}
              >
                {t("useDefault")}
              </button>
              <button className="btn sm" onClick={() => destRoot && onOpen(destRoot)}>
                {t("open")}
              </button>
            </div>
          </div>

          {planning && (
            <div className="hintline">
              <span className="spin" />
              {t("planning")}
            </div>
          )}

          {planErr && (
            <div className="note danger" style={{ marginTop: 10 }}>
              {t("planFailed")}
              {planErr}
            </div>
          )}

          {plan && !planning && (
            <>
              {plan.blockers.length > 0 ? (
                <div className="note danger" style={{ marginTop: 10 }}>
                  <b>还不能迁移 —— 先处理这些：</b>
                  <ul>
                    {plan.blockers.map((b) => (
                      <li key={b}>{b}</li>
                    ))}
                  </ul>
                  <div style={{ marginTop: 6, opacity: 0.85 }}>
                    窗口关掉不算退出 —— 托盘图标右键退出
                    {a.running.length > 0
                      ? "，或点右上角「结束进程」。"
                      : "，或在任务管理器里结束占用它的程序。"}
                  </div>
                </div>
              ) : (
                <div className="hintline">
                  <span className="pill ok">就绪</span>
                  <span>
                    占用 {human(plan.srcMeasure.bytes)} · 目标盘可用 {human(plan.destFree)}
                    {typeof plan.largeFiles === "number" && plan.largeFiles > 0 && (
                      <> · {plan.largeFiles} 个大文件{plan.largeFilesCapped ? "（下限）" : ""}</>
                    )}
                    {" · "}落点 <span className="mono">{plan.dest}</span>
                  </span>
                </div>
              )}

              {plan.warnings.length > 0 && (
                <div className="note warn" style={{ marginTop: 8 }}>
                  <ul style={{ margin: 0, paddingLeft: 18 }}>
                    {plan.warnings.map((w) => (
                      <li key={w}>{w}</li>
                    ))}
                  </ul>
                </div>
              )}
            </>
          )}

          {a.envRelocate && !isEnv && (
            <label className="checkrow">
              <input
                type="checkbox"
                checked={withEnv}
                disabled={running}
                onChange={(e) => setWithEnv(e.target.checked)}
              />
              <span>{t("withEnvLabel")}</span>
            </label>
          )}
          {isEnv && plan?.envVar && (
            <div className="note info" style={{ marginTop: 8 }}>
              {t("autoEnvNote", { var: plan.envVar })}
            </div>
          )}

          <div className="actionrow">
            <button className="btn pri lg" disabled={!can} onClick={onRun}>
              {running ? (
                <>
                  <span className="spin" style={{ borderTopColor: "#fff", borderColor: "rgba(255,255,255,.4)" }} />
                  {t("runningStateBadge")}
                </>
              ) : (
                t("startMigrate")
              )}
            </button>
            {running && (
              <button className="btn" onClick={onCancel}>
                取消
              </button>
            )}
            <span className="hint">
              {running
                ? "不要关闭应用，也不要打开被迁移的 Agent"
                : plan?.blockers.length
                  ? "先按上面的提示处理"
                  : isArg
                    ? t("runHintArg")
                    : isEnv
                      ? t("runHintEnv")
                      : "点击后还会再确认一次"}
            </span>
          </div>

          {(running || progress) && (
            <div className="progressbox">
              <div className="bar-prog">
                <i style={{ width: `${progress?.percent ?? 3}%` }} />
              </div>
              <div className="progtext">
                {progress
                  ? `${STEP_LABEL[progress.step] ?? progress.step} · ${progress.detail}`
                  : "准备中…"}
              </div>
              <div className="steps">
                {stepOrderFor(method).map((s) => {
                  const cls = doneSteps.has(s) ? "done" : nowStep === s ? "now" : "";
                  return (
                    <span key={s} className={`step ${cls}`}>
                      {STEP_LABEL[s]}
                    </span>
                  );
                })}
              </div>
            </div>
          )}

          {report && (
            <div
              className={`note ${report.ok ? "ok" : report.rolledBack ? "warn" : "danger"}`}
              style={{ marginTop: 12 }}
            >
              {report.ok ? (
                report.method === "env" ? (
                  <>
                    <b>迁移完成。</b>数据在 <span className="mono">{report.dest}</span>，环境变量{" "}
                    <span className="mono">{report.envVar}</span> 已指向它（重启终端 / 应用后生效），
                    原路径不再保留目录联接。确认应用一切正常后，可以在「快照」里把它删掉回收空间。
                  </>
                ) : report.method === "launch_arg" ? (
                  <>
                    <b>迁移完成。</b>数据在 <span className="mono">{report.dest}</span>，
                    快捷方式已改为带启动参数（重启应用后生效），原路径不再保留联接。
                    确认应用一切正常后，可以在「快照」里把它删掉回收空间。
                  </>
                ) : (
                  <>
                    <b>迁移完成。</b>数据在 <span className="mono">{report.dest}</span>，原路径已成为联接。
                    确认应用一切正常后，可以在「快照」里把它删掉回收空间。
                  </>
                )
              ) : report.rolledBack ? (
                <>
                  <b>迁移失败，已自动回滚</b> —— 原目录已改回原名，没有动你的数据。
                  <div style={{ marginTop: 4 }}>{report.error}</div>
                </>
              ) : (
                <>
                  <b>迁移失败（未回滚）</b>
                  <div style={{ marginTop: 4 }}>{report.error}</div>
                  {report.steps.length > 0 && (
                    <div style={{ marginTop: 6, opacity: 0.85 }}>
                      目标盘里的副本是<b>有效增量</b>，下次重试会接着补，不用删。
                    </div>
                  )}
                </>
              )}
              {report.steps.length > 0 && (
                <div className="steps" style={{ marginTop: 8 }}>
                  {report.steps.map((s) => (
                    <span key={s.name} className={`step ${s.ok ? "done" : "fail"}`} title={s.detail}>
                      {s.ok ? "✓" : "✕"} {s.name}
                    </span>
                  ))}
                </div>
              )}
            </div>
          )}

          {log.length > 0 && (
            <details className="adv">
              <summary>{t("logToggle", { n: log.length })}</summary>
              <pre className="log">{log.join("\n")}</pre>
            </details>
          )}
        </>
      )}
    </section>
  );
}

function nameToStep(name: string): string {
  switch (name) {
    case "复制":
      return "copying";
    case "校验":
      return "verifying";
    case "快照":
      return "snapshotting";
    case "建联接":
      return "linking";
    case "环境变量":
      return "env";
    case "启动参数":
      return "launch-arg";
    case "验证联接":
    case "验证":
      return "verifying-link";
    default:
      return "";
  }
}

// ---------------------------------------------------------------- 快照

function SnapshotPanel(props: {
  snaps: Snapshot[];
  nameOf: (id: string) => string;
  rolling: boolean;
  onRollback: (id: string) => void;
  onDelete: (s: Snapshot) => void;
}) {
  const { snaps, nameOf, rolling, onRollback, onDelete } = props;
  const total = snaps.reduce((n, s) => n + s.measure.bytes, 0);

  return (
    <section className="panel">
      <div className="phead">
        <h2>{t("snapshotsTitle")}</h2>
        <span className="sub">{t("snapshotsSub")}</span>
      </div>
      {snaps.length === 0 ? (
        <div className="empty small">{t("noSnapshots")}</div>
      ) : (
        <>
          <div>
            {snaps.map((s) => (
              <div key={s.path} className="srow">
                <div className="sleft">
                  <AgentIcon id={s.agentId} name={nameOf(s.agentId)} size={22} />
                  <div>
                    <div className="sname">
                      <b>{nameOf(s.agentId)}</b>
                      <span className="mono">{s.name}</span>
                    </div>
                    <div className="smeta mono">
                      {human(s.measure.bytes)} · {s.measure.files.toLocaleString()}
                      {t("filesUnit")} · {s.created}
                    </div>
                  </div>
                </div>
                <div className="sactions">
                  <button className="btn sm" disabled={rolling} onClick={() => onRollback(s.agentId)}>
                    {t("rollbackBtn")}
                  </button>
                  <button className="btn sm dangerghost" onClick={() => onDelete(s)}>
                    {t("deleteSnapBtn")}
                  </button>
                </div>
              </div>
            ))}
          </div>
          <div className="note warn" style={{ marginTop: 12 }}>
            {t("snapHint", { n: snaps.length, size: human(total) })}
          </div>
        </>
      )}
    </section>
  );
}

// ---------------------------------------------------------------- 历史

function HistoryPanel({
  history,
  nameOf,
  showAll,
  onToggleAll,
  onClear,
}: {
  history: {
    items: {
      type?: string;
      ts: string;
      agent: string;
      src?: string;
      dest?: string;
      ok?: boolean;
      error?: string | null;
      rolledBack?: boolean;
      snapshot?: string | null;
      var?: string;
      action?: string;
      detail?: string;
    }[];
    path: string;
  } | null;
  nameOf: (id: string) => string;
  showAll: boolean;
  onToggleAll: () => void;
  onClear?: () => void;
}) {
  const all = history?.items ?? [];
  const [query, setQuery] = useState("");
  const [filter, setFilter] = useState<"all" | "migrate" | "env" | "failed">("all");
  const q = query.trim().toLowerCase();
  const items = all.filter((it) => {
    if (filter === "migrate" && it.type === "env") return false;
    if (filter === "env" && it.type !== "env") return false;
    if (filter === "failed" && it.ok !== false) return false;
    if (!q) return true;
    return [it.agent, it.src, it.dest, it.var, it.detail, it.error, it.ts]
      .filter(Boolean)
      .some((s) => String(s).toLowerCase().includes(q));
  });

  return (
    <section className="panel">
      <div className="phead">
        <h2>{t("historyTitle")}</h2>
        <span className="sub">{t("historySub")}</span>
      </div>

      {all.length > 0 && (
        <div className="hfilter">
          <div className="search">
            <svg viewBox="0 0 16 16" fill="none" aria-hidden="true">
              <circle cx="7" cy="7" r="4.6" stroke="currentColor" strokeWidth="1.4" />
              <path d="M10.4 10.4 13.5 13.5" stroke="currentColor" strokeWidth="1.4" />
            </svg>
            <input
              type="text"
              placeholder={t("searchPh")}
              value={query}
              onChange={(e) => setQuery(e.target.value)}
            />
          </div>
          <div className="chips">
            {(
              [
                ["all", t("filterAll")],
                ["migrate", t("filterMigrate")],
                ["env", t("filterEnv")],
                ["failed", t("filterFailed")],
              ] as const
            ).map(([key, label]) => (
              <button
                key={key}
                className={`chip${filter === key ? " on" : ""}`}
                onClick={() => setFilter(key)}
              >
                {label}
              </button>
            ))}
          </div>
        </div>
      )}

      {all.length === 0 ? (
        <div className="empty small">{t("noRecords")}</div>
      ) : items.length === 0 ? (
        <div className="empty small">{t("noMatch", { q: query || filter })}</div>
      ) : (
        <div>
          {items.map((it, i) => {
            const isEnv = it.type === "env";
            return (
              <div key={`${it.ts}-${i}`} className="hrow">
                {isEnv ? (
                  <>
                    <div className="hhead">
                      <span className="badge b-gray">{t("badgeEnv")}</span>
                      <span className="ts">{it.ts}</span>
                      <span className="agentcell">
                        <AgentIcon id={it.agent} name={nameOf(it.agent)} size={16} />
                        <b>{nameOf(it.agent)}</b>
                      </span>
                    </div>
                    <div className="mono sub" style={{ marginTop: 3 }}>
                      {it.var} —— {it.action}
                    </div>
                    {it.detail && <div className="sub" style={{ marginTop: 2 }}>{it.detail}</div>}
                  </>
                ) : (
                  <>
                    <div className="hhead">
                      <span className={it.ok ? "badge b-ok" : "badge b-danger"}>
                        {it.ok ? t("ok") : t("fail")}
                      </span>
                      <span className="ts">{it.ts}</span>
                      <span className="agentcell">
                        <AgentIcon id={it.agent} name={nameOf(it.agent)} size={16} />
                        <b>{nameOf(it.agent)}</b>
                      </span>
                    </div>
                    <div className="mono sub" style={{ marginTop: 3, wordBreak: "break-all" }}>
                      {it.src} → {it.dest}
                    </div>
                    {it.error && (
                      <div className="errline" style={{ marginTop: 3 }}>
                        {it.error}
                        {it.rolledBack && t("autoRolledBack")}
                      </div>
                    )}
                  </>
                )}
              </div>
            );
          })}
        </div>
      )}

      {all.length > 0 && (
        <>
          <div className="histfoot">
            <button className="btn sm" onClick={onToggleAll}>
              {showAll ? t("recent15") : t("viewAll")}
            </button>
            {onClear && (
              <button className="btn sm dangerghost" onClick={onClear}>
                {t("clearHistory")}
              </button>
            )}
          </div>
          <div className="histpath mono">{history?.path}</div>
        </>
      )}
    </section>
  );
}