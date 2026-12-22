//! 数据模型：注册表（输入）与检测结果（输出）。
//!
//! 输入侧对应 `agents.toml`；输出侧是给界面直接用的形状。
//! 两侧都 `Serialize`，方便 CLI 出 JSON、Tauri 直接透给前端。

use serde::{Deserialize, Serialize};
use std::path::PathBuf;

// ============================================================ 输入：注册表

#[derive(Debug, Clone, Deserialize, Serialize)]
pub struct RegistryFile {
    pub schema_version: u32,
    #[serde(default, rename = "agent")]
    pub agents: Vec<AgentDef>,
}

/// 一个 Agent 的声明。字段全部带默认值 —— 配置文件是给人手写、手改的，
/// 少写一个字段不该直接报错。
///
/// 🔴 `rename_all(serialize = "camelCase")` 是**只针对序列化**的：
/// 读 `agents.toml` 时字段名仍是蛇形（`env_relocate`，TOML 的惯例），
/// 但发给前端时变成驼峰（`envRelocate`），跟别的输出模型保持一致。
/// 用普通的 `rename_all` 会顺手改掉反序列化侧，导致配置读不出来。
#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(rename_all(serialize = "camelCase"))]
pub struct AgentDef {
    pub id: String,
    pub name: String,
    #[serde(default)]
    pub vendor: Option<String>,

    /// `electron` | `cli` | `generic`
    #[serde(default = "d_kind")]
    pub kind: String,

    /// 分类：`agent`（默认，真的是个 Agent/助手）| `cache`（纯缓存 / 工具链目录，
    /// 不是 Agent，比如 npm 缓存）。界面据此分组，别把它们混在一个「Agent」列表里。
    #[serde(default = "d_category")]
    pub category: String,

    /// 迁移建议等级：`safe` | `normal` | `special` | `system`
    #[serde(default = "d_class")]
    pub class: String,

    /// 数据目录模板，支持 `~` / `%APPDATA%` / `%LOCALAPPDATA%` / `%USERPROFILE%`
    #[serde(default)]
    pub paths: Vec<String>,

    /// Electron 更新器目录名前缀（在 `%LOCALAPPDATA%` 下）。**仅用于检测**。
    #[serde(default)]
    pub updater: Vec<String>,

    /// 该应用**官方支持**的数据目录重定位开关
    #[serde(default)]
    pub env_relocate: Option<EnvRelocate>,

    /// Chromium / Electron 的启动参数重定位（`--user-data-dir={dest}`）。
    ///
    /// `{dest}` 会被替换成这台机器上的目标目录。**比联接更干净**：原路径什么都不留，
    /// 也不怕应用更新时重建目录把联接覆盖掉。代价是要改快捷方式（桌面 / 开始菜单 /
    /// 任务栏），所以必须配 [`AgentDef::shortcut_exes`] 才能自动认出该改哪几个。
    #[serde(default)]
    pub launch_args: Vec<String>,

    /// 与 [`AgentDef::launch_args`] 配套：快捷方式指向的可执行文件名
    /// （如 `Trae.exe` / `Cursor.exe`），用来筛选「哪些 .lnk 是这个应用的」。
    #[serde(default)]
    pub shortcut_exes: Vec<String>,

    /// 迁移前需要退出的进程（不区分大小写，支持 `*`）
    #[serde(default)]
    pub processes: Vec<String>,

    /// **不算「应用在跑」的进程**（常驻服务 / 守护进程 / 沙箱宿主）。
    ///
    /// 比如 Codex 的 `codex-windows-sandbox-service.exe` 是后台服务：
    /// 用户明明关掉了 Codex，它还在 → 界面一直显示「运行中」，迁移也被拦住。
    /// 这些名字从 `processes` 的匹配结果里**减掉**（支持 `*`），
    /// 「结束进程」也不会去杀它们（杀服务可能让应用再也起不来）。
    #[serde(default)]
    pub ignore_processes: Vec<String>,

    /// 校验时跳过的 glob
    #[serde(default)]
    pub skip: Vec<String>,

    /// 预期是「目录或联接」的路径模板，`*` 表示任意一层。断链会告警。
    #[serde(default)]
    pub runtime_links: Vec<String>,

    #[serde(default)]
    pub note: Option<String>,

    /// 「本机还装没装」的判定线索。**不配** = 不判断（界面不会说「已卸载」）。
    #[serde(default)]
    pub install: Option<InstallHint>,
}

