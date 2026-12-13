"""Check that the browser engine (web/src/engine.ts) behaves like the Python one.

Both run the same number of races; both are measured with calibrate/metrics.py,
the same code used on the real races. Needs node and numpy.

    python web/check_parity.py --races 240
"""
from __future__ import annotations

import argparse
import json
import subprocess
import sys
import tempfile
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))

from calibrate import compare, metrics, sim_runs  # noqa: E402
from calibrate.racedata import from_sim  # noqa: E402
from web.build import compile_engine  # noqa: E402
from web.export_world import world_json  # noqa: E402


class _Car:
    def __init__(self, code, r):
        self.d = type("D", (), {"code": code, "team": type("T", (), {"name": r["team"]})()})()
        self.grid, self.lap, self.dnf = r["grid"], r["laps"], (r["dnf_kind"] + ", x" if r["retired"] else None)
        self.finish_t = r["gap_s"] if r["gap_s"] is not None else 0.0


class _Race:
    """Just enough of sim.engine.Race for calibrate.racedata.from_sim."""
    def __init__(self, rec):
        self.lap_log = rec["lap_log"]
        self.t = type("Track", (), {"laps": rec["laps"]})()
        cars = [_Car(code, r) for code, r in rec["results"].items()]
        self._order = sorted(cars, key=lambda c: (c.dnf is not None, 0))   # node already wrote them in order

    def running_order(self):
        return self._order


def js_races(n, first_seed, dt, play=False, rain=None, season=False, model=None):
    compile_engine(check=False)      # the tools always run the current source
    world = world_json(play=play)
    if rain is not None:
        world["model"]["weather"]["rain_chance"] = rain
        for t in world.get("tracks", []):
            t["rain_chance"] = rain
    if model:
        world.setdefault("season_model", {}).update(model)
    with tempfile.NamedTemporaryFile("w", suffix=".json", delete=False) as f:
        json.dump(world, f)
    out = subprocess.run(["node", str(ROOT / "web" / "run_node.js"), f.name, str(n), str(first_seed), str(dt)] + (["season"] if season else []),
                         capture_output=True, text=True, check=True).stdout
    by = {}
    for line in out.splitlines():
        rec = json.loads(line)
        s = rec["seed"]
        by.setdefault(f"js-{(s - first_seed) // sim_runs.SEASON:03d}", []).append(
            from_sim(_Race(rec), key=f"js-{s:05d}", season=f"js-{(s - first_seed) // sim_runs.SEASON:03d}"))
    return by


if __name__ == "__main__":
    ap = argparse.ArgumentParser()
    ap.add_argument("--races", type=int, default=240)
    ap.add_argument("--seed", type=int, default=30000)
    ap.add_argument("--dt", type=float, default=0.5)
    ap.add_argument("--play", action="store_true", help="also measure the playable page's settings")
    a = ap.parse_args()
    cols = {}
    targets = json.loads((ROOT / "calibrate" / "targets.json").read_text())
    if "lap_data" in targets:
        cols["real"] = targets["lap_data"]["pooled"]
    cols["python"] = metrics.measure(sim_runs.run(ROOT / "data" / "demo_season.json", a.races, dt=a.dt, first_seed=a.seed))
    cols["browser"] = metrics.measure(js_races(a.races, a.seed, a.dt))
    if a.play:      # the playable page's extra option: tyre sets that differ from one another
        cols["play"] = metrics.measure(js_races(a.races, a.seed, a.dt, play=True))
    print(compare.table(cols))
