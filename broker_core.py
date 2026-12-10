"""Core data-fetching and resolution logic for Taiwan Stock Broker-Branch Tracker.

Shared by both local/container server (server.py) and Vercel serverless handler (api/index.py).
Zero external dependencies (Python 3 standard library only).
"""

from __future__ import annotations

import concurrent.futures
import datetime as dt
import json
import os
import re
import threading
import time
import urllib.error
import urllib.parse
import urllib.request
from collections import defaultdict
from typing import Any

FINMIND_V4_DATA = "https://api.finmindtrade.com/api/v4/data"
EBROKER_MIRRORS = [
    "https://5850web.moneydj.com",
    "https://jdata.yuanta.com.tw",
    "https://djinfo.cathaysec.com.tw",
    "https://fubon-ebrokerdj.fbs.com.tw",
]
USER_AGENT = "curl/8.5.0"
TW_TZ = dt.timezone(dt.timedelta(hours=8))
WINDOWS = [1, 3, 5, 10]
CACHE_TTL_SECONDS = 300

DEFAULT_WATCH_BROKERS = [
    {"id": "9871", "bhid": "9800", "name": "元大-忠孝"},
    {"id": "9A92", "bhid": "9A00", "name": "永豐金-萬盛"},
]


def http_get(url: str, headers: dict[str, str] | None = None, timeout: int = 12) -> bytes:
    hdrs = {"User-Agent": USER_AGENT}
    if headers:
        hdrs.update(headers)
    req = urllib.request.Request(url, headers=hdrs)
    with urllib.request.urlopen(req, timeout=timeout) as resp:
        return resp.read()


def ebroker_get(path: str, timeout: int = 10) -> str:
    last_err: Exception | None = None
    for base in EBROKER_MIRRORS:
        try:
            return http_get(f"{base}{path}", timeout=timeout).decode("big5", errors="ignore")
        except Exception as exc:
            last_err = exc
    raise RuntimeError(f"所有公開分點鏡像站皆無法連線 ({path}): {last_err}")


def finmind_get(url: str, params: dict[str, str], token: str | None = None) -> dict[str, Any]:
    full_url = f"{url}?{urllib.parse.urlencode(params)}"
    headers = {"Authorization": f"Bearer {token}"} if token else None
    try:
        raw = http_get(full_url, headers=headers, timeout=15)
        return json.loads(raw.decode("utf-8"))
    except urllib.error.HTTPError as exc:
        body = exc.read().decode("utf-8", errors="ignore")
        try:
            return json.loads(body)
        except json.JSONDecodeError:
            return {"status": exc.code, "msg": body, "data": []}


def parse_int(text: str) -> int:
    cleaned = text.replace(",", "").replace("+", "").strip()
    if not cleaned or cleaned in ("--", "-0"):
        return 0
    return int(float(cleaned))


def fmt_ebroker_date(iso_date: str) -> str:
    y, m, d = iso_date.split("-")
    return f"{int(y)}-{int(m)}-{int(d)}"


