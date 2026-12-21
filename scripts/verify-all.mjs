import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, "..");

function assert(cond, msg) {
  if (!cond) throw new Error(`Assertion failed: ${msg}`);
}

async function run() {
  // 1. 校验 XPI 已生成且有效
  const xpiPath = path.join(ROOT, "dist", "zotero-mumu-sidebar.xpi");
  assert(fs.existsSync(xpiPath), "dist/zotero-mumu-sidebar.xpi 不存在");
  const xpiBuf = fs.readFileSync(xpiPath);
  assert(xpiBuf[0] === 0x50 && xpiBuf[1] === 0x4b, "XPI 不是有效 ZIP 文件");
  const xpiText = xpiBuf.toString("latin1");
  for (const name of [
    "manifest.json",
    "bootstrap.js",
    "content/icons/preview-16.svg",
  ]) {
    assert(xpiText.includes(name), `XPI 缺少条目: ${name}`);
  }
  console.log("[PASS] XPI archive verified:", xpiPath);

  // 2. 启动临时 Bridge 服务并做端到端 HTTP + WS 自测
  const port = 17899;
  const token = "verify-token-123";
  const child = spawn(
    process.execPath,
    [path.join(ROOT, "bridge", "server.mjs"), "--port", String(port), "--token", token],
    { stdio: ["ignore", "pipe", "pipe"], windowsHide: true }
  );

  let ready = false;
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("Bridge 启动超时")), 5000);
    child.stdout.on("data", (d) => {
      if (d.toString().includes("bridge-ready")) {
        ready = true;
        clearTimeout(timer);
        resolve();
      }
    });
    child.stderr.on("data", (d) => {
      console.error("[bridge stderr]", d.toString());
    });
    child.on("exit", (code) => {
      if (!ready) {
        clearTimeout(timer);
        reject(new Error(`Bridge 提前退出: ${code}`));
      }
    });
  });

  try {
    const health = await fetch(`http://127.0.0.1:${port}/health`).then((r) => r.json());
    assert(health.ok === true, "/health 返回异常");

    const unauth = await fetch(`http://127.0.0.1:${port}/api/status`);
    assert(unauth.status === 401, "未带 token 应返回 401");

    const status = await fetch(`http://127.0.0.1:${port}/api/status?token=${token}`).then((r) =>
      r.json()
    );
    assert(status.adbPath.toLowerCase().includes("adb.exe"), "未探测到 MuMu adb.exe");
    assert(Array.isArray(status.instances) && status.instances.length >= 1, "未探测到 MuMu 实例");
    console.log(
      "[PASS] Bridge /api/status verified:",
      JSON.stringify({
        adbPath: status.adbPath,
        managerPath: status.managerPath,
        instances: status.instances.map((i) => ({ index: i.index, name: i.name, adbTarget: i.adbTarget })),
      })
    );

    const html = await fetch(`http://127.0.0.1:${port}/?token=${token}`).then((r) => r.text());
    assert(html.includes("VideoDecoder") && html.includes("zotero-mumu-boss-key"), "player.html 内容异常");
    console.log("[PASS] player.html served & verified");

    // WebSocket 握手与首帧 hello 验证（Node 24 内置 WebSocket）
    await new Promise((resolve, reject) => {
      const ws = new WebSocket(`ws://127.0.0.1:${port}/ws?token=${token}`);
      const timer = setTimeout(() => {
        ws.close();
        reject(new Error("WS hello 超时"));
      }, 4000);
      ws.addEventListener("message", (ev) => {
        const msg = JSON.parse(String(ev.data));
        if (msg.type === "hello") {
          clearTimeout(timer);
          ws.close();
          resolve();
        }
      });
      ws.addEventListener("error", (e) => {
        clearTimeout(timer);
        reject(new Error(`WS error: ${e.message || "unknown"}`));
      });
    });
    console.log("[PASS] WebSocket /ws handshake & hello verified");
  } finally {
    child.kill();
  }
}

run().catch((err) => {
  console.error("[FAIL]", err.message);
  process.exit(1);
});
