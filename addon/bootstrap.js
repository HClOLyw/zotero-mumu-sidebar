/* global Zotero, ChromeUtils, Services */

const PLUGIN_ID = "supplement-preview@mumu.local";
const PANE_ID = "supplement-preview-pane";
const PREF_PREFIX = "extensions.supplementPreview.";
const XHTML_NS = "http://www.w3.org/1999/xhtml";

let rootURI = "";
let bridgeProc = null;
let bridgeToken = "";
let bridgePort = 17891;
let registeredSectionID = null;
let registeredPrefPaneID = null;
let registeredMenuIDs = [];
let bossHidden = false;

const windowStateMap = new WeakMap();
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

function normalizeEventKeyToken(e) {
  const code = String(e.code || "");
  if (/^Key[A-Z]$/.test(code)) return code.slice(3).toLowerCase();
  if (/^Digit[0-9]$/.test(code)) return code.slice(5);
  if (/^F([1-9]|1[0-2])$/.test(code)) return code.toLowerCase();
  if (code === "Backquote") return "backquote";
  if (code === "Space") return "space";
  if (code === "Escape") return "escape";
  const k = String(e.key || "");
  if (k === " ") return "space";
  if (k === "`" || k === "~") return "backquote";
  return k.toLowerCase();
}

function matchesBossKey(e) {
  const raw = String(getPref("bossKey", "Ctrl+Shift+H") || "").trim();
  if (!raw || raw.toUpperCase() === "NONE") return false;
  const tokens = raw.split("+").map((t) => t.trim().toLowerCase()).filter(Boolean);
  if (tokens.length === 0) return false;

  const needCtrl = tokens.includes("ctrl") || tokens.includes("control");
  const needAlt = tokens.includes("alt");
  const needShift = tokens.includes("shift");
  const needMeta = tokens.includes("meta") || tokens.includes("cmd");
  const keyToken = tokens.find(
    (t) => !["ctrl", "control", "alt", "shift", "meta", "cmd"].includes(t)
  );
  if (!keyToken || keyToken.startsWith("mouse")) return false;

  if (Boolean(e.ctrlKey) !== needCtrl) return false;
  if (Boolean(e.altKey) !== needAlt) return false;
  if (Boolean(e.shiftKey) !== needShift) return false;
  if (Boolean(e.metaKey) !== needMeta) return false;

  const normCode = normalizeEventKeyToken(e);
  const rawKey = e.key === " " ? "space" : String(e.key || "").toLowerCase();
  return normCode === keyToken || rawKey === keyToken;
}

function mouseButtonToken(button) {
  if (button === 3) return "mouse4";
  if (button === 4) return "mouse5";
  if (button === 1) return "mousemiddle";
  return "";
}

function matchesBossMouse(e) {
  const btnToken = mouseButtonToken(e.button);
  if (!btnToken) return false;
  const raw = String(getPref("bossKey", "Ctrl+Shift+H") || "").trim();
  if (!raw || raw.toUpperCase() === "NONE") return false;
  const tokens = raw.split("+").map((t) => t.trim().toLowerCase()).filter(Boolean);
  const keyToken = tokens.find(
    (t) => !["ctrl", "control", "alt", "shift", "meta", "cmd"].includes(t)
  );
  if (keyToken !== btnToken) return false;

  const needCtrl = tokens.includes("ctrl") || tokens.includes("control");
  const needAlt = tokens.includes("alt");
  const needShift = tokens.includes("shift");
  const needMeta = tokens.includes("meta") || tokens.includes("cmd");
  if (Boolean(e.ctrlKey) !== needCtrl) return false;
  if (Boolean(e.altKey) !== needAlt) return false;
  if (Boolean(e.shiftKey) !== needShift) return false;
  if (Boolean(e.metaKey) !== needMeta) return false;
  return true;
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

    for (let i = 0; i < 15; i++) {
      if (await isBridgeHealthy(bridgePort)) break;
      await Zotero.Promise.delay(200);
    }
  } catch (err) {
    log(`Failed to spawn bridge: ${err}`);
    bridgeProc = null;
  }
}

