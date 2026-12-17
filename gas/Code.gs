/**
 * 台股券商分點追蹤儀表板 + 每日 18:35 自動寄信系統 (Google Apps Script 版 v3)
 *
 * v3 升級說明：
 * - 支援「固定 1日 / 3日」＋「兩組自訂統計天數（區間 A / 區間 B，1~120 個交易日）」
 * - 特別關注分點同步支援自訂天數累計（最長可達 120 個交易日）
 * - 100% 台灣證交所 / 櫃買中心官方 OpenAPI + 多節點公開券商分點資料（免 Token、零共用 IP 限流）
 *
 * 【快速設定區】可依個人需求修改下方預設值：
 */
const CONFIG = {
  // 每日 18:35 自動寄信的追蹤股票（可填股票代號或中文名稱）
  EMAIL_STOCKS: ['健策', '定穎'],

  // 預設特別關注分點（代號對應：9871=元大-忠孝, 9A92=永豐金-萬盛）
  WATCH_BROKERS: [
    { id: '9871', bhid: '9800', name: '元大-忠孝' },
    { id: '9A92', bhid: '9A00', name: '永豐金-萬盛' },
  ],

  // 固定為 1 日、3 日，以下兩組為預設自訂統計天數（1 ~ 120 個交易日，網頁端也可即時修改）
  CUSTOM_DAY_A: 5,
  CUSTOM_DAY_B: 10,

  // 收件信箱：留空 '' 會自動寄到您目前的 Google 帳號信箱；也可填寫多個信箱（逗號分隔）
  RECIPIENT_EMAIL: '',

  // 每日寄信時間（台灣時間 Asia/Taipei）：預設 18:35（下午 6:35）
  SEND_HOUR: 18,
  SEND_MINUTE: 35,
  TIMEZONE: 'Asia/Taipei',
};

const TWSE_ALL_URL = 'https://openapi.twse.com.tw/v1/exchangeReport/STOCK_DAY_ALL';
const TPEX_ALL_URL = 'https://www.tpex.org.tw/openapi/v1/mopsfin_t187ap03_O';
const EBROKER_MIRRORS = [
  'https://5850web.moneydj.com',
  'https://jdata.yuanta.com.tw',
  'https://djinfo.cathaysec.com.tw',
  'https://fubon-ebrokerdj.fbs.com.tw',
];
const MAX_CUSTOM_DAYS = 120;
const DEFAULT_UA = { 'User-Agent': 'curl/8.5.0' };

function normalizeWindows_(rawWindows, w3, w4) {
  let c3 = CONFIG.CUSTOM_DAY_A || 5;
  let c4 = CONFIG.CUSTOM_DAY_B || 10;
  if (Array.isArray(rawWindows) && rawWindows.length >= 4) {
    c3 = rawWindows[2];
    c4 = rawWindows[3];
  }
  if (w3 !== undefined && w3 !== null && w3 !== '') c3 = w3;
  if (w4 !== undefined && w4 !== null && w4 !== '') c4 = w4;

  function clamp(v, fb) {
    const n = parseInt(v, 10);
    if (isNaN(n)) return fb;
    return Math.max(1, Math.min(MAX_CUSTOM_DAYS, n));
  }
  return [1, 3, clamp(c3, 5), clamp(c4, 10)];
}

/* ============================================================================
 * 1. Web App 進入點（公開分享互動網頁）
 * ============================================================================ */

function doGet(e) {
  const params = (e && e.parameter) || {};
  const template = HtmlService.createTemplateFromFile('Index');

  let webAppUrl = '';
  try {
    webAppUrl = ScriptApp.getService().getUrl() || '';
  } catch (err) {
    webAppUrl = '';
  }

  template.initialConfigJson = JSON.stringify({
    urlStocks: params.stocks || '',
    urlBrokers: params.brokers || '',
    urlW3: params.w3 || '',
    urlW4: params.w4 || '',
    defaultStocks: CONFIG.EMAIL_STOCKS,
    defaultBrokers: CONFIG.WATCH_BROKERS,
    defaultW3: CONFIG.CUSTOM_DAY_A || 5,
    defaultW4: CONFIG.CUSTOM_DAY_B || 10,
    webAppUrl: webAppUrl,
  });

  return template
    .evaluate()
    .setTitle('台股券商分點追蹤儀表板 — 多股一次更新')
    .addMetaTag('viewport', 'width=device-width, initial-scale=1.0')
    .setXFrameOptionsMode(HtmlService.XFrameOptionsMode.ALLOWALL);
}

/* ============================================================================
 * 2. 每日 18:35 (台灣時間) 自動寄信排程（請手動執行一次 setupDailyEmail635PM）
 * ============================================================================ */

function setupDailyEmail635PM() {
  ScriptApp.getProjectTriggers().forEach(function (t) {
    const fn = t.getHandlerFunction();
    if (fn === 'scheduleToday635Email' || fn === 'sendDailyReportEmail') {
      ScriptApp.deleteTrigger(t);
    }
  });

  ScriptApp.newTrigger('scheduleToday635Email')
    .timeBased()
    .everyDays(1)
    .atHour(17)
    .nearMinute(45)
    .inTimezone(CONFIG.TIMEZONE)
    .create();

  scheduleToday635Email();

  Logger.log(
    '已成功設定每日台灣時間 ' +
      CONFIG.SEND_HOUR +
      ':' +
      String(CONFIG.SEND_MINUTE).padStart(2, '0') +
      ' 自動寄信排程！'
  );
}

function scheduleToday635Email() {
  const now = new Date();
  const twDayOfWeek = Number(Utilities.formatDate(now, CONFIG.TIMEZONE, 'u'));
  if (twDayOfWeek >= 6) {
    Logger.log('今日為週末，略過預約寄信。');
    return;
  }

  ScriptApp.getProjectTriggers().forEach(function (t) {
    if (t.getHandlerFunction() === 'sendDailyReportEmail') {
      ScriptApp.deleteTrigger(t);
    }
  });

  const todayStr = Utilities.formatDate(now, CONFIG.TIMEZONE, 'yyyy-MM-dd');
  const hh = String(CONFIG.SEND_HOUR).padStart(2, '0');
  const mm = String(CONFIG.SEND_MINUTE).padStart(2, '0');
  const targetTime = new Date(todayStr + 'T' + hh + ':' + mm + ':00+08:00');

  if (targetTime.getTime() > now.getTime() + 30 * 1000) {
    ScriptApp.newTrigger('sendDailyReportEmail').timeBased().at(targetTime).create();
    Logger.log('已預約今日精準寄信時間：' + todayStr + ' ' + hh + ':' + mm + ' (UTC+8)');
  } else {
    Logger.log('今日已過 ' + hh + ':' + mm + '，將於下個交易日自動預約。');
  }
}

