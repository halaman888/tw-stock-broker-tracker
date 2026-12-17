"""Core data-fetching and resolution engine for Taiwan Stock Broker-Branch Tracker (v3).

Features:
  - 100% official TWSE/TPEx OpenAPI + multi-mirror MoneyDJ/eBrokerDJ (zero FinMind IP rate limit)
  - Fixed 1-day & 3-day windows + two user-customizable trading-day windows (w3, w4; default 5 & 10, up to 120)
  - Extended single-broker history (up to 120+ trading days via custom D/E date range)
  - Zero external dependencies (Python 3 standard library only)
"""

from __future__ import annotations

import concurrent.futures
import datetime as dt
import json
import re
import threading
import time
import urllib.error
import urllib.parse
import urllib.request
from pathlib import Path
from typing import Any

TWSE_ALL_URL = "https://openapi.twse.com.tw/v1/exchangeReport/STOCK_DAY_ALL"
TPEX_ALL_URL = "https://www.tpex.org.tw/openapi/v1/mopsfin_t187ap03_O"
BUNDLED_DIR_PATH = Path(__file__).resolve().parent / "stock_directory.json"
EBROKER_MIRRORS = [
    "https://5850web.moneydj.com",
    "https://jdata.yuanta.com.tw",
    "https://djinfo.cathaysec.com.tw",
    "https://fubon-ebrokerdj.fbs.com.tw",
]
USER_AGENT = "curl/8.5.0"
TW_TZ = dt.timezone(dt.timedelta(hours=8))
CACHE_TTL_SECONDS = 300
MAX_CUSTOM_DAYS = 120

DEFAULT_WATCH_BROKERS = [
    {"id": "9871", "bhid": "9800", "name": "元大-忠孝"},
    {"id": "9A92", "bhid": "9A00", "name": "永豐金-萬盛"},
]
DEFAULT_CUSTOM_WINDOWS = (5, 10)


_MIRROR_COUNTER = 0
_MIRROR_LOCK = threading.Lock()
FAST_EBROKER_MIRRORS = [
    "https://5850web.moneydj.com",
    "https://jdata.yuanta.com.tw",
    "https://djinfo.cathaysec.com.tw",
]


def http_get(url: str, headers: dict[str, str] | None = None, timeout: int = 12) -> bytes:
    hdrs = {"User-Agent": USER_AGENT}
    if headers:
        hdrs.update(headers)
    req = urllib.request.Request(url, headers=hdrs)
    with urllib.request.urlopen(req, timeout=timeout) as resp:
        return resp.read()


def ebroker_get(path: str, timeout: int = 5, decode: str = "big5") -> str:
    global _MIRROR_COUNTER
    with _MIRROR_LOCK:
        start_idx = _MIRROR_COUNTER % len(FAST_EBROKER_MIRRORS)
        _MIRROR_COUNTER += 1
    ordered = (
        FAST_EBROKER_MIRRORS[start_idx:]
        + FAST_EBROKER_MIRRORS[:start_idx]
        + [m for m in EBROKER_MIRRORS if m not in FAST_EBROKER_MIRRORS]
    )
    last_err: Exception | None = None
    for base in ordered:
        try:
            raw = http_get(f"{base}{path}", timeout=timeout)
            return raw.decode(decode, errors="ignore")
        except Exception as exc:
            last_err = exc
    raise RuntimeError(f"所有公開分點鏡像站皆無法連線 ({path}): {last_err}")


def parse_int(text: str) -> int:
    cleaned = str(text or "").replace(",", "").replace("+", "").strip()
    if not cleaned or cleaned in ("--", "-0"):
        return 0
    try:
        return int(round(float(cleaned)))
    except ValueError:
        return 0


def fmt_ebroker_date(iso_date: str) -> str:
    y, m, d = iso_date.split("-")
    return f"{int(y)}-{int(m)}-{int(d)}"


def decode_broker_id(raw: str) -> str:
    s = str(raw or "").strip()
    if re.fullmatch(r"[0-9a-fA-F]{16}", s):
        return "".join(chr(int(s[i : i + 4], 16)) for i in range(0, 16, 4))
    return s


