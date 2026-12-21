import { MuMuAdbController } from "../bridge/mumu-adb.mjs";

async function main() {
  const ctrl = new MuMuAdbController();
  const conn = await ctrl.autoConnect();
  console.log("[1] autoConnect:", conn);
  if (!conn.connected) process.exit(1);
  console.log("[1] touch device:", ctrl.touchDevice || "ADB gesture fallback");

  // Test PNG screencap timing
  const t0 = Date.now();
  const png = await ctrl.capturePngBuffer();
  const t1 = Date.now();
  console.log(`[2] screencap PNG: ${png.length} bytes in ${t1 - t0} ms`);

  // Test H.264 screenrecord stream for 2.5 seconds
  const h264 = ctrl.spawnH264Stream({ maxWidth: 540, bitRate: 2200000 });
  let totalBytes = 0;
  let stderrText = "";
  let hasStartCode = false;
  let nalTypes = new Set();

  await new Promise((resolve) => {
    const timer = setTimeout(() => {
      try { h264.proc.kill(); } catch {}
      resolve();
    }, 2500);

    h264.proc.stdout.on("data", (chunk) => {
      totalBytes += chunk.length;
      for (let i = 0; i < chunk.length - 4; i++) {
        if (chunk[i] === 0 && chunk[i + 1] === 0 && chunk[i + 2] === 0 && chunk[i + 3] === 1) {
          hasStartCode = true;
          if (i + 4 < chunk.length) nalTypes.add(chunk[i + 4] & 0x1f);
        }
      }
    });
    h264.proc.stderr.on("data", (c) => (stderrText += c.toString()));
    h264.proc.on("close", (code) => {
      clearTimeout(timer);
      console.log(`[3] screenrecord closed early with code=${code}`);
      resolve();
    });
  });

  console.log(
    `[3] H.264 stream (${h264.streamWidth}x${h264.streamHeight}): ${totalBytes} bytes, hasStartCode=${hasStartCode}, nalTypes=[${[...nalTypes].join(",")}]`
  );
  if (stderrText.trim()) console.log("[3] screenrecord stderr:", stderrText.trim());

  // Test persistent shell keyevent (harmless: KEYCODE_UNKNOWN = 0)
  const okInput = ctrl.keyevent(0);
  console.log("[4] persistent shell input:", okInput);

  ctrl.dispose();
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
