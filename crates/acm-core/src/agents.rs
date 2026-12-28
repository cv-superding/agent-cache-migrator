//! Agent 注册表：加载、合并、检测。
//!
//! 内核**不硬编码任何 Agent** —— 全部来自 `agents.toml`。
//! 内置一份（编译进二进制），用户目录同名文件可覆盖或追加。

use crate::fsutil::{self, EntryKind, Measure};
use crate::install;
use crate::model::{AgentDef, BrokenLink, DetectedAgent, PathHit, RegistryFile};
use crate::paths;
use crate::procs;
use std::path::{Path, PathBuf};
use std::time::Duration;

/// 内置注册表（编译进二进制，保证「刚下下来就能用」）。
pub const BUILTIN_TOML: &str = include_str!("../../../agents.toml");

/// 检测选项。
#[derive(Debug, Clone, Copy)]
pub struct DetectOpts {
    /// 是否量体积。关掉的话检测几乎是瞬时的（只做存在性判断）
    pub measure: bool,
    /// 单目录最多数多少个文件
    pub cap_files: u64,
    /// 单目录最多花多少秒
    pub cap_secs: u64,
}

impl Default for DetectOpts {
    fn default() -> Self {
        Self {
            measure: true,
            cap_files: 250_000,
            cap_secs: 20,
        }
    }
}

/// 用户级注册表的位置：`%APPDATA%/AgentCache/agents.toml`
pub fn user_registry_path() -> Option<PathBuf> {
    Some(paths::roaming_dir()?.join("AgentCache").join("agents.toml"))
}

/// 解析一份注册表文本。
pub fn parse(text: &str) -> Result<Vec<AgentDef>, String> {
    let f: RegistryFile = toml::from_str(text).map_err(|e| format!("agents.toml 解析失败：{e}"))?;
    // schema_version 现在只有 1 —— 校验它是为了将来 schema 变更时能明确报错，
    // 而不是让新字段被静默忽略、老字段被静默误解。
    if f.schema_version != 1 {
        return Err(format!(
            "agents.toml 的 schema_version = {}，本工具只认 1 \
            （可能是配置来自更新版本的 AgentCache）",
            f.schema_version
        ));
    }
    for a in &f.agents {
        validate(a)?;
    }
    Ok(f.agents)
}

/// 校验单条定义。**只拦真正会出事的**（id 会被用作目录名），其余靠默认值兜。
fn validate(a: &AgentDef) -> Result<(), String> {
    if a.id.trim().is_empty() {
        return Err("有 Agent 缺少 id".into());
    }
    if !a
        .id
        .chars()
        .all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == '-')
    {
        return Err(format!(
            "id 只能用小写字母/数字/连字符（会被当作目录名）：{}",
            a.id
        ));
    }
    for p in &a.paths {
        if paths::expand(p).is_none() {
            return Err(format!(
                "{} 的路径模板认不出来：{p}（只支持 ~ / %APPDATA% / %LOCALAPPDATA% / %USERPROFILE%）",
                a.id
            ));
        }
    }
    Ok(())
}

/// 加载注册表：内置 + 用户覆盖 + 界面添加的自定义目录。
///
/// 合并规则：按 `id` 覆盖（用户的赢），内置里没有的追加在后面。
/// **不改变内置条目的相对顺序**，这样界面顺序稳定。
///
/// `custom.toml` 只在正常加载（`user = None`）时参与：它是界面「添加目录」
/// 全权管理的文件，测试传入显式注册表时不掺进来。
pub fn load(user: Option<&Path>) -> Result<Vec<AgentDef>, String> {
    let custom = if user.is_none() {
        custom_registry_path().filter(|p| p.is_file())
    } else {
        None
    };
    load_from(user, custom.as_deref())
}

fn load_from(user: Option<&Path>, custom_path: Option<&Path>) -> Result<Vec<AgentDef>, String> {
    let mut out = parse(BUILTIN_TOML)?;

    let path = match user {
        Some(p) => Some(p.to_path_buf()),
        None => user_registry_path().filter(|p| p.is_file()),
    };
    if let Some(p) = path.filter(|p| p.is_file()) {
        let text = std::fs::read_to_string(&p)
            .map_err(|e| format!("读不了 {}：{e}", p.to_string_lossy()))?;
        for custom in parse(&text)? {
            match out.iter_mut().find(|a| a.id == custom.id) {
                Some(slot) => *slot = custom,
                None => out.push(custom),
            }
        }
    }

    // 界面「添加目录」登记的自定义目录（`custom.toml`）—— 读不出来不阻断主流程：
    // 它只是附加项，损坏的 custom.toml 不该让整个应用打不开。
    if let Some(p) = custom_path.filter(|p| p.is_file()) {
        if let Ok(file) = read_custom_file(p) {
            for e in &file.agents {
                if let Some(slot) = out.iter_mut().find(|a| a.id == e.id) {
                    *slot = entry_to_def(e);
                } else {
                    out.push(entry_to_def(e));
                }
            }
        }
    }
    Ok(out)
}