def normalize_windows(raw_windows: Any = None, w3: Any = None, w4: Any = None) -> list[int]:
    """Always returns [1, 3, customA, customB] with clamped 1..120 trading days."""
    c3, c4 = DEFAULT_CUSTOM_WINDOWS
    if isinstance(raw_windows, (list, tuple)) and len(raw_windows) >= 4:
        c3, c4 = raw_windows[2], raw_windows[3]
    if w3 is not None:
        c3 = w3
    if w4 is not None:
        c4 = w4

    def clamp(val: Any, fallback: int) -> int:
        try:
            n = int(val)
        except (TypeError, ValueError):
            return fallback
        return max(1, min(MAX_CUSTOM_DAYS, n))

    return [1, 3, clamp(c3, DEFAULT_CUSTOM_WINDOWS[0]), clamp(c4, DEFAULT_CUSTOM_WINDOWS[1])]


class DirectoryCache:
    """In-memory cache for bundled + live TWSE/TPEx/Emerging stock directory and MoneyDJ broker directory."""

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
            if self.stocks and self.brokers and (now - self._loaded_at < 6 * 3600):
                return

            by_id: dict[str, dict[str, Any]] = {}
            # 1. Instant load from bundled TWSE + TPEx + Emerging directory (zero network timeout risk)
            if BUNDLED_DIR_PATH.is_file():
                try:
                    bundled = json.loads(BUNDLED_DIR_PATH.read_text(encoding="utf-8"))
                    for row in bundled:
                        if isinstance(row, list) and len(row) >= 3:
                            sid, sname, market = str(row[0]).strip(), str(row[1]).strip(), str(row[2]).strip()
                            if sid and sname:
                                by_id[sid] = {
                                    "stock_id": sid,
                                    "stock_name": sname,
                                    "type": market,
                                    "industry": "",
                                }
                except Exception:
                    pass

            # 2. Fetch broker list (and live stock updates only if bundled directory missing)
            with concurrent.futures.ThreadPoolExecutor(max_workers=3) as pool:
                f_brokers = pool.submit(self._fetch_brokers_safe)
                f_twse = pool.submit(self._fetch_json_safe, TWSE_ALL_URL, 5) if not by_id else None
                f_tpex = pool.submit(self._fetch_json_safe, TPEX_ALL_URL, 5) if not by_id else None
                broker_dict = f_brokers.result()
                twse_list = f_twse.result() if f_twse else []
                tpex_list = f_tpex.result() if f_tpex else []

            if isinstance(twse_list, list):
                for row in twse_list:
                    sid = str(row.get("Code", "")).strip()
                    sname = str(row.get("Name", "")).strip()
                    if sid and sname:
                        by_id[sid] = {
                            "stock_id": sid,
                            "stock_name": sname,
                            "type": "TWSE",
                            "industry": "",
                        }
            if isinstance(tpex_list, list):
                for row in tpex_list:
                    sid = str(row.get("SecuritiesCompanyCode", "")).strip()
                    sname = str(row.get("CompanyAbbreviation", "")).strip()
                    if sid and sname and sid not in by_id:
                        by_id[sid] = {
                            "stock_id": sid,
                            "stock_name": sname,
                            "type": "TPEx",
                            "industry": "",
                        }

            if by_id:
                self.stocks_by_id = by_id
                self.stocks = sorted(
                    by_id.values(),
                    key=lambda s: (0 if re.fullmatch(r"\d{4}", s["stock_id"]) else 1, s["stock_id"]),
                )

            for b in DEFAULT_WATCH_BROKERS:
                broker_dict.setdefault(b["id"], dict(b))
            if broker_dict:
                self.brokers_by_id = broker_dict
                self.brokers = sorted(broker_dict.values(), key=lambda x: x["id"])

            if self.stocks and self.brokers:
                self._loaded_at = now

    @staticmethod
    def _fetch_json_safe(url: str, timeout: int = 8) -> Any:
        try:
            return json.loads(http_get(url, timeout=timeout).decode("utf-8"))
        except Exception:
            return []

    @staticmethod
    def _fetch_brokers_safe() -> dict[str, dict[str, str]]:
        by_id: dict[str, dict[str, str]] = {}
        try:
            js_text = ebroker_get("/z/js/zbrokerjs.djjs", timeout=10, decode="big5")
            m = re.search(r"g_BrokerList\s*=\s*'([^']+)'", js_text)
            if not m:
                return by_id
            for grp in m.group(1).split(";"):
                items = grp.split("!")
                if not items or "," not in items[0]:
                    continue
                hq_id = decode_broker_id(items[0].split(",", 1)[0])
                for it in items[1:]:
                    if "," not in it:
                        continue
                    bid_raw, bname = it.split(",", 1)
                    bid = decode_broker_id(bid_raw)
                    bname = bname.strip()
                    if bid and bname and bid not in by_id:
                        by_id[bid] = {"id": bid, "bhid": hq_id, "name": bname}
        except Exception:
            pass
        return by_id

    def search_stocks(self, query: str, limit: int = 10) -> list[dict[str, Any]]:
        self.ensure_loaded()
        q = query.strip().lower()
        if not q:
            return []
        tokens = [t for t in re.split(r"[\s,，、;；]+", q) if t]
        scored: list[tuple[int, dict[str, Any]]] = []
        for s in self.stocks:
            sid_l = s["stock_id"].lower()
            sname_l = s["stock_name"].lower()
            rank: int | None = None
            if sid_l == q:
                rank = 0
            elif sname_l == q:
                rank = 1
            elif sid_l.startswith(q):
                rank = 2
            elif sname_l.startswith(q):
                rank = 3
            elif q in sname_l:
                rank = 4
            elif q in sid_l:
                rank = 5
            elif len(tokens) > 1 and all(t in sid_l or t in sname_l for t in tokens):
                rank = 1 if (sid_l in tokens and sname_l in tokens) else 4
            if rank is not None:
                scored.append((rank, s))
        scored.sort(key=lambda item: (item[0], len(item[1]["stock_id"]), item[1]["stock_id"]))
        return [item[1] for item in scored[:limit]]

    def resolve_stock(self, query: str) -> dict[str, Any] | None:
        self.ensure_loaded()
        q = query.strip()
        if not q:
            return None
        m = re.search(r"(\d{4,6}[A-Za-z]?)", q)
        if m:
            code = m.group(1)
            if code in self.stocks_by_id:
                return self.stocks_by_id[code]
            return {"stock_id": code, "stock_name": code, "type": "", "industry": ""}
        matches = self.search_stocks(q, limit=1)
        return matches[0] if matches else None

    def search_brokers(self, query: str, limit: int = 10) -> list[dict[str, Any]]:
        self.ensure_loaded()
        q_norm = query.replace("-", "").replace(" ", "").strip().lower()
        if not q_norm:
            return []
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


