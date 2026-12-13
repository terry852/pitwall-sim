"""Run one race as text, or many races headless for statistics.

Examples
  python run_race.py                       # one race, seed 1
  python run_race.py --seed 7 --verbose    # every event
  python run_race.py --cmd CHE:20:pit:H --cmd CHE:30:mode:push
  python run_race.py --stats 300           # 300 headless races
"""
from __future__ import annotations

import argparse
import statistics
from collections import Counter
from pathlib import Path

from sim.engine import Command, Race
from sim.models import load_world

DATA = Path(__file__).parent / "data" / "demo_season.json"


def parse_cmd(s: str) -> Command:
    code, lap, action, arg = s.split(":")
    return Command(code.upper(), int(lap), action, arg)


def one_race(seed, cmds, verbose, data):
    world = load_world(data)
    race = Race(world, seed=seed, dt=0.1, commands=cmds)
    res = race.run()
    t = world.track
    print(f"\n{t.name} · {t.laps} laps · seed {seed}\n")
    keep = ("pits", "Safety car", "retires", "pit wall", "Chequered", "slow stop")
    for _, lap, text in race.events:
        if verbose or any(k in text for k in keep) or lap == 0:
            print(f"  L{lap:>2}  {text}")
    print(f"\n{'Pos':>3}  {'Driver':<6}{'Team':<10}{'Gap':>14}  Stops  Best lap   Passes")
    for r in res:
        best = f"{int(r['best'] // 60)}:{r['best'] % 60:06.3f}" if r["best"] != float("inf") else "-"
        flag = "" if r["penalty_free_2cmp"] else "  (one compound!)"
        print(f"{r['pos']:>3}  {r['code']:<6}{r['team']:<10}{r['gap']:>14}  {r['stops']:>5}  {best:>9}  {r['overtakes']:>6}{flag}")
    print(f"\nSafety cars: {race.sc_count}")


def stats(n, data):
    world = load_world(data)
    wins, podiums, overtakes, stops, dnfs, sc_races, margins = Counter(), Counter(), [], [], [], 0, []
    crashes, failures = [], []
    for seed in range(n):
        race = Race(load_world(data), seed=seed, dt=0.5)
        res = race.run()
        wins[res[0]["code"]] += 1
        for r in res[:3]:
            podiums[r["code"]] += 1
        overtakes.append(sum(r["overtakes"] for r in res))
        finishers = [r for r in res if r["gap"] != "DNF"]
        stops.append(statistics.mean(r["stops"] for r in finishers))
        dnfs.append(len(res) - len(finishers))
        crashes.append(sum(1 for c in race.cars if c.dnf and c.dnf.startswith(("crash", "collision"))))
        failures.append(sum(1 for c in race.cars if c.dnf and c.dnf.startswith("mechanical")))
        sc_races += race.sc_count > 0
        if len(res) > 1 and res[1]["gap"].startswith("+") and "lap" not in res[1]["gap"]:
            margins.append(float(res[1]["gap"][1:]))
    print(f"\n{n} headless races on {world.track.name}\n")
    print("Wins:    " + ", ".join(f"{k} {v / n:.0%}" for k, v in wins.most_common(6)))
    print("Podiums: " + ", ".join(f"{k} {v / n:.0%}" for k, v in podiums.most_common(8)))
    print(f"Passes per race (all, incl. lap 1): {statistics.mean(overtakes):.1f}")
    print(f"Pit stops per finisher:   {statistics.mean(stops):.2f}")
    print(f"Retirements per race:     {statistics.mean(dnfs):.2f}"
          f"  (crash {statistics.mean(crashes):.2f}, mechanical {statistics.mean(failures):.2f})")
    print(f"Races with a safety car:  {sc_races / n:.0%}")
    if margins:
        print(f"Median winning margin:    {statistics.median(margins):.1f}s")
    print("\nFor a like-for-like comparison with real races: python calibrate/compare.py --sim data/demo_season.json")


if __name__ == "__main__":
    ap = argparse.ArgumentParser()
    ap.add_argument("--seed", type=int, default=1)
    ap.add_argument("--cmd", action="append", default=[], help="CODE:LAP:pit:COMPOUND or CODE:LAP:mode:MODE")
    ap.add_argument("--verbose", action="store_true")
    ap.add_argument("--stats", type=int, default=0)
    ap.add_argument("--data", default=str(DATA))
    a = ap.parse_args()
    if a.stats:
        stats(a.stats, a.data)
    else:
        one_race(a.seed, [parse_cmd(c) for c in a.cmd], a.verbose, a.data)
