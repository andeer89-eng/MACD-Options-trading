"""Export validated Alpaca-style OHLCV bars to a Hikyuu-compatible CSV input.

This is a data boundary only. It does not import broker credentials, submit orders,
or pretend that a Hikyuu calculation ran. Install Hikyuu separately and use the
documented import workflow for the generated CSV.
"""
from __future__ import annotations
import argparse
import csv
import json
from datetime import datetime, timezone
from pathlib import Path


def normalize_bars(raw):
    if not isinstance(raw, list) or len(raw) < 2:
        raise ValueError("HIKYUU_INSUFFICIENT_BARS")
    result, previous = [], -1
    for item in raw:
        ts = int(item["timestampMs"])
        values = [float(item[k]) for k in ("open", "high", "low", "close", "volume")]
        o, h, low, c, volume = values
        if ts <= previous or min(o, h, low, c) <= 0 or volume < 0 or h < max(o, c, low) or low > min(o, c, h):
            raise ValueError("HIKYUU_INVALID_OR_NON_MONOTONIC_BAR")
        result.append((ts, *values))
        previous = ts
    return result


def export_csv(source: Path, destination: Path):
    payload = json.loads(source.read_text(encoding="utf-8"))
    symbol = str(payload.get("symbol", "")).upper()
    if not symbol or not symbol.replace(".", "").replace("-", "").isalnum():
        raise ValueError("HIKYUU_INVALID_SYMBOL")
    bars = normalize_bars(payload.get("bars"))
    destination.parent.mkdir(parents=True, exist_ok=True)
    with destination.open("w", newline="", encoding="utf-8") as handle:
        writer = csv.writer(handle)
        writer.writerow(["datetime", "open", "high", "low", "close", "amount", "volume"])
        for ts, o, h, low, c, volume in bars:
            dt = datetime.fromtimestamp(ts / 1000, tz=timezone.utc)
            writer.writerow([dt.strftime("%Y%m%d%H%M%S"), o, h, low, c, 0, volume])
    return {"symbol": symbol, "bars": len(bars), "output": str(destination)}


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("input", type=Path)
    parser.add_argument("output", type=Path)
    args = parser.parse_args()
    print(json.dumps(export_csv(args.input, args.output)))


if __name__ == "__main__":
    main()
