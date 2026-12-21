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

  normalizePrimaryKey(e) {
    // 优先解析物理键位 e.code，彻底避免中文输入法返回 "Process" 或 Shift 改变符号
    const code = String(e.code || "");
    if (/^Key[A-Z]$/.test(code)) return code.slice(3);
    if (/^Digit[0-9]$/.test(code)) return code.slice(5);
    if (/^F([1-9]|1[0-2])$/.test(code)) return code;
    if (code === "Backquote") return "Backquote";
    if (code === "Space") return "Space";
    if (code === "Escape") return "Escape";
    if (code === "Minus") return "-";
    if (code === "Equal") return "=";

    const k = String(e.key || "");
    if (!k || k === "Process" || k === "Unidentified" || k === "Dead") return "";
    if (k === " ") return "Space";
    if (k === "`" || k === "~") return "Backquote";
    if (/^F([1-9]|1[0-2])$/i.test(k)) return k.toUpperCase();
    if (k === "Escape") return "Escape";
    if (k.length === 1) return k.toUpperCase();
    return "";
  },

  isSingleKeyAllowed(k) {
    return (
      /^F([1-9]|1[0-2])$/i.test(k) ||
      k === "Escape" ||
      k === "Backquote" ||
      k === "Mouse4" ||
      k === "Mouse5" ||
      k === "MouseMiddle"
    );
  },

  formatMouseEvent(e) {
    const map = { 3: "Mouse4", 4: "Mouse5", 1: "MouseMiddle" };
    const btn = map[e.button];
    if (!btn) return null;
    const mods = [];
    if (e.ctrlKey) mods.push("Ctrl");
    if (e.altKey) mods.push("Alt");
    if (e.shiftKey) mods.push("Shift");
    if (e.metaKey) mods.push("Meta");
    return [...mods, btn].join("+");
  },

  formatKeyEvent(e) {
    const modKeys = new Set(["Control", "Shift", "Alt", "Meta", "OS"]);
    const modCodes = new Set([
      "ControlLeft",
      "ControlRight",
      "ShiftLeft",
      "ShiftRight",
      "AltLeft",
      "AltRight",
      "MetaLeft",
      "MetaRight",
    ]);

    const mods = [];
    if (e.ctrlKey) mods.push("Ctrl");
    if (e.altKey) mods.push("Alt");
    if (e.shiftKey) mods.push("Shift");
    if (e.metaKey) mods.push("Meta");

    if (modKeys.has(e.key) || modCodes.has(e.code)) {
      return { pending: true, mods };
    }

    const primary = this.normalizePrimaryKey(e);
    if (!primary) return { pending: false, combo: null };

    const isSingleAllowed = this.isSingleKeyAllowed(primary);
    if (mods.length === 0 && !isSingleAllowed) {
      return { pending: false, combo: null, needMod: true };
    }

    return { pending: false, combo: [...mods, primary].join("+") };
  },

  parseCombo(comboStr) {
    const raw = String(comboStr || "").trim();
    if (!raw || raw.toUpperCase() === "NONE") {
      return { disabled: true, ctrl: false, alt: false, shift: false, key: "H" };
    }
    const parts = raw.split("+").map((s) => s.trim()).filter(Boolean);
    const lower = parts.map((s) => s.toLowerCase());
    const ctrl = lower.includes("ctrl") || lower.includes("control");
    const alt = lower.includes("alt");
    const shift = lower.includes("shift");
    const key =
      parts.find((p) => !["ctrl", "control", "alt", "shift", "meta", "cmd"].includes(p.toLowerCase())) ||
      "H";
    return { disabled: false, ctrl, alt, shift, key };
  },

  init() {
    const bossInput = document.getElementById("sp-boss-key-input");
    const bossReset = document.getElementById("sp-boss-key-reset");
    const bossClear = document.getElementById("sp-boss-key-clear");
    const bossTip = document.getElementById("sp-boss-key-tip");

    const modCtrl = document.getElementById("sp-mod-ctrl");
    const modAlt = document.getElementById("sp-mod-alt");
    const modShift = document.getElementById("sp-mod-shift");
    const mainKey = document.getElementById("sp-main-key");

    const colorSelect = document.getElementById("sp-color-mode");
    const opacityRange = document.getElementById("sp-opacity-range");
    const opacityLabel = document.getElementById("sp-opacity-label");
    const wheelStepRange = document.getElementById("sp-wheel-step");
    const wheelStepLabel = document.getElementById("sp-wheel-step-label");

    const nodeInput = document.getElementById("sp-node-path");
    const bridgeInput = document.getElementById("sp-bridge-script");
    const adbInput = document.getElementById("sp-adb-path");
    const managerInput = document.getElementById("sp-manager-path");
    const portInput = document.getElementById("sp-port");
    const saveBtn = document.getElementById("sp-save-paths");
    const saveStatus = document.getElementById("sp-save-status");

    if (!bossInput || bossInput.dataset.spBound === "1") return;
    bossInput.dataset.spBound = "1";

    const syncControlsFromCombo = (combo) => {
      const parsed = this.parseCombo(combo);
      bossInput.value = parsed.disabled ? "已禁用" : combo;
      if (modCtrl) modCtrl.checked = parsed.ctrl;
      if (modAlt) modAlt.checked = parsed.alt;
      if (modShift) modShift.checked = parsed.shift;
      if (mainKey && !parsed.disabled) {
        let found = false;
        for (const opt of mainKey.options) {
          if (opt.value.toLowerCase() === parsed.key.toLowerCase()) {
            mainKey.value = opt.value;
            found = true;
            break;
          }
        }
        if (!found) {
          const opt = document.createElementNS("http://www.w3.org/1999/xhtml", "option");
          opt.value = parsed.key;
          opt.textContent = parsed.key;
          mainKey.appendChild(opt);
          mainKey.value = parsed.key;
        }
      }
    };

    const applyCombo = (combo, tipMsg = "") => {
      this.setPref("bossKey", combo);
      syncControlsFromCombo(combo);
      bossTip.textContent = tipMsg || `已保存老板键：${combo === "NONE" ? "已禁用" : combo}（已立即生效）`;
    };

    const applyFromManualControls = () => {
      const mods = [];
      if (modCtrl?.checked) mods.push("Ctrl");
      if (modAlt?.checked) mods.push("Alt");
      if (modShift?.checked) mods.push("Shift");
      const k = mainKey?.value || "H";
      const isSingleAllowed = this.isSingleKeyAllowed(k);
      if (mods.length === 0 && !isSingleAllowed) {
        // 普通字母/数字自动补上 Ctrl，防止日常打字误触发
        mods.push("Ctrl");
        if (modCtrl) modCtrl.checked = true;
      }
      applyCombo([...mods, k].join("+"));
    };

    syncControlsFromCombo(this.getPref("bossKey", "Ctrl+Shift+H"));

    bossInput.addEventListener("focus", () => {
      bossInput.style.borderColor = "#3b6ea5";
      bossTip.textContent = "正在录制：请按组合键（如 Alt+Q、Ctrl+Shift+H）、F1–F12 或直接按鼠标侧键...";
    });

    bossInput.addEventListener("blur", () => {
      bossInput.style.borderColor = "#bbb";
      syncControlsFromCombo(this.getPref("bossKey", "Ctrl+Shift+H"));
    });

    const handleRecordKey = (e) => {
      if (document.activeElement !== bossInput) return;
      e.preventDefault();
      e.stopPropagation();
      e.stopImmediatePropagation();

      const parsed = this.formatKeyEvent(e);
      if (parsed.pending) {
        const preview = parsed.mods.length ? `${parsed.mods.join("+")}+...` : "...";
        bossInput.value = preview;
        bossTip.textContent = `正在按住 ${parsed.mods.join(" + ")}，请继续按一个字母、数字或功能键...`;
        return;
      }
      if (!parsed.combo) {
        bossTip.textContent = parsed.needMod
          ? "普通字母/数字请配合 Ctrl / Alt / Shift 使用（或下方直接勾选组合）。"
          : "未识别到有效按键，请重试或使用下方「手动组合」勾选。";
        return;
      }
      applyCombo(parsed.combo);
    };

    const blockWhileRecording = (e) => {
      if (document.activeElement !== bossInput) return;
      e.preventDefault();
      e.stopPropagation();
      e.stopImmediatePropagation();
    };

    const handleRecordMouse = (e) => {
      if (document.activeElement !== bossInput) return;
      const combo = this.formatMouseEvent(e);
      if (!combo) return;
      e.preventDefault();
      e.stopPropagation();
      e.stopImmediatePropagation();
      applyCombo(combo);
    };

    const blockMouseWhileRecording = (e) => {
      if (document.activeElement !== bossInput) return;
      if (e.button === 3 || e.button === 4 || e.button === 1) {
        e.preventDefault();
        e.stopPropagation();
        e.stopImmediatePropagation();
      }
    };

    window.addEventListener("keydown", handleRecordKey, true);
    window.addEventListener("keypress", blockWhileRecording, true);
    window.addEventListener("keyup", blockWhileRecording, true);
    window.addEventListener("mousedown", handleRecordMouse, true);
    window.addEventListener("mouseup", blockMouseWhileRecording, true);
    window.addEventListener("auxclick", blockMouseWhileRecording, true);

    modCtrl?.addEventListener("change", applyFromManualControls);
    modAlt?.addEventListener("change", applyFromManualControls);
    modShift?.addEventListener("change", applyFromManualControls);
    mainKey?.addEventListener("change", applyFromManualControls);

    bossReset.addEventListener("click", () => {
      applyCombo("Ctrl+Shift+H", "已恢复默认老板键：Ctrl+Shift+H");
    });

    bossClear.addEventListener("click", () => {
      applyCombo("NONE", "已禁用老板键快捷键");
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

    if (wheelStepRange && wheelStepLabel) {
      const curStep = Number(this.getPref("wheelStepPct", 7)) || 7;
      wheelStepRange.value = String(Math.max(3, Math.min(25, curStep)));
      const fmtStep = (v) => `${v}%（${v <= 6 ? "精细 1–2 行" : v <= 10 ? "适中 2–4 行" : "大步翻页"}，即时生效）`;
      wheelStepLabel.textContent = fmtStep(Number(wheelStepRange.value));
      wheelStepRange.addEventListener("input", () => {
        const v = Number(wheelStepRange.value);
        wheelStepLabel.textContent = fmtStep(v);
        this.setPref("wheelStepPct", v);
      });
    }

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

(function bootstrapPrefsPane() {
  const tryBind = () => {
    try {
      const el = document.getElementById("sp-boss-key-input");
      if (!el) return false;
      SupplementPreviewPrefs.init();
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
