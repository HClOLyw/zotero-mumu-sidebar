/* global Zotero, ChromeUtils, Services */

const PLUGIN_ID = "supplement-preview@mumu.local";
const PANE_ID = "supplement-preview-pane";
const PREF_PREFIX = "extensions.supplementPreview.";
const XHTML_NS = "http://www.w3.org/1999/xhtml";
const DEFAULT_BOSS_DECOY_TEXT = [
  "Supporting Information — Transport & Switching Notes",
  "Room-temperature current-induced magnetization switching and anomalous Hall effect (AHE) characterization were evaluated across exfoliated van der Waals ferromagnetic heterostructures. Harmonic Hall voltage measurements confirm field-like and damping-like torque efficiencies under modest in-plane bias fields, with reproducible perpendicular magnetic anisotropy and negligible Joule-heating drift across repeated pulse cycles.",
  "Measurement: AHE / 2nd-Harmonic Hall (300 K)",
  "Pulse Protocol: 500 us DC write, 0.1 mA read",
  "Bias Field: H_x = 50 mT (in-plane assist)",
  "Substrate: Si / SiO2 (300 nm thermal oxide)",
  "Reference: Verified against SI Figs. S1–S4 & Table S1",
].join("\n");

let rootURI = "";
let bridgeProc = null;
let bridgeToken = "";
let bridgePort = 17891;
let bridgeReady = false;
let bridgeStartPromise = null;
let registeredSectionID = null;
let registeredPrefPaneID = null;
let registeredMenuIDs = [];
let prefObserverObj = null;
let bossHidden = false;
let lastBossTriggerAt = 0;
let wheelLocked = false;
let lastWheelToggleAt = 0;

const windowEngineMap = new WeakMap();
const bodyViewMap = new WeakMap();
const trackedWindows = new Set();

function log(msg) {
  try {
    Zotero.debug(`[SupplementPreview] ${msg}`);
  } catch {
    // ignore
  }
}

function getPref(name, fallback) {
  try {
    const val = Zotero.Prefs.get(`${PREF_PREFIX}${name}`, true);
    return val !== undefined && val !== null && val !== "" ? val : fallback;
  } catch {
    return fallback;
  }
}

function setPref(name, value) {
  try {
    Zotero.Prefs.set(`${PREF_PREFIX}${name}`, value, true);
  } catch {
    // ignore
  }
}

function normalizeCropConfig(raw = {}) {
  let top = Math.max(0, Math.min(75, Math.round(Number(raw.top) || 0)));
  let bottom = Math.max(0, Math.min(75, Math.round(Number(raw.bottom) || 0)));
  let left = Math.max(0, Math.min(40, Math.round(Number(raw.left) || 0)));
  let right = Math.max(0, Math.min(40, Math.round(Number(raw.right) || 0)));
  if (top + bottom > 88) bottom = Math.max(0, 88 - top);
  if (left + right > 80) right = Math.max(0, 80 - left);
  return { top, bottom, left, right };
}

function getCropConfig() {
  return normalizeCropConfig({
    top: getPref("cropTop", 0),
    bottom: getPref("cropBottom", 0),
    left: getPref("cropLeft", 0),
    right: getPref("cropRight", 0),
  });
}

function saveCropConfig(raw) {
  const c = normalizeCropConfig(raw);
  setPref("cropTop", c.top);
  setPref("cropBottom", c.bottom);
  setPref("cropLeft", c.left);
  setPref("cropRight", c.right);
  return c;
}

function isCropActive(c) {
  return Boolean(c && (c.top > 0 || c.bottom > 0 || c.left > 0 || c.right > 0));
}

function computeCropRect(srcW, srcH, crop) {
  const c = normalizeCropConfig(crop);
  const sx = Math.round((srcW * c.left) / 100);
  const sy = Math.round((srcH * c.top) / 100);
  const sw = Math.max(16, Math.min(srcW - sx, Math.round((srcW * (100 - c.left - c.right)) / 100)));
  const sh = Math.max(16, Math.min(srcH - sy, Math.round((srcH * (100 - c.top - c.bottom)) / 100)));
  return { sx, sy, sw, sh };
}

function mapViewPointToDevice(nx, ny, deviceW, deviceH, crop) {
  const c = normalizeCropConfig(crop);
  const spanX = (100 - c.left - c.right) / 100;
  const spanY = (100 - c.top - c.bottom) / 100;
  const devNx = Math.max(0, Math.min(1, c.left / 100 + nx * spanX));
  const devNy = Math.max(0, Math.min(1, c.top / 100 + ny * spanY));
  return {
    x: Math.round(devNx * deviceW),
    y: Math.round(devNy * deviceH),
  };
}

function normalizeEventKeyToken(e) {
  const code = String(e.code || "");
  if (code === "BrowserBack") return "mouse4";
  if (code === "BrowserForward") return "mouse5";
  if (/^Key[A-Z]$/.test(code)) return code.slice(3).toLowerCase();
  if (/^Digit[0-9]$/.test(code)) return code.slice(5);
  if (/^F([1-9]|1[0-2])$/.test(code)) return code.toLowerCase();
  if (code === "Backquote") return "backquote";
  if (code === "Space") return "space";
  if (code === "Escape") return "escape";
  const k = String(e.key || "");
  if (k === "BrowserBack") return "mouse4";
  if (k === "BrowserForward") return "mouse5";
  if (k === " ") return "space";
  if (k === "`" || k === "~") return "backquote";
  return k.toLowerCase();
}

function parseShortcutSpec(prefKey, defaultVal) {
  const raw = String(getPref(prefKey, defaultVal) || "").trim();
  if (!raw || raw.toUpperCase() === "NONE") return null;
  const tokens = raw.split("+").map((t) => t.trim().toLowerCase()).filter(Boolean);
  if (tokens.length === 0) return null;
  const keyToken = tokens.find(
    (t) => !["ctrl", "control", "alt", "shift", "meta", "cmd"].includes(t)
  );
  if (!keyToken) return null;
  return {
    keyToken,
    needCtrl: tokens.includes("ctrl") || tokens.includes("control"),
    needAlt: tokens.includes("alt"),
    needShift: tokens.includes("shift"),
    needMeta: tokens.includes("meta") || tokens.includes("cmd"),
  };
}

function matchesModifiers(spec, mods) {
  return (
    Boolean(mods.ctrlKey) === spec.needCtrl &&
    Boolean(mods.altKey) === spec.needAlt &&
    Boolean(mods.shiftKey) === spec.needShift &&
    Boolean(mods.metaKey) === spec.needMeta
  );
}

function matchesShortcutKey(e, prefKey, defaultVal) {
  const spec = parseShortcutSpec(prefKey, defaultVal);
  if (!spec) return false;
  if (!matchesModifiers(spec, e)) return false;

  const normCode = normalizeEventKeyToken(e);
  if (spec.keyToken.startsWith("mouse")) {
    return normCode === spec.keyToken;
  }
  const rawKey = e.key === " " ? "space" : String(e.key || "").toLowerCase();
  return normCode === spec.keyToken || rawKey === spec.keyToken;
}

function mouseButtonToken(button) {
  if (button === 3) return "mouse4";
  if (button === 4) return "mouse5";
  if (button === 1) return "mousemiddle";
  return "";
}

function appCommandButtonToken(command) {
  const cmd = String(command || "");
  if (cmd === "Back") return "mouse4";
  if (cmd === "Forward") return "mouse5";
  return "";
}

function matchesShortcutMouseToken(btnToken, mods, prefKey, defaultVal) {
  if (!btnToken) return false;
  const spec = parseShortcutSpec(prefKey, defaultVal);
  if (!spec || spec.keyToken !== btnToken) return false;
  return matchesModifiers(spec, mods);
}

function matchesShortcutMouse(e, prefKey, defaultVal) {
  return matchesShortcutMouseToken(mouseButtonToken(e.button), e, prefKey, defaultVal);
}

function matchesShortcutAppCommand(e, heldMods, prefKey, defaultVal) {
  const btnToken = appCommandButtonToken(e.command);
  if (!btnToken) return false;
  return matchesShortcutMouseToken(
    btnToken,
    {
      ctrlKey: Boolean(e.ctrlKey || heldMods?.ctrlKey),
      altKey: Boolean(e.altKey || heldMods?.altKey),
      shiftKey: Boolean(e.shiftKey || heldMods?.shiftKey),
      metaKey: Boolean(e.metaKey || heldMods?.metaKey),
    },
    prefKey,
    defaultVal
  );
}

function matchesBossKey(e) {
  return matchesShortcutKey(e, "bossKey", "Ctrl+Shift+H");
}

function matchesBossMouse(e) {
  return matchesShortcutMouse(e, "bossKey", "Ctrl+Shift+H");
}

function matchesBossAppCommand(e, heldMods = {}) {
  return matchesShortcutAppCommand(e, heldMods, "bossKey", "Ctrl+Shift+H");
}

function matchesWheelLockKey(e) {
  return matchesShortcutKey(e, "wheelLockKey", "Ctrl+Shift+L");
}

function matchesWheelLockMouse(e) {
  return matchesShortcutMouse(e, "wheelLockKey", "Ctrl+Shift+L");
}

function matchesWheelLockAppCommand(e, heldMods = {}) {
  return matchesShortcutAppCommand(e, heldMods, "wheelLockKey", "Ctrl+Shift+L");
}

function generateToken() {
  const bytes = new Uint8Array(16);
  const cryptoObj = Zotero.getMainWindow()?.crypto || globalThis.crypto;
  if (cryptoObj?.getRandomValues) {
    cryptoObj.getRandomValues(bytes);
    return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
  }
  return `${Date.now().toString(16)}${Math.random().toString(16).slice(2)}`;
}

async function isBridgeHealthy(port) {
  try {
    const res = await fetch(`http://127.0.0.1:${port}/health`, { cache: "no-store" });
    return res.ok;
  } catch {
    return false;
  }
}