/// 判定「装没装」的线索。
#[derive(Debug, Clone, Default, Deserialize, Serialize)]
#[serde(rename_all(serialize = "camelCase"))]
pub struct InstallHint {
    /// Windows 卸载清单里的 DisplayName（大小写不敏感；可写「全名」或
    /// 「名字 + 版本号前缀」，见 `install::matches_display_name`）
    #[serde(default)]
    pub uninstall: Vec<String>,
    /// 可执行文件路径模板（存在 = 装着）—— 比卸载清单更硬的证据
    #[serde(default)]
    pub exe: Vec<String>,
}

#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(rename_all(serialize = "camelCase"))]
pub struct EnvRelocate {
    /// 环境变量名，例如 `CLAUDE_CONFIG_DIR`
    pub env: String,
    #[serde(default)]
    pub note: Option<String>,
}

fn d_kind() -> String {
    "generic".into()
}
fn d_category() -> String {
    "agent".into()
}
fn d_class() -> String {
    "normal".into()
}

// ============================================================ 输出：检测结果

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DetectedAgent {
    pub id: String,
    pub name: String,
    pub vendor: Option<String>,
    pub kind: String,
    pub class: String,
    /// 同 [`AgentDef::category`]：`agent` | `cache`
    pub category: String,
    pub note: Option<String>,
    pub env_relocate: Option<EnvRelocate>,

    /// **最优迁移方式**（内核按 `agents.toml` 的能力声明自动推荐）。
    pub strategy: RelocatePlan,

    /// 是不是用户通过界面「添加目录」登记的自定义目录（`custom.toml` 里的条目）。
    /// 界面据此打「自定义」标签、提供「移除自定义目录」入口。
    #[serde(default)]
    pub custom: bool,

    /// 综合判定：装了没（数据目录 / 更新器还在）
    pub detected: bool,
    /// 应用**本身**还装没装：`Some(false)` = 已经卸载、只剩缓存；
    /// `None` = 注册表里没配线索，判断不了（界面按老行为处理）
    pub installed: Option<bool>,
    /// 判定依据（给用户看的，别让他猜）
    pub how: Vec<String>,

    pub paths: Vec<PathHit>,
    /// 命中的更新器目录
    pub updaters: Vec<PathBuf>,
    /// 预期是联接、但已经断链的路径
    pub broken_links: Vec<BrokenLink>,
    /// 匹配到的运行中进程名
    pub running: Vec<String>,
    /// 命中但被 `ignore_processes` 排除的进程（常驻服务 / 沙箱宿主）——
    /// 界面要用灰字说明「它在跑，但不算应用在运行」，免得用户以为漏检。
    pub ignored: Vec<String>,
    /// 该 Agent 的总占用（只统计真实存在的、且不跟随联接）
    pub total: crate::fsutil::Measure,
}

/// 一个数据目录的命中情况。
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RelocatePlan {
    /// `env` | `launch_arg` | `junction` | `setting`
    pub kind: String,
    /// 给用户看的中文名：「环境变量」/「启动参数」/「目录联接」/「应用内设置」
    pub label: String,
    /// 一句话说明为什么这是最优（或者它为什么是兜底）
    pub note: String,
    /// 具体值：变量名，或展开后的启动参数
    pub detail: Option<String>,
    /// 能不能在界面上一键执行（`setting` 只能给指引，不能代劳）
    pub auto: bool,
    /// 其它可行但次优的方式（只用于展示，不执行）
    pub alternatives: Vec<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PathHit {
    /// 模板原文（`~/.codex`）
    pub template: String,
    pub resolved: String,
    pub kind: String,
    pub is_link: bool,
    pub link_target: Option<String>,
    pub link_broken: bool,
    pub measure: crate::fsutil::Measure,
    /// 真实的文件数/字节数在界面上要标「约」还是精确
    pub size_text: String,
    /// 非联接方式（env / launch_arg）迁移后是否已重定位
    #[serde(default)]
    pub relocated: bool,
    /// `env` | `launch_arg`
    #[serde(default)]
    pub relocate_method: Option<String>,
    /// 重定位后的真实目标目录
    #[serde(default)]
    pub relocate_dest: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BrokenLink {
    pub path: String,
    pub target: Option<String>,
}

impl DetectedAgent {
    /// **迁移状态**：`moved`（已迁移）/ `free`（未迁移）/ `orphan`（应用已卸载、
    /// 只剩缓存）/ `absent`（没装、也没残留）。
    ///
    /// 🔴 刻意**不**把「正在运行」混进来 —— 那是另一个维度的事实。
    /// 早先把 running 优先返回，导致「已迁移但正在跑」的条目被算成没迁移，
    /// 统计数字（已迁移 N）直接不对。状态和运行与否要分开表达。
    pub fn state(&self) -> &'static str {
        if !self.detected {
            return "absent";
        }
        // 应用都不在了，还谈迁移状态没意义 —— 先告诉用户「这是残留，可以清」
        if self.installed == Some(false) {
            return "orphan";
        }
        if self.paths.iter().any(|p| p.is_link && !p.link_broken) {
            return "moved";
        }
        if self.paths.iter().any(|p| p.relocated) {
            return "moved";
        }
        "free"
    }

    /// 迁移状态的中文标签。
    pub fn state_label(&self) -> &'static str {
        match self.state() {
            "moved" => "已迁移",
            "orphan" => "已卸载",
            "free" => "未迁移",
            _ => "未检测到",
        }
    }
}

