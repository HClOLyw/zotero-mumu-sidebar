# Zotero 侧边栏安卓投屏插件 · 研究生摸鱼神器

> **研究生摸鱼神器**：专为 **Zotero 10（Gecko 140）** 与 **本地 MuMu 安卓模拟器** 打造，将手机屏幕静默伪装成 Zotero 右侧文献信息栏里的 **「补充预览」** 分区，看论文间隙刷小说、刷消息丝滑无痕。

## 为什么是研究生摸鱼神器？

- **高拟真学术伪装**：通过 `Zotero.ItemPaneManager.registerSection()` 注册为右侧栏的 **「补充预览」**，图标与排版和原生的「信息 / 笔记 / 标签」融为一体。
- **自动提取侧边栏色彩 + 智能融色**：自动采样旁边 Zotero 侧边栏的真实背景色与画面明暗，默认开启 **「融色」** 模式——深色小说页会自动反相融合进 Zotero 浅灰底色，远远看过去就像原生文献摘要直接印在侧边栏里；随时可在 **`融色` / `灰度` / `原色`** 三档间一键切换。
- **无框沉浸大屏，上下左右零白边**：去掉外框与常驻工具栏，画面紧贴标题栏随侧边栏宽度等比放大；鼠标移到画面顶部或底部边缘时工具栏自动浮现，移开立刻隐藏。
- **纯静音防社死**：仅转发视频画面，不捕获也不播放任何音频，图书馆/实验室安心使用。
- **一帧秒切老板键**：随时按 **`Ctrl + Shift + H`**，瞬间隐藏画面、暂停推流并切回原生「信息」栏。
- **零第三方依赖**：纯 Node.js（Node 20+）+ MuMu 自带 `adb.exe` / `MuMuManager.exe`；优先走 `screenrecord` H.264 + Zotero 10 原生 `WebCodecs` 硬件解码，不兼容时自动无缝降级为 PNG 帧流。

## 工程目录结构

```text
zotero-mumu-sidebar/
├── addon/                    # Zotero 10 插件源码（manifest.json、bootstrap.js、图标、中文/英文语言包）
├── bridge/                   # 本地 127.0.0.1 轻量桥接服务（带随机口令鉴权，仅本机可访问）
├── dist/                     # 已打包好的可直接安装插件（zotero-mumu-sidebar.xpi）
├── scripts/                  # 一键打包脚本（build-xpi.mjs）与端到端自测脚本（verify-all.mjs）
└── package.json
```

## 快速安装与使用

### 1. 环境要求
- **Zotero 10**（已实测 `Zotero 10.0.11` / Windows）
- **Node.js 20+**（用于后台自动运行本地桥接服务）
- **本地 MuMu 模拟器**（默认自动识别 `D:\MuMuPlayer\nx_main\`，其他路径可在配置中修改）

### 2. 安装插件
1. 打开 Zotero 10 → 菜单栏 **工具 → 插件** → 点击右上角齿轮 → **Install Add-on From File...**。
2. 选择本仓库中的 `dist/zotero-mumu-sidebar.xpi` 完成安装。
3. 在文献列表中**选中任意一篇文献**，点击右侧边栏中的 **「补充预览」** 图标展开即可。

### 3. 日常操作
- **不用手动先开模拟器**：未检测到在线 MuMu 时，直接点面板里的 **「启动 MuMu 实例」**，开机后点 **「连接 MuMu ADB」** 即可出画。
- **画面交互**：左键点击 = 手机触控点击；左键拖拽 = 滑动；鼠标滚轮 = 上下翻页。
- **隐藏工具栏**：鼠标移到画面**顶部边缘**可切换 `H264/PNG`、`融色/灰度/原色`、`重连`；移到**底部边缘**可使用返回 `◁`、主页 `○`、多任务 `□`、英文输入、透明度调节与暂停。
- **老板键**：`Ctrl + Shift + H`（一键暂停隐藏并切回「信息」面板）。

## 自定义路径（非默认安装目录时）

如果本机 Node.js、项目目录或 MuMu 模拟器路径不同，可在 Zotero **设置 → 高级 → 配置编辑器** 中修改以下配置项：

| 配置项 | 说明 | 默认值 |
| --- | --- | --- |
| `extensions.supplementPreview.nodePath` | Node.js 可执行文件路径 | `C:\Program Files\nodejs\node.exe` |
| `extensions.supplementPreview.bridgeScript` | 本地桥接脚本路径 | `d:\parttime\zotero-mumu-sidebar\bridge\server.mjs` |
| `extensions.supplementPreview.adbPath` | MuMu 自带 `adb.exe` 路径 | `D:\MuMuPlayer\nx_main\adb.exe` |
| `extensions.supplementPreview.managerPath` | `MuMuManager.exe` 路径 | `D:\MuMuPlayer\nx_main\MuMuManager.exe` |
| `extensions.supplementPreview.port` | 本地桥接起始端口（冲突时自动顺延） | `17891` |

## 本地二次开发与打包

```powershell
# 重新打包 dist/zotero-mumu-sidebar.xpi
node scripts/build-xpi.mjs

# 校验安装包结构与本地桥接服务
node scripts/verify-all.mjs
```

> 温馨提示：本工具仅供学习研究 Zotero 10 插件开发与本地 ADB 投屏技术交流使用，科研期间注意劳逸结合。
