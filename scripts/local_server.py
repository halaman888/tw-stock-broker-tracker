#!/usr/bin/env python3
"""Local / Container / Render / Zeabur HTTP server for Taiwan Stock Broker-Branch Tracker.

Run locally:
    python3 server.py --port 8080
"""

from __future__ import annotations

import argparse
import datetime as dt
import json
import mimetypes
import os
import sys
import threading
import urllib.parse
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from typing import Any

BASE_DIR = Path(__file__).resolve().parent.parent
if str(BASE_DIR) not in sys.path:
    sys.path.insert(0, str(BASE_DIR))

from broker_core import DIRECTORY, TW_TZ, handle_query_payload

PUBLIC_DIR = BASE_DIR / "public"
if not PUBLIC_DIR.exists():
    PUBLIC_DIR = BASE_DIR / "static"


class BrokerAppHandler(BaseHTTPRequestHandler):
    def log_message(self, format: str, *args: Any) -> None:
        return

    def _send_json(self, payload: Any, status: int = 200) -> None:
        body = json.dumps(payload, ensure_ascii=False).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store")
        self.end_headers()
        self.wfile.write(body)

    def _serve_static(self, rel_path: str) -> None:
        clean = rel_path.lstrip("/") or "index.html"
        target = (PUBLIC_DIR / clean).resolve()
        if not str(target).startswith(str(PUBLIC_DIR.resolve())) or not target.is_file():
            self.send_error(404, "Not Found")
            return
        ctype, _ = mimetypes.guess_type(str(target))
        content = target.read_bytes()
        self.send_response(200)
        self.send_header("Content-Type", f"{ctype or 'application/octet-stream'}; charset=utf-8")
        self.send_header("Content-Length", str(len(content)))
        self.send_header("Cache-Control", "no-cache")
        self.end_headers()
        self.wfile.write(content)

    def do_GET(self) -> None:
        parsed = urllib.parse.urlparse(self.path)
        qs = urllib.parse.parse_qs(parsed.query)

        if parsed.path == "/api/health":
            self._send_json({"ok": True, "time_tw": dt.datetime.now(TW_TZ).isoformat()})
            return

        if parsed.path == "/api/search":
            q = (qs.get("q") or [""])[0]
            try:
                results = DIRECTORY.search_stocks(q, limit=10)
                self._send_json({"results": results})
            except Exception as exc:
                self._send_json({"error": str(exc), "results": []}, status=500)
            return

        if parsed.path == "/api/brokers/search":
            q = (qs.get("q") or [""])[0]
            try:
                results = DIRECTORY.search_brokers(q, limit=10)
                self._send_json({"results": results})
            except Exception as exc:
                self._send_json({"error": str(exc), "results": []}, status=500)
            return

        self._serve_static(parsed.path)

    def do_POST(self) -> None:
        parsed = urllib.parse.urlparse(self.path)
        if parsed.path != "/api/query":
            self._send_json({"error": "Not found"}, status=404)
            return
        try:
            length = int(self.headers.get("Content-Length", "0"))
            raw = self.rfile.read(length) if length > 0 else b"{}"
            body = json.loads(raw.decode("utf-8"))
        except Exception as exc:
            self._send_json({"error": f"Invalid JSON: {exc}"}, status=400)
            return

        try:
            self._send_json(handle_query_payload(body))
        except Exception as exc:
            self._send_json({"error": str(exc)}, status=500)


def main() -> None:
    default_port = int(os.environ.get("PORT", "8080"))
    parser = argparse.ArgumentParser(description="台股券商分點互動網頁伺服器")
    parser.add_argument("--host", default="0.0.0.0", help="監聽位址 (預設 0.0.0.0)")
    parser.add_argument("--port", type=int, default=default_port, help="監聽埠號")
    args = parser.parse_args()

    threading.Thread(target=DIRECTORY.ensure_loaded, daemon=True).start()

    server = ThreadingHTTPServer((args.host, args.port), BrokerAppHandler)
    print(f"Broker Tracker running at http://{args.host}:{args.port}", flush=True)
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        pass
    finally:
        server.server_close()


if __name__ == "__main__":
    main()