// ============================================================ 自定义目录（任意 Agent）

/// 界面「添加目录」登记的自定义目录文件：`%APPDATA%/AgentCache/custom.toml`。
///
/// 刻意和手写的 `agents.toml` 分开：界面增删只改这一份，**不会覆盖用户手写配置
/// 里的注释和高级字段**；`agents.toml` 里手写的条目照常生效、照常被检测。
pub fn custom_registry_path() -> Option<PathBuf> {
    Some(paths::roaming_dir()?.join("AgentCache").join("custom.toml"))
}

/// 自定义目录的默认说明（会显示在详情页「高级信息 → 备注」里）。
pub const CUSTOM_NOTE: &str =
    "自定义目录：任意 Agent / 工具的数据目录，用目录联接迁移（对应用透明、免管理员）";

/// `custom.toml` 里的一条。字段名与 `agents.toml` 的蛇形写法一致，`parse()` 同样能读。
#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
struct CustomEntry {
    id: String,
    name: String,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    note: String,
    paths: Vec<String>,
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
struct CustomFile {
    #[serde(default = "d_schema_version")]
    schema_version: u32,
    #[serde(default, rename = "agent")]
    agents: Vec<CustomEntry>,
}

impl Default for CustomFile {
    fn default() -> Self {
        Self {
            schema_version: 1,
            agents: Vec::new(),
        }
    }
}

fn d_schema_version() -> u32 {
    1
}

fn entry_to_def(e: &CustomEntry) -> AgentDef {
    AgentDef {
        id: e.id.clone(),
        name: e.name.clone(),
        vendor: None,
        kind: "generic".into(),
        category: "agent".into(),
        class: "normal".into(),
        paths: e.paths.clone(),
        updater: Vec::new(),
        env_relocate: None,
        launch_args: Vec::new(),
        shortcut_exes: Vec::new(),
        processes: Vec::new(),
        ignore_processes: Vec::new(),
        skip: Vec::new(),
        runtime_links: Vec::new(),
        note: Some(if e.note.is_empty() {
            CUSTOM_NOTE.to_string()
        } else {
            e.note.clone()
        }),
        install: None,
    }
}

fn read_custom_file(path: &Path) -> Result<CustomFile, String> {
    let text =
        std::fs::read_to_string(path).map_err(|e| format!("读不了 {}：{e}", path.display()))?;
    toml::from_str::<CustomFile>(&text)
        .map_err(|e| format!("自定义目录配置 {} 解析失败：{e}", path.display()))
}

/// 列出界面登记的自定义目录 id（检测结果据此打 `custom` 标记）。
pub fn custom_ids() -> Vec<String> {
    custom_registry_path()
        .filter(|p| p.is_file())
        .and_then(|p| read_custom_file(&p).ok())
        .map(|f| f.agents.into_iter().map(|e| e.id).collect())
        .unwrap_or_default()
}

fn write_custom_file(path: &Path, file: &CustomFile) -> Result<(), String> {
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent).map_err(|e| format!("创建配置目录失败：{e}"))?;
    }
    let text = toml::to_string_pretty(file).map_err(|e| format!("写自定义目录配置失败：{e}"))?;
    let tmp = path.with_extension("toml.tmp");
    std::fs::write(&tmp, text).map_err(|e| format!("写自定义目录配置失败：{e}"))?;
    std::fs::rename(&tmp, path).map_err(|e| {
        let _ = std::fs::remove_file(&tmp);
        format!("保存自定义目录配置失败：{e}")
    })
}

/// 把用户输入的路径整理成绝对路径：去首尾空白/引号、展开 `~` 等模板、去末尾分隔符。
fn clean_custom_path(input: &Path) -> Result<PathBuf, String> {
    let raw = input
        .to_string_lossy()
        .trim()
        .trim_matches('"')
        .trim()
        .to_string();
    if raw.is_empty() {
        return Err("请填写文件夹路径".into());
    }
    let expanded = paths::expand(&raw).ok_or_else(|| format!("路径认不出来：{raw}"))?;
    let s = expanded.to_string_lossy().to_string();
    let trimmed = if s.len() > 3 {
        s.trim_end_matches(['\\', '/']).to_string()
    } else {
        s
    };
    Ok(PathBuf::from(trimmed))
}

