# 台股券商分點追蹤儀表板（多股一次更新・自訂統計天數）

輸入多檔台股名稱或代號（如 `健策、定穎`），一次批次查詢：
- **固定 `1 日（今日）`、`3 日`** ＋ **自訂兩組統計天數（區間 A / 區間 B，支援 1～120 個交易日，預設 5 日 / 10 日）** 的 Top 10 買超／賣超主力分點；
- **特別關注分點追蹤**（預設 **元大-忠孝 `9871`** 與 **永豐金-萬盛 `9A92`**，可自由搜尋增減全台灣任一券商分點），含近 10 日互動長條圖與完整自訂天數累計進出；
- **近 10 日股價與三大法人籌碼**；
- **專屬網址分享**：點右上角「複製分享連結」即可產生 `?stocks=3653,3715&brokers=9871,9A92&w3=5&w4=10` 連結。

資料來源為 **證交所／櫃買中心官方 OpenAPI ＋ 多節點公開券商分點資料**，純 Python 3 標準庫零外部相依、免 Token、不卡共用 IP 限流。

---

## 線上使用與部署方式

### 1. GitHub Pages（免費每日 18:35 自動更新靜態看板）
- 網址：`https://halaman888.github.io/tw-stock-broker-tracker/`
- 內建 GitHub Actions（`.github/workflows/daily-pages.yml`），於**週一至週五台灣時間 18:35** 自動抓取最新分點更新網頁；也可在 GitHub Actions 頁面手動點 **Run workflow** 自訂股票清單與天數區間。

### 2. 一鍵部署到 Vercel（免費動態公開網址，支援訪客自由輸入任意股票與即時修改天數）
[![Deploy with Vercel](https://vercel.com/button)](https://vercel.com/new/clone?repository-url=https://github.com/halaman888/tw-stock-broker-tracker)

已內建 `vercel.json` 與 `api/index.py`，點擊上方按鈕登入 Vercel 即可 30 秒上線，免任何額外設定。

### 3. Google Apps Script 版（含每日台灣時間 18:35 自動寄信）
本專案的 `gas/` 目錄同步收錄最新版 Google Apps Script 程式碼（`gas/Code.gs` 與 `gas/Index.html`），一樣支援固定 1/3 日＋自訂兩組統計天數，以及週一至週五台灣時間 18:35 自動寄出完整 HTML 分點日報至 Gmail。

### 4. 本機執行
```bash
python3 scripts/local_server.py --port 8080
```
開啟 `http://localhost:8080` 即可使用。
