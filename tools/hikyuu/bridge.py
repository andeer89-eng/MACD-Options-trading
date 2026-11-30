"""Export validated Alpaca-style OHLCV bars to Hikyuu's CSV importer format.

The timestampMs contract is UTC epoch milliseconds. Hikyuu's conventional CSV
datetime field is a naive exchange-local wall clock, so convert explicitly to
America/New_York (including EST/EDT) before writing it.
"""
from __future__ import annotations
import argparse
import csv
import json
import math
from datetime import datetime
from pathlib import Path
from zoneinfo import ZoneInfo

US_EQUITY_TZ = ZoneInfo("America/New_York")


def normalize_bars(raw):
    if not isinstance(raw, list) or len(raw) < 2:
        raise ValueError("HIKYUU_INSUFFICIENT_BARS")
    result, previous = [], -1
    for item in raw:
        try:
            raw_ts = item["timestampMs"]
            if isinstance(raw_ts, bool) or not isinstance(raw_ts, (int, float)) or not math.isfinite(raw_ts) or not raw_ts.is_integer() if isinstance(raw_ts, float) else False:
                raise ValueError
            ts = int(raw_ts)
            values = [float(item[k]) for k in ("open", "high", "low", "close", "volume")]
        except (KeyError, TypeError, ValueError, OverflowError):
            raise ValueError("HIKYUU_INVALID_BAR_FIELDS") from None
        o, h, low, c, volume = values
        if (ts < 0 or ts <= previous or not all(math.isfinite(v) for v in values) or
                min(o, h, low, c) <= 0 or volume < 0 or
                h < max(o, c, low) or low > min(o, c, h)):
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
            dt = datetime.fromtimestamp(ts / 1000, tz=US_EQUITY_TZ)
            writer.writerow([dt.strftime("%Y%m%d%H%M%S"), o, h, low, c, 0, volume])
    return {"symbol": symbol, "bars": len(bars), "output": str(destination),
            "timezone": "America/New_York"}


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("input", type=Path)
    parser.add_argument("output", type=Path)
    args = parser.parse_args()
    print(json.dumps(export_csv(args.input, args.output)))


if __name__ == "__main__":
    main()