async function startBridgeProcess() {
  if (bridgeStartPromise) return bridgeStartPromise;
  bridgeStartPromise = (async () => {
    bridgeReady = false;
    const basePort = Number(getPref("port", 17891)) || 17891;
    bridgePort = basePort;
    bridgeToken = generateToken();

    const nodePath = getPref("nodePath", "C:\\Program Files\\nodejs\\node.exe");
    const bridgeScript = getPref(
      "bridgeScript",
      "d:\\parttime\\zotero-mumu-sidebar\\bridge\\server.mjs"
    );
    const adbPath = getPref("adbPath", "D:\\MuMuPlayer\\nx_main\\adb.exe");
    const managerPath = getPref("managerPath", "D:\\MuMuPlayer\\nx_main\\MuMuManager.exe");

    const prefsSvc = getPrefsService();
  if (prefObserverObj && prefsSvc?.removeObserver) {
    try {
      prefsSvc.removeObserver(PREF_PREFIX, prefObserverObj);
    } catch {
      // ignore
    }
    prefObserverObj = null;
  }

  await stopBridgeProcess();

    // 若默认端口被上次残留进程占用，自动顺延挑选空闲端口避免 token 不匹配
    for (let offset = 0; offset < 20; offset++) {
      const candidate = basePort + offset;
      if (!(await isBridgeHealthy(candidate))) {
        bridgePort = candidate;
        break;
      }
    }

    try {
      const { Subprocess } = ChromeUtils.importESModule(
        "resource://gre/modules/Subprocess.sys.mjs"
      );
      bridgeProc = await Subprocess.call({
        command: nodePath,
        arguments: [
          bridgeScript,
          "--port",
          String(bridgePort),
          "--token",
          bridgeToken,
          "--adb",
          adbPath,
          "--manager",
          managerPath,
        ],
        stderr: "ignore",
      });
      log(`Bridge spawned on 127.0.0.1:${bridgePort}`);

      for (let i = 0; i < 20; i++) {
        if (await isBridgeHealthy(bridgePort)) {
          bridgeReady = true;
          break;
        }
        await Zotero.Promise.delay(150);
      }
    } catch (err) {
      log(`Failed to spawn bridge: ${err}`);
      bridgeProc = null;
    }

    // 桥接就绪后通知所有已跟踪窗口建立 WS 连接
    for (const w of trackedWindows) {
      const engine = windowEngineMap.get(w);
      if (engine && !engine.destroyed) {
        engine.connectWs();
      }
    }
  })().finally(() => {
    bridgeStartPromise = null;
  });
  return bridgeStartPromise;
}

async function stopBridgeProcess() {
  bridgeReady = false;
  const oldPort = bridgePort;
  const oldToken = bridgeToken;
  const proc = bridgeProc;
  bridgeProc = null;

  // 先请求 Bridge 优雅自杀以清理内部 adb/screenrecord 子进程
  if (oldPort && oldToken && proc) {
    try {
      const ac = typeof AbortController !== "undefined" ? new AbortController() : null;
      const timer = ac ? setTimeout(() => ac.abort(), 350) : null;
      await fetch(`http://127.0.0.1:${oldPort}/api/shutdown?token=${encodeURIComponent(oldToken)}`, {
        method: "POST",
        signal: ac?.signal,
      }).catch(() => {});
      if (timer) clearTimeout(timer);
    } catch {
      // ignore
    }
  }

  if (!proc) return;
  try {
    await proc.kill(300);
    await proc.wait();
  } catch (err) {
    log(`Stop bridge error: ${err}`);
  }
}

function el(doc, tag, style = "", text = "") {
  const node = doc.createElementNS(XHTML_NS, tag);
  if (style) node.style.cssText = style;
  if (text) node.textContent = text;
  return node;
}

function toHex2(n) {
  return n.toString(16).padStart(2, "0").toUpperCase();
}

function concatUint8(a, b) {
  const out = new Uint8Array(a.length + b.length);
  out.set(a, 0);
  out.set(b, a.length);
  return out;
}

function findStartCode(buf, from) {
  for (let i = from; i < buf.length - 3; i++) {
    if (buf[i] === 0 && buf[i + 1] === 0) {
      if (buf[i + 2] === 1) return { index: i, length: 3 };
      if (buf[i + 2] === 0 && buf[i + 3] === 1) return { index: i, length: 4 };
    }
  }
  return null;
}

function parseRgbLuma(colorStr) {
  const m = String(colorStr || "").match(/rgba?\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)(?:\s*,\s*([\d.]+))?\s*\)/i);
  if (!m) return null;
  const a = m[4] !== undefined ? Number(m[4]) : 1;
  if (a < 0.05) return null;
  const r = Number(m[1]), g = Number(m[2]), b = Number(m[3]);
  return { css: `rgb(${r}, ${g}, ${b})`, luma: 0.299 * r + 0.587 * g + 0.114 * b };
}

/**
 * 为单个 ItemPane section body 创建独立的视图 DOM，彻底消除多标签页抢夺单例 DOM 导致的空白/0高度消失
 */