function sendTestEmailNow() {
  sendDailyReportEmail(true);
}

function sendDailyReportEmail(isManualTest) {
  const now = new Date();
  const todayTw = Utilities.formatDate(now, CONFIG.TIMEZONE, 'yyyy-MM-dd');
  const twDayOfWeek = Number(Utilities.formatDate(now, CONFIG.TIMEZONE, 'u'));

  if (!isManualTest && twDayOfWeek >= 6) {
    Logger.log('週末不寄信。');
    return;
  }

  const recipient = (CONFIG.RECIPIENT_EMAIL || '').trim() || Session.getActiveUser().getEmail();
  if (!recipient) {
    throw new Error('無法取得收件信箱，請於 Code.gs 頂端 CONFIG.RECIPIENT_EMAIL 填入您的 Email。');
  }

  const result = apiQuery({
    stocks: CONFIG.EMAIL_STOCKS,
    watch_brokers: CONFIG.WATCH_BROKERS,
    w3: CONFIG.CUSTOM_DAY_A,
    w4: CONFIG.CUSTOM_DAY_B,
    force: true,
  });

  if (!result.stocks || !result.stocks.length) {
    throw new Error('查無任何股票分點資料：' + JSON.stringify(result.errors || []));
  }

  const latestPriceDate = result.stocks[0].latest_price_date;
  if (!isManualTest && latestPriceDate !== todayTw) {
    Logger.log('今日 (' + todayTw + ') 台股無交易資料（最新為 ' + latestPriceDate + '），略過寄信。');
    return;
  }

  const names = result.stocks
    .map(function (s) {
      return s.stock_name + '(' + s.stock_id + ')';
    })
    .join('、');
  const dataDate = result.stocks[0].latest_broker_date || todayTw;
  const subject = '【台股分點日報 ' + dataDate + '】' + names;
  const htmlBody = buildEmailHtml_(result);
  const plainBody = buildEmailPlainText_(result);

  MailApp.sendEmail({
    to: recipient,
    subject: subject,
    body: plainBody,
    htmlBody: htmlBody,
  });

  Logger.log('已成功寄出分點日報至：' + recipient);
}

/* ============================================================================
 * 3. 前端互動 API（供 Index.html 透過 google.script.run 呼叫）
 * ============================================================================ */

function apiSearchStocks(query) {
  const dir = getDirectory_();
  const q = String(query || '').trim().toLowerCase();
  if (!q) return [];

  const tokens = q.split(/[\s,，、;；]+/).filter(Boolean);
  const scored = [];
  for (let i = 0; i < dir.stocks.length; i++) {
    const s = dir.stocks[i];
    const sid = s.stock_id.toLowerCase();
    const sname = s.stock_name.toLowerCase();
    let rank = null;
    if (sid === q) rank = 0;
    else if (sname === q) rank = 1;
    else if (sid.indexOf(q) === 0) rank = 2;
    else if (sname.indexOf(q) === 0) rank = 3;
    else if (sname.indexOf(q) >= 0) rank = 4;
    else if (sid.indexOf(q) >= 0) rank = 5;
    else if (
      tokens.length > 1 &&
      tokens.every(function (t) {
        return sid.indexOf(t) >= 0 || sname.indexOf(t) >= 0;
      })
    ) {
      rank = 4;
    }

    if (rank !== null) scored.push({ rank: rank, s: s });
  }

  scored.sort(function (a, b) {
    if (a.rank !== b.rank) return a.rank - b.rank;
    if (a.s.stock_id.length !== b.s.stock_id.length) return a.s.stock_id.length - b.s.stock_id.length;
    return a.s.stock_id.localeCompare(b.s.stock_id);
  });

  return scored.slice(0, 10).map(function (item) {
    return item.s;
  });
}

function apiSearchBrokers(query) {
  const dir = getDirectory_();
  const qNorm = String(query || '').replace(/[-\s]/g, '').toLowerCase();
  if (!qNorm) return [];

  const scored = [];
  for (let i = 0; i < dir.brokers.length; i++) {
    const b = dir.brokers[i];
    const bid = b.id.toLowerCase();
    const bname = b.name.replace(/[-\s]/g, '').toLowerCase();
    let rank = null;
    if (bid === qNorm || bname === qNorm) rank = 0;
    else if (bid.indexOf(qNorm) === 0 || bname.indexOf(qNorm) === 0) rank = 1;
    else if (bname.indexOf(qNorm) >= 0 || bid.indexOf(qNorm) >= 0) rank = 2;
    if (rank !== null) scored.push({ rank: rank, b: b });
  }

  scored.sort(function (a, b) {
    if (a.rank !== b.rank) return a.rank - b.rank;
    return a.b.id.localeCompare(b.b.id);
  });

  return scored.slice(0, 10).map(function (item) {
    return item.b;
  });
}

function apiQuery(payload) {
  const body = payload || {};
  let rawStocks = body.stocks || CONFIG.EMAIL_STOCKS;
  if (typeof rawStocks === 'string') {
    rawStocks = rawStocks.split(/[,，、\s;；\n]+/).filter(Boolean);
  }
  const rawBrokers =
    body.watch_brokers && body.watch_brokers.length ? body.watch_brokers : CONFIG.WATCH_BROKERS;
  const force = Boolean(body.force);
  const winList = normalizeWindows_(body.windows, body.w3, body.w4);

  const dir = getDirectory_();
  const watchBrokers = resolveBrokers_(rawBrokers, dir);
  const resolvedStocks = [];
  const seenStockIds = {};
  const errors = [];

  rawStocks.forEach(function (q) {
    const qStr = String(q || '').trim();
    if (!qStr) return;
    const meta = resolveStock_(qStr, dir);
    if (!meta) {
      errors.push({ query: qStr, message: '找不到符合「' + qStr + '」的台股代號或名稱' });
      return;
    }
    if (seenStockIds[meta.stock_id]) return;
    seenStockIds[meta.stock_id] = true;
    resolvedStocks.push(meta);
  });

  const stocks = [];
  resolvedStocks.forEach(function (meta) {
    try {
      stocks.push(fetchStockReport_(meta, watchBrokers, winList, force));
    } catch (err) {
      errors.push({
        query: meta.stock_id,
        message: meta.stock_name + ' (' + meta.stock_id + ') 查詢失敗：' + err.message,
      });
    }
  });

  return {
    updated_at_tw: Utilities.formatDate(new Date(), CONFIG.TIMEZONE, 'yyyy-MM-dd HH:mm:ss'),
    window_days: winList,
    watch_brokers: watchBrokers,
    stocks: stocks,
    errors: errors,
  };
}

/* ============================================================================
 * 4. 核心資料抓取引擎（100% 官方 OpenAPI + 多節點公開分點，零限流）
 * ============================================================================ */

