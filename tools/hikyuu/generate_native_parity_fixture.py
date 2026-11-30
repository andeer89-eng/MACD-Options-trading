"""Generate a deterministic synthetic fixture with actual native Hikyuu output."""
from __future__ import annotations

import argparse
import json
from pathlib import Path

from tools.hikyuu.native_engine_smoke import build_payload
from tools.hikyuu.run_engine import run_hikyuu


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("output", type=Path)
    args = parser.parse_args()
    payload = build_payload()
    engine_output = run_hikyuu(payload)
    fixture = {
        "symbol": payload["symbol"],
        "bars": payload["bars"],
        "engineOutput": engine_output,
    }
    args.output.parent.mkdir(parents=True, exist_ok=True)
    args.output.write_text(
        json.dumps(fixture, allow_nan=False, separators=(",", ":")) + "\n",
        encoding="utf-8",
    )
    print(json.dumps({
        "symbol": payload["symbol"],
        "bars": len(payload["bars"]),
        "indicatorRows": len(engine_output["indicatorRows"]),
        "engineVersion": engine_output["engineVersion"],
        "datasetDigest": engine_output["datasetDigest"],
    }))


if __name__ == "__main__":
    main()
