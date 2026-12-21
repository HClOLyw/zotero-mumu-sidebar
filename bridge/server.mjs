import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { MuMuAdbController } from "./mumu-adb.mjs";
import { upgradeToWebSocket } from "./ws-server.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC_DIR = path.join(__dirname, "public");

function parseArgs(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg.startsWith("--")) {
      const key = arg.slice(2);
      const next = argv[i + 1];
      if (next && !next.startsWith("--")) {
        out[key] = next;
        i++;
      } else {
        out[key] = true;
      }
    }
  }
  return out;
}

const cli = parseArgs(process.argv.slice(2));
const PORT = Number(cli.port || process.env.BRIDGE_PORT || 17891);
const TOKEN = String(cli.token || process.env.BRIDGE_TOKEN || crypto.randomBytes(16).toString("hex"));
const controller = new MuMuAdbController({
  adbPath: cli.adb || "",
  managerPath: cli.manager || "",
});

const clients = new Set();
let streamMode = "h264"; // "h264" | "png"
let streamPaused = false;
let streamTimer = null;
let h264Proc = null;
let h264RestartTimer = null;
let h264FailCount = 0;
let pngInFlight = false;
let targetFps = 8;

function broadcastJson(obj) {
  const payload = JSON.stringify(obj);
  for (const ws of clients) {
    if (!ws.closed) ws.sendText(payload);
  }
}

function broadcastBinary(typeByte, buf) {
  const framed = Buffer.allocUnsafe(1 + buf.length);
  framed[0] = typeByte; // 0x01 = raw H.264 chunk, 0x02 = PNG frame, 0x03 = complete H.264 NALU
  buf.copy(framed, 1);
  // H.264 P 帧不能在 GOP 中途丢包，否则会花屏；仅在极端 4MB 堆积时才保护
  const maxBuf = typeByte === 0x03 ? 4 * 1024 * 1024 : 512 * 1024;
  for (const ws of clients) {
    if (!ws.closed && ws.bufferedAmount < maxBuf) {
      ws.sendBinary(framed);
    }
  }
}

function findStartCodeBuf(buf, from) {
  for (let i = from; i < buf.length - 3; i++) {
    if (buf[i] === 0 && buf[i + 1] === 0) {
      if (buf[i + 2] === 1) return { index: i, length: 3 };
      if (buf[i + 2] === 0 && buf[i + 3] === 1) return { index: i, length: 4 };
    }
  }
  return null;
}

function stopStreaming() {
  if (streamTimer) {
    clearInterval(streamTimer);
    streamTimer = null;
  }
  if (h264RestartTimer) {
    clearTimeout(h264RestartTimer);
    h264RestartTimer = null;
  }
  if (h264Proc) {
    try {
      h264Proc.kill();
    } catch {
      // ignore
    }
    h264Proc = null;
  }
}

function startPngLoop() {
  stopStreaming();
  if (streamPaused || clients.size === 0 || !controller.serial) return;
  const intervalMs = Math.max(80, Math.round(1000 / Math.max(1, targetFps)));
  streamTimer = setInterval(async () => {
    if (pngInFlight || streamPaused || clients.size === 0 || !controller.serial) return;
    pngInFlight = true;
    try {
      const png = await controller.capturePngBuffer();
      broadcastBinary(0x02, png);
    } catch {
      // 单帧失败忽略，避免打断循环
    } finally {
      pngInFlight = false;
    }
  }, intervalMs);
}

