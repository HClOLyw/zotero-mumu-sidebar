import { execFile, spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

const DEFAULT_MUMU_DIRS = [
  "D:\\MuMuPlayer\\nx_main",
  "C:\\Program Files\\Netease\\MuMuPlayer-12.0\\shell",
  "C:\\Program Files\\Netease\\MuMu Player 12\\shell",
  "D:\\Program Files\\Netease\\MuMuPlayer-12.0\\shell",
  "D:\\MuMuPlayer\\nx_device\\15.0\\shell",
];

export function detectToolPaths(overrides = {}) {
  let adbPath = overrides.adbPath || process.env.MUMU_ADB_PATH || "";
  let managerPath = overrides.managerPath || process.env.MUMU_MANAGER_PATH || "";

  if (!adbPath || !fs.existsSync(adbPath)) {
    for (const dir of DEFAULT_MUMU_DIRS) {
      const candidate = path.join(dir, "adb.exe");
      if (fs.existsSync(candidate)) {
        adbPath = candidate;
        break;
      }
    }
  }

  if (!managerPath || !fs.existsSync(managerPath)) {
    for (const dir of DEFAULT_MUMU_DIRS) {
      const candidate = path.join(dir, "MuMuManager.exe");
      if (fs.existsSync(candidate)) {
        managerPath = candidate;
        break;
      }
    }
  }

  return {
    adbPath: adbPath || "adb",
    managerPath: managerPath || "",
  };
}

export class MuMuAdbController {
  constructor(options = {}) {
    const detected = detectToolPaths(options);
    this.adbPath = detected.adbPath;
    this.managerPath = detected.managerPath;
    this.serial = options.serial || "";
    this.screenWidth = 720;
    this.screenHeight = 1280;
    this.shellProc = null;
    this.touchDevice = null; // { path, maxX, maxY }
    this.touchProc = null;
    this.trackingId = 1;
    this.touchActive = false;
    this.wheelTimer = null;
  }

  async runAdb(args, timeoutMs = 8000) {
    const { stdout, stderr } = await execFileAsync(this.adbPath, args, {
      timeout: timeoutMs,
      windowsHide: true,
      maxBuffer: 8 * 1024 * 1024,
    });
    return { stdout: stdout.trim(), stderr: stderr.trim() };
  }

  async runAdbForDevice(args, timeoutMs = 8000) {
    const prefix = this.serial ? ["-s", this.serial] : [];
    return this.runAdb([...prefix, ...args], timeoutMs);
  }

  async listMuMuInstances() {
    if (!this.managerPath || !fs.existsSync(this.managerPath)) {
      return [];
    }
    try {
      const { stdout } = await execFileAsync(this.managerPath, ["info", "-v", "all"], {
        timeout: 6000,
        windowsHide: true,
      });
      const parsed = JSON.parse(stdout);
      const list = [];
      const entries = parsed && typeof parsed === "object" && !Array.isArray(parsed)
        ? (parsed.index !== undefined ? [parsed] : Object.values(parsed))
        : [];
      for (const item of entries) {
        if (!item || typeof item !== "object") continue;
        const idx = Number(item.index ?? 0);
        const host = item.adb_host_ip || "127.0.0.1";
        const port = item.adb_port || (16384 + idx * 32);
        list.push({
          index: String(item.index ?? idx),
          name: item.name || `MuMu-${idx}`,
          androidVersion: item.android_version || "",
          started: Boolean(item.is_android_started),
          processStarted: Boolean(item.is_process_started),
          adbTarget: `${host}:${port}`,
        });
      }
      return list;
    } catch {
      return [];
    }
  }

  async launchMuMuInstance(index = "0") {
    if (!this.managerPath || !fs.existsSync(this.managerPath)) {
      throw new Error("未找到 MuMuManager.exe");
    }
    const { stdout } = await execFileAsync(
      this.managerPath,
      ["control", "-v", String(index), "launch"],
      { timeout: 15000, windowsHide: true }
    );
    return stdout.trim();
  }

  async listAdbDevices() {
    try {
      const { stdout } = await this.runAdb(["devices"], 5000);
      const lines = stdout.split(/\r?\n/).slice(1);
      const devices = [];
      for (const line of lines) {
        const trimmed = line.trim();
        if (!trimmed) continue;
        const [serial, state] = trimmed.split(/\s+/);
        if (serial && state) {
          devices.push({ serial, state });
        }
      }
      return devices;
    } catch {
      return [];
    }
  }

  async autoConnect(preferredTarget = "") {
    const candidates = new Set();
    if (preferredTarget) candidates.add(preferredTarget);

    const instances = await this.listMuMuInstances();
    for (const inst of instances) {
      if (inst.adbTarget) candidates.add(inst.adbTarget);
    }
    candidates.add("127.0.0.1:16384");
    candidates.add("127.0.0.1:16416");
    candidates.add("127.0.0.1:7555");

    // 仅自动选择 MuMu 候选地址，避免把输入发到其他在线手机。
    const targets = preferredTarget ? [preferredTarget] : [...candidates];
    const findOnline = (devices) => targets.find((target) =>
      devices.some((d) => d.serial === target && d.state === "device")
    );
    let serial = findOnline(await this.listAdbDevices());
    if (!serial) {
      for (const target of targets) {
        try {
          await this.runAdb(["connect", target], 2500);
        } catch {
          // 忽略单个端口失败
        }
      }
      serial = findOnline(await this.listAdbDevices());
    }

    this.dispose();
    this.serial = serial || "";
    if (!serial) {
      return { connected: false, serial: "", width: this.screenWidth, height: this.screenHeight };
    }
    await this.refreshScreenSize();
    await this.detectTouchDevice();
    return { connected: true, serial: this.serial, width: this.screenWidth, height: this.screenHeight };
  }

  async detectTouchDevice() {
    if (!this.serial) return null;
    try {
      const { stdout } = await this.runAdbForDevice(["shell", "getevent", "-p"], 5000);
      const blocks = stdout.split(/add device \d+:\s*/);
      for (const block of blocks) {
        const pathMatch = block.match(/^(\/dev\/input\/event\d+)/);
        if (!pathMatch) continue;
        const xMatch = block.match(/0035\s*:.*max\s+(\d+)/);
        const yMatch = block.match(/0036\s*:.*max\s+(\d+)/);
        if (xMatch && yMatch) {
          this.touchDevice = {
            path: pathMatch[1],
            maxX: Number(xMatch[1]) || 1080,
            maxY: Number(yMatch[1]) || 1920,
          };
          return this.touchDevice;
        }
      }
    } catch {
      // 忽略探测失败，回退到 adb shell input
    }
    this.touchDevice = null;
    return null;
  }

  _makeInputEvent(type, code, value) {
    // 64-bit Linux (aarch64/x86_64) struct input_event = 24 bytes
    const buf = Buffer.alloc(24);
    buf.writeUInt16LE(type, 16);
    buf.writeUInt16LE(code, 18);
    buf.writeInt32LE(value, 20);
    return buf;
  }

  _ensureTouchProc() {
    if (!this.serial || !this.touchDevice) return null;
    if (this.touchProc && !this.touchProc.killed && this.touchProc.exitCode === null) {
      return this.touchProc;
    }
    const proc = spawn(
      this.adbPath,
      ["-s", this.serial, "shell", "-T", `cat > ${this.touchDevice.path}`],
      { stdio: ["pipe", "ignore", "ignore"], windowsHide: true }
    );
    proc.on("exit", () => {
      if (this.touchProc === proc) this.touchProc = null;
    });
    proc.on("error", () => {
      if (this.touchProc === proc) this.touchProc = null;
    });
    proc.stdin.on("error", () => {
      if (this.touchProc === proc) this.touchProc = null;
      proc.kill();
    });
    this.touchProc = proc;
    return proc;
  }

  _toTouchRaw(x, y) {
    const td = this.touchDevice;
    const nx = Math.max(0, Math.min(1, x / Math.max(1, this.screenWidth)));
    const ny = Math.max(0, Math.min(1, y / Math.max(1, this.screenHeight)));
    // 横屏时将屏幕坐标旋转映射到竖屏物理触控面板
    if (this.screenWidth > this.screenHeight && td.maxX < td.maxY) {
      return {
        rx: Math.round((1 - ny) * td.maxX),
        ry: Math.round(nx * td.maxY),
      };
    }
    return {
      rx: Math.round(nx * td.maxX),
      ry: Math.round(ny * td.maxY),
    };
  }

  _writeTouchEvents(events) {
    const proc = this._ensureTouchProc();
    if (!proc || !proc.stdin.writable) return false;
    proc.stdin.write(Buffer.concat(events));
    return true;
  }

  touchDown(x, y) {
    this._cancelWheelAnim();
    if (!this.touchDevice) return false;
    const { rx, ry } = this._toTouchRaw(x, y);
    this.trackingId = (this.trackingId % 60000) + 1;
    this.touchActive = true;
    return this._writeTouchEvents([
      this._makeInputEvent(3, 0x2f, 0),
      this._makeInputEvent(3, 0x39, this.trackingId),
      this._makeInputEvent(3, 0x35, rx),
      this._makeInputEvent(3, 0x36, ry),
      this._makeInputEvent(0, 0, 0),
    ]);
  }

  touchMove(x, y) {
    if (!this.touchDevice || !this.touchActive) return false;
    const { rx, ry } = this._toTouchRaw(x, y);
    return this._writeTouchEvents([
      this._makeInputEvent(3, 0x2f, 0),
      this._makeInputEvent(3, 0x35, rx),
      this._makeInputEvent(3, 0x36, ry),
      this._makeInputEvent(0, 0, 0),
    ]);
  }

  touchUp() {
    if (!this.touchDevice || !this.touchActive) return false;
    this.touchActive = false;
    return this._writeTouchEvents([
      this._makeInputEvent(3, 0x2f, 0),
      this._makeInputEvent(3, 0x39, -1),
      this._makeInputEvent(0, 0, 0),
    ]);
  }

  _cancelWheelAnim() {
    if (this.wheelTimer) {
      clearInterval(this.wheelTimer);
      this.wheelTimer = null;
      if (this.touchActive) this.touchUp();
    }
  }

  wheelScroll(x, y, deltaY, stepPct = 7) {
    // 默认仅滚动屏幕高度的 7%（约 2–3 行文字），并在抬手前停顿 35ms 消除 Android 惯性甩飞
    const ratio = Math.max(0.02, Math.min(0.35, (Number(stepPct) || 7) / 100));
    const dist = Math.max(30, Math.round(this.screenHeight * ratio));
    const startY = Math.max(120, Math.min(this.screenHeight - 120, y));
    const y2 = Math.max(40, Math.min(this.screenHeight - 40, startY + (deltaY > 0 ? -dist : dist)));
    if (!this.touchDevice) {
      return this.swipe(x, startY, x, y2, 160);
    }
    this._cancelWheelAnim();
    this.touchDown(x, startY);
    const steps = 6;
    const holdTicks = 4; // 到达终点后原地停顿 ~40ms，使 VelocityTracker 速度归零，指哪停哪
    let tick = 0;
    this.wheelTimer = setInterval(() => {
      tick++;
      if (tick <= steps) {
        const curY = startY + ((y2 - startY) * tick) / steps;
        this.touchMove(x, curY);
      } else if (tick <= steps + holdTicks) {
        this.touchMove(x, y2);
      } else {
        this._cancelWheelAnim();
      }
    }, 10);
    return true;
  }

  async refreshScreenSize() {
    if (!this.serial) return;
    try {
      const { stdout } = await this.runAdbForDevice(["shell", "wm", "size"], 4000);
      const overrideMatch = stdout.match(/Override size:\s*(\d+)x(\d+)/i);
      const physicalMatch = stdout.match(/Physical size:\s*(\d+)x(\d+)/i);
      const m = overrideMatch || physicalMatch;
      if (m) {
        let w = Number(m[1]);
        let h = Number(m[2]);
        // 检查当前实际显示方向（横屏时交换宽高，避免 screenrecord 上下大黑边）
        try {
          const { stdout: dispOut } = await this.runAdbForDevice(
            ["shell", "dumpsys", "display"],
            4000
          );
          const rotMatch = dispOut.match(/mCurrentOrientation=(\d)|orientation=(\d)|rotation=(\d)/i);
          const rot = rotMatch ? Number(rotMatch[1] ?? rotMatch[2] ?? rotMatch[3]) : 0;
          if ((rot === 1 || rot === 3) && w < h) {
            [w, h] = [h, w];
          }
          // 优先读取 mDisplayInfo / DisplayDeviceInfo 中的真实当前宽高
          const curMatch = dispOut.match(/real\s+(\d+)\s*x\s*(\d+)/i);
          if (curMatch) {
            const cw = Number(curMatch[1]);
            const ch = Number(curMatch[2]);
            if (cw > 100 && ch > 100 && (rot === 1 || rot === 3)) {
              w = Math.max(cw, ch);
              h = Math.min(cw, ch);
            }
          }
        } catch {
          // 忽略方向探测失败
        }
        this.screenWidth = w;
        this.screenHeight = h;
      }
    } catch {
      // 保留默认尺寸
    }
  }

  _ensureShell() {
    if (this.shellProc && !this.shellProc.killed && this.shellProc.exitCode === null) {
      return this.shellProc;
    }
    if (!this.serial) return null;
    const proc = spawn(this.adbPath, ["-s", this.serial, "shell"], {
      stdio: ["pipe", "ignore", "ignore"],
      windowsHide: true,
    });
    proc.on("exit", () => {
      if (this.shellProc === proc) this.shellProc = null;
    });
    proc.on("error", () => {
      if (this.shellProc === proc) this.shellProc = null;
    });
    proc.stdin.on("error", () => {
      if (this.shellProc === proc) this.shellProc = null;
      proc.kill();
    });
    this.shellProc = proc;
    return proc;
  }

  sendShellInput(cmd) {
    const proc = this._ensureShell();
    if (!proc || !proc.stdin.writable) return false;
    proc.stdin.write(`${cmd}\n`);
    return true;
  }

  tap(x, y) {
    if (this.touchDevice) {
      this.touchDown(x, y);
      setTimeout(() => this.touchUp(), 25);
      return true;
    }
    const ix = Math.max(0, Math.min(this.screenWidth, Math.round(x)));
    const iy = Math.max(0, Math.min(this.screenHeight, Math.round(y)));
    return this.sendShellInput(`input tap ${ix} ${iy}`);
  }

  swipe(x1, y1, x2, y2, durationMs = 180) {
    if (this.touchDevice) {
      this._cancelWheelAnim();
      this.touchDown(x1, y1);
      const steps = Math.max(4, Math.min(14, Math.round(durationMs / 12)));
      let step = 0;
      this.wheelTimer = setInterval(() => {
        step++;
        if (step <= steps) {
          this.touchMove(
            x1 + ((x2 - x1) * step) / steps,
            y1 + ((y2 - y1) * step) / steps
          );
        } else {
          this._cancelWheelAnim();
        }
      }, 10);
      return true;
    }
    const clampX = (v) => Math.max(0, Math.min(this.screenWidth, Math.round(v)));
    const clampY = (v) => Math.max(0, Math.min(this.screenHeight, Math.round(v)));
    const dur = Math.max(40, Math.min(1500, Math.round(durationMs)));
    return this.sendShellInput(
      `input swipe ${clampX(x1)} ${clampY(y1)} ${clampX(x2)} ${clampY(y2)} ${dur}`
    );
  }

  keyevent(code) {
    const n = Number(code);
    if (!Number.isInteger(n) || n < 0 || n > 400) return false;
    return this.sendShellInput(`input keyevent ${n}`);
  }

  inputText(text) {
    // 仅对 ASCII 文本使用 input text，并对 shell 特殊字符转义
    const safe = String(text)
      .replace(/\\/g, "\\\\")
      .replace(/"/g, '\\"')
      .replace(/\$/g, "\\$")
      .replace(/`/g, "\\`")
      .replace(/ /g, "%s");
    if (!safe) return false;
    return this.sendShellInput(`input text "${safe}"`);
  }

  capturePngBuffer() {
    return new Promise((resolve, reject) => {
      if (!this.serial) {
        reject(new Error("未连接设备"));
        return;
      }
      const proc = spawn(this.adbPath, ["-s", this.serial, "exec-out", "screencap", "-p"], {
        stdio: ["ignore", "pipe", "pipe"],
        windowsHide: true,
      });
      const chunks = [];
      let errText = "";
      const timer = setTimeout(() => {
        proc.kill();
        reject(new Error("screencap 超时"));
      }, 4000);

      proc.stdout.on("data", (c) => chunks.push(c));
      proc.stderr.on("data", (c) => (errText += c.toString()));
      proc.on("error", (err) => {
        clearTimeout(timer);
        reject(err);
      });
      proc.on("close", (code) => {
        clearTimeout(timer);
        const buf = Buffer.concat(chunks);
        if (code === 0 && buf.length > 8 && buf[0] === 0x89 && buf[1] === 0x50) {
          resolve(buf);
        } else {
          reject(new Error(errText || `screencap failed (code=${code}, bytes=${buf.length})`));
        }
      });
    });
  }

  spawnH264Stream({ maxWidth = 540, bitRate = 2000000 } = {}) {
    if (!this.serial) return null;
    const scale = this.screenWidth > maxWidth ? maxWidth / this.screenWidth : 1;
    // H.264 编码器通常要求宽高为 16 的倍数
    const w = Math.max(160, Math.round((this.screenWidth * scale) / 16) * 16);
    const h = Math.max(160, Math.round((this.screenHeight * scale) / 16) * 16);
    const args = [
      "-s",
      this.serial,
      "exec-out",
      "screenrecord",
      "--output-format=h264",
      "--bit-rate",
      String(bitRate),
      "--size",
      `${w}x${h}`,
      "-",
    ];
    const proc = spawn(this.adbPath, args, {
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    });
    return { proc, streamWidth: w, streamHeight: h };
  }

  dispose() {
    this._cancelWheelAnim();
    this.touchActive = false;
    this.touchDevice = null;
    if (this.touchProc) {
      try {
        this.touchProc.kill();
      } catch {
        // ignore
      }
      this.touchProc = null;
    }
    if (this.shellProc) {
      try {
        this.shellProc.kill();
      } catch {
        // ignore
      }
      this.shellProc = null;
    }
  }
}