/// 哪些位置绝不能拿来当「自定义目录」迁移。
fn custom_target_error(p: &Path) -> Option<String> {
    if p.file_name().is_none() {
        return Some("不能添加盘符根目录 / 系统根目录 —— 请选一个具体的数据文件夹".into());
    }
    // 只在 Windows 上判 UNC（`\\server\share`）；不带 cfg 会在 mac/Linux 上变成未使用变量（CI `-D warnings`）。
    #[cfg(windows)]
    let raw = p.to_string_lossy().replace('/', "\\");
    #[cfg(windows)]
    if raw.starts_with("\\\\") {
        return Some("不支持网络路径（UNC）—— 目录联接只能落在本机磁盘上".into());
    }

    let key = crate::migrate::norm_for_compare(p);

    // 系统关键目录（整棵子树都不许动）
    #[cfg(windows)]
    {
        let denied: &[&str] = &[
            "\\windows\\",
            "\\program files\\",
            "\\program files (x86)\\",
            "\\programdata\\microsoft",
            "\\system volume information",
            "\\$recycle.bin",
        ];
        let with_tail = format!("{key}\\");
        if denied.iter().any(|d| with_tail.contains(d)) {
            return Some(format!(
                "{} 位于系统关键目录下，不允许迁移 —— 请选应用自己的数据目录",
                p.display()
            ));
        }
    }

    // 用户目录 / AppData 根 / 系统根：选它们本身（或它们的上层）会把配置整体搬走
    let mut protected: Vec<PathBuf> = Vec::new();
    if let Some(h) = paths::home_dir() {
        protected.push(h);
    }
    if let Some(r) = paths::roaming_dir() {
        protected.push(r);
    }
    if let Some(l) = paths::local_dir() {
        protected.push(l);
    }
    for var in [
        "SystemRoot",
        "ProgramFiles",
        "ProgramFiles(x86)",
        "ProgramData",
    ] {
        if let Some(v) = std::env::var(var).ok().filter(|s| !s.trim().is_empty()) {
            protected.push(PathBuf::from(v));
        }
    }
    for prot in &protected {
        let k = crate::migrate::norm_for_compare(prot);
        if key == k || k.starts_with(&format!("{key}\\")) {
            return Some(format!(
                "不能添加 {} —— 它是用户/系统配置目录（或它们的上级），迁移会把配置整体搬走",
                p.display()
            ));
        }
    }
    None
}

/// 文件夹名 → id（只留小写字母/数字/连字符，加 `custom-` 前缀与内置条目区分）。
fn slug_from_name(name: &str) -> String {
    let mut s = String::new();
    for ch in name.chars() {
        if ch.is_ascii_alphanumeric() {
            s.push(ch.to_ascii_lowercase());
        } else if !s.is_empty() && !s.ends_with('-') {
            s.push('-');
        }
        if s.len() >= 20 {
            break;
        }
    }
    let s = s.trim_matches('-');
    if s.is_empty() {
        "custom".into()
    } else {
        format!("custom-{s}")
    }
}

fn next_custom_id(base: &str, taken: &[String]) -> String {
    if !taken.iter().any(|t| t == base) {
        return base.to_string();
    }
    for i in 2..1000 {
        let cand = format!("{base}-{i}");
        if !taken.iter().any(|t| t == &cand) {
            return cand;
        }
    }
    format!("{base}-{}", std::process::id())
}

/// 把一个任意文件夹登记为「自定义目录」（任意 Agent / 工具的缓存目录）。
///
/// 校验：必须存在、是真实文件夹（不是联接/符号链接）、不是系统 / 用户配置根目录、
/// 不与已有条目重复或嵌套。成功后写入 `custom.toml`，下次 `load()` 起就会像
/// 内置 Agent 一样被检测、迁移（目录联接）、回滚、记历史。
pub fn add_custom_dir(input: &Path, name: Option<&str>) -> Result<AgentDef, String> {
    let path = custom_registry_path().ok_or("定位不到用户配置目录（%APPDATA% 缺失）")?;
    add_custom_dir_to(input, name, &path)
}

