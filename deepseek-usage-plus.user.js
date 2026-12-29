// ==UserScript==
// @name         DeepSeek Usage+ — 官方API用量页增强仪表盘
// @namespace    https://platform.deepseek.com/
// @version      2.0.3
// @description  DeepSeek 官方用量页仅展示基础数字，本脚本扩展为完整仪表盘：费用细分、Token 构成、交互图表、模型明细。数据跟随官方页面的时间维度（近7天/近30天/本月/上月/自定义）。Turns the bare-bones official page into a full analytics dashboard.
// @author       miaoa88
// @match        https://platform.deepseek.com/*
// @run-at       document-idle
// @grant        none
// @require      https://cdn.jsdelivr.net/npm/echarts@5.6.0/dist/echarts.min.js
// @license      MIT
// @supportURL   https://github.com/qq-24/dsapi-usage-plus
// @updateURL    https://raw.githubusercontent.com/qq-24/dsapi-usage-plus/main/deepseek-usage-plus.user.js
// ==/UserScript==

(function () {
  "use strict";

  const PANEL_ID = "dsapi-plus-panel";
  const STYLE_ID = "dsapi-plus-style";
  const AUTO_REFRESH_SECONDS = 300;
  const TOKEN_TYPES = {
    request: "REQUEST",
    response: "RESPONSE_TOKEN",
    promptMiss: "PROMPT_CACHE_MISS_TOKEN",
    promptHit: "PROMPT_CACHE_HIT_TOKEN",
  };
  const RANGE_PRESET_KEYS = {
    "今天": "today",
    "昨天": "yesterday",
    "近 7 天": "last7Days",
    "近 30 天": "last30Days",
    "本月": "thisMonth",
    "上月": "lastMonth",
    "自定义": "custom",
    "Today": "today",
    "Yesterday": "yesterday",
    "Last 7 days": "last7Days",
    "Last 30 days": "last30Days",
    "This month": "thisMonth",
    "Last month": "lastMonth",
    "Custom": "custom",
  };

  let directFetch = null;

  const state = {
    selectedPeriod: "",
    observer: null,
    refreshTimer: 0,
    mutationTimer: 0,
    routeTimer: 0,
    requestId: 0,
    tokenSource: "none",
    abortController: null,
    charts: [],
    chartResizeObserver: null,
    lastPanelData: null,
    booted: false,
    historyHooked: false,
    tooltipActive: false,
    tooltipKeeperTimer: 0,
    tooltipKeeperChart: null,
    tooltipKeeperPoint: null,
    pendingThemeUpdate: false,
    pendingPanelData: null,
    autoRefreshTimer: 0,
    autoRefreshCountdown: 0,
    autoRefreshStarted: false,
    autoRefreshAt: 0,
    monthlyBudget: Number(localStorage.getItem("dsapi-plus-monthly-budget") || 0),
    rangeStart: null,
    rangeEnd: null,
    rangeTzSec: 0,
    fetchHooked: false,
    pollTimer: 0,
    loadingSince: 0,
    officialAmount: null,
    officialCost: null,
    officialAmountStart: 0,
    officialAmountEnd: 0,
    officialAmountTz: 0,
    officialCostStart: 0,
    officialCostEnd: 0,
    officialCostTz: 0,
    rangeDataCache: new Map(),
  };

  function getMonthInfo() {
    const now = new Date();
    const year = now.getUTCFullYear();
    const month = now.getUTCMonth() + 1;
    const daysInMonth = new Date(year, month, 0).getDate();
    const daysElapsed = Math.min(now.getUTCDate(), daysInMonth);
    const label = `${year}年${month}月`;
    return { year, month, daysInMonth, daysElapsed, label };
  }

  function debugLog(...args) {
    try {
      if (window.__dsapiPlusDebug === true) console.log("[DSAPI+]", ...args);
    } catch (error) { /* 忽略 */ }
  }

  function utcFormatDate(date) {
    const y = date.getUTCFullYear();
    const m = String(date.getUTCMonth() + 1).padStart(2, "0");
    const d = String(date.getUTCDate()).padStart(2, "0");
    return `${y}-${m}-${d}`;
  }

  function dateStrToSec(dateStr) {
    const [y, m, d] = String(dateStr).split("-").map(Number);
    return Date.UTC(y, m - 1, d) / 1000;
  }

  function secToDate(sec) {
    return new Date(Number(sec) * 1000).toISOString().slice(0, 10);
  }

  function getTodayStartSec(now = new Date()) {
    return Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()) / 1000;
  }

  // 官方页面预设时间段 → {startSec, endSec, tzSec}（与官方前端 hF/hj/hH 逻辑一致，UTC 天边界）
  function computeRangeFromPreset(preset) {
    const now = new Date();
    const base = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));
    const dayOffset = (days) => new Date(Date.UTC(base.getUTCFullYear(), base.getUTCMonth(), base.getUTCDate() - days));
    const fmt = utcFormatDate;
    let startDate;
    let endDate;
    switch (preset) {
      case "last7Days":
        startDate = fmt(dayOffset(6));
        endDate = fmt(base);
        break;
      case "thisMonth":
        startDate = fmt(new Date(Date.UTC(base.getUTCFullYear(), base.getUTCMonth(), 1)));
        endDate = fmt(base);
        break;
      case "lastMonth":
        startDate = fmt(new Date(Date.UTC(base.getUTCFullYear(), base.getUTCMonth() - 1, 1)));
        endDate = fmt(new Date(Date.UTC(base.getUTCFullYear(), base.getUTCMonth(), 0)));
        break;
      case "today":
        startDate = fmt(base);
        endDate = fmt(base);
        break;
      case "yesterday":
        startDate = fmt(dayOffset(1));
        endDate = fmt(dayOffset(1));
        break;
      case "last30Days":
      default:
        startDate = fmt(dayOffset(29));
        endDate = fmt(base);
    }
    return { startSec: dateStrToSec(startDate), endSec: dateStrToSec(endDate) + 86400, tzSec: 0 };
  }

  // 当前查询的时间范围：优先用官方页面实际请求的参数，否则按官方默认「近30天」
  function getRangeSec() {
    if (state.rangeStart && state.rangeEnd) {
      return { startSec: state.rangeStart, endSec: state.rangeEnd, tzSec: state.rangeTzSec || 0 };
    }
    return computeRangeFromPreset("last30Days");
  }

  function getRangeLabel() {
    const { startSec, endSec } = getRangeSec();
    return `${secToDate(startSec)} ~ ${secToDate(endSec - 1)}`;
  }

  function getRangeDataCache(start, end, tz) {
    return state.rangeDataCache.get(`${start}:${end}:${tz || 0}`) || null;
  }

  function updateRangeDataCache(type, start, end, tz, data, source) {
    const key = `${start}:${end}:${tz || 0}`;
    const cached = state.rangeDataCache.get(key) || {};
    cached[type] = data;
    if (!cached.source) cached.source = source;
    else if (cached.source !== source) cached.source = "mixed";
    state.rangeDataCache.set(key, cached);
    if (state.rangeDataCache.size > 20) {
      state.rangeDataCache.delete(state.rangeDataCache.keys().next().value);
    }
  }

  // 拦截官方页面的 usage 请求，跟随官方选中的时间段（含自定义日期）
  function installFetchHook() {
    if (state.fetchHooked) return;
    state.fetchHooked = true;
    const originalFetch = window.fetch.bind(window);
    // 插件自己的请求必须绕过下面的范围拦截，否则“上月”补查今日费用时会被误判为官方切换到了今天。
    directFetch = originalFetch;

    const tryParseRangeUrl = (url) => {
      const matched = String(url || "").match(/\/api\/v0\/usage\/by_api_key\/(?:amount|cost)\?([^#]*)/);
      if (!matched) return;
      try {
        const params = new URLSearchParams(matched[1]);
        const start = Number(params.get("start"));
        const end = Number(params.get("end"));
        if (Number.isFinite(start) && Number.isFinite(end) && start > 0 && end > start) {
          const tz = Number(params.get("tz"));
          const tzSec = Number.isFinite(tz) ? tz : 0;
          const changed = state.rangeStart !== start || state.rangeEnd !== end || state.rangeTzSec !== tzSec;
          state.rangeStart = start;
          state.rangeEnd = end;
          state.rangeTzSec = tzSec;
          debugLog("URL 拦截到官方请求", { url, start, end, tzSec, changed });
          if (changed) {
            const panel = document.getElementById(PANEL_ID);
            if (panel) scheduleRefresh(false, true);
          }
        }
      } catch (error) { /* URL 解析失败忽略 */ }
    };

    window.fetch = (input, init) => {
      let url = "";
      if (typeof input === "string") url = input;
      else if (input instanceof URL) url = input.href;
      else if (input && input.url) url = input.url;
      tryParseRangeUrl(url);
      return originalFetch(input, init);
    };

    // 官方 http 库底层是 XMLHttpRequest（axios XHR adapter），也要拦截；
    // 同时缓存官方响应体，切回 SWR 已缓存且不再发请求的时段时可直接复用。
    if (window.XMLHttpRequest) {
      const originalOpen = XMLHttpRequest.prototype.open;
      const originalSend = XMLHttpRequest.prototype.send;
      XMLHttpRequest.prototype.open = function (method, url) {
        this.__dsapiPlusUrl = String(url || "");
        tryParseRangeUrl(this.__dsapiPlusUrl);
        return originalOpen.apply(this, arguments);
      };
      XMLHttpRequest.prototype.send = function (...args) {
        const xhr = this;
        const url = xhr.__dsapiPlusUrl || "";
        const isUsageRequest = url.includes("/api/v0/usage/by_api_key/amount") || url.includes("/api/v0/usage/by_api_key/cost");
        if (isUsageRequest) {
          xhr.addEventListener("loadend", () => {
            try {
              const responseText = xhr.responseText;
              if (!responseText) return;
              const json = JSON.parse(responseText);
              const data = json && json.data && json.data.biz_data;
              if (!data) return;
              const matched = String(xhr.responseURL || url).match(/\/api\/v0\/usage\/by_api_key\/(?:amount|cost)\?([^#]*)/);
              if (!matched) return;
              const params = new URLSearchParams(matched[1]);
              const start = Number(params.get("start"));
              const end = Number(params.get("end"));
              const tz = Number(params.get("tz"));
              const tzSec = Number.isFinite(tz) ? tz : 0;
              if (!Number.isFinite(start) || !Number.isFinite(end)) return;
              if (url.includes("/by_api_key/amount")) {
                state.officialAmount = data;
                state.officialAmountStart = start;
                state.officialAmountEnd = end;
                state.officialAmountTz = tzSec;
                updateRangeDataCache("amount", start, end, tzSec, data, "official");
              } else {
                state.officialCost = data;
                state.officialCostStart = start;
                state.officialCostEnd = end;
                state.officialCostTz = tzSec;
                updateRangeDataCache("cost", start, end, tzSec, data, "official");
              }
              debugLog("捕获官方响应", { type: url.includes("/by_api_key/amount") ? "amount" : "cost", start, end });
              const panel = document.getElementById(PANEL_ID);
              const cached = getRangeDataCache(start, end, tzSec);
              const isCurrentRange = state.rangeStart === start && state.rangeEnd === end && state.rangeTzSec === tzSec;
              if (panel && panel.dataset.loaded !== "loading" && isCurrentRange && cached?.amount && cached?.cost) {
                scheduleRefresh(false);
              }
            } catch (error) { /* 解析失败忽略 */ }
          });
        }
        return originalSend.apply(this, args);
      };
    }

    // 脚本注入前官方页面可能已发出请求（如记住的自定义时间段），从资源记录中补抓
    if (window.performance && performance.getEntriesByType) {
      for (const entry of performance.getEntriesByType("resource")) {
        tryParseRangeUrl(entry.name);
      }
    }
  }

  // 读取官方页面时间段控件状态（官方用 SWR 缓存，切回旧时段时不发请求，必须主动读 DOM 兜底）
  function detectOfficialRangeFromDom() {
    const root = document.querySelector("main") || document.body;
    if (!root) return null;
    const hasIcon = (el) => el && (el.children.length > 0 || (el.textContent || "").trim() !== "");
    const parseDateValue = (value) => {
      const matched = String(value || "").match(/^(\d{4})\/(\d{1,2})\/(\d{1,2})$/);
      if (!matched) return null;
      return Date.UTC(Number(matched[1]), Number(matched[2]) - 1, Number(matched[3])) / 1000;
    };
    const normalizeText = (value) => String(value || "").replace(/\s+/g, " ").trim();
    const monthDay = (sec) => {
      const date = new Date(sec * 1000);
      return `${date.getUTCMonth() + 1}/${date.getUTCDate()}`;
    };
    const parseToolbarCustomRange = (value) => {
      const matched = normalizeText(value).match(/^(\d{1,2})\/(\d{1,2})\s*-\s*(\d{1,2})\/(\d{1,2})$/);
      if (!matched) return null;
      const startLabel = `${Number(matched[1])}/${Number(matched[2])}`;
      const endLabel = `${Number(matched[3])}/${Number(matched[4])}`;
      const current = getRangeSec();
      if (monthDay(current.startSec) === startLabel && monthDay(current.endSec - 86400) === endLabel) {
        return { kind: "custom", startSec: current.startSec, endSec: current.endSec, tzSec: current.tzSec };
      }
      const cacheKeys = Array.from(state.rangeDataCache.keys()).reverse();
      for (const cacheKey of cacheKeys) {
        const [startSec, endSec, tzSec] = cacheKey.split(":").map(Number);
        if (monthDay(startSec) === startLabel && monthDay(endSec - 86400) === endLabel) {
          return { kind: "custom", startSec, endSec, tzSec };
        }
      }
      const now = new Date();
      const todayStart = getTodayStartSec(now);
      for (let endYear = now.getUTCFullYear(); endYear >= now.getUTCFullYear() - 10; endYear -= 1) {
        const endSec = Date.UTC(endYear, Number(matched[3]) - 1, Number(matched[4])) / 1000;
        const crossesYear = Number(matched[1]) > Number(matched[3])
          || (Number(matched[1]) === Number(matched[3]) && Number(matched[2]) > Number(matched[4]));
        const startYear = crossesYear ? endYear - 1 : endYear;
        const startSec = Date.UTC(startYear, Number(matched[1]) - 1, Number(matched[2])) / 1000;
        const days = (endSec - startSec) / 86400 + 1;
        if (endSec <= todayStart && days >= 1 && days <= 31) {
          return { kind: "custom", startSec, endSec: endSec + 86400, tzSec: state.rangeTzSec || 0 };
        }
      }
      return null;
    };

    // 官方常驻触发器结构（bundle 的 ma 组件）：role=button，子节点为“时间维度”/分隔/当前值/箭头。
    // 弹层会在选择后立即卸载，SWR 缓存命中时也不会发请求，所以必须优先读这个常驻值。
    for (const button of Array.from(root.querySelectorAll('[role="button"]'))) {
      const kids = Array.from(button.children || []);
      const label = normalizeText(kids[0]?.textContent);
      if (label !== "时间维度" && label !== "Time") continue;
      const value = normalizeText(kids[2]?.textContent);
      const key = RANGE_PRESET_KEYS[value];
      if (key && key !== "custom") return { kind: "preset", preset: key };
      const custom = parseToolbarCustomRange(value);
      if (custom) return custom;
    }

    // 弹层打开时的兜底：div > span(文本) + span(激活时含勾选图标)
    for (const el of Array.from(root.querySelectorAll("div"))) {
      const kids = el.children;
      if (kids.length < 2) continue;
      const first = kids[0];
      if (!(first instanceof HTMLElement) || !first.textContent) continue;
      const key = RANGE_PRESET_KEYS[(first.textContent || "").trim()];
      if (!key || !hasIcon(kids[1])) continue;
      if (key === "custom") {
        const dates = Array.from(root.querySelectorAll("input"))
          .map((input) => parseDateValue(input.value))
          .filter((value) => value != null);
        if (dates.length >= 2) {
          const start = Math.min(dates[0], dates[1]);
          const end = Math.max(dates[0], dates[1]);
          return { kind: "custom", startSec: start, endSec: end + 86400 };
        }
        return null;
      }
      return { kind: "preset", preset: key };
    }
    return null;
  }

  function applyDetectedRange(detected) {
    if (!detected) return;
    let startSec;
    let endSec;
    if (detected.kind === "preset") {
      const range = computeRangeFromPreset(detected.preset);
      startSec = range.startSec;
      endSec = range.endSec;
    } else {
      startSec = detected.startSec;
      endSec = detected.endSec;
    }
    if (!Number.isFinite(startSec) || !Number.isFinite(endSec) || endSec <= startSec) return;
    const nextTzSec = Number.isFinite(detected.tzSec) ? detected.tzSec : (state.rangeTzSec || 0);
    if (state.rangeStart !== startSec || state.rangeEnd !== endSec || state.rangeTzSec !== nextTzSec) {
      state.rangeStart = startSec;
      state.rangeEnd = endSec;
      state.rangeTzSec = nextTzSec;
      debugLog("DOM 检测到时段", { detected, startSec, endSec });
      const panel = document.getElementById(PANEL_ID);
      if (panel) scheduleRefresh(false, true);
    }
  }

  function saveBudget(amount) {
    state.monthlyBudget = amount;
    try { localStorage.setItem("dsapi-plus-monthly-budget", amount); } catch (e) { /* quota */ }
  }

  function computeBudgetMetrics(monthTotalCost, todayTotalCost) {
    const { daysInMonth, daysElapsed } = getMonthInfo();
    const monthlyBudget = state.monthlyBudget || 0;
    const dailyBudget = monthlyBudget > 0 ? monthlyBudget / daysInMonth : 0;
    const avgDailyCost = daysElapsed > 0 ? monthTotalCost / daysElapsed : 0;
    const todayPct = dailyBudget > 0 ? (todayTotalCost / dailyBudget) * 100 : 0;
    const avgPct = dailyBudget > 0 ? (avgDailyCost / dailyBudget) * 100 : 0;
    const monthPct = monthlyBudget > 0 ? (monthTotalCost / monthlyBudget) * 100 : 0;
    const timePct = (daysElapsed / daysInMonth) * 100;
    return { monthlyBudget, dailyBudget, avgDailyCost, todayPct, avgPct, monthPct, timePct, daysInMonth, daysElapsed };
  }

  function gaugeColor(pct) {
    if (pct <= 80) return "#22c55e";
    if (pct <= 100) return "#f59e0b";
    return "#ef4444";
  }

  function buildBudgetRingHtml(pct, title, subtitle) {
    const color = gaugeColor(pct);
    const r = 46;
    const circumference = 2 * Math.PI * r;
    const semiCirc = circumference / 2;
    const offset = semiCirc * (1 - Math.min(pct, 100) / 100);
    const displayPct = pct > 999 ? "∞" : formatDecimal(Math.min(pct, 999), 1);
    return `
      <div class="dsapi-plus-budget-gauge">
        <svg viewBox="0 0 120 70" class="dsapi-plus-budget-ring">
          <path d="M 14 60 A 46 46 0 0 1 106 60" fill="none" stroke="var(--dsapi-plus-ring-track)" stroke-width="8" stroke-linecap="round"/>
          <path d="M 14 60 A 46 46 0 0 1 106 60" fill="none" stroke="${color}" stroke-width="8" stroke-linecap="round"
                stroke-dasharray="${semiCirc}" stroke-dashoffset="${offset}" class="dsapi-plus-budget-ring-fill"/>
          <text x="60" y="36" text-anchor="middle" fill="currentColor" font-size="20" font-weight="700" class="dsapi-plus-budget-pct">${escapeHtml(displayPct)}%</text>
        </svg>
        <div class="dsapi-plus-budget-gauge-label">${escapeHtml(title)}</div>
        <div class="dsapi-plus-budget-gauge-sub">${subtitle}</div>
      </div>
    `;
  }

  function buildBudgetSection(metrics, todayCostText, avgDailyCostFormatted, monthCostFormatted) {
    const { monthlyBudget, dailyBudget, todayPct, avgPct, monthPct, timePct, daysInMonth, daysElapsed } = metrics;
    if (!monthlyBudget) {
      return `
        <div class="dsapi-plus-budget-bar _empty">
          <div class="dsapi-plus-budget-header">
            <span class="dsapi-plus-budget-title">本月预算管理</span>
            <div class="dsapi-plus-budget-set">
              <input type="number" class="dsapi-plus-budget-input" placeholder="设置月预算 (CNY)" min="0" step="0.01">
              <button type="button" class="dsapi-plus-budget-save">保存</button>
            </div>
          </div>
          <div class="dsapi-plus-message" style="text-align:center">设置每月预算后，这里将显示预算消耗进度转盘</div>
        </div>
      `;
    }
    const paceLabel = monthPct > timePct ? "⚠ 快于时间进度" : monthPct < timePct ? "✓ 慢于时间进度" : "≈ 与时间同步";
    const todaySub = `今日 ${escapeHtml(todayCostText)} · 每日预算 ${formatCnyAmount(dailyBudget)}`;
    const monthSub = `已用 ${escapeHtml(monthCostFormatted)} / ${formatCnyAmount(monthlyBudget)} · ${paceLabel}`;
    const avgSub = `日均 ${escapeHtml(avgDailyCostFormatted)} · 每日预算 ${formatCnyAmount(dailyBudget)}`;
    return `
      <div class="dsapi-plus-budget-bar">
        <div class="dsapi-plus-budget-header">
          <span class="dsapi-plus-budget-title">本月预算管理</span>
          <span class="dsapi-plus-budget-info">月预算 ${formatCnyAmount(monthlyBudget)} · 日均 ${formatCnyAmount(dailyBudget)} · 已过 ${daysElapsed}/${daysInMonth} 天</span>
          <div class="dsapi-plus-budget-set _inline">
            <input type="number" class="dsapi-plus-budget-input" placeholder="修改预算" min="0" step="0.01">
            <button type="button" class="dsapi-plus-budget-save">更新</button>
          </div>
        </div>
        <div class="dsapi-plus-budget-gauges">
          ${buildBudgetRingHtml(monthPct, "本月消耗进度", monthSub)}
          ${buildBudgetRingHtml(todayPct, "今日消耗占比", todaySub)}
          ${buildBudgetRingHtml(avgPct, "日均消耗占比", avgSub)}
        </div>
      </div>
    `;
  }

  function isUsagePage() {
    return location.pathname === "/usage" || location.pathname.startsWith("/usage/");
  }

  function injectStyles() {
    if (document.getElementById(STYLE_ID)) return;

    const style = document.createElement("style");
    style.id = STYLE_ID;
    style.textContent = `
      .dsapi-plus-panel {
        --dsapi-plus-text: rgb(var(--ds-rgb-label-1, 2 14 54));
        --dsapi-plus-muted: rgb(var(--ds-rgb-label-2, 87 97 135));
        box-sizing: border-box;
        width: 100%;
        margin: 0 0 42px;
        padding: 0;
        border: 0;
        background: transparent;
        color: var(--dsapi-plus-text);
        font-family: inherit;
      }
      .dsapi-plus-page-wide .b7e4e307,
      .dsapi-plus-page-wide main > div {
        max-width: none !important;
      }
      .dsapi-plus-page-wide ._6660b4d {
        padding-left: clamp(20px, 3vw, 44px) !important;
        padding-right: clamp(20px, 3vw, 44px) !important;
      }
      .dsapi-plus-head,
      .dsapi-plus-summary,
      .dsapi-plus-section-head {
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: 16px;
      }
      .dsapi-plus-title {
        display: flex;
        align-items: baseline;
        gap: 10px;
        min-width: 0;
      }
      .dsapi-plus-title strong {
        font-size: 16px;
        line-height: 16px;
        font-weight: var(--ds-font-weight-strong, 600);
      }
      .dsapi-plus-subtitle {
        color: var(--dsapi-plus-muted);
        font-size: 12px;
        line-height: 18px;
      }
      .dsapi-plus-actions {
        display: flex;
        align-items: center;
        gap: 10px;
        flex-shrink: 0;
      }
      .dsapi-plus-head {
        margin-bottom: 0;
      }
      .dsapi-plus-status {
        color: var(--dsapi-plus-muted);
        font-size: 12px;
        line-height: 18px;
        white-space: nowrap;
      }
      .dsapi-plus-refresh {
        appearance: none;
        border: 0;
        border-radius: 6px;
        background: rgba(2, 14, 54, 0.05);
        color: var(--dsapi-plus-text);
        cursor: pointer;
        font: inherit;
        font-size: 12px;
        line-height: 18px;
        padding: 5px 10px;
      }
      .dsapi-plus-refresh:hover {
        background: rgba(2, 14, 54, 0.08);
      }
      .dsapi-plus-debug,
      .dsapi-plus-export {
        appearance: none;
        border: 0;
        background: transparent;
        color: var(--dsapi-plus-muted);
        cursor: pointer;
        font: inherit;
        font-size: 12px;
        line-height: 18px;
        padding: 5px 0;
      }
      .dsapi-plus-debug:hover,
      .dsapi-plus-export:hover {
        color: var(--dsapi-plus-text);
      }
      .dsapi-plus-body {
        margin-top: 21px;
      }
      .dsapi-plus-summary {
        align-items: flex-start;
        justify-content: flex-start;
        flex-wrap: wrap;
        margin-bottom: 32px;
      }
      .dsapi-plus-summary-item {
        flex: 1 1 0;
        min-width: 130px;
      }
      .dsapi-plus-summary-label {
        color: var(--dsapi-plus-muted);
        font-size: 12px;
        line-height: 18px;
      }
      .dsapi-plus-summary-value {
        margin-top: 5px;
        font-size: 16px;
        font-weight: var(--ds-font-weight-strong, 600);
        line-height: 22px;
        font-variant-numeric: tabular-nums;
        overflow-wrap: anywhere;
      }
      .dsapi-plus-summary-unit {
        color: var(--dsapi-plus-muted);
        font-size: 12px;
        font-weight: 400;
        line-height: 18px;
        margin-left: 4px;
      }
      .dsapi-plus-summary-detail {
        color: var(--dsapi-plus-muted);
        font-size: 12px;
        font-weight: 400;
        line-height: 18px;
        margin-top: 2px;
      }
      .dsapi-plus-section {
        margin-top: 18px;
      }

      /* ===== 预算管理 ===== */
      .dsapi-plus-budget-bar {
        --dsapi-plus-ring-track: rgba(2, 14, 54, 0.08);
        box-sizing: border-box;
        border: 1px solid rgba(2, 14, 54, 0.08);
        border-radius: 12px;
        padding: 20px 24px;
        margin-bottom: 28px;
        background: rgba(2, 14, 54, 0.015);
      }
      .dsapi-plus-budget-bar._empty {
        padding: 16px 24px;
      }
      .dsapi-plus-budget-header {
        display: flex;
        align-items: center;
        gap: 16px;
        flex-wrap: wrap;
        margin-bottom: 18px;
      }
      .dsapi-plus-budget-bar._empty .dsapi-plus-budget-header {
        margin-bottom: 0;
      }
      .dsapi-plus-budget-title {
        font-size: 14px;
        font-weight: 650;
        line-height: 20px;
      }
      .dsapi-plus-budget-info {
        color: var(--dsapi-plus-muted);
        font-size: 12px;
        line-height: 18px;
        font-variant-numeric: tabular-nums;
      }
      .dsapi-plus-budget-set {
        display: flex;
        align-items: center;
        gap: 8px;
        margin-left: auto;
      }
      .dsapi-plus-budget-set._inline {
        margin-left: auto;
      }
      .dsapi-plus-budget-input {
        appearance: none;
        border: 1px solid rgba(2, 14, 54, 0.14);
        border-radius: 6px;
        background: transparent;
        color: var(--dsapi-plus-text);
        font: inherit;
        font-size: 12px;
        line-height: 18px;
        padding: 5px 10px;
        width: 130px;
      }
      .dsapi-plus-budget-input::placeholder {
        color: var(--dsapi-plus-muted);
        opacity: 0.6;
      }
      .dsapi-plus-budget-save {
        appearance: none;
        border: 0;
        border-radius: 6px;
        background: #0C70F3;
        color: #fff;
        cursor: pointer;
        font: inherit;
        font-size: 12px;
        line-height: 18px;
        padding: 5px 14px;
        white-space: nowrap;
      }
      .dsapi-plus-budget-save:hover {
        background: #095BC5;
      }
      .dsapi-plus-budget-gauges {
        display: flex;
        gap: 42px;
        justify-content: center;
        flex-wrap: wrap;
      }
      .dsapi-plus-budget-gauge {
        display: flex;
        flex-direction: column;
        align-items: center;
        gap: 6px;
        min-width: 170px;
        flex: 1 1 0;
        max-width: 280px;
      }
      .dsapi-plus-budget-ring {
        width: 100%;
        max-width: 220px;
        height: auto;
      }
      .dsapi-plus-budget-ring-fill {
        transition: stroke-dashoffset 0.6s ease, stroke 0.4s ease;
      }
      .dsapi-plus-budget-pct {
        font-size: 20px;
        font-weight: 700;
      }
      .dsapi-plus-budget-gauge-label {
        font-size: 13px;
        font-weight: 600;
        line-height: 18px;
        text-align: center;
      }
      .dsapi-plus-budget-gauge-sub {
        color: var(--dsapi-plus-muted);
        font-size: 11px;
        line-height: 16px;
        text-align: center;
        font-variant-numeric: tabular-nums;
      }

      /* 深色模式 */
      body.dark .dsapi-plus-budget-bar,
      .dsapi-plus-panel._dark .dsapi-plus-budget-bar {
        --dsapi-plus-ring-track: rgba(255, 255, 255, 0.10);
        border-color: rgba(255, 255, 255, 0.08);
        background: rgba(255, 255, 255, 0.02);
      }
      body.dark .dsapi-plus-budget-input,
      .dsapi-plus-panel._dark .dsapi-plus-budget-input {
        border-color: rgba(255, 255, 255, 0.16);
      }
      body.dark .dsapi-plus-panel._light .dsapi-plus-budget-bar {
        --dsapi-plus-ring-track: rgba(2, 14, 54, 0.08);
        border-color: rgba(2, 14, 54, 0.08);
        background: rgba(2, 14, 54, 0.015);
      }
      body.dark .dsapi-plus-panel._light .dsapi-plus-budget-input {
        border-color: rgba(2, 14, 54, 0.14);
      }
      @media (prefers-color-scheme: dark) {
        .dsapi-plus-panel:not(._light) .dsapi-plus-budget-bar {
          --dsapi-plus-ring-track: rgba(255, 255, 255, 0.10);
        }
        .dsapi-plus-panel:not(._light) .dsapi-plus-budget-bar {
          border-color: rgba(255, 255, 255, 0.08);
          background: rgba(255, 255, 255, 0.02);
        }
        .dsapi-plus-panel:not(._light) .dsapi-plus-budget-input {
          border-color: rgba(255, 255, 255, 0.16);
        }
      }
      @media (prefers-color-scheme: light) {
        .dsapi-plus-panel:not(._dark) .dsapi-plus-budget-bar {
          --dsapi-plus-ring-track: rgba(2, 14, 54, 0.08);
          border-color: rgba(2, 14, 54, 0.08);
          background: rgba(2, 14, 54, 0.015);
        }
        .dsapi-plus-panel:not(._dark) .dsapi-plus-budget-input {
          border-color: rgba(2, 14, 54, 0.14);
        }
      }

      @media (max-width: 560px) {
        .dsapi-plus-budget-gauges {
          gap: 24px;
        }
        .dsapi-plus-budget-gauge {
          min-width: 130px;
        }
      }
      .dsapi-plus-section-head {
        display: flex;
        align-items: baseline;
        justify-content: flex-start;
        gap: 12px;
        margin-bottom: 10px;
      }
      .dsapi-plus-section-title {
        font-size: 14px;
        font-weight: 650;
        line-height: 20px;
      }
      .dsapi-plus-section-meta {
        color: var(--dsapi-plus-muted);
        font-size: 12px;
        line-height: 18px;
      }
      .dsapi-plus-chart-grid {
        display: grid;
        grid-template-columns: repeat(2, minmax(0, 1fr));
        gap: 42px 64px;
      }
      .dsapi-plus-chart-block {
        min-width: 0;
      }
      .dsapi-plus-chart-heading {
        display: flex;
        align-items: baseline;
        gap: 12px;
        margin-bottom: 18px;
      }
      .dsapi-plus-chart-heading-title {
        font-size: var(--ds-font-size-sp, 14px);
        line-height: var(--ds-line-height-sp, 18px);
        font-weight: 400;
      }
      .dsapi-plus-chart-heading-value {
        color: var(--dsapi-plus-muted);
        font-size: var(--ds-font-size-sp, 14px);
        line-height: var(--ds-line-height-sp, 18px);
        font-variant-numeric: tabular-nums;
        white-space: nowrap;
      }
      .dsapi-plus-chart-frame {
        height: 160px;
        position: relative;
      }
      .dsapi-plus-chart {
        width: 100%;
        height: 160px;
      }
      .dsapi-plus-table-wrap {
        overflow-x: auto;
        border: 0;
        border-radius: 0;
      }
      .dsapi-plus-table {
        width: 100%;
        min-width: 620px;
        border-collapse: collapse;
        font-size: 12px;
        line-height: 18px;
      }
      .dsapi-plus-table th,
      .dsapi-plus-table td {
        padding: 9px 10px;
        border-bottom: 1px solid rgba(2, 14, 54, 0.07);
        text-align: right;
        white-space: nowrap;
        font-variant-numeric: tabular-nums;
      }
      .dsapi-plus-table th:first-child,
      .dsapi-plus-table td:first-child {
        max-width: 230px;
        text-align: left;
        overflow: hidden;
        text-overflow: ellipsis;
      }
      .dsapi-plus-table th {
        color: var(--dsapi-plus-muted);
        background: rgba(2, 14, 54, 0.035);
        font-weight: 600;
      }
      .dsapi-plus-table tr:last-child td {
        border-bottom: 0;
      }
      .dsapi-plus-message {
        border: 1px dashed rgba(2, 14, 54, 0.14);
        border-radius: 8px;
        color: var(--dsapi-plus-muted);
        font-size: 13px;
        line-height: 20px;
        padding: 16px;
      }
      .dsapi-plus-detail-layout {
        display: grid;
        grid-template-columns: minmax(0, 1fr) minmax(300px, 28%);
        gap: 20px;
        align-items: start;
      }
      .dsapi-plus-model-donut {
        min-width: 0;
      }
      .dsapi-plus-model-donut .dsapi-plus-chart-heading {
        margin-bottom: 6px;
      }
      .dsapi-plus-model-donut .dsapi-plus-chart-frame {
        height: 136px;
      }
      .dsapi-plus-model-donut .dsapi-plus-chart {
        height: 136px;
      }
      .dsapi-plus-error {
        border-color: rgba(214, 69, 65, 0.28);
        color: rgb(170, 49, 45);
        background: rgba(214, 69, 65, 0.04);
      }
      body.dark .dsapi-plus-table th,
      body.dark .dsapi-plus-table td {
        border-bottom-color: rgba(255, 255, 255, 0.08);
      }
      body.dark .dsapi-plus-table th {
        background: rgba(255, 255, 255, 0.06);
      }
      body.dark .dsapi-plus-panel._light .dsapi-plus-table th,
      body.dark .dsapi-plus-panel._light .dsapi-plus-table td {
        border-bottom-color: rgba(2, 14, 54, 0.07);
      }
      body.dark .dsapi-plus-panel._light .dsapi-plus-table th {
        background: rgba(2, 14, 54, 0.035);
      }
      @media (max-width: 920px) {
        .dsapi-plus-chart-grid {
          grid-template-columns: 1fr;
          gap: 32px;
        }
        .dsapi-plus-detail-layout {
          grid-template-columns: 1fr;
        }
      }
      @media (max-width: 560px) {
        .dsapi-plus-head,
        .dsapi-plus-section-head {
          align-items: flex-start;
          flex-direction: column;
        }
      }

      /* ===== 深色模式适配 ===== */
      body.dark .dsapi-plus-panel,
      .dsapi-plus-panel._dark {
        --dsapi-plus-text: rgb(var(--ds-rgb-label-1, 235 235 240));
        --dsapi-plus-muted: rgb(var(--ds-rgb-label-2, 160 160 170));
      }
      /* 显式浅色：覆盖 body.dark 的深色变量 */
      body.dark .dsapi-plus-panel._light {
        --dsapi-plus-text: rgb(var(--ds-rgb-label-1, 2 14 54));
        --dsapi-plus-muted: rgb(var(--ds-rgb-label-2, 87 97 135));
      }
      @media (prefers-color-scheme: dark) {
        .dsapi-plus-panel:not(._light) {
          --dsapi-plus-text: rgb(var(--ds-rgb-label-1, 235 235 240));
          --dsapi-plus-muted: rgb(var(--ds-rgb-label-2, 160 160 170));
        }
      }
      @media (prefers-color-scheme: light) {
        .dsapi-plus-panel:not(._dark) {
          --dsapi-plus-text: rgb(var(--ds-rgb-label-1, 2 14 54));
          --dsapi-plus-muted: rgb(var(--ds-rgb-label-2, 87 97 135));
        }
      }

      body.dark .dsapi-plus-refresh,
      .dsapi-plus-panel._dark .dsapi-plus-refresh {
        background: rgba(255, 255, 255, 0.08);
      }
      body.dark .dsapi-plus-refresh:hover,
      .dsapi-plus-panel._dark .dsapi-plus-refresh:hover {
        background: rgba(255, 255, 255, 0.14);
      }
      body.dark .dsapi-plus-panel._light .dsapi-plus-refresh {
        background: rgba(2, 14, 54, 0.05);
      }
      body.dark .dsapi-plus-panel._light .dsapi-plus-refresh:hover {
        background: rgba(2, 14, 54, 0.08);
      }
      @media (prefers-color-scheme: dark) {
        .dsapi-plus-panel:not(._light) .dsapi-plus-refresh {
          background: rgba(255, 255, 255, 0.08);
        }
        .dsapi-plus-panel:not(._light) .dsapi-plus-refresh:hover {
          background: rgba(255, 255, 255, 0.14);
        }
      }
      @media (prefers-color-scheme: light) {
        .dsapi-plus-panel:not(._dark) .dsapi-plus-refresh {
          background: rgba(2, 14, 54, 0.05);
        }
        .dsapi-plus-panel:not(._dark) .dsapi-plus-refresh:hover {
          background: rgba(2, 14, 54, 0.08);
        }
      }

      body.dark .dsapi-plus-message,
      .dsapi-plus-panel._dark .dsapi-plus-message {
        border-color: rgba(255, 255, 255, 0.12);
      }
      body.dark .dsapi-plus-panel._light .dsapi-plus-message {
        border-color: rgba(2, 14, 54, 0.14);
      }
      @media (prefers-color-scheme: dark) {
        .dsapi-plus-panel:not(._light) .dsapi-plus-message {
          border-color: rgba(255, 255, 255, 0.12);
        }
      }
      @media (prefers-color-scheme: light) {
        .dsapi-plus-panel:not(._dark) .dsapi-plus-message {
          border-color: rgba(2, 14, 54, 0.14);
        }
      }

      body.dark .dsapi-plus-table th,
      body.dark .dsapi-plus-table td,
      .dsapi-plus-panel._dark .dsapi-plus-table th,
      .dsapi-plus-panel._dark .dsapi-plus-table td {
        border-bottom-color: rgba(255, 255, 255, 0.08);
      }
      body.dark .dsapi-plus-table th,
      .dsapi-plus-panel._dark .dsapi-plus-table th {
        background: rgba(255, 255, 255, 0.06);
      }
      body.dark .dsapi-plus-panel._light .dsapi-plus-table th,
      body.dark .dsapi-plus-panel._light .dsapi-plus-table td {
        border-bottom-color: rgba(2, 14, 54, 0.07);
      }
      body.dark .dsapi-plus-panel._light .dsapi-plus-table th {
        background: rgba(2, 14, 54, 0.035);
      }
      @media (prefers-color-scheme: dark) {
        .dsapi-plus-panel:not(._light) .dsapi-plus-table th,
        .dsapi-plus-panel:not(._light) .dsapi-plus-table td {
          border-bottom-color: rgba(255, 255, 255, 0.08);
        }
        .dsapi-plus-panel:not(._light) .dsapi-plus-table th {
          background: rgba(255, 255, 255, 0.06);
        }
      }
      @media (prefers-color-scheme: light) {
        .dsapi-plus-panel:not(._dark) .dsapi-plus-table th,
        .dsapi-plus-panel:not(._dark) .dsapi-plus-table td {
          border-bottom-color: rgba(2, 14, 54, 0.07);
        }
        .dsapi-plus-panel:not(._dark) .dsapi-plus-table th {
          background: rgba(2, 14, 54, 0.035);
        }
      }

      body.dark .dsapi-plus-error,
      .dsapi-plus-panel._dark .dsapi-plus-error {
        border-color: rgba(255, 100, 95, 0.28);
        color: rgb(255, 140, 135);
        background: rgba(255, 100, 95, 0.06);
      }
      body.dark .dsapi-plus-panel._light .dsapi-plus-error {
        border-color: rgba(214, 69, 65, 0.28);
        color: rgb(170, 49, 45);
        background: rgba(214, 69, 65, 0.04);
      }
      @media (prefers-color-scheme: dark) {
        .dsapi-plus-panel:not(._light) .dsapi-plus-error {
          border-color: rgba(255, 100, 95, 0.28);
          color: rgb(255, 140, 135);
          background: rgba(255, 100, 95, 0.06);
        }
      }
      @media (prefers-color-scheme: light) {
        .dsapi-plus-panel:not(._dark) .dsapi-plus-error {
          border-color: rgba(214, 69, 65, 0.28);
          color: rgb(170, 49, 45);
          background: rgba(214, 69, 65, 0.04);
        }
      }

      body.dark .dsapi-plus-debug:hover,
      body.dark .dsapi-plus-export:hover,
      .dsapi-plus-panel._dark .dsapi-plus-debug:hover,
      .dsapi-plus-panel._dark .dsapi-plus-export:hover {
        color: var(--dsapi-plus-text);
      }
      body.dark .dsapi-plus-panel._light .dsapi-plus-debug:hover,
      body.dark .dsapi-plus-panel._light .dsapi-plus-export:hover {
        color: var(--dsapi-plus-text);
      }
      @media (prefers-color-scheme: dark) {
        .dsapi-plus-panel:not(._light) .dsapi-plus-debug:hover,
        .dsapi-plus-panel:not(._light) .dsapi-plus-export:hover {
          color: var(--dsapi-plus-text);
        }
      }
      @media (prefers-color-scheme: light) {
        .dsapi-plus-panel:not(._dark) .dsapi-plus-debug:hover,
        .dsapi-plus-panel:not(._dark) .dsapi-plus-export:hover {
          color: var(--dsapi-plus-text);
        }
      }
    `;
    document.head.appendChild(style);
  }

  function isDarkMode() {
    // 网页显式深色 → 深色
    if (document.body.classList.contains("dark")) return true;
    if (document.documentElement.getAttribute("data-theme") === "dark") return true;
    // 网页显式浅色 → 浅色（优先级高于系统偏好）
    if (document.body.classList.contains("light")) return false;
    if (document.documentElement.getAttribute("data-theme") === "light") return false;
    // 网页无显式主题标记 → 用系统偏好兜底
    if (window.matchMedia && window.matchMedia("(prefers-color-scheme: dark)").matches) return true;
    return false;
  }

  function formatInteger(value) {
    const number = Number(value || 0);
    if (!Number.isFinite(number)) return "0";
    return new Intl.NumberFormat("zh-CN", { maximumFractionDigits: 0 }).format(number);
  }

  function formatDecimal(value, digits = 4) {
    const number = Number(value || 0);
    if (!Number.isFinite(number)) return "0";
    return new Intl.NumberFormat("zh-CN", {
      minimumFractionDigits: 0,
      maximumFractionDigits: digits,
    }).format(number);
  }

  function formatPercent(value) {
    const number = Number(value || 0);
    if (!Number.isFinite(number)) return "0%";
    return `${formatDecimal(number * 100, 2)}%`;
  }

  function formatMoney(item) {
    if (!item) return "0";
    const currency = item.currency || "";
    const symbol = currency === "CNY" ? "¥" : currency === "USD" ? "$" : "";
    return `${symbol}${formatDecimal(item.amount ?? item.balance ?? 0, 2)}${currency ? ` ${currency}` : ""}`;
  }

  function formatCnyAmount(value, digits = 2) {
    return `¥${formatDecimal(value, digits)} CNY`;
  }

  function escapeHtml(value) {
    return String(value ?? "")
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;")
      .replace(/'/g, "&#39;");
  }

  function getBizData(json) {
    const unwrapped = unwrapApiPayload(json);
    return parseMaybeJson(unwrapped);
  }

  function unwrapApiPayload(value) {
    let current = parseMaybeJson(value);
    const seen = new Set();

    for (let i = 0; i < 8; i += 1) {
      current = parseMaybeJson(current);
      if (!current || typeof current !== "object" || seen.has(current)) return current;
      seen.add(current);

      if (Object.prototype.hasOwnProperty.call(current, "biz_data")) {
        current = current.biz_data;
        continue;
      }
      if (Object.prototype.hasOwnProperty.call(current, "bizData")) {
        current = current.bizData;
        continue;
      }
      if (Object.prototype.hasOwnProperty.call(current, "data")) {
        const data = parseMaybeJson(current.data);
        if (data && typeof data === "object") {
          current = data;
          continue;
        }
      }
      if (Object.prototype.hasOwnProperty.call(current, "result")) {
        current = current.result;
        continue;
      }
      if (Object.prototype.hasOwnProperty.call(current, "payload")) {
        current = current.payload;
        continue;
      }

      return current;
    }

    return current;
  }

  function parseMaybeJson(value) {
    if (typeof value !== "string") return value;
    const trimmed = value.trim();
    if (!trimmed || !/^[{[]/.test(trimmed)) return value;
    try {
      return JSON.parse(trimmed);
    } catch (error) {
      return value;
    }
  }

  async function fetchJson(path, signal, timeoutMs = 12000) {
    const { token, source } = getStoredAuthToken();
    state.tokenSource = source;
    const headers = { accept: "application/json, text/plain, */*" };
    const appVersion = document.querySelector('meta[name="commit-id"]')?.content;

    if (appVersion) headers["X-App-Version"] = appVersion;
    if (token) headers.Authorization = `Bearer ${token}`;

    const controller = new AbortController();
    const onExternalAbort = () => controller.abort();
    if (signal) {
      if (signal.aborted) controller.abort();
      else signal.addEventListener("abort", onExternalAbort, { once: true });
    }
    let timedOut = false;
    const timer = window.setTimeout(() => { timedOut = true; controller.abort(); }, timeoutMs);

    let response;
    let json = null;
    try {
      const requestFetch = directFetch || window.fetch.bind(window);
      response = await requestFetch(path, {
        credentials: "include",
        headers,
        signal: controller.signal,
      });
      try {
        json = await response.json();
      } catch (error) {
        if (timedOut) throw new Error(`请求超时（${Math.round(timeoutMs / 1000)}秒）：${path}`);
        if (error?.name === "AbortError") throw error;
        throw new Error(`接口返回不是 JSON：${path}`);
      }
    } catch (error) {
      if (timedOut) throw new Error(`请求超时（${Math.round(timeoutMs / 1000)}秒）：${path}`);
      throw error;
    } finally {
      window.clearTimeout(timer);
      if (signal) signal.removeEventListener("abort", onExternalAbort);
    }

    if (!response.ok) {
      const message = json?.message || json?.msg || response.statusText || "请求失败";
      throw new Error(`${response.status} ${message}`);
    }

    const businessCode = json?.code ?? json?.status_code ?? json?.status;
    if (
      businessCode != null &&
      ![0, 200, "0", "200", "success", "SUCCESS", true].includes(businessCode)
    ) {
      const message = json?.message || json?.msg || json?.error_msg || "业务接口返回失败";
      throw new Error(`${businessCode} ${message}`);
    }

    // 业务层错误藏在内层 data.biz_code（外层 code 仍为 0），如 INVALID_PARAM；
    // 不检查这层会把失败响应当成「成功但没数据」，面板静默全零且不触发旧接口回退
    const bizCode = json?.data?.biz_code;
    if (bizCode != null && ![0, "0", 200, "200", true].includes(bizCode)) {
      const bizMessage = json?.data?.biz_msg || json?.data?.biz_toast?.content || "业务数据返回失败";
      throw new Error(`biz ${bizCode} ${bizMessage}`);
    }

    return json;
  }

  function getStoredAuthToken() {
    const candidates = [];

    collectTokenCandidates(candidates, "localStorage", window.localStorage);
    collectTokenCandidates(candidates, "sessionStorage", window.sessionStorage);

    candidates.sort((a, b) => b.score - a.score || b.token.length - a.token.length);
    const best = candidates[0];
    return best ? { token: best.token, source: best.source } : { token: "", source: "none" };
  }

  function collectTokenCandidates(candidates, storageName, storage) {
    if (!storage) return;

    try {
      for (let index = 0; index < storage.length; index += 1) {
        const key = storage.key(index);
        if (!key) continue;

        let raw = "";
        try {
          raw = storage.getItem(key) || "";
        } catch (error) {
          continue;
        }

        const loweredKey = key.toLowerCase();
        if (!loweredKey.includes("token") && loweredKey !== "usertoken") continue;
        if (/(hcaptcha|captcha|turnstile|apdid|csrf|xsrf|apple|google)/i.test(key)) continue;

        const parsed = parseMaybeJson(raw);
        const exactKeyScore = loweredKey === "usertoken" ? 100 : 0;
        findTokenStrings(parsed, `${storageName}.${key}`, exactKeyScore, candidates);
      }
    } catch (error) {
      // Firefox 隐私模式下 localStorage/sessionStorage 访问抛异常，静默跳过
    }
  }

  function findTokenStrings(value, source, baseScore, candidates, depth = 0) {
    if (depth > 6 || value == null) return;

    if (typeof value === "string") {
      const token = normalizeTokenString(value);
      if (looksLikeAuthToken(token)) {
        candidates.push({ token, source, score: baseScore + scoreTokenSource(source, token) });
      }
      return;
    }

    if (Array.isArray(value)) {
      value.forEach((item, index) => findTokenStrings(item, `${source}[${index}]`, baseScore, candidates, depth + 1));
      return;
    }

    if (typeof value === "object") {
      for (const [key, child] of Object.entries(value)) {
        const keyScore = /^(token|userToken|access_token|accessToken)$/i.test(key) ? 80 : 0;
        findTokenStrings(child, `${source}.${key}`, baseScore + keyScore, candidates, depth + 1);
      }
    }
  }

  function normalizeTokenString(value) {
    return String(value || "")
      .trim()
      .replace(/^Bearer\s+/i, "")
      .replace(/^"|"$/g, "");
  }

  function looksLikeAuthToken(value) {
    if (!value || value === "null" || value === "undefined") return false;
    if (value.length < 16 || value.length > 4096) return false;
    if (/\s/.test(value)) return false;
    return /^[A-Za-z0-9._~+/=-]+$/.test(value);
  }

  function scoreTokenSource(source, token) {
    let score = 0;
    if (/userToken/i.test(source)) score += 80;
    if (/access[_-]?token|token$/i.test(source)) score += 40;
    if (/^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/.test(token)) score += 20;
    return score;
  }

  async function loadData(signal, force) {
    const { startSec, endSec, tzSec } = getRangeSec();
    const todayStart = getTodayStartSec();
    const rangeContainsToday = startSec <= todayStart && todayStart < endSec;
    debugLog("loadData 开始", { startSec, endSec, tzSec, force });

    // summary 独立兜底：失败不影响主数据渲染
    const summaryPromise = fetchJson("/api/v0/users/get_user_summary", signal, 5000).catch((error) => {
      debugLog("summary 请求失败（忽略）", error.message);
      return null;
    });

    const getMatchedCache = () => {
      const cached = getRangeDataCache(startSec, endSec, tzSec);
      if (cached?.amount && cached?.cost) return cached;
      if (state.officialAmount && state.officialCost
        && state.officialAmountStart === startSec && state.officialAmountEnd === endSec
        && state.officialAmountTz === tzSec
        && state.officialCostStart === startSec && state.officialCostEnd === endSec
        && state.officialCostTz === tzSec) {
        return { amount: state.officialAmount, cost: state.officialCost, source: "official" };
      }
      return null;
    };

    let amountJson = null;
    let costJson = null;
    let todayCostJson = null;
    let isNewApi = true;
    const errors = [];
    const sourceParts = [];

    // 关键：时段跟随（非手动刷新）时绝不与官方并发请求同一范围——
    // 官方页面正常加载（用户确认其图表很快），其响应 1-2 秒内必就绪，等它即可
    if (!force && !getMatchedCache()) {
      const waitDeadline = Date.now() + 8000;
      while (!getMatchedCache() && Date.now() < waitDeadline) {
        if (signal.aborted) throw new DOMException("Aborted", "AbortError");
        await new Promise((resolve) => window.setTimeout(resolve, 300));
      }
      if (signal.aborted) throw new DOMException("Aborted", "AbortError");
      debugLog("等官方缓存结束", { matched: Boolean(getMatchedCache()), waitedMs: Date.now() + 8000 - waitDeadline });
    }

    const matchedCache = !force ? getMatchedCache() : null;
    if (matchedCache) {
      amountJson = { code: 0, data: { biz_data: matchedCache.amount } };
      costJson = { code: 0, data: { biz_data: matchedCache.cost } };
      sourceParts.push(matchedCache.source === "self" ? "插件缓存" : matchedCache.source === "mixed" ? "混合缓存" : "官方数据");
    } else {
      // 官方未发请求（SWR 缓存场景）或手动刷新：自己请求（此时脚本独占，无并发竞争）
      debugLog("官方缓存未就绪，自己请求", { force });
      const query = `start=${encodeURIComponent(startSec)}&end=${encodeURIComponent(endSec)}&tz=${encodeURIComponent(tzSec)}`;
      const startDate = new Date(startSec * 1000);
      const monthQuery = `year=${startDate.getUTCFullYear()}&month=${startDate.getUTCMonth() + 1}`;

      // amount / cost 并行；每一类只在新接口失败后才请求旧接口，避免无条件重复请求。
      const fetchPart = async (type) => {
        const newPath = `/api/v0/usage/by_api_key/${type}?${query}`;
        const oldPath = `/api/v0/usage/${type}?${monthQuery}`;
        try {
          return { json: await fetchJson(newPath, signal), isNew: true };
        } catch (newError) {
          if (signal.aborted) throw newError;
          try {
            return { json: await fetchJson(oldPath, signal), isNew: false };
          } catch (oldError) {
            if (signal.aborted) throw oldError;
            return {
              json: null,
              isNew: false,
              error: `${type} 失败：${newError.message || "新接口失败"} / ${oldError.message || "旧接口失败"}`,
            };
          }
        }
      };
      const [amountResult, costResult] = await Promise.all([
        fetchPart("amount"),
        fetchPart("cost"),
      ]);
      amountJson = amountResult.json;
      costJson = costResult.json;
      isNewApi = amountResult.isNew && costResult.isNew;
      if (amountResult.error) errors.push(amountResult.error);
      if (costResult.error) errors.push(costResult.error);
      if (amountJson) sourceParts.push(amountResult.isNew ? "自请求新接口amount" : "自请求旧接口amount");

      if (amountJson === null && costJson === null) {
        throw new Error(`官方未发请求且数据请求全部失败：${errors.join("；")}`);
      }
    }

    try {
      if (rangeContainsToday) {
        todayCostJson = null;
      } else if (isNewApi) {
        const todayQuery = `start=${encodeURIComponent(todayStart)}&end=${encodeURIComponent(todayStart + 86400)}&tz=${encodeURIComponent(tzSec)}`;
        todayCostJson = await fetchJson(`/api/v0/usage/by_api_key/cost?${todayQuery}`, signal, 5000);
        sourceParts.push("自请求今天cost");
      } else {
        const now = new Date();
        const nowMonthQuery = `year=${now.getUTCFullYear()}&month=${now.getUTCMonth() + 1}`;
        todayCostJson = await fetchJson(`/api/v0/usage/cost?${nowMonthQuery}`, signal, 5000);
        sourceParts.push("自请求今天cost(旧)");
      }
    } catch (error) {
      if (signal.aborted) throw error;
      debugLog("今天费用请求失败（忽略）", error.message);
      todayCostJson = null;
    }

    const summaryJson = await summaryPromise;
    const amountData = getBizData(amountJson);
    const costData = getBizData(costJson);
    const todayCostData = rangeContainsToday ? costData : getBizData(todayCostJson);

    // 首次页面数据可能在 hook 安装前已由官方加载，此时插件走自请求；也要缓存，确保之后能即时切回。
    if (isNewApi && amountData && costData) {
      updateRangeDataCache("amount", startSec, endSec, tzSec, amountData, matchedCache ? matchedCache.source : "self");
      updateRangeDataCache("cost", startSec, endSec, tzSec, costData, matchedCache ? matchedCache.source : "self");
    }

    debugLog("loadData 完成", { sourceParts, errors });

    return {
      period: `${secToDate(startSec)} ~ ${secToDate(endSec - 1)}`,
      raw: { summaryJson, amountJson, costJson },
      todayCost: normalizeCost(todayCostData),
      summary: normalizeSummary(getBizData(summaryJson)),
      amount: normalizeAmount(amountData),
      cost: normalizeCost(costData),
      isNewApi,
      debug: {
        auth: { tokenFound: state.tokenSource !== "none", tokenSource: state.tokenSource },
        range: { startSec, endSec, tzSec, containsToday: rangeContainsToday },
        summary: summarizeShape(summaryJson),
        amount: summarizeShape(amountJson),
        cost: summarizeShape(costJson),
        source: sourceParts.join(" + ") || "未知",
        errors,
      },
    };
  }

  function getSelectedPeriod() {
    return getRangeLabel();
  }

  function normalizeSummary(raw) {
    const data = findObjectWithKeys(raw, [
      "current_token",
      "currentToken",
      "total_usage",
      "totalUsage",
      "monthly_usage",
      "monthlyUsage",
      "normal_wallets",
      "normalWallets",
    ]) || {};
    return {
      currentToken: firstValue(data, ["current_token", "currentToken"]) ?? 0,
      totalUsage: firstValue(data, ["total_usage", "totalUsage"]) ?? 0,
      monthlyUsage: firstValue(data, ["monthly_usage", "monthlyUsage"]) ?? 0,
      totalAvailableTokenEstimation:
        firstValue(data, ["total_available_token_estimation", "totalAvailableTokenEstimation"]) ?? 0,
      monthlyCosts: asArray(firstValue(data, ["monthly_costs", "monthlyCosts"])),
      normalWallets: asArray(firstValue(data, ["normal_wallets", "normalWallets"])),
      bonusWallets: asArray(firstValue(data, ["bonus_wallets", "bonusWallets"])),
    };
  }

  function isNewApiData(raw) {
    const data = parseMaybeJson(raw);
    if (!data || typeof data !== "object") return false;
    // cost 响应的 biz_data.data 是币种数组，unwrap 后可能直接是数组
    if (Array.isArray(data)) {
      return data.some((block) => block && typeof block === "object" && Array.isArray(block.series));
    }
    if (Array.isArray(data.series)) return true;
    return Array.isArray(data.data) && data.data.some((block) => block && typeof block === "object" && Array.isArray(block.series));
  }

  // 新接口（by_api_key）结构：biz_data = { start, end, bucket, models, functions,
  //   series: [{ api_key, model, buckets: [{ time, usage: { REQUEST, RESPONSE_TOKEN, PROMPT_CACHE_MISS_TOKEN, PROMPT_CACHE_HIT_TOKEN } }] }],
  //   function_series: [{ api_key, model, unit, buckets: [{ time, usage: { FUNCTION_CALL, REQUEST } }] }] }
  // 官方前端把 series 与 function_series 合并统计；只读 series 会让「纯函数调用（web_search 等内置工具）」的时段全零
  function normalizeNewAmount(raw) {
    const fnSeries = asArray(raw.function_series).map((item) => ({ ...item, __isFunction: true }));
    const series = [...asArray(raw.series), ...fnSeries];
    const modelMap = new Map();
    const dayMap = new Map();

    const merge = (target, usage) => {
      target.request += usage.request;
      target.response += usage.response;
      target.promptMiss += usage.promptMiss;
      target.promptHit += usage.promptHit;
    };

    for (const item of series) {
      const model = item.__isFunction
        ? item.model || item.unit || item.name || "function"
        : item.model || "unknown";
      for (const bucket of asArray(item.buckets)) {
        const usage = bucket.usage || {};
        // 函数调用桶没有 token 字段，只有 REQUEST / FUNCTION_CALL，计入请求次数
        const entry = item.__isFunction
          ? {
              request: Number(usage.REQUEST ?? usage.FUNCTION_CALL ?? 0),
              response: 0,
              promptMiss: 0,
              promptHit: 0,
            }
          : {
              request: Number(usage.REQUEST || 0),
              response: Number(usage.RESPONSE_TOKEN || 0),
              promptMiss: Number(usage.PROMPT_CACHE_MISS_TOKEN || 0),
              promptHit: Number(usage.PROMPT_CACHE_HIT_TOKEN || 0),
            };
        if (!modelMap.has(model)) modelMap.set(model, { request: 0, response: 0, promptMiss: 0, promptHit: 0 });
        merge(modelMap.get(model), entry);
        if (!dayMap.has(bucket.time)) dayMap.set(bucket.time, { request: 0, response: 0, promptMiss: 0, promptHit: 0, models: new Map() });
        const day = dayMap.get(bucket.time);
        merge(day, entry);
        if (!day.models.has(model)) day.models.set(model, { request: 0, response: 0, promptMiss: 0, promptHit: 0 });
        merge(day.models.get(model), entry);
      }
    }

    const toUsageList = (agg) => [
      { type: TOKEN_TYPES.request, amount: agg.request },
      { type: TOKEN_TYPES.response, amount: agg.response },
      { type: TOKEN_TYPES.promptMiss, amount: agg.promptMiss },
      { type: TOKEN_TYPES.promptHit, amount: agg.promptHit },
    ];

    const models = Array.from(modelMap.entries()).map(([model, agg]) => normalizeModelUsage(model, toUsageList(agg)));
    const days = Array.from(dayMap.entries())
      .sort((a, b) => a[0] - b[0])
      .map(([time, day]) => ({
        date: secToDate(time),
        models: Array.from(day.models.entries()).map(([model, agg]) => normalizeModelUsage(model, toUsageList(agg))),
        request: day.request,
        response: day.response,
        promptMiss: day.promptMiss,
        promptHit: day.promptHit,
        promptTotal: day.promptMiss + day.promptHit,
        tokens: day.response + day.promptMiss + day.promptHit,
        cacheHitRate: day.promptMiss + day.promptHit > 0 ? day.promptHit / (day.promptMiss + day.promptHit) : 0,
      }));

    const aggregate = models.reduce(
      (sum, model) => ({
        request: sum.request + model.request,
        response: sum.response + model.response,
        promptMiss: sum.promptMiss + model.promptMiss,
        promptHit: sum.promptHit + model.promptHit,
        tokens: sum.tokens + model.tokens,
      }),
      { request: 0, response: 0, promptMiss: 0, promptHit: 0, tokens: 0 }
    );

    return { raw, models, days, aggregate };
  }

  function normalizeAmount(raw) {
    if (isNewApiData(raw)) return normalizeNewAmount(raw);
    const data = findUsageDataObject(raw) || {};
    const totals = asArray(firstValue(data, ["total", "totals", "models", "model_usage", "modelUsage"]));
    const days = asArray(firstValue(data, ["days", "daily", "daily_usage", "dailyUsage"]));
    const models = totals.map((item) => normalizeModelUsage(getModelName(item), getUsageList(item)));
    const aggregate = models.reduce(
      (sum, model) => ({
        request: sum.request + model.request,
        response: sum.response + model.response,
        promptMiss: sum.promptMiss + model.promptMiss,
        promptHit: sum.promptHit + model.promptHit,
        tokens: sum.tokens + model.tokens,
      }),
      { request: 0, response: 0, promptMiss: 0, promptHit: 0, tokens: 0 }
    );

    return {
      raw: data,
      models,
      days: normalizeDailyUsage(days),
      aggregate,
    };
  }

  function normalizeDailyUsage(days) {
    return days.map((day, index) => {
      const data = asArray(firstValue(day, ["data", "models", "usage", "usages"]));
      const aggregate = data.reduce(
        (sum, item) => {
          const model = normalizeModelUsage(getModelName(item), getUsageList(item));
          return {
            request: sum.request + model.request,
            response: sum.response + model.response,
            promptMiss: sum.promptMiss + model.promptMiss,
            promptHit: sum.promptHit + model.promptHit,
            tokens: sum.tokens + model.tokens,
          };
        },
        { request: 0, response: 0, promptMiss: 0, promptHit: 0, tokens: 0 }
      );

      return {
        date: firstValue(day, ["date", "day"]) || String(index + 1),
        models: data.map((item) => normalizeModelUsage(getModelName(item), getUsageList(item))),
        ...aggregate,
      };
    });
  }

  function normalizeModelUsage(model, usage) {
    const usageMap = usageToMap(usage);
    const request = usageMap[TOKEN_TYPES.request] || 0;
    const response = usageMap[TOKEN_TYPES.response] || 0;
    const promptMiss = usageMap[TOKEN_TYPES.promptMiss] || 0;
    const promptHit = usageMap[TOKEN_TYPES.promptHit] || 0;
    const promptTotal = promptMiss + promptHit;
    const tokens = response + promptMiss + promptHit;

    return {
      model: model || "unknown",
      request,
      response,
      promptMiss,
      promptHit,
      promptTotal,
      tokens,
      cacheHitRate: promptTotal > 0 ? promptHit / promptTotal : 0,
    };
  }

  function usageToMap(usage) {
    const map = {};
    if (!Array.isArray(usage)) return map;
    for (const item of usage) {
      const type = firstValue(item, ["type", "usage_type", "usageType", "name", "key"]);
      if (!type) continue;
      map[type] = Number(firstValue(item, ["amount", "value", "count", "total"]) || 0);
    }
    return map;
  }

  // 新接口（by_api_key）cost 结构：biz_data = { start, end, bucket, models, functions,
  //   data: [{ currency, series: [{ api_key, model, buckets: [{ time, cost }] }], function_series: [同构] }] }
  // 与 amount 同理：cost 也分 series 与 function_series 两股，必须合并统计
  function normalizeNewCost(raw) {
    const blocks = Array.isArray(raw) ? raw : asArray(raw.data);
    return blocks.map((currencyBlock) => {
      const allSeries = [...asArray(currencyBlock.series), ...asArray(currencyBlock.function_series)];
      const modelCosts = allSeries.map((item) => ({
        model: item.model || item.unit || "unknown",
        amount: asArray(item.buckets).reduce((sum, bucket) => sum + Number(bucket.cost || 0), 0),
        usageCostMap: {},
      }));
      const dayMap = new Map();
      for (const item of allSeries) {
        for (const bucket of asArray(item.buckets)) {
          dayMap.set(bucket.time, (dayMap.get(bucket.time) || 0) + Number(bucket.cost || 0));
        }
      }
      const days = Array.from(dayMap.entries())
        .sort((a, b) => a[0] - b[0])
        .map(([time, cost]) => ({ date: secToDate(time), cost }));
      return {
        currency: firstValue(currencyBlock, ["currency", "currency_code", "currencyCode"]) || "",
        amount: modelCosts.reduce((sum, item) => sum + item.amount, 0),
        modelCosts,
        days,
      };
    });
  }

  function normalizeCost(raw) {
    if (isNewApiData(raw)) return normalizeNewCost(raw);
    const list = Array.isArray(raw)
      ? raw
      : asArray(firstValue(findUsageDataObject(raw) || raw || {}, ["cost", "costs", "currencies", "data"]));
    return list.map((currencyBlock) => {
      const total = asArray(firstValue(currencyBlock, ["total", "totals", "models", "model_cost", "modelCost"]));
      const days = asArray(firstValue(currencyBlock, ["days", "daily", "daily_cost", "dailyCost"]));
      const modelCosts = total.map((item) => {
        const usage = getUsageList(item);
        const usageCostMap = usageToMap(usage);
        const amount = usage.length
          ? usage.reduce((sum, usageItem) => sum + Number(firstValue(usageItem, ["amount", "value", "cost"]) || 0), 0)
          : Number(firstValue(item, ["amount", "value", "cost"]) || 0);
        return { model: getModelName(item), amount, usageCostMap };
      });
      const amount = modelCosts.reduce((sum, item) => sum + item.amount, 0);

      return {
        currency: firstValue(currencyBlock, ["currency", "currency_code", "currencyCode"]) || "",
        amount,
        modelCosts,
        days,
      };
    });
  }

  function findUsageDataObject(raw) {
    return findObjectWithKeys(raw, ["total", "totals", "days", "daily", "models", "model_usage", "modelUsage"]);
  }

  function findObjectWithKeys(value, keys) {
    const root = parseMaybeJson(value);
    const queue = [root];
    const seen = new Set();

    while (queue.length) {
      const current = parseMaybeJson(queue.shift());
      if (!current || typeof current !== "object" || seen.has(current)) continue;
      seen.add(current);

      if (!Array.isArray(current) && keys.some((key) => Object.prototype.hasOwnProperty.call(current, key))) {
        return current;
      }

      const children = Array.isArray(current) ? current : Object.values(current);
      for (const child of children) {
        if (child && (typeof child === "object" || typeof child === "string")) queue.push(child);
      }
    }

    return null;
  }

  function firstValue(object, keys) {
    if (!object || typeof object !== "object") return undefined;
    for (const key of keys) {
      if (Object.prototype.hasOwnProperty.call(object, key)) return object[key];
    }
    return undefined;
  }

  function asArray(value) {
    const parsed = parseMaybeJson(value);
    if (Array.isArray(parsed)) return parsed;
    if (parsed && typeof parsed === "object") return Object.values(parsed);
    return [];
  }

  function getModelName(item) {
    return firstValue(item, ["model", "model_name", "modelName", "name", "id"]) || "unknown";
  }

  function getUsageList(item) {
    return asArray(firstValue(item, ["usage", "usages", "amounts", "values", "data"]));
  }

  function summarizeShape(value, depth = 0) {
    const parsed = parseMaybeJson(value);
    if (depth > 2) return "...";
    if (Array.isArray(parsed)) {
      return {
        type: "array",
        length: parsed.length,
        first: parsed.length ? summarizeShape(parsed[0], depth + 1) : null,
      };
    }
    if (!parsed || typeof parsed !== "object") return { type: typeof parsed };
    const keys = Object.keys(parsed);
    const result = { type: "object", keys: keys.slice(0, 20) };
    for (const key of keys.slice(0, 6)) result[key] = summarizeShape(parsed[key], depth + 1);
    return result;
  }

  function renderSkeleton(panel, period) {
    if (state.charts.length > 0) {
      const subtitle = panel.querySelector(".dsapi-plus-subtitle");
      const status = panel.querySelector(".dsapi-plus-status");
      if (subtitle) subtitle.textContent = `${escapeHtml(period)} UTC`;
      if (status) status.textContent = "加载中...";
      const banner = panel.querySelector(".dsapi-plus-error-banner");
      if (banner) banner.remove();
      return;
    }

    disposeCharts();
    panel.innerHTML = `
      <div class="dsapi-plus-head">
        <div class="dsapi-plus-title">
          <strong>扩展用量</strong>
          <span class="dsapi-plus-subtitle">${escapeHtml(period)} UTC</span>
        </div>
        <div class="dsapi-plus-actions">
          <span class="dsapi-plus-status">加载中...</span>
          <button type="button" class="dsapi-plus-export">导出</button>
          <button type="button" class="dsapi-plus-debug">调试</button>
          <button type="button" class="dsapi-plus-refresh">刷新</button>
        </div>
      </div>
      <div class="dsapi-plus-message">正在读取 DeepSeek 用量接口。</div>
    `;
    bindRefresh(panel);
  }

  function errorBannerHTML(message, isAuth) {
    return `
      <div class="dsapi-plus-message dsapi-plus-error dsapi-plus-error-banner">
        ${
          isAuth
            ? "当前脚本没有读到 DeepSeek 登录 token，或 token 已失效。请确认脚本运行在 https://platform.deepseek.com/usage 页面并已登录。"
            : "接口读取失败。"
        }
        <br>${escapeHtml(message)}
      </div>
    `;
  }

  function renderError(panel, period, error) {
    const message = String(error?.message || error || "未知错误");
    const isAuth = /\b(401|403|40002)\b|missing token/i.test(message);
    panel.__dsapiPlusDebug = {
      auth: { tokenFound: state.tokenSource !== "none", tokenSource: state.tokenSource },
      error: message,
    };

    if (state.charts.length > 0) {
      const subtitle = panel.querySelector(".dsapi-plus-subtitle");
      const status = panel.querySelector(".dsapi-plus-status");
      if (subtitle) subtitle.textContent = `${escapeHtml(period)} UTC`;
      if (status) status.textContent = "加载失败";
      const existing = panel.querySelector(".dsapi-plus-error-banner");
      if (existing) existing.remove();
      const body = panel.querySelector(".dsapi-plus-body");
      if (body) {
        body.insertAdjacentHTML("afterbegin", errorBannerHTML(message, isAuth));
      }
      return;
    }

    disposeCharts();
    panel.innerHTML = `
      <div class="dsapi-plus-head">
        <div class="dsapi-plus-title">
          <strong>扩展用量</strong>
          <span class="dsapi-plus-subtitle">${escapeHtml(period)} UTC</span>
        </div>
        <div class="dsapi-plus-actions">
          <span class="dsapi-plus-status">加载失败</span>
          <button type="button" class="dsapi-plus-export">导出</button>
          <button type="button" class="dsapi-plus-debug">调试</button>
          <button type="button" class="dsapi-plus-refresh">重试</button>
        </div>
      </div>
      ${errorBannerHTML(message, isAuth)}
    `;
    bindRefresh(panel);
  }

  function buildPanelData(data) {
    const { period, summary, amount, cost, todayCost, isNewApi } = data;
    const periodCostText = cost.length ? cost.map(formatMoney).join(" + ") : "0";
    const sortedModels = amount.models.slice().sort((a, b) => b.tokens - a.tokens || b.request - a.request);
    const tokenTotal = amount.aggregate.tokens;
    const monthCnyCost = sumCurrencyAmount(cost, "CNY", "amount");
    const monthlyCnyCost = sumCurrencyAmount(summary.monthlyCosts, "CNY", "amount");
    const cnyCostBreakdown = getCostBreakdown(cost, "CNY");
    const cnyCostDetail = getCostBreakdownDetailed(cost, "CNY");
    const walletCnyBalance =
      sumCurrencyAmount(summary.normalWallets, "CNY", "balance") +
      sumCurrencyAmount(summary.bonusWallets, "CNY", "balance");
    const averageCostPerMillion = computeAverageCostPerMillion({
      preferredCost: monthCnyCost,
      preferredTokens: tokenTotal,
      fallbackCost: monthlyCnyCost,
      fallbackTokens: Number(summary.monthlyUsage || 0),
    });
    const averageInputCostPerMillion = computeAverageCostPerMillion({
      preferredCost: cnyCostBreakdown.input,
      preferredTokens: amount.aggregate.promptMiss + amount.aggregate.promptHit,
      fallbackCost: monthCnyCost || monthlyCnyCost,
      fallbackTokens: tokenTotal || Number(summary.monthlyUsage || 0),
    });
    const averageOutputCostPerMillion = computeAverageCostPerMillion({
      preferredCost: cnyCostDetail.output,
      preferredTokens: amount.aggregate.response,
      fallbackCost: monthCnyCost || monthlyCnyCost,
      fallbackTokens: tokenTotal || Number(summary.monthlyUsage || 0),
    });
    const estimatedAvailableTokens = averageCostPerMillion > 0
      ? Math.floor(walletCnyBalance / averageCostPerMillion * 1000000)
      : 0;
    const averageCostPerBillion = averageCostPerMillion * 100;
    const hasCostBreakdown = cnyCostBreakdown.input > 0 || cnyCostBreakdown.output > 0;
    const averageCostDetail = hasCostBreakdown
      ? `输入 ${formatCnyAmount(averageInputCostPerMillion * 100)} /亿<br>输出 ${formatCnyAmount(averageOutputCostPerMillion * 100)} /亿`
      : `总费用 ${formatCnyAmount(monthCnyCost)}<br>总用量 ${formatInteger(tokenTotal)} Tokens`;

    const todayCostData = getTodayCostFromApi(todayCost);
    const todayTotalCost = todayCostData.total;
    const todayCostText = formatCnyAmount(todayTotalCost);
    let todayCostDetail = "";
    if (todayCostData.input > 0 || todayCostData.output > 0) {
      todayCostDetail = `输入 ${formatCnyAmount(todayCostData.input)}<br>输出 ${formatCnyAmount(todayCostData.output)}`;
    } else if (isNewApi) {
      // 新接口今日费用无输入/输出细分，改用今日 Token 构成（时间段含今天时有数据）
      const todayDay = amount.days.find((day) => day.date === secToDate(getTodayStartSec()));
      if (todayDay) {
        todayCostDetail = `输入 ${formatInteger(todayDay.promptMiss + todayDay.promptHit)}<br>输出 ${formatInteger(todayDay.response)} tokens`;
      }
    }
    const costDetail = hasCostBreakdown
      ? `输入 ${formatCnyAmount(cnyCostBreakdown.input)}<br>输出 ${formatCnyAmount(cnyCostBreakdown.output)}`
      : "";
    const usageInput = amount.aggregate.promptMiss + amount.aggregate.promptHit;
    const usageDetail = `输入 ${formatInteger(usageInput)} tokens<br>输出 ${formatInteger(amount.aggregate.response)} tokens`;

    const updateTime = new Date().toLocaleTimeString("zh-CN");
    const sourceText = data.debug?.source ? ` · ${escapeHtml(data.debug.source)}` : "";

    // --- 预算计算（固定当前自然月；summary 无月度费用时，从时间段数据提取本月部分的费用） ---
    const monthCostFromRange = (() => {
      const { year, month } = getMonthInfo();
      const monthPrefix = `${year}-${String(month).padStart(2, "0")}`;
      let sum = 0;
      for (const block of cost) {
        if (block.currency !== "CNY") continue;
        for (const day of block.days || []) {
          if (String(day.date).startsWith(monthPrefix)) sum += Number(day.cost || 0);
        }
      }
      return sum;
    })();
    const currentMonthCost = monthlyCnyCost || monthCostFromRange;
    const budgetMetrics = computeBudgetMetrics(currentMonthCost, todayTotalCost);
    const avgDailyCostFormatted = formatCnyAmount(budgetMetrics.avgDailyCost);
    const monthCostFormatted = formatCnyAmount(currentMonthCost);
    const budgetSectionHtml = buildBudgetSection(budgetMetrics, todayCostText, avgDailyCostFormatted, monthCostFormatted);

    const html = `
      <div class="dsapi-plus-head">
        <div class="dsapi-plus-title">
          <strong>扩展用量</strong>
          <span class="dsapi-plus-subtitle">${escapeHtml(period)} UTC，数据可能有约 5 分钟延迟</span>
        </div>
        <div class="dsapi-plus-actions">
          <span class="dsapi-plus-status">已更新 ${escapeHtml(updateTime)}${sourceText}</span>
          <button type="button" class="dsapi-plus-export">导出</button>
          <button type="button" class="dsapi-plus-debug">调试</button>
          <button type="button" class="dsapi-plus-refresh">刷新</button>
        </div>
      </div>

      <div class="dsapi-plus-body">
        ${budgetSectionHtml}

        <div class="dsapi-plus-summary">
          ${summaryItem("今日消费", todayCostText, "", todayCostDetail)}
          ${summaryItem("时段费用", periodCostText, "", costDetail)}
          ${summaryItem("平均消费", formatCnyAmount(averageCostPerBillion), "/亿", averageCostDetail)}
          ${summaryItem("时段用量", formatInteger(tokenTotal), "Tokens", usageDetail)}
          ${summaryItem("预估可用", estimatedAvailableTokens ? formatInteger(estimatedAvailableTokens) : "无法估算", estimatedAvailableTokens ? "Tokens" : "")}
        </div>

        <div class="dsapi-plus-chart-grid">
          <div class="dsapi-plus-chart-block">
            ${chartHeading("API 请求次数汇总", formatInteger(amount.aggregate.request))}
            <div class="dsapi-plus-chart-frame">
              <div class="dsapi-plus-chart" data-dsapi-chart="requests"></div>
            </div>
          </div>

          <div class="dsapi-plus-chart-block">
            ${chartHeading("Tokens 汇总", formatInteger(tokenTotal))}
            <div class="dsapi-plus-chart-frame">
              <div class="dsapi-plus-chart" data-dsapi-chart="tokens"></div>
            </div>
          </div>

          <div class="dsapi-plus-chart-block">
            ${chartHeading("缓存命中率", formatPercent(cacheHitRate(amount.aggregate)))}
            <div class="dsapi-plus-chart-frame">
              <div class="dsapi-plus-chart" data-dsapi-chart="cacheRate"></div>
            </div>
          </div>

          <div class="dsapi-plus-chart-block">
            ${chartHeading("Token 构成", `缓存命中 ${formatPercent(cacheHitRate(amount.aggregate))}`)}
            <div class="dsapi-plus-chart-frame">
              <div class="dsapi-plus-chart" data-dsapi-chart="composition"></div>
            </div>
          </div>
        </div>

        <div class="dsapi-plus-section">
          <div class="dsapi-plus-section-head">
            <div class="dsapi-plus-section-title">模型明细</div>
          </div>
          <div class="dsapi-plus-detail-layout">
            <div>
              ${
                sortedModels.length
                  ? renderModelTable(sortedModels, cost)
                  : '<div class="dsapi-plus-message">当前月份暂无请求或 Token 用量。</div>'
              }
            </div>
            <div class="dsapi-plus-model-donut">
              ${chartHeading("模型分布", sortedModels.length ? `${sortedModels.length} 个活跃模型` : "暂无模型用量")}
              <div class="dsapi-plus-chart-frame">
                ${sortedModels.length ? '<div class="dsapi-plus-chart" data-dsapi-chart="models"></div>' : '<div class="dsapi-plus-message">当前月份暂无模型用量。</div>'}
              </div>
            </div>
          </div>
        </div>
      </div>
    `;

    return {
      period,
      summary,
      amount,
      cost,
      periodCostText,
      todayCostText,
      todayCostDetail,
      costDetail,
      usageDetail,
      sortedModels,
      tokenTotal,
      averageCostPerBillion,
      averageCostDetail,
      estimatedAvailableTokens,
      updateTime,
      budgetMetrics,
      avgDailyCostFormatted,
      monthCostFormatted,
      source: data.debug?.source || "",
      html,
    };
  }

  function renderPanel(panel, data) {
    const panelData = buildPanelData(data);
    panel.__dsapiPlusDebug = data.debug;
    state.lastPanelData = panelData;
    const expectedChartCount = panelData.sortedModels.length ? 5 : 4;

    panel.__dsapiPlusRaw = data.raw;
    panel.__dsapiPlusData = data;

    if (state.charts.length > 0 && state.charts.length === expectedChartCount) {
      updatePanelIncremental(panel, panelData);
      updateChartsData(panelData);
      return;
    }

    disposeCharts();
    panel.innerHTML = panelData.html;
    bindRefresh(panel);
    updateAutoRefreshCountdown();
    initCharts(panel, panelData);
  }

  function formatWallet(item) {
    const tokenEstimation = item && item.token_estimation != null
      ? `，约 ${formatInteger(item.token_estimation)} Tokens`
      : "";
    return `${formatMoney(item)}${tokenEstimation}`;
  }

  function summaryItem(label, value, unit = "", detail = "") {
    return `
      <div class="dsapi-plus-summary-item">
        <div class="dsapi-plus-summary-label">${escapeHtml(label)}</div>
        <div class="dsapi-plus-summary-value">${escapeHtml(value)}${unit ? `<span class="dsapi-plus-summary-unit">${escapeHtml(unit)}</span>` : ""}</div>
        ${detail ? `<div class="dsapi-plus-summary-detail">${detail}</div>` : ""}
      </div>
    `;
  }

  function sumCurrencyAmount(items, currency, amountKey) {
    return asArray(items)
      .filter((item) => item && item.currency === currency)
      .reduce((sum, item) => sum + Number(item[amountKey] || 0), 0);
  }

  function computeAverageCostPerMillion(input) {
    const preferredCost = Number(input.preferredCost || 0);
    const preferredTokens = Number(input.preferredTokens || 0);
    if (preferredCost > 0 && preferredTokens > 0) return preferredCost / preferredTokens * 1000000;

    const fallbackCost = Number(input.fallbackCost || 0);
    const fallbackTokens = Number(input.fallbackTokens || 0);
    if (fallbackCost > 0 && fallbackTokens > 0) return fallbackCost / fallbackTokens * 1000000;

    return 0;
  }

  function getCostBreakdownDetailed(costBlocks, currency) {
    const result = { inputHit: 0, inputMiss: 0, output: 0 };
    for (const block of costBlocks) {
      if (!block || block.currency !== currency) continue;
      for (const modelCost of block.modelCosts || []) {
        for (const [type, amount] of Object.entries(modelCost.usageCostMap || {})) {
          if (type === TOKEN_TYPES.response) result.output += Number(amount || 0);
          if (type === TOKEN_TYPES.promptHit) result.inputHit += Number(amount || 0);
          if (type === TOKEN_TYPES.promptMiss) result.inputMiss += Number(amount || 0);
        }
      }
    }
    return result;
  }

  function getTodayCostFromApi(costBlocks) {
    const result = { total: 0, input: 0, output: 0 };
    const cny = costBlocks.find((b) => b.currency === "CNY");
    if (!cny || !Array.isArray(cny.days)) return result;
    const today = new Date();
    const todayStr = `${today.getUTCFullYear()}-${String(today.getUTCMonth() + 1).padStart(2, "0")}-${String(today.getUTCDate()).padStart(2, "0")}`;
    const todayDay = cny.days.find((d) => d.date === todayStr);
    if (!todayDay) return result;
    if (typeof todayDay.cost === "number") {
      // 新接口结构：每天只有总费用，无输入/输出细分
      result.total = todayDay.cost;
      return result;
    }
    const data = asArray(todayDay.data);
    for (const item of data) {
      const usage = getUsageList(item);
      for (const entry of usage) {
        const amt = Number(firstValue(entry, ["amount", "value", "cost"]) || 0);
        const type = firstValue(entry, ["type", "usage_type", "usageType", "name", "key"]);
        result.total += amt;
        if (type === TOKEN_TYPES.response) result.output += amt;
        if (type === TOKEN_TYPES.promptHit || type === TOKEN_TYPES.promptMiss) result.input += amt;
      }
    }
    return result;
  }

  function getCostBreakdown(costBlocks, currency) {
    const outputTypes = new Set([TOKEN_TYPES.response]);
    const inputTypes = new Set([TOKEN_TYPES.promptMiss, TOKEN_TYPES.promptHit]);
    const result = { input: 0, output: 0 };

    for (const block of costBlocks) {
      if (!block || block.currency !== currency) continue;
      for (const modelCost of block.modelCosts || []) {
        for (const [type, amount] of Object.entries(modelCost.usageCostMap || {})) {
          if (outputTypes.has(type)) result.output += Number(amount || 0);
          if (inputTypes.has(type)) result.input += Number(amount || 0);
        }
      }
    }

    return result;
  }

  function chartHeading(title, value) {
    return `
      <div class="dsapi-plus-chart-heading">
        <span class="dsapi-plus-chart-heading-title">${escapeHtml(title)}</span>
        <span class="dsapi-plus-chart-heading-value">${escapeHtml(value)}</span>
      </div>
    `;
  }

  function cacheHitRate(aggregate) {
    const promptTotal = aggregate.promptMiss + aggregate.promptHit;
    return promptTotal > 0 ? aggregate.promptHit / promptTotal : 0;
  }

  function renderModelTable(models, costBlocks) {
    const rows = models
      .map((model) => {
        const costText = costForModel(costBlocks, model.model);
        return `
          <tr>
            <td title="${escapeHtml(model.model)}">${escapeHtml(model.model)}</td>
            <td>${formatInteger(model.request)}</td>
            <td>${formatInteger(model.tokens)}</td>
            <td>${formatInteger(model.response)}</td>
            <td>${formatInteger(model.promptMiss)}</td>
            <td>${formatInteger(model.promptHit)}</td>
            <td>${formatPercent(model.cacheHitRate)}</td>
            <td>${escapeHtml(costText)}</td>
          </tr>
        `;
      })
      .join("");

    return `
      <div class="dsapi-plus-table-wrap">
        <table class="dsapi-plus-table">
          <thead>
            <tr>
              <th>模型</th>
              <th>请求数</th>
              <th>Tokens</th>
              <th>输出</th>
              <th>输入未缓存</th>
              <th>输入缓存命中</th>
              <th>缓存命中占比</th>
              <th>费用</th>
            </tr>
          </thead>
          <tbody>${rows}</tbody>
        </table>
      </div>
    `;
  }

  function compactNumber(value) {
    const number = Number(value || 0);
    if (number >= 100000000) return `${formatDecimal(number / 100000000, 1)}亿`;
    if (number >= 10000) return `${formatDecimal(number / 10000, 1)}万`;
    return formatInteger(number);
  }

  function shortDateLabel(value) {
    const matched = String(value || "").match(/(\d{1,2})$/);
    return matched ? `${matched[1]}日` : String(value || "");
  }

  function getChartTextColor() {
    return isDarkMode() ? "rgba(200, 200, 200, 1)" : "rgba(2, 14, 54, 0.6)";
  }

  function getChartGridColor() {
    return isDarkMode() ? "rgba(80, 80, 80, 1)" : "#D2D8E5";
  }

  function getTooltipCss() {
    const bg = isDarkMode() ? "rgb(40, 40, 40)" : "rgb(var(--ds-rgb-elevated, 255 255 255))";
    const shadow = isDarkMode()
      ? "0 6px 16px 0 rgba(0, 0, 0, 0.4), 0 3px 6px -4px rgba(0, 0, 0, 0.5), 0 9px 28px 8px rgba(0, 0, 0, 0.3)"
      : "0 6px 16px 0 rgba(0, 0, 0, 0.08), 0 3px 6px -4px rgba(0, 0, 0, 0.12), 0 9px 28px 8px rgba(0, 0, 0, 0.05)";
    return [
      "padding: 12px",
      `background-color: ${bg}`,
      "border-radius: 10px",
      `box-shadow: ${shadow}`,
      "border: none",
    ].join(";") + ";";
  }

  function getTooltipPosition(point, params, dom, rect, size) {
    if (!point || !Array.isArray(point) || point.length < 2) return [0, 0];
    if (!Number.isFinite(point[0]) || !Number.isFinite(point[1])) return [0, 0];
    const gap = 12;
    const width = dom?.offsetWidth || 180;
    const height = dom?.offsetHeight || 90;
    const viewWidth = size?.viewSize?.[0] || window.innerWidth;
    const viewHeight = size?.viewSize?.[1] || window.innerHeight;
    let x = point[0] + gap;
    let y = point[1] + gap;
    if (x + width > viewWidth) x = point[0] - width - gap;
    if (y + height > viewHeight) y = point[1] - height - gap;
    return [Math.max(0, x), Math.max(0, y)];
  }

  function tooltipInteractionOption() {
    return {
      triggerOn: "mousemove|click",
      showDelay: 0,
      enterable: false,
      hideDelay: 0,
      renderMode: "html",
      appendToBody: true,
      position: getTooltipPosition,
    };
  }

  function chartBaseOption() {
    const textColor = getChartTextColor();
    const gridColor = getChartGridColor();
    return {
      animation: false,
      grid: { left: 44, right: 12, top: 8, bottom: 24 },
      tooltip: {
        confine: true,
        trigger: "axis",
        ...tooltipInteractionOption(),
        extraCssText: getTooltipCss(),
        axisPointer: { lineStyle: { color: gridColor } },
      },
      xAxis: {
        type: "category",
        axisTick: { show: false },
        axisLabel: { color: textColor, interval: "auto", formatter: shortDateLabel },
        axisLine: { lineStyle: { color: gridColor } },
      },
      yAxis: {
        type: "value",
        splitNumber: 1,
        splitLine: { lineStyle: { color: gridColor } },
        axisLabel: { color: textColor, align: "left", margin: 34, formatter: compactNumber },
      },
    };
  }

  function getEcharts() {
    return Promise.resolve(window.echarts);
  }

  function disposeCharts() {
    stopTooltipKeeper();
    if (state.chartResizeObserver) {
      state.chartResizeObserver.disconnect();
      state.chartResizeObserver = null;
    }
    for (const { instance } of state.charts) { if (!instance.isDisposed()) instance.dispose(); }
    state.charts = [];
  }

  function startTooltipKeeper(instance, event) {
    if (!instance || instance.isDisposed()) return;
    if (state.tooltipKeeperChart !== instance && state.tooltipKeeperTimer) {
      window.clearInterval(state.tooltipKeeperTimer);
      state.tooltipKeeperTimer = 0;
    }
    for (const entry of state.charts) {
      const chart = entry.instance;
      if (chart !== instance && !chart.isDisposed()) {
        chart.dispatchAction({ type: "hideTip" });
      }
    }

    state.tooltipActive = true;
    state.tooltipKeeperChart = instance;
    state.tooltipKeeperPoint = [event.offsetX, event.offsetY];

    instance.dispatchAction({
      type: "showTip",
      x: state.tooltipKeeperPoint[0],
      y: state.tooltipKeeperPoint[1],
    });

    if (state.tooltipKeeperTimer) return;
    state.tooltipKeeperTimer = window.setInterval(() => {
      const chart = state.tooltipKeeperChart;
      const point = state.tooltipKeeperPoint;
      if (!state.tooltipActive || !chart || chart.isDisposed() || !point) {
        stopTooltipKeeper();
        return;
      }
      chart.dispatchAction({ type: "showTip", x: point[0], y: point[1] });
    }, 250);
  }

  function stopTooltipKeeper(instance) {
    if (instance && state.tooltipKeeperChart !== instance) {
      if (!instance.isDisposed()) instance.dispatchAction({ type: "hideTip" });
      return false;
    }

    if (state.tooltipKeeperTimer) {
      window.clearInterval(state.tooltipKeeperTimer);
      state.tooltipKeeperTimer = 0;
    }
    const chart = state.tooltipKeeperChart;
    if (chart && !chart.isDisposed()) {
      chart.dispatchAction({ type: "hideTip" });
    }
    state.tooltipKeeperChart = null;
    state.tooltipKeeperPoint = null;
    state.tooltipActive = false;
    return true;
  }

  function buildChartOption(key, panelData) {
    const { amount, sortedModels } = panelData;
    switch (key) {
      case "requests": return buildRequestChartOption(amount.days);
      case "tokens": return buildTokensChartOption(amount.days);
      case "cacheRate": return buildCacheRateChartOption(amount.days);
      case "composition": return buildCompositionChartOption(amount.aggregate);
      case "models": return buildModelsChartOption(sortedModels.slice(0, 8));
      default: return null;
    }
  }

  function updateChartTheme() {
    if (!state.lastPanelData) return;
    if (state.tooltipActive) {
      state.pendingThemeUpdate = true;
      return;
    }
    for (const entry of state.charts) {
      if (entry.instance.isDisposed()) continue;
      const option = buildChartOption(entry.key, state.lastPanelData);
      if (option) entry.instance.setOption(option, { notMerge: true });
    }
  }

  function flushPendingChartUpdates() {
    if (state.tooltipActive) return;

    if (state.pendingThemeUpdate && state.lastPanelData) {
      state.pendingThemeUpdate = false;
      updateChartTheme();
    }

    if (state.pendingPanelData) {
      const pending = state.pendingPanelData;
      state.pendingPanelData = null;
      updateChartsData(pending);
    }
  }

  function syncPanelDarkClass(panel) {
    if (!panel) return;
    const dark = isDarkMode();
    panel.classList.toggle("_dark", dark);
    panel.classList.toggle("_light", !dark);
  }

  function startThemeObserver() {
    const onThemeChange = () => {
      updateChartTheme();
      const panel = document.getElementById(PANEL_ID);
      if (panel) syncPanelDarkClass(panel);
    };

    if (state._themeObserver) state._themeObserver.disconnect();
    state._themeObserver = new MutationObserver((mutations) => {
      for (const m of mutations) {
        if (m.type === "attributes" && m.attributeName === "class") {
          onThemeChange();
          break;
        }
      }
    });
    state._themeObserver.observe(document.body, { attributes: true, attributeFilter: ["class"] });

    if (window.matchMedia) {
      if (state._themeMq && state._themeHandler) state._themeMq.removeEventListener("change", state._themeHandler);
      state._themeHandler = onThemeChange;
      state._themeMq = window.matchMedia("(prefers-color-scheme: dark)");
      state._themeMq.addEventListener("change", state._themeHandler);
    }
  }

  function updatePanelIncremental(panel, panelData) {
    const { period, amount, cost, periodCostText, todayCostText, todayCostDetail, costDetail, usageDetail, sortedModels, tokenTotal, averageCostPerBillion, averageCostDetail, estimatedAvailableTokens, updateTime, budgetMetrics, avgDailyCostFormatted, monthCostFormatted } = panelData;

    const subtitle = panel.querySelector(".dsapi-plus-subtitle");
    const status = panel.querySelector(".dsapi-plus-status");
    if (subtitle) subtitle.textContent = `${escapeHtml(period)} UTC，数据可能有约 5 分钟延迟`;
    if (status) {
      const source = panelData.source ? ` · ${escapeHtml(panelData.source)}` : "";
      status.textContent = `已更新 ${escapeHtml(updateTime)}${source}`;
      updateAutoRefreshCountdown();
    }
    if (budgetMetrics) {
      const budgetBar = panel.querySelector(".dsapi-plus-budget-bar");
      const body = panel.querySelector(".dsapi-plus-body");
      if (budgetBar && body) {
        const wasEmpty = budgetBar.classList.contains("_empty");
        const isEmpty = !budgetMetrics.monthlyBudget;
        if (wasEmpty !== isEmpty) {
          // 状态切换（空↔非空），重建整个预算区域
          budgetBar.remove();
          body.insertAdjacentHTML("afterbegin", buildBudgetSection(budgetMetrics, todayCostText, avgDailyCostFormatted, monthCostFormatted));
          // 为新插入的预算保存按钮绑定事件
          panel.querySelectorAll(".dsapi-plus-budget-save").forEach((btn) => {
            if (btn.dataset.dsapiPlusBound) return;
            btn.dataset.dsapiPlusBound = "1";
            btn.addEventListener("click", () => {
              const input = btn.closest(".dsapi-plus-budget-set")?.querySelector(".dsapi-plus-budget-input");
              const value = parseFloat(input?.value);
              if (!input || !Number.isFinite(value) || value < 0) {
                alert("请输入有效的月预算金额（≥0）。");
                return;
              }
              saveBudget(value);
              input.value = "";
              refresh(true);
            });
          });
        } else if (!isEmpty) {
          updateBudgetSectionDOM(budgetBar, budgetMetrics, todayCostText, avgDailyCostFormatted, monthCostFormatted);
        }
      }
    }

    const summaryEl = panel.querySelector(".dsapi-plus-summary");
    if (summaryEl) {
      summaryEl.innerHTML =
        summaryItem("今日消费", todayCostText, "", todayCostDetail) +
        summaryItem("时段费用", periodCostText, "", costDetail) +
        summaryItem("平均消费", formatCnyAmount(averageCostPerBillion), "/亿", averageCostDetail) +
        summaryItem("时段用量", formatInteger(tokenTotal), "Tokens", usageDetail) +
        summaryItem("预估可用", estimatedAvailableTokens ? formatInteger(estimatedAvailableTokens) : "无法估算", estimatedAvailableTokens ? "Tokens" : "");
    }

    const headingValues = panel.querySelectorAll(".dsapi-plus-chart-heading-value");
    const headingTexts = [
      formatInteger(amount.aggregate.request),
      formatInteger(tokenTotal),
      formatPercent(cacheHitRate(amount.aggregate)),
      `缓存命中 ${formatPercent(cacheHitRate(amount.aggregate))}`,
      sortedModels.length ? `${sortedModels.length} 个活跃模型` : "暂无模型用量",
    ];
    headingValues.forEach((el, i) => {
      if (headingTexts[i] != null) el.textContent = headingTexts[i];
    });

    const detailLayout = panel.querySelector(".dsapi-plus-detail-layout");
    if (detailLayout && detailLayout.children[0]) {
      detailLayout.children[0].innerHTML = sortedModels.length
        ? renderModelTable(sortedModels, cost)
        : '<div class="dsapi-plus-message">当前月份暂无请求或 Token 用量。</div>';
    }

    const donut = panel.querySelector(".dsapi-plus-model-donut");
    if (donut) {
      const frame = donut.querySelector(".dsapi-plus-chart-frame");
      if (frame) {
        const hasChart = !!frame.querySelector('[data-dsapi-chart="models"]');
        if (sortedModels.length && !hasChart) {
          frame.innerHTML = '<div class="dsapi-plus-chart" data-dsapi-chart="models"></div>';
        } else if (!sortedModels.length && hasChart) {
          frame.innerHTML = '<div class="dsapi-plus-message">当前月份暂无模型用量。</div>';
        }
      }
    }
  }

  function updateBudgetSectionDOM(budgetBar, metrics, todayCostText, avgDailyCostFormatted, monthCostFormatted) {
    const { monthlyBudget, dailyBudget, todayPct, avgPct, monthPct, timePct, daysInMonth, daysElapsed } = metrics;

    // 更新信息行
    const infoEl = budgetBar.querySelector(".dsapi-plus-budget-info");
    if (infoEl) {
      infoEl.textContent = `月预算 ${formatCnyAmount(monthlyBudget)} · 日均 ${formatCnyAmount(dailyBudget)} · 已过 ${daysElapsed}/${daysInMonth} 天`;
    }

    const paceLabel = monthPct > timePct ? "⚠ 快于时间进度" : monthPct < timePct ? "✓ 慢于时间进度" : "≈ 与时间同步";

    // 更新三个转盘
    const gauges = budgetBar.querySelectorAll(".dsapi-plus-budget-gauge");
    if (gauges.length >= 3) {
      updateBudgetRingDOM(gauges[0], monthPct, "本月消耗进度",
        `已用 ${escapeHtml(monthCostFormatted)} / ${formatCnyAmount(monthlyBudget)} · ${paceLabel}`);
      updateBudgetRingDOM(gauges[1], todayPct, "今日消耗占比",
        `今日 ${escapeHtml(todayCostText)} · 每日预算 ${formatCnyAmount(dailyBudget)}`);
      updateBudgetRingDOM(gauges[2], avgPct, "日均消耗占比",
        `日均 ${escapeHtml(avgDailyCostFormatted)} · 每日预算 ${formatCnyAmount(dailyBudget)}`);
    }
  }

  function updateBudgetRingDOM(gaugeEl, pct, title, subtitle) {
    const color = gaugeColor(pct);
    const r = 46;
    const semiCirc = Math.PI * r;
    const offset = semiCirc * (1 - Math.min(pct, 100) / 100);
    const displayPct = pct > 999 ? "∞" : formatDecimal(Math.min(pct, 999), 1);

    const fillPath = gaugeEl.querySelector(".dsapi-plus-budget-ring-fill");
    if (fillPath) {
      fillPath.setAttribute("stroke-dashoffset", offset);
      fillPath.setAttribute("stroke", color);
    }
    const pctText = gaugeEl.querySelector(".dsapi-plus-budget-pct");
    if (pctText) pctText.textContent = displayPct + "%";
    const labelEl = gaugeEl.querySelector(".dsapi-plus-budget-gauge-label");
    if (labelEl) labelEl.textContent = title;
    const subEl = gaugeEl.querySelector(".dsapi-plus-budget-gauge-sub");
    if (subEl) subEl.innerHTML = subtitle;
  }

  function updateChartsData(panelData) {
    if (state.tooltipActive) {
      state.pendingPanelData = panelData;
      return;
    }
    const remaining = [];
    for (const entry of state.charts) {
      const option = buildChartOption(entry.key, panelData);
      if (!option || entry.instance.isDisposed()) {
        if (!entry.instance.isDisposed()) entry.instance.dispose();
        continue;
      }
      entry.instance.setOption(option, { notMerge: true });
      remaining.push(entry);
    }
    state.charts = remaining;
  }

  function initCharts(panel, panelData) {
    getEcharts()
      .then((echarts) => {
        if (!panel.isConnected) return;

        const keys = ["requests", "tokens", "cacheRate", "composition", "models"];
        for (const key of keys) {
          const container = panel.querySelector(`[data-dsapi-chart="${key}"]`);
          const option = buildChartOption(key, panelData);
          if (!container || !option) continue;
          const instance = echarts.init(container, null, { renderer: "svg" });
          const zr = instance.getZr();
          zr.on("mousemove", (event) => {
            startTooltipKeeper(instance, event);
          });
          zr.on("globalout", () => {
            if (stopTooltipKeeper(instance)) {
              flushPendingChartUpdates();
            }
          });
          instance.setOption(option);
          state.charts.push({ key, instance });
        }

        state.chartResizeObserver = new ResizeObserver(() => {
          for (const { instance } of state.charts) instance.resize();
        });
        state.chartResizeObserver.observe(panel);
      })
      .catch((error) => {
        console.error("[DeepSeek Usage Panel Plus] ECharts init failed", error);
      });
  }

  function buildRequestChartOption(days) {
    const option = chartBaseOption();
    const x = days.map((day) => day.date);
    option.xAxis.data = x;
    option.tooltip.formatter = (params) => {
      const item = params[0];
      const day = days[item.dataIndex] || {};
      const modelRows = (day.models || [])
        .filter((model) => model.request > 0)
        .sort((a, b) => b.request - a.request)
        .map((model, index) => ({
          color: chartPalette(index),
          label: model.model,
          value: formatInteger(model.request),
        }));
      return tooltipHtml(item.axisValue, modelRows.length ? modelRows : [
        { color: "#0C70F3", label: "API 请求次数汇总", value: formatInteger(item.value) },
      ]);
    };
    option.series = [
      {
        data: days.map((day) => day.request),
        type: "line",
        smooth: true,
        showSymbol: false,
        itemStyle: { color: "#0C70F3" },
        lineStyle: { color: "#0C70F3", width: 1.5 },
        areaStyle: { color: "rgba(112, 178, 254, 0.7)" },
        emphasis: { disabled: true },
      },
    ];
    return option;
  }

  function buildCacheRateChartOption(days) {
    const option = chartBaseOption();
    option.xAxis.data = days.map((day) => day.date);
    option.yAxis.axisLabel.formatter = (value) => `${formatDecimal(value * 100, 0)}%`;
    option.yAxis.max = 1;
    option.tooltip.formatter = (params) => {
      const item = params[0];
      const day = days[item.dataIndex] || {};
      return tooltipHtml(item.axisValue, [
        { color: "#0C70F3", label: "缓存命中率", value: formatPercent(item.value) },
        { color: "#60B3FE", label: "缓存命中 Tokens", value: formatInteger(day.promptHit || 0) },
        { color: "#A0DCFD", label: "输入 Tokens", value: formatInteger((day.promptHit || 0) + (day.promptMiss || 0)) },
      ]);
    };
    option.series = [
      {
        data: days.map((day) => {
          const total = day.promptHit + day.promptMiss;
          return total > 0 ? day.promptHit / total : 0;
        }),
        type: "line",
        smooth: true,
        showSymbol: false,
        itemStyle: { color: "#0C70F3" },
        lineStyle: { color: "#0C70F3", width: 1.5 },
        areaStyle: { color: "rgba(112, 178, 254, 0.7)" },
        emphasis: { disabled: true },
      },
    ];
    return option;
  }

  function buildTokensChartOption(days) {
    const option = chartBaseOption();
    option.xAxis.data = days.map((day) => day.date);
    option.tooltip.formatter = (params) => {
      const rows = params
        .slice()
        .reverse()
        .map((item) => ({ color: item.color, label: item.seriesName, value: `${formatInteger(item.value)} tokens` }));
      return tooltipHtml(params[0]?.axisValue || "", rows);
    };
    option.series = [
      tokenBarSeries("输出 Tokens", days.map((day) => day.response), "#0C70F3"),
      tokenBarSeries("输入未缓存", days.map((day) => day.promptMiss), "#60B3FE"),
      tokenBarSeries("输入缓存命中", days.map((day) => day.promptHit), "#A0DCFD"),
    ];
    return option;
  }

  function tokenBarSeries(name, data, color) {
    return {
      name,
      data,
      type: "bar",
      stack: "tokens",
      barMaxWidth: 12,
      itemStyle: { color },
      emphasis: { disabled: true },
    };
  }

  function buildCompositionChartOption(aggregate) {
    return buildHorizontalBarOption([
      { name: "输出 Tokens", value: aggregate.response, color: "#0C70F3" },
      { name: "输入未缓存", value: aggregate.promptMiss, color: "#60B3FE" },
      { name: "输入缓存命中", value: aggregate.promptHit, color: "#A0DCFD" },
    ]);
  }

  function buildModelsChartOption(models) {
    if (!models.length) return null;
    const textColor = getChartTextColor();
    return {
      animation: false,
      tooltip: {
        confine: true,
        trigger: "item",
        ...tooltipInteractionOption(),
        extraCssText: getTooltipCss(),
        formatter: (params) => tooltipHtml(params.name, [
          { color: params.color, label: "Tokens", value: formatInteger(params.value) },
          { color: params.color, label: "占比", value: `${formatDecimal(params.percent, 2)}%` },
        ]),
      },
      legend: {
        type: "scroll",
        orient: "vertical",
        right: 8,
        top: "middle",
        width: 118,
        height: 118,
        itemWidth: 10,
        itemHeight: 10,
        textStyle: { color: textColor, fontSize: 11 },
      },
      series: [{
        type: "pie",
        radius: ["36%", "52%"],
        center: ["38%", "44%"],
        avoidLabelOverlap: true,
        label: { show: false },
        labelLine: { show: false },
        itemStyle: { borderWidth: 2, borderColor: "rgb(var(--ds-rgb-elevated, 255 255 255))" },
        data: models.map((model, index) => ({
          name: model.model,
          value: model.tokens,
          itemStyle: { color: chartPalette(index) },
        })),
        emphasis: { scale: true, scaleSize: 4 },
      }],
    };
  }

  function buildHorizontalBarOption(items) {
    const textColor = getChartTextColor();
    const gridColor = getChartGridColor();
    return {
      animation: false,
      grid: { left: 94, right: 56, top: 8, bottom: 8 },
      tooltip: {
        confine: true,
        trigger: "axis",
        ...tooltipInteractionOption(),
        axisPointer: { type: "shadow", shadowStyle: { color: isDarkMode() ? "rgba(255,255,255,0.06)" : "rgba(2,14,54,0.04)" } },
        extraCssText: getTooltipCss(),
        formatter: (params) => tooltipHtml(params[0]?.name || "", [
          { color: params[0]?.color || "#0C70F3", label: "Tokens", value: formatInteger(params[0]?.value || 0) },
        ]),
      },
      xAxis: {
        type: "value",
        splitNumber: 1,
        splitLine: { lineStyle: { color: gridColor } },
        axisLabel: { color: textColor, formatter: compactNumber },
      },
      yAxis: {
        type: "category",
        inverse: true,
        data: items.map((item) => item.name),
        axisTick: { show: false },
        axisLine: { show: false },
        axisLabel: {
          color: textColor,
          width: 86,
          overflow: "truncate",
        },
      },
      series: [{
        type: "bar",
        barMaxWidth: 12,
        data: items.map((item) => ({ value: item.value, itemStyle: { color: item.color } })),
        label: {
          show: true,
          position: "right",
          color: textColor,
          formatter: (params) => compactNumber(params.value),
        },
        emphasis: { disabled: true },
      }],
    };
  }

  function chartPalette(index) {
    return [
      "#0C70F3",
      "#60B3FE",
      "#A0DCFD",
      "#6E8BFF",
      "#7BCBFF",
      "#A7B8FF",
      "#54D2B6",
      "#B8E7FF",
    ][index % 8];
  }

  function tooltipHtml(title, rows) {
    const body = rows.map((row) => `
      <div style="display:flex;align-items:center;gap:8px;justify-content:space-between;color:rgb(var(--ds-rgb-label-2));font-size:var(--ds-font-size-sp);line-height:var(--ds-line-height-sp);">
        <span style="display:flex;align-items:center;gap:8px;">
          <span style="width:12px;height:12px;border-radius:2px;background:${row.color};display:inline-block;"></span>
          <span>${escapeHtml(row.label)}</span>
        </span>
        <span style="font-variant-numeric:tabular-nums;color:rgb(var(--ds-rgb-label-2));">${escapeHtml(row.value)}</span>
      </div>
    `).join("");
    return `
      <div style="display:flex;flex-direction:column;gap:8px;min-width:150px;">
        <div style="color:rgb(var(--ds-rgb-label-1));font-weight:var(--ds-font-weight-strong);font-size:var(--ds-font-size-sp);line-height:var(--ds-line-height-sp);">${escapeHtml(title)}</div>
        ${body}
      </div>
    `;
  }

  function costForModel(costBlocks, modelName) {
    const parts = [];
    for (const block of costBlocks) {
      const hit = (block.modelCosts || []).find((item) => item.model === modelName);
      if (!hit || !hit.amount) continue;
      parts.push(formatMoney({ currency: block.currency, amount: hit.amount }));
    }
    return parts.length ? parts.join(" + ") : "0";
  }

  function bindRefresh(panel) {
    const button = panel.querySelector(".dsapi-plus-refresh");
    if (button) button.addEventListener("click", () => refresh(true));

    const debugButton = panel.querySelector(".dsapi-plus-debug");
    if (debugButton && !debugButton.dataset.dsapiPlusBound) {
      debugButton.dataset.dsapiPlusBound = "1";
      debugButton.addEventListener("click", () => {
        const data = panel.__dsapiPlusData;
        if (!data) {
          console.log("[DeepSeek Usage+] 数据尚未加载，请先点刷新。");
          return;
        }
        console.group("[DeepSeek Usage+] 完整数据");
        console.log("原始 API 响应", data.raw);
        console.log("处理后 summary", data.summary);
        console.log("处理后 amount", data.amount);
        console.log("处理后 cost", data.cost);
        console.log("debug shapes", data.debug);
        console.log("lastPanelData", state.lastPanelData);
        console.groupEnd();
      });
    }

    const exportButton = panel.querySelector(".dsapi-plus-export");
    if (exportButton && !exportButton.dataset.dsapiPlusBound) {
      exportButton.dataset.dsapiPlusBound = "1";
      exportButton.addEventListener("click", () => {
        const data = panel.__dsapiPlusData;
        if (!data) { alert("数据尚未加载，请先等加载完成。"); return; }
        const blob = new Blob([JSON.stringify({
          exportedAt: new Date().toISOString(),
          period: data.period,
          rawApiResponses: data.raw,
          processed: {
            summary: data.summary,
            amount: data.amount,
            cost: data.cost,
          },
          panelData: state.lastPanelData,
          debugShapes: data.debug,
        }, null, 2)], { type: "application/json" });
        const url = URL.createObjectURL(blob);
        const a = document.createElement("a");
        a.href = url;
        a.download = `deepseek-usage-${String(data.period).replace(/[^0-9a-zA-Z-]/g, "-")}.json`;
        a.click();
        URL.revokeObjectURL(url);
      });
    }

    // 预算保存按钮 — 用事件委托，支持动态重建
    panel.querySelectorAll(".dsapi-plus-budget-save").forEach((btn) => {
      if (btn.dataset.dsapiPlusBound) return;
      btn.dataset.dsapiPlusBound = "1";
      btn.addEventListener("click", () => {
        const input = btn.closest(".dsapi-plus-budget-set")?.querySelector(".dsapi-plus-budget-input");
        const value = parseFloat(input?.value);
        if (!input || !Number.isFinite(value) || value < 0) {
          alert("请输入有效的月预算金额（≥0）。");
          return;
        }
        saveBudget(value);
        input.value = "";
        refresh(true);
      });
    });
  }

  function ensurePanel() {
    if (!isUsagePage()) return null;
    injectStyles();
    document.body.classList.add("dsapi-plus-page-wide");

    let panel = document.getElementById(PANEL_ID);
    const reference = findInsertionReference();
    if (!reference) return null;

    if (!panel) {
      panel = document.createElement("section");
      panel.id = PANEL_ID;
      panel.className = "dsapi-plus-panel";
    }

    if (!panel.isConnected || panel.parentNode !== reference.parentNode || panel.nextSibling !== reference) {
      reference.parentNode.insertBefore(panel, reference);
    }

    syncPanelDarkClass(panel);
    return panel;
  }

  function findInsertionReference() {
    const monthlyTitle = findExactTextElement("每月用量");
    if (monthlyTitle) return climbToSectionRow(monthlyTitle);

    const usageTitle = findExactTextElement("用量信息");
    if (usageTitle && usageTitle.parentElement) {
      return usageTitle.nextElementSibling || usageTitle.parentElement.firstElementChild;
    }

    const main = document.querySelector("main");
    return main && main.firstElementChild ? main.firstElementChild : null;
  }

  function findExactTextElement(text) {
    const root = document.querySelector("main") || document.body;
    const elements = Array.from(root.querySelectorAll("div, span, h1, h2, h3, [role='heading']"));
    return elements.find((element) => {
      if (element.id === PANEL_ID || element.closest(`#${PANEL_ID}`)) return false;
      const value = (element.textContent || "").trim();
      return value === text;
    });
  }

  function climbToSectionRow(element) {
    let node = element;
    for (let i = 0; i < 4 && node.parentElement; i += 1) {
      const parent = node.parentElement;
      const text = (parent.textContent || "").trim();
      if (text.includes("每月用量") && parent.children.length > 1) return parent;
      node = parent;
    }
    return element;
  }

  async function refresh(force) {
    try {
      if (!isUsagePage()) return;
      const panel = ensurePanel();
      if (!panel) return;

      const period = getSelectedPeriod();
      debugLog("refresh 开始", { period, force, requestId: state.requestId + 1 });

      state.selectedPeriod = period;
      panel.dataset.loaded = "loading";
      const requestId = ++state.requestId;
      const startedAt = Date.now();
      state.loadingSince = startedAt;
      renderSkeleton(panel, period);

      state.abortController?.abort();
      const controller = new AbortController();
      state.abortController = controller;
      const { signal } = controller;
      let timedOut = false;
      const timeoutId = window.setTimeout(() => {
        timedOut = true;
        controller.abort();
      }, 20000);

      try {
        const data = await loadData(signal, force);
        if (requestId !== state.requestId) return;
        panel.dataset.loaded = "1";
        debugLog("refresh 完成", { period, source: data.debug?.source, elapsedMs: Date.now() - startedAt });
        renderPanel(panel, data);
      } catch (error) {
        if (requestId !== state.requestId) return;
        if (error?.name === "AbortError") {
          if (!timedOut) return;
          panel.dataset.loaded = "error";
          renderError(panel, period, new Error("请求超时（20 秒）"));
          resetAutoRefreshTimer();
          return;
        }
        panel.dataset.loaded = "error";
        renderError(panel, period, error);
        console.error("[DeepSeek Usage Panel Plus]", error);
      } finally {
        window.clearTimeout(timeoutId);
        if (state.abortController === controller) state.abortController = null;
      }
      resetAutoRefreshTimer();
    } catch (error) {
      // 兜底：任何环节异常都不能让面板静默卡死
      console.error("[DeepSeek Usage Panel Plus] refresh 异常", error);
      const panel = document.getElementById(PANEL_ID);
      if (panel && panel.dataset.loaded === "loading") {
        panel.dataset.loaded = "error";
        try { renderError(panel, getSelectedPeriod(), error); } catch (innerError) { /* 忽略 */ }
      }
    }
  }

  function scheduleRefresh(force, abortCurrent = false) {
    if (abortCurrent && state.abortController) {
      const controller = state.abortController;
      state.abortController = null;
      state.requestId += 1;
      controller.abort();
    }
    window.clearTimeout(state.refreshTimer);
    state.refreshTimer = window.setTimeout(() => refresh(force), 120);
  }

  function resetAutoRefreshTimer() {
    state.autoRefreshAt = Date.now() + AUTO_REFRESH_SECONDS * 1000;
  }

  function stopAutoRefresh() {
    if (state.autoRefreshTimer) {
      window.clearInterval(state.autoRefreshTimer);
      state.autoRefreshTimer = 0;
    }
    if (state.autoRefreshCountdown) {
      window.clearInterval(state.autoRefreshCountdown);
      state.autoRefreshCountdown = 0;
    }
  }

  function startAutoRefresh() {
    if (!state.autoRefreshStarted) {
      state.autoRefreshStarted = true;
    }
    stopAutoRefresh();
    resetAutoRefreshTimer();

    const interval = AUTO_REFRESH_SECONDS * 1000;
    state.autoRefreshTimer = window.setInterval(() => {
      if (!isUsagePage()) return;
      refresh(true);
    }, interval);

    updateAutoRefreshCountdown();
    state.autoRefreshCountdown = window.setInterval(updateAutoRefreshCountdown, 1000);
  }

  function updateAutoRefreshCountdown() {
    const status = document.querySelector(`#${PANEL_ID} .dsapi-plus-status`);
    if (!status || !state.autoRefreshTimer) return;
    const current = (status.textContent || "").replace(/ · .*自动刷新$/, "");
    const remaining = Math.max(0, (state.autoRefreshAt || 0) - Date.now());
    const threshold = AUTO_REFRESH_SECONDS * 100;
    if (remaining <= threshold) {
      status.textContent = `${current} · 即将自动刷新`;
    } else {
      const mins = Math.floor(remaining / 60000);
      const secs = Math.floor((remaining % 60000) / 1000);
      status.textContent = `${current} · ${mins}分${secs}秒后自动刷新`;
    }
  }

  function teardownUsage() {
    window.clearTimeout(state.refreshTimer);
    window.clearTimeout(state.mutationTimer);
    window.clearTimeout(state.routeTimer);
    window.clearInterval(state.pollTimer);
    state.pollTimer = 0;
    state.abortController?.abort();
    state.abortController = null;
    state.requestId += 1;
    state.loadingSince = 0;
    state.rangeDataCache.clear();
    state.officialAmount = null;
    state.officialCost = null;
    state.rangeStart = null;
    state.rangeEnd = null;
    if (state.observer) {
      state.observer.disconnect();
      state.observer = null;
    }
    if (state._themeObserver) {
      state._themeObserver.disconnect();
      state._themeObserver = null;
    }
    if (state._themeMq && state._themeHandler) {
      state._themeMq.removeEventListener("change", state._themeHandler);
      state._themeMq = null;
      state._themeHandler = null;
    }
    if (state._changeHandler) {
      document.removeEventListener("change", state._changeHandler);
      state._changeHandler = null;
    }
    disposeCharts();
    state.lastPanelData = null;
    state.selectedPeriod = "";
    state.booted = false;
    document.removeEventListener("keydown", onHotkey);
    const panel = document.getElementById(PANEL_ID);
    if (panel) panel.remove();
  }

  function startObservers() {
    if (state._changeHandler) document.removeEventListener("change", state._changeHandler);
    state._changeHandler = (event) => {
      const target = event.target;
      if (target instanceof HTMLSelectElement && /^\d{4}-\d{1,2}$/.test(target.value || "")) {
        scheduleRefresh(true);
      }
    };
    document.addEventListener("change", state._changeHandler);

    // 限频检查：官方页面渲染期间 mutation 会持续触发，若每次都重置 250ms 计时器，
    // 检查会被无限推迟到官方渲染完全稳定后（可能数秒），导致面板"停在旧状态"
    const runMutationCheck = () => {
      state.mutationTimer = 0;
      const panel = ensurePanel();
      if (!panel) return;
      // 加载中也必须检测：用户切换时段时要中止旧请求，否则会被旧范围永久卡住。
      applyDetectedRange(detectOfficialRangeFromDom());
      const period = getSelectedPeriod();
      if (period !== state.selectedPeriod || !panel.dataset.loaded) {
        debugLog("mutation 检查：触发刷新", { period, was: state.selectedPeriod, loaded: panel.dataset.loaded });
        scheduleRefresh(false);
      }
    };

    state.observer = new MutationObserver((mutations) => {
      const onlyPanelMutations = mutations.length > 0 && mutations.every((mutation) => {
        const target = mutation.target?.nodeType === 1 ? mutation.target : mutation.target?.parentElement;
        return target?.closest?.(`#${PANEL_ID}`);
      });
      if (onlyPanelMutations) return;
      if (state.mutationTimer) return;
      state.mutationTimer = window.setTimeout(runMutationCheck, 250);
    });

    // 兜底轮询：任何检测路径失效时，周期性主动读官方时段并恢复
    window.clearInterval(state.pollTimer);
    state.pollTimer = window.setInterval(() => {
      if (!isUsagePage()) return;
      const panel = document.getElementById(PANEL_ID);
      if (!panel) return;
      applyDetectedRange(detectOfficialRangeFromDom());
      if (panel.dataset.loaded === "loading") {
        // refresh 自己负责 20 秒超时；轮询只更新状态，避免与超时器并发重启。
        const status = panel.querySelector(".dsapi-plus-status");
        if (status) {
          const secs = Math.floor((Date.now() - state.loadingSince) / 1000);
          if (secs >= 1) status.textContent = `加载中 ${secs} 秒...`;
        }
        return;
      }
    }, 3000);

    state.observer.observe(document.body, { childList: true, characterData: true, subtree: true });
  }

  function onHotkey(e) {
    if (e.key !== " " && e.code !== "Space") return;
    if (!isUsagePage()) return;
    const tag = document.activeElement?.tagName;
    if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") return;
    if (document.activeElement?.isContentEditable) return;
    e.preventDefault();
    location.reload();
  }

  function bootUsage() {
    if (state.booted) return;
    state.booted = true;
    ensurePanel();
    startObservers();
    startThemeObserver();
    scheduleRefresh(true);
    document.addEventListener("keydown", onHotkey);
  }

  function handleRouteChange() {
    if (isUsagePage()) {
      bootUsage();
    } else if (state.booted) {
      teardownUsage();
    }
  }

  function installRouteObserver() {
    if (!state.historyHooked) {
      state.historyHooked = true;
      const notifyRouteChange = () => {
        window.clearTimeout(state.routeTimer);
        state.routeTimer = window.setTimeout(handleRouteChange, 50);
      };

      const wrapHistoryMethod = (name) => {
        const original = history[name];
        history[name] = function (...args) {
          const result = original.apply(this, args);
          notifyRouteChange();
          return result;
        };
      };

      wrapHistoryMethod("pushState");
      wrapHistoryMethod("replaceState");
      window.addEventListener("popstate", notifyRouteChange);
      window.addEventListener("hashchange", notifyRouteChange);
      new MutationObserver(notifyRouteChange).observe(document.documentElement, {
        childList: true,
        subtree: true,
      });
    }

    handleRouteChange();
  }

  function boot() {
    installFetchHook();
    installRouteObserver();
    startAutoRefresh();
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", boot, { once: true });
  } else {
    boot();
  }
})();
