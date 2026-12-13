"""Check a season on the six circuits against the real seasons.

    python web/check_season.py --races 480

Every simulated race is on one of the season's circuits in turn; all are
measured with calibrate/metrics.py, which already puts races on different
circuits on one scale (that is how the real seasons are measured).
"""
from __future__ import annotations

import argparse
import json
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))

from calibrate import compare, metrics  # noqa: E402
from web.check_parity import js_races  # noqa: E402

if __name__ == "__main__":
    ap = argparse.ArgumentParser()
    ap.add_argument("--races", type=int, default=480)
    ap.add_argument("--seed", type=int, default=70000)
    ap.add_argument("--model", default=None, help="JSON with season model settings to try")
    a = ap.parse_args()
    targets = json.loads((ROOT / "calibrate" / "targets.json").read_text())
    cols = {"real": targets["lap_data"]["pooled"]}
    cols["one track"] = metrics.measure(js_races(a.races, a.seed, 0.5, play=True, rain=0.0))
    cols["season"] = metrics.measure(js_races(a.races, a.seed, 0.5, play=True, rain=0.0, season=True,
                                              model=json.loads(a.model) if a.model else None))
    print(compare.table(cols))