function getDirectory_() {
  const cache = CacheService.getScriptCache();
  let compactStocks = readChunkedCache_(cache, 'dir_stocks_v3');
  let compactBrokers = readChunkedCache_(cache, 'dir_brokers_v2');

  if (!compactStocks || !compactStocks.length) {
    compactStocks = fetchStockDirectoryOfficial_();
    if (compactStocks.length > 0) {
      writeChunkedCache_(cache, 'dir_stocks_v3', compactStocks, 21600);
    }
  }

  if (!compactBrokers || !compactBrokers.length) {
    compactBrokers = fetchBrokerDirectoryOfficial_();
    if (compactBrokers.length > 0) {
      writeChunkedCache_(cache, 'dir_brokers_v2', compactBrokers, 21600);
    }
  }

  return buildDirectoryIndex_(compactStocks, compactBrokers);
}

const GITHUB_DIR_URL =
  'https://raw.githubusercontent.com/halaman888/tw-stock-broker-tracker/main/stock_directory.json';

function fetchStockDirectoryOfficial_() {
  const byId = {};

  // 1. 優先讀取專案內建之全台股完整目錄（上市 TWSE + 上櫃 TPEx + 興櫃，2,790+ 檔，免受海外連 TPEx 逾時影響）
  try {
    const ghResp = UrlFetchApp.fetch(GITHUB_DIR_URL, { headers: DEFAULT_UA, muteHttpExceptions: true });
    if (ghResp.getResponseCode() === 200) {
      const arr = JSON.parse(ghResp.getContentText('UTF-8'));
      if (Array.isArray(arr) && arr.length > 500) {
        return arr.map(function (r) {
          return [r[0], r[1], r[2] || '', ''];
        });
      }
    }
  } catch (e) {
    Logger.log('內建目錄讀取失敗，改用證交所/櫃買中心 OpenAPI: ' + e.message);
  }

  // 2. 備援：證交所 (TWSE) + 櫃買中心 (TPEx) OpenAPI
  const responses = UrlFetchApp.fetchAll([
    { url: TWSE_ALL_URL, headers: DEFAULT_UA, muteHttpExceptions: true },
    { url: TPEX_ALL_URL, headers: DEFAULT_UA, muteHttpExceptions: true },
  ]);

  try {
    if (responses[0].getResponseCode() === 200) {
      const twseList = JSON.parse(responses[0].getContentText('UTF-8'));
      if (Array.isArray(twseList)) {
        for (let i = 0; i < twseList.length; i++) {
          const r = twseList[i];
          const sid = String(r.Code || '').trim();
          const sname = String(r.Name || '').trim();
          if (sid && sname) byId[sid] = [sid, sname, 'TWSE', ''];
        }
      }
    }
  } catch (e) {
    Logger.log('TWSE 目錄解析失敗: ' + e.message);
  }

  try {
    if (responses[1].getResponseCode() === 200) {
      const tpexList = JSON.parse(responses[1].getContentText('UTF-8'));
      if (Array.isArray(tpexList)) {
        for (let i = 0; i < tpexList.length; i++) {
          const r = tpexList[i];
          const sid = String(r.SecuritiesCompanyCode || '').trim();
          const sname = String(r.CompanyAbbreviation || '').trim();
          if (sid && sname && !byId[sid]) byId[sid] = [sid, sname, 'TPEx', ''];
        }
      }
    }
  } catch (e) {
    Logger.log('TPEx 目錄解析失敗: ' + e.message);
  }

  return Object.keys(byId).map(function (k) {
    return byId[k];
  });
}

function fetchBrokerDirectoryOfficial_() {
  const byId = {};
  for (let m = 0; m < EBROKER_MIRRORS.length; m++) {
    try {
      const resp = UrlFetchApp.fetch(EBROKER_MIRRORS[m] + '/z/js/zbrokerjs.djjs', {
        headers: DEFAULT_UA,
        muteHttpExceptions: true,
      });
      if (resp.getResponseCode() !== 200) continue;
      const jsText = resp.getContentText('Big5');
      const match = jsText.match(/g_BrokerList\s*=\s*'([^']+)'/);
      if (!match) continue;

      const groups = match[1].split(';');
      for (let i = 0; i < groups.length; i++) {
        const items = groups[i].split('!');
        if (!items.length || items[0].indexOf(',') === -1) continue;
        const hqId = decodeBrokerId_(items[0].split(',')[0]);
        for (let j = 1; j < items.length; j++) {
          const idx = items[j].indexOf(',');
          if (idx === -1) continue;
          const bid = decodeBrokerId_(items[j].slice(0, idx));
          const bname = items[j].slice(idx + 1).trim();
          if (bid && bname && !byId[bid]) byId[bid] = [bid, hqId, bname];
        }
      }
      if (Object.keys(byId).length > 100) break;
    } catch (e) {
      // next mirror
    }
  }

  CONFIG.WATCH_BROKERS.forEach(function (b) {
    if (!byId[b.id]) byId[b.id] = [b.id, b.bhid, b.name];
  });

  return Object.keys(byId).map(function (k) {
    return byId[k];
  });
}

function decodeBrokerId_(raw) {
  const s = String(raw || '').trim();
  if (/^[0-9a-fA-F]{16}$/.test(s)) {
    let out = '';
    for (let i = 0; i < 16; i += 4) {
      out += String.fromCharCode(parseInt(s.slice(i, i + 4), 16));
    }
    return out;
  }
  return s;
}

function buildDirectoryIndex_(compactStocks, compactBrokers) {
  const stocks = [];
  const stocksById = {};
  for (let i = 0; i < compactStocks.length; i++) {
    const c = compactStocks[i];
    const obj = { stock_id: c[0], stock_name: c[1], type: c[2] || '', industry: c[3] || '' };
    stocks.push(obj);
    stocksById[obj.stock_id] = obj;
  }

  const brokers = [];
  const brokersById = {};
  for (let i = 0; i < compactBrokers.length; i++) {
    const c = compactBrokers[i];
    const obj = { id: c[0], bhid: c[1], name: c[2] };
    brokers.push(obj);
    brokersById[obj.id] = obj;
  }

  return { stocks: stocks, stocksById: stocksById, brokers: brokers, brokersById: brokersById };
}

function resolveStock_(query, dir) {
  const q = String(query || '').trim();
  if (!q) return null;

  const codeMatch = q.match(/(\d{4,6}[A-Za-z]?)/);
  if (codeMatch) {
    const code = codeMatch[1];
    if (dir.stocksById[code]) return dir.stocksById[code];
    return { stock_id: code, stock_name: code, type: '', industry: '' };
  }

  const matches = apiSearchStocks(q);
  return matches.length ? matches[0] : null;
}

