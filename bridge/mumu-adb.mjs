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

    // 先检查已在线设备
    let devices = await this.listAdbDevices();
    let online = devices.find((d) => d.state === "device");
    if (online && (!preferredTarget || online.serial === preferredTarget)) {
      this.serial = online.serial;
      await this.refreshScreenSize();
      return { connected: true, serial: this.serial, width: this.screenWidth, height: this.screenHeight };
    }

    // 逐个尝试 adb connect
    for (const target of candidates) {
      try {
        await this.runAdb(["connect", target], 2500);
      } catch {
        // 忽略单个端口失败
      }
    }

    devices = await this.listAdbDevices();
    online = preferredTarget
      ? devices.find((d) => d.serial === preferredTarget && d.state === "device")
      : devices.find((d) => d.state === "device");

    if (!online) {
      this.serial = "";
      return { connected: false, serial: "", width: this.screenWidth, height: this.screenHeight };
    }

    this.serial = online.serial;
    await this.refreshScreenSize();
    return { connected: true, serial: this.serial, width: this.screenWidth, height: this.screenHeight };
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
    const ix = Math.max(0, Math.min(this.screenWidth, Math.round(x)));
    const iy = Math.max(0, Math.min(this.screenHeight, Math.round(y)));
    return this.sendShellInput(`input tap ${ix} ${iy}`);
  }

  swipe(x1, y1, x2, y2, durationMs = 180) {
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
