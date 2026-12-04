"""Client DoltHub reutilizabil pentru baza post-no-preference/options.

Interoghează SQL peste HTTP, fără cont (rate-limit public).
Se poate integra direct în tradingwarz_bot/twbot ca sursă de date istorice.
"""
import json
import time
import urllib.parse
import urllib.request

BASE = "https://www.dolthub.com/api/v1alpha1/{owner}/{repo}/{branch}?q={q}"
OWNER, REPO, BRANCH = "post-no-preference", "options", "master"
MAX_ROWS = 10000  # limita API-ului public per interogare


def query(sql: str, retries: int = 3, sleep: float = 3.0) -> dict:
    """Rulează o interogare SQL și întoarce răspunsul JSON complet."""
    url = BASE.format(owner=OWNER, repo=REPO, branch=BRANCH, q=urllib.parse.quote(sql))
    last = None
    for i in range(retries):
        try:
            with urllib.request.urlopen(url, timeout=90) as r:
                d = json.load(r)
            if d.get("query_execution_status") == "Success":
                return d
            raise RuntimeError(d.get("query_execution_message", "query error"))
        except Exception as e:  # retry pe rate-limit / timeout
            last = e
            time.sleep(sleep * (i + 1))
    raise last


def query_rows(sql: str) -> list[dict]:
    d = query(sql)
    return d.get("rows", [])


def query_df(sql: str):
    """Interogare -> pandas.DataFrame (coloanele din schema, în ordine)."""
    import pandas as pd
    d = query(sql)
    cols = [c["columnName"] for c in d.get("schema", [])]
    rows = d.get("rows", [])
    return pd.DataFrame(rows, columns=cols)


def fetch_symbol_vrp(symbol: str, start_year: int, end_year: int,
                     cache_csv: str | None = None) -> "pd.DataFrame":
    """Extrage volatility_history per simbol, lună cu lună, prin IN-list de date
    (probe punctuale pe cheia primară — API-ul public timeout pe scanuri mari).
    Dacă cache_csv e dat, fiecare lună terminată se salvează acolo, iar lunile
    deja prezente în cache se sar — extragerea poate fi reluată după întrerupere."""
    import os
    import pandas as pd
    from datetime import date as d, timedelta

    cached = pd.DataFrame()
    if cache_csv and os.path.exists(cache_csv):
        cached = pd.read_csv(cache_csv, dtype=str)

    def month_cached(dates: list[str]) -> bool:
        if cached.empty:
            return False
        have = set(cached["date"])
        return all(dt.strip("'") in have for dt in dates)

    parts = []
    for y in range(start_year, end_year + 1):
        for m in range(1, 13):
            dates = []
            dd = d(y, m, 1)
            while dd.month == m:
                dates.append(f"'{dd.isoformat()}'")
                dd = dd + timedelta(days=1)
            q = (f"SELECT date, hv_current, hv_week_ago, hv_month_ago, hv_year_high, "
                 f"hv_year_low, iv_current, iv_week_ago, iv_month_ago, iv_year_high, iv_year_low "
                 f"FROM volatility_history WHERE act_symbol='{symbol}' "
                 f"AND date IN ({','.join(dates)}) ORDER BY date")
            try:
                dfm = query_df(q)
                parts.append(dfm)
                if cache_csv:
                    pd.concat([cached] + parts, ignore_index=True).drop_duplicates(
                        subset=["date"]).sort_values("date").to_csv(cache_csv, index=False)
            except Exception as e:
                print(f"  skip {y}-{m:02d}: {e}")
            time.sleep(0.3)
    df = pd.concat([cached] + parts, ignore_index=True)
    df = df.drop_duplicates(subset=["date"]).sort_values("date").reset_index(drop=True)
    return df


if __name__ == "__main__":
    import os
    import sys
    out = "/home/z/my-project/download/data"
    os.makedirs(out, exist_ok=True)
    symbol = sys.argv[1] if len(sys.argv) > 1 else "SPY"
    y0 = int(sys.argv[2]) if len(sys.argv) > 2 else 2019
    y1 = int(sys.argv[3]) if len(sys.argv) > 3 else 2026
    cache = f"{out}/_dolthub_vrp_cache_{symbol}.csv"

    df = fetch_symbol_vrp(symbol, y0, y1, cache_csv=cache)
    df.to_csv(f"{out}/dolthub_{symbol.lower()}_vrp.csv", index=False)
    print(f"VRP {symbol}: {len(df)} rânduri, {df['date'].min()} -> {df['date'].max()}")

    # 2) Chain real SPY în ziua de azi (2026-11-20), fereastră ATM ± strike-uri plauzibile
    df2 = query_df(
        "SELECT * FROM option_chain WHERE act_symbol='SPY' AND date='2026-11-20' "
        "AND expiration BETWEEN '2026-11-20' AND '2027-01-31' "
        "AND strike BETWEEN 550 AND 750 ORDER BY expiration, strike, call_put"
    )
    df2.to_csv(f"{out}/dolthub_spy_chain_2026-11-20.csv", index=False)
    print(f"Chain 2026-11-20: {len(df2)} contracte")

    # 3) Chain real SPY la baza crizei COVID (2020-03-20) — IV spike autentic
    df3 = query_df(
        "SELECT * FROM option_chain WHERE act_symbol='SPY' AND date='2020-03-20' "
        "AND expiration BETWEEN '2020-03-20' AND '2020-06-30' "
        "AND strike BETWEEN 200 AND 400 ORDER BY expiration, strike, call_put"
    )
    df3.to_csv(f"{out}/dolthub_spy_chain_2020-03-20.csv", index=False)
    print(f"Chain 2020-03-20: {len(df3)} contracte")