function createViewInstance(body, doc, engine) {
  const win = doc.defaultView || engine.win;
  const host = el(
    doc,
    "div",
    "position: relative; width: 100%; height: auto; min-height: 220px; display: flex; flex-direction: column; overflow: hidden; border: none; border-radius: 0; background: transparent; font-size: 12px; user-select: none; box-sizing: border-box;"
  );
  host.className = "supplement-preview-host";

  const btnStyle =
    "border: 1px solid rgba(128,128,128,0.35); background: rgba(255,255,255,0.88); color: #222; border-radius: 4px; padding: 2px 5px; font-size: 11px; cursor: pointer; line-height: 1.3; margin: 0; flex-shrink: 0;";

  // 顶部悬浮感应区 + 工具栏（平时隐藏，鼠标移到顶部边缘自动浮现）
  const topZone = el(
    doc,
    "div",
    "position: absolute; top: 0; left: 0; right: 0; height: 28px; z-index: 10; display: flex; align-items: flex-start;"
  );
  const topbar = el(
    doc,
    "div",
    "width: 100%; display: flex; align-items: center; gap: 3px; padding: 3px 5px; background: rgba(246,246,247,0.92); backdrop-filter: blur(6px); border-bottom: 1px solid rgba(128,128,128,0.22); color: #222; opacity: 0; pointer-events: none; transition: opacity 0.16s ease;"
  );
  const dot = el(
    doc,
    "span",
    "width: 7px; height: 7px; border-radius: 50%; background: #9aa0a6; flex-shrink: 0; display: inline-block;"
  );
  const statusText = el(
    doc,
    "span",
    "flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; opacity: 0.85; font-size: 11px;",
    "就绪"
  );
  const btnWheelLock = el(doc, "button", btnStyle, "锁轮");
  btnWheelLock.title = "全局滚轮锁定模拟器（鼠标放哪都仅滚动模拟器）";
  const btnCrop = el(doc, "button", btnStyle, "裁剪");
  btnCrop.title = "可视化拖拽裁剪画面大小（隐秘小窗）";
  const btnMode = el(doc, "button", btnStyle, "H264");
  btnMode.title = "切换 H.264 / PNG 模式";
  const btnGray = el(doc, "button", btnStyle, "融色");
  btnGray.title = "点击切换：融色伪装 / 灰度 / 原色";
  const btnReconnect = el(doc, "button", btnStyle, "重连");
  btnReconnect.title = "重新连接 MuMu ADB";
  topbar.append(dot, statusText, btnWheelLock, btnCrop, btnMode, btnGray, btnReconnect);
  topZone.append(topbar);

  // 画面舞台（紧贴画面比例，上下零留白）
  const stage = el(
    doc,
    "div",
    "position: relative; width: 100%; min-height: 220px; display: flex; align-items: flex-start; justify-content: center; overflow: hidden;"
  );
  const canvas = el(
    doc,
    "canvas",
    "width: 100%; height: auto; display: none; cursor: pointer; transition: opacity 0.12s ease, filter 0.12s ease;"
  );
  canvas.setAttribute("tabindex", "0");
  const ctx = canvas.getContext("2d", { alpha: false });

  // 极淡半透明模式切换角标（900ms 自动淡出）
  const modeToast = el(
    doc,
    "div",
    "position: absolute; right: 6px; bottom: 6px; z-index: 12; padding: 2px 7px; border-radius: 4px; background: rgba(40,44,52,0.72); color: #f5f5f5; font-size: 11px; pointer-events: none; opacity: 0; transition: opacity 0.18s ease;"
  );

  // 可视化拖拽裁剪层（仅在点击「裁剪」后显示）
  const cropOverlay = el(
    doc,
    "div",
    "position: absolute; inset: 0; z-index: 20; display: none; user-select: none; touch-action: none;"
  );
  const maskStyle = "position: absolute; background: rgba(15, 23, 42, 0.56); pointer-events: none;";
  const maskTop = el(doc, "div", maskStyle);
  const maskBottom = el(doc, "div", maskStyle);
  const maskLeft = el(doc, "div", maskStyle);
  const maskRight = el(doc, "div", maskStyle);

  const cropBox = el(
    doc,
    "div",
    "position: absolute; border: 2px solid #3b82f6; box-sizing: border-box; cursor: move; background: transparent;"
  );
  const handleTop = el(doc, "div", "position: absolute; top: -6px; left: 0; right: 0; height: 12px; cursor: ns-resize;");
  const handleBottom = el(doc, "div", "position: absolute; bottom: -6px; left: 0; right: 0; height: 12px; cursor: ns-resize;");
  const handleLeft = el(doc, "div", "position: absolute; top: 0; bottom: 0; left: -6px; width: 12px; cursor: ew-resize;");
  const handleRight = el(doc, "div", "position: absolute; top: 0; bottom: 0; right: -6px; width: 12px; cursor: ew-resize;");
  const cropDimBadge = el(
    doc,
    "div",
    "position: absolute; left: 4px; bottom: 4px; padding: 1px 5px; border-radius: 3px; background: rgba(15,23,42,0.78); color: #fff; font-size: 10px; pointer-events: none;"
  );
  cropBox.append(handleTop, handleBottom, handleLeft, handleRight, cropDimBadge);

  const cropToolbar = el(
    doc,
    "div",
    "position: absolute; top: 6px; left: 50%; transform: translateX(-50%); display: flex; align-items: center; gap: 4px; padding: 4px 6px; border-radius: 6px; background: rgba(255,255,255,0.95); border: 1px solid rgba(59,130,246,0.45); box-shadow: 0 2px 8px rgba(0,0,0,0.22); z-index: 22; white-space: nowrap;"
  );
  const cropBtnClean = el(doc, "button", btnStyle, "去头尾");
  const cropBtnStrip = el(doc, "button", btnStyle, "窄条");
  const cropBtnReset = el(doc, "button", btnStyle, "重置");
  const cropBtnDone = el(
    doc,
    "button",
    "border: 1px solid #2563eb; background: #2563eb; color: #fff; border-radius: 4px; padding: 2px 8px; font-size: 11px; cursor: pointer; line-height: 1.3; margin: 0;",
    "完成"
  );
  cropToolbar.append(cropBtnClean, cropBtnStrip, cropBtnReset, cropBtnDone);
  cropOverlay.append(maskTop, maskBottom, maskLeft, maskRight, cropBox, cropToolbar);

  const overlay = el(
    doc,
    "div",
    "position: absolute; inset: 0; display: flex; flex-direction: column; align-items: center; justify-content: center; gap: 8px; padding: 14px; text-align: center; opacity: 0.85;"
  );
  const overlayMsg = el(doc, "div", "font-size: 12px;", "正在连接本地 MuMu...");
  const overlayActions = el(
    doc,
    "div",
    "display: flex; flex-wrap: wrap; justify-content: center; gap: 6px;"
  );
  const btnConnectNow = el(doc, "button", btnStyle, "连接 MuMu ADB");
  const btnLaunchMuMu = el(doc, "button", btnStyle, "启动 MuMu 实例");
  overlayActions.append(btnConnectNow, btnLaunchMuMu);
  const hint = el(doc, "div", "font-size: 11px; opacity: 0.7;", "");
  overlay.append(overlayMsg, overlayActions, hint);

  // 老板键全英文学术伪装容器（全文献共用，原生侧边栏风格，无按钮且允许选中文本）
  const bossDecoy = el(
    doc,
    "div",
    "display: none; width: 100%; padding: 8px 10px 10px; box-sizing: border-box; text-align: left; font-size: 11.5px; line-height: 1.5; user-select: text; cursor: text; color: inherit;"
  );
  bossDecoy.className = "supplement-preview-boss-decoy";

  stage.append(canvas, cropOverlay, modeToast, overlay, bossDecoy);

  // 底部悬浮感应区 + 工具栏
  const bottomZone = el(
    doc,
    "div",
    "position: absolute; bottom: 0; left: 0; right: 0; height: 28px; z-index: 10; display: flex; align-items: flex-end;"
  );
  const bottombar = el(
    doc,
    "div",
    "width: 100%; display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 4px; padding: 4px 6px; background: rgba(246,246,247,0.92); backdrop-filter: blur(6px); border-top: 1px solid rgba(128,128,128,0.22); color: #222; opacity: 0; pointer-events: none; transition: opacity 0.16s ease;"
  );
  const navLeft = el(doc, "div", "display: flex; align-items: center; gap: 4px;");
  const btnBack = el(doc, "button", btnStyle, "◁");
  btnBack.title = "返回";
  const btnHome = el(doc, "button", btnStyle, "○");
  btnHome.title = "主页";
  const btnRecents = el(doc, "button", btnStyle, "□");
  btnRecents.title = "多任务";
  const textInput = el(
    doc,
    "input",
    "width: 78px; border: 1px solid rgba(128,128,128,0.35); border-radius: 4px; padding: 2px 5px; font-size: 11px; background: rgba(255,255,255,0.9); color: #222;"
  );
  textInput.placeholder = "英文回车";
  navLeft.append(btnBack, btnHome, btnRecents, textInput);

  const navRight = el(doc, "div", "display: flex; align-items: center; gap: 4px;");
  const opacitySlider = el(doc, "input", "width: 48px; cursor: pointer;");
  opacitySlider.type = "range";
  opacitySlider.min = "25";
  opacitySlider.max = "100";
  opacitySlider.value = String(engine.opacity);
  opacitySlider.title = "透明度";
  canvas.style.opacity = String(engine.opacity / 100);
  const btnPause = el(doc, "button", btnStyle, "暂停");
  navRight.append(opacitySlider, btnPause);
  bottombar.append(navLeft, navRight);
  bottomZone.append(bottombar);

  function setBarVisible(bar, visible) {
    bar.style.opacity = visible ? "1" : "0";
    bar.style.pointerEvents = visible ? "auto" : "none";
  }
  topZone.addEventListener("mouseenter", () => setBarVisible(topbar, true));
  topZone.addEventListener("mouseleave", () => setBarVisible(topbar, false));
  bottomZone.addEventListener("mouseenter", () => setBarVisible(bottombar, true));
  bottomZone.addEventListener("mouseleave", () => {
    if (doc.activeElement !== textInput) setBarVisible(bottombar, false);
  });
  textInput.addEventListener("blur", () => setBarVisible(bottombar, false));

  host.append(stage, topZone, bottomZone);

  const view = {
    body,
    doc,
    win,
    host,
    stage,
    canvas,
    ctx,
    sidebarBg: "#f6f6f7",
    sidebarIsDark: false,
    cropEditing: false,
    draftCrop: null,
    toastTimer: null,
    resizeObserver: null,
    disposed: false,
  };

  view.sampleSidebarTheme = () => {
    let cur = host.parentElement;
    while (cur && cur !== doc.documentElement) {
      const bg = win.getComputedStyle(cur)?.backgroundColor;
      const parsed = parseRgbLuma(bg);
      if (parsed) {
        view.sidebarBg = parsed.css;
        view.sidebarIsDark = parsed.luma < 128;
        stage.style.background = view.sidebarBg;
        return;
      }
      cur = cur.parentElement;
    }
    view.sidebarBg = "#f6f6f7";
    view.sidebarIsDark = false;
    stage.style.background = view.sidebarBg;
  };

  view.applyColorStyle = () => {
    if (engine.colorMode === "normal") {
      stage.style.background = "transparent";
      canvas.style.filter = "";
      canvas.style.mixBlendMode = "normal";
      btnGray.textContent = "原色";
      return;
    }
    if (engine.colorMode === "gray") {
      stage.style.background = "transparent";
      canvas.style.filter = "grayscale(100%) contrast(0.96)";
      canvas.style.mixBlendMode = "normal";
      btnGray.textContent = "灰度";
      return;
    }
    view.sampleSidebarTheme();
    btnGray.textContent = "融色";
    if (!view.sidebarIsDark) {
      if (engine.frameIsDark) {
        canvas.style.filter = "grayscale(100%) invert(100%) contrast(1.65) brightness(1.05)";
      } else {
        canvas.style.filter = "grayscale(100%) contrast(1.12) brightness(1.04)";
      }
      canvas.style.mixBlendMode = "multiply";
    } else {
      if (engine.frameIsDark) {
        canvas.style.filter = "grayscale(100%) contrast(1.1) brightness(0.98)";
      } else {
        canvas.style.filter = "grayscale(100%) invert(100%) contrast(1.25) brightness(0.96)";
      }
      canvas.style.mixBlendMode = "screen";
    }
  };

  view.setStatus = (text, kind = "") => {
    if (engine.bossCamouflage) {
      text = "就绪";
      kind = "";
    }
    statusText.textContent = text;
    dot.style.background =
      kind === "ok" ? "#34a853" : kind === "paused" ? "#fbbc04" : "#9aa0a6";
  };

  view.renderBossDecoy = () => {
    const raw = String(getPref("bossDecoyText", DEFAULT_BOSS_DECOY_TEXT) || DEFAULT_BOSS_DECOY_TEXT);
    const lines = raw
      .split(/\r?\n/)
      .map((s) => s.trim())
      .filter(Boolean);
    bossDecoy.textContent = "";

    const metaRows = [];
    lines.forEach((line, idx) => {
      const kv = line.match(/^([A-Za-z][A-Za-z0-9 _/-]{1,26}):\s+(.+)$/);
      if (kv && idx > 0) {
        metaRows.push({ key: kv[1], val: kv[2] });
        return;
      }
      if (idx === 0) {
        const titleEl = el(
          doc,
          "div",
          "font-weight: 600; font-size: 12px; margin-bottom: 5px; opacity: 0.92;",
          line
        );
        bossDecoy.appendChild(titleEl);
      } else {
        const paraEl = el(
          doc,
          "div",
          "margin-bottom: 7px; opacity: 0.84; word-break: break-word;",
          line
        );
        bossDecoy.appendChild(paraEl);
      }
    });

    if (metaRows.length > 0) {
      const metaBox = el(
        doc,
        "div",
        "display: grid; grid-template-columns: auto 1fr; gap: 3px 8px; padding-top: 6px; border-top: 1px solid rgba(128,128,128,0.2); font-size: 11px;"
      );
      for (const row of metaRows) {
        const kEl = el(doc, "span", "opacity: 0.62; white-space: nowrap;", `${row.key}:`);
        const vEl = el(doc, "span", "opacity: 0.88; word-break: break-word;", row.val);
        metaBox.append(kEl, vEl);
      }
      bossDecoy.appendChild(metaBox);
    }
  };

  view.setBossDecoyVisible = (visible) => {
    const show = Boolean(visible);
    if (show) {
      view.setCropEditing(false, false);
      view.renderBossDecoy();
      canvas.style.display = "none";
      overlay.style.display = "none";
      modeToast.style.opacity = "0";
      topZone.style.display = "none";
      bottomZone.style.display = "none";
      host.style.minHeight = "0";
      stage.style.minHeight = "0";
      stage.style.background = "transparent";
      bossDecoy.style.display = "block";
    } else {
      bossDecoy.style.display = "none";
      topZone.style.display = "flex";
      bottomZone.style.display = "flex";
      view.applyColorStyle();
    }
  };

  view.showOverlay = (msg, showButtons = true) => {
    if (engine.bossCamouflage) return;
    host.style.minHeight = "220px";
    stage.style.minHeight = "220px";
    overlayMsg.textContent = msg;
    overlayActions.style.display = showButtons ? "flex" : "none";
    if (showButtons) {
      const curBossKey = String(getPref("bossKey", "Ctrl+Shift+H") || "Ctrl+Shift+H");
      const curWheelKey = String(getPref("wheelLockKey", "Ctrl+Shift+L") || "Ctrl+Shift+L");
      const bText = curBossKey === "NONE" ? "已禁用" : curBossKey;
      const wText = curWheelKey === "NONE" ? "已禁用" : curWheelKey;
      hint.textContent = `老板键：${bText} · 锁轮：${wText}`;
    }
    hint.style.display = showButtons ? "block" : "none";
    overlay.style.display = "flex";
  };

  view.hideOverlay = () => {
    if (engine.bossCamouflage) return;
    overlay.style.display = "none";
  };

  view.setLaunchLabel = (label) => {
    btnLaunchMuMu.textContent = label;
  };

  view.syncMode = (mode) => {
    btnMode.textContent = String(mode || "h264").toUpperCase();
  };

  view.syncPaused = (paused) => {
    btnPause.textContent = paused ? "恢复" : "暂停";
  };

  view.syncOpacity = (val) => {
    opacitySlider.value = String(val);
    canvas.style.opacity = String(val / 100);
  };

  view.showToast = (msg) => {
    if (engine.bossCamouflage || view.disposed) return;
    modeToast.textContent = msg;
    modeToast.style.opacity = "1";
    if (view.toastTimer) win.clearTimeout(view.toastTimer);
    view.toastTimer = win.setTimeout(() => {
      modeToast.style.opacity = "0";
      view.toastTimer = null;
    }, 900);
  };

  view.syncWheelLockUi = (locked, announce = false) => {
    btnWheelLock.textContent = locked ? "已锁" : "锁轮";
    btnWheelLock.style.borderColor = locked ? "#1a73e8" : "rgba(128,128,128,0.35)";
    btnWheelLock.style.color = locked ? "#1a73e8" : "#222";
    btnWheelLock.style.fontWeight = locked ? "600" : "400";
    if (announce && !engine.bossCamouflage) {
      view.showToast(locked ? "滚轮→预览" : "滚轮→正常");
    }
  };

  view.clearCanvas = () => {
    view.setCropEditing(false, false);
    host.style.minHeight = "220px";
    stage.style.minHeight = "220px";
    canvas.style.display = "none";
    ctx.clearRect(0, 0, canvas.width, canvas.height);
  };

  function updateCropOverlayLayout() {
    const c = normalizeCropConfig(view.draftCrop || engine.crop);
    const leftPct = c.left;
    const topPct = c.top;
    const widthPct = 100 - c.left - c.right;
    const heightPct = 100 - c.top - c.bottom;

    cropBox.style.left = `${leftPct}%`;
    cropBox.style.top = `${topPct}%`;
    cropBox.style.width = `${widthPct}%`;
    cropBox.style.height = `${heightPct}%`;

    maskTop.style.cssText = `${maskStyle} top: 0; left: 0; right: 0; height: ${topPct}%;`;
    maskBottom.style.cssText = `${maskStyle} bottom: 0; left: 0; right: 0; height: ${c.bottom}%;`;
    maskLeft.style.cssText = `${maskStyle} top: ${topPct}%; height: ${heightPct}%; left: 0; width: ${leftPct}%;`;
    maskRight.style.cssText = `${maskStyle} top: ${topPct}%; height: ${heightPct}%; right: 0; width: ${c.right}%;`;
    cropDimBadge.textContent = `上${c.top}% 下${c.bottom}% 左${c.left}% 右${c.right}%`;
  }

  view.syncCropButton = () => {
    const active = isCropActive(engine.crop);
    btnCrop.textContent = view.cropEditing ? "完成" : "裁剪";
    btnCrop.style.borderColor = view.cropEditing || active ? "#1a73e8" : "rgba(128,128,128,0.35)";
    btnCrop.style.color = view.cropEditing || active ? "#1a73e8" : "#222";
    btnCrop.style.fontWeight = view.cropEditing || active ? "600" : "400";
  };

  view.setCropEditing = (editing, commit = false) => {
    const next = Boolean(editing);
    if (!next && commit && view.draftCrop) {
      engine.setCrop(view.draftCrop, true);
    }
    view.cropEditing = next;
    view.draftCrop = next ? { ...engine.crop } : null;
    cropOverlay.style.display = next ? "block" : "none";
    topZone.style.display = next ? "none" : "flex";
    bottomZone.style.display = next ? "none" : "flex";
    view.syncCropButton();
    if (next) {
      updateCropOverlayLayout();
    }
    if (engine.hasFrame && !engine.paused && !engine.bossCamouflage) {
      view.paintFromSource(engine.frameCanvas, engine.frameCanvas.width, engine.frameCanvas.height);
    }
  };

  let cropDrag = null;
  function startCropDrag(mode, e) {
    if (!view.cropEditing || !view.draftCrop) return;
    e.preventDefault();
    e.stopPropagation();
    const rect = cropOverlay.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return;
    cropDrag = {
      mode,
      startX: e.clientX,
      startY: e.clientY,
      rectW: rect.width,
      rectH: rect.height,
      orig: { ...view.draftCrop },
    };
    try {
      cropOverlay.setPointerCapture(e.pointerId);
    } catch {}
  }

  handleTop.addEventListener("pointerdown", (e) => startCropDrag("top", e));
  handleBottom.addEventListener("pointerdown", (e) => startCropDrag("bottom", e));
  handleLeft.addEventListener("pointerdown", (e) => startCropDrag("left", e));
  handleRight.addEventListener("pointerdown", (e) => startCropDrag("right", e));
  cropBox.addEventListener("pointerdown", (e) => {
    if (e.target === cropBox) startCropDrag("move", e);
  });

  cropOverlay.addEventListener("pointermove", (e) => {
    if (!cropDrag || !view.draftCrop) return;
    const dxPct = ((e.clientX - cropDrag.startX) / cropDrag.rectW) * 100;
    const dyPct = ((e.clientY - cropDrag.startY) / cropDrag.rectH) * 100;
    const o = cropDrag.orig;
    const next = { ...o };
    if (cropDrag.mode === "top") {
      next.top = Math.max(0, Math.min(88 - o.bottom, Math.round(o.top + dyPct)));
    } else if (cropDrag.mode === "bottom") {
      next.bottom = Math.max(0, Math.min(88 - o.top, Math.round(o.bottom - dyPct)));
    } else if (cropDrag.mode === "left") {
      next.left = Math.max(0, Math.min(80 - o.right, Math.round(o.left + dxPct)));
    } else if (cropDrag.mode === "right") {
      next.right = Math.max(0, Math.min(80 - o.left, Math.round(o.right - dxPct)));
    } else if (cropDrag.mode === "move") {
      const hSpan = 100 - o.top - o.bottom;
      const wSpan = 100 - o.left - o.right;
      const nt = Math.max(0, Math.min(100 - hSpan, Math.round(o.top + dyPct)));
      const nl = Math.max(0, Math.min(100 - wSpan, Math.round(o.left + dxPct)));
      next.top = nt;
      next.bottom = Math.max(0, 100 - hSpan - nt);
      next.left = nl;
      next.right = Math.max(0, 100 - wSpan - nl);
    }
    view.draftCrop = normalizeCropConfig(next);
    updateCropOverlayLayout();
  });

  const endCropDrag = () => {
    cropDrag = null;
  };
  cropOverlay.addEventListener("pointerup", endCropDrag);
  cropOverlay.addEventListener("pointercancel", endCropDrag);

  cropBtnClean.addEventListener("click", (e) => {
    e.stopPropagation();
    view.draftCrop = normalizeCropConfig({ top: 10, bottom: 10, left: 0, right: 0 });
    updateCropOverlayLayout();
  });
  cropBtnStrip.addEventListener("click", (e) => {
    e.stopPropagation();
    view.draftCrop = normalizeCropConfig({ top: 20, bottom: 45, left: 0, right: 0 });
    updateCropOverlayLayout();
  });
  cropBtnReset.addEventListener("click", (e) => {
    e.stopPropagation();
    view.draftCrop = { top: 0, bottom: 0, left: 0, right: 0 };
    updateCropOverlayLayout();
  });
  cropBtnDone.addEventListener("click", (e) => {
    e.stopPropagation();
    view.setCropEditing(false, true);
  });

  view.paintFromSource = (source, w, h) => {
    if (view.disposed || engine.paused || engine.bossCamouflage) return;
    if (!w || !h) return;
    view.hideOverlay();
    canvas.style.display = "block";
    host.style.minHeight = "40px";
    stage.style.minHeight = "40px";

    if (view.cropEditing) {
      // 裁剪编辑态展示完整源画面供拖拽框选
      if (canvas.width !== w || canvas.height !== h) {
        canvas.width = w;
        canvas.height = h;
      }
      ctx.drawImage(source, 0, 0, w, h);
      return;
    }

    const { sx, sy, sw, sh } = computeCropRect(w, h, engine.crop);
    if (canvas.width !== sw || canvas.height !== sh) {
      canvas.width = sw;
      canvas.height = sh;
    }
    ctx.drawImage(source, sx, sy, sw, sh, 0, 0, sw, sh);
  };

  view.toDeviceCoords = (clientX, clientY) => {
    const rect = canvas.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0 || canvas.width <= 0 || canvas.height <= 0) return null;
    const scale = Math.min(rect.width / canvas.width, rect.height / canvas.height);
    const drawW = canvas.width * scale;
    const drawH = canvas.height * scale;
    const offsetX = (rect.width - drawW) / 2;
    const offsetY = (rect.height - drawH) / 2;
    const nx = Math.max(0, Math.min(1, (clientX - rect.left - offsetX) / drawW));
    const ny = Math.max(0, Math.min(1, (clientY - rect.top - offsetY) / drawH));
    const activeCrop = view.cropEditing ? { top: 0, bottom: 0, left: 0, right: 0 } : engine.crop;
    return mapViewPointToDevice(nx, ny, engine.deviceWidth, engine.deviceHeight, activeCrop);
  };

  // 触控与滚轮事件绑定到本视图 canvas
  let lastMoveSent = 0;
  canvas.addEventListener("pointerdown", (e) => {
    if (e.button !== 0 || engine.paused) return;
    canvas.focus();
    const pt = view.toDeviceCoords(e.clientX, e.clientY);
    if (!pt) return;
    engine.pointerDown = { ...pt, time: Date.now() };
    try {
      canvas.setPointerCapture(e.pointerId);
    } catch {}
    engine.sendWs({ type: "touch-down", x: pt.x, y: pt.y });
  });

  canvas.addEventListener("pointermove", (e) => {
    if (!engine.pointerDown || engine.paused) return;
    const now = Date.now();
    if (now - lastMoveSent < 16) return;
    lastMoveSent = now;
    const pt = view.toDeviceCoords(e.clientX, e.clientY);
    if (!pt) return;
    engine.sendWs({ type: "touch-move", x: pt.x, y: pt.y });
  });

  const endTouch = (event) => {
    if (!engine.pointerDown) return;
    engine.pointerDown = null;
    const pt = view.toDeviceCoords(event.clientX, event.clientY) || {};
    engine.sendWs({ type: "touch-up", x: pt.x, y: pt.y, cancelled: event.type === "pointercancel" });
  };
  canvas.addEventListener("pointerup", endTouch);
  canvas.addEventListener("pointercancel", endTouch);

  canvas.addEventListener(
    "wheel",
    (e) => {
      if (wheelLocked) return;
      e.preventDefault();
      engine.dispatchWheel(e, view);
    },
    { passive: false }
  );

  btnWheelLock.addEventListener("click", () => toggleWheelLock(engine.win));
  btnCrop.addEventListener("click", () => {
    if (!engine.hasFrame) {
      view.showToast("等待画面加载后再裁剪");
      return;
    }
    view.setCropEditing(!view.cropEditing, view.cropEditing);
  });
  btnBack.addEventListener("click", () => engine.sendWs({ type: "key", code: 4 }));
  btnHome.addEventListener("click", () => engine.sendWs({ type: "key", code: 3 }));
  btnRecents.addEventListener("click", () => engine.sendWs({ type: "key", code: 187 }));
  textInput.addEventListener("keydown", (e) => {
    if (e.key === "Enter" && textInput.value.trim()) {
      engine.sendWs({ type: "text", text: textInput.value.trim() });
      textInput.value = "";
    }
  });
  btnGray.addEventListener("click", () => engine.cycleColorMode());
  opacitySlider.addEventListener("input", () => engine.setOpacity(Number(opacitySlider.value)));
  btnPause.addEventListener("click", () => engine.setPaused(!engine.paused));
  btnMode.addEventListener("click", () => engine.toggleStreamMode());
  btnReconnect.addEventListener("click", () => engine.doConnect());
  btnConnectNow.addEventListener("click", () => engine.doConnect());
  btnLaunchMuMu.addEventListener("click", () => engine.launchMuMu());

  // 当标签页从后台切回前台或分区展开时，立刻重绘缓存帧并刷新融色，彻底杜绝白屏
  if (typeof win.ResizeObserver === "function") {
    let wasVisible = false;
    view.resizeObserver = new win.ResizeObserver(() => {
      if (view.disposed) return;
      const isVis = host.isConnected && host.offsetWidth > 0;
      if (isVis && !wasVisible) {
        view.applyColorStyle();
        if (engine.hasFrame && !engine.paused && !engine.bossCamouflage) {
          view.paintFromSource(engine.frameCanvas, engine.frameCanvas.width, engine.frameCanvas.height);
        } else if (engine.connectedSerial && !engine.paused && !engine.bossCamouflage) {
          engine.ensureFirstFrame();
        }
      }
      wasVisible = isVis;
    });
    view.resizeObserver.observe(host);
  }

  view.dispose = () => {
    if (view.disposed) return;
    view.disposed = true;
    if (view.toastTimer) {
      win.clearTimeout(view.toastTimer);
      view.toastTimer = null;
    }
    if (view.resizeObserver) {
      try {
        view.resizeObserver.disconnect();
      } catch {}
      view.resizeObserver = null;
    }
    engine.views.delete(view);
    if (host.parentNode) host.remove();
  };

  // 将引擎当前完整状态同步到新视图
  view.syncMode(engine.currentMode);
  view.syncPaused(engine.paused);
  view.syncOpacity(engine.opacity);
  view.syncWheelLockUi(wheelLocked, false);
  view.syncCropButton();
  view.setLaunchLabel(engine.launchLabel);
  view.setStatus(engine.lastStatusText, engine.lastStatusKind);
  view.applyColorStyle();

  if (engine.bossCamouflage) {
    view.clearCanvas();
    view.setBossDecoyVisible(true);
  } else if (engine.hasFrame && !engine.paused) {
    view.paintFromSource(engine.frameCanvas, engine.frameCanvas.width, engine.frameCanvas.height);
  } else if (engine.lastOverlayMsg) {
    view.showOverlay(engine.lastOverlayMsg, engine.lastOverlayButtons);
  }

  return view;
}

