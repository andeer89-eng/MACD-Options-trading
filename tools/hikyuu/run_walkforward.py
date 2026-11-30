"""Run Hikyuu's native SYS_WalkForward on Alpaca US-equity daily bars.

The runner is an offline, long-only research process. It never connects to a
broker, submits orders, or writes to the Stock Bot execution ledger.
"""
from __future__ import annotations

import argparse
import importlib.metadata
import json
import math
from datetime import datetime
from pathlib import Path
from zoneinfo import ZoneInfo


from .bridge import validate_research_payload, research_dataset_digest

US_EQUITY_TZ = ZoneInfo("America/New_York")
DEFAULT_CANDIDATES = [
    {"id": "EMA05_20", "fast": 5, "slow": 20},
    {"id": "EMA08_26", "fast": 8, "slow": 26},
    {"id": "EMA12_40", "fast": 12, "slow": 40},
]


def _finite_number(name: str, value, minimum: float, maximum: float) -> float:
    if isinstance(value, bool):
        raise ValueError(f"HIKYUU_WF_INVALID_{name.upper()}")
    try:
        result = float(value)
    except (TypeError, ValueError, OverflowError):
        raise ValueError(f"HIKYUU_WF_INVALID_{name.upper()}") from None
    if not math.isfinite(result) or result < minimum or result > maximum:
        raise ValueError(f"HIKYUU_WF_INVALID_{name.upper()}")
    return result


def validate_walkforward_config(config: dict, bar_count: int) -> dict:
    """Validate the bounded parameter grid and rolling train/test contract."""
    if not isinstance(config, dict):
        raise ValueError("HIKYUU_WF_INVALID_CONFIG")
    train_len = config.get("trainLen", 252)
    test_len = config.get("testLen", 63)
    if isinstance(train_len, bool) or not isinstance(train_len, int) or not 30 <= train_len <= 2000:
        raise ValueError("HIKYUU_WF_INVALID_TRAIN_LEN")
    if isinstance(test_len, bool) or not isinstance(test_len, int) or not 5 <= test_len <= 504:
        raise ValueError("HIKYUU_WF_INVALID_TEST_LEN")
    if bar_count < train_len + test_len:
        raise ValueError("HIKYUU_WF_INSUFFICIENT_BARS_FOR_FIRST_OOS_WINDOW")

    raw_candidates = config.get("candidates", DEFAULT_CANDIDATES)
    if not isinstance(raw_candidates, list) or not 2 <= len(raw_candidates) <= 20:
        raise ValueError("HIKYUU_WF_CANDIDATE_COUNT_MUST_BE_2_TO_20")
    candidates = []
    ids = set()
    for raw in raw_candidates:
        if not isinstance(raw, dict):
            raise ValueError("HIKYUU_WF_INVALID_CANDIDATE")
        candidate_id = raw.get("id")
        fast = raw.get("fast")
        slow = raw.get("slow")
        if not isinstance(candidate_id, str) or not candidate_id.strip() or len(candidate_id) > 40:
            raise ValueError("HIKYUU_WF_INVALID_CANDIDATE_ID")
        if candidate_id in ids:
            raise ValueError("HIKYUU_WF_DUPLICATE_CANDIDATE_ID")
        ids.add(candidate_id)
        if isinstance(fast, bool) or not isinstance(fast, int) or not 2 <= fast <= 100:
            raise ValueError("HIKYUU_WF_INVALID_FAST_PERIOD")
        if isinstance(slow, bool) or not isinstance(slow, int) or not fast < slow <= 250:
            raise ValueError("HIKYUU_WF_INVALID_SLOW_PERIOD")
        candidates.append({"id": candidate_id, "fast": fast, "slow": slow})

    initial_balance = _finite_number("initial_balance", config.get("initialBalance", 100_000), 1_000, 100_000_000)
    shares_per_entry = _finite_number("shares_per_entry", config.get("sharesPerEntry", 100), 1, 100_000)
    commission_rate = _finite_number("commission_rate", config.get("commissionRate", 0.0005), 0, 0.02)
    minimum_commission = _finite_number("minimum_commission", config.get("minimumCommission", 0), 0, 100)
    slippage_pct = _finite_number("slippage_pct", config.get("slippagePct", 0.0005), 0, 0.1)
    if initial_balance < shares_per_entry * 1.0:
        raise ValueError("HIKYUU_WF_INITIAL_BALANCE_TOO_SMALL_FOR_FIXED_SHARE_SIZE")

    return {
        "trainLen": train_len,
        "testLen": test_len,
        "candidates": candidates,
        "initialBalance": initial_balance,
        "sharesPerEntry": shares_per_entry,
        "commissionRate": commission_rate,
        "minimumCommission": minimum_commission,
        "slippagePct": slippage_pct,
    }