class DirectoryCache:
    """In-memory cache for FinMind stock directory and broker directory."""

    def __init__(self) -> None:
        self._lock = threading.Lock()
        self._loaded_at: float = 0.0
        self.stocks: list[dict[str, Any]] = []
        self.stocks_by_id: dict[str, dict[str, Any]] = {}
        self.brokers: list[dict[str, Any]] = []
        self.brokers_by_id: dict[str, dict[str, Any]] = {}
        self.stock_cache: dict[str, tuple[float, dict[str, Any]]] = {}

    def ensure_loaded(self) -> None:
        with self._lock:
            now = time.time()
            if self.stocks and (now - self._loaded_at < 6 * 3600):
                return
            token = os.environ.get("FINMIND_TOKEN", "").strip() or None
            with concurrent.futures.ThreadPoolExecutor(max_workers=2) as pool:
                f_stocks = pool.submit(
                    finmind_get, FINMIND_V4_DATA, {"dataset": "TaiwanStockInfo"}, token
                )
                f_brokers = pool.submit(
                    finmind_get,
                    FINMIND_V4_DATA,
                    {"dataset": "TaiwanSecuritiesTraderInfo"},
                    token,
                )
                raw_stocks = f_stocks.result().get("data", [])
                raw_brokers = f_brokers.result().get("data", [])

            latest_global_date = max((r.get("date", "") for r in raw_stocks), default="")
            by_id: dict[str, dict[str, Any]] = {}
            for row in raw_stocks:
                sid = str(row.get("stock_id", "")).strip()
                sname = str(row.get("stock_name", "")).strip()
                if not sid or not sname:
                    continue
                prev = by_id.get(sid)
                if not prev or row.get("date", "") >= prev.get("date", ""):
                    by_id[sid] = {
                        "stock_id": sid,
                        "stock_name": sname,
                        "type": row.get("type", ""),
                        "industry": row.get("industry_category", ""),
                        "date": row.get("date", ""),
                        "active": bool(
                            latest_global_date
                            and row.get("date", "") >= latest_global_date[:7]
                        ),
                    }
            self.stocks_by_id = by_id
            self.stocks = sorted(
                by_id.values(),
                key=lambda s: (
                    0 if s["active"] else 1,
                    0 if re.fullmatch(r"\d{4}", s["stock_id"]) else 1,
                    s["stock_id"],
                ),
            )

            b_by_id: dict[str, dict[str, Any]] = {}
            for row in raw_brokers:
                bid = str(row.get("securities_trader_id", "")).strip()
                bname = str(row.get("securities_trader", "")).strip()
                if not bid or not bname:
                    continue
                b_by_id[bid] = {
                    "id": bid,
                    "name": bname,
                    "address": row.get("address", ""),
                }
            for bid, b in b_by_id.items():
                candidates = []
                if len(bid) == 4:
                    candidates.extend([bid[:3] + "0", bid[:2] + "00"])
                bhid = bid
                for cand in candidates:
                    if cand in b_by_id and "-" not in b_by_id[cand]["name"]:
                        bhid = cand
                        break
                else:
                    for cand in candidates:
                        if cand in b_by_id:
                            bhid = cand
                            break
                b["bhid"] = bhid

            self.brokers_by_id = b_by_id
            self.brokers = sorted(b_by_id.values(), key=lambda x: x["id"])
            self._loaded_at = now

    def search_stocks(self, query: str, limit: int = 12) -> list[dict[str, Any]]:
        self.ensure_loaded()
        q = query.strip()
        if not q:
            return []
        q_lower = q.lower()
        scored: list[tuple[int, dict[str, Any]]] = []
        for s in self.stocks:
            sid = s["stock_id"]
            sname = s["stock_name"]
            sid_l = sid.lower()
            sname_l = sname.lower()
            rank: int | None = None
            if sid_l == q_lower:
                rank = 0
            elif sname_l == q_lower:
                rank = 1 if s["active"] else 6
            elif sid_l.startswith(q_lower):
                rank = 2 if s["active"] else 7
            elif sname_l.startswith(q_lower):
                rank = 3 if s["active"] else 8
            elif q_lower in sname_l:
                rank = 4 if s["active"] else 9
            elif q_lower in sid_l:
                rank = 5 if s["active"] else 10
            if rank is not None:
                scored.append((rank, s))
        scored.sort(
            key=lambda item: (
                item[0],
                0 if item[1]["active"] else 1,
                len(item[1]["stock_id"]),
                item[1]["stock_id"],
            )
        )
        return [item[1] for item in scored[:limit]]

    def resolve_stock(self, query: str) -> dict[str, Any] | None:
        self.ensure_loaded()
        q = query.strip()
        if not q:
            return None
        m = re.search(r"(\d{4,6}[A-Za-z]?)", q)
        if m and m.group(1) in self.stocks_by_id:
            return self.stocks_by_id[m.group(1)]
        matches = self.search_stocks(q, limit=5)
        if not matches:
            return None
        active_matches = [s for s in matches if s["active"]]
        return active_matches[0] if active_matches else matches[0]

    def search_brokers(self, query: str, limit: int = 12) -> list[dict[str, Any]]:
        self.ensure_loaded()
        q = query.strip()
        if not q:
            return []
        q_norm = q.replace("-", "").replace(" ", "").lower()
        scored: list[tuple[int, dict[str, Any]]] = []
        for b in self.brokers:
            bid_l = b["id"].lower()
            bname_norm = b["name"].replace("-", "").replace(" ", "").lower()
            rank: int | None = None
            if bid_l == q_norm or bname_norm == q_norm:
                rank = 0
            elif bid_l.startswith(q_norm) or bname_norm.startswith(q_norm):
                rank = 1
            elif q_norm in bname_norm or q_norm in bid_l:
                rank = 2
            if rank is not None:
                scored.append((rank, b))
        scored.sort(key=lambda x: (x[0], x[1]["id"]))
        return [x[1] for x in scored[:limit]]

    def resolve_broker(self, broker: dict[str, Any] | str) -> dict[str, str]:
        self.ensure_loaded()
        if isinstance(broker, str):
            broker = {"id": broker, "name": broker}
        bid = str(broker.get("id", "")).strip()
        if bid and bid in self.brokers_by_id:
            found = self.brokers_by_id[bid]
            return {"id": found["id"], "bhid": found["bhid"], "name": found["name"]}
        name = str(broker.get("name", "")).strip()
        if name:
            matches = self.search_brokers(name, limit=1)
            if matches:
                found = matches[0]
                return {"id": found["id"], "bhid": found["bhid"], "name": found["name"]}
        return {
            "id": bid,
            "bhid": str(broker.get("bhid", bid[:2] + "00" if len(bid) == 4 else bid)),
            "name": name or bid,
        }


