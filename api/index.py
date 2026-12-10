"""Vercel Python Serverless Function entrypoint for /api/* routes."""

from __future__ import annotations

import datetime as dt
import json
import sys
import urllib.parse
from http.server import BaseHTTPRequestHandler
from pathlib import Path
from typing import Any

# Ensure project root is importable on Vercel
ROOT_DIR = str(Path(__file__).resolve().parent.parent)
if ROOT_DIR not in sys.path:
    sys.path.insert(0, ROOT_DIR)

from broker_core import DIRECTORY, TW_TZ, handle_query_payload


class handler(BaseHTTPRequestHandler):
    def _send_json(self, payload: Any, status: int = 200) -> None:
        body = json.dumps(payload, ensure_ascii=False).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store")
        self.end_headers()
        self.wfile.write(body)

    def do_GET(self) -> None:
        parsed = urllib.parse.urlparse(self.path)
        qs = urllib.parse.parse_qs(parsed.query)
        route = parsed.path

        if route.endswith("/health"):
            self._send_json({"ok": True, "time_tw": dt.datetime.now(TW_TZ).isoformat()})
            return

        if route.endswith("/brokers/search"):
            q = (qs.get("q") or [""])[0]
            try:
                self._send_json({"results": DIRECTORY.search_brokers(q, limit=10)})
            except Exception as exc:
                self._send_json({"error": str(exc), "results": []}, status=500)
            return

        if route.endswith("/search"):
            q = (qs.get("q") or [""])[0]
            try:
                self._send_json({"results": DIRECTORY.search_stocks(q, limit=10)})
            except Exception as exc:
                self._send_json({"error": str(exc), "results": []}, status=500)
            return

        self._send_json({"error": f"Unknown GET route: {route}"}, status=404)

    def do_POST(self) -> None:
        parsed = urllib.parse.urlparse(self.path)
        if not parsed.path.endswith("/query"):
            self._send_json({"error": f"Unknown POST route: {parsed.path}"}, status=404)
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
