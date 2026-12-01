"""Data models and the pace formulas that turn attributes into lap time.

Every number that shapes lap time lives in data/*.json, never in code,
so it can be calibrated against real timing data (see calibrate/).
"""
from __future__ import annotations

import json
from dataclasses import dataclass, field
from pathlib import Path

# Running modes the manager can choose: pace change (s/lap), tyre wear
# multiplier, battery change per lap (percentage points).
MODES = {
    "conserve": {"pace_s": +0.45, "wear": 0.70, "energy": +8.0},
    "standard": {"pace_s": 0.00, "wear": 1.00, "energy": 0.0},
    "push": {"pace_s": -0.25, "wear": 1.30, "energy": -6.0},
    "attack": {"pace_s": -0.45, "wear": 1.60, "energy": -14.0},
}


@dataclass
class Track:
    name: str
    length_m: float
    laps: int
    base_lap_s: float
    pit_loss_s: float
    pit_loss_sc_factor: float
    overtake_difficulty: float
    drs_zones: int
    sc_prob_per_lap: float
    weights: dict
    tyre_severity: float
    fuel_start_kg: float
    fuel_burn_kg_per_lap: float
    fuel_effect_s_per_kg: float
    # Retirements: a share of driver mistakes end the race (more often on
    # lap 1), and each kind of stopped car brings out a safety car with its
    # own probability. Mechanical failures come from team reliability.
    crash_share_of_errors: float = 0.0
    first_lap_crash_factor: float = 1.0
    sc_prob_after_crash: float = 0.35
    sc_prob_after_failure: float = 0.35


@dataclass
class Compound:
    code: str
    offset_s: float
    deg_s_per_lap: float
    cliff_lap: int
    cliff_s_per_lap2: float


@dataclass
class Team:
    name: str
    low_speed: float
    high_speed: float
    straight: float
    traction: float
    tyre_kindness: float
    reliability: float
    pit_crew: float

    def car_delta_s(self, track: Track) -> float:
        """Seconds per lap lost to a perfect car on this track.

        Performance is multi-dimensional, so the order changes with the
        track's demands (design doc: performance convergence section).
        """
        w = track.weights
        perf = sum(w[k] * getattr(self, k) for k in w) / sum(w.values())
        return (1.0 - perf) * 10.0


@dataclass
class Driver:
    code: str
    num: int
    team: Team
    pace: int
    consistency: int
    tyre_mgmt: int
    racecraft: int
    aggression: int
    player: bool = False

    def pace_delta_s(self) -> float:
        return (95 - self.pace) * 0.02

    def lap_sigma_s(self) -> float:
        return 0.15 + (100 - self.consistency) * 0.012

    def wear_factor(self) -> float:
        driver = 1.25 - 0.5 * self.tyre_mgmt / 100
        car = 1.4 - 0.5 * self.team.tyre_kindness
        return driver * car

    def error_prob_per_lap(self) -> float:
        return 0.002 + (100 - self.consistency) * 0.0004 + self.aggression * 0.00005


@dataclass
class World:
    track: Track
    compounds: dict
    teams: dict
    drivers: list = field(default_factory=list)


def load_world(path: str | Path) -> World:
    raw = json.loads(Path(path).read_text(encoding="utf-8"))
    track = Track(**raw["track"])
    compounds = {k: Compound(code=k, **v) for k, v in raw["compounds"].items()}
    teams = {k: Team(name=k, **v) for k, v in raw["teams"].items()}
    drivers = []
    for d in raw["drivers"]:
        d = dict(d)
        d["team"] = teams[d["team"]]
        drivers.append(Driver(**d))
    return World(track, compounds, teams, drivers)


def tyre_time_s(c: Compound, age: int, wear_equiv: float) -> float:
    """Tyre contribution to lap time: compound offset, steady wear and a
    cliff that arrives earlier when the tyre is worked harder. Not linear.

    age        laps actually run on this set (drives warm-up)
    wear_equiv accumulated wear in 'standard laps' (mode, driver, car, dirty air)
    """
    eff_age = wear_equiv
    t = c.offset_s + c.deg_s_per_lap * eff_age
    over = eff_age - c.cliff_lap
    if over > 0:
        t += c.cliff_s_per_lap2 * over * over
    if age == 0:
        t += 1.2  # out-lap: cold tyres
    elif age == 1:
        t += 0.3
    return t
