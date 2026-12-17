"""Vercel Python Serverless Function: GET /api/brokers/search?q=..."""

from __future__ import annotations

import json
import sys
import urllib.parse
from http.server import BaseHTTPRequestHandler
from pathlib import Path
from typing import Any

API_DIR = str(Path(__file__).resolve().parent.parent)
if API_DIR not in sys.path:
    sys.path.insert(0, API_DIR)

from _broker_core import DIRECTORY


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
        qs = urllib.parse.parse_qs(urllib.parse.urlparse(self.path).query)
        q = (qs.get("q") or [""])[0]
        try:
            self._send_json({"results": DIRECTORY.search_brokers(q, limit=10)})
        except Exception as exc:
            self._send_json({"error": str(exc), "results": []}, status=500)
