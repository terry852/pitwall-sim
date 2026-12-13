"""Data models and the pace formulas that turn attributes into lap time.

Every number that shapes a race lives in data/*.json, never in code, so it
can be calibrated against real timing data (see calibrate/). The "model"
block of the data file overrides MODEL_DEFAULTS below.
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

# Model constants. These defaults are the uncalibrated prototype values;
# data/demo_season.json carries the calibrated ones.
MODEL_DEFAULTS = {
    # pace
    "car_scale_s": 10.0,               # s/lap between a car with performance 1.0 and 0.0
    "driver_pace_ref": 95,             # driver rating that costs no time
    "driver_pace_s_per_point": 0.02,
    "team_race_sigma_s": 0.0,          # how much a car's pace moves from race to race
    "driver_race_sigma_s": 0.0,        # how much a driver's form moves from race to race
    "quali_sigma_factor": 0.8,
    # lap-to-lap scatter and mistakes
    "lap_sigma_base_s": 0.15,
    "lap_sigma_s_per_point": 0.012,    # per point of consistency below 100
    "error_base": 0.002,
    "error_per_consistency_point": 0.0004,
    "error_per_aggression_point": 0.00005,
    "error_loss_min_s": 0.8,
    "error_loss_max_s": 4.0,
    # Laps spoiled by things the engine does not model one by one yet
    # (lapped traffic, local yellow flags, saving energy): chance per lap
    # and the time lost (minimum + an exponential tail).
    "disruption_prob": 0.0,
    "disruption_min_s": 0.6,
    "disruption_mean_s": 1.0,
    # tyres
    "wear_norm": 1.0,                  # divides wear so the average car/driver wears 1.0 per lap
    # How hard a race is on tyres changes from one weekend to the next
    # (circuit, temperature). With one demo track this stands in for a
    # calendar: each race draws its own severity, known to every team.
    "race_tyre_sigma": 0.0,            # spread of log(severity) between races; 0 = every race the same
    "outlap_cold_s": 1.2,
    "second_lap_cold_s": 0.3,
    # start
    "standing_start_s": 4.0,
    "start_margin_sigma": None,        # None = no launch model; else how much better a launch must be to pass
    "start_launch_shift": {"S": 0.0, "M": 0.0, "H": 0.0},   # softer tyres get off the line better (negative = better)
    # pace management: a car that is safe from behind and has nobody within
    # reach ahead eases off (saves tyres and engine) instead of stretching the gap
    "manage_max_s": 0.0,               # most a car eases per lap; 0 turns management off
    "manage_gain": 0.15,               # seconds eased per second of surplus gap behind
    "manage_gap_behind_s": 5.0,        # gap behind that counts as safe
    "manage_gap_ahead_s": 6.0,         # a car ahead closer than this is worth chasing
    "manage_wear_saving": 0.2,         # tyre wear saved at full ease
    "manage_step_s": 0.2,              # easing builds up this much per lap (pushing again is immediate)
    # overtaking
    "overtake_base": 0.04,
    "overtake_per_s": 0.6,
    "overtake_threshold_base_s": 0.3,
    "overtake_threshold_per_difficulty_s": 0.8,
    "overtake_drs_bonus": 0.04,
    "overtake_racecraft": 0.5,
    "overtake_min": 0.01,
    "overtake_max": 0.9,
    "dirty_air_gap_s": 1.0,
    "dirty_air_wear": 1.12,
    "dirty_air_loss_s": 0.3,
    # safety car
    "sc_laps_weights": {"3": 1, "4": 1, "5": 1},   # how long a safety car stays out: laps -> relative chance
    "sc_pace_factor": 1.35,            # lap time behind the safety car, as a multiple of the base lap
    "sc_catchup_factor": 1.35,         # lap time allowed while catching the queue (same as above = no bunching)
    "sc_queue_gap_m": 15.0,            # spacing in the queue behind the safety car
    # pit stops
    "pit_stationary_base_s": 2.3,
    "pit_crew_spread_s": 4.0,
    "pit_sigma_s": 0.3,
    # A stop can go wrong in two ways. A fumble is the crew's own (a slow
    # wheel, a jack problem). A hold-up is everything else that keeps a car
    # in its box: repairs, a penalty served, waiting for traffic. Time lost
    # is the minimum plus an exponential tail with the given mean.
    "pit_fumble_prob": 0.03,
    "pit_fumble_min_s": 2.0,
    "pit_fumble_mean_s": 3.0,
    "pit_holdup_prob": 0.0,
    "pit_holdup_min_s": 4.0,
    "pit_holdup_mean_s": 14.0,
    # AI strategy
    "plan_noise_s": 2.5,
    "stint_margin_laps": 2,
    "plan_start_cost_s": {"S": 0.0, "M": 0.0, "H": 0.0},   # what starting on each compound is judged to cost
    "plan_stop_cost_s": 0.0,           # extra cost a strategist puts on every stop (traffic, risk of a slow stop)
    # A stop behind the safety car costs little time (the field closes up
    # anyway) but it costs places. This is what a strategist reckons those
    # places are worth, in seconds, when weighing the stop against staying out.
    "sc_stop_cost_s": 10.0,
    "sc_stop_min_laps_left": 6,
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
    # Retirements: a share of driver mistakes end the race (far more often
    # on the crowded first lap), and each kind of stopped car brings out a
    # safety car with its own probability (again higher on lap 1, when the
    # whole field has to get past the wreck). Mechanical failures come from
    # team reliability.
    crash_share_of_errors: float = 0.0
    first_lap_crash_factor: float = 1.0
    sc_prob_after_crash: float = 0.35
    sc_prob_after_failure: float = 0.35
    first_lap_sc_factor: float = 1.0
    # A crashing car takes a rival running right next to it out as well
    # with this probability (what turns first-lap incidents into pile-ups).
    collision_prob: float = 0.0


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
    car_scale_s: float = MODEL_DEFAULTS["car_scale_s"]

    def performance(self, track: Track) -> float:
        w = track.weights
        return sum(w[k] * getattr(self, k) for k in w) / sum(w.values())

    def car_delta_s(self, track: Track) -> float:
        """Seconds per lap lost to a perfect car on this track.

        Performance is multi-dimensional, so the order changes with the
        track's demands (design doc: performance convergence section).
        """
        return (1.0 - self.performance(track)) * self.car_scale_s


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
    m: dict = field(default_factory=lambda: MODEL_DEFAULTS, repr=False, compare=False)

    def pace_delta_s(self) -> float:
        return (self.m["driver_pace_ref"] - self.pace) * self.m["driver_pace_s_per_point"]

    def lap_sigma_s(self) -> float:
        return self.m["lap_sigma_base_s"] + (100 - self.consistency) * self.m["lap_sigma_s_per_point"]

    def wear_factor(self) -> float:
        driver = 1.25 - 0.5 * self.tyre_mgmt / 100
        car = 1.4 - 0.5 * self.team.tyre_kindness
        return driver * car / self.m["wear_norm"]

    def error_prob_per_lap(self) -> float:
        return (self.m["error_base"]
                + (100 - self.consistency) * self.m["error_per_consistency_point"]
                + self.aggression * self.m["error_per_aggression_point"])


@dataclass
class World:
    track: Track
    compounds: dict
    teams: dict
    drivers: list = field(default_factory=list)
    model: dict = field(default_factory=lambda: dict(MODEL_DEFAULTS))


def _clean(d: dict) -> dict:
    """Drop comment keys ("_note" and friends) from a data block."""
    return {k: v for k, v in d.items() if not k.startswith("_")}


def load_world(path: str | Path) -> World:
    raw = json.loads(Path(path).read_text(encoding="utf-8"))
    model = {**MODEL_DEFAULTS, **_clean(raw.get("model", {}))}
    track = Track(**_clean(raw["track"]))
    compounds = {k: Compound(code=k, **_clean(v)) for k, v in raw["compounds"].items()}
    teams = {k: Team(name=k, car_scale_s=model["car_scale_s"], **_clean(v)) for k, v in raw["teams"].items()}
    drivers = []
    for d in raw["drivers"]:
        d = _clean(d)
        d["team"] = teams[d["team"]]
        drivers.append(Driver(m=model, **d))
    return World(track, compounds, teams, drivers, model)


def tyre_time_s(c: Compound, age: int, wear_equiv: float, m: dict = MODEL_DEFAULTS) -> float:
    """Tyre contribution to lap time: compound offset, steady wear and a
    cliff that arrives earlier when the tyre is worked harder. Not linear.

    age        laps actually run on this set (drives warm-up)
    wear_equiv accumulated wear in 'standard laps' (mode, driver, car, dirty air)
    """
    t = c.offset_s + c.deg_s_per_lap * wear_equiv
    over = wear_equiv - c.cliff_lap
    if over > 0:
        t += c.cliff_s_per_lap2 * over * over
    if age == 0:
        t += m["outlap_cold_s"]       # out-lap: cold tyres
    elif age == 1:
        t += m["second_lap_cold_s"]
    return t