def parse_czkc1_kbar(text: str) -> list[dict[str, Any]]:
    parts = text.strip().split(" ")
    if len(parts) < 6:
        return []
    dates = parts[0].split(",")
    highs = parts[2].split(",")
    lows = parts[3].split(",")
    closes = parts[4].split(",")
    vols = parts[5].split(",")
    rows: list[dict[str, Any]] = []
    for d_raw, h_raw, l_raw, c_raw, v_raw in zip(dates, highs, lows, closes, vols):
        d_raw = d_raw.strip()
        if not re.fullmatch(r"\d{4}/\d{2}/\d{2}", d_raw):
            continue
        try:
            close = float(c_raw)
        except ValueError:
            continue
        try:
            high = float(h_raw)
            low = float(l_raw)
            avg_price = round((high + low + close) / 3.0, 2)
        except ValueError:
            high = close
            low = close
            avg_price = close
        try:
            vol = float(v_raw)
        except ValueError:
            vol = 0.0
        prev = rows[-1]["close"] if rows else None
        spread = round(close - prev, 2) if prev is not None else None
        rows.append(
            {
                "date": d_raw.replace("/", "-"),
                "high": high,
                "low": low,
                "close": close,
                "avg_price": avg_price,
                "spread": spread,
                "volume_lots": vol,
            }
        )
    return rows