/**
 * 每窗口单例流引擎：统一管理 1 条 WS、1 个 WebCodecs 解码器、1 个最新帧离屏缓存与全部标签页视图
 */
function createWindowEngine(win) {
  const doc = win.document;

  // 离屏帧缓存画布：任何时候切换标签页/展开分区都能 0ms 立即重绘当前画面
  const frameCanvas = el(doc, "canvas");
  const frameCtx = frameCanvas.getContext("2d", { alpha: false });

  // 8x8 极小离屏画布用于低频采样画面明暗，避免对主 GPU 画布 getImageData 造成卡顿
  const sampleCanvas = el(doc, "canvas");
  sampleCanvas.width = 8;
  sampleCanvas.height = 8;
  const sampleCtx = sampleCanvas.getContext("2d", { willReadFrequently: true });

  const defaultOpacity = Math.max(25, Math.min(100, Number(getPref("defaultOpacity", 100)) || 100));

  const engine = {
    win,
    views: new Set(),
    frameCanvas,
    hasFrame: false,
    ws: null,
    destroyed: false,
    reconnectTimer: null,
    firstFrameWatchdog: null,
    lastKeyframeReqAt: 0,
    connectedSerial: "",
    deviceWidth: 1080,
    deviceHeight: 1920,
    currentMode: "h264",
    paused: false,
    bossCamouflage: false,
    colorMode: String(getPref("defaultColorMode", "blend")),
    opacity: defaultOpacity,
    crop: getCropConfig(),
    frameIsDark: false,
    frameCount: 0,
    lastLumaSampleAt: 0,
    pendingFrame: null,
    rafScheduled: false,
    firstMuMuIndex: "1",
    launchLabel: "启动 MuMu 实例",
    firstFrameLogged: false,
    h264Decoder: null,
    h264ReadyForDelta: false,
    h264ErrorCount: 0,
    h264ErrorWindowStart: 0,
    annexBBuffer: new Uint8Array(0),
    lastSps: null,
    lastPps: null,
    pngDrawing: false,
    pointerDown: null,
    wheelLock: 0,
    lastStatusText: "就绪",
    lastStatusKind: "",
    lastOverlayMsg: "正在连接本地 MuMu...",
    lastOverlayButtons: true,
    keyHandler: null,
    keyUpHandler: null,
    blurHandler: null,
    mouseDownHandler: null,
    mouseBlockHandler: null,
    appCommandHandler: null,
    globalWheelHandler: null,
    globalWheelTarget: null,
  };

  function authHeaders() {
    return { "x-bridge-token": bridgeToken, "Content-Type": "application/json" };
  }

  function apiBase() {
    return `http://127.0.0.1:${bridgePort}`;
  }

  function forEachView(fn) {
    for (const view of Array.from(engine.views)) {
      if (view.disposed) {
        engine.views.delete(view);
        continue;
      }
      fn(view);
    }
  }

  function setStatus(text, kind = "") {
    engine.lastStatusText = engine.bossCamouflage ? "就绪" : text;
    engine.lastStatusKind = engine.bossCamouflage ? "" : kind;
    forEachView((v) => v.setStatus(text, kind));
  }

  function formatConnectedStatus() {
    const t = engine.connectedSerial ? ` ${engine.connectedSerial}` : "";
    return `已连接${t} · ${engine.currentMode.toUpperCase()}`;
  }

  function showOverlay(msg, showButtons = true) {
    if (engine.bossCamouflage && showButtons) return;
    engine.lastOverlayMsg = msg;
    engine.lastOverlayButtons = showButtons;
    forEachView((v) => v.showOverlay(msg, showButtons));
  }

  function hideOverlay() {
    if (engine.bossCamouflage) return;
    engine.lastOverlayMsg = "";
    forEachView((v) => v.hideOverlay());
  }

  function clearFirstFrameWatchdog() {
    if (engine.firstFrameWatchdog) {
      win.clearTimeout(engine.firstFrameWatchdog);
      engine.firstFrameWatchdog = null;
    }
  }

  engine.sendWs = (obj) => {
    if (engine.ws && engine.ws.readyState === win.WebSocket.OPEN) {
      engine.ws.send(JSON.stringify(obj));
    }
  };

  engine.requestKeyframe = (force = false) => {
    if (engine.paused || engine.bossCamouflage || engine.destroyed || !engine.connectedSerial) return;
    const now = Date.now();
    if (!force && now - engine.lastKeyframeReqAt < 1200) return;
    engine.lastKeyframeReqAt = now;
    engine.sendWs({ type: "request-keyframe" });
  };

  engine.ensureFirstFrame = () => {
    clearFirstFrameWatchdog();
    if (engine.hasFrame || engine.paused || engine.bossCamouflage || engine.destroyed || !engine.connectedSerial) {
      return;
    }
    // 若已连接 1.4 秒仍未收到任何一帧，主动请求新关键帧 + PNG 首帧兜底，彻底消灭白屏
    engine.firstFrameWatchdog = win.setTimeout(() => {
      engine.firstFrameWatchdog = null;
      if (!engine.hasFrame && engine.connectedSerial && !engine.paused && !engine.bossCamouflage && !engine.destroyed) {
        log("First frame watchdog triggered -> requesting keyframe + PNG fallback frame");
        engine.requestKeyframe(true);
      }
    }, 1400);
  };

  function sampleFrameLuminance(source) {
    const now = Date.now();
    if (engine.lastLumaSampleAt && now - engine.lastLumaSampleAt < 3000) return;
    engine.lastLumaSampleAt = now;
    try {
      sampleCtx.drawImage(source, 0, 0, 8, 8);
      const data = sampleCtx.getImageData(0, 0, 8, 8).data;
      const indices = [0, 7, 56, 63];
      let sum = 0;
      for (const idx of indices) {
        const off = idx * 4;
        sum += 0.299 * data[off] + 0.587 * data[off + 1] + 0.114 * data[off + 2];
      }
      const nextDark = sum / indices.length < 120;
      if (nextDark !== engine.frameIsDark) {
        engine.frameIsDark = nextDark;
        if (engine.colorMode === "blend") {
          forEachView((v) => v.applyColorStyle());
        }
      }
    } catch {
      // ignore
    }
  }

  function paintFrameToAllViews(source, w, h, kindLabel) {
    if (engine.paused || engine.bossCamouflage || engine.destroyed) return;
    if (!w || !h) return;
    clearFirstFrameWatchdog();
    if (frameCanvas.width !== w || frameCanvas.height !== h) {
      frameCanvas.width = w;
      frameCanvas.height = h;
    }
    frameCtx.drawImage(source, 0, 0, w, h);
    engine.hasFrame = true;
    hideOverlay();

    forEachView((v) => {
      if (v.host.isConnected) {
        v.paintFromSource(frameCanvas, w, h);
      }
    });

    engine.frameCount++;
    const sampleMod = kindLabel === "PNG" ? 15 : 120;
    if (engine.frameCount === 1 || engine.frameCount % sampleMod === 0) {
      sampleFrameLuminance(frameCanvas);
    }
    if (!engine.firstFrameLogged) {
      engine.firstFrameLogged = true;
      forEachView((v) => v.applyColorStyle());
      log(`First ${kindLabel} frame rendered: ${w}x${h}`);
    }
  }

  function scheduleFramePaint(frame) {
    if (engine.pendingFrame) {
      try {
        engine.pendingFrame.close();
      } catch {}
    }
    engine.pendingFrame = frame;
    if (engine.rafScheduled) return;
    engine.rafScheduled = true;
    win.requestAnimationFrame(() => {
      engine.rafScheduled = false;
      const f = engine.pendingFrame;
      engine.pendingFrame = null;
      if (!f) return;
      try {
        paintFrameToAllViews(f, f.displayWidth, f.displayHeight, "H264");
      } finally {
        try {
          f.close();
        } catch {}
      }
    });
  }

  function resetH264Decoder() {
    if (engine.pendingFrame) {
      try {
        engine.pendingFrame.close();
      } catch {}
      engine.pendingFrame = null;
    }
    if (engine.h264Decoder) {
      try {
        engine.h264Decoder.close();
      } catch {}
      engine.h264Decoder = null;
    }
    engine.h264ReadyForDelta = false;
    engine.annexBBuffer = new Uint8Array(0);
    engine.lastSps = null;
    engine.lastPps = null;
  }

  function fallbackToPng() {
    resetH264Decoder();
    engine.sendWs({ type: "fallback-png" });
  }

  function handleH264RecoverableError(reason = "") {
    if (reason) log(`VideoDecoder error: ${reason}`);
    const now = Date.now();
    if (!engine.h264ErrorWindowStart || now - engine.h264ErrorWindowStart > 10000) {
      engine.h264ErrorWindowStart = now;
      engine.h264ErrorCount = 0;
    }
    engine.h264ErrorCount++;
    resetH264Decoder();
    const threshold = engine.firstFrameLogged ? 4 : 2;
    if (engine.h264ErrorCount >= threshold) {
      fallbackToPng();
    } else {
      // 重置解码器后立刻请求新关键帧，避免静止屏幕死等下一个 IDR
      engine.requestKeyframe();
    }
  }

  function ensureH264Decoder(sps) {
    const VideoDecoderCtor = win.VideoDecoder || globalThis.VideoDecoder;
    if (!VideoDecoderCtor) {
      engine.sendWs({ type: "fallback-png" });
      return false;
    }
    if (engine.h264Decoder && engine.h264Decoder.state === "configured") return true;
    const codec = `avc1.${toHex2(sps[1])}${toHex2(sps[2])}${toHex2(sps[3])}`;
    engine.h264Decoder = new VideoDecoderCtor({
      output: (frame) => {
        if (engine.paused || engine.bossCamouflage || engine.destroyed) {
          frame.close();
          return;
        }
        scheduleFramePaint(frame);
      },
      error: (err) => {
        handleH264RecoverableError(String(err));
      },
    });
    engine.h264Decoder.configure({
      codec,
      hardwareAcceleration: "prefer-hardware",
      optimizeForLatency: true,
    });
    engine.h264ReadyForDelta = false;
    return true;
  }

  function handleNalu(nalu) {
    if (!nalu || nalu.length === 0) return;
    const EncodedVideoChunkCtor = win.EncodedVideoChunk || globalThis.EncodedVideoChunk;
    const nalType = nalu[0] & 0x1f;
    if (nalType === 7) {
      engine.lastSps = nalu;
      return;
    }
    if (nalType === 8) {
      engine.lastPps = nalu;
      return;
    }
    if (nalType === 5) {
      if (!engine.lastSps || !engine.lastPps) return;
      try {
        if (!ensureH264Decoder(engine.lastSps)) return;
      } catch {
        return fallbackToPng();
      }
      const sc = new Uint8Array([0, 0, 0, 1]);
      const au = new Uint8Array(
        sc.length + engine.lastSps.length + sc.length + engine.lastPps.length + sc.length + nalu.length
      );
      let off = 0;
      au.set(sc, off); off += sc.length;
      au.set(engine.lastSps, off); off += engine.lastSps.length;
      au.set(sc, off); off += sc.length;
      au.set(engine.lastPps, off); off += engine.lastPps.length;
      au.set(sc, off); off += sc.length;
      au.set(nalu, off);
      try {
        const ts = Math.round((win.performance?.now?.() || Date.now()) * 1000);
        engine.h264Decoder.decode(
          new EncodedVideoChunkCtor({
            type: "key",
            timestamp: ts,
            data: au,
          })
        );
        engine.h264ReadyForDelta = true;
      } catch (err) {
        handleH264RecoverableError(`IDR decode: ${err}`);
      }
      return;
    }
    if (
      nalType === 1 &&
      engine.h264ReadyForDelta &&
      engine.h264Decoder &&
      engine.h264Decoder.state === "configured"
    ) {
      const packet = concatUint8(new Uint8Array([0, 0, 0, 1]), nalu);
      try {
        const ts = Math.round((win.performance?.now?.() || Date.now()) * 1000);
        engine.h264Decoder.decode(
          new EncodedVideoChunkCtor({
            type: "delta",
            timestamp: ts,
            data: packet,
          })
        );
      } catch (err) {
        handleH264RecoverableError(`delta decode: ${err}`);
      }
    }
  }

  function pushH264Chunk(bytes) {
    engine.annexBBuffer = concatUint8(engine.annexBBuffer, bytes);
    if (engine.annexBBuffer.length > 2 * 1024 * 1024) {
      engine.annexBBuffer = engine.annexBBuffer.slice(engine.annexBBuffer.length - 512 * 1024);
    }
    let first = findStartCode(engine.annexBBuffer, 0);
    if (!first) return;
    while (first) {
      const next = findStartCode(engine.annexBBuffer, first.index + first.length);
      if (!next) {
        if (first.index > 0) engine.annexBBuffer = engine.annexBBuffer.slice(first.index);
        break;
      }
      const nalu = engine.annexBBuffer.slice(first.index + first.length, next.index);
      handleNalu(nalu);
      engine.annexBBuffer = engine.annexBBuffer.slice(next.index);
      first = findStartCode(engine.annexBBuffer, 0);
    }
  }

  async function renderPngFrame(bytes) {
    if (engine.pngDrawing || engine.paused || engine.bossCamouflage || engine.destroyed) return;
    engine.pngDrawing = true;
    try {
      const BlobCtor = win.Blob || globalThis.Blob;
      const blob = new BlobCtor([bytes], { type: "image/png" });
      const bmp = await win.createImageBitmap(blob);
      if (engine.paused || engine.bossCamouflage || engine.destroyed) {
        bmp.close();
        return;
      }
      paintFrameToAllViews(bmp, bmp.width, bmp.height, "PNG");
      bmp.close();
    } catch {
      // ignore
    } finally {
      engine.pngDrawing = false;
    }
  }

  engine.setPaused = (nextPaused, silent = false) => {
    engine.paused = Boolean(nextPaused);
    if (engine.paused) {
      clearFirstFrameWatchdog();
      resetH264Decoder();
    } else {
      engine.bossCamouflage = false;
    }
    forEachView((v) => v.syncPaused(engine.paused));
    engine.sendWs({ type: "pause", paused: engine.paused });
    if (!engine.paused && engine.connectedSerial) {
      if (engine.hasFrame) {
        forEachView((v) => v.paintFromSource(frameCanvas, frameCanvas.width, frameCanvas.height));
      } else {
        engine.ensureFirstFrame();
      }
    }
    if (silent) return;
    if (engine.paused) setStatus("已暂停", "paused");
    else setStatus(formatConnectedStatus(), "ok");
  };

  engine.setBossCamouflage = (hide) => {
    engine.bossCamouflage = Boolean(hide);
    if (hide) {
      engine.setPaused(true, true);
      forEachView((v) => {
        v.clearCanvas();
        v.setBossDecoyVisible(true);
      });
      setStatus("就绪", "");
    } else {
      forEachView((v) => v.setBossDecoyVisible(false));
      engine.setPaused(false);
      if (!engine.connectedSerial) {
        showOverlay("尚未检测到运行中的 MuMu 实例");
      } else if (engine.hasFrame) {
        hideOverlay();
        forEachView((v) => v.paintFromSource(frameCanvas, frameCanvas.width, frameCanvas.height));
      } else {
        showOverlay("已连接，正在加载画面...", false);
        engine.ensureFirstFrame();
      }
    }
  };

  engine.syncWheelLockUi = (locked, announce = false) => {
    forEachView((v) => v.syncWheelLockUi(locked, announce));
  };

  engine.cycleColorMode = () => {
    const order = ["blend", "gray", "normal"];
    const nextIdx = (order.indexOf(engine.colorMode) + 1) % order.length;
    engine.colorMode = order[nextIdx];
    forEachView((v) => v.applyColorStyle());
  };

  engine.setOpacity = (val) => {
    engine.opacity = Math.max(25, Math.min(100, Number(val) || 100));
    forEachView((v) => v.syncOpacity(engine.opacity));
  };

  engine.setCrop = (rawCrop, persist = false) => {
    const next = persist ? saveCropConfig(rawCrop) : normalizeCropConfig(rawCrop);
    engine.crop = next;
    forEachView((v) => {
      v.syncCropButton();
      if (engine.hasFrame && !engine.paused && !engine.bossCamouflage) {
        v.paintFromSource(frameCanvas, frameCanvas.width, frameCanvas.height);
      }
    });
  };

  engine.dispatchWheel = (e, viewForCoords = null) => {
    if (engine.paused || engine.bossCamouflage || engine.destroyed) return false;
    if (!e || !e.deltaY) return false;
    const now = Date.now();
    if (now - engine.wheelLock < 110) return true;
    engine.wheelLock = now;
    const pt =
      (viewForCoords && viewForCoords.toDeviceCoords(e.clientX, e.clientY)) ||
      mapViewPointToDevice(0.5, 0.5, engine.deviceWidth, engine.deviceHeight, engine.crop);
    const stepPct = Number(getPref("wheelStepPct", 7)) || 7;
    engine.sendWs({
      type: "wheel",
      x: pt.x,
      y: pt.y,
      deltaY: e.deltaY,
      stepPct,
    });
    return true;
  };

  engine.toggleStreamMode = async () => {
    const next = engine.currentMode === "h264" ? "png" : "h264";
    resetH264Decoder();
    try {
      await fetch(`${apiBase()}/api/mode?token=${encodeURIComponent(bridgeToken)}`, {
        method: "POST",
        headers: authHeaders(),
        body: JSON.stringify({ mode: next }),
      });
    } catch {}
  };

  engine.doConnect = async () => {
    setStatus("正在连接 MuMu ADB...");
    try {
      const res = await fetch(`${apiBase()}/api/connect?token=${encodeURIComponent(bridgeToken)}`, {
        method: "POST",
        headers: authHeaders(),
        body: JSON.stringify({}),
      });
      const data = await res.json();
      if (data.connected) {
        engine.connectedSerial = data.serial || engine.connectedSerial;
        engine.deviceWidth = data.width || engine.deviceWidth;
        engine.deviceHeight = data.height || engine.deviceHeight;
        setStatus(formatConnectedStatus(), "ok");
        if (engine.hasFrame) {
          hideOverlay();
        } else {
          showOverlay("已连接，正在加载画面...", false);
          engine.ensureFirstFrame();
        }
      } else {
        engine.connectedSerial = "";
        setStatus("未找到在线 MuMu 实例");
        showOverlay("未检测到运行中的 MuMu 实例，请点击下方启动或连接");
      }
    } catch {
      setStatus("桥接未就绪");
      showOverlay("本地桥接服务未响应，请点击重连");
    }
  };

  engine.refreshInstances = async () => {
    try {
      const res = await fetch(`${apiBase()}/api/status?token=${encodeURIComponent(bridgeToken)}`);
      const data = await res.json();
      if (Array.isArray(data.instances) && data.instances.length > 0) {
        engine.firstMuMuIndex = data.instances[0].index;
        engine.launchLabel = `启动 ${data.instances[0].name}`;
        forEachView((v) => v.setLaunchLabel(engine.launchLabel));
      }
    } catch {}
  };

  engine.launchMuMu = async () => {
    setStatus("正在启动 MuMu...");
    showOverlay("已发送启动指令，等待 MuMu 开机（约 10–25 秒）...");
    try {
      await fetch(`${apiBase()}/api/launch?token=${encodeURIComponent(bridgeToken)}`, {
        method: "POST",
        headers: authHeaders(),
        body: JSON.stringify({ index: engine.firstMuMuIndex }),
      });
      win.setTimeout(() => engine.doConnect(), 6000);
      win.setTimeout(() => engine.doConnect(), 14000);
    } catch {}
  };

  engine.connectWs = () => {
    if (engine.destroyed || !bridgeToken) return;
    resetH264Decoder();
    clearFirstFrameWatchdog();
    engine.pointerDown = null;
    if (engine.reconnectTimer) {
      win.clearTimeout(engine.reconnectTimer);
      engine.reconnectTimer = null;
    }
    if (engine.ws) {
      try {
        engine.ws.close();
      } catch {}
      engine.ws = null;
    }

    const wsUrl = `ws://127.0.0.1:${bridgePort}/ws?token=${encodeURIComponent(bridgeToken)}`;
    const ws = new win.WebSocket(wsUrl + (engine.paused ? "&paused=1" : ""));
    ws.binaryType = "arraybuffer";
    engine.ws = ws;

    ws.onopen = () => {
      if (engine.ws !== ws) return;
      engine.sendWs({ type: "pause", paused: engine.paused });
      log("WS connected to local bridge");
      setStatus("桥接已连，等待设备...");
      engine.refreshInstances();
    };

    ws.onmessage = (ev) => {
      if (engine.ws !== ws) return;
      if (typeof ev.data === "string") {
        try {
          const msg = JSON.parse(ev.data);
          if (msg.type === "hello" || msg.type === "device-connected") {
            engine.connectedSerial = msg.serial || "";
            engine.deviceWidth = msg.width || engine.deviceWidth;
            engine.deviceHeight = msg.height || engine.deviceHeight;
            engine.currentMode = msg.mode || engine.currentMode;
            forEachView((v) => v.syncMode(engine.currentMode));
            if (msg.connected) {
              setStatus(formatConnectedStatus(), "ok");
              if (engine.hasFrame) {
                hideOverlay();
              } else {
                showOverlay("已连接，正在加载画面...", false);
                engine.ensureFirstFrame();
              }
            } else {
              showOverlay("尚未检测到运行中的 MuMu 实例");
            }
          } else if (msg.type === "mode-changed" || msg.type === "notice") {
            if (msg.mode) {
              engine.currentMode = msg.mode;
              forEachView((v) => v.syncMode(engine.currentMode));
              resetH264Decoder();
              setStatus(formatConnectedStatus(), "ok");
              if (!engine.hasFrame) engine.ensureFirstFrame();
            }
          }
        } catch {}
        return;
      }

      const view = new Uint8Array(ev.data);
      if (view.length < 2) return;
      const typeByte = view[0];
      const payload = view.subarray(1);
      if (typeByte === 0x03) {
        handleNalu(payload);
      } else if (typeByte === 0x01) {
        pushH264Chunk(payload);
      } else if (typeByte === 0x02) {
        renderPngFrame(payload);
      }
    };

    ws.onclose = () => {
      if (engine.ws !== ws) return;
      engine.ws = null;
      engine.pointerDown = null;
      clearFirstFrameWatchdog();
      resetH264Decoder();
      if (engine.destroyed) return;
      setStatus("本地桥接断开，重连中...");
      engine.reconnectTimer = win.setTimeout(() => engine.connectWs(), 2000);
    };
  };

  engine.dispose = () => {
    engine.destroyed = true;
    clearFirstFrameWatchdog();
    if (engine.reconnectTimer) {
      win.clearTimeout(engine.reconnectTimer);
      engine.reconnectTimer = null;
    }
    resetH264Decoder();
    if (engine.ws) {
      try {
        engine.ws.close();
      } catch {}
      engine.ws = null;
    }
    for (const v of Array.from(engine.views)) {
      v.dispose();
    }
    engine.views.clear();
  };

  if (bridgeReady) {
    engine.connectWs();
  }
  return engine;
}

