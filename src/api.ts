/**
 * Tauri 命令封装。
 *
 * 所有实际逻辑都在 `acm-core` 里，这里只负责把参数递过去、把结果取回来。
 * 命令名必须与 `src-tauri/src/lib.rs` 里 `generate_handler!` 注册的一致。
 *
 * `VITE_DEMO_MODE=1` 时全部走 `demo.ts` 的假数据 —— 这样界面能脱离 Rust 壳
 * 在浏览器里渲染，方便截图、评审和调样式（改 CSS 不用每次等 cargo 编译）。
 */

import { invoke } from "@tauri-apps/api/core";
import { listen, type UnlistenFn } from "@tauri-apps/api/event";
import * as demoData from "./demo";
import type {
  AgentDef,
  DetectedAgent,
  DrivesPayload,
  Measure,
  MigrateReport,
  Plan,
  Progress,
  PurgeItem,
  PurgeReport,
  Snapshot,
} from "./types";

/** 是否演示模式（界面右上角会显示角标，避免和真实数据混淆）。 */
export const DEMO: boolean = import.meta.env.VITE_DEMO_MODE === "1";

/** 检测全部 Agent。`measure=false` 时只判存在性（很快）。 */
export function detect(measure: boolean, only?: string): Promise<DetectedAgent[]> {
  if (DEMO) {
    const list = only ? demoData.AGENTS.filter((a) => a.id === only) : demoData.AGENTS;
    // 演示模式里「不量体积」就把体积清零，忠实模拟真机的两段式加载
    const out = measure
      ? list
      : list.map((a) => ({ ...a, total: { files: 0, bytes: 0, capped: false } }));
    return Promise.resolve(out);
  }
  return invoke("detect", { measure, only: only ?? null });
}

export function listAgents(): Promise<AgentDef[]> {
  if (DEMO) return Promise.resolve(demoData.DEFS);
  return invoke("list_agents");
}

export function drives(): Promise<DrivesPayload> {
  if (DEMO) return Promise.resolve(demoData.DRIVES);
  return invoke("drives");
}

/** 生成迁移计划 —— 不会动任何文件。 */
export function plan(agentId: string, destRoot: string): Promise<Plan> {
  if (DEMO) return Promise.resolve(demoData.demoPlan(agentId, destRoot));
  return invoke("plan", { agentId, destRoot });
}

export function migrateAgent(
  agentId: string,
  destRoot: string,
  withEnv = false,
): Promise<MigrateReport> {
  if (DEMO) {
    // 播放一遍进度，让界面上的步骤条和日志真的动起来
    demoData.PROGRESS_SEQ.forEach((p, i) => {
      setTimeout(() => demoHandlers.forEach((h) => h(p)), i * 260);
    });
    return new Promise((r) =>
      setTimeout(() => r({ ...demoData.REPORT, src: demoData.demoPlan(agentId, destRoot).src }), 2400),
    );
  }
  return invoke("migrate_agent", { agentId, destRoot, withEnv });
}

export function rollback(agentId: string): Promise<string> {
  if (DEMO) return Promise.resolve(`已回滚：${agentId}（演示模式，没有真的动文件）`);
  return invoke("rollback", { agentId });
}

/** 设置/删除 Agent 官方支持的重定位环境变量（持久、用户级）。 */
export function setEnv(
  agentId: string,
  destRoot: string | null,
  unset: boolean,
): Promise<string> {
  if (DEMO) {
    return Promise.resolve(
      `已${unset ? "删除" : "设置"}环境变量（演示模式，没有真的动注册表）`,
    );
  }
  return invoke("env_set", { agentId, destRoot, unset });
}

/** 修复模式：目标数据还在但链接坏了/丢了，只重建链接不复制数据。 */
export function repair(
  agentId: string,
  destRoot: string,
): Promise<import("./types").RepairReport> {
  if (DEMO) {
    return Promise.resolve({
      ok: true,
      agentId,
      src: "C:\\demo\\.agent",
      dest: "D:\\AgentCache\\.agent",
      action: "rebuilt",
      detail: "（演示）坏链接已重建，穿过链接读到 3 个条目",
    });
  }
  return invoke("repair", { agentId, destRoot });
}