def _to_iso(value) -> str:
    if hasattr(value, "isoformat"):
        return value.isoformat()
    return str(value)


def _metrics(nav: list[float]) -> dict:
    if len(nav) < 2:
        return {
            "observations": max(0, len(nav) - 1),
            "totalReturnPct": 0.0,
            "annualizedReturnPct": None,
            "sharpe": None,
            "maxDrawdownPct": 0.0,
        }
    returns = [nav[i] / nav[i - 1] - 1.0 for i in range(1, len(nav))]
    mean = sum(returns) / len(returns)
    variance = sum((value - mean) ** 2 for value in returns) / len(returns)
    std = math.sqrt(variance)
    peak = nav[0]
    max_drawdown = 0.0
    for value in nav:
        peak = max(peak, value)
        if peak > 0:
            max_drawdown = max(max_drawdown, (peak - value) / peak * 100.0)
    total_return = (nav[-1] / nav[0] - 1.0) * 100.0 if nav[0] > 0 else 0.0
    annualized = ((nav[-1] / nav[0]) ** (252.0 / len(returns)) - 1.0) * 100.0 if nav[0] > 0 and nav[-1] > 0 else None
    return {
        "observations": len(returns),
        "totalReturnPct": round(total_return, 6),
        "annualizedReturnPct": round(annualized, 6) if annualized is not None else None,
        "sharpe": round(mean / std * math.sqrt(252.0), 6) if std > 0 else None,
        "maxDrawdownPct": round(max_drawdown, 6),
    }


def _initialize_selector_market_metadata(manager, symbol: str, bars: list) -> None:
    """Register metadata-only SH bootstrap plus a US calendar backed by US{symbol}.

    Hikyuu 3.0.2 constructs OptimalSelectorBase with market='SH' and validates
    that market during construction. The temporary SQLite store registers the
    required SH metadata only (no SH securities/bars) and a US MarketInfo row
    whose index code is the external symbol. After construction, the selector
    uses market='US'; StockManager resolves its trading calendar through the
    external US{symbol} stock loaded from the Alpaca bars.
    """
    import atexit
    import shutil
    import sqlite3
    import tempfile
    from hikyuu import Parameter, StrategyContext

    temp_dir = Path(tempfile.mkdtemp(prefix="hikyuu-walkforward-meta-"))
    atexit.register(shutil.rmtree, temp_dir, ignore_errors=True)
    database = temp_dir / "base-info.sqlite"

    with sqlite3.connect(database) as connection:
        connection.executescript(
            """
            CREATE TABLE market (
                marketid INTEGER PRIMARY KEY,
                market VARCHAR(10),
                name VARCHAR(60),
                description VARCHAR(100),
                code VARCHAR(20),
                lastDate INTEGER,
                openTime1 INTEGER,
                closeTime1 INTEGER,
                openTime2 INTEGER,
                closeTime2 INTEGER
            );
            INSERT INTO market (
                marketid, market, name, description, code, lastDate,
                openTime1, closeTime1, openTime2, closeTime2
            ) VALUES (
                1, 'SH', 'Shanghai Stock Exchange', 'Selector metadata only',
                '000001', 19901219, 930, 1130, 1300, 1500
            );

            CREATE TABLE StockTypeInfo (
                tickValue NUMERIC, precision INTEGER, id INTEGER PRIMARY KEY,
                type INTEGER, description VARCHAR(100), tick NUMERIC,
                minTradeNumber INTEGER, maxTradeNumber INTEGER
            );
            CREATE TABLE Stock (
                stockid INTEGER PRIMARY KEY, marketid INTEGER, code VARCHAR(20),
                name VARCHAR(60), type INTEGER, valid INTEGER,
                startDate INTEGER, endDate INTEGER
            );
            CREATE TABLE stkWeight (
                id INTEGER PRIMARY KEY, stockid INTEGER, date INTEGER,
                countAsGift INTEGER, countForSell INTEGER, priceForSell INTEGER,
                bonus INTEGER, countOfIncreasement INTEGER, totalCount INTEGER,
                freeCount INTEGER
            );
            CREATE TABLE holiday (id INTEGER PRIMARY KEY, date INTEGER);
            CREATE TABLE ZhBond10 (date INTEGER PRIMARY KEY, value NUMERIC);
            CREATE TABLE HistoryFinanceField (id INTEGER PRIMARY KEY, name VARCHAR(100));
            """
        )
        us_last_date = datetime.fromtimestamp(
            bars[-1][0] / 1000, tz=US_EQUITY_TZ
        ).strftime("%Y%m%d")
        connection.execute(
            """
            INSERT INTO market (
                marketid, market, name, description, code, lastDate,
                openTime1, closeTime1, openTime2, closeTime2
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            """,
            (
                2, "US", "United States Equities",
                "Research calendar backed by external Alpaca daily bars",
                symbol, int(us_last_date), 930, 1600, 0, 0,
            ),
        )
        connection.commit()

    base_info = Parameter()
    base_info.set("type", "sqlite3")
    base_info.set("db", str(database))

    # These built-in drivers need no external data. The block driver is a
    # no-op file reader; DoNothing is specifically intended for external KData.
    block = Parameter()
    block.set("type", "qianlong")
    kdata = Parameter()
    kdata.set("type", "DoNothing")
    preload = Parameter()
    hikyuu = Parameter()
    hikyuu.set("tmpdir", str(temp_dir))
    hikyuu.set("datadir", str(temp_dir))
    hikyuu.set("load_history_finance", False)
    hikyuu.set("load_stock_weight", False)
    hikyuu.set("use_shm_server", False)

    manager.init(
        base_info,
        block,
        kdata,
        preload,
        hikyuu,
        StrategyContext(["all"]),
    )
    if manager.get_market_info("SH").market != "SH":
        raise RuntimeError("HIKYUU_WF_SELECTOR_BOOTSTRAP_METADATA_NOT_INITIALIZED")
    us_market = manager.get_market_info("US")
    if us_market.market != "US" or us_market.code != symbol:
        raise RuntimeError("HIKYUU_WF_US_MARKET_METADATA_NOT_INITIALIZED")