#[cfg(test)]
mod state_tests {
    use super::*;
    use crate::fsutil::Measure;

    fn hit(is_link: bool, broken: bool) -> PathHit {
        PathHit {
            template: "~/.x".into(),
            resolved: r"C:\x".into(),
            kind: if is_link { "link".into() } else { "dir".into() },
            is_link,
            link_target: Some(r"D:\x".into()),
            link_broken: broken,
            measure: Measure::default(),
            size_text: "—".into(),
            relocated: false,
            relocate_method: None,
            relocate_dest: None,
        }
    }

    fn agent(detected: bool, hits: Vec<PathHit>, running: Vec<String>) -> DetectedAgent {
        DetectedAgent {
            id: "x".into(),
            name: "X".into(),
            vendor: None,
            kind: "generic".into(),
            class: "normal".into(),
            category: "agent".into(),
            note: None,
            env_relocate: None,
            strategy: RelocatePlan {
                kind: "junction".into(),
                label: "目录联接".into(),
                note: String::new(),
                detail: None,
                auto: true,
                alternatives: Vec::new(),
            },
            detected,
            custom: false,
            installed: Some(true),
            how: Vec::new(),
            paths: hits,
            updaters: Vec::new(),
            broken_links: Vec::new(),
            running,
            ignored: Vec::new(),
            total: Measure::default(),
        }
    }

    #[test]
    fn state_is_about_migration_not_running() {
        // 已迁移 + 正在运行 → 仍然是「已迁移」（这是之前统计错的那个 case）
        let a = agent(true, vec![hit(true, false)], vec!["X.exe".into()]);
        assert_eq!(a.state(), "moved");
        assert_eq!(a.state_label(), "已迁移");

        // 断链的联接**不算**已迁移 —— 数据其实没接上
        let b = agent(true, vec![hit(true, true)], vec![]);
        assert_eq!(b.state(), "free");

        // 普通目录 → 未迁移
        let c = agent(true, vec![hit(false, false)], vec![]);
        assert_eq!(c.state(), "free");

        // 没装
        let d = agent(false, vec![], vec![]);
        assert_eq!(d.state(), "absent");
    }

    #[test]
    fn relocated_counts_as_moved() {
        // env / 启动参数迁移后原路径不存在（没有联接），登记表标记 relocated 也应算已迁移
        let mut h = hit(false, false);
        h.kind = "relocated".into();
        h.relocated = true;
        h.relocate_method = Some("env".into());
        h.relocate_dest = Some(r"D:\x".into());
        let a = agent(true, vec![h], vec![]);
        assert_eq!(a.state(), "moved");
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn defaults_are_forgiving() {
        // 只写 id / name / paths 也要能读进来（配置文件是人手写的）
        let f: RegistryFile = toml::from_str(
            r#"
schema_version = 1
[[agent]]
id = "x"
name = "X"
paths = ["~/.x"]
"#,
        )
        .unwrap();
        assert_eq!(f.agents.len(), 1);
        assert_eq!(f.agents[0].kind, "generic");
        assert_eq!(f.agents[0].class, "normal");
        assert!(f.agents[0].env_relocate.is_none());
        assert!(f.agents[0].processes.is_empty());
    }

    #[test]
    fn env_relocate_parses() {
        let f: RegistryFile = toml::from_str(
            r#"
schema_version = 1
[[agent]]
id = "codex"
name = "Codex"
paths = ["~/.codex"]
env_relocate = { env = "CODEX_HOME", note = "官方支持" }
"#,
        )
        .unwrap();
        assert_eq!(f.agents[0].env_relocate.as_ref().unwrap().env, "CODEX_HOME");
    }
}
