# 台股券商分點追蹤儀表板（多股一次更新・可分享連結）

輸入多檔台股名稱或代號（如 `健策、定穎`），一次批次查詢 **1日 / 3日 / 5日 / 10日 Top 10 買賣超分點**、**指定特別關注分點（預設元大-忠孝、永豐金-萬盛）近 10 日互動圖表與明細**，以及 **三大法人籌碼**。

支援透過網址參數直接分享追蹤組合，例如：
`https://你的網址/?stocks=3653,3715&brokers=9871,9A92`

## 零相依性，一鍵免費部署成公開共享網頁

本專案使用純 Python 3 標準庫（無須安裝任何第三方套件），已內建三大免費雲端平台的部署設定檔：

### 方式一：Vercel（推薦，免費 24/7 HTTPS 網址）
1. 將本資料夾推送至您的 GitHub 儲存庫。
2. 前往 [vercel.com/new](https://vercel.com/new) 匯入該 GitHub 儲存庫。
3. 直接點擊 **Deploy**（已內建 `vercel.json` 與 `api/index.py` + `public/`，無需額外設定）。
4. 部署完成後即獲得永久公開網址 `https://<your-project>.vercel.app`，可隨時點右上角「**複製分享連結**」分享給朋友。

### 方式二：Render（免費 Blueprint）
1. 推送至 GitHub 後，前往 [render.com](https://render.com) → **New +** → **Blueprint**，選擇本儲存庫（自動讀取 `render.yaml`）。

### 方式三：本機執行
```bash
python3 server.py --port 8080
```
開啟 `http://localhost:8080` 即可使用。
