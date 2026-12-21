/* global Zotero, document, window */

var SupplementPreviewPrefs = {
  PREF_PREFIX: "extensions.supplementPreview.",

  getPref(key, fallback) {
    try {
      const v = Zotero.Prefs.get(this.PREF_PREFIX + key, true);
      return v !== undefined && v !== null && v !== "" ? v : fallback;
    } catch {
      return fallback;
    }
  },

  setPref(key, value) {
    Zotero.Prefs.set(this.PREF_PREFIX + key, value, true);
  },

  formatKeyEvent(e) {
    const ignored = new Set(["Control", "Shift", "Alt", "Meta", "OS"]);
    if (ignored.has(e.key)) return null;

    const parts = [];
    if (e.ctrlKey) parts.push("Ctrl");
    if (e.altKey) parts.push("Alt");
    if (e.shiftKey) parts.push("Shift");
    if (e.metaKey) parts.push("Meta");

    let keyName = e.key;
    if (keyName === " ") keyName = "Space";
    else if (keyName.length === 1) keyName = keyName.toUpperCase();

    // 单个普通字母/数字不带修饰键容易与日常输入冲突，功能键 F1-F12 或 Escape 允许单键
    const isFnKey = /^F([1-9]|1[0-2])$/i.test(keyName) || keyName === "Escape";
    if (parts.length === 0 && !isFnKey) {
      return null;
    }

    parts.push(keyName);
    return parts.join("+");
  },

  init() {
    const bossInput = document.getElementById("sp-boss-key-input");
    const bossReset = document.getElementById("sp-boss-key-reset");
    const bossClear = document.getElementById("sp-boss-key-clear");
    const bossTip = document.getElementById("sp-boss-key-tip");

    const colorSelect = document.getElementById("sp-color-mode");
    const opacityRange = document.getElementById("sp-opacity-range");
    const opacityLabel = document.getElementById("sp-opacity-label");

    const nodeInput = document.getElementById("sp-node-path");
    const bridgeInput = document.getElementById("sp-bridge-script");
    const adbInput = document.getElementById("sp-adb-path");
    const managerInput = document.getElementById("sp-manager-path");
    const portInput = document.getElementById("sp-port");
    const saveBtn = document.getElementById("sp-save-paths");
    const saveStatus = document.getElementById("sp-save-status");

    if (!bossInput || bossInput.dataset.spBound === "1") return;
    bossInput.dataset.spBound = "1";

    const currentBossKey = this.getPref("bossKey", "Ctrl+Shift+H");
    bossInput.value = currentBossKey === "NONE" ? "已禁用" : currentBossKey;

    bossInput.addEventListener("focus", () => {
      bossInput.placeholder = "请按下新组合键...";
      bossTip.textContent = "正在录制：请按下组合键（如 Ctrl+Shift+H、Alt+Q 或 F2）...";
    });

    bossInput.addEventListener("blur", () => {
      bossTip.textContent =
        "点击输入框后直接按下想要的组合键（支持 Ctrl / Alt / Shift + 字母、数字或 F1–F12），修改后立即生效，无需重启 Zotero。";
    });

    const handleRecordKey = (e) => {
      if (document.activeElement !== bossInput) return;
      e.preventDefault();
      e.stopPropagation();
      const combo = this.formatKeyEvent(e);
      if (!combo) {
        bossTip.textContent = "请配合 Ctrl / Alt / Shift 使用，或直接按 F1–F12。";
        return;
      }
      this.setPref("bossKey", combo);
      bossInput.value = combo;
      bossTip.textContent = `已保存老板键：${combo}（已立即生效）`;
    };

    window.addEventListener("keydown", handleRecordKey, true);

    bossReset.addEventListener("click", () => {
      this.setPref("bossKey", "Ctrl+Shift+H");
      bossInput.value = "Ctrl+Shift+H";
      bossTip.textContent = "已恢复默认老板键：Ctrl+Shift+H";
    });

    bossClear.addEventListener("click", () => {
      this.setPref("bossKey", "NONE");
      bossInput.value = "已禁用";
      bossTip.textContent = "已禁用老板键快捷键";
    });

    // 外观与伪装
    colorSelect.value = this.getPref("defaultColorMode", "blend");
    colorSelect.addEventListener("change", () => {
      this.setPref("defaultColorMode", colorSelect.value);
    });

    const curOpacity = Number(this.getPref("defaultOpacity", 100)) || 100;
    opacityRange.value = String(Math.max(25, Math.min(100, curOpacity)));
    opacityLabel.textContent = `${opacityRange.value}%`;
    opacityRange.addEventListener("input", () => {
      opacityLabel.textContent = `${opacityRange.value}%`;
      this.setPref("defaultOpacity", Number(opacityRange.value));
    });

    // 高级路径
    nodeInput.value = this.getPref("nodePath", "C:\\Program Files\\nodejs\\node.exe");
    bridgeInput.value = this.getPref(
      "bridgeScript",
      "d:\\parttime\\zotero-mumu-sidebar\\bridge\\server.mjs"
    );
    adbInput.value = this.getPref("adbPath", "D:\\MuMuPlayer\\nx_main\\adb.exe");
    managerInput.value = this.getPref("managerPath", "D:\\MuMuPlayer\\nx_main\\MuMuManager.exe");
    portInput.value = String(this.getPref("port", 17891));

    saveBtn.addEventListener("click", () => {
      this.setPref("nodePath", nodeInput.value.trim());
      this.setPref("bridgeScript", bridgeInput.value.trim());
      this.setPref("adbPath", adbInput.value.trim());
      this.setPref("managerPath", managerInput.value.trim());
      const p = Number(portInput.value) || 17891;
      this.setPref("port", p);
      saveStatus.textContent = "已保存（路径变更将在下次重启桥接或 Zotero 时生效）";
      window.setTimeout(() => {
        saveStatus.textContent = "";
      }, 3500);
    });
  },
};

// Zotero 的 _loadPane 先在沙箱执行 scripts，之后才把 XHTML 插入 DOM；
// 因此使用 MutationObserver + 短轮询等待节点挂载后再绑定事件。
(function bootstrapPrefsPane() {
  const tryBind = () => {
    try {
      const el = document.getElementById("sp-boss-key-input");
      if (!el) return false;
      SupplementPreviewPrefs.init();
      Zotero.debug(`[SupplementPreviewPrefs] Bound OK, bossKey=${el.value}`);
      return el.dataset.spBound === "1";
    } catch (err) {
      Zotero.debug(`[SupplementPreviewPrefs] init error: ${err}`);
      return false;
    }
  };

  if (tryBind()) return;

  let attempts = 0;
  const timer = window.setInterval(() => {
    attempts++;
    if (tryBind() || attempts >= 60) {
      window.clearInterval(timer);
    }
  }, 50);

  if (typeof MutationObserver !== "undefined" && document.documentElement) {
    const obs = new MutationObserver(() => {
      if (tryBind()) {
        obs.disconnect();
        window.clearInterval(timer);
      }
    });
    obs.observe(document.documentElement, { childList: true, subtree: true });
    window.setTimeout(() => obs.disconnect(), 5000);
  }
})();