DIRECTORY = DirectoryCache()


def fetch_ebroker_latest_date(stock_id: str) -> str | None:
    html = ebroker_get(f"/z/zc/zco/zco.djhtm?a={stock_id}")
    m = re.search(r"最後更新日[：:]\s*(\d{4})/(\d{2})/(\d{2})", html)
    if not m:
        return None
    return f"{m.group(1)}-{m.group(2)}-{m.group(3)}"


def fetch_ebroker_top10(
    stock_id: str, start_iso: str, end_iso: str
) -> tuple[list[dict[str, Any]], list[dict[str, Any]]]:
    path = (
        f"/z/zc/zco/zco.djhtm"
        f"?a={stock_id}&e={fmt_ebroker_date(start_iso)}&f={fmt_ebroker_date(end_iso)}"
    )
    html = ebroker_get(path)
    rows = re.findall(r"<tr[^>]*>(.*?)</tr>", html, re.S | re.I)
    buyers: list[dict[str, Any]] = []
    sellers: list[dict[str, Any]] = []
    for r in rows:
        cells = [
            re.sub(r"<[^>]+>", "", c).strip()
            for c in re.findall(r"<td[^>]*>(.*?)</td>", r, re.S | re.I)
        ]
        if len(cells) != 10 or cells[0] == "買超券商":
            continue
        if cells[0] and len(buyers) < 10:
            buyers.append(
                {
                    "broker_name": cells[0],
                    "buy_lots": parse_int(cells[1]),
                    "sell_lots": parse_int(cells[2]),
                    "net_lots": parse_int(cells[3]),
                    "share_pct": cells[4],
                }
            )
        if cells[5] and len(sellers) < 10:
            sellers.append(
                {
                    "broker_name": cells[5],
                    "buy_lots": parse_int(cells[6]),
                    "sell_lots": parse_int(cells[7]),
                    "net_lots": -abs(parse_int(cells[8])),
                    "share_pct": cells[9],
                }
            )
    return buyers, sellers


def fetch_ebroker_single_history(
    stock_id: str, broker_id: str, bhid: str
) -> list[dict[str, Any]]:
    path = f"/z/zc/zco/zco0/zco0.djhtm?a={stock_id}&b={broker_id}&BHID={bhid}"
    html = ebroker_get(path)
    rows = re.findall(r"<tr[^>]*>(.*?)</tr>", html, re.S | re.I)
    records: list[dict[str, Any]] = []
    for r in rows:
        cells = [
            re.sub(r"<[^>]+>", "", c).strip()
            for c in re.findall(r"<td[^>]*>(.*?)</td>", r, re.S | re.I)
        ]
        if len(cells) >= 5 and re.match(r"^\d{4}/\d{2}/\d{2}$", cells[0]):
            records.append(
                {
                    "date": cells[0].replace("/", "-"),
                    "buy_lots": parse_int(cells[1]),
                    "sell_lots": parse_int(cells[2]),
                    "total_lots": parse_int(cells[3]),
                    "net_lots": parse_int(cells[4]),
                }
            )
    return records


