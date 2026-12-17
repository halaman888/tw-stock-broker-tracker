(() => {
  const STORAGE_KEY_STOCKS = "tw_broker_tracker_stocks_v2";
  const STORAGE_KEY_BROKERS = "tw_broker_tracker_brokers_v2";
  const STORAGE_KEY_WINDOWS = "tw_broker_tracker_windows_v1";

  const DEFAULT_STOCKS = [
    { stock_id: "3653", stock_name: "健策" },
    { stock_id: "3715", stock_name: "定穎投控" },
  ];

  const DEFAULT_BROKERS = [
    { id: "9871", bhid: "9800", name: "元大-忠孝" },
    { id: "9A92", bhid: "9A00", name: "永豐金-萬盛" },
  ];

  const DEFAULT_CUSTOM_W = { w3: 5, w4: 10 };

  function clampDays(v, fallback) {
    const n = parseInt(v, 10);
    if (Number.isNaN(n)) return fallback;
    return Math.max(1, Math.min(120, n));
  }

  function loadJson(key, fallback) {
    try {
      const raw = localStorage.getItem(key);
      if (!raw) return structuredClone(fallback);
      const parsed = JSON.parse(raw);
      if (Array.isArray(fallback)) {
        return Array.isArray(parsed) && parsed.length ? parsed : structuredClone(fallback);
      }
      return parsed && typeof parsed === "object" ? parsed : structuredClone(fallback);
    } catch {
      return structuredClone(fallback);
    }
  }

  function loadFromUrlParams() {
    const params = new URLSearchParams(window.location.search);
    const rawStocks = params.get("stocks");
    const rawBrokers = params.get("brokers");
    const rawW3 = params.get("w3");
    const rawW4 = params.get("w4");

    const urlStocks = rawStocks
      ? rawStocks
          .split(/[,，、\s]+/)
          .map((s) => s.trim())
          .filter(Boolean)
          .map((q) => ({ stock_id: /^\d{4,6}[A-Za-z]?$/.test(q) ? q : "", stock_name: q, query: q }))
      : null;
    const urlBrokers = rawBrokers
      ? rawBrokers
          .split(/[,，、\s]+/)
          .map((b) => b.trim())
          .filter(Boolean)
          .map((b) => ({ id: b, bhid: "", name: b }))
      : null;
    const urlW3 = rawW3 ? clampDays(rawW3, DEFAULT_CUSTOM_W.w3) : null;
    const urlW4 = rawW4 ? clampDays(rawW4, DEFAULT_CUSTOM_W.w4) : null;
    return { urlStocks, urlBrokers, urlW3, urlW4 };
  }

  const { urlStocks, urlBrokers, urlW3, urlW4 } = loadFromUrlParams();
  const savedW = loadJson(STORAGE_KEY_WINDOWS, DEFAULT_CUSTOM_W);

  const state = {
    stocks: urlStocks && urlStocks.length ? urlStocks : loadJson(STORAGE_KEY_STOCKS, DEFAULT_STOCKS),
    brokers: urlBrokers && urlBrokers.length ? urlBrokers : loadJson(STORAGE_KEY_BROKERS, DEFAULT_BROKERS),
    w3: urlW3 ?? clampDays(savedW.w3, DEFAULT_CUSTOM_W.w3),
    w4: urlW4 ?? clampDays(savedW.w4, DEFAULT_CUSTOM_W.w4),
    activeWindows: [1, 3, 5, 10],
    staticMode: false,
    dataById: {},
    orderedIds: [],
    selectedStockId: null,
    selectedWindow: "1",
    loading: false,
    updatedAt: null,
  };
  state.activeWindows = [1, 3, state.w3, state.w4];

  // DOM refs
  const stockChipsEl = document.getElementById("stockChips");
  const stockInputEl = document.getElementById("stockInput");
  const stockAcEl = document.getElementById("stockAutocomplete");
  const brokerChipsEl = document.getElementById("brokerChips");
  const brokerInputEl = document.getElementById("brokerInput");
  const brokerAcEl = document.getElementById("brokerAutocomplete");
  const customW3El = document.getElementById("customW3Input");
  const customW4El = document.getElementById("customW4Input");
  const updateAllBtn = document.getElementById("updateAllBtn");
  const forceRefreshBtn = document.getElementById("forceRefreshBtn");
  const shareLinkBtn = document.getElementById("shareLinkBtn");
  const copyMarkdownBtn = document.getElementById("copyMarkdownBtn");
  const lastUpdatedTag = document.getElementById("lastUpdatedTag");
  const infoBannerEl = document.getElementById("infoBanner");
  const errorBannerEl = document.getElementById("errorBanner");
  const overviewStripEl = document.getElementById("overviewStrip");
  const detailContainerEl = document.getElementById("detailContainer");
  const toastEl = document.getElementById("toast");

  function getUniqueWindowKeys(winArr) {
    const out = [];
    (winArr || [1, 3, state.w3, state.w4]).forEach((w) => {
      const k = String(w);
      if (!out.includes(k)) out.push(k);
    });
    return out;
  }

  function winLabel(w) {
    const n = Number(w);
    return n === 1 ? "今日 (1日)" : `近 ${n} 日`;
  }

  function winShortLabel(w) {
    return `${Number(w)}日`;
  }

  function saveState() {
    try {
      localStorage.setItem(STORAGE_KEY_STOCKS, JSON.stringify(state.stocks));
      localStorage.setItem(STORAGE_KEY_BROKERS, JSON.stringify(state.brokers));
      localStorage.setItem(STORAGE_KEY_WINDOWS, JSON.stringify({ w3: state.w3, w4: state.w4 }));
    } catch {
      // ignore storage errors
    }
  }

  let toastTimer = null;
  function showToast(msg) {
    toastEl.textContent = msg;
    toastEl.classList.add("show");
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => toastEl.classList.remove("show"), 2600);
  }

  function escHtml(str) {
    return String(str ?? "")
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;");
  }

  function fmtLots(val, signed = false) {
    if (val === null || val === undefined || Number.isNaN(val)) return "待更新";
    const isInt = Math.abs(val - Math.round(val)) < 1e-6;
    const absStr = isInt
      ? Math.abs(Math.round(val)).toLocaleString("en-US")
      : Math.abs(val).toLocaleString("en-US", { minimumFractionDigits: 1, maximumFractionDigits: 1 });
    if (val === 0) return "0";
    if (!signed) return val < 0 ? `-${absStr}` : absStr;
    return val > 0 ? `+${absStr}` : `-${absStr}`;
  }

  function fmtPrice(val) {
    if (val === null || val === undefined) return "-";
    const hasDecimal = Math.abs(val - Math.round(val)) > 1e-6;
    return val.toLocaleString("en-US", {
      minimumFractionDigits: hasDecimal ? 1 : 0,
      maximumFractionDigits: 2,
    });
  }

  function signClass(val) {
    if (val === null || val === undefined || val === 0) return "txt-flat";
    return val > 0 ? "txt-buy" : "txt-sell";
  }

  function renderStockChips() {
    stockChipsEl.innerHTML = state.stocks
      .map(
        (s, idx) => `
        <span class="chip" data-idx="${idx}">
          <span>${escHtml(s.stock_name || s.query)}</span>
          ${s.stock_id ? `<span class="chip-code">${escHtml(s.stock_id)}</span>` : ""}
          <button type="button" class="chip-remove" data-remove-stock="${idx}" aria-label="移除 ${escHtml(s.stock_name || s.query)}">&times;</button>
        </span>`
      )
      .join("");
  }

  function renderBrokerChips() {
    brokerChipsEl.innerHTML = state.brokers
      .map(
        (b, idx) => `
        <span class="chip chip-watch">
          <span>${escHtml(b.name)}</span>
          <span class="chip-code">${escHtml(b.id)}</span>
          <button type="button" class="chip-remove" data-remove-broker="${idx}" aria-label="移除 ${escHtml(b.name)}">&times;</button>
        </span>`
      )
      .join("");
  }

  function syncWindowInputs() {
    customW3El.value = String(state.w3);
    customW4El.value = String(state.w4);
  }

  function readWindowInputs() {
    state.w3 = clampDays(customW3El.value, DEFAULT_CUSTOM_W.w3);
    state.w4 = clampDays(customW4El.value, DEFAULT_CUSTOM_W.w4);
    syncWindowInputs();
    state.activeWindows = [1, 3, state.w3, state.w4];
    saveState();
  }

  function addStockTokensFromInput() {
    const raw = stockInputEl.value.trim();
    if (!raw) return false;
    const parts = raw.split(/[,，、\s;；\n]+/).map((p) => p.trim()).filter(Boolean);
    let added = false;
    for (const part of parts) {
      const exists = state.stocks.some(
        (s) => s.stock_id === part || s.stock_name === part || s.query === part
      );
      if (!exists) {
        state.stocks.push({ stock_id: "", stock_name: part, query: part });
        added = true;
      }
    }
    stockInputEl.value = "";
    closeMenu(stockAcEl);
    if (added) {
      saveState();
      renderStockChips();
    }
    return added;
  }

  function addResolvedStock(item) {
    const exists = state.stocks.some((s) => s.stock_id === item.stock_id);
    if (!exists) {
      state.stocks.push({ stock_id: item.stock_id, stock_name: item.stock_name });
      saveState();
      renderStockChips();
    }
    stockInputEl.value = "";
    closeMenu(stockAcEl);
    stockInputEl.focus();
  }

  function addResolvedBroker(item) {
    const exists = state.brokers.some((b) => b.id === item.id);
    if (!exists) {
      state.brokers.push({ id: item.id, bhid: item.bhid, name: item.name });
      saveState();
      renderBrokerChips();
      showToast(`已新增關注分點：${item.name} (${item.id})，請點「一次更新全部」刷新`);
    }
    brokerInputEl.value = "";
    closeMenu(brokerAcEl);
  }

  function closeMenu(menuEl) {
    menuEl.classList.remove("open");
    menuEl.innerHTML = "";
  }

  function setupAutocomplete(inputEl, menuEl, endpoint, renderItem, onSelect) {
    let debounceTimer = null;
    let currentItems = [];
    let activeIdx = -1;

    function highlight() {
      menuEl.querySelectorAll(".ac-item").forEach((n, i) => n.classList.toggle("active", i === activeIdx));
    }

    inputEl.addEventListener("input", () => {
      if (state.staticMode) return;
      const q = inputEl.value.trim();
      clearTimeout(debounceTimer);
      if (!q || /[,，、\s;；]/.test(q)) {
        closeMenu(menuEl);
        return;
      }
      debounceTimer = setTimeout(async () => {
        try {
          const resp = await fetch(`${endpoint}?q=${encodeURIComponent(q)}`);
          if (!resp.ok) { closeMenu(menuEl); return; }
          const data = await resp.json();
          currentItems = data.results || [];
          activeIdx = -1;
          if (!currentItems.length) {
            closeMenu(menuEl);
            return;
          }
          menuEl.innerHTML = currentItems.map((item, idx) => renderItem(item, idx)).join("");
          menuEl.classList.add("open");
        } catch {
          closeMenu(menuEl);
        }
      }, 160);
    });

    inputEl.addEventListener("keydown", (e) => {
      const isOpen = menuEl.classList.contains("open") && currentItems.length > 0;
      if (e.key === "ArrowDown" && isOpen) {
        e.preventDefault();
        activeIdx = (activeIdx + 1) % currentItems.length;
        highlight();
      } else if (e.key === "ArrowUp" && isOpen) {
        e.preventDefault();
        activeIdx = (activeIdx - 1 + currentItems.length) % currentItems.length;
        highlight();
      } else if (e.key === "Enter") {
        e.preventDefault();
        if (isOpen && activeIdx >= 0) {
          onSelect(currentItems[activeIdx]);
        } else if (inputEl === stockInputEl) {
          const added = addStockTokensFromInput();
          if (added || state.stocks.length) runBatchUpdate(false);
        } else if (isOpen && currentItems.length > 0) {
          onSelect(currentItems[0]);
        }
      } else if (e.key === "Escape") {
        closeMenu(menuEl);
      } else if (e.key === "Backspace" && inputEl === stockInputEl && !inputEl.value && state.stocks.length) {
        state.stocks.pop();
        saveState();
        renderStockChips();
      }
    });

    menuEl.addEventListener("mousedown", (e) => {
      const itemEl = e.target.closest(".ac-item");
      if (!itemEl) return;
      e.preventDefault();
      const idx = Number(itemEl.dataset.idx);
      if (currentItems[idx]) onSelect(currentItems[idx]);
    });

    document.addEventListener("click", (e) => {
      if (!menuEl.contains(e.target) && e.target !== inputEl) closeMenu(menuEl);
    });
  }

  function applyPayload(payload, isStatic) {
    state.staticMode = Boolean(isStatic);
    if (Array.isArray(payload.window_days) && payload.window_days.length >= 4) {
      state.activeWindows = payload.window_days;
      state.w3 = payload.window_days[2];
      state.w4 = payload.window_days[3];
      syncWindowInputs();
    }
    if (Array.isArray(payload.stocks) && payload.stocks.length) {
      const resolvedMap = new Map(payload.stocks.map((s) => [s.stock_id, s]));
      state.dataById = Object.fromEntries(resolvedMap.entries());
      state.orderedIds = payload.stocks.map((s) => s.stock_id);
      state.stocks = payload.stocks.map((s) => ({
        stock_id: s.stock_id,
        stock_name: s.stock_name,
      }));
      if (Array.isArray(payload.watch_brokers) && payload.watch_brokers.length) {
        state.brokers = payload.watch_brokers;
      }
      if (!isStatic) saveState();
      renderStockChips();
      renderBrokerChips();
    }
    if (payload.errors && payload.errors.length) {
      showError(payload.errors.map((e) => e.message).join("；"));
    }

    const validKeys = getUniqueWindowKeys(state.activeWindows);
    if (state.selectedWindow !== "all" && !validKeys.includes(state.selectedWindow)) {
      state.selectedWindow = validKeys[0] || "1";
    }

    state.updatedAt = payload.updated_at_tw;
    lastUpdatedTag.textContent = `更新時間：${state.updatedAt} (台灣時間)`;

    if (!state.selectedStockId || !state.dataById[state.selectedStockId]) {
      state.selectedStockId = state.orderedIds[0] || null;
    }

    if (isStatic) {
      infoBannerEl.innerHTML =
        `目前為 <strong>GitHub Pages 每日自動更新靜態版</strong>（每交易日台灣時間 18:35 由 GitHub Actions 自動更新）。如需在網頁直接輸入任意股票或即時修改統計天數，請透過 ` +
        `<a href="https://vercel.com/new/clone?repository-url=https://github.com/halaman888/tw-stock-broker-tracker" target="_blank" rel="noopener">一鍵部署到 Vercel（免費）</a>` +
        ` 或使用您的 Google Apps Script 動態網頁。`;
      infoBannerEl.classList.add("show");
    } else {
      infoBannerEl.classList.remove("show");
    }

    renderOverviewStrip();
    renderStockDetail();
  }

  async function runBatchUpdate(force = false) {
    readWindowInputs();
    addStockTokensFromInput();

    if (!state.stocks.length) {
      showError("請先輸入至少一檔股票名稱或代號（例如：健策、定穎）。");
      return;
    }

    hideError();
    state.loading = true;
    setButtonsLoading(true);
    if (!state.orderedIds.length) {
      detailContainerEl.innerHTML = `
        <div class="loading-state">
          <div class="spinner"></div>
          <p style="margin:12px 0 0;font-weight:600;">正在同步抓取 ${state.stocks.length} 檔股票的最新分點與三大法人籌碼…</p>
        </div>`;
    }

    const queries = state.stocks.map((s) => s.stock_id || s.stock_name || s.query);

    const isGithubPages = window.location.hostname.endsWith(".github.io");

    try {
      if (isGithubPages) {
        const staticResp = await fetch(`./data/latest.json?t=${Date.now()}`);
        if (!staticResp.ok) throw new Error("無法載入每日靜態分點資料檔");
        const staticPayload = await staticResp.json();
        applyPayload(staticPayload, true);
        showToast("已載入 GitHub Pages 每日最新分點快照");
        return;
      }

      const resp = await fetch("/api/query", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          stocks: queries,
          watch_brokers: state.brokers,
          w3: state.w3,
          w4: state.w4,
          force,
        }),
      });
      const text = await resp.text();
      let payload = null;
      try {
        payload = JSON.parse(text);
      } catch {
        payload = null;
      }
      if (!resp.ok || !payload) {
        throw new Error((payload && payload.error) || `API 回應異常 (HTTP ${resp.status})`);
      }
      applyPayload(payload, false);
      showToast(`已更新 ${state.orderedIds.length} 檔股票分點資料`);
    } catch (err) {
      showError(`更新失敗：${err.message}`);
    } finally {
      state.loading = false;
      setButtonsLoading(false);
    }
  }

  function setButtonsLoading(loading) {
    updateAllBtn.disabled = loading;
    forceRefreshBtn.disabled = loading;
    updateAllBtn.innerHTML = loading ? `<span class="spinner"></span> 更新中…` : "一次更新全部";
  }

  function showError(msg) {
    errorBannerEl.textContent = msg;
    errorBannerEl.classList.add("show");
  }

  function hideError() {
    errorBannerEl.textContent = "";
    errorBannerEl.classList.remove("show");
  }

  function renderOverviewStrip() {
    if (!state.orderedIds.length) {
      overviewStripEl.innerHTML = "";
      return;
    }

    overviewStripEl.innerHTML = state.orderedIds
      .map((sid) => {
        const d = state.dataById[sid];
        const isActive = sid === state.selectedStockId;
        const winArr = d.window_days || state.activeWindows;
        const w1k = String(winArr[0] || 1);
        const w3k = String(winArr[2] || state.w3);
        const w4k = String(winArr[3] || state.w4);

        const pctStr =
          d.latest_pct_change !== null && d.latest_pct_change !== undefined
            ? `${d.latest_pct_change > 0 ? "+" : ""}${d.latest_pct_change.toFixed(2)}%`
            : "";
        const spStr =
          d.latest_spread !== null && d.latest_spread !== undefined
            ? `${d.latest_spread > 0 ? "+" : ""}${fmtPrice(d.latest_spread)}`
            : "";

        const watchRows = (d.watch_brokers || [])
          .map((wb) => {
            const n1 = wb.windows[w1k]?.net_lots ?? 0;
            const n3 = wb.windows[w3k]?.net_lots ?? 0;
            const n4 = wb.windows[w4k]?.net_lots ?? 0;
            return `
              <div class="stc-watch-row">
                <span class="stc-watch-name">${escHtml(wb.name)}</span>
                <span class="stc-watch-vals num">
                  <span class="${signClass(n1)}">${winShortLabel(w1k)} ${fmtLots(n1, true)}</span>
                  <span class="${signClass(n3)}">${winShortLabel(w3k)} ${fmtLots(n3, true)}</span>
                  <span class="${signClass(n4)}">${winShortLabel(w4k)} ${fmtLots(n4, true)}</span>
                </span>
              </div>`;
          })
          .join("");

        return `
          <button type="button" class="stock-tab-card ${isActive ? "active" : ""}" data-select-stock="${escHtml(sid)}">
            <div class="stc-top">
              <div class="stc-title">
                <span class="stc-name">${escHtml(d.stock_name)}</span>
                <span class="stc-code">${escHtml(d.stock_id)}</span>
              </div>
              <div class="stc-price-wrap num ${signClass(d.latest_spread)}">
                <span class="stc-price">${fmtPrice(d.latest_close)}</span>
                <span class="stc-change">${spStr} (${pctStr})</span>
              </div>
            </div>
            <div class="stc-meta">
              <span>分點最新：${escHtml(d.latest_broker_date)}</span>
              <span class="num">成交量 ${fmtLots(d.latest_volume_lots)} 張</span>
            </div>
            ${watchRows ? `<div class="stc-watch-grid">${watchRows}</div>` : ""}
          </button>`;
      })
      .join("");
  }

  function renderWatchSvgChart(dailyDesc) {
    const rows = [...dailyDesc].reverse();
    const maxAbs = Math.max(1, ...rows.map((r) => Math.abs(r.net_lots || 0)));
    const width = 420;
    const height = 132;
    const padX = 12;
    const midY = 58;
    const maxBarH = 36;
    const slotW = (width - padX * 2) / Math.max(1, rows.length);
    const barW = Math.max(12, slotW - 10);

    const bars = rows
      .map((r, i) => {
        const net = r.net_lots || 0;
        const x = padX + i * slotW + (slotW - barW) / 2;
        const h = net === 0 ? 2 : Math.max(4, Math.round((Math.abs(net) / maxAbs) * maxBarH));
        const y = net >= 0 ? midY - h : midY;
        const fill = net > 0 ? "#c92a2a" : net < 0 ? "#137a4b" : "#cbd5e1";
        const label = r.date.slice(5);
        const valY = net >= 0 ? y - 4 : y + h + 11;
        const tooltip = `${r.date}｜收盤 ${fmtPrice(r.close)}｜買 ${fmtLots(r.buy_lots)} / 賣 ${fmtLots(r.sell_lots)}｜淨 ${fmtLots(net, true)} 張`;
        return `
          <g>
            <title>${escHtml(tooltip)}</title>
            <rect x="${x.toFixed(1)}" y="${y.toFixed(1)}" width="${barW.toFixed(1)}" height="${h.toFixed(1)}" rx="2.5" fill="${fill}" opacity="${net === 0 ? 0.5 : 0.9}" />
            ${
              net !== 0
                ? `<text x="${(x + barW / 2).toFixed(1)}" y="${valY.toFixed(1)}" text-anchor="middle" font-family="JetBrains Mono, monospace" font-size="9.5" font-weight="600" fill="${fill}">${fmtLots(net, true)}</text>`
                : ""
            }
            <text x="${(x + barW / 2).toFixed(1)}" y="${height - 5}" text-anchor="middle" font-family="JetBrains Mono, monospace" font-size="9" fill="#757f8d">${label}</text>
          </g>`;
      })
      .join("");

    return `
      <svg class="wc-svg" viewBox="0 0 ${width} ${height}" preserveAspectRatio="xMidYMid meet" role="img" aria-label="近 10 日分點買賣超長條圖">
        <line x1="${padX}" y1="${midY}" x2="${width - padX}" y2="${midY}" stroke="#cdd2c9" stroke-width="1" stroke-dasharray="3 2" />
        ${bars}
      </svg>`;
  }

  function renderStockDetail() {
    const d = state.selectedStockId ? state.dataById[state.selectedStockId] : null;
    if (!d) {
      detailContainerEl.innerHTML = `
        <div class="empty-state">
          <p style="margin:0;font-weight:600;">尚無股票資料，請於上方輸入股票名稱或代號並點擊「一次更新全部」。</p>
        </div>`;
      return;
    }

    const winArr = d.window_days || state.activeWindows;
    const uniqueWinKeys = getUniqueWindowKeys(winArr);
    const watchedNames = new Set((d.watch_brokers || []).map((b) => b.name));
    const pctStr =
      d.latest_pct_change !== null && d.latest_pct_change !== undefined
        ? `${d.latest_pct_change > 0 ? "+" : ""}${d.latest_pct_change.toFixed(2)}%`
        : "-";
    const spStr =
      d.latest_spread !== null && d.latest_spread !== undefined
        ? `${d.latest_spread > 0 ? "+" : ""}${fmtPrice(d.latest_spread)}`
        : "-";

    const latestInst = d.recent_prices?.[0];
    const dateMismatchWarn =
      d.latest_price_date !== d.latest_broker_date
        ? `<div class="error-banner show" style="background:var(--watch-bg);border-color:var(--watch-border);color:var(--watch-text);">
             提醒：今日 (${escHtml(d.latest_price_date)}) 盤後分點尚未公布（證交所通常於 16:30–17:00 更新），以下分點以最新已公布日 <strong>${escHtml(d.latest_broker_date)}</strong> 為基準。
           </div>`
        : "";

    const watchCardsHtml = (d.watch_brokers || [])
      .map((wb, idx) => {
        const lastKey = String(winArr[3] || uniqueWinKeys[uniqueWinKeys.length - 1]);
        const lastW = wb.windows[lastKey] || { buy_lots: 0, sell_lots: 0, net_lots: 0 };

        let activeRank = null;
        let activeRankLabel = "";
        for (const k of uniqueWinKeys) {
          if (wb.windows[k]?.rank_info) {
            activeRank = wb.windows[k].rank_info;
            activeRankLabel = k === "1" ? "今日" : `${k}日`;
            break;
          }
        }
        const rankPill = activeRank
          ? `<span class="wc-rank-pill ${activeRank.side === "buy" ? "wc-rank-buy" : "wc-rank-sell"}">
               ${activeRankLabel}${activeRank.side === "buy" ? "買超" : "賣超"}第 ${activeRank.rank} 名
             </span>`
          : `<span class="dh-badge">近${lastKey}日 買 ${fmtLots(lastW.buy_lots)} / 賣 ${fmtLots(lastW.sell_lots)} 張</span>`;

        const metricBoxes = winArr
          .map((wVal) => {
            const k = String(wVal);
            const stat = wb.windows[k] || { net_lots: 0 };
            const avgBuy = stat.avg_buy_price;
            const avgText =
              avgBuy !== null && avgBuy !== undefined ? `估均買 ${fmtPrice(avgBuy)}` : "估均買 —";
            const avgTip =
              avgBuy !== null && avgBuy !== undefined
                ? `依區間各日買進張數 × 當日均價 (高+低+收)/3 加權估算：${fmtPrice(avgBuy)} 元`
                : "區間內無買進紀錄";
            return `
              <div class="wc-metric-box">
                <span class="wc-metric-label">${winLabel(wVal)}</span>
                <span class="wc-metric-val num ${signClass(stat.net_lots)}">${fmtLots(stat.net_lots, true)} 張</span>
                <span class="wc-metric-sub num" title="${escHtml(avgTip)}">${avgText}</span>
              </div>`;
          })
          .join("");

        const dailyRows = (wb.daily || [])
          .map(
            (r) => `
            <tr>
              <td class="left num">${escHtml(r.date)}</td>
              <td class="num">${fmtPrice(r.close)}</td>
              <td class="num" style="color:var(--ink-secondary);">${fmtPrice(r.avg_price ?? r.close)}</td>
              <td class="num">${fmtLots(r.buy_lots)}</td>
              <td class="num">${fmtLots(r.sell_lots)}</td>
              <td class="num ${signClass(r.net_lots)}" style="font-weight:700;">${fmtLots(r.net_lots, true)}</td>
            </tr>`
          )
          .join("");

        return `
          <article class="watch-card">
            <div class="wc-header">
              <div class="wc-name">
                <span>${escHtml(wb.name)}</span>
                <span class="wc-id">${escHtml(wb.id)}</span>
              </div>
              ${rankPill}
            </div>
            <div class="wc-metrics">${metricBoxes}</div>
            <div class="wc-chart-wrap">
              <div class="wc-chart-title">
                <span>近 10 個交易日淨買賣超（張）</span>
                <span>滑鼠移至柱狀看明細</span>
              </div>
              ${renderWatchSvgChart(wb.daily || [])}
            </div>
            <button type="button" class="wc-details-toggle" data-toggle-daily="daily-${idx}">
              展開近 10 日逐日進出表格 ▾
            </button>
            <div id="daily-${idx}" class="wc-daily-table-wrap">
              <table class="data-table">
                <thead>
                  <tr>
                    <th class="left">日期</th>
                    <th>收盤</th>
                    <th title="(最高+最低+收盤)/3">均價</th>
                    <th>買進</th>
                    <th>賣出</th>
                    <th>買賣超</th>
                  </tr>
                </thead>
                <tbody>${dailyRows}</tbody>
              </table>
            </div>
          </article>`;
      })
      .join("");

    const windowsToRender = state.selectedWindow === "all" ? uniqueWinKeys : [state.selectedWindow];
    const top10Html = windowsToRender
      .map((wKey) => renderTop10Block(d.windows[wKey], wKey, watchedNames, d.latest_close))
      .join("");

    const instRows = (d.recent_prices || [])
      .map(
        (p) => `
        <tr>
          <td class="left num">${escHtml(p.date)}</td>
          <td class="num" style="font-weight:600;">${fmtPrice(p.close)}</td>
          <td class="num ${signClass(p.spread)}">${p.spread !== null ? (p.spread > 0 ? `+${fmtPrice(p.spread)}` : fmtPrice(p.spread)) : "-"}</td>
          <td class="num">${fmtLots(p.volume_lots)}</td>
          <td class="num ${signClass(p.foreign_lots)}">${fmtLots(p.foreign_lots, true)}</td>
          <td class="num ${signClass(p.trust_lots)}">${fmtLots(p.trust_lots, true)}</td>
          <td class="num ${signClass(p.dealer_lots)}">${fmtLots(p.dealer_lots, true)}</td>
        </tr>`
      )
      .join("");

    detailContainerEl.innerHTML = `
      <div class="stock-detail">
        <div class="detail-header">
          <div class="dh-left">
            <h2>${escHtml(d.stock_name)} <span class="num" style="color:var(--ink-muted);font-weight:500;">${escHtml(d.stock_id)}</span></h2>
            ${d.market ? `<span class="dh-badge">${escHtml(d.market)}</span>` : ""}
            <span class="dh-badge">分點最新日：${escHtml(d.latest_broker_date)}</span>
          </div>
          <div class="dh-right">
            <div class="dh-kpi">
              <span class="dh-kpi-label">最新收盤 (${escHtml(d.latest_price_date)})</span>
              <span class="dh-kpi-val num ${signClass(d.latest_spread)}">${fmtPrice(d.latest_close)} <small style="font-size:0.8rem;">${spStr} (${pctStr})</small></span>
            </div>
            <div class="dh-kpi">
              <span class="dh-kpi-label">日成交量</span>
              <span class="dh-kpi-val num">${fmtLots(d.latest_volume_lots)} 張</span>
            </div>
            ${
              latestInst && latestInst.foreign_lots !== null
                ? `<div class="dh-kpi">
                     <span class="dh-kpi-label">外資 / 投信</span>
                     <span class="dh-kpi-val num" style="font-size:0.92rem;">
                       <span class="${signClass(latestInst.foreign_lots)}">${fmtLots(latestInst.foreign_lots, true)}</span>
                       <span style="color:var(--ink-muted);"> / </span>
                       <span class="${signClass(latestInst.trust_lots)}">${fmtLots(latestInst.trust_lots, true)}</span>
                     </span>
                   </div>`
                : ""
            }
          </div>
        </div>

        <div class="detail-body">
          ${dateMismatchWarn}

          <section>
            <div class="section-head">
              <h3>⭐ 特別關注分點追蹤</h3>
              <span class="section-sub">單位：張 · 紅＝買超 / 綠＝賣超 · 估均買＝依每日買張與當日均價(高+低+收)/3加權估算</span>
            </div>
            ${
              watchCardsHtml
                ? `<div class="watch-cards-grid">${watchCardsHtml}</div>`
                : `<p class="section-sub">尚未設定關注分點，可於上方工具列新增。</p>`
            }
          </section>

          <section>
            <div class="section-head">
              <div>
                <h3>Top 10 買超 / 賣超主力分點</h3>
                <span class="section-sub">以淨買賣超張數排序；均買價為區間各日買張 × 當日均價加權估算；特別關注分點標記 ⭐</span>
              </div>
              <div class="seg-control" role="tablist" aria-label="統計期間切換">
                ${[...uniqueWinKeys, "all"]
                  .map((k) => {
                    const label = k === "all" ? "全部展開" : winLabel(k);
                    return `<button type="button" class="seg-btn ${state.selectedWindow === k ? "active" : ""}" data-window="${k}" role="tab" aria-selected="${state.selectedWindow === k}">${label}</button>`;
                  })
                  .join("")}
              </div>
            </div>
            ${top10Html}
          </section>

          <section>
            <div class="section-head">
              <h3>近 10 日股價與三大法人進出</h3>
              <span class="section-sub">單位：張（1 張 = 1,000 股）</span>
            </div>
            <div class="rank-panel">
              <div class="table-scroll">
                <table class="data-table">
                  <thead>
                    <tr>
                      <th class="left">日期</th>
                      <th>收盤價</th>
                      <th>漲跌</th>
                      <th>成交量(張)</th>
                      <th>外資(張)</th>
                      <th>投信(張)</th>
                      <th>自營商(張)</th>
                    </tr>
                  </thead>
                  <tbody>${instRows}</tbody>
                </table>
              </div>
            </div>
          </section>
        </div>
      </div>`;
  }

  function renderTop10Block(winData, wKey, watchedNames, latestClose) {
    if (!winData) return "";
    const buyers = winData.buyers || [];
    const sellers = winData.sellers || [];
    const maxBuy = Math.max(1, ...buyers.map((b) => Math.abs(b.net_lots || 0)));
    const maxSell = Math.max(1, ...sellers.map((s) => Math.abs(s.net_lots || 0)));
    const buyTotal = buyers.reduce((acc, b) => acc + (b.net_lots || 0), 0);
    const sellTotal = sellers.reduce((acc, s) => acc + (s.net_lots || 0), 0);

    const buildRows = (list, side, maxVal) =>
      list
        .map((item, i) => {
          const isW = watchedNames.has(item.broker_name);
          const barPct = Math.max(6, Math.round((Math.abs(item.net_lots) / maxVal) * 100));
          let avgCell = "";
          if (side === "buy") {
            const ap = item.avg_buy_price;
            let tip = "尚無區間買進均價資料";
            if (ap !== null && ap !== undefined) {
              if (latestClose) {
                const diffPct = ((latestClose - ap) / ap) * 100;
                const diffStr = `${diffPct >= 0 ? "+" : ""}${diffPct.toFixed(2)}%`;
                tip = `估算平均買進價 ${fmtPrice(ap)} 元（對照最新收盤 ${fmtPrice(latestClose)}：${diffStr}）`;
              } else {
                tip = `估算平均買進價 ${fmtPrice(ap)} 元`;
              }
            }
            avgCell = `<td class="num avg-price-cell" title="${escHtml(tip)}">${ap !== null && ap !== undefined ? fmtPrice(ap) : "—"}</td>`;
          }
          return `
            <tr class="${isW ? "is-watched" : ""}">
              <td class="center num" style="color:var(--ink-muted);">${i + 1}</td>
              <td class="left" style="font-weight:${isW ? 700 : 500};">
                ${escHtml(item.broker_name)}${isW ? `<span class="watch-star">⭐ 關注</span>` : ""}
              </td>
              <td class="num">${fmtLots(item.buy_lots)}</td>
              <td class="num">${fmtLots(item.sell_lots)}</td>
              <td class="num net-cell ${side === "buy" ? "txt-buy" : "txt-sell"}">
                <span class="bar-bg ${side}" style="width:${barPct}%;"></span>
                <span class="bar-val">${fmtLots(item.net_lots, true)}</span>
              </td>
              ${avgCell}
              <td class="num" style="color:var(--ink-muted);">${escHtml(item.share_pct)}</td>
            </tr>`;
        })
        .join("");

    return `
      <div class="top10-block">
        <div class="top10-block-title">
          <span>${winLabel(wKey)}</span>
          <span class="num" style="font-weight:500;color:var(--ink-muted);">(${escHtml(winData.start_date)} ~ ${escHtml(winData.end_date)})</span>
        </div>
        <div class="top10-grid">
          <div class="rank-panel">
            <div class="rank-panel-head buy">
              <span>買超 Top 10</span>
              <span class="num">合計 ${fmtLots(buyTotal, true)} 張</span>
            </div>
            <div class="table-scroll">
              <table class="data-table">
                <thead>
                  <tr>
                    <th class="center">#</th>
                    <th class="left">分點</th>
                    <th>買進</th>
                    <th>賣出</th>
                    <th>買超(張)</th>
                    <th title="依區間各日買進張數 × 當日均價 (高+低+收)/3 加權估算">均買價</th>
                    <th>佔比</th>
                  </tr>
                </thead>
                <tbody>${buildRows(buyers, "buy", maxBuy)}</tbody>
              </table>
            </div>
          </div>

          <div class="rank-panel">
            <div class="rank-panel-head sell">
              <span>賣超 Top 10</span>
              <span class="num">合計 ${fmtLots(sellTotal, true)} 張</span>
            </div>
            <div class="table-scroll">
              <table class="data-table">
                <thead>
                  <tr>
                    <th class="center">#</th>
                    <th class="left">分點</th>
                    <th>買進</th>
                    <th>賣出</th>
                    <th>賣超(張)</th>
                    <th>佔比</th>
                  </tr>
                </thead>
                <tbody>${buildRows(sellers, "sell", maxSell)}</tbody>
              </table>
            </div>
          </div>
        </div>
      </div>`;
  }

  function buildMarkdownAll() {
    if (!state.orderedIds.length) return "";
    const parts = [];
    for (const sid of state.orderedIds) {
      const d = state.dataById[sid];
      const winKeys = getUniqueWindowKeys(d.window_days || state.activeWindows);
      parts.push(`# ${d.stock_name} (${d.stock_id}) 分點籌碼日報（分點最新日：${d.latest_broker_date}）`);
      parts.push(`- 收盤價：${fmtPrice(d.latest_close)} (${d.latest_spread > 0 ? "+" : ""}${fmtPrice(d.latest_spread)})｜成交量：${fmtLots(d.latest_volume_lots)} 張\n`);
      parts.push(`## 特別關注分點（張數 / 估算買均價）`);
      parts.push(`| 分點 | ${winKeys.map((k) => winShortLabel(k)).join(" | ")} |`);
      parts.push(`|---|${winKeys.map(() => "---:").join("|")}|`);
      for (const wb of d.watch_brokers || []) {
        const vals = winKeys
          .map((k) => {
            const st = wb.windows[k] || {};
            const n = fmtLots(st.net_lots ?? 0, true);
            const ap = st.avg_buy_price !== null && st.avg_buy_price !== undefined ? ` (均買 ${fmtPrice(st.avg_buy_price)})` : "";
            return `${n}${ap}`;
          })
          .join(" | ");
        parts.push(`| ${wb.name} (${wb.id}) | ${vals} |`);
      }
      parts.push("");
      for (const wKey of winKeys) {
        const wd = d.windows[wKey];
        if (!wd) continue;
        parts.push(`## ${winLabel(wKey)} Top 10（${wd.start_date} ~ ${wd.end_date}）`);
        parts.push(`| # | 買超分點 | 買超(張) | 均買價 | 賣超分點 | 賣超(張) |`);
        parts.push(`|---:|---|---:|---:|---|---:|`);
        for (let i = 0; i < 10; i++) {
          const b = wd.buyers[i];
          const s = wd.sellers[i];
          const bAvg = b && b.avg_buy_price !== null && b.avg_buy_price !== undefined ? fmtPrice(b.avg_buy_price) : "-";
          parts.push(
            `| ${i + 1} | ${b ? b.broker_name : "-"} | ${b ? fmtLots(b.net_lots, true) : "-"} | ${bAvg} | ${s ? s.broker_name : "-"} | ${s ? fmtLots(s.net_lots, true) : "-"} |`
          );
        }
        parts.push("");
      }
      parts.push("---\n");
    }
    return parts.join("\n");
  }

  function buildShareUrl() {
    readWindowInputs();
    const url = new URL(window.location.href);
    const sIds = state.stocks.map((s) => s.stock_id || s.stock_name || s.query).filter(Boolean);
    const bIds = state.brokers.map((b) => b.id || b.name).filter(Boolean);
    if (sIds.length) url.searchParams.set("stocks", sIds.join(","));
    else url.searchParams.delete("stocks");
    if (bIds.length) url.searchParams.set("brokers", bIds.join(","));
    else url.searchParams.delete("brokers");
    url.searchParams.set("w3", String(state.w3));
    url.searchParams.set("w4", String(state.w4));
    return url.toString();
  }

  // Event listeners
  stockChipsEl.addEventListener("click", (e) => {
    const btn = e.target.closest("[data-remove-stock]");
    if (!btn) return;
    const removed = state.stocks.splice(Number(btn.dataset.removeStock), 1)[0];
    if (removed && removed.stock_id) {
      delete state.dataById[removed.stock_id];
      state.orderedIds = state.orderedIds.filter((id) => id !== removed.stock_id);
      if (state.selectedStockId === removed.stock_id) {
        state.selectedStockId = state.orderedIds[0] || null;
      }
    }
    saveState();
    renderStockChips();
    renderOverviewStrip();
    renderStockDetail();
  });

  brokerChipsEl.addEventListener("click", (e) => {
    const btn = e.target.closest("[data-remove-broker]");
    if (!btn) return;
    state.brokers.splice(Number(btn.dataset.removeBroker), 1);
    saveState();
    renderBrokerChips();
    showToast("已移除關注分點，請點「一次更新全部」刷新");
  });

  document.querySelectorAll("[data-preset]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const [a, b] = btn.dataset.preset.split(",");
      customW3El.value = a;
      customW4El.value = b;
      readWindowInputs();
      if (!state.staticMode) runBatchUpdate(false);
    });
  });

  [customW3El, customW4El].forEach((el) => {
    el.addEventListener("keydown", (e) => {
      if (e.key === "Enter") {
        e.preventDefault();
        runBatchUpdate(false);
      }
    });
  });

  overviewStripEl.addEventListener("click", (e) => {
    const card = e.target.closest("[data-select-stock]");
    if (!card) return;
    state.selectedStockId = card.dataset.selectStock;
    renderOverviewStrip();
    renderStockDetail();
  });

  detailContainerEl.addEventListener("click", (e) => {
    const winBtn = e.target.closest("[data-window]");
    if (winBtn) {
      state.selectedWindow = winBtn.dataset.window;
      renderStockDetail();
      return;
    }
    const toggleBtn = e.target.closest("[data-toggle-daily]");
    if (toggleBtn) {
      const target = document.getElementById(toggleBtn.dataset.toggleDaily);
      if (target) {
        const isOpen = target.classList.toggle("open");
        toggleBtn.textContent = isOpen ? "收合近 10 日逐日進出表格 ▴" : "展開近 10 日逐日進出表格 ▾";
      }
    }
  });

  updateAllBtn.addEventListener("click", () => runBatchUpdate(false));
  forceRefreshBtn.addEventListener("click", () => runBatchUpdate(true));

  shareLinkBtn.addEventListener("click", async () => {
    const shareUrl = buildShareUrl();
    try {
      window.history.replaceState({}, "", shareUrl);
    } catch {
      // ignore
    }
    try {
      await navigator.clipboard.writeText(shareUrl);
      showToast("已複製專屬分享連結（含目前股票、關注分點與自訂天數）");
    } catch {
      showToast("網址已更新於網址列，可直接複製分享");
    }
  });

  copyMarkdownBtn.addEventListener("click", async () => {
    const md = buildMarkdownAll();
    if (!md) {
      showToast("尚無可複製的資料");
      return;
    }
    try {
      await navigator.clipboard.writeText(md);
      showToast("已複製所有股票的 Markdown 分點報告");
    } catch {
      showToast("複製失敗，請確認瀏覽器剪貼簿權限");
    }
  });

  setupAutocomplete(
    stockInputEl,
    stockAcEl,
    "/api/search",
    (item, idx) => `
      <div class="ac-item" data-idx="${idx}" role="option">
        <div class="ac-main">
          <span class="ac-code">${escHtml(item.stock_id)}</span>
          <span class="ac-name">${escHtml(item.stock_name)}</span>
        </div>
        <span class="ac-meta">${escHtml(item.type || "")}</span>
      </div>`,
    addResolvedStock
  );

  setupAutocomplete(
    brokerInputEl,
    brokerAcEl,
    "/api/brokers/search",
    (item, idx) => `
      <div class="ac-item" data-idx="${idx}" role="option">
        <div class="ac-main">
          <span class="ac-code">${escHtml(item.id)}</span>
          <span class="ac-name">${escHtml(item.name)}</span>
        </div>
        <span class="ac-meta">總公司 ${escHtml(item.bhid)}</span>
      </div>`,
    addResolvedBroker
  );

  syncWindowInputs();
  renderStockChips();
  renderBrokerChips();
  runBatchUpdate(false);
})();