def parse_institutional_html(html: str) -> dict[str, dict[str, int]]:
    out: dict[str, dict[str, int]] = {}
    for r in re.findall(r"<tr[^>]*>(.*?)</tr>", html, re.S | re.I):
        cells = [
            re.sub(r"<[^>]+>", "", c).replace("&nbsp;", " ").strip()
            for c in re.findall(r"<td[^>]*>(.*?)</td>", r, re.S | re.I)
        ]
        if len(cells) >= 4 and re.fullmatch(r"\d{3}/\d{2}/\d{2}", cells[0]):
            y, m, d = cells[0].split("/")
            iso = f"{int(y) + 1911}-{m}-{d}"
            out[iso] = {
                "foreign": parse_int(cells[1]),
                "trust": parse_int(cells[2]),
                "dealer": parse_int(cells[3]),
            }
    return out


def _extract_broker_link_ids(td_html: str) -> tuple[str, str]:
    m = re.search(r"b=([^&\"'\s]+)&(?:amp;)?BHID=([^&\"'\s]+)", td_html, re.I)
    if not m:
        return "", ""
    return decode_broker_id(m.group(1)), m.group(2).strip()


def calc_weighted_avg_buy_price(
    hmap: dict[str, dict[str, Any]],
    w_dates: list[str],
    price_map: dict[str, dict[str, Any]],
) -> float | None:
    """Compute volume-weighted estimated average buy price using daily typical price (H+L+C)/3."""
    total_val = 0.0
    total_lots = 0
    for d in w_dates:
        lots = hmap.get(d, {}).get("buy_lots", 0)
        if lots > 0 and d in price_map:
            p = price_map[d].get("avg_price")
            if p is None:
                p = price_map[d].get("close")
            if p is not None:
                total_val += lots * float(p)
                total_lots += lots
    if total_lots <= 0:
        return None
    return round(total_val / total_lots, 2)


def fetch_ebroker_top10(
    stock_id: str, start_iso: str, end_iso: str
) -> tuple[list[dict[str, Any]], list[dict[str, Any]]]:
    path = (
        f"/z/zc/zco/zco.djhtm"
        f"?a={stock_id}&e={fmt_ebroker_date(start_iso)}&f={fmt_ebroker_date(end_iso)}"
    )
    html = ebroker_get(path)
    buyers: list[dict[str, Any]] = []
    sellers: list[dict[str, Any]] = []
    for r in re.findall(r"<tr[^>]*>(.*?)</tr>", html, re.S | re.I):
        raw_tds = re.findall(r"<td[^>]*>(.*?)</td>", r, re.S | re.I)
        if len(raw_tds) != 10:
            continue
        cells = [
            re.sub(r"<[^>]+>", "", c).replace("&nbsp;", " ").strip()
            for c in raw_tds
        ]
        if cells[0] == "買超券商":
            continue
        if cells[0] and len(buyers) < 10:
            bid, bhid = _extract_broker_link_ids(raw_tds[0])
            buyers.append(
                {
                    "broker_id": bid,
                    "bhid": bhid,
                    "broker_name": cells[0],
                    "buy_lots": parse_int(cells[1]),
                    "sell_lots": parse_int(cells[2]),
                    "net_lots": parse_int(cells[3]),
                    "share_pct": cells[4],
                    "avg_buy_price": None,
                }
            )
        if cells[5] and len(sellers) < 10:
            bid, bhid = _extract_broker_link_ids(raw_tds[5])
            sellers.append(
                {
                    "broker_id": bid,
                    "bhid": bhid,
                    "broker_name": cells[5],
                    "buy_lots": parse_int(cells[6]),
                    "sell_lots": parse_int(cells[7]),
                    "net_lots": -abs(parse_int(cells[8])),
                    "share_pct": cells[9],
                }
            )
    return buyers, sellers


