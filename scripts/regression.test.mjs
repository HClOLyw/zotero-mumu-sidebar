import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { EventEmitter, once } from "node:events";
import { setTimeout as delay } from "node:timers/promises";
import { MuMuAdbController } from "../bridge/mumu-adb.mjs";
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, "..");

test("鼠标侧键 AppCommand/BrowserBack/手动下拉框均正确解析与匹配老板键", () => {
  const prefSrc = fs.readFileSync(path.join(ROOT, "addon", "content", "preferences.js"), "utf8");
  const prefCtx = {
    Zotero: { Prefs: { get: () => "Ctrl+Shift+H", set: () => {} }, debug: () => {} },
    document: { getElementById: () => null },
    window: { setInterval: () => 1, clearInterval: () => {}, setTimeout: () => 1 },
  };
  vm.runInNewContext(prefSrc, prefCtx);
  const prefs = prefCtx.SupplementPreviewPrefs;

  assert.equal(prefs.formatAppCommandEvent({ command: "Back" }), "Mouse4");
  assert.equal(prefs.formatAppCommandEvent({ command: "Forward" }), "Mouse5");
  assert.equal(prefs.formatAppCommandEvent({ command: "Back" }, { ctrlKey: true }), "Ctrl+Mouse4");
  assert.equal(prefs.formatMouseEvent({ button: 3 }), "Mouse4");
  assert.equal(prefs.formatMouseEvent({ button: 4 }), "Mouse5");
  assert.equal(prefs.formatMouseEvent({ button: 1 }), "MouseMiddle");
  assert.equal(prefs.formatKeyEvent({ code: "BrowserBack", key: "BrowserBack" }).combo, "Mouse4");
  assert.equal(prefs.formatKeyEvent({ code: "BrowserForward", key: "BrowserForward" }).combo, "Mouse5");

  const bootSrc = fs.readFileSync(path.join(ROOT, "addon", "bootstrap.js"), "utf8");
  let currentBossKey = "Mouse4";
  const bootCtx = {
    Zotero: {
      Prefs: { get: (k) => (k.endsWith(".bossKey") ? currentBossKey : undefined) },
      debug: () => {},
    },
    ChromeUtils: {},
    Services: {},
  };
  vm.runInNewContext(bootSrc, bootCtx);

  assert.equal(bootCtx.matchesBossAppCommand({ command: "Back" }), true);
  assert.equal(bootCtx.matchesBossAppCommand({ command: "Forward" }), false);
  assert.equal(bootCtx.matchesBossMouse({ button: 3 }), true);
  assert.equal(bootCtx.matchesBossKey({ code: "BrowserBack", key: "BrowserBack" }), true);

  currentBossKey = "Ctrl+Mouse5";
  assert.equal(bootCtx.matchesBossAppCommand({ command: "Forward" }, { ctrlKey: true }), true);
  assert.equal(bootCtx.matchesBossAppCommand({ command: "Forward" }, { ctrlKey: false }), false);

  // 滚轮锁定快捷键（默认 Ctrl+Shift+L，并支持自定义为鼠标侧键）
  let currentWheelKey = "Ctrl+Shift+L";
  bootCtx.Zotero.Prefs.get = (k) => {
    if (k.endsWith(".bossKey")) return currentBossKey;
    if (k.endsWith(".wheelLockKey")) return currentWheelKey;
    return undefined;
  };
  assert.equal(
    bootCtx.matchesWheelLockKey({ ctrlKey: true, shiftKey: true, code: "KeyL", key: "L" }),
    true
  );
  currentWheelKey = "Mouse5";
  assert.equal(bootCtx.matchesWheelLockAppCommand({ command: "Forward" }), true);
  assert.equal(bootCtx.matchesWheelLockMouse({ button: 4 }), true);

  // 画面裁剪矩形与触控坐标映射校验
  assert.deepEqual(
    { ...bootCtx.normalizeCropConfig({ top: 60, bottom: 50, left: 30, right: 60 }) },
    { top: 60, bottom: 28, left: 30, right: 40 }
  );
  assert.deepEqual(
    { ...bootCtx.computeCropRect(544, 960, { top: 20, bottom: 45, left: 0, right: 0 }) },
    { sx: 0, sy: 192, sw: 544, sh: 336 }
  );
  // 裁剪上20%、下45%后，可见区中心 (0.5, 0.5) 应映射到真实设备 Y = (0.20 + 0.35 * 0.5) * 1920 = 720
  assert.deepEqual(
    { ...bootCtx.mapViewPointToDevice(0.5, 0.5, 1080, 1920, { top: 20, bottom: 45, left: 0, right: 0 }) },
    { x: 540, y: 720 }
  );
});

