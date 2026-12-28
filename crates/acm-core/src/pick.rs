//! 选文件夹对话框（给「添加任意目录」用）。
//!
//! 为什么不用 Tauri 的 dialog 插件：那要再加一个 crate 与前端包，而这里只需要
//! 一个「选个文件夹返回绝对路径」的原生对话框。Windows 上直接调 Shell 的
//! `SHBrowseForFolderW`（`BIF_NEWDIALOGSTYLE` 会给出可调整大小、带新建文件夹的
//! 对话框），零依赖、不弹控制台窗口。
//!
//! 这两个 Shell API 在 `windows-sys 0.52` 里被门控在一个不存在的 feature 后面，
//! 所以这里自己声明 extern 与 `BROWSEINFOW` 的等价结构体（布局与 Win32 头一致）。
//!
//! 非 Windows 没有实现，返回 `None`（调用方退化成手填路径）。

/// 打开系统「选择文件夹」对话框；用户取消或平台不支持时返回 `None`。
#[cfg(windows)]
pub fn pick_folder(title: &str) -> Option<String> {
    imp::pick_folder(title)
}

/// 见 Windows 版说明。
#[cfg(not(windows))]
pub fn pick_folder(_title: &str) -> Option<String> {
    None
}

#[cfg(windows)]
mod imp {
    use std::ffi::c_void;
    use windows_sys::Win32::UI::WindowsAndMessaging::GetForegroundWindow;

    // ---- 自己声明 shell32 的两个入口（windows-sys 0.52 的 feature 门控是坏的）
    #[repr(C)]
    struct BrowseInfoW {
        hwnd_owner: isize, // HWND（windows-sys 0.52 里就是 isize）
        pidl_root: *const c_void,
        display_name: *mut u16,
        title: *const u16,
        flags: u32,
        // BFFCALLBACK：这里恒为 NULL（不需要回调）
        lpfn: *const c_void,
        lparam: isize,
        i_image: i32,
    }

    #[link(name = "shell32")]
    extern "system" {
        fn SHBrowseForFolderW(lpbi: *const BrowseInfoW) -> *mut c_void;
        fn SHGetPathFromIDListW(pidl: *const c_void, pszpath: *mut u16) -> i32;
    }

    #[link(name = "ole32")]
    extern "system" {
        fn CoInitializeEx(pv: *mut c_void, dw_co_init: u32) -> i32;
        fn CoUninitialize();
        fn CoTaskMemFree(pv: *mut c_void);
    }

    // COINIT_APARTMENTTHREADED | COINIT_DISABLE_OLE1DDE
    const COINIT_FLAGS: u32 = 0x2 | 0x4;
    const BIF_RETURNONLYFSDIRS: u32 = 0x0001;
    const BIF_EDITBOX: u32 = 0x0010;
    const BIF_NEWDIALOGSTYLE: u32 = 0x0040;

    fn wide(s: &str) -> Vec<u16> {
        s.encode_utf16().chain(std::iter::once(0)).collect()
    }

    pub fn pick_folder(title: &str) -> Option<String> {
        unsafe {
            // 这个 API 要求 COM 已初始化；已初始化过也能安全再调一次（S_FALSE / RPC_E_CHANGED_MODE）。
            let hr = CoInitializeEx(std::ptr::null_mut(), COINIT_FLAGS);
            let inited = hr == 0 || hr == 1; // S_OK | S_FALSE
            let title_w = wide(title);
            let mut display = vec![0u16; 260];
            let bi = BrowseInfoW {
                hwnd_owner: GetForegroundWindow(),
                pidl_root: std::ptr::null(),
                display_name: display.as_mut_ptr(),
                title: title_w.as_ptr(),
                flags: BIF_RETURNONLYFSDIRS | BIF_NEWDIALOGSTYLE | BIF_EDITBOX,
                lpfn: std::ptr::null(),
                lparam: 0,
                i_image: 0,
            };
            let pidl = SHBrowseForFolderW(&bi);
            let out = if pidl.is_null() {
                None
            } else {
                let mut buf = vec![0u16; 1024];
                let ok = SHGetPathFromIDListW(pidl, buf.as_mut_ptr());
                CoTaskMemFree(pidl);
                if ok == 0 {
                    None
                } else {
                    let end = buf.iter().position(|&c| c == 0).unwrap_or(buf.len());
                    let s = String::from_utf16_lossy(&buf[..end]);
                    (!s.is_empty()).then_some(s)
                }
            };
            if inited {
                CoUninitialize();
            }
            out
        }
    }
}