async function stopBridgeProcess() {
  if (!bridgeProc) return;
  const proc = bridgeProc;
  bridgeProc = null;
  try {
    await proc.kill();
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

function createPlayerState(win) {
  const doc = win.document;

  const host = el(
    doc,
    "div",
    "position: relative; width: 100%; height: auto; min-height: 220px; display: flex; flex-direction: column; overflow: hidden; border: none; border-radius: 0; background: transparent; font-size: 12px; user-select: none; box-sizing: border-box;"
  );
  host.className = "supplement-preview-host";

  const btnStyle =
    "border: 1px solid rgba(128,128,128,0.35); background: rgba(255,255,255,0.88); color: #222; border-radius: 4px; padding: 2px 6px; font-size: 11px; cursor: pointer; line-height: 1.35; margin: 0;";

  // 顶部悬浮感应区 + 工具栏（平时隐藏，鼠标移到顶部边缘自动浮现）
  const topZone = el(
    doc,
    "div",
    "position: absolute; top: 0; left: 0; right: 0; height: 34px; z-index: 10; display: flex; align-items: flex-start;"
  );
  const topbar = el(
    doc,
    "div",
    "width: 100%; display: flex; align-items: center; gap: 4px; padding: 4px 6px; background: rgba(246,246,247,0.92); backdrop-filter: blur(6px); border-bottom: 1px solid rgba(128,128,128,0.22); color: #222; opacity: 0; pointer-events: none; transition: opacity 0.16s ease;"
  );
  const dot = el(
    doc,
    "span",
    "width: 7px; height: 7px; border-radius: 50%; background: #9aa0a6; flex-shrink: 0; display: inline-block;"
  );
  const statusText = el(
    doc,
    "span",
    "flex: 1; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; opacity: 0.85; font-size: 11px;",
    "就绪"
  );
  const btnMode = el(doc, "button", btnStyle, "H264");
  btnMode.title = "切换 H.264 / PNG 模式";
  const btnGray = el(doc, "button", btnStyle, "融色");
  btnGray.title = "点击切换：融色伪装 / 灰度 / 原色";
  const btnReconnect = el(doc, "button", btnStyle, "重连");
  btnReconnect.title = "重新连接 MuMu ADB";
  topbar.append(dot, statusText, btnMode, btnGray, btnReconnect);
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
  const hint = el(doc, "div", "font-size: 11px; opacity: 0.7;", "老板键：Ctrl + Shift + H · 移至顶/底边缘显隐工具栏");
  overlay.append(overlayMsg, overlayActions, hint);
  stage.append(canvas, overlay);

  // 底部悬浮感应区 + 工具栏（平时隐藏，鼠标移到底部边缘自动浮现）
  const bottomZone = el(
    doc,
    "div",
    "position: absolute; bottom: 0; left: 0; right: 0; height: 38px; z-index: 10; display: flex; align-items: flex-end;"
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
  const defaultOpacity = Math.max(25, Math.min(100, Number(getPref("defaultOpacity", 100)) || 100));
  const opacitySlider = el(doc, "input", "width: 48px; cursor: pointer;");
  opacitySlider.type = "range";
  opacitySlider.min = "25";
  opacitySlider.max = "100";
  opacitySlider.value = String(defaultOpacity);
  opacitySlider.title = "透明度";
  canvas.style.opacity = String(defaultOpacity / 100);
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

  const state = {
    win,
    host,
    canvas,
    ws: null,
    destroyed: false,
    reconnectTimer: null,
    connectedSerial: "",
    deviceWidth: 1080,
    deviceHeight: 1920,
    currentMode: "h264",
    paused: false,
    bossCamouflage: false,
    colorMode: String(getPref("defaultColorMode", "blend")), // "blend" | "gray" | "normal"
    sidebarBg: "#f6f6f7",
    sidebarIsDark: false,
    frameIsDark: false,
    frameCount: 0,
    lastLumaSampleAt: 0,
    pendingFrame: null,
    rafScheduled: false,
    firstMuMuIndex: "1",
    firstFrameLogged: false,
    h264Decoder: null,
    h264ReadyForDelta: false,
    h264ErrorCount: 0,
    annexBBuffer: new Uint8Array(0),
    lastSps: null,
    lastPps: null,
    frameTimestamp: 0,
    pngDrawing: false,
    pointerDown: null,
    wheelLock: 0,
    keyHandler: null,
    mouseDownHandler: null,
    mouseBlockHandler: null,
  };

  function authHeaders() {
    return { "x-bridge-token": bridgeToken, "Content-Type": "application/json" };
  }

  function apiBase() {
    return `http://127.0.0.1:${bridgePort}`;
  }

  function parseRgbLuma(colorStr) {
    const m = String(colorStr || "").match(/rgba?\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)(?:\s*,\s*([\d.]+))?\s*\)/i);
    if (!m) return null;
    const a = m[4] !== undefined ? Number(m[4]) : 1;
    if (a < 0.05) return null;
    const r = Number(m[1]), g = Number(m[2]), b = Number(m[3]);
    return { css: `rgb(${r}, ${g}, ${b})`, luma: 0.299 * r + 0.587 * g + 0.114 * b };
  }

  function sampleSidebarTheme() {
    let cur = host.parentElement;
    while (cur && cur !== doc.documentElement) {
      const bg = win.getComputedStyle(cur)?.backgroundColor;
      const parsed = parseRgbLuma(bg);
      if (parsed) {
        state.sidebarBg = parsed.css;
        state.sidebarIsDark = parsed.luma < 128;
        stage.style.background = state.sidebarBg;
        return;
      }
      cur = cur.parentElement;
    }
    state.sidebarBg = "#f6f6f7";
    state.sidebarIsDark = false;
    stage.style.background = state.sidebarBg;
  }

  function applyColorStyle() {
    if (state.colorMode === "normal") {
      stage.style.background = "transparent";
      canvas.style.filter = "";
      canvas.style.mixBlendMode = "normal";
      btnGray.textContent = "原色";
      return;
    }
    if (state.colorMode === "gray") {
      stage.style.background = "transparent";
      canvas.style.filter = "grayscale(100%) contrast(0.96)";
      canvas.style.mixBlendMode = "normal";
      btnGray.textContent = "灰度";
      return;
    }
    // "blend"：提取旁边侧边栏底色，自动匹配明暗极性并融合背景
    sampleSidebarTheme();
    btnGray.textContent = "融色";
    if (!state.sidebarIsDark) {
      if (state.frameIsDark) {
        canvas.style.filter = "grayscale(100%) invert(100%) contrast(1.65) brightness(1.05)";
      } else {
        canvas.style.filter = "grayscale(100%) contrast(1.12) brightness(1.04)";
      }
      canvas.style.mixBlendMode = "multiply";
    } else {
      if (state.frameIsDark) {
        canvas.style.filter = "grayscale(100%) contrast(1.1) brightness(0.98)";
      } else {
        canvas.style.filter = "grayscale(100%) invert(100%) contrast(1.25) brightness(0.96)";
      }
      canvas.style.mixBlendMode = "screen";
    }
  }

  // 极小离屏画布用于低频采样画面明暗，避免对主 GPU 画布做 getImageData 造成卡顿
  const sampleCanvas = el(doc, "canvas");
  sampleCanvas.width = 8;
  sampleCanvas.height = 8;
  const sampleCtx = sampleCanvas.getContext("2d", { willReadFrequently: true });

  function sampleFrameLuminance(source) {
    const now = Date.now();
    if (state.lastLumaSampleAt && now - state.lastLumaSampleAt < 3000) return;
    state.lastLumaSampleAt = now;
    try {
      sampleCtx.drawImage(source, 0, 0, 8, 8);
      const data = sampleCtx.getImageData(0, 0, 8, 8).data;
      // 采样四角边缘像素估算背景明暗
      const indices = [0, 7, 56, 63];
      let sum = 0;
      for (const idx of indices) {
        const off = idx * 4;
        sum += 0.299 * data[off] + 0.587 * data[off + 1] + 0.114 * data[off + 2];
      }
      const nextDark = sum / indices.length < 120;
      if (nextDark !== state.frameIsDark) {
        state.frameIsDark = nextDark;
        if (state.colorMode === "blend") applyColorStyle();
      }
    } catch {
      // ignore
    }
  }

  function scheduleFramePaint(frame) {
    if (state.pendingFrame) {
      try {
        state.pendingFrame.close();
      } catch {}
    }
    state.pendingFrame = frame;
    if (state.rafScheduled) return;
    state.rafScheduled = true;
    win.requestAnimationFrame(() => {
      state.rafScheduled = false;
      const f = state.pendingFrame;
      state.pendingFrame = null;
      if (!f) return;
      try {
        if (state.paused || state.bossCamouflage || state.destroyed) return;
        hideOverlay();
        canvas.style.display = "block";
        if (canvas.width !== f.displayWidth || canvas.height !== f.displayHeight) {
          canvas.width = f.displayWidth;
          canvas.height = f.displayHeight;
        }
        ctx.drawImage(f, 0, 0, canvas.width, canvas.height);
        state.frameCount++;
        if (state.frameCount === 1 || state.frameCount % 120 === 0) {
          sampleFrameLuminance(f);
        }
        if (!state.firstFrameLogged) {
          state.firstFrameLogged = true;
          applyColorStyle();
          log(`First H264 frame rendered: ${f.displayWidth}x${f.displayHeight}`);
        }
      } finally {
        try {
          f.close();
        } catch {}
      }
    });
  }

  state.refreshTheme = () => applyColorStyle();

  function setStatus(text, kind = "") {
    statusText.textContent = text;
    dot.style.background =
      kind === "ok" ? "#34a853" : kind === "paused" ? "#fbbc04" : "#9aa0a6";
  }

  function formatConnectedStatus() {
    const t = state.connectedSerial ? ` ${state.connectedSerial}` : "";
    return `已连接${t} · ${state.currentMode.toUpperCase()}`;
  }

  function showOverlay(msg, showButtons = true) {
    overlayMsg.textContent = msg;
    overlayActions.style.display = showButtons ? "flex" : "none";
    hint.style.display = showButtons ? "block" : "none";
    overlay.style.display = "flex";
  }

  function hideOverlay() {
    overlay.style.display = "none";
  }

  function sendWs(obj) {
    if (state.ws && state.ws.readyState === win.WebSocket.OPEN) {
      state.ws.send(JSON.stringify(obj));
    }
  }

  function resetH264Decoder() {
    if (state.pendingFrame) {
      try {
        state.pendingFrame.close();
      } catch {}
      state.pendingFrame = null;
    }
    if (state.h264Decoder) {
      try {
        state.h264Decoder.close();
      } catch {}
      state.h264Decoder = null;
    }
    state.h264ReadyForDelta = false;
    state.annexBBuffer = new Uint8Array(0);
    state.lastSps = null;
    state.lastPps = null;
  }

  function setPaused(nextPaused, silent = false) {
    state.paused = Boolean(nextPaused);
    if (!state.paused) state.bossCamouflage = false;
    btnPause.textContent = state.paused ? "恢复" : "暂停";
    sendWs({ type: "pause", paused: state.paused });
    if (silent) return;
    if (state.paused) setStatus("已暂停", "paused");
    else setStatus(formatConnectedStatus(), "ok");
  }

  state.setBossCamouflage = (hide) => {
    state.bossCamouflage = Boolean(hide);
    if (hide) {
      setPaused(true, true);
      canvas.style.display = "none";
      ctx.clearRect(0, 0, canvas.width, canvas.height);
      showOverlay("暂无可预览的补充附件", false);
      setStatus("就绪", "");
    } else {
      setPaused(false);
    }
  };

  function ensureH264Decoder(sps) {
    const VideoDecoderCtor = win.VideoDecoder || globalThis.VideoDecoder;
    if (!VideoDecoderCtor) {
      sendWs({ type: "fallback-png" });
      return false;
    }
    if (state.h264Decoder && state.h264Decoder.state === "configured") return true;
    const codec = `avc1.${toHex2(sps[1])}${toHex2(sps[2])}${toHex2(sps[3])}`;
    state.h264Decoder = new VideoDecoderCtor({
      output: (frame) => {
        if (state.paused || state.bossCamouflage || state.destroyed) {
          frame.close();
          return;
        }
        scheduleFramePaint(frame);
      },
      error: (err) => {
        log(`VideoDecoder error: ${err}`);
        state.h264ErrorCount++;
        resetH264Decoder();
        // 仅在从未成功解码过 H.264 时才自动降级 PNG，避免偶发波动退化为低帧率
        if (!state.firstFrameLogged && state.h264ErrorCount >= 3) {
          sendWs({ type: "fallback-png" });
        }
      },
    });
    state.h264Decoder.configure({
      codec,
      hardwareAcceleration: "prefer-hardware",
      optimizeForLatency: true,
    });
    state.h264ReadyForDelta = false;
    return true;
  }

  function handleNalu(nalu) {
    if (!nalu || nalu.length === 0) return;
    const EncodedVideoChunkCtor = win.EncodedVideoChunk || globalThis.EncodedVideoChunk;
    const nalType = nalu[0] & 0x1f;
    if (nalType === 7) {
      state.lastSps = nalu;
      return;
    }
    if (nalType === 8) {
      state.lastPps = nalu;
      return;
    }
    if (nalType === 5) {
      if (!state.lastSps || !state.lastPps) return;
      if (!ensureH264Decoder(state.lastSps)) return;
      const sc = new Uint8Array([0, 0, 0, 1]);
      const au = new Uint8Array(
        sc.length + state.lastSps.length + sc.length + state.lastPps.length + sc.length + nalu.length
      );
      let off = 0;
      au.set(sc, off); off += sc.length;
      au.set(state.lastSps, off); off += state.lastSps.length;
      au.set(sc, off); off += sc.length;
      au.set(state.lastPps, off); off += state.lastPps.length;
      au.set(sc, off); off += sc.length;
      au.set(nalu, off);
      try {
        const ts = Math.round((win.performance?.now?.() || Date.now()) * 1000);
        state.h264Decoder.decode(
          new EncodedVideoChunkCtor({
            type: "key",
            timestamp: ts,
            data: au,
          })
        );
        state.h264ReadyForDelta = true;
      } catch {
        resetH264Decoder();
      }
      return;
    }
    if (
      nalType === 1 &&
      state.h264ReadyForDelta &&
      state.h264Decoder &&
      state.h264Decoder.state === "configured"
    ) {
      // 严禁在解码前丢弃 P 帧（会破坏 GOP 参考链导致花屏），丢帧只在 rAF 渲染已解码帧时做
      const packet = concatUint8(new Uint8Array([0, 0, 0, 1]), nalu);
      try {
        const ts = Math.round((win.performance?.now?.() || Date.now()) * 1000);
        state.h264Decoder.decode(
          new EncodedVideoChunkCtor({
            type: "delta",
            timestamp: ts,
            data: packet,
          })
        );
      } catch {
        resetH264Decoder();
      }
    }
  }

  function pushH264Chunk(bytes) {
    state.annexBBuffer = concatUint8(state.annexBBuffer, bytes);
    if (state.annexBBuffer.length > 2 * 1024 * 1024) {
      state.annexBBuffer = state.annexBBuffer.slice(state.annexBBuffer.length - 512 * 1024);
    }
    let first = findStartCode(state.annexBBuffer, 0);
    if (!first) return;
    while (first) {
      const next = findStartCode(state.annexBBuffer, first.index + first.length);
      if (!next) {
        if (first.index > 0) state.annexBBuffer = state.annexBBuffer.slice(first.index);
        break;
      }
      const nalu = state.annexBBuffer.slice(first.index + first.length, next.index);
      handleNalu(nalu);
      state.annexBBuffer = state.annexBBuffer.slice(next.index);
      first = findStartCode(state.annexBBuffer, 0);
    }
  }

  async function renderPngFrame(bytes) {
    if (state.pngDrawing || state.paused || state.bossCamouflage || state.destroyed) return;
    state.pngDrawing = true;
    try {
      const BlobCtor = win.Blob || globalThis.Blob;
      const blob = new BlobCtor([bytes], { type: "image/png" });
      const bmp = await win.createImageBitmap(blob);
      if (state.paused || state.bossCamouflage || state.destroyed) {
        bmp.close();
        return;
      }
      hideOverlay();
      canvas.style.display = "block";
      if (canvas.width !== bmp.width || canvas.height !== bmp.height) {
        canvas.width = bmp.width;
        canvas.height = bmp.height;
      }
      ctx.drawImage(bmp, 0, 0);
      state.frameCount++;
      if (state.frameCount === 1 || state.frameCount % 15 === 0) {
        sampleFrameLuminance(bmp);
      }
      if (!state.firstFrameLogged) {
        state.firstFrameLogged = true;
        applyColorStyle();
        log(`First PNG frame rendered: ${bmp.width}x${bmp.height}`);
      }
      bmp.close();
    } catch {
      // ignore
    } finally {
      state.pngDrawing = false;
    }
  }

  function toDeviceCoords(clientX, clientY) {
    const rect = canvas.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0 || canvas.width <= 0 || canvas.height <= 0) return null;
    // 兼容 object-fit: contain 的真实渲染区域坐标换算
    const scale = Math.min(rect.width / canvas.width, rect.height / canvas.height);
    const drawW = canvas.width * scale;
    const drawH = canvas.height * scale;
    const offsetX = (rect.width - drawW) / 2;
    const offsetY = (rect.height - drawH) / 2;
    const nx = Math.max(0, Math.min(1, (clientX - rect.left - offsetX) / drawW));
    const ny = Math.max(0, Math.min(1, (clientY - rect.top - offsetY) / drawH));
    return {
      x: Math.round(nx * state.deviceWidth),
      y: Math.round(ny * state.deviceHeight),
    };
  }

  let lastMoveSent = 0;
  canvas.addEventListener("pointerdown", (e) => {
    if (e.button !== 0 || state.paused) return;
    canvas.focus();
    const pt = toDeviceCoords(e.clientX, e.clientY);
    if (!pt) return;
    state.pointerDown = { ...pt, time: Date.now() };
    try {
      canvas.setPointerCapture(e.pointerId);
    } catch {}
    sendWs({ type: "touch-down", x: pt.x, y: pt.y });
  });

  canvas.addEventListener("pointermove", (e) => {
    if (!state.pointerDown || state.paused) return;
    const now = Date.now();
    if (now - lastMoveSent < 16) return;
    lastMoveSent = now;
    const pt = toDeviceCoords(e.clientX, e.clientY);
    if (!pt) return;
    sendWs({ type: "touch-move", x: pt.x, y: pt.y });
  });

  const endTouch = () => {
    if (!state.pointerDown) return;
    state.pointerDown = null;
    sendWs({ type: "touch-up" });
  };
  canvas.addEventListener("pointerup", endTouch);
  canvas.addEventListener("pointercancel", endTouch);

  canvas.addEventListener(
    "wheel",
    (e) => {
      e.preventDefault();
      if (state.paused) return;
      const now = Date.now();
      if (now - state.wheelLock < 110) return;
      state.wheelLock = now;
      const pt = toDeviceCoords(e.clientX, e.clientY) || {
        x: state.deviceWidth / 2,
        y: state.deviceHeight / 2,
      };
      const stepPct = Number(getPref("wheelStepPct", 7)) || 7;
      sendWs({
        type: "wheel",
        x: pt.x,
        y: pt.y,
        deltaY: e.deltaY,
        stepPct,
      });
    },
    { passive: false }
  );

  btnBack.addEventListener("click", () => sendWs({ type: "key", code: 4 }));
  btnHome.addEventListener("click", () => sendWs({ type: "key", code: 3 }));
  btnRecents.addEventListener("click", () => sendWs({ type: "key", code: 187 }));
  textInput.addEventListener("keydown", (e) => {
    if (e.key === "Enter" && textInput.value.trim()) {
      sendWs({ type: "text", text: textInput.value.trim() });
      textInput.value = "";
    }
  });
  btnGray.addEventListener("click", () => {
    const order = ["blend", "gray", "normal"];
    const nextIdx = (order.indexOf(state.colorMode) + 1) % order.length;
    state.colorMode = order[nextIdx];
    applyColorStyle();
  });
  opacitySlider.addEventListener("input", () => {
    canvas.style.opacity = String(Number(opacitySlider.value) / 100);
  });
  btnPause.addEventListener("click", () => setPaused(!state.paused));

  btnMode.addEventListener("click", async () => {
    const next = state.currentMode === "h264" ? "png" : "h264";
    resetH264Decoder();
    try {
      await fetch(`${apiBase()}/api/mode?token=${encodeURIComponent(bridgeToken)}`, {
        method: "POST",
        headers: authHeaders(),
        body: JSON.stringify({ mode: next }),
      });
    } catch {}
  });

  async function doConnect() {
    setStatus("正在连接 MuMu ADB...");
    try {
      const res = await fetch(`${apiBase()}/api/connect?token=${encodeURIComponent(bridgeToken)}`, {
        method: "POST",
        headers: authHeaders(),
        body: JSON.stringify({}),
      });
      const data = await res.json();
      if (data.connected) {
        state.connectedSerial = data.serial || state.connectedSerial;
        state.deviceWidth = data.width || state.deviceWidth;
        state.deviceHeight = data.height || state.deviceHeight;
        setStatus(formatConnectedStatus(), "ok");
        hideOverlay();
      } else {
        setStatus("未找到在线 MuMu 实例");
        showOverlay("未检测到运行中的 MuMu 实例，请点击下方启动或连接");
      }
    } catch {
      setStatus("桥接未就绪");
      showOverlay("本地桥接服务未响应，请点击重连");
    }
  }

  async function refreshInstances() {
    try {
      const res = await fetch(`${apiBase()}/api/status?token=${encodeURIComponent(bridgeToken)}`);
      const data = await res.json();
      if (Array.isArray(data.instances) && data.instances.length > 0) {
        state.firstMuMuIndex = data.instances[0].index;
        btnLaunchMuMu.textContent = `启动 ${data.instances[0].name}`;
      }
    } catch {}
  }

  btnReconnect.addEventListener("click", doConnect);
  btnConnectNow.addEventListener("click", doConnect);
  btnLaunchMuMu.addEventListener("click", async () => {
    setStatus("正在启动 MuMu...");
    showOverlay("已发送启动指令，等待 MuMu 开机（约 10–25 秒）...");
    try {
      await fetch(`${apiBase()}/api/launch?token=${encodeURIComponent(bridgeToken)}`, {
        method: "POST",
        headers: authHeaders(),
        body: JSON.stringify({ index: state.firstMuMuIndex }),
      });
      win.setTimeout(doConnect, 6000);
      win.setTimeout(doConnect, 14000);
    } catch {}
  });

  state.connectWs = () => {
    if (state.destroyed) return;
    if (state.reconnectTimer) {
      win.clearTimeout(state.reconnectTimer);
      state.reconnectTimer = null;
    }
    if (state.ws) {
      try {
        state.ws.close();
      } catch {}
      state.ws = null;
    }

    const wsUrl = `ws://127.0.0.1:${bridgePort}/ws?token=${encodeURIComponent(bridgeToken)}`;
    const ws = new win.WebSocket(wsUrl);
    ws.binaryType = "arraybuffer";
    state.ws = ws;

    ws.onopen = () => {
      log("WS connected to local bridge");
      setStatus("桥接已连，等待设备...");
      refreshInstances();
    };

    ws.onmessage = (ev) => {
      if (typeof ev.data === "string") {
        try {
          const msg = JSON.parse(ev.data);
          if (msg.type === "hello" || msg.type === "device-connected") {
            state.connectedSerial = msg.serial || state.connectedSerial;
            state.deviceWidth = msg.width || state.deviceWidth;
            state.deviceHeight = msg.height || state.deviceHeight;
            state.currentMode = msg.mode || state.currentMode;
            btnMode.textContent = state.currentMode.toUpperCase();
            if (msg.connected) {
              setStatus(formatConnectedStatus(), "ok");
              hideOverlay();
            } else {
              showOverlay("尚未检测到运行中的 MuMu 实例");
            }
          } else if (msg.type === "mode-changed" || msg.type === "notice") {
            if (msg.mode) {
              state.currentMode = msg.mode;
              btnMode.textContent = state.currentMode.toUpperCase();
              resetH264Decoder();
              setStatus(formatConnectedStatus(), "ok");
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
      resetH264Decoder();
      if (state.destroyed) return;
      setStatus("本地桥接断开，重连中...");
      state.reconnectTimer = win.setTimeout(() => state.connectWs(), 2000);
    };
  };

  state.dispose = () => {
    state.destroyed = true;
    if (state.reconnectTimer) {
      win.clearTimeout(state.reconnectTimer);
      state.reconnectTimer = null;
    }
    resetH264Decoder();
    if (state.ws) {
      try {
        state.ws.close();
      } catch {}
      state.ws = null;
    }
    if (state.host?.parentNode) state.host.remove();
  };

  state.connectWs();
  return state;
}

function getOrCreateWindowState(win) {
  let state = windowStateMap.get(win);
  if (!state) {
    state = createPlayerState(win);
    windowStateMap.set(win, state);
  }
  return state;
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

function toggleBossMode(win, forceHide = null) {
  const nextHidden = forceHide === null ? !bossHidden : Boolean(forceHide);
  bossHidden = nextHidden;
  for (const w of trackedWindows) {
    const state = windowStateMap.get(w);
    if (!state) continue;
    state.setBossCamouflage(bossHidden);
    if (bossHidden) {
      switchBackToInfoTab(w.document);
    }
  }
}

async function restartBridgeAndReload() {
  await startBridgeProcess();
  for (const w of trackedWindows) {
    const state = windowStateMap.get(w);
    if (state) state.connectWs();
  }
}

function mountIntoBody(body, doc) {
  const win = doc?.defaultView || Zotero.getMainWindow();
  if (!win || !body) return;
  body.style.padding = "0";
  body.style.margin = "0";
  const state = getOrCreateWindowState(win);
  if (!body.contains(state.host)) {
    body.textContent = "";
    body.appendChild(state.host);
    state.refreshTheme?.();
    log("UI host mounted into section body");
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
      if (body) {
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

function attachWindow(win) {
  if (!win || trackedWindows.has(win)) return;
  trackedWindows.add(win);

  try {
    win.MozXULElement?.insertFTLIfNeeded("supplement-preview.ftl");
  } catch (err) {
    log(`insertFTLIfNeeded error: ${err}`);
  }

  const state = getOrCreateWindowState(win);
  state.keyHandler = (e) => {
    if (matchesBossKey(e)) {
      e.preventDefault();
      e.stopPropagation();
      toggleBossMode(win);
    }
  };
  state.mouseDownHandler = (e) => {
    if (matchesBossMouse(e)) {
      e.preventDefault();
      e.stopPropagation();
      e.stopImmediatePropagation();
      toggleBossMode(win);
    }
  };
  state.mouseBlockHandler = (e) => {
    if (matchesBossMouse(e)) {
      e.preventDefault();
      e.stopPropagation();
      e.stopImmediatePropagation();
    }
  };
  win.addEventListener("keydown", state.keyHandler, true);
  win.addEventListener("mousedown", state.mouseDownHandler, true);
  win.addEventListener("mouseup", state.mouseBlockHandler, true);
  win.addEventListener("auxclick", state.mouseBlockHandler, true);
}

function detachWindow(win) {
  if (!win || !trackedWindows.has(win)) return;
  trackedWindows.delete(win);

  const state = windowStateMap.get(win);
  if (state) {
    if (state.keyHandler) win.removeEventListener("keydown", state.keyHandler, true);
    if (state.mouseDownHandler) win.removeEventListener("mousedown", state.mouseDownHandler, true);
    if (state.mouseBlockHandler) {
      win.removeEventListener("mouseup", state.mouseBlockHandler, true);
      win.removeEventListener("auxclick", state.mouseBlockHandler, true);
    }
    state.dispose();
    windowStateMap.delete(win);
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

async function startup({ rootURI: uri }) {
  rootURI = uri;
  const mainWin = Zotero.getMainWindow();
  if (mainWin) {
    try {
      mainWin.MozXULElement?.insertFTLIfNeeded("supplement-preview.ftl");
    } catch {}
  }
  await startBridgeProcess();
  if (mainWin) {
    attachWindow(mainWin);
  }
  registerSidebarSection();
  await registerPrefPane();
  registerMenus();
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

  await stopBridgeProcess();
}
