#!/usr/bin/env python3
"""Vercel / Render / Local WSGI entrypoint (Flask) for Taiwan Stock Broker-Branch Tracker.

Exposes top-level `app` for Vercel's Python/Flask runtime, while serving static files from `public/`.
"""

from __future__ import annotations

import datetime as dt
import os
from pathlib import Path

from flask import Flask, jsonify, request, send_from_directory

from broker_core import DIRECTORY, TW_TZ, handle_query_payload

BASE_DIR = Path(__file__).resolve().parent
PUBLIC_DIR = BASE_DIR / "public"

app = Flask(__name__, static_folder=None)
app.json.ensure_ascii = False


@app.get("/api/health")
def api_health():
    return jsonify({"ok": True, "time_tw": dt.datetime.now(TW_TZ).isoformat()})


@app.get("/api/search")
def api_search():
    q = request.args.get("q", "")
    try:
        return jsonify({"results": DIRECTORY.search_stocks(q, limit=10)})
    except Exception as exc:
        return jsonify({"error": str(exc), "results": []}), 500


@app.get("/api/brokers/search")
def api_brokers_search():
    q = request.args.get("q", "")
    try:
        return jsonify({"results": DIRECTORY.search_brokers(q, limit=10)})
    except Exception as exc:
        return jsonify({"error": str(exc), "results": []}), 500


@app.post("/api/query")
def api_query():
    body = request.get_json(silent=True)
    if not isinstance(body, dict):
        return jsonify({"error": "Invalid JSON body"}), 400
    try:
        resp = jsonify(handle_query_payload(body))
        resp.headers["Cache-Control"] = "no-store"
        return resp
    except Exception as exc:
        return jsonify({"error": str(exc)}), 500


@app.get("/")
def serve_index():
    return send_from_directory(PUBLIC_DIR, "index.html")


@app.get("/<path:filename>")
def serve_public(filename: str):
    return send_from_directory(PUBLIC_DIR, filename)


if __name__ == "__main__":
    port = int(os.environ.get("PORT", "8080"))
    app.run(host="0.0.0.0", port=port)