/// [`add_custom_dir`] 的实现，注册表文件路径可注入（测试用临时文件，不碰真实配置）。
fn add_custom_dir_to(
    input: &Path,
    name: Option<&str>,
    registry: &Path,
) -> Result<AgentDef, String> {
    let clean = clean_custom_path(input)?;
    let meta = std::fs::symlink_metadata(&clean)
        .map_err(|_| format!("找不到这个文件夹：{}", clean.display()))?;
    if !meta.is_dir() {
        return Err(format!("{} 不是文件夹", clean.display()));
    }
    if fsutil::is_link(&clean) {
        return Err("这个路径已经是目录联接 / 符号链接 —— 它可能已经迁移过了，不需要再添加".into());
    }
    if let Some(msg) = custom_target_error(&clean) {
        return Err(msg);
    }

    let existing = load(None)?;
    let key = crate::migrate::norm_for_compare(&clean);
    for def in &existing {
        for tpl in &def.paths {
            let Some(p) = paths::expand(tpl) else {
                continue;
            };
            let kp = crate::migrate::norm_for_compare(&p);
            if kp == key {
                return Err(format!("这个目录已经由「{}」管理，不需要再添加", def.name));
            }
            if kp.starts_with(&format!("{key}\\")) {
                return Err(format!(
                    "这个目录里包含「{}」的数据目录 —— 请选一个更具体的文件夹，别把它一起搬走",
                    def.name
                ));
            }
            if key.starts_with(&format!("{kp}\\")) {
                return Err(format!(
                    "这个目录在「{}」的数据目录里面 —— 直接管理「{}」就行，或选一个独立目录",
                    def.name, def.name
                ));
            }
        }
    }

    let mut file = if registry.is_file() {
        read_custom_file(registry)?
    } else {
        CustomFile::default()
    };
    for e in &file.agents {
        for t in &e.paths {
            if crate::migrate::norm_for_compare(Path::new(t)) == key {
                return Err(format!("「{}」已经添加过这个目录了", e.name));
            }
        }
    }

    let mut taken: Vec<String> = existing.iter().map(|d| d.id.clone()).collect();
    taken.extend(file.agents.iter().map(|e| e.id.clone()));
    let folder = clean
        .file_name()
        .map(|n| n.to_string_lossy().to_string())
        .unwrap_or_default();
    let id = next_custom_id(&slug_from_name(&folder), &taken);
    let display = name
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| folder.clone());
    let entry = CustomEntry {
        id,
        name: display,
        note: CUSTOM_NOTE.to_string(),
        paths: vec![clean.to_string_lossy().to_string()],
    };
    file.agents.push(entry.clone());
    write_custom_file(registry, &file)?;
    Ok(entry_to_def(&entry))
}

/// 把自定义目录从列表里移除。
///
/// **只改 `custom.toml`**：不删、不动任何数据与已建立的目录联接（想还原数据用「回滚」）。
/// 返回是否真的移除了条目。
pub fn remove_custom_dir(id: &str) -> Result<bool, String> {
    let Some(path) = custom_registry_path() else {
        return Ok(false);
    };
    remove_custom_dir_from(id, &path)
}

fn remove_custom_dir_from(id: &str, path: &Path) -> Result<bool, String> {
    if !path.is_file() {
        return Ok(false);
    }
    let mut file = read_custom_file(path)?;
    let before = file.agents.len();
    file.agents.retain(|e| e.id != id);
    if file.agents.len() == before {
        return Ok(false);
    }
    if file.agents.is_empty() {
        let _ = std::fs::remove_file(path);
    } else {
        write_custom_file(path, &file)?;
    }
    Ok(true)
}

/// 检测一个 Agent（自己取一次进程快照）。
///
/// ⚠️ 要检测多个 Agent 请用 [`detect_all`] —— 它会**共用一份进程快照**。
/// 逐个调这个函数的话，每个都会起一次 `tasklist`（慢，且在 GUI 里会连弹黑框）。
pub fn detect(def: &AgentDef, opts: &DetectOpts) -> DetectedAgent {
    detect_with(def, opts, &procs::snapshot())
}

/// 检测一个 Agent，进程表由调用方传入。
///
/// `procs` 是「当前运行的进程名」快照 —— 它是纯查表输入，所以同一份快照
/// 可以喂给所有 Agent，子进程只起一次。
pub fn detect_with(def: &AgentDef, opts: &DetectOpts, procs: &[String]) -> DetectedAgent {
    detect_with_install(def, opts, procs, &install::Snapshot::take())
}