function getOrCreateWindowEngine(win) {
  let engine = windowEngineMap.get(win);
  if (!engine) {
    engine = createWindowEngine(win);
    if (bossHidden) engine.setBossCamouflage(true);
    windowEngineMap.set(win, engine);
  }
  return engine;
}

function switchBackToInfoTab(doc) {
  const selectors = [
    'button[data-pane="info"]',
    '.btn[data-pane="info"]',
    '[data-pane="info"]',
  ];
  for (const sel of selectors) {
    const btn = doc.querySelector(sel);
    if (btn && typeof btn.click === "function") {
      btn.click();
      return;
    }
  }
}

function toggleWheelLock(win, forceLocked = null, announce = true) {
  const nextLocked = forceLocked === null ? !wheelLocked : Boolean(forceLocked);
  if (nextLocked && bossHidden) return;
  const changed = nextLocked !== wheelLocked;
  wheelLocked = nextLocked;
  for (const w of trackedWindows) {
    const engine = windowEngineMap.get(w);
    if (engine?.syncWheelLockUi) {
      engine.syncWheelLockUi(wheelLocked, announce && changed);
    }
  }
  if (changed) log(`Global wheel lock: ${wheelLocked ? "ON" : "OFF"}`);
}

function toggleBossMode(win, forceHide = null) {
  const nextHidden = forceHide === null ? !bossHidden : Boolean(forceHide);
  bossHidden = nextHidden;
  if (bossHidden && wheelLocked) {
    toggleWheelLock(win, false, false);
  }
  for (const w of trackedWindows) {
    const engine = windowEngineMap.get(w);
    if (!engine) continue;
    engine.setBossCamouflage(bossHidden);
  }
}

