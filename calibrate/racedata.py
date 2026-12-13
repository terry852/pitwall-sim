"""One neutral format for a race, whether it was really run or simulated.

Real races (downloaded by fetch_real_data.py) and simulated races are both
turned into a RaceData, so metrics.py measures them with the same ruler.
"""
from __future__ import annotations

import json
from dataclasses import dataclass, field
from pathlib import Path

import numpy as np

COMPOUND = {"SOFT": "S", "MEDIUM": "M", "HARD": "H", "INTERMEDIATE": "I", "WET": "W"}


@dataclass
class RaceData:
    key: str
    season: str
    total_laps: int
    drv: np.ndarray        # driver code per lap row
    team: np.ndarray
    lap: np.ndarray        # lap number, 1-based
    time: np.ndarray       # lap time in seconds (nan when unknown)
    comp: np.ndarray       # S / M / H / I / W / ?
    life: np.ndarray       # laps on this set of tyres, including this lap
    stint: np.ndarray
    pos: np.ndarray        # position at the end of the lap (nan when unknown)
    pit_in: np.ndarray     # lap ended in the pit lane
    pit_out: np.ndarray    # lap started from the pit lane
    green: np.ndarray      # whole lap under green
    sc: np.ndarray         # safety car out at some point in the lap
    vsc: np.ndarray
    red: np.ndarray
    accurate: np.ndarray   # timing judged reliable
    results: dict = field(default_factory=dict)  # driver -> grid, started, classified, retired, laps, gap_s, pos

    @property
    def wet_share(self) -> float:
        timed = np.isfinite(self.time)
        return float(np.mean(np.isin(self.comp[timed], ("I", "W")))) if timed.any() else 0.0

    @property
    def is_dry(self) -> bool:
        return self.wet_share < 0.05

    @property
    def has_red(self) -> bool:
        return bool(self.red.any())


def _num(values, cast=float):
    return np.array([np.nan if v in ("None", None, "") else cast(v) for v in values], dtype=float)


def load_real(folder: Path, key: str, season: str) -> RaceData:
    d = json.loads((folder / "laps.json").read_text(encoding="utf-8"))
    info = json.loads((folder / "info.json").read_text(encoding="utf-8"))
    status = [str(s) for s in d["status"]]
    race = RaceData(
        key=key, season=season, total_laps=int(info["total_laps"]),
        drv=np.array(d["drv"]), team=np.array(d["team"]),
        lap=_num(d["lap"]).astype(int), time=_num(d["time"]),
        comp=np.array([COMPOUND.get(c, "?") for c in d["compound"]]),
        life=_num(d["life"]), stint=np.nan_to_num(_num(d["stint"]), nan=0).astype(int),
        pos=_num(d["pos"]),
        pit_in=np.array([v not in ("None", None) for v in d["pin"]]),
        pit_out=np.array([v not in ("None", None) for v in d["pout"]]),
        green=np.array([s == "1" for s in status]),
        sc=np.array(["4" in s for s in status]),
        vsc=np.array(["6" in s or "7" in s for s in status]),
        red=np.array(["5" in s for s in status]),
        accurate=np.array([v is True for v in d["iacc"]]),
    )
    res_file = folder / "results.json"
    if res_file.exists():
        rows = json.loads(res_file.read_text(encoding="utf-8"))["MRData"]["RaceTable"]["Races"][0]["Results"]
        win_ms = next((int(r["Time"]["millis"]) for r in rows if r["positionText"] == "1" and "Time" in r), None)
        for r in rows:
            code = r["Driver"].get("code") or r["Driver"]["driverId"][:3].upper()
            classified = r["positionText"].isdigit()
            started = r["positionText"] != "W" and r["status"] != "Did not start"
            gap = None
            if classified and win_ms is not None and r["status"] == "Finished" and "Time" in r:
                gap = (int(r["Time"]["millis"]) - win_ms) / 1000.0
            grid = int(r["grid"]) if str(r.get("grid", "")).isdigit() else None
            race.results[code] = {
                "grid": grid if grid else None,          # 0 means pit-lane start
                "started": started, "classified": classified,
                "retired": started and r["status"] == "Retired",
                "laps": int(r["laps"]), "gap_s": gap,
                "pos": int(r["position"]) if classified else None,
                "team": r["Constructor"]["name"],
            }
    return race


def load_real_seasons(root: Path) -> dict:
    """Return {season: [RaceData, ...]} for everything in the download folder."""
    index = json.loads((root / "index.json").read_text(encoding="utf-8"))
    out: dict = {}
    for e in index:
        if not (e["laps"] and e["info"]):
            continue
        season = str(e["year"])
        key = f"{e['year']}-{e['round']:02d} {e['name']}"
        out.setdefault(season, []).append(load_real(root / e["folder"], key, season))
    return out


def from_sim(race, key: str, season: str = "sim") -> RaceData:
    """Turn a finished sim.engine.Race into the same structure."""
    rows = race.lap_log
    n = len(rows)
    drv = np.array([r[0] for r in rows])
    lap = np.array([r[2] for r in rows], dtype=int)
    end_t = np.array([r[9] for r in rows], dtype=float)
    # Position at the end of lap L = order in which cars completed lap L
    # (the same definition the real timing data uses).
    pos = np.full(n, np.nan)
    for L in np.unique(lap):
        idx = np.where(lap == L)[0]
        pos[idx[np.argsort(end_t[idx], kind="stable")]] = np.arange(1, len(idx) + 1)
    sc = np.array([r[8] for r in rows], dtype=bool)
    data = RaceData(
        key=key, season=season, total_laps=race.t.laps,
        drv=drv, team=np.array([r[1] for r in rows]), lap=lap,
        time=np.array([r[3] for r in rows], dtype=float),
        comp=np.array([r[4] for r in rows]),
        life=np.array([r[5] for r in rows], dtype=float),
        stint=np.array([r[6] for r in rows], dtype=int),
        pos=pos,
        pit_in=np.array([r[7] for r in rows], dtype=bool),
        pit_out=np.array([r[10] for r in rows], dtype=bool),
        green=~sc, sc=sc, vsc=np.zeros(n, bool), red=np.zeros(n, bool),
        accurate=np.ones(n, bool),
    )
    order = race.running_order()
    winner = order[0]
    for p, c in enumerate(order, 1):
        finished = not c.dnf
        data.results[c.d.code] = {
            "grid": c.grid, "started": True, "classified": finished, "retired": bool(c.dnf),
            "laps": c.lap, "pos": p if finished else None, "team": c.d.team.name,
            "gap_s": (c.finish_t - winner.finish_t) if finished and c.lap == winner.lap else None,
            "dnf_kind": (c.dnf.split(",")[0] if c.dnf else None),
        }
    return data