/// 检测一个 Agent，进程表 + 卸载清单都由调用方传入（`detect_all` 用这个，
/// 免得每个条目都去扫一遍注册表）。
pub fn detect_with_install(
    def: &AgentDef,
    opts: &DetectOpts,
    procs: &[String],
    installed: &install::Snapshot,
) -> DetectedAgent {
    let mut how: Vec<String> = Vec::new();
    let mut hits: Vec<PathHit> = Vec::new();
    let mut total = Measure::default();
    // 非联接方式（env / launch_arg）迁移成功后原路径不存在了 —— 靠登记表认出「已迁移」
    let relocated_entries = crate::migrate::relocated_entries(&def.id);

    for tpl in &def.paths {
        let Some(resolved) = paths::expand(tpl) else {
            continue; // validate() 已拦过，这里再兜一次
        };
        let kind = fsutil::classify(&resolved);
        let is_link = matches!(kind, EntryKind::Link { .. });
        let link_target = match &kind {
            EntryKind::Link { target, .. } => {
                target.as_ref().map(|p| p.to_string_lossy().to_string())
            }
            _ => None,
        };
        let link_broken = matches!(kind, EntryKind::Link { broken: true, .. });

        let reloc = if matches!(kind, EntryKind::Missing) {
            relocated_entries.iter().find(|e| {
                crate::migrate::same_path(std::path::Path::new(&e.src), &resolved)
                    && std::path::Path::new(&e.dest).is_dir()
            })
        } else {
            None
        };
        let relocated = reloc.is_some();
        let relocate_method = reloc.map(|e| e.method.clone());
        let relocate_dest = reloc.map(|e| e.dest.clone());
        let measure_at: &std::path::Path = reloc
            .map(|e| std::path::Path::new(e.dest.as_str()))
            .unwrap_or(&resolved);

        let m = if opts.measure
            && (relocated || !matches!(kind, EntryKind::Missing | EntryKind::File))
        {
            fsutil::measure(
                measure_at,
                opts.cap_files,
                Duration::from_secs(opts.cap_secs),
            )
        } else {
            Measure::default()
        };
        total.files += m.files;
        total.bytes += m.bytes;
        total.capped |= m.capped;

        let kind_str = if relocated {
            "relocated"
        } else {
            match &kind {
                EntryKind::Missing => "missing",
                EntryKind::File => "file",
                EntryKind::Dir => "dir",
                EntryKind::Link { .. } => "link",
            }
        };
        if !matches!(kind, EntryKind::Missing) {
            how.push(format!("存在 {tpl}"));
        } else if let Some(d) = &relocate_dest {
            how.push(format!(
                "已用{}重定位到 {d}",
                if relocate_method.as_deref() == Some("env") {
                    "环境变量"
                } else {
                    "启动参数"
                }
            ));
        }

        hits.push(PathHit {
            template: tpl.clone(),
            resolved: resolved.to_string_lossy().to_string(),
            kind: kind_str.to_string(),
            is_link,
            link_target,
            link_broken,
            measure: m,
            size_text: size_text(&m, kind_str),
            relocated,
            relocate_method,
            relocate_dest,
        });
    }

    // 更新器指纹：装过就有，所以数据目录还没生成时它更早能判出来
    let mut updaters = Vec::new();
    if let Some(local) = paths::local_dir() {
        for u in &def.updater {
            let p = local.join(u);
            if p.exists() {
                how.push(format!("更新器目录 {u} 存在"));
                updaters.push(p);
            }
        }
    }

    let broken_links = check_runtime_links(def, &hits);
    // 口径统一在 `procs::running_for`：命中 `processes`、且不在 `ignore_processes` 里。
    let mut ignored = procs::matching_in(procs, &def.ignore_processes);
    let running = procs::running_for(def, procs);
    if !ignored.is_empty() {
        ignored.sort();
        ignored.dedup();
        how.push(format!(
            "不计入「运行中」的进程（服务 / 无关程序）：{}",
            ignored.join("、")
        ));
    }

    let detected = hits.iter().any(|h| h.kind != "missing") || !updaters.is_empty();

    // 应用本身还装没装 —— 只在注册表配了 install 线索时才判断（否则 None）
    let is_installed = match &def.install {
        Some(hint) => {
            let verdict = installed.is_installed(&hint.uninstall, &hint.exe);
            match verdict {
                Some(true) => how.push("应用仍然装在本机".into()),
                Some(false) if detected => {
                    how.push("卸载清单里已经没有它了（下面这些是残留缓存）".into())
                }
                _ => {}
            }
            verdict
        }
        None => None,
    };

    DetectedAgent {
        id: def.id.clone(),
        name: def.name.clone(),
        vendor: def.vendor.clone(),
        kind: def.kind.clone(),
        class: def.class.clone(),
        category: def.category.clone(),
        note: def.note.clone(),
        env_relocate: def.env_relocate.clone(),
        // 每个 Agent 自带「最优迁移方式」—— 界面据此把最合适的按钮放前面
        strategy: crate::strategy::recommend(def),
        custom: false,
        detected,
        installed: is_installed,
        how,
        paths: hits,
        updaters,
        broken_links,
        running,
        ignored,
        total,
    }
}