async function restartBridgeAndReload() {
  await startBridgeProcess();
}

function mountIntoBody(body, doc) {
  if (!body) return;
  const targetDoc = body.ownerDocument || doc || Zotero.getMainWindow()?.document;
  const topWin = targetDoc?.defaultView?.top || targetDoc?.defaultView || Zotero.getMainWindow();
  if (!topWin || !targetDoc) return;

  attachWindow(topWin);
  const engine = getOrCreateWindowEngine(topWin);

  body.style.padding = "0";
  body.style.margin = "0";

  let view = bodyViewMap.get(body);
  if (!view || view.disposed || !body.contains(view.host)) {
    if (view && !view.disposed) {
      view.dispose();
    }
    body.textContent = "";
    view = createViewInstance(body, targetDoc, engine);
    bodyViewMap.set(body, view);
    engine.views.add(view);
    body.appendChild(view.host);
    view.applyColorStyle();
    log(`UI view mounted into section body (total views=${engine.views.size})`);
  } else {
    view.applyColorStyle();
    if (engine.hasFrame && !engine.paused && !engine.bossCamouflage) {
      view.paintFromSource(engine.frameCanvas, engine.frameCanvas.width, engine.frameCanvas.height);
    }
  }

  // 若尚未建立 WS 且桥接已就绪，触发连接；若已连接设备但还未出首帧，启动兜底看门狗
  if (!engine.ws && bridgeReady && !engine.destroyed) {
    engine.connectWs();
  } else if (engine.connectedSerial && !engine.hasFrame && !engine.paused && !engine.bossCamouflage) {
    engine.ensureFirstFrame();
  }
}