function resolveBrokers_(rawBrokers, dir) {
  const out = [];
  const seen = {};
  rawBrokers.forEach(function (item) {
    const obj = typeof item === 'string' ? { id: item, name: item } : item || {};
    let resolved = null;
    const bid = String(obj.id || '').trim();
    if (bid && dir.brokersById[bid]) {
      resolved = dir.brokersById[bid];
    } else {
      const q = String(obj.name || bid || '').trim();
      if (q) {
        const found = apiSearchBrokers(q);
        if (found.length) resolved = found[0];
      }
    }
    if (!resolved && bid) {
      resolved = {
        id: bid,
        bhid: obj.bhid || (bid.length === 4 ? bid.slice(0, 2) + '00' : bid),
        name: obj.name || bid,
      };
    }
    if (resolved && !seen[resolved.id]) {
      seen[resolved.id] = true;
      out.push(resolved);
    }
  });
  return out;
}

function fetchStockReport_(meta, watchBrokers, winList, force) {
  const stockId = meta.stock_id;
  let stockName = meta.stock_name;
  const uniqueWins = [];
  winList.forEach(function (w) {
    if (uniqueWins.indexOf(w) === -1) uniqueWins.push(w);
  });

  const brokerKey = watchBrokers
    .map(function (b) {
      return b.id;
    })
    .sort()
    .join(',');
  const winKey = winList.join(',');
  const cacheKey = 'stk_v4_' + stockId + '_' + brokerKey + '_' + winKey;
  const cache = CacheService.getScriptCache();

  if (!force) {
    const cached = cache.get(cacheKey);
    if (cached) {
      try {
        return JSON.parse(cached);
      } catch (e) {
        // ignore
      }
    }
  }

  const now = new Date();
  const todayIso = Utilities.formatDate(now, CONFIG.TIMEZONE, 'yyyy-MM-dd');
  const startInstIso = Utilities.formatDate(
    new Date(now.getTime() - 35 * 86400 * 1000),
    CONFIG.TIMEZONE,
    'yyyy-MM-dd'
  );
  const maxWin = Math.max.apply(null, [15].concat(winList));
  const kbarCount = Math.max(40, maxWin + 15);
  const mirrorBase = pickFastMirror_(stockId);

  const batch1 = UrlFetchApp.fetchAll([
    {
      url:
        mirrorBase +
        '/Z/ZC/ZCW/CZKC1.djbcd?a=' +
        encodeURIComponent(stockId) +
        '&b=D&c=' +
        kbarCount,
      headers: DEFAULT_UA,
      muteHttpExceptions: true,
    },
    {
      url:
        mirrorBase +
        '/z/zc/zcl/zcl.djhtm?a=' +
        encodeURIComponent(stockId) +
        '&c=' +
        startInstIso +
        '&d=' +
        todayIso,
      headers: DEFAULT_UA,
      muteHttpExceptions: true,
    },
    {
      url: mirrorBase + '/z/zc/zco/zco.djhtm?a=' + encodeURIComponent(stockId),
      headers: DEFAULT_UA,
      muteHttpExceptions: true,
    },
  ]);

  const priceRows = parseCzkc1Kbar_(batch1[0].getContentText('UTF-8'));
  if (!priceRows.length) {
    throw new Error('查無近期股價交易日資料');
  }
  const instMap = parseInstitutionalHtml_(batch1[1].getContentText('Big5'));
  const latestHtml = batch1[2].getContentText('Big5');
  const dateMatch = latestHtml.match(/最後更新日[：:]\s*(\d{4})\/(\d{2})\/(\d{2})/);

  if (!stockName || stockName === stockId) {
    const nameMatch = latestHtml.match(/([^\s<>]+)\(\s*\d{4,6}[A-Za-z]?\s*\)/);
    if (nameMatch && nameMatch[1]) {
      stockName = nameMatch[1].replace(/主力進出比較圖|券商分點.*/g, '').trim();
    }
  }

  const priceMap = {};
  const allTradingDates = [];
  priceRows.forEach(function (r) {
    priceMap[r.date] = r;
    allTradingDates.push(r.date);
  });
  const latestPriceDate = allTradingDates[allTradingDates.length - 1];
  const latestBrokerDate = dateMatch
    ? dateMatch[1] + '-' + dateMatch[2] + '-' + dateMatch[3]
    : latestPriceDate;

  let brokerDates = allTradingDates.filter(function (d) {
    return d <= latestBrokerDate;
  });
  if (!brokerDates.length) brokerDates = allTradingDates;

  const histDates = brokerDates.slice(-Math.max(10, maxWin));
  const histStart = fmtEbrokerDate_(histDates[0]);
  const histEnd = fmtEbrokerDate_(histDates[histDates.length - 1]);

  const reqs = [];
  const winDateLists = {};
  uniqueWins.forEach(function (w) {
    const wDates = brokerDates.slice(-w);
    winDateLists[w] = wDates;
    reqs.push({
      url:
        mirrorBase +
        '/z/zc/zco/zco.djhtm?a=' +
        encodeURIComponent(stockId) +
        '&e=' +
        fmtEbrokerDate_(wDates[0]) +
        '&f=' +
        fmtEbrokerDate_(wDates[wDates.length - 1]),
      headers: DEFAULT_UA,
      muteHttpExceptions: true,
    });
  });

  watchBrokers.forEach(function (wb) {
    reqs.push({
      url:
        mirrorBase +
        '/z/zc/zco/zco0/zco0.djhtm?A=' +
        encodeURIComponent(stockId) +
        '&BHID=' +
        encodeURIComponent(wb.bhid) +
        '&b=' +
        encodeURIComponent(wb.id) +
        '&C=1&D=' +
        histStart +
        '&E=' +
        histEnd +
        '&ver=V3',
      headers: DEFAULT_UA,
      muteHttpExceptions: true,
    });
  });

  const batch2 = UrlFetchApp.fetchAll(reqs);
  const windowsData = {};
  for (let i = 0; i < uniqueWins.length; i++) {
    const w = uniqueWins[i];
    const wDates = winDateLists[w];
    const parsed = parseTop10Html_(batch2[i].getContentText('Big5'));
    windowsData[String(w)] = {
      days: wDates.length,
      requested_days: w,
      start_date: wDates[0],
      end_date: wDates[wDates.length - 1],
      buyers: parsed.buyers,
      sellers: parsed.sellers,
    };
  }

  const histMapById = {};
  for (let i = 0; i < watchBrokers.length; i++) {
    const wb = watchBrokers[i];
    const hist = parseSingleBrokerHtml_(batch2[uniqueWins.length + i].getContentText('Big5'));
    const hmap = {};
    hist.forEach(function (rec) {
      hmap[rec.date] = rec;
    });
    histMapById[wb.id] = hmap;
  }

  // Batch 3: 平行抓取多日 Top 10 買超券商逐日明細以計算加權估算買均價
  const extraBuyerList = [];
  const extraSeen = {};
  uniqueWins.forEach(function (w) {
    const wDates = winDateLists[w];
    if (wDates.length <= 1) return;
    windowsData[String(w)].buyers.forEach(function (b) {
      if (b.broker_id && b.bhid && !histMapById[b.broker_id] && !extraSeen[b.broker_id]) {
        extraSeen[b.broker_id] = true;
        extraBuyerList.push({ id: b.broker_id, bhid: b.bhid });
      }
    });
  });

  if (extraBuyerList.length > 0) {
    const fastMirrors = EBROKER_MIRRORS.slice(0, 3);
    const extraReqs = extraBuyerList.map(function (eb, idx) {
      const mBase = fastMirrors[idx % fastMirrors.length] || mirrorBase;
      return {
        url:
          mBase +
          '/z/zc/zco/zco0/zco0.djhtm?A=' +
          encodeURIComponent(stockId) +
          '&BHID=' +
          encodeURIComponent(eb.bhid) +
          '&b=' +
          encodeURIComponent(eb.id) +
          '&C=1&D=' +
          histStart +
          '&E=' +
          histEnd +
          '&ver=V3',
        headers: DEFAULT_UA,
        muteHttpExceptions: true,
      };
    });
    try {
      const batch3 = UrlFetchApp.fetchAll(extraReqs);
      for (let i = 0; i < extraBuyerList.length; i++) {
        const eb = extraBuyerList[i];
        const hmap = {};
        if (batch3[i].getResponseCode() === 200) {
          const hist = parseSingleBrokerHtml_(batch3[i].getContentText('Big5'));
          hist.forEach(function (rec) {
            hmap[rec.date] = rec;
          });
        }
        histMapById[eb.id] = hmap;
      }
    } catch (e) {
      Logger.log('Top 10 均買價批次抓取部分略過: ' + e.message);
    }
  }

  uniqueWins.forEach(function (w) {
    const wDates = winDateLists[w];
    const singleAvg =
      wDates.length === 1 && priceMap[wDates[0]] ? priceMap[wDates[0]].avg_price : null;
    windowsData[String(w)].buyers.forEach(function (b) {
      if (wDates.length === 1) {
        b.avg_buy_price = b.buy_lots > 0 ? singleAvg : null;
      } else {
        b.avg_buy_price = calcWeightedAvgBuyPrice_(histMapById[b.broker_id] || {}, wDates, priceMap);
      }
    });
  });

  const watchSummary = [];
  for (let i = 0; i < watchBrokers.length; i++) {
    const wb = watchBrokers[i];
    const hmap = histMapById[wb.id] || {};

    const dailyHist = brokerDates
      .slice(-10)
      .reverse()
      .map(function (d) {
        const rec = hmap[d] || { buy_lots: 0, sell_lots: 0, net_lots: 0 };
        return {
          date: d,
          buy_lots: rec.buy_lots,
          sell_lots: rec.sell_lots,
          net_lots: rec.net_lots,
          close: priceMap[d] ? priceMap[d].close : null,
          avg_price: priceMap[d] ? priceMap[d].avg_price : null,
        };
      });

    const wStats = {};
    uniqueWins.forEach(function (w) {
      const wDates = winDateLists[w];
      let buySum = 0;
      let sellSum = 0;
      let netSum = 0;
      wDates.forEach(function (d) {
        const rec = hmap[d];
        if (rec) {
          buySum += rec.buy_lots;
          sellSum += rec.sell_lots;
          netSum += rec.net_lots;
        }
      });

      const avgBuyPrice = calcWeightedAvgBuyPrice_(hmap, wDates, priceMap);

      let rankInfo = null;
      const buyers = windowsData[String(w)].buyers;
      const sellers = windowsData[String(w)].sellers;
      for (let k = 0; k < buyers.length; k++) {
        if (buyers[k].broker_name === wb.name) {
          rankInfo = { side: 'buy', rank: k + 1 };
          break;
        }
      }
      if (!rankInfo) {
        for (let k = 0; k < sellers.length; k++) {
          if (sellers[k].broker_name === wb.name) {
            rankInfo = { side: 'sell', rank: k + 1 };
            break;
          }
        }
      }

      wStats[String(w)] = {
        buy_lots: buySum,
        sell_lots: sellSum,
        net_lots: netSum,
        avg_buy_price: avgBuyPrice,
        rank_info: rankInfo,
      };
    });

    watchSummary.push({
      id: wb.id,
      bhid: wb.bhid,
      name: wb.name,
      windows: wStats,
      daily: dailyHist,
    });
  }

  const latestP = priceRows[priceRows.length - 1];
  const prevClose = priceRows.length >= 2 ? priceRows[priceRows.length - 2].close : null;
  const spread = latestP.spread;
  const pctChange =
    spread !== null && prevClose ? Math.round((spread / prevClose) * 10000) / 100 : null;

  const recentPrices = priceRows
    .slice(-10)
    .reverse()
    .map(function (r) {
      const inst = instMap[r.date];
      return {
        date: r.date,
        close: r.close,
        spread: r.spread,
        volume_lots: r.volume_lots,
        foreign_lots: inst ? inst.foreign : null,
        trust_lots: inst ? inst.trust : null,
        dealer_lots: inst ? inst.dealer : null,
      };
    });

  const result = {
    stock_id: stockId,
    stock_name: stockName,
    industry: meta.industry || '',
    market: String(meta.type || '').toUpperCase(),
    generated_at_tw: Utilities.formatDate(now, CONFIG.TIMEZONE, 'yyyy-MM-dd HH:mm:ss'),
    latest_price_date: latestPriceDate,
    latest_broker_date: latestBrokerDate,
    latest_close: latestP.close,
    latest_spread: spread,
    latest_pct_change: pctChange,
    latest_volume_lots: latestP.volume_lots,
    window_days: winList,
    watch_brokers: watchSummary,
    windows: windowsData,
    recent_prices: recentPrices,
  };

  try {
    const serialized = JSON.stringify(result);
    if (serialized.length < 95000) cache.put(cacheKey, serialized, 300);
  } catch (e) {
    // ignore
  }

  return result;
}