fn size_text(m: &Measure, kind: &str) -> String {
    if kind == "missing" {
        return "—".into();
    }
    if m.files == 0 && m.bytes == 0 {
        return "空".into();
    }
    let s = fsutil::human(m.bytes);
    if m.capped {
        format!("≥{s}（扫描被上限截断）")
    } else {
        s
    }
}

/// 按 `runtime_links` 模板找出「预期是目录或联接、但已经断链」的路径。
///
/// 这类断链会让应用「解压到临时名 → 改名落地」的准备工作**永久失败**，
/// 于是每次启动都重做一遍。属于必须提前告警的情况。
fn check_runtime_links(def: &AgentDef, hits: &[PathHit]) -> Vec<BrokenLink> {
    let mut out = Vec::new();
    if def.runtime_links.is_empty() {
        return out;
    }
    // 以第一个真实存在的数据目录为基准
    let Some(base) = hits
        .iter()
        .filter(|h| h.kind != "missing")
        .map(|h| PathBuf::from(&h.resolved))
        .next()
    else {
        return out;
    };

    for tpl in &def.runtime_links {
        for p in expand_glob(&base, tpl) {
            if let EntryKind::Link {
                target,
                broken: true,
            } = fsutil::classify(&p)
            {
                out.push(BrokenLink {
                    path: p.to_string_lossy().to_string(),
                    target: target.map(|t| t.to_string_lossy().to_string()),
                });
            }
        }
    }
    out
}

/// 展开带 `*` 的路径模板。
///
/// 🔴 **只支持最后一段是 `*`** —— 刻意不做完整 glob：这个功能只需要
/// 「列出某目录下的所有版本目录」，能力越小越好预测，也少一个依赖。
pub fn expand_glob(base: &Path, pattern: &str) -> Vec<PathBuf> {
    let segs: Vec<&str> = pattern
        .trim_start_matches(['/', '\\'])
        .split(['/', '\\'])
        .filter(|s| !s.is_empty())
        .collect();
    let star_last = segs.last().is_some_and(|s| *s == "*");
    // 中间通配不支持：明确不支持 > 悄悄给错结果
    if segs[..segs.len().saturating_sub(1)].contains(&"*") {
        return Vec::new();
    }

    let head = if star_last {
        &segs[..segs.len() - 1]
    } else {
        &segs[..]
    };
    let mut cur = vec![base.to_path_buf()];
    for s in head {
        cur = cur.into_iter().map(|d| d.join(s)).collect();
    }

    if !star_last {
        return cur;
    }
    let mut next = Vec::new();
    for d in &cur {
        let Ok(rd) = std::fs::read_dir(d) else {
            continue;
        };
        for e in rd.flatten() {
            next.push(e.path());
        }
    }
    next.sort();
    next
}