def fetch_stock_report(
    stock_meta: dict[str, Any],
    watch_brokers: list[dict[str, str]],
    force: bool = False,
) -> dict[str, Any]:
    stock_id = stock_meta["stock_id"]
    stock_name = stock_meta["stock_name"]
    broker_key = ",".join(sorted(b["id"] for b in watch_brokers))
    cache_key = f"{stock_id}|{broker_key}"
    now = time.time()
    if not force:
        cached = DIRECTORY.stock_cache.get(cache_key)
        if cached and (now - cached[0] < CACHE_TTL_SECONDS):
            return cached[1]

    token = os.environ.get("FINMIND_TOKEN", "").strip() or None
    now_tw = dt.datetime.now(TW_TZ)
    start_date = (now_tw.date() - dt.timedelta(days=40)).isoformat()

    with concurrent.futures.ThreadPoolExecutor(max_workers=3) as pool:
        f_price = pool.submit(
            finmind_get,
            FINMIND_V4_DATA,
            {"dataset": "TaiwanStockPrice", "data_id": stock_id, "start_date": start_date},
            token,
        )
        f_inst = pool.submit(
            finmind_get,
            FINMIND_V4_DATA,
            {
                "dataset": "TaiwanStockInstitutionalInvestorsBuySell",
                "data_id": stock_id,
                "start_date": start_date,
            },
            token,
        )
        f_latest_date = pool.submit(fetch_ebroker_latest_date, stock_id)

        price_rows = sorted(f_price.result().get("data", []), key=lambda x: x["date"])
        inst_rows = f_inst.result().get("data", [])
        latest_broker_date = f_latest_date.result()

    if not price_rows:
        raise RuntimeError(f"查無 {stock_name} ({stock_id}) 近期股價資料")

    price_map = {r["date"]: r for r in price_rows}
    all_trading_dates = [r["date"] for r in price_rows]
    latest_price_date = all_trading_dates[-1]

    if not latest_broker_date:
        latest_broker_date = latest_price_date

    broker_dates = [d for d in all_trading_dates if d <= latest_broker_date]
    if not broker_dates:
        broker_dates = all_trading_dates[-10:]

    inst_map: dict[str, dict[str, float]] = defaultdict(
        lambda: {"foreign": 0.0, "trust": 0.0, "dealer": 0.0, "total": 0.0}
    )
    for row in inst_rows:
        d = row["date"]
        net_lots = (row.get("buy", 0) - row.get("sell", 0)) / 1000.0
        name = row.get("name", "")
        if name in ("Foreign_Investor", "Foreign_Dealer_Self"):
            inst_map[d]["foreign"] += net_lots
        elif name == "Investment_Trust":
            inst_map[d]["trust"] += net_lots
        elif name in ("Dealer", "Dealer_self", "Dealer_Hedging"):
            inst_map[d]["dealer"] += net_lots
        inst_map[d]["total"] += net_lots

    windows_data: dict[str, Any] = {}
    watch_hist_map: dict[str, list[dict[str, Any]]] = {}

    with concurrent.futures.ThreadPoolExecutor(max_workers=8) as pool:
        win_futures: dict[int, tuple[list[str], concurrent.futures.Future]] = {}
        for w in WINDOWS:
            w_dates = broker_dates[-w:]
            win_futures[w] = (
                w_dates,
                pool.submit(fetch_ebroker_top10, stock_id, w_dates[0], w_dates[-1]),
            )
        broker_futures: dict[str, concurrent.futures.Future] = {}
        for wb in watch_brokers:
            broker_futures[wb["id"]] = pool.submit(
                fetch_ebroker_single_history, stock_id, wb["id"], wb["bhid"]
            )

        for w, (w_dates, fut) in win_futures.items():
            buyers, sellers = fut.result()
            windows_data[str(w)] = {
                "days": len(w_dates),
                "start_date": w_dates[0],
                "end_date": w_dates[-1],
                "buyers": buyers,
                "sellers": sellers,
            }

        for bid, fut in broker_futures.items():
            try:
                watch_hist_map[bid] = fut.result()
            except Exception:
                watch_hist_map[bid] = []

    watch_summary: list[dict[str, Any]] = []
    for wb in watch_brokers:
        hist = watch_hist_map.get(wb["id"], [])
        hmap = {r["date"]: r for r in hist}
        daily_hist = []
        for d in reversed(broker_dates[-10:]):
            rec = hmap.get(d, {"buy_lots": 0, "sell_lots": 0, "net_lots": 0})
            daily_hist.append(
                {
                    "date": d,
                    "buy_lots": rec["buy_lots"],
                    "sell_lots": rec["sell_lots"],
                    "net_lots": rec["net_lots"],
                    "close": price_map.get(d, {}).get("close"),
                }
            )
        w_stats: dict[str, Any] = {}
        for w in WINDOWS:
            w_dates = broker_dates[-w:]
            buy_sum = sum(hmap.get(d, {}).get("buy_lots", 0) for d in w_dates)
            sell_sum = sum(hmap.get(d, {}).get("sell_lots", 0) for d in w_dates)
            net_sum = sum(hmap.get(d, {}).get("net_lots", 0) for d in w_dates)
            rank_info = None
            for idx, item in enumerate(windows_data[str(w)]["buyers"], start=1):
                if item["broker_name"] == wb["name"]:
                    rank_info = {"side": "buy", "rank": idx}
                    break
            if not rank_info:
                for idx, item in enumerate(windows_data[str(w)]["sellers"], start=1):
                    if item["broker_name"] == wb["name"]:
                        rank_info = {"side": "sell", "rank": idx}
                        break
            w_stats[str(w)] = {
                "buy_lots": buy_sum,
                "sell_lots": sell_sum,
                "net_lots": net_sum,
                "rank_info": rank_info,
            }
        watch_summary.append(
            {
                "id": wb["id"],
                "bhid": wb["bhid"],
                "name": wb["name"],
                "windows": w_stats,
                "daily": daily_hist,
            }
        )

    latest_p = price_rows[-1]
    prev_close = price_rows[-2]["close"] if len(price_rows) >= 2 else None
    spread = latest_p.get("spread")
    pct_change = (
        round(spread / prev_close * 100.0, 2)
        if (spread is not None and prev_close)
        else None
    )

    recent_prices = []
    for r in reversed(price_rows[-10:]):
        d = r["date"]
        inst = inst_map.get(d)
        recent_prices.append(
            {
                "date": d,
                "close": r.get("close"),
                "spread": r.get("spread"),
                "volume_lots": round(r.get("Trading_Volume", 0) / 1000.0, 1),
                "foreign_lots": round(inst["foreign"], 1) if inst else None,
                "trust_lots": round(inst["trust"], 1) if inst else None,
                "dealer_lots": round(inst["dealer"], 1) if inst else None,
            }
        )

    result = {
        "stock_id": stock_id,
        "stock_name": stock_name,
        "industry": stock_meta.get("industry", ""),
        "market": stock_meta.get("type", "").upper(),
        "generated_at_tw": now_tw.strftime("%Y-%m-%d %H:%M:%S"),
        "latest_price_date": latest_price_date,
        "latest_broker_date": latest_broker_date,
        "latest_close": latest_p.get("close"),
        "latest_spread": spread,
        "latest_pct_change": pct_change,
        "latest_volume_lots": round(latest_p.get("Trading_Volume", 0) / 1000.0, 1),
        "data_source": "公開券商分點 (eBrokerDJ) + FinMind API (股價/三大法人)",
        "watch_brokers": watch_summary,
        "windows": windows_data,
        "recent_prices": recent_prices,
    }
    DIRECTORY.stock_cache[cache_key] = (now, result)
    return result


