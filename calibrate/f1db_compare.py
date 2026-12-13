"""First-pass calibration targets from F1DB (https://github.com/f1db/f1db).

F1DB is an open F1 database of race results and pit stops. It has no
lap-by-lap times, tyre compounds or safety-car records, so it only gives
the race-level numbers below; tyre deg, lap scatter, team pace spread and
safety-car share still need FastF1 (calibrate/fastf1_compare.py).

    curl -L -o f1db-csv.zip https://github.com/f1db/f1db/releases/latest/download/f1db-csv.zip
    unzip f1db-csv.zip -d f1db-csv
    python calibrate/f1db_compare.py f1db-csv --year 2024

Writes the "f1db" section of calibrate/targets.json (other sections are kept).
Compare with `python run_race.py --stats 300`. Only standard library needed.
"""
from __future__ import annotations

import argparse
import csv
import json
import statistics as st
from collections import Counter, defaultdict
from pathlib import Path


def rows(folder: Path, name: str, year: int):
    with open(folder / f"f1db-{name}.csv", encoding="utf-8") as f:
        return [r for r in csv.DictReader(f) if r["year"] == str(year)]


def measure(folder: Path, year: int) -> dict:
    results = rows(folder, "races-race-results", year)
    stops = Counter((p["raceId"], p["driverId"]) for p in rows(folder, "races-pit-stops", year))
    pit_times = [int(p["timeMillis"]) / 1000 for p in rows(folder, "races-pit-stops", year) if p["timeMillis"]]

    races = defaultdict(list)
    for r in results:
        races[r["raceId"]].append(r)

    stops_per_finisher, dnfs, margins, grid_moves = [], [], [], []
    wins = Counter()
    for rid, res in races.items():
        fins = [r for r in res if r["positionNumber"]]
        stops_per_finisher.append(st.mean(stops[(rid, r["driverId"])] for r in fins))
        dnfs.append(len(res) - len(fins))
        winner = next(r for r in res if r["positionNumber"] == "1")
        wins[winner["driverId"]] += 1
        second = next((r for r in res if r["positionNumber"] == "2"), None)
        if second and second["gapMillis"]:
            margins.append(int(second["gapMillis"]) / 1000)
        grid_moves.append(sum(abs(int(r["positionNumber"]) - int(r["gridPositionNumber"]))
                              for r in fins if r["gridPositionNumber"] not in ("", "0")))
    n = len(races)
    return {
        "source": f"F1DB {year} race results ({n} races)",
        "pit_stops_per_finisher": round(st.mean(stops_per_finisher), 2),
        "retirements_per_race": round(st.mean(dnfs), 2),
        "median_winning_margin_s": round(st.median(margins), 1),
        "top_driver_win_share": round(wins.most_common(1)[0][1] / n, 2),
        "median_pit_lane_time_s": round(st.median(pit_times), 1),
        "sum_abs_grid_to_finish_change_per_race": round(st.mean(grid_moves), 1),
        "_not_comparable": "sum_abs_grid_to_finish_change_per_race is net position change, "
                           "not on-track passes; pit lane time varies by circuit.",
    }


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("csv_folder", type=Path)
    ap.add_argument("--year", type=int, default=2024)
    a = ap.parse_args()
    m = measure(a.csv_folder, a.year)
    print(json.dumps(m, indent=2))
    out = Path(__file__).parent / "targets.json"
    data = json.loads(out.read_text(encoding="utf-8")) if out.exists() else {}
    data.pop("_note", None)
    data["f1db"] = m
    data["missing"] = ("Tyre deg per compound, lap-time scatter, team pace spread and safety-car share "
                       "need lap data: run calibrate/fastf1_compare.py.")
    out.write_text(json.dumps(data, indent=2, ensure_ascii=False) + "\n", encoding="utf-8")
    print(f"\nWrote {out}")


if __name__ == "__main__":
    main()