/// 检测全部（顺序与注册表一致）。
///
/// 🔴 **进程快照只取一次**，所有 Agent 共用。原来写成
/// `defs.iter().map(|d| detect(d, opts))` —— 每个 Agent 各起一次 `tasklist`，
/// 内置 13 个就是 13 个子进程：首屏白等一两秒，而且每个子进程都会在
/// 桌面上弹一个控制台窗口。
pub fn detect_all(defs: &[AgentDef], opts: &DetectOpts) -> Vec<DetectedAgent> {
    let procs = procs::snapshot();
    // 卸载清单也只扫一次（三个注册表位置 /s 枚举）
    let installed = install::Snapshot::take();
    let custom = custom_ids();
    defs.iter()
        .map(|d| {
            let mut a = detect_with_install(d, opts, &procs, &installed);
            a.custom = custom.iter().any(|c| c == &d.id);
            a
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn builtin_registry_is_valid() {
        let defs = parse(BUILTIN_TOML).expect("内置 agents.toml 必须能解析");
        assert!(defs.len() >= 10, "内置条目太少：{}", defs.len());

        // id 唯一
        let mut ids: Vec<&str> = defs.iter().map(|d| d.id.as_str()).collect();
        ids.sort();
        let n = ids.len();
        ids.dedup();
        assert_eq!(ids.len(), n, "内置注册表有重复 id");

        // class 合法
        for d in &defs {
            assert!(
                ["safe", "normal", "special", "system"].contains(&d.class.as_str()),
                "{} 的 class 非法：{}",
                d.id,
                d.class
            );
        }

        // WorkBuddy 两个版本**必须**不能有 env_relocate（同一个环境变量会让两份数据互踩）
        for d in defs.iter().filter(|d| d.id.starts_with("workbuddy")) {
            assert!(
                d.env_relocate.is_none(),
                "{} 不该提供 env_relocate：环境变量是用户级的，多版本会互相踩数据",
                d.id
            );
        }
    }

    #[test]
    fn detects_workbuddy_entries_on_this_machine_if_present() {
        // 只在真装了的情况下断言，避免把机器状态写进测试
        let defs = parse(BUILTIN_TOML).unwrap();
        let opts = DetectOpts {
            measure: false,
            ..Default::default()
        };
        let all = detect_all(&defs, &opts);
        assert_eq!(all.len(), defs.len());

        for d in &all {
            if !d.detected {
                continue;
            }
            assert!(!d.how.is_empty(), "{} 判为已安装，就该给出依据", d.id);
            // 🔴 只有「更新器指纹」命中时（装过但从没启动过），数据目录全是
            // missing 是**正常**的 —— detected 的两个来源是并列的（见 detect_with）。
            // 之前无脑断言 paths 非空，在这类机器上必然炸。
            let via_updater_only = !d.updaters.is_empty();
            if !via_updater_only {
                assert!(d.paths.iter().any(|p| p.kind != "missing"));
            }
        }
    }

    #[test]
    fn glob_expands_last_segment_only() {
        let tmp = std::env::temp_dir().join("acm-glob-test");
        let _ = std::fs::remove_dir_all(&tmp);
        std::fs::create_dir_all(tmp.join("a").join("v1")).unwrap();
        std::fs::create_dir_all(tmp.join("a").join("v2")).unwrap();
        std::fs::write(tmp.join("a").join("note.txt"), b"x").unwrap();

        let got = expand_glob(&tmp, "a/*");
        assert_eq!(got.len(), 3, "应当列出 v1 / v2 / note.txt");
        assert!(got.iter().any(|p| p.ends_with("v1")));

        // 中间通配刻意不支持 → 空结果（而不是错结果）
        assert!(expand_glob(&tmp, "*/a").is_empty());

        let _ = std::fs::remove_dir_all(&tmp);
    }

    #[test]
    fn validate_rejects_bad_id_and_unknown_var() {
        let bad_id = r#"
schema_version = 1
[[agent]]
id = "Bad_ID"
name = "x"
paths = ["~/.x"]
"#;
        assert!(parse(bad_id).is_err(), "大写/下划线的 id 应当被拒");

        let bad_var = r#"
schema_version = 1
[[agent]]
id = "ok"
name = "x"
paths = ["%NOPE%/x"]
"#;
        assert!(parse(bad_var).is_err(), "认不出来的变量应当被拒");
    }

    /// schema_version 不是摆设 —— 将来 schema 变更时必须明确报错而不是静默误解。
    #[test]
    fn schema_version_is_checked() {
        let future = r#"
schema_version = 2
[[agent]]
id = "ok"
name = "x"
paths = ["~/.x"]
"#;
        assert!(parse(future).is_err(), "未来版本的 schema 应当被明确拒绝");
    }

    #[test]
    fn user_registry_overrides_by_id() {
        let dir = std::env::temp_dir().join("acm-registry-merge");
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let f = dir.join("agents.toml");
        std::fs::write(
            &f,
            r#"
schema_version = 1
[[agent]]
id = "codex"
name = "改过的名字"
paths = ["~/.codex"]
[[agent]]
id = "brand-new"
name = "新加的"
paths = ["~/.brand-new"]
"#,
        )
        .unwrap();

        let merged = load(Some(&f)).unwrap();
        let codex = merged.iter().find(|a| a.id == "codex").unwrap();
        assert_eq!(codex.name, "改过的名字", "同 id 应当被用户配置覆盖");
        assert!(merged.iter().any(|a| a.id == "brand-new"), "新 id 应当追加");

        // 覆盖不该改变内置顺序（界面顺序要稳定）
        let builtin = parse(BUILTIN_TOML).unwrap();
        let pos = |v: &[AgentDef], id: &str| v.iter().position(|a| a.id == id).unwrap();
        assert_eq!(pos(&merged, "codex"), pos(&builtin, "codex"));

        let _ = std::fs::remove_dir_all(&dir);
    }

    // ---------------- 自定义目录（任意 Agent）

    #[test]
    fn custom_slug_and_id_are_safe() {
        assert_eq!(slug_from_name("My Agent 数据"), "custom-my-agent");
        assert_eq!(slug_from_name("数据目录"), "custom");
        assert_eq!(slug_from_name("---"), "custom");
        assert_eq!(
            slug_from_name(&"a".repeat(40)),
            format!("custom-{}", "a".repeat(20))
        );
        // id 必须能通过注册表校验（小写字母/数字/连字符）
        let id = slug_from_name("Weird__Name!!42");
        assert!(id
            .chars()
            .all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == '-'));
        let taken = vec!["custom-demo".to_string(), "custom-demo-2".to_string()];
        assert_eq!(next_custom_id("custom-demo", &taken), "custom-demo-3");
        assert_eq!(next_custom_id("custom-other", &taken), "custom-other");
    }

    #[test]
    fn custom_path_cleanup_and_guard() {
        assert!(clean_custom_path(Path::new("   ")).is_err());
        assert!(clean_custom_path(Path::new("%NOPE%/x")).is_err());

        #[cfg(windows)]
        {
            // 绝对路径原样（去引号与尾部分隔符）
            let p = clean_custom_path(Path::new(r#"  "C:\Data\MyAgent\"  "#)).unwrap();
            assert_eq!(p, PathBuf::from(r"C:\Data\MyAgent"));

            // 盘符根 / 系统目录 / Program Files 子树 / UNC 一律拒绝
            assert!(custom_target_error(Path::new(r"C:\")).is_some());
            assert!(custom_target_error(Path::new(r"C:\Windows\System32\x")).is_some());
            assert!(custom_target_error(Path::new(r"C:\Program Files\App\data")).is_some());
            assert!(custom_target_error(Path::new(r"\\server\share\data")).is_some());
            // 普通数据目录放行
            let ok = Path::new(r"C:\Users\someone\AppData\Roaming\SomeAgent");
            assert!(custom_target_error(ok).is_none());

            // 家目录 / AppData 根（及其上层）拒绝 —— 可以把整份配置搬走
            let home = paths::home_dir().unwrap();
            assert!(custom_target_error(&home).is_some());
            assert!(custom_target_error(&home.join("AppData").join("Roaming")).is_some());
        }
    }

    #[test]
    fn custom_file_roundtrip_and_merge() {
        let dir = std::env::temp_dir().join(format!("acm-custom-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let file = CustomFile {
            schema_version: 1,
            agents: vec![CustomEntry {
                id: "custom-myagent".into(),
                name: "我的 Agent".into(),
                note: CUSTOM_NOTE.into(),
                paths: vec![r"C:\Data\MyAgent".into()],
            }],
        };
        let p = dir.join("custom.toml");
        write_custom_file(&p, &file).unwrap();

        // 读回来一致
        let back = read_custom_file(&p).unwrap();
        assert_eq!(back.agents.len(), 1);
        assert_eq!(back.agents[0].id, "custom-myagent");
        assert_eq!(back.agents[0].paths, vec![r"C:\Data\MyAgent".to_string()]);

        // load_from 把内置与 custom 合并：自定义条目追加在末尾
        let merged = load_from(None, Some(&p)).unwrap();
        let last = merged.last().unwrap();
        assert_eq!(last.id, "custom-myagent");
        assert_eq!(last.name, "我的 Agent");
        assert!(last.env_relocate.is_none() && last.launch_args.is_empty());
        assert_eq!(
            crate::strategy::recommend(last).kind,
            "junction",
            "自定义目录默认走目录联接"
        );
        let def = entry_to_def(&file.agents[0]);
        assert_eq!(def.note.as_deref(), Some(CUSTOM_NOTE));

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn custom_add_list_remove_roundtrip() {
        let base = std::env::temp_dir().join(format!("acm-custom-it-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&base);
        let data = base.join("MyAgentData");
        std::fs::create_dir_all(&data).unwrap();
        std::fs::write(data.join("cache.bin"), b"x").unwrap();
        let reg = base.join("custom.toml");

        // 添加：校验 + 落盘
        let def = add_custom_dir_to(&data, Some("我的测试 Agent"), &reg).unwrap();
        assert!(def.id.starts_with("custom-myagentdata"), "id={}", def.id);
        assert_eq!(def.name, "我的测试 Agent");
        assert_eq!(def.paths, vec![data.to_string_lossy().to_string()]);
        assert_eq!(crate::strategy::recommend(&def).kind, "junction");
        let file = read_custom_file(&reg).unwrap();
        assert_eq!(file.agents.len(), 1);
        assert_eq!(file.agents[0].id, def.id);

        // 同一个目录重复添加被拒
        let again = add_custom_dir_to(&data, None, &reg).unwrap_err();
        assert!(again.contains("已经添加过"), "err={again}");

        // 目录不存在被拒
        assert!(add_custom_dir_to(&base.join("nope"), None, &reg).is_err());

        // 移除：条目消失、文件清理
        assert!(remove_custom_dir_from(&def.id, &reg).unwrap());
        assert!(!reg.exists());
        assert!(!remove_custom_dir_from(&def.id, &reg).unwrap());

        let _ = std::fs::remove_dir_all(&base);
    }
}