function registerSidebarSection() {
  if (!Zotero.ItemPaneManager?.registerSection) {
    log("Zotero.ItemPaneManager.registerSection unavailable");
    return;
  }
  registeredSectionID = Zotero.ItemPaneManager.registerSection({
    paneID: PANE_ID,
    pluginID: PLUGIN_ID,
    header: {
      l10nID: "supplement-preview-header",
      icon: `${rootURI}content/icons/preview-16.svg`,
      darkIcon: `${rootURI}content/icons/preview-16-dark.svg`,
    },
    sidenav: {
      l10nID: "supplement-preview-sidenav",
      icon: `${rootURI}content/icons/preview-20.svg`,
      darkIcon: `${rootURI}content/icons/preview-20-dark.svg`,
    },
    onInit: ({ body, doc }) => {
      mountIntoBody(body, doc);
    },
    onRender: ({ body, doc }) => {
      mountIntoBody(body, doc);
    },
    onToggle: ({ body, doc }) => {
      mountIntoBody(body, doc);
    },
    onItemChange: ({ body, doc, setEnabled }) => {
      if (typeof setEnabled === "function") setEnabled(true);
      mountIntoBody(body, doc);
      return true;
    },
    onDestroy: ({ body }) => {
      if (!body) return;
      const view = bodyViewMap.get(body);
      if (view) {
        view.dispose();
        bodyViewMap.delete(body);
      } else {
        const host = body.querySelector(".supplement-preview-host");
        if (host) host.remove();
      }
    },
  });
  log(`Registered section: ${registeredSectionID}`);
}

function registerMenus() {
  if (!Zotero.MenuManager?.registerMenu) return;
  try {
    const id = Zotero.MenuManager.registerMenu({
      menuID: "supplement-preview-menu-boss",
      pluginID: PLUGIN_ID,
      target: "main/menubar/tools",
      menus: [
        {
          menuType: "menuitem",
          l10nID: "supplement-preview-menu-boss",
          onCommand: () => toggleBossMode(Zotero.getMainWindow()),
        },
        {
          menuType: "menuitem",
          l10nID: "supplement-preview-menu-wheel-lock",
          onCommand: () => toggleWheelLock(Zotero.getMainWindow()),
        },
        {
          menuType: "menuitem",
          l10nID: "supplement-preview-menu-restart",
          onCommand: () => {
            restartBridgeAndReload();
          },
        },
      ],
    });
    if (id) registeredMenuIDs.push(id);
  } catch (err) {
    log(`MenuManager registration skipped: ${err}`);
  }
}

