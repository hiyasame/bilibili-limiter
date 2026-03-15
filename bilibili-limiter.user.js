// ==UserScript==
// @name         Bilibili 观看时长限制器
// @namespace    https://example.com/
// @version      1.1.0
// @description  限制 Bilibili 视频页面每日观看时长（按实际播放时间计）
// @author       OpenCode
// @match        https://www.bilibili.com/video/*
// @run-at       document-idle
// @grant        GM_getValue
// @grant        GM_setValue
// @grant        GM_registerMenuCommand
// ==/UserScript==

(function () {
  "use strict";

  const STORAGE_KEYS = {
    weekdayLimitMin: "biliLimiter_weekdayLimitMin",
    weekendLimitMin: "biliLimiter_weekendLimitMin",
    debugEnabled: "biliLimiter_debugEnabled",
    upWhitelist: "biliLimiter_upWhitelist",
  };

  const DEFAULTS = {
    weekdayLimitMin: 30,
    weekendLimitMin: 60,
    persistIntervalSec: 5,
    debugEnabled: false,
  };

  const SCRIPT_BUILD = "2026-03-16-up-whitelist-v1";

  const IDS = {
    indicator: "bili-limiter-indicator",
    indicatorText: "bili-limiter-indicator-text",
    settingsBtn: "bili-limiter-settings-btn",
    style: "bili-limiter-style",
    modalMask: "bili-limiter-modal-mask",
    overlay: "bili-limiter-exhausted-overlay",
  };

  const state = {
    video: null,
    observer: null,
    tickTimer: null,
    routeTimer: null,
    positionTimer: null,
    positionSyncHandler: null,
    playing: false,
    blocked: false,
    watchedSec: 0,
    pendingPersistSec: 0,
    msRemainder: 0,
    lastTickMs: Date.now(),
    dayKey: "",
    keydownHandlerAttached: false,
    debugEnabled: DEFAULTS.debugEnabled,
    upWhitelist: [],
    currentUpMid: null,
    currentUpName: "",
    isCurrentVideoWhitelisted: false,
  };

  function log(...args) {
    if (!state.debugEnabled) {
      return;
    }
    const normalized = args.map((item) => {
      if (typeof item === "string") {
        return item;
      }
      try {
        return JSON.stringify(item);
      } catch (_) {
        return String(item);
      }
    });
    console.log("[bili-limiter]", ...normalized);
  }

  function rectOf(el) {
    if (!el) {
      return null;
    }
    const r = el.getBoundingClientRect();
    return {
      x: Math.round(r.x),
      y: Math.round(r.y),
      w: Math.round(r.width),
      h: Math.round(r.height),
      top: Math.round(r.top),
      right: Math.round(r.right),
      bottom: Math.round(r.bottom),
      left: Math.round(r.left),
    };
  }

  function gmGet(key, fallback) {
    try {
      const val = GM_getValue(key);
      return val === undefined || val === null ? fallback : val;
    } catch (_) {
      return fallback;
    }
  }

  function gmSet(key, value) {
    try {
      GM_setValue(key, value);
    } catch (_) {
      // ignore
    }
  }

  function getDayKey(date = new Date()) {
    const y = date.getFullYear();
    const m = String(date.getMonth() + 1).padStart(2, "0");
    const d = String(date.getDate()).padStart(2, "0");
    return `biliLimiter_watchSec_${y}-${m}-${d}`;
  }

  function loadConfig(options = {}) {
    const includeWhitelist = options.includeWhitelist !== false;
    let weekdayLimitMin = Number(gmGet(STORAGE_KEYS.weekdayLimitMin, DEFAULTS.weekdayLimitMin));
    let weekendLimitMin = Number(gmGet(STORAGE_KEYS.weekendLimitMin, DEFAULTS.weekendLimitMin));

    if (!Number.isFinite(weekdayLimitMin) || weekdayLimitMin <= 0) {
      weekdayLimitMin = DEFAULTS.weekdayLimitMin;
    }
    if (!Number.isFinite(weekendLimitMin) || weekendLimitMin <= 0) {
      weekendLimitMin = DEFAULTS.weekendLimitMin;
    }

    let whitelist = [];
    if (includeWhitelist) {
      const rawWhitelist = gmGet(STORAGE_KEYS.upWhitelist, []);
      if (Array.isArray(rawWhitelist)) {
        whitelist = rawWhitelist
          .map((item) => {
            const mid = item && item.mid != null ? String(item.mid).trim() : "";
            const name = item && item.name != null ? String(item.name).trim() : "";
            if (!mid) {
              return null;
            }
            return { mid, name };
          })
          .filter(Boolean);
      }
    }

    return {
      weekdayLimitMin: Math.floor(weekdayLimitMin),
      weekendLimitMin: Math.floor(weekendLimitMin),
      debugEnabled: Boolean(gmGet(STORAGE_KEYS.debugEnabled, DEFAULTS.debugEnabled)),
      upWhitelist: whitelist,
    };
  }

  function saveConfig(config) {
    gmSet(STORAGE_KEYS.weekdayLimitMin, Math.floor(config.weekdayLimitMin));
    gmSet(STORAGE_KEYS.weekendLimitMin, Math.floor(config.weekendLimitMin));
    gmSet(STORAGE_KEYS.debugEnabled, Boolean(config.debugEnabled));
    gmSet(STORAGE_KEYS.upWhitelist, Array.isArray(config.upWhitelist) ? config.upWhitelist : []);
    state.debugEnabled = Boolean(config.debugEnabled);
    state.upWhitelist = Array.isArray(config.upWhitelist) ? config.upWhitelist : [];
  }

  function loadRuntimeConfig() {
    const cfg = loadConfig();
    state.debugEnabled = cfg.debugEnabled;
    state.upWhitelist = cfg.upWhitelist;
    return cfg;
  }

  function saveRuntimeConfig(partial) {
    const current = loadConfig();
    const next = {
      weekdayLimitMin: partial.weekdayLimitMin != null ? partial.weekdayLimitMin : current.weekdayLimitMin,
      weekendLimitMin: partial.weekendLimitMin != null ? partial.weekendLimitMin : current.weekendLimitMin,
      debugEnabled: partial.debugEnabled != null ? partial.debugEnabled : current.debugEnabled,
      upWhitelist: partial.upWhitelist != null ? partial.upWhitelist : current.upWhitelist,
    };
    saveConfig(next);
    return next;
  }

  function normalizeMid(mid) {
    if (mid == null) {
      return "";
    }
    return String(mid).trim();
  }

  function isMidWhitelisted(mid) {
    const target = normalizeMid(mid);
    if (!target) {
      return false;
    }
    return state.upWhitelist.some((item) => normalizeMid(item.mid) === target);
  }

  function resolveCurrentUpFromPage() {
    try {
      const initialState = window.__INITIAL_STATE__;
      const owner =
        initialState &&
        initialState.videoData &&
        initialState.videoData.owner
          ? initialState.videoData.owner
          : null;
      if (owner && owner.mid != null) {
        return {
          mid: normalizeMid(owner.mid),
          name: owner.name ? String(owner.name) : "",
        };
      }
    } catch (_) {
      // ignore
    }

    const nameEl = document.querySelector(".up-name");
    const avatarEl = document.querySelector("a.up-avatar");
    const href =
      (nameEl && nameEl.getAttribute("href")) ||
      (avatarEl && avatarEl.getAttribute("href")) ||
      "";
    const match = href.match(/space\.bilibili\.com\/(\d+)/);
    if (match && match[1]) {
      return {
        mid: normalizeMid(match[1]),
        name: nameEl ? String(nameEl.textContent || "").trim() : "",
      };
    }

    return {
      mid: "",
      name: nameEl ? String(nameEl.textContent || "").trim() : "",
    };
  }

  function refreshCurrentUp() {
    const prevMid = state.currentUpMid;
    const prevName = state.currentUpName;
    const prevWhitelisted = state.isCurrentVideoWhitelisted;

    const up = resolveCurrentUpFromPage();
    state.currentUpMid = up.mid || null;
    state.currentUpName = up.name || "";
    state.isCurrentVideoWhitelisted = isMidWhitelisted(state.currentUpMid);

    if (
      prevMid !== state.currentUpMid ||
      prevName !== state.currentUpName ||
      prevWhitelisted !== state.isCurrentVideoWhitelisted
    ) {
      log("refreshCurrentUp", {
        mid: state.currentUpMid,
        name: state.currentUpName,
        whitelisted: state.isCurrentVideoWhitelisted,
      });
    }
  }

  function addCurrentUpToWhitelist() {
    if (!state.currentUpMid) {
      return false;
    }
    if (isMidWhitelisted(state.currentUpMid)) {
      return true;
    }
    const nextList = state.upWhitelist.concat([
      {
        mid: state.currentUpMid,
        name: state.currentUpName || "",
      },
    ]);
    saveRuntimeConfig({ upWhitelist: nextList });
    refreshCurrentUp();
    return true;
  }

  function removeCurrentUpFromWhitelist() {
    if (!state.currentUpMid) {
      return false;
    }
    const target = normalizeMid(state.currentUpMid);
    const nextList = state.upWhitelist.filter((item) => normalizeMid(item.mid) !== target);
    saveRuntimeConfig({ upWhitelist: nextList });
    refreshCurrentUp();
    return true;
  }

  function getTodayLimitSec() {
    const cfg = loadConfig({ includeWhitelist: false });
    const day = new Date().getDay();
    const limitMin = day === 0 || day === 6 ? cfg.weekendLimitMin : cfg.weekdayLimitMin;
    return Math.max(0, limitMin * 60);
  }

  function loadTodayWatchedSec() {
    const key = getDayKey();
    state.dayKey = key;
    const sec = Number(gmGet(key, 0));
    state.watchedSec = Number.isFinite(sec) && sec > 0 ? Math.floor(sec) : 0;
    state.pendingPersistSec = 0;
    state.msRemainder = 0;
    state.lastTickMs = Date.now();
  }

  function persistWatchedSec(force = false) {
    if (!force && state.pendingPersistSec < DEFAULTS.persistIntervalSec) {
      return;
    }
    const key = getDayKey();
    if (key !== state.dayKey) {
      state.dayKey = key;
      state.watchedSec = Number(gmGet(key, 0)) || 0;
      state.pendingPersistSec = 0;
      state.msRemainder = 0;
    }
    gmSet(state.dayKey, Math.max(0, Math.floor(state.watchedSec)));
    state.pendingPersistSec = 0;
  }

  function ensureCurrentDay() {
    const key = getDayKey();
    if (key === state.dayKey) {
      return;
    }
    persistWatchedSec(true);
    state.dayKey = key;
    state.watchedSec = Number(gmGet(key, 0)) || 0;
    state.pendingPersistSec = 0;
    state.msRemainder = 0;
    state.lastTickMs = Date.now();
    updateRemainingIndicator();
    refreshBlockedState();
  }

  function getRemainingSec() {
    return Math.max(0, getTodayLimitSec() - state.watchedSec);
  }

  function formatSec(sec) {
    const s = Math.max(0, Math.floor(sec));
    const h = Math.floor(s / 3600);
    const m = Math.floor((s % 3600) / 60);
    const ss = s % 60;
    if (h > 0) {
      return `${h}:${String(m).padStart(2, "0")}:${String(ss).padStart(2, "0")}`;
    }
    return `${m}:${String(ss).padStart(2, "0")}`;
  }

  function escapeHtml(input) {
    return String(input || "")
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;")
      .replace(/'/g, "&#39;");
  }

  function isVideoPage() {
    return /^https:\/\/www\.bilibili\.com\/video\//.test(location.href);
  }

  function isVideoActuallyPlaying(video) {
    if (!video) {
      return false;
    }
    return !video.paused && !video.ended && video.readyState > 2;
  }

  function ensureStyle() {
    if (document.getElementById(IDS.style)) {
      return;
    }
    const style = document.createElement("style");
    style.id = IDS.style;
    style.textContent = `
#${IDS.indicator} {
  position: fixed;
  top: 80px;
  left: 20px;
  z-index: 1001;
  display: inline-flex;
  align-items: center;
  gap: 6px;
  padding: 4px 8px;
  border-radius: 8px;
  background: rgba(0, 0, 0, 0.04);
  color: #61666d;
  font-size: 13px;
  line-height: 1;
  white-space: nowrap;
  flex-shrink: 0;
}

#${IDS.indicatorText} {
  color: inherit;
}

#${IDS.settingsBtn} {
  border: none;
  background: transparent;
  color: #9499a0;
  cursor: pointer;
  font-size: 14px;
  line-height: 1;
  padding: 0;
}

#${IDS.settingsBtn}:hover {
  color: #00aeec;
}

#${IDS.modalMask} {
  position: fixed;
  inset: 0;
  z-index: 100000;
  background: rgba(0, 0, 0, 0.4);
  display: flex;
  align-items: center;
  justify-content: center;
}

.bili-limiter-modal {
  width: min(420px, calc(100vw - 24px));
  background: #fff;
  border-radius: 12px;
  box-shadow: 0 20px 60px rgba(0, 0, 0, 0.25);
  padding: 18px;
  color: #18191c;
  font-size: 14px;
}

.bili-limiter-modal h3 {
  margin: 0 0 14px;
  font-size: 18px;
  line-height: 1.3;
}

.bili-limiter-row {
  display: grid;
  grid-template-columns: 1fr 110px;
  align-items: center;
  gap: 10px;
  margin-bottom: 10px;
}

.bili-limiter-row input {
  width: 100%;
  box-sizing: border-box;
  border: 1px solid #dcdfe5;
  border-radius: 8px;
  padding: 8px 10px;
  font-size: 14px;
  outline: none;
}

.bili-limiter-row input[type="checkbox"] {
  width: auto;
  justify-self: start;
  transform: scale(1.1);
  accent-color: #00aeec;
}

.bili-limiter-row input:focus {
  border-color: #00aeec;
}

.bili-limiter-hint {
  margin-top: 4px;
  color: #61666d;
  font-size: 12px;
}

.bili-limiter-section {
  margin-top: 12px;
  padding: 10px;
  border: 1px solid #e8eaef;
  border-radius: 8px;
  background: #fafbfc;
}

.bili-limiter-section-title {
  margin: 0 0 8px;
  font-size: 13px;
  color: #18191c;
  font-weight: 600;
}

.bili-limiter-current-up {
  font-size: 12px;
  color: #61666d;
  margin-bottom: 8px;
  word-break: break-all;
}

.bili-limiter-small-btn {
  border: 1px solid #dcdfe5;
  background: #fff;
  color: #18191c;
  border-radius: 6px;
  padding: 5px 10px;
  font-size: 12px;
  cursor: pointer;
}

.bili-limiter-small-btn.primary {
  border-color: #00aeec;
  background: #00aeec;
  color: #fff;
}

.bili-limiter-whitelist-list {
  margin-top: 8px;
  max-height: 150px;
  overflow: auto;
  border-top: 1px dashed #e3e5e9;
  padding-top: 8px;
}

.bili-limiter-whitelist-item {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  margin-bottom: 6px;
  font-size: 12px;
}

.bili-limiter-whitelist-item .meta {
  color: #61666d;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.bili-limiter-actions {
  margin-top: 16px;
  display: flex;
  justify-content: flex-end;
  gap: 10px;
}

.bili-limiter-btn {
  border: 1px solid #dcdfe5;
  background: #fff;
  color: #18191c;
  border-radius: 8px;
  padding: 7px 14px;
  font-size: 14px;
  cursor: pointer;
}

.bili-limiter-btn.primary {
  border-color: #00aeec;
  background: #00aeec;
  color: #fff;
}

#${IDS.overlay} {
  position: absolute;
  inset: 0;
  z-index: 10000;
  background: rgba(0, 0, 0, 0.84);
  color: #fff;
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  text-align: center;
  pointer-events: all;
  user-select: none;
}

#${IDS.overlay} .main {
  font-size: 24px;
  font-weight: 700;
  line-height: 1.5;
}

#${IDS.overlay} .sub {
  margin-top: 10px;
  color: #d1d5db;
  font-size: 16px;
  line-height: 1.6;
}

`;
    document.head.appendChild(style);
  }

  function positionIndicator() {
    const indicator = document.getElementById(IDS.indicator);
    if (!indicator) {
      return;
    }

    const playerWrap = getPlayerWrap();
    if (!playerWrap) {
      indicator.style.display = "none";
      return;
    }

    const playerRect = playerWrap.getBoundingClientRect();
    if (!playerRect || playerRect.width <= 0 || playerRect.height <= 0) {
      indicator.style.display = "none";
      return;
    }

    indicator.style.display = "inline-flex";

    const indicatorRect = indicator.getBoundingClientRect();
    const width = Math.max(80, indicatorRect.width || 96);
    const height = Math.max(20, indicatorRect.height || 22);

    let left = playerRect.right - width;
    let top = playerRect.top - height - 8;

    left = Math.max(8, Math.min(left, window.innerWidth - width - 8));
    top = Math.max(66, Math.min(top, window.innerHeight - height - 8));

    indicator.style.left = `${Math.round(left)}px`;
    indicator.style.top = `${Math.round(top)}px`;
  }

  function setupPositionSync() {
    if (state.positionTimer) {
      clearInterval(state.positionTimer);
      state.positionTimer = null;
    }

    const sync = () => {
      if (!isVideoPage()) {
        return;
      }
      positionIndicator();
    };

    if (state.positionSyncHandler) {
      window.removeEventListener("resize", state.positionSyncHandler);
      window.removeEventListener("scroll", state.positionSyncHandler);
    }
    state.positionSyncHandler = sync;
    window.addEventListener("resize", sync, { passive: true });
    window.addEventListener("scroll", sync, { passive: true });
    state.positionTimer = setInterval(sync, 1000);
    sync();
  }

  function injectIndicator() {
    ensureStyle();
    let indicator = document.getElementById(IDS.indicator);
    if (!indicator) {
      indicator = document.createElement("div");
      indicator.id = IDS.indicator;

      const text = document.createElement("span");
      text.id = IDS.indicatorText;
      indicator.appendChild(text);

      const btn = document.createElement("button");
      btn.id = IDS.settingsBtn;
      btn.type = "button";
      btn.title = "配置观看时长";
      btn.textContent = "⚙";
      btn.addEventListener("click", showConfigModal);
      indicator.appendChild(btn);
      log("injectIndicator: created");
    }

    if (indicator.parentElement !== document.body) {
      document.body.appendChild(indicator);
      log("injectIndicator: appended to body");
    }

    updateRemainingIndicator();
    positionIndicator();
    return true;
  }

  function updateRemainingIndicator() {
    const text = document.getElementById(IDS.indicatorText);
    const indicator = document.getElementById(IDS.indicator);
    if (!text || !indicator) {
      return;
    }

    if (state.isCurrentVideoWhitelisted) {
      text.textContent = "白名单视频 不计时";
      indicator.style.color = "#00aeec";
      indicator.style.background = "rgba(0,174,236,0.12)";
      return;
    }

    const remaining = getRemainingSec();
    text.textContent = `剩余 ${formatSec(remaining)}`;

    if (remaining <= 0) {
      indicator.style.color = "#f56c6c";
      indicator.style.background = "rgba(245,108,108,0.14)";
    } else if (remaining <= 300) {
      indicator.style.color = "#e6a23c";
      indicator.style.background = "rgba(230,162,60,0.14)";
    } else {
      indicator.style.color = "#61666d";
      indicator.style.background = "rgba(0,0,0,0.04)";
    }
  }

  function showConfigModal() {
    ensureStyle();
    if (document.getElementById(IDS.modalMask)) {
      return;
    }

    const cfg = loadRuntimeConfig();
    refreshCurrentUp();

    const currentUpLabel = state.currentUpMid
      ? `${state.currentUpName || "未命名UP"} (UID: ${state.currentUpMid})`
      : "未识别到当前视频UP";

    const currentUpActionText = state.currentUpMid
      ? state.isCurrentVideoWhitelisted
        ? "移出当前UP"
        : "加入当前UP"
      : "当前页不可用";

    const whitelistListHtml = state.upWhitelist.length
      ? state.upWhitelist
          .map((item) => {
            const mid = normalizeMid(item.mid);
            const name = item.name ? item.name : "未命名UP";
            return `<div class="bili-limiter-whitelist-item" data-mid="${escapeHtml(mid)}"><span class="meta">${escapeHtml(
              name
            )} (UID: ${escapeHtml(mid)})</span><button type="button" class="bili-limiter-small-btn" data-remove-mid="${escapeHtml(
              mid
            )}">删除</button></div>`;
          })
          .join("")
      : '<div class="bili-limiter-current-up">白名单为空</div>';

    const mask = document.createElement("div");
    mask.id = IDS.modalMask;

    const modal = document.createElement("div");
    modal.className = "bili-limiter-modal";
    modal.addEventListener("click", (e) => e.stopPropagation());

    modal.innerHTML = `
      <h3>观看时长设置</h3>
      <div class="bili-limiter-row">
        <label for="bili-limiter-weekday">周一到周五（分钟/天）</label>
        <input id="bili-limiter-weekday" type="number" min="1" max="1440" value="${cfg.weekdayLimitMin}">
      </div>
      <div class="bili-limiter-row">
        <label for="bili-limiter-weekend">周六周日（分钟/天）</label>
        <input id="bili-limiter-weekend" type="number" min="1" max="1440" value="${cfg.weekendLimitMin}">
      </div>
      <div class="bili-limiter-row">
        <label for="bili-limiter-debug">调试日志开关</label>
        <input id="bili-limiter-debug" type="checkbox" ${cfg.debugEnabled ? "checked" : ""}>
      </div>
      <div class="bili-limiter-section">
        <p class="bili-limiter-section-title">UP 白名单（白名单视频不计时且不拦截）</p>
        <div class="bili-limiter-current-up">当前视频UP：${escapeHtml(currentUpLabel)}</div>
        <button type="button" class="bili-limiter-small-btn ${state.isCurrentVideoWhitelisted ? "" : "primary"}" id="bili-limiter-current-up-btn" ${
          state.currentUpMid ? "" : "disabled"
        }>${escapeHtml(currentUpActionText)}</button>
        <div class="bili-limiter-whitelist-list" id="bili-limiter-whitelist-list">${whitelistListHtml}</div>
      </div>
      <div class="bili-limiter-hint">当前已观看：${formatSec(state.watchedSec)}，当日剩余：${formatSec(getRemainingSec())}</div>
      <div class="bili-limiter-actions">
        <button class="bili-limiter-btn" id="bili-limiter-cancel" type="button">取消</button>
        <button class="bili-limiter-btn primary" id="bili-limiter-save" type="button">保存</button>
      </div>
    `;

    const close = () => {
      document.removeEventListener("keydown", onEsc, true);
      mask.remove();
    };

    const onEsc = (e) => {
      if (e.key === "Escape") {
        close();
      }
    };

    const rerenderModal = () => {
      close();
      showConfigModal();
    };

    mask.addEventListener("click", close);
    document.addEventListener("keydown", onEsc, true);

    const currentUpBtn = modal.querySelector("#bili-limiter-current-up-btn");
    if (currentUpBtn) {
      currentUpBtn.addEventListener("click", () => {
        if (!state.currentUpMid) {
          return;
        }
        if (state.isCurrentVideoWhitelisted) {
          removeCurrentUpFromWhitelist();
        } else {
          addCurrentUpToWhitelist();
        }
        updateRemainingIndicator();
        refreshBlockedState();
        rerenderModal();
      });
    }

    modal.querySelectorAll("[data-remove-mid]").forEach((btn) => {
      btn.addEventListener("click", () => {
        const removeMid = normalizeMid(btn.getAttribute("data-remove-mid"));
        if (!removeMid) {
          return;
        }
        saveRuntimeConfig({
          upWhitelist: state.upWhitelist.filter((item) => normalizeMid(item.mid) !== removeMid),
        });
        refreshCurrentUp();
        updateRemainingIndicator();
        refreshBlockedState();
        rerenderModal();
      });
    });

    modal.querySelector("#bili-limiter-cancel").addEventListener("click", close);
    modal.querySelector("#bili-limiter-save").addEventListener("click", () => {
      const weekdayInput = modal.querySelector("#bili-limiter-weekday");
      const weekendInput = modal.querySelector("#bili-limiter-weekend");
      const debugInput = modal.querySelector("#bili-limiter-debug");

      const weekday = Number(weekdayInput.value);
      const weekend = Number(weekendInput.value);

      if (!Number.isFinite(weekday) || weekday <= 0 || !Number.isFinite(weekend) || weekend <= 0) {
        alert("请输入大于 0 的分钟数");
        return;
      }

      saveRuntimeConfig({
        weekdayLimitMin: Math.min(1440, Math.floor(weekday)),
        weekendLimitMin: Math.min(1440, Math.floor(weekend)),
        debugEnabled: debugInput.checked,
        upWhitelist: state.upWhitelist,
      });

      updateRemainingIndicator();
      refreshBlockedState();
      close();
    });

    mask.appendChild(modal);
    document.body.appendChild(mask);
  }

  function getPlayerWrap() {
    return document.getElementById("playerWrap") || document.querySelector(".player-wrap");
  }

  function showExhaustedOverlay() {
    const wrap = getPlayerWrap();
    if (!wrap) {
      return;
    }
    if (document.getElementById(IDS.overlay)) {
      return;
    }
    const computed = getComputedStyle(wrap).position;
    if (computed === "static") {
      wrap.style.position = "relative";
    }

    const overlay = document.createElement("div");
    overlay.id = IDS.overlay;
    overlay.innerHTML = "<div class=\"main\">今日观看时长已耗尽</div><div class=\"sub\">请专注于自己应该做的事情</div>";
    wrap.appendChild(overlay);
  }

  function hideExhaustedOverlay() {
    const overlay = document.getElementById(IDS.overlay);
    if (overlay) {
      overlay.remove();
    }
  }

  function blockPlayback(video) {
    if (!video) {
      return;
    }
    try {
      video.pause();
    } catch (_) {
      // ignore
    }
    if (!video.__biliLimiterOriginalPlay) {
      video.__biliLimiterOriginalPlay = video.play;
      video.play = function () {
        return Promise.resolve();
      };
    }
  }

  function unblockPlayback(video) {
    if (!video) {
      return;
    }
    if (video.__biliLimiterOriginalPlay) {
      video.play = video.__biliLimiterOriginalPlay;
      delete video.__biliLimiterOriginalPlay;
    }
  }

  function onBlockedKeydown(e) {
    if (!state.blocked) {
      return;
    }
    const key = e.key.toLowerCase();
    if (key === " " || key === "spacebar" || key === "enter" || key === "k") {
      e.preventDefault();
      e.stopPropagation();
      e.stopImmediatePropagation();
    }
  }

  function attachBlockedGuards() {
    if (!state.keydownHandlerAttached) {
      document.addEventListener("keydown", onBlockedKeydown, true);
      state.keydownHandlerAttached = true;
    }
  }

  function detachBlockedGuards() {
    if (state.keydownHandlerAttached) {
      document.removeEventListener("keydown", onBlockedKeydown, true);
      state.keydownHandlerAttached = false;
    }
  }

  function refreshBlockedState() {
    const shouldBlock = !state.isCurrentVideoWhitelisted && getRemainingSec() <= 0;
    state.blocked = shouldBlock;
    if (shouldBlock) {
      if (state.video) {
        blockPlayback(state.video);
      }
      attachBlockedGuards();
      showExhaustedOverlay();
    } else {
      if (state.video) {
        unblockPlayback(state.video);
      }
      detachBlockedGuards();
      hideExhaustedOverlay();
    }
  }

  function bindVideo(video) {
    if (!video || state.video === video) {
      return;
    }
    state.video = video;

    const setPlaying = () => {
      state.playing = isVideoActuallyPlaying(video);
      state.lastTickMs = Date.now();
    };

    video.addEventListener("play", setPlaying, true);
    video.addEventListener("playing", setPlaying, true);
    video.addEventListener("pause", setPlaying, true);
    video.addEventListener("ended", setPlaying, true);
    video.addEventListener("waiting", setPlaying, true);
    video.addEventListener("stalled", setPlaying, true);
    video.addEventListener("seeking", setPlaying, true);

    video.addEventListener(
      "play",
      () => {
        if (state.blocked) {
          try {
            video.pause();
          } catch (_) {
            // ignore
          }
        }
      },
      true
    );

    state.playing = isVideoActuallyPlaying(video);
    state.lastTickMs = Date.now();
    refreshBlockedState();
  }

  function watchVideoElement() {
    const existing = document.querySelector("#bilibili-player video, .bpx-player-container video");
    if (existing) {
      bindVideo(existing);
    }

    if (state.observer) {
      state.observer.disconnect();
    }

    const root = document.getElementById("bilibili-player") || document.body;
    state.observer = new MutationObserver(() => {
      const video = document.querySelector("#bilibili-player video, .bpx-player-container video");
      if (video) {
        bindVideo(video);
        if (state.blocked) {
          showExhaustedOverlay();
          blockPlayback(video);
        }
      }
    });
    state.observer.observe(root, { childList: true, subtree: true });
  }

  function startTicking() {
    if (state.tickTimer) {
      clearInterval(state.tickTimer);
    }

    state.tickTimer = setInterval(() => {
      if (!isVideoPage()) {
        return;
      }

      ensureCurrentDay();
      refreshCurrentUp();
      updateRemainingIndicator();
      refreshBlockedState();

      if (state.isCurrentVideoWhitelisted) {
        state.lastTickMs = Date.now();
        return;
      }

      if (state.blocked) {
        if (state.video) {
          try {
            state.video.pause();
          } catch (_) {
            // ignore
          }
        }
        state.lastTickMs = Date.now();
        return;
      }

      const now = Date.now();
      let deltaMs = now - state.lastTickMs;
      if (deltaMs < 0) {
        deltaMs = 0;
      }
      if (deltaMs > 5000) {
        deltaMs = 1000;
      }

      if (state.video && state.playing && isVideoActuallyPlaying(state.video)) {
        state.msRemainder += deltaMs;
        let addSec = 0;
        while (state.msRemainder >= 1000) {
          state.msRemainder -= 1000;
          addSec += 1;
        }
        if (addSec > 0) {
          state.watchedSec += addSec;
          state.pendingPersistSec += addSec;
          updateRemainingIndicator();
          if (getRemainingSec() <= 0) {
            refreshBlockedState();
          }
          persistWatchedSec(false);
        }
      }

      state.lastTickMs = now;
    }, 1000);
  }

  function cleanupForRouteChange() {
    if (state.observer) {
      state.observer.disconnect();
      state.observer = null;
    }
    if (state.positionTimer) {
      clearInterval(state.positionTimer);
      state.positionTimer = null;
    }
    if (state.positionSyncHandler) {
      window.removeEventListener("resize", state.positionSyncHandler);
      window.removeEventListener("scroll", state.positionSyncHandler);
      state.positionSyncHandler = null;
    }
    state.video = null;
    state.playing = false;
    hideExhaustedOverlay();
    const modal = document.getElementById(IDS.modalMask);
    if (modal) {
      modal.remove();
    }
  }

  function initIndicatorWithRetry(maxTry = 30) {
    let n = 0;
    const timer = setInterval(() => {
      n += 1;
      if (injectIndicator() || n >= maxTry) {
        clearInterval(timer);
      }
    }, 300);
  }

  function initPage() {
    if (!isVideoPage()) {
      cleanupForRouteChange();
      return;
    }
    ensureStyle();
    loadRuntimeConfig();
    refreshCurrentUp();
    loadTodayWatchedSec();
    injectIndicator();
    initIndicatorWithRetry();
    setupPositionSync();
    watchVideoElement();
    refreshBlockedState();
    log("initPage:done", { indicatorRect: rectOf(document.getElementById(IDS.indicator)) });
  }

  function hookSpaNavigation() {
    const emit = () => {
      window.dispatchEvent(new Event("biliLimiter:urlchange"));
    };

    const origPushState = history.pushState;
    const origReplaceState = history.replaceState;

    if (!history.__biliLimiterHooked) {
      history.pushState = function () {
        const ret = origPushState.apply(this, arguments);
        emit();
        return ret;
      };
      history.replaceState = function () {
        const ret = origReplaceState.apply(this, arguments);
        emit();
        return ret;
      };
      history.__biliLimiterHooked = true;
    }

    window.addEventListener("popstate", emit);
    window.addEventListener("biliLimiter:urlchange", () => {
      if (state.routeTimer) {
        clearTimeout(state.routeTimer);
      }
      state.routeTimer = setTimeout(() => {
        cleanupForRouteChange();
        initPage();
      }, 250);
    });
  }

  function registerMenu() {
    if (typeof GM_registerMenuCommand === "function") {
      GM_registerMenuCommand("Bilibili 限时器设置", showConfigModal);
    }
  }

  function bindLifecycle() {
    window.addEventListener("beforeunload", () => persistWatchedSec(true));
    document.addEventListener("visibilitychange", () => {
      if (document.visibilityState === "hidden") {
        persistWatchedSec(true);
      }
    });
  }

  function main() {
    loadRuntimeConfig();
    log("main:start", { build: SCRIPT_BUILD, href: location.href, userAgent: navigator.userAgent });
    registerMenu();
    bindLifecycle();
    hookSpaNavigation();
    initPage();
    startTicking();
  }

  main();
})();
