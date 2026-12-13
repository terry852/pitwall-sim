"""Run batches of simulated races and return them in the same form as real races."""
from __future__ import annotations

import sys
from multiprocessing import Pool
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

from calibrate.racedata import from_sim  # noqa: E402
from sim.engine import Race  # noqa: E402
from sim.models import load_world  # noqa: E402

SEASON = 24   # simulated races are grouped into 'seasons' of this many


def _work(args):
    data_path, seeds, dt = args
    world = load_world(data_path)
    out = []
    for s in seeds:
        race = Race(world, seed=s, dt=dt)
        race.run()
        out.append(from_sim(race, key=f"sim-{s:05d}", season=f"sim-{s // SEASON:03d}"))
    return out


def run(data_path, n_races: int, dt: float = 0.5, first_seed: int = 0, procs: int = 2) -> dict:
    """Simulate n_races and return {season: [RaceData, ...]}."""
    seeds = list(range(first_seed, first_seed + n_races))
    chunks = [seeds[i::procs] for i in range(procs)]
    if procs > 1:
        with Pool(procs) as pool:
            parts = pool.map(_work, [(str(data_path), c, dt) for c in chunks])
    else:
        parts = [_work((str(data_path), seeds, dt))]
    by: dict = {}
    for r in sorted((r for p in parts for r in p), key=lambda r: r.key):
        by.setdefault(r.season, []).append(r)
    return by