def handle_query_payload(body: dict[str, Any]) -> dict[str, Any]:
    raw_stocks = body.get("stocks") or []
    if isinstance(raw_stocks, str):
        raw_stocks = [s for s in re.split(r"[,，、\s;；\n]+", raw_stocks.strip()) if s]
    raw_brokers = body.get("watch_brokers") or DEFAULT_WATCH_BROKERS
    force = bool(body.get("force", False))

    resolved_brokers = [DIRECTORY.resolve_broker(b) for b in raw_brokers]
    seen_b: set[str] = set()
    watch_brokers: list[dict[str, str]] = []
    for b in resolved_brokers:
        if b["id"] and b["id"] not in seen_b:
            seen_b.add(b["id"])
            watch_brokers.append(b)

    resolved_stocks: list[tuple[str, dict[str, Any] | None]] = []
    seen_s: set[str] = set()
    for q in raw_stocks:
        q_str = str(q).strip()
        if not q_str:
            continue
        meta = DIRECTORY.resolve_stock(q_str)
        if meta:
            if meta["stock_id"] in seen_s:
                continue
            seen_s.add(meta["stock_id"])
        resolved_stocks.append((q_str, meta))

    results: list[dict[str, Any]] = []
    errors: list[dict[str, str]] = []

    def worker(
        item: tuple[str, dict[str, Any] | None],
    ) -> tuple[str, dict[str, Any] | None, str | None]:
        q_str, meta = item
        if not meta:
            return q_str, None, f"找不到符合「{q_str}」的台股代號或名稱"
        try:
            data = fetch_stock_report(meta, watch_brokers, force=force)
            return q_str, data, None
        except Exception as exc:
            return q_str, None, f"{meta['stock_name']} ({meta['stock_id']}) 查詢失敗：{exc}"

    with concurrent.futures.ThreadPoolExecutor(
        max_workers=min(6, max(1, len(resolved_stocks)))
    ) as pool:
        for q_str, data, err in pool.map(worker, resolved_stocks):
            if err:
                errors.append({"query": q_str, "message": err})
            elif data:
                results.append(data)

    return {
        "updated_at_tw": dt.datetime.now(TW_TZ).strftime("%Y-%m-%d %H:%M:%S"),
        "watch_brokers": watch_brokers,
        "stocks": results,
        "errors": errors,
    }