def run_hikyuu_walkforward(payload: dict, config: dict | None = None) -> dict:
    """Execute Hikyuu SYS_WalkForward and return only the rolling OOS ledger."""
    try:
        from hikyuu import (
            CLOSE, Datetime, EMA, MM_FixedCount, Parameter, Query, SE_PerformanceOptimal,
            StrategyContext,
            SG_Cross, SP_FixedPercent, Stock, StockManager, SYS_Simple,
            SYS_WalkForward, TC_Zero, crtTM,
        )
    except ImportError as exc:
        raise RuntimeError("HIKYUU_NOT_INSTALLED: install the pinned research requirements") from exc

    bars = validate_research_payload(payload)
    symbol = str(payload.get("symbol", "")).strip().upper()
    settings = validate_walkforward_config(config or payload.get("walkForward", {}), len(bars))

    records = []
    hku_dates = []
    for ts, open_, high, low, close, volume in bars:
        local_dt = datetime.fromtimestamp(ts / 1000, tz=US_EQUITY_TZ).replace(tzinfo=None)
        records.append({
            "datetime": local_dt, "open": open_, "high": high, "low": low,
            "close": close, "amount": 0.0, "volume": volume,
        })
        hku_dates.append(Datetime(int(local_dt.strftime("%Y%m%d%H%M"))))
    try:
        import pandas as pd
    except ImportError as exc:
        raise RuntimeError("HIKYUU_PANDAS_NOT_INSTALLED: install the pinned research requirements") from exc
    frame = pd.DataFrame.from_records(records)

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
    dataset_digest = research_dataset_digest(symbol, source, bars)

    print("HIKYUU_WF_STAGE:before_external_stock", flush=True)
    manager = StockManager.instance()
    _initialize_selector_market_metadata(manager, symbol, bars)
    stock = Stock("US", symbol, symbol)
    stock.set_kdata_from_df(frame)
    manager.add_stock(stock)
    print("HIKYUU_WF_STAGE:external_stock_loaded", flush=True)
    try:
        kdata = stock.get_kdata(Query(-len(bars)))
        if len(kdata) != len(bars):
            raise RuntimeError("HIKYUU_WF_IMPORTED_BAR_COUNT_MISMATCH")

        first_local = datetime.fromtimestamp(bars[0][0] / 1000, tz=US_EQUITY_TZ)
        account_date = Datetime(int(first_local.strftime("%Y%m%d%H%M")))
        # Use Hikyuu's native zero-cost manager in its parallel candidate
        # evaluations. Commission is estimated per realized OOS fill and
        # deducted from the OOS NAV below; this avoids Python callbacks from
        # Hikyuu's native parallel worker threads.
        tm = crtTM(
            account_date,
            settings["initialBalance"],
            TC_Zero(),
            "HIKYUU_STOCK_RESEARCH_WALK_FORWARD",
        )


        print(f"HIKYUU_WF_STAGE:kdata_ready:{len(kdata)}", flush=True)
        candidate_systems = []
        for candidate in settings["candidates"]:
            fast = EMA(CLOSE(), n=candidate["fast"])
            slow = EMA(CLOSE(), n=candidate["slow"])
            system = SYS_Simple(
                tm=tm,
                mm=MM_FixedCount(settings["sharesPerEntry"]),
                sg=SG_Cross(fast, slow),
                sp=SP_FixedPercent(settings["slippagePct"]),
            )
            system.name = candidate["id"]
            candidate_systems.append(system)

        print(f"HIKYUU_WF_STAGE:candidates_ready:{len(candidate_systems)}", flush=True)
        # Native Hikyuu 3.0.2 OptimalSelectorBase implementation. The older
        # 3.0.0 wheel had a native crash in these selector constructors; keep
        # the runtime pin and smoke test coupled to this supported API.
        selector = SE_PerformanceOptimal("Account Avg Annual Return %", 0)
        selector.set_param("market", "US")  # calendar index is the external US{symbol} stock
        selector.set_param("trace", False)
        print("HIKYUU_WF_STAGE:selector_constructed", flush=True)
        print("HIKYUU_WF_STAGE:before_walkforward_constructor", flush=True)
        walkforward = SYS_WalkForward(
            candidate_systems,
            tm,
            settings["trainLen"],
            settings["testLen"],
            selector,
        )
        print("HIKYUU_WF_STAGE:walkforward_constructed", flush=True)
        walkforward.set_param("market", "US")
        walkforward.set_param("clean_hold_when_select_changed", True)
        walkforward.set_param("trace", False)
        print("HIKYUU_WF_STAGE:walkforward_configured", flush=True)
        print("HIKYUU_WF_STAGE:before_run", flush=True)
        walkforward.run(kdata, True, False)
        print("HIKYUU_WF_STAGE:after_run", flush=True)

        # Recover each native selector decision at the first bar of its
        # corresponding OOS window. The selector only evaluated preceding bars.
        selection_windows = []
        train_start = 0
        while train_start + settings["trainLen"] < len(hku_dates):
            test_start = train_start + settings["trainLen"]
            test_end = min(test_start + settings["testLen"], len(hku_dates))
            selected = selector.get_selected(hku_dates[test_start])
            selected_candidate_id = None
            selected_training_score = None
            if selected:
                selected_candidate_id = str(selected[0].sys.name)
                raw_score = getattr(selected[0], "weight", None)
                try:
                    score_value = float(raw_score)
                    if math.isfinite(score_value):
                        selected_training_score = score_value
                except (TypeError, ValueError, OverflowError):
                    selected_training_score = None

            selection_windows.append({
                "trainingStart": _to_iso(hku_dates[train_start]),
                "trainingEndExclusive": _to_iso(hku_dates[test_start]),
                "outOfSampleStart": _to_iso(hku_dates[test_start]),
                "outOfSampleEndInclusive": _to_iso(hku_dates[test_end - 1]),
                "selectedCandidateId": selected_candidate_id,
                "selectedTrainingScore": selected_training_score,
                "trainingBars": settings["trainLen"],
                "outOfSampleBars": test_end - test_start,
            })
            train_start += settings["testLen"]
        print(f"HIKYUU_WF_STAGE:selection_readback_done:{len(selection_windows)}", flush=True)
        first_oos_index = settings["trainLen"]
        oos_kdata = kdata.get_sub_kdata(first_oos_index, len(bars))
        oos_dates = oos_kdata.get_datetime_list()
        print(f"HIKYUU_WF_STAGE:before_nav:{len(oos_dates)}", flush=True)
        nav_values = [float(value) for value in tm.get_funds_curve(oos_dates, "DAY")]
        print(f"HIKYUU_WF_STAGE:after_nav:{len(nav_values)}", flush=True)
        if len(nav_values) != len(oos_dates):
            raise RuntimeError("HIKYUU_WF_NAV_LENGTH_MISMATCH")
        if any(not math.isfinite(value) or value <= 0 for value in nav_values):
            raise RuntimeError("HIKYUU_WF_INVALID_NAV_VALUE")

        print("HIKYUU_WF_STAGE:before_trade_records", flush=True)
        trade_records = []
        commission_by_date = {}
        for trade in walkforward.get_trade_record_list():
            business = getattr(trade, "business", None)
            business_name = getattr(business, "name", str(business)).split(".")[-1].upper()
            trade_datetime = getattr(trade, "datetime", "")
            trade_date = _market_date_key(trade_datetime)
            price = _safe_record_number(trade, "real_price")
            shares = _safe_record_number(trade, "number")
            notional = abs(price * shares) if price is not None and shares is not None else 0.0
            cost_record = getattr(trade, "cost", None)
            hikyuu_cost = _safe_record_number(cost_record, "total") if cost_record is not None else 0.0
            commission = (
                max(notional * settings["commissionRate"], settings["minimumCommission"])
                if notional > 0 else 0.0
            )
            commission_by_date[trade_date] = commission_by_date.get(trade_date, 0.0) + commission
            trade_records.append({
                "datetime": _to_iso(trade_datetime),
                "business": business_name,
                "price": price,
                "shares": shares,
                "cash": _safe_record_number(trade, "cash"),
                "hikyuuCost": hikyuu_cost,
                "commissionEstimate": round(commission, 8),
                "estimatedTurnover": round(notional, 8),
            })

        # The simulator's fills include native percentage slippage. Commission
        # is then deducted from the daily OOS equity curve by its realized
        # trade date, using the configured per-trade minimum.
        net_nav_values = []
        cumulative_commission = 0.0
        for index, value in enumerate(nav_values):
            cumulative_commission += commission_by_date.get(_market_date_key(oos_dates[index]), 0.0)
            net_value = value - cumulative_commission
            if not math.isfinite(net_value) or net_value <= 0:
                raise RuntimeError("HIKYUU_WF_NET_NAV_NON_POSITIVE_AFTER_COST_ADJUSTMENT")
            net_nav_values.append(net_value)

        equity_curve = [
            {
                "date": _to_iso(oos_dates[i]),
                "grossNetAssetValue": round(nav_values[i], 8),
                "netAssetValue": round(net_nav_values[i], 8),
                "cumulativeCommissionEstimate": round(sum(
                    amount for date, amount in commission_by_date.items()
                    if date <= _market_date_key(oos_dates[i])
                ), 8),
            }
            for i in range(len(net_nav_values))
        ]

        print(f"HIKYUU_WF_STAGE:after_trade_records:{len(trade_records)}", flush=True)
        buy_count = sum(1 for trade in trade_records if trade["business"].endswith("BUY"))
        sell_count = sum(1 for trade in trade_records if trade["business"].endswith("SELL"))
        selected_ids = sorted({
            item["selectedCandidateId"]
            for item in selection_windows
            if item["selectedCandidateId"] is not None
        })
        return {
            "schemaVersion": 1,
            "engine": "hikyuu",
            "engineVersion": importlib.metadata.version("hikyuu"),
            "method": "SYS_WalkForward",
            "symbol": symbol,
            "timeframe": "1d",
            "timezone": "America/New_York",
            "source": source,
            "datasetDigest": dataset_digest,
            "researchOnly": True,
            "selection": {
                "selector": "SE_PerformanceOptimal",
                "rankingMetric": "Account Avg Annual Return %",
                "selectorMarket": "US",
                "selectorCalendarIndex": f"US{symbol}",
                "candidateGrid": settings["candidates"],
                "selectedCandidateIds": selected_ids,
                "windows": selection_windows,
                "rollingWindowsAreDisjointOos": True,
            },
            "controls": {
                "trainLenBars": settings["trainLen"],
                "testLenBars": settings["testLen"],
                "firstOutOfSampleIndex": first_oos_index,
                "outOfSampleUsedForSelection": False,
                "cleanHoldWhenSelectionChanges": True,
                "longOnly": True,
                "initialBalance": settings["initialBalance"],
                "sharesPerEntry": settings["sharesPerEntry"],
                "commissionRate": settings["commissionRate"],
                "minimumCommission": settings["minimumCommission"],
                "nativeTradeCostModel": "TC_Zero",
                "commissionAccounting": "POST_TRADE_NAV_ADJUSTMENT",
                "commissionAffectsOrderFeasibility": False,
                "selectorMarket": "US",
                "walkForwardMarket": "US",
                "selectorCalendarIndex": f"US{symbol}",
                "selectorMarketMetadata": "Temporary metadata-only SQLite record; US calendar resolves to imported external symbol bars",
                "slippagePct": settings["slippagePct"],
                "stampTaxRate": 0.0,
                "otherExchangeFees": 0.0,
                "amountSemantics": source["amountSemantics"],
            },
            "outOfSample": {
                "status": "EVALUATED" if nav_values else "NO_OOS_DATA",
                "start": _to_iso(oos_dates[0]) if oos_dates else None,
                "end": _to_iso(oos_dates[-1]) if oos_dates else None,
                "barCount": len(oos_dates),
                "tradeRecordCount": len(trade_records),
                "buyRecordCount": buy_count,
                "sellRecordCount": sell_count,
                "metrics": _metrics(net_nav_values),
                "grossMetrics": _metrics(nav_values),
                "equityCurve": equity_curve,
                "trades": trade_records,
            },
            "limitations": [
                "This is Hikyuu's native rolling train/test SYS_WalkForward with SE_PerformanceOptimal. Each candidate is evaluated only on its trailing training window; the selected native Hikyuu System trades the following OOS window.",
                "Candidate systems are long-only EMA crossover baselines, not a port of the Stock Bot's Trullas/TTM/EMA-pullback entry logic.",
                "Hikyuu executes through native TC_Zero to keep parallel selector workers free of Python callbacks. Estimated commissions (rate plus per-trade minimum) are deducted from the realized OOS NAV by fill date after the native run; they do not affect native order-feasibility checks. US regulatory/exchange fees, borrow costs, dividends and tax are not modelled.",
                "The Alpaca data adapter supplies no dollar turnover; Hikyuu amount remains a zero placeholder and amount-based indicators are excluded.",
                "Results are offline research diagnostics. They do not generate executable Stock Bot signals or orders.",
            ],
        }
    finally:
        manager.remove_stock(stock.market_code)


