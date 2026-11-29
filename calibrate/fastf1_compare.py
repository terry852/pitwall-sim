"""Measure real race behaviour with FastF1 and write calibration targets.

Run this on your own computer (it downloads public timing data):

    pip install fastf1
    python calibrate/fastf1_compare.py --year 2024 --races Bahrain "Saudi Arabia" Australia

It writes calibrate/targets.json with, per race and averaged:
  - tyre degradation per compound (s/lap, fuel-corrected)
  - spread of race pace between the fastest and slowest team
  - lap-time scatter of a typical driver (consistency)
  - average pit-stop count and an estimate of pit-lane time loss
  - position changes per race and whether a safety car came out

Compare those with `python run_race.py --stats 300`, then adjust
data/demo_season.json until the simulated distribution matches.
FastF1 is unofficial and not associated with Formula 1; the data is for
calibrating the model, never shipped in the game.
"""
from __future__ import annotations

import argparse
import json
import statistics
from pathlib import Path

FUEL_S_PER_LAP = 0.055  # rough fuel-burn gain per lap, used to correct deg slopes


def race_metrics(year: int, name: str) -> dict:
    import fastf1
    import numpy as np

    s = fastf1.get_session(year, name, "R")
    s.load(telemetry=False, weather=False, messages=True)
    laps = s.laps
    green = laps.pick_track_status("1").pick_wo_box().pick_quicklaps(1.07)
    green = green[green["LapTime"].notna()]
    green = green.assign(t=green["LapTime"].dt.total_seconds())

    deg = {}
    for comp, grp in green.groupby("Compound"):
        slopes = []
        for _, stint in grp.groupby(["Driver", "Stint"]):
            if len(stint) < 6:
                continue
            x = stint["TyreLife"].to_numpy(float)
            y = stint["t"].to_numpy(float) + FUEL_S_PER_LAP * stint["LapNumber"].to_numpy(float)
            slopes.append(float(np.polyfit(x, y, 1)[0]))
        if slopes:
            deg[str(comp)] = round(statistics.median(slopes), 4)

    team_pace = green.groupby("Team")["t"].median()
    driver_sd = green.groupby("Driver")["t"].std().dropna()

    stops = laps.groupby("Driver")["Stint"].max().dropna() - 1
    pit_in = laps[laps["PitInTime"].notna()]
    pit_loss = []
    for _, row in pit_in.iterrows():
        # in-lap + out-lap compared with two normal laps = time lost to the stop
        nxt = laps[(laps["Driver"] == row["Driver"]) & (laps["LapNumber"] == row["LapNumber"] + 1)]
        if nxt.empty:
            continue
        in_lap, out_lap = row["LapTime"], nxt.iloc[0]["LapTime"]
        med = green[green["Driver"] == row["Driver"]]["t"].median()
        if in_lap != in_lap or out_lap != out_lap or med != med:  # NaN/NaT checks
            continue
        pit_loss.append(in_lap.total_seconds() + out_lap.total_seconds() - 2 * med)

    pos = laps[["Driver", "LapNumber", "Position"]].dropna()
    changes = 0
    for _, g in pos.sort_values("LapNumber").groupby("Driver"):
        p = g["Position"].to_numpy(float)
        changes += int(np.sum(np.abs(np.diff(p)) > 0))

    sc = bool((laps["TrackStatus"].astype(str).str.contains("4")).any())
    return {
        "race": f"{year} {name}",
        "deg_s_per_lap": deg,
        "team_pace_spread_s": round(float(team_pace.max() - team_pace.min()), 3),
        "median_driver_lap_sd_s": round(float(driver_sd.median()), 3),
        "avg_stops": round(float(stops.mean()), 2),
        "pit_loss_s": round(statistics.median(pit_loss), 2) if pit_loss else None,
        "position_changes_per_race": changes // 2,
        "safety_car": sc,
    }


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--year", type=int, default=2024)
    ap.add_argument("--races", nargs="+", default=["Bahrain"])
    ap.add_argument("--cache", default=str(Path.home() / ".fastf1-cache"))
    a = ap.parse_args()

    import fastf1
    Path(a.cache).mkdir(parents=True, exist_ok=True)
    fastf1.Cache.enable_cache(a.cache)

    per_race = []
    for r in a.races:
        print(f"Loading {a.year} {r} ...")
        m = race_metrics(a.year, r)
        print(json.dumps(m, indent=2))
        per_race.append(m)

    summary = {
        "team_pace_spread_s": statistics.mean(m["team_pace_spread_s"] for m in per_race),
        "median_driver_lap_sd_s": statistics.mean(m["median_driver_lap_sd_s"] for m in per_race),
        "avg_stops": statistics.mean(m["avg_stops"] for m in per_race),
        "position_changes_per_race": statistics.mean(m["position_changes_per_race"] for m in per_race),
        "safety_car_share": sum(m["safety_car"] for m in per_race) / len(per_race),
    }
    out = Path(__file__).parent / "targets.json"
    data = json.loads(out.read_text(encoding="utf-8")) if out.exists() else {}
    data.pop("_note", None)
    data.pop("missing", None)
    data.update({"summary": summary, "races": per_race})  # keeps the "f1db" section
    out.write_text(json.dumps(data, indent=2, ensure_ascii=False) + "\n", encoding="utf-8")
    print(f"\nWrote {out}")


if __name__ == "__main__":
    main()
