#!/usr/bin/env python3
"""Generate static JSON snapshot (public/data/latest.json) for GitHub Pages daily deployment."""

from __future__ import annotations

import argparse
import json
import sys
from pathlib import Path

ROOT_DIR = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT_DIR))

from broker_core import DEFAULT_WATCH_BROKERS, handle_query_payload


def main() -> int:
    parser = argparse.ArgumentParser(description="產出 GitHub Pages 靜態分點資料 JSON")
    parser.add_argument("--stocks", default="健策,定穎", help="以逗號分隔的股票名稱或代號")
    parser.add_argument("--brokers", default="", help="以逗號分隔的關注分點代號（留空使用預設）")
    parser.add_argument("--w3", type=int, default=5, help="自訂統計天數 A（預設 5 日）")
    parser.add_argument("--w4", type=int, default=10, help="自訂統計天數 B（預設 10 日）")
    parser.add_argument(
        "--output",
        default=str(ROOT_DIR / "public" / "data" / "latest.json"),
        help="輸出 JSON 路徑",
    )
    args = parser.parse_args()

    watch_brokers = (
        [b.strip() for b in args.brokers.split(",") if b.strip()]
        if args.brokers.strip()
        else DEFAULT_WATCH_BROKERS
    )

    payload = handle_query_payload(
        {
            "stocks": args.stocks,
            "watch_brokers": watch_brokers,
            "w3": args.w3,
            "w4": args.w4,
            "force": True,
        }
    )

    out_path = Path(args.output)
    out_path.parent.mkdir(parents=True, exist_ok=True)
    out_path.write_text(json.dumps(payload, ensure_ascii=False, indent=2), encoding="utf-8")
    print(
        f"Generated {out_path} with {len(payload['stocks'])} stocks "
        f"(windows={payload['window_days']}, errors={len(payload['errors'])})"
    )
    if not payload["stocks"]:
        return 1
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
