/* global Zotero, document, window */

var SupplementPreviewPrefs = {
  PREF_PREFIX: "extensions.supplementPreview.",
  DEFAULT_BOSS_DECOY_TEXT: [
    "Supporting Information — Transport & Switching Notes",
    "Room-temperature current-induced magnetization switching and anomalous Hall effect (AHE) characterization were evaluated across exfoliated van der Waals ferromagnetic heterostructures. Harmonic Hall voltage measurements confirm field-like and damping-like torque efficiencies under modest in-plane bias fields, with reproducible perpendicular magnetic anisotropy and negligible Joule-heating drift across repeated pulse cycles.",
    "Measurement: AHE / 2nd-Harmonic Hall (300 K)",
    "Pulse Protocol: 500 us DC write, 0.1 mA read",
    "Bias Field: H_x = 50 mT (in-plane assist)",
    "Substrate: Si / SiO2 (300 nm thermal oxide)",
    "Reference: Verified against SI Figs. S1–S4 & Table S1",
  ].join("\n"),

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
    try {
      const mainWin = Zotero.getMainWindow?.();
      if (mainWin) {
        mainWin.dispatchEvent(
          new mainWin.CustomEvent("supplement-preview-prefs-changed", {
            detail: { key, value },
          })
        );
      }
    } catch {
      // ignore
    }
  },

  isMouseKey(k) {
    return k === "Mouse4" || k === "Mouse5" || k === "MouseMiddle";
  },

  normalizePrimaryKey(e) {
    // 优先解析物理键位 e.code，彻底避免中文输入法返回 "Process" 或 Shift 改变符号
    const code = String(e.code || "");
    if (code === "BrowserBack") return "Mouse4";
    if (code === "BrowserForward") return "Mouse5";
    if (/^Key[A-Z]$/.test(code)) return code.slice(3);
    if (/^Digit[0-9]$/.test(code)) return code.slice(5);
    if (/^F([1-9]|1[0-2])$/.test(code)) return code;
    if (code === "Backquote") return "Backquote";
    if (code === "Space") return "Space";
    if (code === "Escape") return "Escape";
    if (code === "Minus") return "-";
    if (code === "Equal") return "=";

    const k = String(e.key || "");
    if (k === "BrowserBack") return "Mouse4";
    if (k === "BrowserForward") return "Mouse5";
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
      this.isMouseKey(k)
    );
  },

  formatMouseButton(btn, mods = {}) {
    if (!btn) return null;
    const list = [];
    if (mods.ctrlKey) list.push("Ctrl");
    if (mods.altKey) list.push("Alt");
    if (mods.shiftKey) list.push("Shift");
    if (mods.metaKey) list.push("Meta");
    return [...list, btn].join("+");
  },

  formatMouseEvent(e) {
    const map = { 3: "Mouse4", 4: "Mouse5", 1: "MouseMiddle" };
    const btn = map[e.button];
    return this.formatMouseButton(btn, e);
  },

  formatAppCommandEvent(e, heldMods = {}) {
    const cmd = String(e.command || "");
    let btn = "";
    if (cmd === "Back") btn = "Mouse4";
    else if (cmd === "Forward") btn = "Mouse5";
    if (!btn) return null;
    return this.formatMouseButton(btn, {
      ctrlKey: Boolean(e.ctrlKey || heldMods.ctrlKey),
      altKey: Boolean(e.altKey || heldMods.altKey),
      shiftKey: Boolean(e.shiftKey || heldMods.shiftKey),
      metaKey: Boolean(e.metaKey || heldMods.metaKey),
    });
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

  parseCombo(comboStr, fallbackKey = "H") {
    const raw = String(comboStr || "").trim();
    if (!raw || raw.toUpperCase() === "NONE") {
      return { disabled: true, ctrl: false, alt: false, shift: false, key: fallbackKey };
    }
    const parts = raw.split("+").map((s) => s.trim()).filter(Boolean);
    const lower = parts.map((s) => s.toLowerCase());
    const ctrl = lower.includes("ctrl") || lower.includes("control");
    const alt = lower.includes("alt");
    const shift = lower.includes("shift");
    const key =
      parts.find((p) => !["ctrl", "control", "alt", "shift", "meta", "cmd"].includes(p.toLowerCase())) ||
      fallbackKey;
    return { disabled: false, ctrl, alt, shift, key };
  },

  init() {
    const bossInput = document.getElementById("sp-boss-key-input");
    if (!bossInput || bossInput.dataset.spBound === "1") return;
    bossInput.dataset.spBound = "1";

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

    let activeRecorder = null;
    const heldMods = { ctrlKey: false, altKey: false, shiftKey: false, metaKey: false };

    const updateHeldMods = (e) => {
      heldMods.ctrlKey = Boolean(e.ctrlKey);
      heldMods.altKey = Boolean(e.altKey);
      heldMods.shiftKey = Boolean(e.shiftKey);
      heldMods.metaKey = Boolean(e.metaKey);
    };

    const clearHeldMods = () => {
      heldMods.ctrlKey = false;
      heldMods.altKey = false;
      heldMods.shiftKey = false;
      heldMods.metaKey = false;
    };

    window.addEventListener("blur", clearHeldMods);

    const bindShortcutControl = ({
      prefKey,
      defaultCombo,
      fallbackKey,
      labelName,
      inputId,
      resetId,
      clearId,
      tipId,
      ctrlId,
      altId,
      shiftId,
      mainKeyId,
    }) => {
      const input = document.getElementById(inputId);
      const resetBtn = document.getElementById(resetId);
      const clearBtn = document.getElementById(clearId);
      const tip = document.getElementById(tipId);
      const modCtrl = document.getElementById(ctrlId);
      const modAlt = document.getElementById(altId);
      const modShift = document.getElementById(shiftId);
      const mainKey = document.getElementById(mainKeyId);
      if (!input) return null;

      let lastRecordedAt = 0;

      const syncControlsFromCombo = (combo) => {
        const parsed = this.parseCombo(combo, fallbackKey);
        input.value = parsed.disabled ? "已禁用" : combo;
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
        this.setPref(prefKey, combo);
        syncControlsFromCombo(combo);
        if (tip) {
          tip.textContent =
            tipMsg || `已保存${labelName}：${combo === "NONE" ? "已禁用" : combo}（已立即生效）`;
        }
      };

      const applyFromManualControls = (source = "") => {
        const k = mainKey?.value || fallbackKey;
        // 下拉框直接选择鼠标侧键/中键时，自动清空默认勾选的 Ctrl/Alt/Shift
        if (source === "mainKey" && this.isMouseKey(k)) {
          if (modCtrl) modCtrl.checked = false;
          if (modAlt) modAlt.checked = false;
          if (modShift) modShift.checked = false;
        }
        const mods = [];
        if (modCtrl?.checked) mods.push("Ctrl");
        if (modAlt?.checked) mods.push("Alt");
        if (modShift?.checked) mods.push("Shift");
        const isSingleAllowed = this.isSingleKeyAllowed(k);
        if (mods.length === 0 && !isSingleAllowed) {
          mods.push("Ctrl");
          if (modCtrl) modCtrl.checked = true;
        }
        applyCombo([...mods, k].join("+"));
      };

      const recorder = {
        input,
        tip,
        setActive(active) {
          input.style.borderColor = active ? "#3b6ea5" : "#bbb";
          if (active && tip) {
            tip.textContent = `正在录制${labelName}：请按组合键（如 ${defaultCombo}）、F1–F12 或直接按鼠标侧键...`;
          }
        },
        finish(combo) {
          const now = Date.now();
          if (now - lastRecordedAt < 120) return;
          lastRecordedAt = now;
          applyCombo(combo);
        },
      };

      syncControlsFromCombo(this.getPref(prefKey, defaultCombo));

      const activate = () => {
        if (activeRecorder && activeRecorder !== recorder) {
          activeRecorder.setActive(false);
        }
        activeRecorder = recorder;
        recorder.setActive(true);
      };

      input.addEventListener("focus", activate);
      input.addEventListener("click", activate);
      input.addEventListener("blur", () => {
        if (activeRecorder === recorder) activeRecorder = null;
        recorder.setActive(false);
        clearHeldMods();
        syncControlsFromCombo(this.getPref(prefKey, defaultCombo));
      });

      modCtrl?.addEventListener("change", () => applyFromManualControls("mod"));
      modAlt?.addEventListener("change", () => applyFromManualControls("mod"));
      modShift?.addEventListener("change", () => applyFromManualControls("mod"));
      mainKey?.addEventListener("change", () => applyFromManualControls("mainKey"));

      resetBtn?.addEventListener("click", () => {
        applyCombo(defaultCombo, `已恢复默认${labelName}：${defaultCombo}`);
      });

      clearBtn?.addEventListener("click", () => {
        applyCombo("NONE", `已禁用${labelName}`);
      });

      return recorder;
    };

    const recorders = [
      bindShortcutControl({
        prefKey: "bossKey",
        defaultCombo: "Ctrl+Shift+H",
        fallbackKey: "H",
        labelName: "老板键",
        inputId: "sp-boss-key-input",
        resetId: "sp-boss-key-reset",
        clearId: "sp-boss-key-clear",
        tipId: "sp-boss-key-tip",
        ctrlId: "sp-mod-ctrl",
        altId: "sp-mod-alt",
        shiftId: "sp-mod-shift",
        mainKeyId: "sp-main-key",
      }),
      bindShortcutControl({
        prefKey: "wheelLockKey",
        defaultCombo: "Ctrl+Shift+L",
        fallbackKey: "L",
        labelName: "滚轮锁定快捷键",
        inputId: "sp-wheel-key-input",
        resetId: "sp-wheel-key-reset",
        clearId: "sp-wheel-key-clear",
        tipId: "sp-wheel-key-tip",
        ctrlId: "sp-wmod-ctrl",
        altId: "sp-wmod-alt",
        shiftId: "sp-wmod-shift",
        mainKeyId: "sp-wmain-key",
      }),
    ].filter(Boolean);

    const getCurrentRecorder = () => {
      if (activeRecorder) return activeRecorder;
      const ae = document.activeElement;
      return recorders.find((r) => r.input === ae) || null;
    };

    const handleRecordKey = (e) => {
      updateHeldMods(e);
      const rec = getCurrentRecorder();
      if (!rec) return;
      e.preventDefault();
      e.stopPropagation();
      e.stopImmediatePropagation();

      const parsed = this.formatKeyEvent(e);
      if (parsed.pending) {
        const preview = parsed.mods.length ? `${parsed.mods.join("+")}+...` : "...";
        rec.input.value = preview;
        if (rec.tip) {
          rec.tip.textContent = `正在按住 ${parsed.mods.join(" + ")}，请继续按一个字母、数字、功能键或鼠标侧键...`;
        }
        return;
      }
      if (!parsed.combo) {
        if (rec.tip) {
          rec.tip.textContent = parsed.needMod
            ? "普通字母/数字请配合 Ctrl / Alt / Shift 使用（或下方直接勾选组合）。"
            : "未识别到有效按键，请重试或使用下方「手动组合」勾选。";
        }
        return;
      }
      rec.finish(parsed.combo);
    };

    const handleKeyUp = (e) => {
      updateHeldMods(e);
      if (!getCurrentRecorder()) return;
      e.preventDefault();
      e.stopPropagation();
      e.stopImmediatePropagation();
    };

    const blockWhileRecording = (e) => {
      if (!getCurrentRecorder()) return;
      e.preventDefault();
      e.stopPropagation();
      e.stopImmediatePropagation();
    };

    const handleRecordMouse = (e) => {
      const rec = getCurrentRecorder();
      if (!rec) return;
      const combo = this.formatMouseEvent(e);
      if (!combo) return;
      e.preventDefault();
      e.stopPropagation();
      e.stopImmediatePropagation();
      rec.finish(combo);
    };

    const handleRecordAppCommand = (e) => {
      const rec = getCurrentRecorder();
      if (!rec) return;
      const combo = this.formatAppCommandEvent(e, heldMods);
      if (!combo) return;
      e.preventDefault();
      e.stopPropagation();
      e.stopImmediatePropagation();
      rec.finish(combo);
    };

    const blockMouseWhileRecording = (e) => {
      if (!getCurrentRecorder()) return;
      if (e.button === 3 || e.button === 4 || e.button === 1) {
        e.preventDefault();
        e.stopPropagation();
        e.stopImmediatePropagation();
      }
    };

    window.addEventListener("keydown", handleRecordKey, true);
    window.addEventListener("keypress", blockWhileRecording, true);
    window.addEventListener("keyup", handleKeyUp, true);
    window.addEventListener("mousedown", handleRecordMouse, true);
    window.addEventListener("pointerdown", handleRecordMouse, true);
    window.addEventListener("AppCommand", handleRecordAppCommand, true);
    window.addEventListener("mouseup", blockMouseWhileRecording, true);
    window.addEventListener("auxclick", blockMouseWhileRecording, true);

    // 老板键英文伪装文献描述
    const decoyTextEl = document.getElementById("sp-boss-decoy-text");
    const decoyResetBtn = document.getElementById("sp-boss-decoy-reset");
    if (decoyTextEl) {
      decoyTextEl.value = this.getPref("bossDecoyText", this.DEFAULT_BOSS_DECOY_TEXT);
      decoyTextEl.addEventListener("input", () => {
        const val = decoyTextEl.value.trim() || this.DEFAULT_BOSS_DECOY_TEXT;
        this.setPref("bossDecoyText", val);
      });
      decoyResetBtn?.addEventListener("click", () => {
        decoyTextEl.value = this.DEFAULT_BOSS_DECOY_TEXT;
        this.setPref("bossDecoyText", this.DEFAULT_BOSS_DECOY_TEXT);
      });
    }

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

    // 画面裁剪（隐秘小窗）
    const cropTopEl = document.getElementById("sp-crop-top");
    const cropTopLb = document.getElementById("sp-crop-top-label");
    const cropBottomEl = document.getElementById("sp-crop-bottom");
    const cropBottomLb = document.getElementById("sp-crop-bottom-label");
    const cropLeftEl = document.getElementById("sp-crop-left");
    const cropLeftLb = document.getElementById("sp-crop-left-label");
    const cropRightEl = document.getElementById("sp-crop-right");
    const cropRightLb = document.getElementById("sp-crop-right-label");

    const normalizeCrop = (raw) => {
      let top = Math.max(0, Math.min(75, Math.round(Number(raw.top) || 0)));
      let bottom = Math.max(0, Math.min(75, Math.round(Number(raw.bottom) || 0)));
      let left = Math.max(0, Math.min(40, Math.round(Number(raw.left) || 0)));
      let right = Math.max(0, Math.min(40, Math.round(Number(raw.right) || 0)));
      if (top + bottom > 88) bottom = Math.max(0, 88 - top);
      if (left + right > 80) right = Math.max(0, 80 - left);
      return { top, bottom, left, right };
    };

    const syncCropUi = (c) => {
      if (cropTopEl) cropTopEl.value = String(c.top);
      if (cropTopLb) cropTopLb.textContent = `${c.top}%`;
      if (cropBottomEl) cropBottomEl.value = String(c.bottom);
      if (cropBottomLb) cropBottomLb.textContent = `${c.bottom}%`;
      if (cropLeftEl) cropLeftEl.value = String(c.left);
      if (cropLeftLb) cropLeftLb.textContent = `${c.left}%`;
      if (cropRightEl) cropRightEl.value = String(c.right);
      if (cropRightLb) cropRightLb.textContent = `${c.right}%`;
    };

    const applyCropValues = (next) => {
      const c = normalizeCrop(next);
      syncCropUi(c);
      this.setPref("cropTop", c.top);
      this.setPref("cropBottom", c.bottom);
      this.setPref("cropLeft", c.left);
      this.setPref("cropRight", c.right);
    };

    if (cropTopEl && cropBottomEl && cropLeftEl && cropRightEl) {
      syncCropUi(
        normalizeCrop({
          top: this.getPref("cropTop", 0),
          bottom: this.getPref("cropBottom", 0),
          left: this.getPref("cropLeft", 0),
          right: this.getPref("cropRight", 0),
        })
      );

      const onCropSlider = (changed) => {
        let top = Number(cropTopEl.value) || 0;
        let bottom = Number(cropBottomEl.value) || 0;
        let left = Number(cropLeftEl.value) || 0;
        let right = Number(cropRightEl.value) || 0;
        if (top + bottom > 88) {
          if (changed === "top") bottom = 88 - top;
          else top = 88 - bottom;
        }
        if (left + right > 80) {
          if (changed === "left") right = 80 - left;
          else left = 80 - right;
        }
        applyCropValues({ top, bottom, left, right });
      };

      cropTopEl.addEventListener("input", () => onCropSlider("top"));
      cropBottomEl.addEventListener("input", () => onCropSlider("bottom"));
      cropLeftEl.addEventListener("input", () => onCropSlider("left"));
      cropRightEl.addEventListener("input", () => onCropSlider("right"));

      document.getElementById("sp-crop-preset-full")?.addEventListener("click", () => {
        applyCropValues({ top: 0, bottom: 0, left: 0, right: 0 });
      });
      document.getElementById("sp-crop-preset-clean")?.addEventListener("click", () => {
        applyCropValues({ top: 10, bottom: 10, left: 0, right: 0 });
      });
      document.getElementById("sp-crop-preset-strip")?.addEventListener("click", () => {
        applyCropValues({ top: 20, bottom: 45, left: 0, right: 0 });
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
