"""Run Hikyuu indicators against normalized US-equity daily bars.

This is an offline research CLI. It creates a temporary external Stock in the
Hikyuu singleton and never initializes a broker, reads credentials, or trades.
"""
from __future__ import annotations

import argparse
import hashlib
import importlib.metadata
import json
import math
from datetime import datetime
from pathlib import Path
from zoneinfo import ZoneInfo

import pandas as pd

from .bridge import validate_research_payload

US_EQUITY_TZ = ZoneInfo("America/New_York")


def _indicator_frame(indicator, prefix: str) -> pd.DataFrame:
    frame = indicator.to_df()
    value_columns = [c for c in frame.columns if str(c).startswith("value")]
    if "datetime" not in frame.columns or not value_columns:
        raise RuntimeError(f"HIKYUU_UNEXPECTED_{prefix.upper()}_FRAME")
    return frame[["datetime", *value_columns]].rename(
        columns={c: f"{prefix}_{c}" for c in value_columns}
    )


def run_hikyuu(payload: dict) -> dict:
    """Load daily bars into a temporary Hikyuu Stock and return indicator series."""
    try:
        from hikyuu import ATR, CLOSE, EMA, MACD, Query, RSI, Stock, StockManager
    except ImportError as exc:
        raise RuntimeError("HIKYUU_NOT_INSTALLED: install the pinned research requirements") from exc

    symbol = str(payload.get("symbol", "")).upper()
    if not symbol or not symbol.replace(".", "").replace("-", "").isalnum():
        raise ValueError("HIKYUU_INVALID_SYMBOL")
    bars = validate_research_payload(payload)

    # Hikyuu's DataFrame importer expects naive market-local Datetime values.
    records = []
    for ts, open_, high, low, close, volume in bars:
        local_dt = datetime.fromtimestamp(ts / 1000, tz=US_EQUITY_TZ).replace(tzinfo=None)
        records.append({
            "datetime": local_dt, "open": open_, "high": high, "low": low,
            "close": close, "amount": 0.0, "volume": volume,
        })
    frame = pd.DataFrame.from_records(records)

    # External temporary stock is the documented Hikyuu path for external data.
    stock = Stock("US", symbol, symbol)
    stock.set_kdata_from_df(frame)
    manager = StockManager.instance()
    manager.add_stock(stock)
    try:
        kdata = stock.get_kdata(Query(-len(bars)))
        close = CLOSE(kdata)
        indicators = [
            _indicator_frame(EMA(close, 12), "ema12"),
            _indicator_frame(EMA(close, 26), "ema26"),
            _indicator_frame(MACD(close), "macd"),
            _indicator_frame(RSI(close, 14), "rsi14"),
            # Hikyuu ATR uses simple averaging of TR (TDX convention), not Wilder smoothing.
            _indicator_frame(ATR(kdata, 14), "atr_sma14"),
        ]
        merged = indicators[0]
        for item in indicators[1:]:
            merged = merged.merge(item, on="datetime", how="inner", validate="one_to_one")
        merged = merged.astype(object).where(pd.notna(merged), None)
        rows = merged.to_dict(orient="records")
        for row in rows:
            value = row.get("datetime")
            if hasattr(value, "isoformat"):
                row["datetime"] = value.isoformat()
            for key, numeric in tuple(row.items()):
                if key == "datetime" or numeric is None:
                    continue
                try:
                    if not math.isfinite(float(numeric)):
                        row[key] = None
                except (TypeError, ValueError, OverflowError):
                    pass
            row["symbol"] = symbol

        source = {
            "provider": "alpaca",
            "mode": "PAPER",
            "timeframe": payload["timeframe"],
            "feed": payload["feed"],
            "adjustment": payload["adjustment"],
            "timezone": payload["timezone"],
            "start": payload["start"],
            "end": payload["end"],
            "fetchedAt": payload["fetchedAt"],
            "complete": True,
            "amountSemantics": "zero_placeholder_not_supplied_by_daily_bars_adapter",
        }
        digest_document = {
            "schema": "alpaca-daily-bars-v1",
            "symbol": symbol,
            "source": source,
            "bars": [[ts, o, h, low, c, volume] for ts, o, h, low, c, volume in bars],
        }
        digest_input = json.dumps(
            digest_document, sort_keys=True, separators=(",", ":"), allow_nan=False,
        ).encode()
        return {
            "engine": "hikyuu",
            "engineVersion": importlib.metadata.version("hikyuu"),
            "symbol": symbol,
            "timeframe": "1d",
            "timezone": "America/New_York",
            "source": source,
            "datasetDigest": hashlib.sha256(digest_input).hexdigest(),
            "bars": len(bars),
            "indicatorRows": rows,
            "last": rows[-1] if rows else None,
            "researchOnly": True,
        }
    finally:
        manager.remove_stock(stock.market_code)


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("input", type=Path)
    parser.add_argument("output", type=Path)
    args = parser.parse_args()
    payload = json.loads(args.input.read_text(encoding="utf-8"))
    result = run_hikyuu(payload)
    args.output.parent.mkdir(parents=True, exist_ok=True)
    args.output.write_text(json.dumps(result, allow_nan=False, default=str) + "\n", encoding="utf-8")
    print(json.dumps({"symbol": result["symbol"], "bars": result["bars"],
                      "indicatorRows": len(result["indicatorRows"]),
                      "engineVersion": result["engineVersion"]}))


if __name__ == "__main__":
    main()
