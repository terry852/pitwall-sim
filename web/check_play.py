"""Compare the playable page's extra settings (rain, crews, tyre sets) with real races.

    python web/check_play.py --races 400

Uses calibrate/play_metrics.py on both; the real side is read from
calibrate/targets.json ("play", written by play_metrics.py --real).
"""
from __future__ import annotations

import argparse
import json
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))

from calibrate import play_metrics  # noqa: E402
from web.check_parity import js_races  # noqa: E402

if __name__ == "__main__":
    ap = argparse.ArgumentParser()
    ap.add_argument("--races", type=int, default=400)
    ap.add_argument("--seed", type=int, default=40000)
    ap.add_argument("--rain", type=float, default=None, help="override the chance of rain in a race")
    a = ap.parse_args()
    cols = {}
    targets = json.loads((ROOT / "calibrate" / "targets.json").read_text())
    if "play" in targets:
        cols["real"] = targets["play"]
    cols["play"] = play_metrics.measure(js_races(a.races, a.seed, 0.5, play=True, rain=a.rain))
    print(play_metrics.table(cols))
