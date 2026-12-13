"""Put real races and the simulator side by side.

    # 1. measure the real races (after fetch_real_data.py) -> calibrate/targets.json
    python calibrate/compare.py --real ../real-race-data

    # 2. measure the simulator with the same ruler and print both
    python calibrate/compare.py --sim data/demo_season.json --races 240

Needs numpy. Real data is only read, never copied into this repository.
"""
from __future__ import annotations

import argparse
import json
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

from calibrate import metrics, racedata, sim_runs  # noqa: E402

TARGETS = Path(__file__).parent / "targets.json"

# (label, path into the metrics dict, decimals, unit)
ROWS = [
    ("Fuel + track trend per lap", ("trend_s_per_lap",), 3, "s"),
    ("Tyre deg per lap, soft", ("deg_S_s_per_lap",), 3, "s"),
    ("Tyre deg per lap, medium", ("deg_M_s_per_lap",), 3, "s"),
    ("Tyre deg per lap, hard", ("deg_H_s_per_lap",), 3, "s"),
    ("Soft vs medium pace", ("offset_S_s",), 2, "s"),
    ("Hard vs medium pace", ("offset_H_s",), 2, "s"),
    ("Lap-to-lap scatter", ("lap_sigma_s",), 2, "s"),
    ("Big-loss laps per 100", ("big_loss_per_100_laps",), 1, ""),
    ("Fastest to slowest team", ("team_spread_s",), 2, "s"),
    ("Team pace change race to race", ("team_race_sd_s",), 2, "s"),
    ("Average team-mate gap", ("mate_gap_mean_s",), 2, "s"),
    ("Driver form change race to race", ("driver_race_sd_s",), 2, "s"),
    ("Pit stop time loss", ("pit_loss_s", "median"), 1, "s"),
    ("Pit stops per finisher", ("strategy", "stops_mean"), 2, ""),
    ("One-stop share", ("strategy", "share_1_stop"), 2, ""),
    ("Two-stop share", ("strategy", "share_2_stop"), 2, ""),
    ("Three-plus-stop share", ("strategy", "share_3plus"), 2, ""),
    ("Stops per race, race-to-race sd", ("strategy", "stops_race_sd"), 2, ""),
    ("Races that are mostly one-stop", ("strategy", "races_mostly_one_stop"), 2, ""),
    ("Start on soft", ("strategy", "start_share_S"), 2, ""),
    ("Start on medium", ("strategy", "start_share_M"), 2, ""),
    ("Start on hard", ("strategy", "start_share_H"), 2, ""),
    ("Median stint, soft", ("strategy", "stint_median_S"), 1, "laps"),
    ("Median stint, medium", ("strategy", "stint_median_M"), 1, "laps"),
    ("Median stint, hard", ("strategy", "stint_median_H"), 1, "laps"),
    ("Races with a safety car", ("neutral", "sc_race_share"), 2, ""),
    ("Safety-car laps per race", ("neutral", "sc_laps_per_race"), 2, ""),
    ("Laps per safety-car period", ("neutral", "sc_laps_per_period"), 1, ""),
    ("Safety-car lap vs racing lap", ("safety_car", "lap_factor"), 2, "x"),
    ("Leader-to-10th gap before SC", ("safety_car", "p10_gap_before_s"), 1, "s"),
    ("Leader-to-10th gap as SC ends", ("safety_car", "p10_gap_after_s"), 1, "s"),
    ("Stop under SC, time lost", ("safety_car", "stop_loss_s"), 1, "s"),
    ("Share of stops made under SC", ("safety_car", "stop_share"), 3, ""),
    ("Retirements per race", ("retire", "per_race"), 2, ""),
    ("Retirements per start", ("retire", "per_start"), 3, ""),
    ("On-track passes per race", ("passes", "mean"), 1, ""),
    ("Places changed on lap 1", ("lap1", "mean_abs_change"), 2, ""),
    ("Winning margin (median)", ("finish", "win_margin_median"), 1, "s"),
    ("Gap to 5th (median)", ("finish", "p5_gap_median"), 1, "s"),
    ("Finishers on the lead lap", ("finish", "lead_lap_share"), 2, ""),
    ("Top driver's share of wins", ("wins", "top_driver_win_share"), 2, ""),
    ("Top team's share of wins", ("wins", "top_team_win_share"), 2, ""),
    ("Different winners per season", ("wins", "distinct_winners"), 1, ""),
]


def value(m: dict, path: tuple):
    for p in path:
        m = m[p]
    return m


def measure_real(root: Path) -> dict:
    by = racedata.load_real_seasons(root)
    return {"source": "TracingInsights lap data + race results, seasons " + ", ".join(sorted(by)),
            "pooled": metrics.measure(by),
            "seasons": {s: metrics.measure({s: rs}) for s, rs in sorted(by.items())}}


def measure_sim(data_path, races: int = 240, dt: float = 0.5, first_seed: int = 0, procs: int = 2) -> dict:
    return metrics.measure(sim_runs.run(data_path, races, dt=dt, first_seed=first_seed, procs=procs))


def table(columns: dict) -> str:
    """columns: {heading: metrics dict}. Returns a plain-text table."""
    names = list(columns)
    lines = [f"{'':36}" + "".join(f"{n:>12}" for n in names)]
    for label, path, dec, unit in ROWS:
        cells = "".join(f"{value(columns[n], path):>12.{dec}f}" for n in names)
        lines.append(f"{label:36}{cells}  {unit}")
    return "\n".join(lines)


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--real", type=Path, help="folder made by fetch_real_data.py")
    ap.add_argument("--sim", type=Path, help="season data file to simulate")
    ap.add_argument("--races", type=int, default=240)
    ap.add_argument("--dt", type=float, default=0.5)
    ap.add_argument("--seed", type=int, default=0)
    a = ap.parse_args()

    targets = json.loads(TARGETS.read_text(encoding="utf-8")) if TARGETS.exists() else {}
    if a.real:
        targets["lap_data"] = measure_real(a.real)
        targets.pop("missing", None)
        TARGETS.write_text(json.dumps(targets, indent=1, ensure_ascii=False, default=float) + "\n", encoding="utf-8")
        print(f"Wrote {TARGETS}")
    cols = {}
    if "lap_data" in targets:
        cols["real"] = targets["lap_data"]["pooled"]
        for s, m in targets["lap_data"]["seasons"].items():
            cols[s] = m
    if a.sim:
        cols["sim"] = measure_sim(a.sim, a.races, a.dt, a.seed)
    if cols:
        print(table(cols))


if __name__ == "__main__":
    main()
