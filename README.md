# Zotero MuMu Sidebar（Supplement Preview）

专为 **Zotero 10（Gecko 140 ESR）** 与 **本地 MuMu 模拟器** 设计的轻量侧边栏插件：将安卓模拟器静默挂载为 Zotero 右侧文献信息栏中的一个「补充预览」分区。

## 核心特性

- **伪装为原生文献信息 Tab**：通过 `Zotero.ItemPaneManager.registerSection()` 注册为右侧栏「补充预览 / Supplement」，与信息、笔记、标签图标同列。
- **无框沉浸大屏 + 边缘悬停工具栏**：无外框、无上下左右白边，画面紧贴标题栏等比自适应；鼠标移到顶/底边缘时浮现工具栏，移开自动隐藏。
- **自动提取侧边栏色彩 + 智能融色伪装**：自动采样 Zotero 侧边栏真实背景色（浅色/深色主题自适应）与画面明暗极性，默认「融色」模式可将深色小说/应用背景无缝融进 Zotero 浅灰侧边栏；支持 **`融色` / `灰度` / `原色`** 三档一键切换。
- **纯静音画面**：仅转发视频帧，不捕获也不播放任何音频。
- **零第三方依赖**：纯 Node.js（Node 20+/24）+ MuMu 自带 `adb.exe` / `MuMuManager.exe`；优先走 `screenrecord` H.264 + Gecko 140 原生 `WebCodecs` 硬解，不兼容时自动降级为 `screencap -p` PNG 帧流。
- **摸鱼友好**：`Ctrl + Shift + H` 老板键一键暂停并切回原生「信息」栏、重启端口自动防冲突、支持面板内一键启动/连接 MuMu 实例。

## 目录结构

```text
zotero-mumu-sidebar/
├── addon/                    # Zotero 10 无重启插件源码（manifest.json + bootstrap.js + 图标 + FTL）
├── bridge/                   # 本地 127.0.0.1 轻量 HTTP/WS 桥接服务（带随机 token 鉴权）
├── dist/                     # 打包好的可安装 .xpi（zotero-mumu-sidebar.xpi）
├── scripts/                  # 打包脚本（build-xpi.mjs）与端到端自测脚本（verify-all.mjs）
└── package.json
```

## 安装与使用

1. 打开 Zotero 10 → **工具 (Tools) → 插件 (Plugins)** → 右上角齿轮 → **Install Add-on From File...**。
2. 选择 `dist/zotero-mumu-sidebar.xpi` 安装。
3. 在文献列表中选中任意一篇文献，点击右侧边栏的 **「补充预览」** 图标展开即可：
   - 若 MuMu 未开机，点击面板中的 **「启动 MuMu 实例」**，开机后点击 **「连接 MuMu ADB」**。
   - **左键点击**：触控点击；**左键拖拽**：滑动；**鼠标滚轮**：上下滑动翻页。
   - **老板键**：`Ctrl + Shift + H`。

## 自定义路径（非默认安装目录时）

在 Zotero **设置 → 高级 → 配置编辑器（Config Editor）** 中可修改：

- `extensions.supplementPreview.nodePath`（默认 `C:\Program Files\nodejs\node.exe`）
- `extensions.supplementPreview.bridgeScript`（默认 `d:\parttime\zotero-mumu-sidebar\bridge\server.mjs`）
- `extensions.supplementPreview.adbPath`（默认 `D:\MuMuPlayer\nx_main\adb.exe`）
- `extensions.supplementPreview.managerPath`（默认 `D:\MuMuPlayer\nx_main\MuMuManager.exe`）
- `extensions.supplementPreview.port`（默认 `17891`，若冲突会自动顺延空闲端口）

## 本地开发与重新打包

```powershell
# 重新打包 dist/zotero-mumu-sidebar.xpi
node scripts/build-xpi.mjs

# 端到端校验 XPI 与 Bridge 服务
node scripts/verify-all.mjs
```
