"""Export validated Alpaca-style OHLCV bars to Hikyuu's CSV importer format.

The timestampMs contract is UTC epoch milliseconds. Hikyuu's conventional CSV
datetime field is a naive exchange-local wall clock, so convert explicitly to
America/New_York (including EST/EDT) before writing it.
"""
from __future__ import annotations
import argparse
import csv
import hashlib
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
            if (isinstance(raw_ts, bool) or not isinstance(raw_ts, (int, float)) or
                    not math.isfinite(float(raw_ts)) or int(raw_ts) != raw_ts):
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


def validate_research_payload(payload):
    """Require a complete, timezone-normalized Alpaca daily-bars response."""
    if not isinstance(payload, dict):
        raise ValueError("HIKYUU_INVALID_RESEARCH_PAYLOAD")
    if payload.get("mode") != "PAPER" or payload.get("researchOnly") is not True:
        raise ValueError("HIKYUU_UNTRUSTED_RESEARCH_SOURCE")
    if payload.get("complete") is not True:
        raise ValueError("HIKYUU_INCOMPLETE_DATASET")
    if payload.get("timeframe") != "1Day":
        raise ValueError("HIKYUU_UNSUPPORTED_TIMEFRAME")
    if payload.get("timezone") != "UTC":
        raise ValueError("HIKYUU_UNSUPPORTED_SOURCE_TIMEZONE")
    if payload.get("feed") != "iex" or payload.get("adjustment") != "all":
        raise ValueError("HIKYUU_UNSUPPORTED_DATA_PROVENANCE")
    for key in ("start", "end", "fetchedAt"):
        if not isinstance(payload.get(key), str) or not payload[key].strip():
            raise ValueError("HIKYUU_MISSING_DATA_PROVENANCE")
    bars = normalize_bars(payload.get("bars"))
    for ts, *_ in bars:
        local_dt = datetime.fromtimestamp(ts / 1000, tz=US_EQUITY_TZ)
        if (local_dt.hour, local_dt.minute, local_dt.second, local_dt.microsecond) != (0, 0, 0, 0):
            raise ValueError("HIKYUU_NON_DAILY_MARKET_TIMESTAMP")
    return bars


def research_dataset_digest(symbol, source, bars):
    """Stable cross-language digest for Alpaca daily bars plus source provenance."""
    required_strings = (
        "provider", "mode", "timeframe", "feed", "adjustment", "timezone",
        "start", "end", "fetchedAt", "amountSemantics",
    )
    if not isinstance(symbol, str) or not symbol:
        raise ValueError("HIKYUU_INVALID_DIGEST_SYMBOL")
    if not isinstance(source, dict) or source.get("complete") is not True:
        raise ValueError("HIKYUU_INVALID_DIGEST_PROVENANCE")
    if any(not isinstance(source.get(key), str) or not source[key] for key in required_strings):
        raise ValueError("HIKYUU_INVALID_DIGEST_PROVENANCE")
    header = [
        "HIKYUU_ALPACA_DAILY_BARS_V1",
        symbol,
        source["provider"],
        source["mode"],
        source["timeframe"],
        source["feed"],
        source["adjustment"],
        source["timezone"],
        source["start"],
        source["end"],
        source["fetchedAt"],
        "true",
        source["amountSemantics"],
    ]
    lines = ["|".join(header)]
    for ts, o, high, low, close, volume in bars:
        lines.append("|".join([
            str(ts),
            f"{o:.12f}",
            f"{high:.12f}",
            f"{low:.12f}",
            f"{close:.12f}",
            f"{volume:.12f}",
        ]))
    return hashlib.sha256("\\n".join(lines).encode("utf-8")).hexdigest()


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