function triggerBossModeDebounced(win) {
  const now = Date.now();
  if (now - lastBossTriggerAt < 180) return;
  lastBossTriggerAt = now;
  toggleBossMode(win);
}

function triggerWheelLockDebounced(win) {
  const now = Date.now();
  if (now - lastWheelToggleAt < 180) return;
  lastWheelToggleAt = now;
  toggleWheelLock(win);
}

function attachWindow(win) {
  if (!win || trackedWindows.has(win)) return;
  trackedWindows.add(win);

  try {
    win.MozXULElement?.insertFTLIfNeeded("supplement-preview.ftl");
  } catch (err) {
    log(`insertFTLIfNeeded error: ${err}`);
  }

  const engine = getOrCreateWindowEngine(win);
  const heldMods = { ctrlKey: false, altKey: false, shiftKey: false, metaKey: false };
  const syncMods = (e) => {
    heldMods.ctrlKey = Boolean(e.ctrlKey);
    heldMods.altKey = Boolean(e.altKey);
    heldMods.shiftKey = Boolean(e.shiftKey);
    heldMods.metaKey = Boolean(e.metaKey);
  };
  const clearMods = () => {
    heldMods.ctrlKey = false;
    heldMods.altKey = false;
    heldMods.shiftKey = false;
    heldMods.metaKey = false;
  };

  engine.keyHandler = (e) => {
    syncMods(e);
    if (matchesBossKey(e)) {
      e.preventDefault();
      e.stopPropagation();
      e.stopImmediatePropagation();
      if (!e.repeat) triggerBossModeDebounced(win);
      return;
    }
    if (matchesWheelLockKey(e)) {
      e.preventDefault();
      e.stopPropagation();
      e.stopImmediatePropagation();
      if (!e.repeat) triggerWheelLockDebounced(win);
      return;
    }
    // 若正在画面裁剪编辑态，支持 Enter 确认 / Escape 取消
    if (e.key === "Enter" || e.key === "Escape") {
      let handled = false;
      for (const v of engine.views) {
        if (v.cropEditing) {
          v.setCropEditing(false, e.key === "Enter");
          handled = true;
        }
      }
      if (handled) {
        e.preventDefault();
        e.stopPropagation();
      }
    }
  };
  engine.keyUpHandler = (e) => {
    syncMods(e);
  };
  engine.blurHandler = clearMods;
  engine.mouseDownHandler = (e) => {
    if (matchesBossMouse(e)) {
      e.preventDefault();
      e.stopPropagation();
      e.stopImmediatePropagation();
      triggerBossModeDebounced(win);
      return;
    }
    if (matchesWheelLockMouse(e)) {
      e.preventDefault();
      e.stopPropagation();
      e.stopImmediatePropagation();
      triggerWheelLockDebounced(win);
    }
  };
  engine.mouseBlockHandler = (e) => {
    if (matchesBossMouse(e) || matchesWheelLockMouse(e)) {
      e.preventDefault();
      e.stopPropagation();
      e.stopImmediatePropagation();
    }
  };
  engine.appCommandHandler = (e) => {
    if (matchesBossAppCommand(e, heldMods)) {
      e.preventDefault();
      e.stopPropagation();
      e.stopImmediatePropagation();
      triggerBossModeDebounced(win);
      return;
    }
    if (matchesWheelLockAppCommand(e, heldMods)) {
      e.preventDefault();
      e.stopPropagation();
      e.stopImmediatePropagation();
      triggerWheelLockDebounced(win);
    }
  };
  engine.globalWheelHandler = (e) => {
    if (!wheelLocked || bossHidden || engine.paused || engine.destroyed) return;
    e.preventDefault();
    e.stopPropagation();
    e.stopImmediatePropagation();
    let matchedView = null;
    for (const v of engine.views) {
      if (e.target === v.canvas) {
        matchedView = v;
        break;
      }
    }
    engine.dispatchWheel(e, matchedView);
  };

  engine.globalWheelTarget = win.windowRoot || win;
  const target = engine.globalWheelTarget;
  target.addEventListener("wheel", engine.globalWheelHandler, {
    capture: true,
    passive: false,
  });
  target.addEventListener("keydown", engine.keyHandler, true);
  target.addEventListener("keyup", engine.keyUpHandler, true);
  target.addEventListener("mousedown", engine.mouseDownHandler, true);
  target.addEventListener("mouseup", engine.mouseBlockHandler, true);
  target.addEventListener("auxclick", engine.mouseBlockHandler, true);
  target.addEventListener("AppCommand", engine.appCommandHandler, true);
  engine.prefsEventHandler = (e) => {
    const key = e?.detail?.key || "";
    handlePrefKeyChanged(key);
  };
  win.addEventListener("supplement-preview-prefs-changed", engine.prefsEventHandler);
  win.addEventListener("blur", engine.blurHandler);
}

function detachWindow(win) {
  if (!win || !trackedWindows.has(win)) return;
  trackedWindows.delete(win);

  const engine = windowEngineMap.get(win);
  if (engine) {
    const target = engine.globalWheelTarget || win;
    if (engine.keyHandler) target.removeEventListener("keydown", engine.keyHandler, true);
    if (engine.keyUpHandler) target.removeEventListener("keyup", engine.keyUpHandler, true);
    if (engine.prefsEventHandler) {
      win.removeEventListener("supplement-preview-prefs-changed", engine.prefsEventHandler);
    }
    if (engine.blurHandler) win.removeEventListener("blur", engine.blurHandler);
    if (engine.mouseDownHandler) target.removeEventListener("mousedown", engine.mouseDownHandler, true);
    if (engine.mouseBlockHandler) {
      target.removeEventListener("mouseup", engine.mouseBlockHandler, true);
      target.removeEventListener("auxclick", engine.mouseBlockHandler, true);
    }
    if (engine.appCommandHandler) target.removeEventListener("AppCommand", engine.appCommandHandler, true);
    if (engine.globalWheelHandler) {
      target.removeEventListener("wheel", engine.globalWheelHandler, {
        capture: true,
      });
    }
    engine.dispose();
    windowEngineMap.delete(win);
  }
}

function install() {}
function uninstall() {}

async function registerPrefPane() {
  if (!Zotero.PreferencePanes?.register) return;
  try {
    registeredPrefPaneID = await Zotero.PreferencePanes.register({
      pluginID: PLUGIN_ID,
      id: "supplement-preview-prefpane",
      label: "补充预览",
      image: "content/icons/preview-20.svg",
      src: "content/preferences.xhtml",
      scripts: ["content/preferences.js"],
    });
    log(`Registered preference pane: ${registeredPrefPaneID}`);
  } catch (err) {
    log(`PreferencePanes.register error: ${err}`);
  }
}

function handlePrefKeyChanged(key) {
  if (key === "cropTop" || key === "cropBottom" || key === "cropLeft" || key === "cropRight") {
    const crop = getCropConfig();
    for (const w of trackedWindows) {
      const engine = windowEngineMap.get(w);
      if (engine && !engine.destroyed) {
        engine.setCrop(crop, false);
      }
    }
  } else if (key === "defaultOpacity") {
    const op = Number(getPref("defaultOpacity", 100)) || 100;
    for (const w of trackedWindows) {
      const engine = windowEngineMap.get(w);
      if (engine && !engine.destroyed) engine.setOpacity(op);
    }
  } else if (key === "bossDecoyText") {
    for (const w of trackedWindows) {
      const engine = windowEngineMap.get(w);
      if (engine && !engine.destroyed && engine.bossCamouflage) {
        for (const v of engine.views) v.renderBossDecoy();
      }
    }
  } else if (key === "defaultColorMode") {
    const mode = String(getPref("defaultColorMode", "blend"));
    for (const w of trackedWindows) {
      const engine = windowEngineMap.get(w);
      if (engine && !engine.destroyed) {
        engine.colorMode = mode;
        for (const v of engine.views) v.applyColorStyle();
      }
    }
  }
}

function getPrefsService() {
  if (Zotero.Prefs?.rootBranch?.addObserver) return Zotero.Prefs.rootBranch;
  return (
    (typeof Services !== "undefined" && Services?.prefs) ||
    Zotero.getMainWindow()?.Services?.prefs ||
    null
  );
}

function registerPrefObservers() {
  const prefsSvc = getPrefsService();
  if (prefObserverObj || !prefsSvc?.addObserver) return;
  prefObserverObj = (_subject, _topic, data) => {
    if (!data || !data.startsWith(PREF_PREFIX)) return;
    handlePrefKeyChanged(data.slice(PREF_PREFIX.length));
  };
  try {
    prefsSvc.addObserver(PREF_PREFIX, prefObserverObj);
  } catch (err) {
    log(`prefs.addObserver error: ${err}`);
    prefObserverObj = null;
  }
}

async function startup({ rootURI: uri }) {
  rootURI = uri;
  const mainWin = Zotero.getMainWindow();
  if (mainWin) {
    try {
      mainWin.MozXULElement?.insertFTLIfNeeded("supplement-preview.ftl");
    } catch {}
    attachWindow(mainWin);
  }
  // 同步尽早注册侧边栏分区与菜单，避免等待 Bridge 启动期间漏掉恢复标签页的 onInit
  registerSidebarSection();
  registerMenus();
  registerPrefObservers();
  await registerPrefPane();
  await startBridgeProcess();
}

function onMainWindowLoad({ window }) {
  attachWindow(window);
}

function onMainWindowUnload({ window }) {
  detachWindow(window);
}

async function shutdown() {
  for (const win of Array.from(trackedWindows)) {
    detachWindow(win);
  }

  if (registeredSectionID && Zotero.ItemPaneManager?.unregisterSection) {
    try {
      Zotero.ItemPaneManager.unregisterSection(registeredSectionID);
    } catch {
      // ignore
    }
    registeredSectionID = null;
  }

  if (registeredPrefPaneID && Zotero.PreferencePanes?.unregister) {
    try {
      Zotero.PreferencePanes.unregister(registeredPrefPaneID);
    } catch {
      // ignore
    }
    registeredPrefPaneID = null;
  }

  if (Zotero.MenuManager?.unregisterMenu) {
    for (const id of registeredMenuIDs) {
      try {
        Zotero.MenuManager.unregisterMenu(id);
      } catch {
        // ignore
      }
    }
    registeredMenuIDs = [];
  }

  const prefsSvc = getPrefsService();
  if (prefObserverObj && prefsSvc?.removeObserver) {
    try {
      prefsSvc.removeObserver(PREF_PREFIX, prefObserverObj);
    } catch {
      // ignore
    }
    prefObserverObj = null;
  }

  await stopBridgeProcess();
}