test("在线 MuMu 仍初始化触控，跳过其他手机，断开后清理输入进程", async () => {
  const adb = new MuMuAdbController({ adbPath: process.execPath, managerPath: process.execPath });
  const serial = "127.0.0.1:16384";
  adb.listMuMuInstances = async () => [];
  adb.listAdbDevices = async () => ["phone", serial].map(serial => ({ serial, state: "device" }));
  adb.refreshScreenSize = async () => {};
  adb.runAdbForDevice = async () => ({
    stdout: "add device 1: /dev/input/event2\n0035 : max 720\n0036 : max 1280"
  });
  assert.equal((await adb.autoConnect()).serial, serial);
  assert.equal(adb.touchDevice.path, "/dev/input/event2");
  let killed = false;
  adb.shellProc = { kill() { killed = true; } };
  adb.listAdbDevices = async () => [{ serial: "phone", state: "device" }];
  adb.runAdb = async () => {};
  assert.equal((await adb.autoConnect()).connected, false);
  assert.equal(adb.touchDevice, null);
  assert.ok(killed);
});

test("模拟推流与触控，验证多窗口暂停、重连和短流降级", {
  skip: typeof WebSocket === "undefined", timeout: 6000
}, async (t) => {
  const streams = [], inputs = [], sockets = [];
  const proto = MuMuAdbController.prototype;
  t.mock.method(proto, "autoConnect", async function () {
    this.serial = "mock";
    return { connected: true, serial: this.serial };
  });
  t.mock.method(proto, "sendShellInput", cmd => inputs.push(cmd));
  t.mock.method(proto, "capturePngBuffer", async () => Buffer.from([1]));
  t.mock.method(proto, "spawnH264Stream", () => {
    const proc = Object.assign(new EventEmitter(), {
      stdout: new EventEmitter(), kill() { this.killed = true; }
    });
    streams.push(proc);
    return { proc };
  });
  let server;
  const listen = http.Server.prototype.listen;
  t.mock.method(http.Server.prototype, "listen", function () {
    server = this;
    return listen.call(this, 0, "127.0.0.1");
  });
  process.argv.push("--token", "local-test");
  await import("../bridge/server.mjs");
  process.argv.splice(-2);
  t.after(() => {
    for (const ws of sockets) ws.close();
    server.close();
  });
  if (!server.listening) await once(server, "listening");
  const url = "ws://127.0.0.1:" + server.address().port + "/ws?token=local-test";
  async function waitFor(check) {
    for (let i = 0; i < 150; i++) {
      if (check()) return;
      await delay(10);
    }
    assert.fail(String(check));
  }
  const open = () => {
    const ws = new WebSocket(url);
    sockets.push(ws);
    return ws;
  };
  const first = open();
  await once(first, "open");
  await waitFor(() => streams.length === 1);
  const send = (type, props) => first.send(JSON.stringify({ type, ...props }));
  send("touch-down", { x: 10, y: 20 });
  send("touch-up");
  send("touch-down", { x: 30, y: 40 });
  send("touch-up", { x: 80, y: 90 });
  await waitFor(() => inputs.length === 2);
  assert.equal(inputs[0], "input tap 10 20");
  assert.match(inputs[1], /^input swipe 30 40 80 90 /);
  const second = open();
  await waitFor(() => streams.length === 2);
  assert.ok(streams[0].killed);
  streams[0].emit("close");
  send("pause", { paused: true });
  await delay(350);
  assert.equal(streams.length, 2);
  assert.ok(!streams[1].killed);
  second.close();
  await waitFor(() => streams[1].killed);
  first.close();
  const third = open();
  let fallback = false;
  third.onmessage = e => {
    if (typeof e.data === "string" && JSON.parse(e.data).type === "notice") fallback = true;
  };
  for (const i of [2, 3]) {
    await waitFor(() => streams.length > i);
    streams[i].stdout.emit("data", Buffer.from("failed"));
    streams[i].emit("close");
  }
  await waitFor(() => fallback);
});