function startH264Loop() {
  stopStreaming();
  if (streamPaused || clients.size === 0 || !controller.serial) return;

  const maxWidth = controller.screenWidth > controller.screenHeight ? 720 : 540;
  const spawned = controller.spawnH264Stream({ maxWidth, bitRate: 2500000 });
  if (!spawned) return;
  const { proc, streamWidth, streamHeight } = spawned;
  h264Proc = proc;
  let receivedBytes = 0;
  let naluBuf = Buffer.alloc(0);
  let flushTimer = null;

  function flushTrailingNalu() {
    flushTimer = null;
    if (naluBuf.length < 5) return;
    const sc = findStartCodeBuf(naluBuf, 0);
    if (!sc) {
      naluBuf = Buffer.alloc(0);
      return;
    }
    const nalu = naluBuf.subarray(sc.index + sc.length);
    naluBuf = Buffer.alloc(0);
    if (nalu.length > 0) {
      broadcastBinary(0x03, nalu);
    }
  }

  broadcastJson({
    type: "stream-info",
    mode: "h264",
    width: controller.screenWidth,
    height: controller.screenHeight,
    streamWidth,
    streamHeight,
  });

  proc.stdout.on("data", (chunk) => {
    receivedBytes += chunk.length;
    h264FailCount = 0;
    if (flushTimer) {
      clearTimeout(flushTimer);
      flushTimer = null;
    }

    naluBuf = naluBuf.length ? Buffer.concat([naluBuf, chunk]) : chunk;
    if (naluBuf.length > 4 * 1024 * 1024) {
      naluBuf = naluBuf.subarray(naluBuf.length - 512 * 1024);
    }

    // 检测到下一个起始码时发送完整 NALU
    let first = findStartCodeBuf(naluBuf, 0);
    while (first) {
      const next = findStartCodeBuf(naluBuf, first.index + first.length);
      if (!next) {
        if (first.index > 0) naluBuf = naluBuf.subarray(first.index);
        break;
      }
      const nalu = naluBuf.subarray(first.index + first.length, next.index);
      if (nalu.length > 0) {
        broadcastBinary(0x03, nalu);
      }
      naluBuf = naluBuf.subarray(next.index);
      first = findStartCodeBuf(naluBuf, 0);
    }

    // 80ms 静默安全刷出尾帧：绝不截断传输中的大帧，同时确保静止画面首帧 IDR 立刻上屏
    if (naluBuf.length >= 5) {
      flushTimer = setTimeout(flushTrailingNalu, 80);
    }
  });

  proc.on("close", () => {
    if (flushTimer) {
      clearTimeout(flushTimer);
      flushTimer = null;
    }
    flushTrailingNalu();
    if (h264Proc === proc) h264Proc = null;
    if (streamPaused || clients.size === 0 || streamMode !== "h264" || !controller.serial) return;

    if (receivedBytes < 256) {
      h264FailCount++;
      if (h264FailCount >= 2) {
        // 自动降级到 PNG 截屏流，确保任何 MuMu 版本都能出画面
        streamMode = "png";
        broadcastJson({
          type: "notice",
          message: "H.264 流不可用，已自动切换为兼容 PNG 模式",
          mode: "png",
        });
        startPngLoop();
        return;
      }
    }
    // Android screenrecord 满 180 秒会自动退出，这里无缝重启
    h264RestartTimer = setTimeout(() => startH264Loop(), 250);
  });

  proc.on("error", () => {
    if (h264Proc === proc) h264Proc = null;
  });
}

function ensureStreaming() {
  if (streamPaused || clients.size === 0 || !controller.serial) {
    stopStreaming();
    return;
  }
  if (streamMode === "h264") {
    if (!h264Proc) startH264Loop();
  } else {
    if (!streamTimer) startPngLoop();
  }
}

function checkAuth(req, urlObj) {
  const qToken = urlObj.searchParams.get("token");
  const hToken = req.headers["x-bridge-token"];
  return qToken === TOKEN || hToken === TOKEN;
}

function readJsonBody(req) {
  return new Promise((resolve) => {
    let raw = "";
    req.on("data", (c) => (raw += c));
    req.on("end", () => {
      try {
        resolve(raw ? JSON.parse(raw) : {});
      } catch {
        resolve({});
      }
    });
  });
}

function sendJson(res, status, data) {
  const body = JSON.stringify(data);
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
  });
  res.end(body);
}