def fetch_ebroker_single_history(
    stock_id: str, broker_id: str, bhid: str, start_iso: str, end_iso: str
) -> list[dict[str, Any]]:
    path = (
        f"/z/zc/zco/zco0/zco0.djhtm"
        f"?A={stock_id}&BHID={bhid}&b={broker_id}"
        f"&C=1&D={fmt_ebroker_date(start_iso)}&E={fmt_ebroker_date(end_iso)}&ver=V3"
    )
    html = ebroker_get(path)
    records: list[dict[str, Any]] = []
    for r in re.findall(r"<tr[^>]*>(.*?)</tr>", html, re.S | re.I):
        cells = [
            re.sub(r"<[^>]+>", "", c).replace("&nbsp;", " ").strip()
            for c in re.findall(r"<td[^>]*>(.*?)</td>", r, re.S | re.I)
        ]
        if len(cells) >= 5 and re.fullmatch(r"\d{4}/\d{2}/\d{2}", cells[0]):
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
    windows: list[int] | None = None,
    force: bool = False,
) -> dict[str, Any]:
    win_list = normalize_windows(windows)
    # Preserve order while deduplicating identical day lengths for backend fetching
    unique_wins: list[int] = []
    for w in win_list:
        if w not in unique_wins:
            unique_wins.append(w)

    stock_id = stock_meta["stock_id"]
    stock_name = stock_meta["stock_name"]
    broker_key = ",".join(sorted(b["id"] for b in watch_brokers))
    win_key = ",".join(str(w) for w in win_list)
    cache_key = f"{stock_id}|{broker_key}|{win_key}"
    now = time.time()
    if not force:
        cached = DIRECTORY.stock_cache.get(cache_key)
        if cached and (now - cached[0] < CACHE_TTL_SECONDS):
            return cached[1]

    now_tw = dt.datetime.now(TW_TZ)
    today_iso = now_tw.date().isoformat()
    start_inst_iso = (now_tw.date() - dt.timedelta(days=35)).isoformat()
    max_days = max(15, max(win_list))
    kbar_count = max(40, max_days + 15)

    # Batch 1: K-bar prices, 3 institutional investors, latest broker date
    with concurrent.futures.ThreadPoolExecutor(max_workers=3) as pool:
        f_kbar = pool.submit(
            ebroker_get, f"/Z/ZC/ZCW/CZKC1.djbcd?a={stock_id}&b=D&c={kbar_count}", 10, "utf-8"
        )
        f_inst = pool.submit(
            ebroker_get,
            f"/z/zc/zcl/zcl.djhtm?a={stock_id}&c={start_inst_iso}&d={today_iso}",
            10,
            "big5",
        )
        f_latest = pool.submit(ebroker_get, f"/z/zc/zco/zco.djhtm?a={stock_id}", 10, "big5")

        price_rows = parse_czkc1_kbar(f_kbar.result())
        inst_map = parse_institutional_html(f_inst.result())
        latest_html = f_latest.result()

    if not price_rows:
        raise RuntimeError(f"查無 {stock_name} ({stock_id}) 近期股價交易日資料")

    if not stock_name or stock_name == stock_id:
        nm = re.search(r"([^\s<>]+)\(\s*\d{4,6}[A-Za-z]?\s*\)", latest_html)
        if nm:
            stock_name = re.sub(r"主力進出比較圖|券商分點.*", "", nm.group(1)).strip() or stock_id

    date_m = re.search(r"最後更新日[：:]\s*(\d{4})/(\d{2})/(\d{2})", latest_html)
    price_map = {r["date"]: r for r in price_rows}
    all_trading_dates = [r["date"] for r in price_rows]
    latest_price_date = all_trading_dates[-1]
    latest_broker_date = (
        f"{date_m.group(1)}-{date_m.group(2)}-{date_m.group(3)}" if date_m else latest_price_date
    )

    broker_dates = [d for d in all_trading_dates if d <= latest_broker_date]
    if not broker_dates:
        broker_dates = all_trading_dates

    # Range needed for watched broker single history
    hist_dates = broker_dates[-max(10, max(win_list)) :]
    hist_start = hist_dates[0]
    hist_end = hist_dates[-1]

    # Batch 2: Top 10 for each unique window + full-range history for each watched broker
    windows_data: dict[str, Any] = {}
    watch_hist_map: dict[str, list[dict[str, Any]]] = {}

    with concurrent.futures.ThreadPoolExecutor(max_workers=8) as pool:
        win_futures: dict[int, tuple[list[str], concurrent.futures.Future]] = {}
        for w in unique_wins:
            w_dates = broker_dates[-w:]
            win_futures[w] = (
                w_dates,
                pool.submit(fetch_ebroker_top10, stock_id, w_dates[0], w_dates[-1]),
            )

        broker_futures: dict[str, concurrent.futures.Future] = {}
        for wb in watch_brokers:
            broker_futures[wb["id"]] = pool.submit(
                fetch_ebroker_single_history, stock_id, wb["id"], wb["bhid"], hist_start, hist_end
            )

        for w, (w_dates, fut) in win_futures.items():
            buyers, sellers = fut.result()
            windows_data[str(w)] = {
                "days": len(w_dates),
                "requested_days": w,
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

    # Batch 3: Fetch daily history for unique multi-day Top 10 buying brokers to compute weighted avg buy price
    hist_map_by_id: dict[str, dict[str, dict[str, Any]]] = {
        bid: {r["date"]: r for r in hist} for bid, hist in watch_hist_map.items()
    }
    extra_buyers: dict[str, str] = {}
    for w in unique_wins:
        w_dates = broker_dates[-w:]
        if len(w_dates) <= 1:
            continue
        for buyer in windows_data[str(w)]["buyers"]:
            bid = buyer.get("broker_id", "")
            bhid = buyer.get("bhid", "")
            if bid and bhid and bid not in hist_map_by_id and bid not in extra_buyers:
                extra_buyers[bid] = bhid

    if extra_buyers:
        with concurrent.futures.ThreadPoolExecutor(
            max_workers=min(10, len(extra_buyers))
        ) as pool:
            extra_futs = {
                bid: pool.submit(
                    fetch_ebroker_single_history, stock_id, bid, bhid, hist_start, hist_end
                )
                for bid, bhid in extra_buyers.items()
            }
            for bid, fut in extra_futs.items():
                try:
                    hist_map_by_id[bid] = {r["date"]: r for r in fut.result()}
                except Exception:
                    hist_map_by_id[bid] = {}

    for w in unique_wins:
        w_dates = broker_dates[-w:]
        single_day_avg = (
            price_map.get(w_dates[0], {}).get("avg_price") if len(w_dates) == 1 else None
        )
        for buyer in windows_data[str(w)]["buyers"]:
            if len(w_dates) == 1:
                buyer["avg_buy_price"] = (
                    single_day_avg if buyer.get("buy_lots", 0) > 0 else None
                )
            else:
                hmap = hist_map_by_id.get(buyer.get("broker_id", ""), {})
                buyer["avg_buy_price"] = calc_weighted_avg_buy_price(
                    hmap, w_dates, price_map
                )

    watch_summary: list[dict[str, Any]] = []
    for wb in watch_brokers:
        hmap = hist_map_by_id.get(wb["id"], {})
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
                    "avg_price": price_map.get(d, {}).get("avg_price"),
                }
            )
        w_stats: dict[str, Any] = {}
        for w in unique_wins:
            w_dates = broker_dates[-w:]
            buy_sum = sum(hmap.get(d, {}).get("buy_lots", 0) for d in w_dates)
            sell_sum = sum(hmap.get(d, {}).get("sell_lots", 0) for d in w_dates)
            net_sum = sum(hmap.get(d, {}).get("net_lots", 0) for d in w_dates)
            avg_buy_price = calc_weighted_avg_buy_price(hmap, w_dates, price_map)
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
                "avg_buy_price": avg_buy_price,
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
                "volume_lots": r.get("volume_lots", 0),
                "foreign_lots": inst["foreign"] if inst else None,
                "trust_lots": inst["trust"] if inst else None,
                "dealer_lots": inst["dealer"] if inst else None,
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
        "latest_volume_lots": latest_p.get("volume_lots", 0),
        "window_days": win_list,
        "data_source": "證交所 / 櫃買中心官方 OpenAPI + 公開券商分點 (eBrokerDJ)",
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
    win_list = normalize_windows(body.get("windows"), body.get("w3"), body.get("w4"))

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
            data = fetch_stock_report(meta, watch_brokers, windows=win_list, force=force)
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
        "window_days": win_list,
        "watch_brokers": watch_brokers,
        "stocks": results,
        "errors": errors,
    }