def _market_date_key(value) -> str:
    """Normalize Hikyuu Datetime/string to its New York daily date key."""
    raw = str(value).strip()
    token = raw.split()[0] if raw else ""
    if len(token) >= 8 and token[:8].isdigit():
        return f"{token[:4]}-{token[4:6]}-{token[6:8]}"
    if len(token) >= 10 and token[4] == "-" and token[7] == "-":
        return token[:10]
    raise ValueError("HIKYUU_WF_INVALID_TRADE_DATE")


def _safe_record_number(record, field: str):
    value = getattr(record, field, None)
    if value is None:
        return None
    try:
        result = float(value)
    except (TypeError, ValueError, OverflowError):
        return None
    return round(result, 8) if math.isfinite(result) else None


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("input", type=Path)
    parser.add_argument("output", type=Path)
    args = parser.parse_args()
    payload = json.loads(args.input.read_text(encoding="utf-8"))
    result = run_hikyuu_walkforward(payload)
    args.output.parent.mkdir(parents=True, exist_ok=True)
    args.output.write_text(
        json.dumps(result, allow_nan=False, default=str) + "\n",
        encoding="utf-8",
    )
    print(json.dumps({
        "symbol": result["symbol"],
        "method": result["method"],
        "trainLenBars": result["controls"]["trainLenBars"],
        "testLenBars": result["controls"]["testLenBars"],
        "outOfSampleBars": result["outOfSample"]["barCount"],
        "tradeRecordCount": result["outOfSample"]["tradeRecordCount"],
        "selectedCandidateIds": result["selection"]["selectedCandidateIds"],
        "datasetDigest": result["datasetDigest"],
    }))


if __name__ == "__main__":
    main()
