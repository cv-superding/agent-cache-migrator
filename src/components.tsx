/**
 * 共享的小组件。刻意不引 UI 库 —— 手写 CSS + 这几个组件就够了。
 */

import { useEffect, useMemo, useRef, useState } from "react";
import type { ReactNode } from "react";
import type { DetectedAgent } from "./types";
import { agentState, human } from "./types";
import { t, useLang, LangSwitch, stateLabelL } from "./i18n";
import { AgentIcon, AppMark } from "./icons";

// ---------------------------------------------------------------- 侧栏

export function Sidebar({
  agents,
  selected,
  scanning,
  onPick,
  onRescan,
  version,
}: {
  agents: DetectedAgent[];
  selected: string | null;
  scanning: boolean;
  onPick: (id: string) => void;
  onRescan: () => void;
  version?: string;
}) {
  useLang(); // 语言切换时重渲染
  const [query, setQuery] = useState("");
  const [showAbsent, setShowAbsent] = useState(false);
  const navRef = useRef<HTMLDivElement>(null);
  // 打开时始终从列表顶部开始（避免 WebView 恢复上次的滚动位置，把第一项切掉半截）
  useEffect(() => {
    if (navRef.current) navRef.current.scrollTop = 0;
  }, []);

  const q = query.trim().toLowerCase();
  const match = (a: DetectedAgent) => !q || a.name.toLowerCase().includes(q) || a.id.toLowerCase().includes(q);

  const present = useMemo(() => agents.filter((a) => a.detected), [agents]);
  const agentsOn = present.filter((a) => a.category !== "cache" && a.installed !== false && match(a));
  const orphans = present.filter((a) => a.category !== "cache" && a.installed === false && match(a));
  const cachesOn = present.filter((a) => a.category === "cache" && match(a));
  const absent = agents.filter((a) => !a.detected && match(a));
  const presentShown = agentsOn.length + orphans.length + cachesOn.length;
  const showAbsentList = q ? absent.length > 0 : showAbsent;

  const sizeOf = (a: DetectedAgent) =>
    a.total.bytes > 0 ? `${a.total.capped ? "≥" : ""}${human(a.total.bytes)}` : "";

  const renderItem = (a: DetectedAgent, extra = "") => (
    <button
      key={a.id}
      className={`item${selected === a.id ? " on" : ""}${extra}`}
      onClick={() => onPick(a.id)}
      title={a.paths.map((p) => p.resolved).join("\n") || a.name}
    >
      <AgentIcon id={a.id} name={a.name} size={22} />
      <span className="nm">{a.name}</span>
      <span className="sz">{sizeOf(a)}</span>
      {a.detected && (
        <span
          className={`dot ${a.running.length > 0 ? "running" : agentState(a)}`}
          title={
            a.running.length > 0
              ? t("runningTip", { list: a.running.join(", ") })
              : stateLabelL(agentState(a))
          }
        />
      )}
    </button>
  );

  return (
    <aside className="side">
      <div className="brand">
        <AppMark size={32} />
        <div className="brandtx">
          <b>AgentCache</b>
          <span>{t("brandSub")}</span>
        </div>
      </div>

      <div className="search">
        <svg viewBox="0 0 16 16" fill="none" aria-hidden="true">
          <circle cx="7" cy="7" r="4.6" stroke="currentColor" strokeWidth="1.4" />
          <path d="M10.4 10.4 13.5 13.5" stroke="currentColor" strokeWidth="1.4" />
        </svg>
        <input
          type="text"
          placeholder={t("searchAgent")}
          value={query}
          onChange={(e) => setQuery(e.target.value)}
        />
      </div>

      <div className="nav" ref={navRef}>
        <div className="navlabel">
          <span>
            {q
              ? `${presentShown + absent.length} 项匹配`
              : t("detectedSummary", { n: present.length, total: agents.length })}
          </span>
          {scanning && <span className="spin" />}
        </div>

        {presentShown === 0 && !scanning && !q && (
          <div className="empty small">{t("noneDetected")}</div>
        )}

        {agentsOn.map((a) => renderItem(a))}

        {orphans.length > 0 && (
          <>
            <div className="navlabel">{t("groupOrphans", { n: orphans.length })}</div>
            {orphans.map((a) => renderItem(a, " orph"))}
          </>
        )}

        {cachesOn.length > 0 && (
          <>
            <div className="navlabel">{t("groupCaches", { n: cachesOn.length })}</div>
            {cachesOn.map((a) => renderItem(a))}
          </>
        )}

        {!q && absent.length > 0 && (
          <button
            className={`navtoggle${showAbsent ? " open" : ""}`}
            onClick={() => setShowAbsent((v) => !v)}
          >
            <span className="chev">▸</span>
            {t("absentToggle", { n: absent.length })}
          </button>
        )}

        {showAbsentList && absent.length > 0 && (
          <>
            {q && <div className="navlabel">{t("notInstalled", { n: absent.length })}</div>}
            {absent.map((a) => renderItem(a, " off"))}
          </>
        )}
      </div>

      <div className="sidefoot">
        <button className="btn sm ghost" onClick={onRescan} disabled={scanning} title={t("rescan")}>
          <svg viewBox="0 0 16 16" width="12" height="12" fill="none" aria-hidden="true">
            <path
              d="M13 8a5 5 0 1 1-1.46-3.54M13 2.5V5H10.5"
              stroke="currentColor"
              strokeWidth="1.4"
              strokeLinecap="round"
              strokeLinejoin="round"
            />
          </svg>
          {scanning ? t("scanning") : t("rescan")}
        </button>
        <LangSwitch />
        <span className="sp" />
        {version && <span className="mono">v{version}</span>}
      </div>
    </aside>
  );
}

// ---------------------------------------------------------------- 确认弹窗

export function Confirm({
  title,
  okText,
  danger,
  extra,
  onCancel,
  onOk,
  children,
}: {
  title: string;
  okText: string;
  danger?: boolean;
  /** 次要动作（如「移入回收站」）—— 介于取消与主按钮之间 */
  extra?: { text: string; onOk: () => void };
  onCancel: () => void;
  onOk: () => void;
  children: ReactNode;
}) {
  return (
    <div className="modal" onClick={onCancel}>
      <div className="modalcard" onClick={(e) => e.stopPropagation()}>
        <div className={`modalhead${danger ? " danger" : ""}`}>
          <span className="modaldot" />
          {title}
        </div>
        <div className="modalbody">{children}</div>
        <div className="modalfoot">
          <button className="btn" onClick={onCancel}>
            {t("cancel")}
          </button>
          {extra && (
            <button
              className="btn"
              onClick={() => {
                const f = extra.onOk;
                onCancel(); // 次要动作也要关掉对话框，否则弹窗会一直压在界面上
                f();
              }}
            >
              {extra.text}
            </button>
          )}
          <button className={`btn pri${danger ? " dangerSolid" : ""}`} onClick={onOk}>
            {okText}
          </button>
        </div>
      </div>
    </div>
  );
}

// ---------------------------------------------------------------- Toast

export interface ToastItem {
  id: number;
  msg: string;
  detail?: string;
  err?: boolean;
}

export function Toast({ items }: { items: ToastItem[] }) {
  if (items.length === 0) return null;
  return (
    <div className="toast">
      {items.map((t) => (
        <div key={t.id} className={`t${t.err ? " err" : ""}`}>
          <span className="ti" aria-hidden>
            {t.err ? "!" : "✓"}
          </span>
          <div className="tx">
            {t.msg}
            {t.detail && <div className="d">{t.detail}</div>}
          </div>
        </div>
      ))}
    </div>
  );
}