/* ============================================================================
 * 5. 各資料格式解析器
 * ============================================================================ */

function parseCzkc1Kbar_(text) {
  const parts = String(text || '').trim().split(' ');
  if (parts.length < 6) return [];
  const dates = parts[0].split(',');
  const highs = parts[2].split(',');
  const lows = parts[3].split(',');
  const closes = parts[4].split(',');
  const vols = parts[5].split(',');
  const rows = [];
  for (let i = 0; i < dates.length; i++) {
    const dRaw = dates[i].trim();
    if (!/^\d{4}\/\d{2}\/\d{2}$/.test(dRaw)) continue;
    const close = Number(closes[i]);
    const high = Number(highs[i]);
    const low = Number(lows[i]);
    const vol = Number(vols[i]);
    if (isNaN(close)) continue;
    const avgPrice =
      !isNaN(high) && !isNaN(low) ? Math.round(((high + low + close) / 3) * 100) / 100 : close;
    const prev = rows.length ? rows[rows.length - 1].close : null;
    const spread = prev !== null ? Math.round((close - prev) * 100) / 100 : null;
    rows.push({
      date: dRaw.replace(/\//g, '-'),
      high: isNaN(high) ? close : high,
      low: isNaN(low) ? close : low,
      close: close,
      avg_price: avgPrice,
      spread: spread,
      volume_lots: isNaN(vol) ? 0 : vol,
    });
  }
  return rows;
}

function calcWeightedAvgBuyPrice_(hmap, wDates, priceMap) {
  let totalVal = 0;
  let totalLots = 0;
  for (let i = 0; i < wDates.length; i++) {
    const d = wDates[i];
    const rec = hmap[d];
    const lots = rec ? rec.buy_lots : 0;
    if (lots > 0 && priceMap[d]) {
      const p = priceMap[d].avg_price !== undefined ? priceMap[d].avg_price : priceMap[d].close;
      if (p !== null && p !== undefined) {
        totalVal += lots * Number(p);
        totalLots += lots;
      }
    }
  }
  if (totalLots <= 0) return null;
  return Math.round((totalVal / totalLots) * 100) / 100;
}

function extractBrokerLinkIds_(tdHtml) {
  const m = String(tdHtml || '').match(/b=([^&"'\s]+)&(?:amp;)?BHID=([^&"'\s]+)/i);
  if (!m) return { id: '', bhid: '' };
  return { id: decodeBrokerId_(m[1]), bhid: m[2].trim() };
}

function parseInstitutionalHtml_(html) {
  const map = {};
  const trRegex = /<tr[^>]*>([\s\S]*?)<\/tr>/gi;
  const tdRegex = /<td[^>]*>([\s\S]*?)<\/td>/gi;
  let trMatch;
  while ((trMatch = trRegex.exec(html)) !== null) {
    const cells = [];
    let tdMatch;
    tdRegex.lastIndex = 0;
    while ((tdMatch = tdRegex.exec(trMatch[1])) !== null) {
      cells.push(tdMatch[1].replace(/<[^>]+>/g, '').replace(/&nbsp;/g, ' ').trim());
    }
    if (cells.length >= 4 && /^\d{3}\/\d{2}\/\d{2}$/.test(cells[0])) {
      const dp = cells[0].split('/');
      const iso = Number(dp[0]) + 1911 + '-' + dp[1] + '-' + dp[2];
      map[iso] = {
        foreign: parseIntSafe_(cells[1]),
        trust: parseIntSafe_(cells[2]),
        dealer: parseIntSafe_(cells[3]),
      };
    }
  }
  return map;
}

function pickFastMirror_(stockId) {
  const cache = CacheService.getScriptCache();
  const cached = cache.get('fast_mirror_v2');
  if (cached) return cached;

  for (let i = 0; i < EBROKER_MIRRORS.length; i++) {
    const base = EBROKER_MIRRORS[i];
    try {
      const resp = UrlFetchApp.fetch(
        base + '/z/zc/zco/zco.djhtm?a=' + encodeURIComponent(stockId),
        { headers: DEFAULT_UA, muteHttpExceptions: true }
      );
      if (resp.getResponseCode() === 200 && resp.getContentText('Big5').indexOf('買超券商') >= 0) {
        cache.put('fast_mirror_v2', base, 1800);
        return base;
      }
    } catch (e) {
      // try next mirror
    }
  }
  return EBROKER_MIRRORS[0];
}

function parseTop10Html_(html) {
  const buyers = [];
  const sellers = [];
  const trRegex = /<tr[^>]*>([\s\S]*?)<\/tr>/gi;
  const tdRegex = /<td[^>]*>([\s\S]*?)<\/td>/gi;
  let trMatch;

  while ((trMatch = trRegex.exec(html)) !== null) {
    const rawTds = [];
    const cells = [];
    let tdMatch;
    tdRegex.lastIndex = 0;
    while ((tdMatch = tdRegex.exec(trMatch[1])) !== null) {
      rawTds.push(tdMatch[1]);
      cells.push(tdMatch[1].replace(/<[^>]+>/g, '').replace(/&nbsp;/g, ' ').trim());
    }
    if (cells.length !== 10 || cells[0] === '買超券商') continue;
    if (cells[0] && buyers.length < 10) {
      const bIds = extractBrokerLinkIds_(rawTds[0]);
      buyers.push({
        broker_id: bIds.id,
        bhid: bIds.bhid,
        broker_name: cells[0],
        buy_lots: parseIntSafe_(cells[1]),
        sell_lots: parseIntSafe_(cells[2]),
        net_lots: parseIntSafe_(cells[3]),
        share_pct: cells[4],
        avg_buy_price: null,
      });
    }
    if (cells[5] && sellers.length < 10) {
      const sIds = extractBrokerLinkIds_(rawTds[5]);
      sellers.push({
        broker_id: sIds.id,
        bhid: sIds.bhid,
        broker_name: cells[5],
        buy_lots: parseIntSafe_(cells[6]),
        sell_lots: parseIntSafe_(cells[7]),
        net_lots: -Math.abs(parseIntSafe_(cells[8])),
        share_pct: cells[9],
      });
    }
  }
  return { buyers: buyers, sellers: sellers };
}

function parseSingleBrokerHtml_(html) {
  const records = [];
  const trRegex = /<tr[^>]*>([\s\S]*?)<\/tr>/gi;
  const tdRegex = /<td[^>]*>([\s\S]*?)<\/td>/gi;
  let trMatch;

  while ((trMatch = trRegex.exec(html)) !== null) {
    const cells = [];
    let tdMatch;
    tdRegex.lastIndex = 0;
    while ((tdMatch = tdRegex.exec(trMatch[1])) !== null) {
      cells.push(tdMatch[1].replace(/<[^>]+>/g, '').replace(/&nbsp;/g, ' ').trim());
    }
    if (cells.length >= 5 && /^\d{4}\/\d{2}\/\d{2}$/.test(cells[0])) {
      records.push({
        date: cells[0].replace(/\//g, '-'),
        buy_lots: parseIntSafe_(cells[1]),
        sell_lots: parseIntSafe_(cells[2]),
        total_lots: parseIntSafe_(cells[3]),
        net_lots: parseIntSafe_(cells[4]),
      });
    }
  }
  return records;
}

function parseIntSafe_(text) {
  const cleaned = String(text || '').replace(/[,+\s]/g, '');
  if (!cleaned || cleaned === '--' || cleaned === '-0') return 0;
  const n = Number(cleaned);
  return isNaN(n) ? 0 : Math.round(n);
}

function fmtEbrokerDate_(isoDate) {
  const parts = isoDate.split('-');
  return Number(parts[0]) + '-' + Number(parts[1]) + '-' + Number(parts[2]);
}

function writeChunkedCache_(cache, prefix, obj, ttlSeconds) {
  try {
    const str = JSON.stringify(obj);
    const chunkSize = 80000;
    const count = Math.ceil(str.length / chunkSize);
    const map = {};
    map[prefix + '_n'] = String(count);
    for (let i = 0; i < count; i++) {
      map[prefix + '_' + i] = str.slice(i * chunkSize, (i + 1) * chunkSize);
    }
    cache.putAll(map, ttlSeconds);
  } catch (e) {
    // ignore
  }
}

function readChunkedCache_(cache, prefix) {
  try {
    const nStr = cache.get(prefix + '_n');
    if (!nStr) return null;
    const n = Number(nStr);
    const keys = [];
    for (let i = 0; i < n; i++) keys.push(prefix + '_' + i);
    const map = cache.getAll(keys);
    let combined = '';
    for (let i = 0; i < n; i++) {
      if (!map[prefix + '_' + i]) return null;
      combined += map[prefix + '_' + i];
    }
    return JSON.parse(combined);
  } catch (e) {
    return null;
  }
}

/* ============================================================================
 * 6. 每日 18:35 HTML 郵件範本建構（支援自訂統計天數）
 * ============================================================================ */

function fmtLotsEmail_(val, signed) {
  if (val === null || val === undefined || isNaN(val)) return '待更新';
  const isInt = Math.abs(val - Math.round(val)) < 1e-6;
  const absStr = isInt
    ? Math.abs(Math.round(val)).toLocaleString('en-US')
    : Math.abs(val).toFixed(1);
  if (val === 0) return '0';
  if (!signed) return val < 0 ? '-' + absStr : absStr;
  return val > 0 ? '+' + absStr : '-' + absStr;
}

function colorForVal_(val) {
  if (!val) return '#64748b';
  return val > 0 ? '#c92a2a' : '#137a4b';
}

function winLabelEmail_(w) {
  return Number(w) === 1 ? '今日(1日)' : '近' + Number(w) + '日';
}

function buildEmailHtml_(result) {
  let webAppUrl = '';
  try {
    webAppUrl = ScriptApp.getService().getUrl() || '';
  } catch (e) {
    webAppUrl = '';
  }

  const winArr = result.window_days || [1, 3, CONFIG.CUSTOM_DAY_A || 5, CONFIG.CUSTOM_DAY_B || 10];
  const uniqueKeys = [];
  winArr.forEach(function (w) {
    const k = String(w);
    if (uniqueKeys.indexOf(k) === -1) uniqueKeys.push(k);
  });

  const stockIds = result.stocks
    .map(function (s) {
      return s.stock_id;
    })
    .join(',');
  const brokerIds = result.watch_brokers
    .map(function (b) {
      return b.id;
    })
    .join(',');
  const shareUrl = webAppUrl
    ? webAppUrl +
      '?stocks=' +
      encodeURIComponent(stockIds) +
      '&brokers=' +
      encodeURIComponent(brokerIds) +
      '&w3=' +
      winArr[2] +
      '&w4=' +
      winArr[3]
    : '';

  const watchedSet = {};
  result.watch_brokers.forEach(function (b) {
    watchedSet[b.name] = true;
  });

  const lastKey = String(winArr[3] || uniqueKeys[uniqueKeys.length - 1]);

  const sections = result.stocks
    .map(function (d) {
      const spColor = colorForVal_(d.latest_spread);
      const spStr =
        d.latest_spread !== null
          ? (d.latest_spread > 0 ? '+' : '') +
            d.latest_spread +
            ' (' +
            (d.latest_pct_change > 0 ? '+' : '') +
            d.latest_pct_change +
            '%)'
          : '-';

      const watchHeaders = winArr
        .map(function (w) {
          return (
            '<th style="padding:7px;text-align:right;border-bottom:1px solid #e2e8f0;">' +
            winLabelEmail_(w) +
            '</th>'
          );
        })
        .join('');

      const watchRows = d.watch_brokers
        .map(function (wb) {
          const w = wb.windows;
          return (
            '<tr>' +
            '<td style="padding:8px;border-bottom:1px solid #e5e7eb;font-weight:700;color:#8f5600;background:#fff8e6;">⭐ ' +
            wb.name +
            ' (' +
            wb.id +
            ')</td>' +
            winArr
              .map(function (wVal) {
                const st = w[String(wVal)] || {};
                const v = st.net_lots || 0;
                const ap =
                  st.avg_buy_price !== null && st.avg_buy_price !== undefined
                    ? '<div style="font-size:11px;font-weight:400;color:#64748b;">均買 ' +
                      Number(st.avg_buy_price).toLocaleString('en-US', {
                        minimumFractionDigits: 1,
                        maximumFractionDigits: 2,
                      }) +
                      '</div>'
                    : '<div style="font-size:11px;font-weight:400;color:#94a3b8;">均買 —</div>';
                return (
                  '<td style="padding:8px;border-bottom:1px solid #e5e7eb;text-align:right;font-weight:700;color:' +
                  colorForVal_(v) +
                  ';">' +
                  fmtLotsEmail_(v, true) +
                  ' 張' +
                  ap +
                  '</td>'
                );
              })
              .join('') +
            '<td style="padding:8px;border-bottom:1px solid #e5e7eb;text-align:right;color:#475569;">' +
            fmtLotsEmail_((w[lastKey] && w[lastKey].buy_lots) || 0, false) +
            ' / ' +
            fmtLotsEmail_((w[lastKey] && w[lastKey].sell_lots) || 0, false) +
            '</td>' +
            '</tr>'
          );
        })
        .join('');

      const winTables = uniqueKeys
        .map(function (k) {
          const wd = d.windows[k];
          if (!wd) return '';
          let rowsHtml = '';
          for (let i = 0; i < 10; i++) {
            const b = wd.buyers[i];
            const s = wd.sellers[i];
            const bBg = b && watchedSet[b.broker_name] ? 'background:#fff8e6;font-weight:700;' : '';
            const sBg = s && watchedSet[s.broker_name] ? 'background:#fff8e6;font-weight:700;' : '';
            const bAvg =
              b && b.avg_buy_price !== null && b.avg_buy_price !== undefined
                ? Number(b.avg_buy_price).toLocaleString('en-US', {
                    minimumFractionDigits: 1,
                    maximumFractionDigits: 2,
                  })
                : '—';
            rowsHtml +=
              '<tr>' +
              '<td style="padding:6px;border-bottom:1px solid #f1f5f9;text-align:center;color:#64748b;">' +
              (i + 1) +
              '</td>' +
              '<td style="padding:6px;border-bottom:1px solid #f1f5f9;' +
              bBg +
              '">' +
              (b ? b.broker_name + (watchedSet[b.broker_name] ? ' ⭐' : '') : '-') +
              '</td>' +
              '<td style="padding:6px;border-bottom:1px solid #f1f5f9;text-align:right;font-weight:700;color:#c92a2a;' +
              bBg +
              '">' +
              (b ? fmtLotsEmail_(b.net_lots, true) : '-') +
              '</td>' +
              '<td style="padding:6px;border-bottom:1px solid #f1f5f9;text-align:right;color:#183642;font-weight:600;' +
              bBg +
              '">' +
              bAvg +
              '</td>' +
              '<td style="padding:6px;border-bottom:1px solid #f1f5f9;border-left:1px solid #e2e8f0;' +
              sBg +
              '">' +
              (s ? s.broker_name + (watchedSet[s.broker_name] ? ' ⭐' : '') : '-') +
              '</td>' +
              '<td style="padding:6px;border-bottom:1px solid #f1f5f9;text-align:right;font-weight:700;color:#137a4b;' +
              sBg +
              '">' +
              (s ? fmtLotsEmail_(s.net_lots, true) : '-') +
              '</td>' +
              '</tr>';
          }

          return (
            '<h4 style="margin:18px 0 6px;font-size:14px;color:#1e293b;">' +
            winLabelEmail_(k) +
            ' Top 10（' +
            wd.start_date +
            ' ~ ' +
            wd.end_date +
            '）</h4>' +
            '<table style="width:100%;border-collapse:collapse;font-size:12.5px;border:1px solid #e2e8f0;">' +
            '<thead><tr style="background:#f8fafc;color:#475569;">' +
            '<th style="padding:6px;border-bottom:1px solid #e2e8f0;">#</th>' +
            '<th style="padding:6px;border-bottom:1px solid #e2e8f0;text-align:left;color:#c92a2a;">買超分點</th>' +
            '<th style="padding:6px;border-bottom:1px solid #e2e8f0;text-align:right;color:#c92a2a;">買超(張)</th>' +
            '<th style="padding:6px;border-bottom:1px solid #e2e8f0;text-align:right;color:#183642;">均買價</th>' +
            '<th style="padding:6px;border-bottom:1px solid #e2e8f0;border-left:1px solid #e2e8f0;text-align:left;color:#137a4b;">賣超分點</th>' +
            '<th style="padding:6px;border-bottom:1px solid #e2e8f0;text-align:right;color:#137a4b;">賣超(張)</th>' +
            '</tr></thead><tbody>' +
            rowsHtml +
            '</tbody></table>'
          );
        })
        .join('');

      const latestInst = d.recent_prices[0] || {};
      const instSummary =
        latestInst.foreign_lots !== null && latestInst.foreign_lots !== undefined
          ? '外資 ' +
            fmtLotsEmail_(latestInst.foreign_lots, true) +
            ' 張｜投信 ' +
            fmtLotsEmail_(latestInst.trust_lots, true) +
            ' 張｜自營商 ' +
            fmtLotsEmail_(latestInst.dealer_lots, true) +
            ' 張'
          : '三大法人待更新';

      return (
        '<div style="background:#ffffff;border:1px solid #e2e8f0;border-radius:10px;padding:18px;margin-bottom:22px;">' +
        '<div style="border-bottom:1px solid #e2e8f0;padding-bottom:12px;margin-bottom:14px;">' +
        '<span style="font-size:20px;font-weight:700;color:#0f172a;">' +
        d.stock_name +
        ' (' +
        d.stock_id +
        ')</span>' +
        '<span style="margin-left:12px;font-size:16px;font-weight:700;color:' +
        spColor +
        ';">' +
        d.latest_close +
        ' 元 ' +
        spStr +
        '</span>' +
        '<div style="font-size:12px;color:#64748b;margin-top:4px;">分點日期：' +
        d.latest_broker_date +
        '｜成交量：' +
        d.latest_volume_lots +
        ' 張｜' +
        instSummary +
        '</div>' +
        '</div>' +
        '<h3 style="margin:0 0 8px;font-size:15px;color:#0f172a;">⭐ 特別關注分點追蹤</h3>' +
        '<table style="width:100%;border-collapse:collapse;font-size:13px;border:1px solid #e2e8f0;margin-bottom:14px;">' +
        '<thead><tr style="background:#f8fafc;color:#475569;">' +
        '<th style="padding:7px;text-align:left;border-bottom:1px solid #e2e8f0;">分點</th>' +
        watchHeaders +
        '<th style="padding:7px;text-align:right;border-bottom:1px solid #e2e8f0;">近' +
        lastKey +
        '日買/賣</th>' +
        '</tr></thead><tbody>' +
        watchRows +
        '</tbody></table>' +
        winTables +
        '</div>'
      );
    })
    .join('');

  return (
    '<div style="font-family:-apple-system,BlinkMacSystemFont,\'Noto Sans TC\',sans-serif;background:#f4f5f2;padding:20px;color:#15191f;max-width:860px;margin:0 auto;">' +
    '<div style="margin-bottom:16px;">' +
    '<h2 style="margin:0 0 4px;font-size:20px;color:#183642;">台股券商分點每日回報</h2>' +
    '<div style="font-size:12px;color:#64748b;">產出時間：' +
    result.updated_at_tw +
    ' (台灣時間)｜統計區間：' +
    winArr.join(' / ') +
    ' 日｜紅＝買超 / 綠＝賣超</div>' +
    (shareUrl
      ? '<div style="margin-top:10px;"><a href="' +
        shareUrl +
        '" style="display:inline-block;background:#183642;color:#ffffff;text-decoration:none;padding:8px 16px;border-radius:6px;font-size:13px;font-weight:600;">開啟互動網頁查詢更多股票 →</a></div>'
      : '') +
    '</div>' +
    sections +
    '</div>'
  );
}

function buildEmailPlainText_(result) {
  const winArr = result.window_days || [1, 3, CONFIG.CUSTOM_DAY_A || 5, CONFIG.CUSTOM_DAY_B || 10];
  const lines = ['台股券商分點每日回報 (' + result.updated_at_tw + ' UTC+8)', ''];
  result.stocks.forEach(function (d) {
    lines.push('=== ' + d.stock_name + ' (' + d.stock_id + ') 收盤 ' + d.latest_close + ' ===');
    d.watch_brokers.forEach(function (wb) {
      const w = wb.windows;
      const summary = winArr
        .map(function (wVal) {
          return wVal + '日 ' + fmtLotsEmail_((w[String(wVal)] && w[String(wVal)].net_lots) || 0, true);
        })
        .join(' / ');
      lines.push('  * ' + wb.name + ': ' + summary + ' 張');
    });
    lines.push('');
  });
  return lines.join('\n');
}