/** 清理缓存：把该 Agent 的数据目录 / 更新器目录整体移入回收站。
 *
 * `preview = true` 时只列清单不动文件（确认框里展示用）。
 */
export function purgeAgent(agentId: string, preview = false): Promise<PurgeReport> {
  if (DEMO) {
    const def = demoData.DEFS.find((d) => d.id === agentId);
    const items: PurgeItem[] = (def?.paths ?? []).map((t, i) => ({
      path: t.replace("%APPDATA%", "C:\\Users\\demo\\AppData\\Roaming").replace("%LOCALAPPDATA%", "C:\\Users\\demo\\AppData\\Local"),
      label: i === 0 ? "主数据目录" : "附带目录（多为配置）",
      bytes: i === 0 ? 3.42 * 1024 ** 3 : 1939,
      files: i === 0 ? 1204 : 2,
      capped: false,
      action: preview ? "pending" : "trashed",
      note: null,
    }));
    return Promise.resolve({
      ok: true,
      items,
      freed: preview ? 0 : items.reduce((s, it) => s + it.bytes, 0),
      freedText: preview ? "" : "3.42 GB",
      problems: [],
    });
  }
  return invoke("purge_agent", { agentId, preview });
}

/** 精确统计（不设上限）：列表里的数是「扫到上限为止」的下限，这个给准数。
 *
 * 大目录可能要几十秒到几分钟 —— 调用方必须配 loading 态。
 */
export function measureAgent(
  agentId: string,
): Promise<{ total: Measure; paths: { resolved: string; bytes: number; files: number }[] }> {
  if (DEMO) {
    const a = demoData.AGENTS.find((x) => x.id === agentId);
    const total = a?.total ?? { files: 0, bytes: 0, capped: false };
    return Promise.resolve({
      total: { ...total, capped: false },
      paths: (a?.paths ?? []).map((p) => ({
        resolved: p.resolved,
        bytes: p.measure.bytes,
        files: p.measure.files,
      })),
    });
  }
  return invoke("measure_agent", { agentId });
}

export function cancelMigrate(): Promise<void> {
  if (DEMO) return Promise.resolve();
  return invoke("cancel_migrate");
}

export function snapshots(): Promise<Snapshot[]> {
  if (DEMO) return Promise.resolve(demoData.SNAPSHOTS);
  return invoke("snapshots");
}

/** 迁移历史（history.jsonl，新的在前）。 */
export function history(all = false): Promise<{
  items: {
    ts: string;
    agent: string;
    src: string;
    dest: string;
    ok: boolean;
    error?: string | null;
    rolledBack?: boolean;
    snapshot?: string | null;
  }[];
  path: string;
}> {
  if (DEMO) {
    return Promise.resolve({
      items: [
        {
          ts: "2026-10-17T00:00:00",
          agent: "codex",
          src: "C:\\demo\\.codex",
          dest: "D:\\AgentCache\\codex",
          ok: true,
          rolledBack: false,
        },
      ],
      path: "C:\\demo\\history.jsonl",
    });
  }
  return invoke("history", { all });
}

/** 清空迁移历史（整份日志文件删掉；迁移结果、联接、快照都不动）。 */
export function clearHistory(): Promise<number> {
  if (DEMO) return Promise.resolve(1);
  return invoke<{ removed: number }>("clear_history").then((r) => r.removed);
}

export function deleteSnapshot(
  path: string,
  permanent: boolean,
): Promise<{ ok: boolean; freed: number; freedText: string }> {
  if (DEMO) {
    return Promise.resolve({ ok: true, freed: 3.42 * 1024 ** 3, freedText: "3.42 GB" });
  }
  return invoke("delete_snapshot", { path, permanent });
}

export interface KillReport {
  killed: string[];
  failed: { name: string; reason: string }[];
  notRunning: string[];
}