const server = http.createServer(async (req, res) => {
  const urlObj = new URL(req.url, `http://127.0.0.1:${PORT}`);
  const pathname = urlObj.pathname;

  // 健康检查（无需 token，便于插件启动探活）
  if (pathname === "/health") {
    return sendJson(res, 200, { ok: true, pid: process.pid, port: PORT });
  }

  if (!checkAuth(req, urlObj)) {
    return sendJson(res, 401, { error: "Unauthorized" });
  }

  if (pathname === "/" || pathname === "/player.html") {
    const htmlPath = path.join(PUBLIC_DIR, "player.html");
    const html = fs.readFileSync(htmlPath, "utf8");
    res.writeHead(200, {
      "Content-Type": "text/html; charset=utf-8",
      "Cache-Control": "no-store",
    });
    res.end(html);
    return;
  }

  if (pathname === "/api/status") {
    const [instances, devices] = await Promise.all([
      controller.listMuMuInstances(),
      controller.listAdbDevices(),
    ]);
    return sendJson(res, 200, {
      connected: Boolean(controller.serial),
      serial: controller.serial,
      width: controller.screenWidth,
      height: controller.screenHeight,
      mode: streamMode,
      paused: streamPaused,
      adbPath: controller.adbPath,
      managerPath: controller.managerPath,
      instances,
      devices,
    });
  }

  if (pathname === "/api/connect" && req.method === "POST") {
    const body = await readJsonBody(req);
    const result = await controller.autoConnect(body.target || "");
    if (result.connected) {
      h264FailCount = 0;
      ensureStreaming();
      broadcastJson({ type: "device-connected", ...result, mode: streamMode });
    }
    return sendJson(res, 200, result);
  }

  if (pathname === "/api/launch" && req.method === "POST") {
    const body = await readJsonBody(req);
    try {
      const output = await controller.launchMuMuInstance(body.index ?? "0");
      return sendJson(res, 200, { ok: true, output });
    } catch (err) {
      return sendJson(res, 500, { ok: false, error: err.message });
    }
  }

  if (pathname === "/api/mode" && req.method === "POST") {
    const body = await readJsonBody(req);
    if (body.mode === "h264" || body.mode === "png") {
      streamMode = body.mode;
      h264FailCount = 0;
      stopStreaming();
      ensureStreaming();
      broadcastJson({ type: "mode-changed", mode: streamMode });
    }
    if (typeof body.fps === "number") {
      targetFps = Math.max(1, Math.min(20, body.fps));
      if (streamMode === "png") {
        stopStreaming();
        ensureStreaming();
      }
    }
    return sendJson(res, 200, { ok: true, mode: streamMode, fps: targetFps });
  }

  sendJson(res, 404, { error: "Not Found" });
});

server.on("upgrade", (req, socket) => {
  const urlObj = new URL(req.url, `http://127.0.0.1:${PORT}`);
  if (urlObj.pathname !== "/ws" || !checkAuth(req, urlObj)) {
    socket.write("HTTP/1.1 401 Unauthorized\r\n\r\n");
    socket.destroy();
    return;
  }

  const ws = upgradeToWebSocket(req, socket);
  if (!ws) return;

  clients.add(ws);
  ws.sendText(
    JSON.stringify({
      type: "hello",
      connected: Boolean(controller.serial),
      serial: controller.serial,
      width: controller.screenWidth,
      height: controller.screenHeight,
      mode: streamMode,
      paused: streamPaused,
    })
  );

  // 客户端连入时若未连接设备，尝试自动连一次
  if (!controller.serial) {
    controller.autoConnect().then((res) => {
      if (res.connected) {
        broadcastJson({ type: "device-connected", ...res, mode: streamMode });
        ensureStreaming();
      }
    });
  } else {
    ensureStreaming();
  }

  ws.on("message", (raw) => {
    try {
      const msg = JSON.parse(raw);
      if (msg.type === "touch-down") {
        controller.touchDown(msg.x, msg.y);
      } else if (msg.type === "touch-move") {
        controller.touchMove(msg.x, msg.y);
      } else if (msg.type === "touch-up") {
        controller.touchUp();
      } else if (msg.type === "wheel") {
        controller.wheelScroll(msg.x, msg.y, msg.deltaY, msg.stepPct);
      } else if (msg.type === "tap") {
        controller.tap(msg.x, msg.y);
      } else if (msg.type === "swipe") {
        controller.swipe(msg.x1, msg.y1, msg.x2, msg.y2, msg.duration || 180);
      } else if (msg.type === "key") {
        controller.keyevent(msg.code);
      } else if (msg.type === "text") {
        controller.inputText(msg.text);
      } else if (msg.type === "pause") {
        streamPaused = Boolean(msg.paused);
        if (streamPaused) stopStreaming();
        else ensureStreaming();
      } else if (msg.type === "fallback-png") {
        streamMode = "png";
        stopStreaming();
        ensureStreaming();
        broadcastJson({ type: "mode-changed", mode: "png" });
      }
    } catch {
      // 忽略异常消息
    }
  });

  ws.on("close", () => {
    clients.delete(ws);
    if (clients.size === 0) {
      stopStreaming();
    }
  });
});

server.listen(PORT, "127.0.0.1", () => {
  const readyInfo = {
    event: "bridge-ready",
    port: PORT,
    token: TOKEN,
    url: `http://127.0.0.1:${PORT}/?token=${TOKEN}`,
    adbPath: controller.adbPath,
    managerPath: controller.managerPath,
  };
  console.log(JSON.stringify(readyInfo));
});

function gracefulExit() {
  stopStreaming();
  controller.dispose();
  for (const ws of clients) ws.close();
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 500).unref();
}

process.on("SIGINT", gracefulExit);
process.on("SIGTERM", gracefulExit);