/** 结束某个 Agent 的进程（后台服务不杀）。 */
export function closeAgent(agentId: string): Promise<KillReport> {
  if (DEMO) {
    return Promise.resolve({ killed: ["codex.exe"], failed: [], notRunning: [] });
  }
  return invoke<KillReport>("close_agent", { agentId });
}

export interface LaunchArgsReport {
  dest: string;
  changed: { path: string; before: string; after: string }[];
  skipped: string[];
  problems: string[];
  backup: string | null;
}

/** 改用启动参数（--user-data-dir）：改快捷方式，原值自动备份。 */
export function applyLaunchArgs(agentId: string, destRoot: string): Promise<LaunchArgsReport> {
  if (DEMO) {
    return Promise.resolve({
      dest: `${destRoot}/${agentId}`,
      changed: [
        {
          path: "C:\\Users\\demo\\Desktop\\Trae CN.lnk",
          before: "",
          after: `--user-data-dir=${destRoot}/${agentId}`,
        },
      ],
      skipped: [],
      problems: [],
      backup: "C:\\demo\\lnk-backup",
    });
  }
  return invoke<LaunchArgsReport>("apply_launch_args", { agentId, destRoot });
}

/** 还原上次备份的快捷方式参数。 */
export function restoreLaunchArgs(agentId: string): Promise<{ restored: number; backup: string }> {
  if (DEMO) return Promise.resolve({ restored: 1, backup: "C:\\demo\\lnk-backup" });
  return invoke("restore_launch_args", { agentId });
}

/** 把任意文件夹登记为「自定义目录」（任意 Agent / 工具的数据目录，用目录联接迁移）。 */
export function addCustomDir(path: string, name?: string): Promise<AgentDef> {
  if (DEMO) return Promise.reject(new Error("演示模式不能真的添加目录"));
  return invoke<AgentDef>("add_custom_dir", { path, name: name?.trim() || null });
}

/** 从列表里移除自定义目录（只改 custom.toml，不动数据与已建立的联接）。 */
export function removeCustomDir(agentId: string): Promise<boolean> {
  if (DEMO) return Promise.resolve(true);
  return invoke<boolean>("remove_custom_dir", { agentId });
}

/** 打开系统「选择文件夹」对话框；取消返回 null。 */
export function pickFolder(title?: string): Promise<string | null> {
  if (DEMO) return Promise.resolve("C:\\Users\\demo\\.myagent");
  return invoke<string | null>("pick_folder", { title: title ?? null });
}

export function openPath(path: string): Promise<void> {
  if (DEMO) {
    console.info("[demo] 打开路径：", path);
    return Promise.resolve();
  }
  return invoke("open_path", { path });
}

export function version(): Promise<{ app: string; core: string }> {
  if (DEMO) return Promise.resolve({ app: "0.1.0-demo", core: "0.1.0" });
  return invoke("version");
}

/** 演示模式的进度订阅者（没有真实的 Tauri 事件源，用本地数组转发）。 */
const demoHandlers: ((p: Progress) => void)[] = [];

/** 订阅迁移进度。返回取消订阅的函数。 */
export function onProgress(cb: (p: Progress) => void): Promise<UnlistenFn> {
  if (DEMO) {
    demoHandlers.push(cb);
    return Promise.resolve(() => {
      const i = demoHandlers.indexOf(cb);
      if (i >= 0) demoHandlers.splice(i, 1);
    });
  }
  return listen<Progress>("migrate-progress", (e) => cb(e.payload));
}

/** 命名空间形式的导出 —— 组件里写 `api.detect(...)` 更像「这是一个后端接口」。 */
export const api = {
  DEMO,
  detect,
  listAgents,
  drives,
  plan,
  migrateAgent,
  cancelMigrate,
  rollback,
  repair,
  setEnv,
  purgeAgent,
  closeAgent,
  applyLaunchArgs,
  restoreLaunchArgs,
  measureAgent,
  snapshots,
  history,
  clearHistory,
  deleteSnapshot,
  addCustomDir,
  removeCustomDir,
  pickFolder,
  openPath,
  version,
  onProgress,
};
