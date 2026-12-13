"""Tick-based race engine.

The race advances in small time steps (dt seconds). Each step moves every
car along the track, so the race can be paused, sped up, or given new
orders at any moment (design doc: 'tick-based simulation'). The same
engine runs headless and fast (large dt) for calibration and balance runs.

Every lap of every car is written to Race.lap_log so a simulated race can
be measured exactly like a real one (see calibrate/).
"""
from __future__ import annotations

import math
import random
from dataclasses import dataclass, field

from . import strategy
from .models import MODES, Driver, World, tyre_time_s

FOLLOW_GAP_M = 10.0      # how close a car can sit when it can't get past
PASS_GAP_M = 1.0         # where a car lands, ahead of its rival, when a pass succeeds
COLLISION_RANGE_M = 25.0 # a crashing car can only take out a rival this close


@dataclass
class CarState:
    d: Driver
    dist: float = 0.0
    lap: int = 0
    lap_start_t: float = 0.0
    lap_target: float = 0.0
    clean_target: float = 0.0
    compound: str = "M"
    tyre_age: int = 0
    tyre_wear: float = 0.0
    fuel: float = 0.0
    energy: float = 60.0
    mode: str = "standard"
    pit_left: float = 0.0
    pending_pit: str | None = None
    stops: int = 0
    plan: list = field(default_factory=list)
    compounds_used: set = field(default_factory=set)
    lap_times: list = field(default_factory=list)
    dnf: str | None = None
    finished: bool = False
    finish_t: float = 0.0
    overtakes: int = 0
    grid: int = 0            # starting position, 1-based
    form: float = 0.0        # this race's pace offset (car suits the track or not, driver's day)
    launch: float = 0.0      # start quality, lower is better
    sc_seen: bool = False    # a safety car was out during the current lap
    sc_called: bool = False  # the strategist has already made the call for this safety car
    ease: float = 0.0        # seconds per lap the driver is easing off (pace management)
    manual: bool = False     # the player has set this car's mode; no automatic management
    tyres: object = None     # strategy.Tyres: what the strategist knows about this car's tyres
    pit_out_lap: bool = False
    row: list | None = None  # this car's latest entry in the lap log
    retire_at: float | None = None   # distance at which this car stops, if it is to retire this lap
    retire_kind: str = ""


@dataclass
class Command:
    code: str
    lap: int
    action: str   # "pit" or "mode"
    arg: str


class Race:
    def __init__(self, world: World, seed: int | None = None, dt: float = 0.1,
                 commands: list[Command] | None = None):
        self.w = world
        self.t = world.track
        self.m = world.model
        self.rng = random.Random(seed)
        self.dt = dt
        self.time = 0.0
        self.cars: list[CarState] = []
        self.events: list[tuple[float, int, str]] = []
        # One row per car per lap: [driver, team, lap, lap time, compound,
        # tyre life, stint, pitted at the end, safety car, time at lap end,
        # started from the pits]
        self.lap_log: list[list] = []
        self.sc_laps_left = 0
        self.sc_count = 0
        self.leader_laps = 0
        self.chequered = False
        self.attempts: set = set()
        self.commands = sorted(commands or [], key=lambda c: c.lap)
        # How hard this race is on tyres. Every team knows it from practice.
        self.tyre_severity = self.t.tyre_severity
        if self.m["race_tyre_sigma"] > 0:
            self.tyre_severity *= math.exp(self.rng.gauss(0, self.m["race_tyre_sigma"]))
        self._grid()

    # ---- setup -------------------------------------------------------
    def _expected_pace(self, d: Driver) -> float:
        return self.t.base_lap_s + d.team.car_delta_s(self.t) + d.pace_delta_s()

    def _grid(self):
        m, rng = self.m, self.rng
        # Race-day form: how well each car suits this weekend, plus each
        # driver's own day. Qualifying and the race share it.
        team_form = {name: rng.gauss(0, m["team_race_sigma_s"]) for name in self.w.teams}
        quali = []
        for d in self.w.drivers:
            form = team_form[d.team.name] + rng.gauss(0, m["driver_race_sigma_s"])
            q = self._expected_pace(d) + form + rng.gauss(0, d.lap_sigma_s() * m["quali_sigma_factor"])
            quali.append((q, d, form))
        quali.sort(key=lambda x: x[0])
        for pos, (_, d, form) in enumerate(quali):
            c = CarState(d=d, dist=-pos * 8.0, fuel=self.t.fuel_start_kg,
                         grid=pos + 1, form=form, launch=rng.gauss(0, 1))
            wear = d.wear_factor() * self.tyre_severity
            c.tyres = strategy.Tyres(self.t, self.w.compounds, wear, m)
            c.plan = c.tyres.plan(rng)
            c.compound = c.plan[0]
            c.launch += m["start_launch_shift"].get(c.compound, 0.0)
            c.compounds_used.add(c.compound)
            c.lap_target = self._lap_target(c)
            self._plan_retirement(c)
            self.cars.append(c)
        self.log(0, "Grid: " + " ".join(c.d.code for c in self.cars))

    # ---- pace --------------------------------------------------------
    def _lap_target(self, c: CarState) -> float:
        m = self.m
        if self.sc_laps_left > 0:
            c.clean_target = self.t.base_lap_s * m["sc_pace_factor"]
            return c.clean_target
        mode = MODES[c.mode]
        pace_bonus = mode["pace_s"] if (c.energy > 3 or mode["pace_s"] > 0) else +0.1
        clean = (self.t.base_lap_s
                 + c.d.team.car_delta_s(self.t)
                 + c.d.pace_delta_s()
                 + c.form
                 + tyre_time_s(self.w.compounds[c.compound], c.tyre_age, c.tyre_wear, m)
                 + c.fuel * self.t.fuel_effect_s_per_kg
                 + pace_bonus
                 + c.ease)
        c.clean_target = clean  # underlying pace, used for overtaking odds
        lt = clean + self.rng.gauss(0, c.d.lap_sigma_s())
        if self.rng.random() < c.d.error_prob_per_lap():
            loss = self.rng.uniform(m["error_loss_min_s"], m["error_loss_max_s"])
            lt += loss
            self.log(c.lap + 1, f"{c.d.code} mistake, loses {loss:.1f}s")
        if m["disruption_prob"] and self.rng.random() < m["disruption_prob"]:
            lt += m["disruption_min_s"] + self.rng.expovariate(1.0 / m["disruption_mean_s"])
        if c.lap == 0:
            lt += m["standing_start_s"]
        return lt

    # ---- main loop ---------------------------------------------------
    def run(self, on_lap=None):
        while not self.step():
            pass
        if on_lap:
            on_lap(self)
        return self.results()

    def step(self) -> bool:
        """Advance one tick. Returns True when the race is over."""
        self.time += self.dt
        order = self.running_order()
        L = self.t.length_m
        sc = self.sc_laps_left > 0
        if sc:
            # Behind the safety car the leader is held to its pace; everyone
            # else may lap quicker until they reach the queue, so the field
            # bunches up (and lapped cars get their lap back).
            sc_speed = L / (self.t.base_lap_s * self.m["sc_pace_factor"])
            catchup_speed = L / (self.t.base_lap_s * self.m["sc_catchup_factor"])
        for i, c in enumerate(order):
            if c.dnf or c.finished:
                continue
            if c.pit_left > 0:
                c.pit_left -= self.dt
                continue
            ahead = self._car_ahead(order, i)
            if sc:
                speed = sc_speed if ahead is None else catchup_speed
            else:
                speed = L / c.lap_target
            old = c.dist
            new = old + speed * self.dt
            if ahead is not None:
                new = self._interact(c, ahead, new)
            c.dist = new
            if c.retire_at is not None and c.dist >= c.retire_at:
                self._retire(c)
                if c.dnf:
                    continue
            line = (c.lap + 1) * L
            if c.dist >= line:
                # the exact moment the car crossed the line inside this tick,
                # so lap times do not depend on the size of the time step
                crossed = self.time - self.dt * (c.dist - line) / (c.dist - old) if c.dist > old else self.time
                self._lap_done(c, crossed)
        return all(c.finished or c.dnf for c in self.cars)

    def running_order(self) -> list[CarState]:
        def key(c):
            if c.finished:
                return (0, -c.lap, c.finish_t)
            if c.dnf:
                return (2, -c.dist, 0)
            return (1, -c.dist, 0)
        return sorted(self.cars, key=key)

    def _car_ahead(self, order, i):
        for j in range(i - 1, -1, -1):
            a = order[j]
            if not a.dnf and not a.finished and a.pit_left <= 0:
                return a
        return None

    def _car_behind(self, order, i):
        for j in range(i + 1, len(order)):
            a = order[j]
            if not a.dnf and not a.finished and a.pit_left <= 0:
                return a
        return None

    def gap_s(self, behind: CarState, ahead: CarState) -> float:
        return (ahead.dist - behind.dist) / (self.t.length_m / behind.lap_target)

    def _interact(self, c, ahead, new):
        if self.sc_laps_left > 0:
            return max(c.dist, min(new, ahead.dist - self.m["sc_queue_gap_m"]))
        if new < ahead.dist - FOLLOW_GAP_M:
            return new
        key = (c.d.code, ahead.d.code, c.lap)
        if key in self.attempts:
            return ahead.dist - FOLLOW_GAP_M
        self.attempts.add(key)
        m = self.m
        if c.lap == 0 and m["start_margin_sigma"] is not None:
            # Off the line the cars run side by side: the better launch wins.
            success = c.launch < ahead.launch - m["start_margin_sigma"]
        else:
            # Overtaking needs a real pace advantage: dirty air means a car
            # somewhat quicker (how much depends on the track) still gets stuck.
            adv = ahead.clean_target - c.clean_target
            threshold = m["overtake_threshold_base_s"] + self.t.overtake_difficulty * m["overtake_threshold_per_difficulty_s"]
            p = (m["overtake_base"] + max(0.0, adv - threshold) * m["overtake_per_s"]
                 + m["overtake_drs_bonus"] * self.t.drs_zones
                 + (c.d.racecraft - ahead.d.racecraft) / 100 * m["overtake_racecraft"])
            success = self.rng.random() < max(m["overtake_min"], min(m["overtake_max"], p))
        if not success:
            return ahead.dist - FOLLOW_GAP_M
        # The pass is made: this car goes ahead, and the other one cannot
        # take the place straight back on the same lap.
        c.overtakes += 1
        self.attempts.add((ahead.d.code, c.d.code, ahead.lap))
        self.log(c.lap + 1, f"{c.d.code} passes {ahead.d.code}")
        return max(new, ahead.dist + PASS_GAP_M)

    # ---- lap events --------------------------------------------------
    def _lap_done(self, c: CarState, now: float):
        lap_time = now - c.lap_start_t
        c.lap_times.append(lap_time)
        c.lap += 1
        c.lap_start_t = now
        c.row = [c.d.code, c.d.team.name, c.lap, lap_time, c.compound, c.tyre_age + 1, c.stops + 1,
                 False, c.sc_seen or self.sc_laps_left > 0, now, c.pit_out_lap]
        self.lap_log.append(c.row)
        c.sc_seen = False
        c.pit_out_lap = False

        m = self.m
        order = self.running_order()
        idx = order.index(c)
        ahead = self._car_ahead(order, idx)
        behind = self._car_behind(order, idx)
        gap_ahead = self.gap_s(c, ahead) if ahead is not None else None
        gap_behind = self.gap_s(behind, c) if behind is not None else None
        in_dirty = gap_ahead is not None and gap_ahead < m["dirty_air_gap_s"]
        mode = MODES[c.mode]
        wear = c.d.wear_factor() * self.tyre_severity * mode["wear"] * (m["dirty_air_wear"] if in_dirty else 1.0)
        if c.ease > 0:
            wear *= 1 - m["manage_wear_saving"] * c.ease / m["manage_max_s"]
        c.tyre_age += 1
        c.tyre_wear += wear
        c.fuel = max(0.0, c.fuel - self.t.fuel_burn_kg_per_lap)
        c.energy = max(0.0, min(100.0, c.energy + mode["energy"]))

        if c.lap > self.leader_laps:
            self.leader_laps = c.lap
            self._leader_lap()

        if self.chequered:
            c.finished = True
            c.finish_t = now
            return

        self._plan_retirement(c)
        self._apply_commands(c)
        self._ai_pit(c)
        if c.pending_pit:
            self._pit(c)
        c.ease = self._ease(c, gap_ahead, gap_behind)
        lt = self._lap_target(c)
        if in_dirty and self.sc_laps_left == 0:
            lt += m["dirty_air_loss_s"] * (1 - self.gap_s(c, ahead))
        c.lap_target = lt
        if self.sc_laps_left > 0:
            c.sc_seen = True

    def _ease(self, c: CarState, gap_ahead, gap_behind) -> float:
        """Pace management: how much this car eases off next lap."""
        m = self.m
        if m["manage_max_s"] <= 0 or c.manual or self.sc_laps_left > 0 or c.pit_left > 0:
            return 0.0
        if gap_ahead is not None and gap_ahead < m["manage_gap_ahead_s"]:
            return 0.0          # someone to chase
        if gap_behind is None:
            target = m["manage_max_s"]
        else:
            surplus = gap_behind - m["manage_gap_behind_s"]
            if surplus <= 0:
                return 0.0      # under threat
            target = min(m["manage_max_s"], surplus * m["manage_gain"])
        return min(target, c.ease + m["manage_step_s"])

    def _plan_retirement(self, c: CarState):
        """Decide whether this car stops during the lap it is starting, and
        where: a crash (from driver mistakes, far likelier on lap 1) or a
        mechanical failure."""
        t = self.t
        c.retire_at, c.retire_kind = None, ""
        crash_p = c.d.error_prob_per_lap() * t.crash_share_of_errors
        if c.lap == 0:
            crash_p *= t.first_lap_crash_factor
        if self.sc_laps_left == 0 and self.rng.random() < crash_p:
            c.retire_kind = "crash"
        elif self.rng.random() < 1 - c.d.team.reliability ** (1 / t.laps):
            c.retire_kind = "mechanical"
        if c.retire_kind:
            c.retire_at = (c.lap + self.rng.random()) * t.length_m

    def _retire(self, c: CarState):
        t, kind, lap = self.t, c.retire_kind, c.lap + 1
        c.retire_at = None
        if kind == "crash" and self.sc_laps_left > 0:
            return                      # nobody crashes behind the safety car
        c.dnf = f"{kind}, lap {lap}"
        self.log(lap, f"{c.d.code} retires ({kind})")
        if kind == "crash":
            near = [o for o in self.cars if o is not c and not (o.dnf or o.finished) and o.pit_left <= 0
                    and abs(o.dist - c.dist) <= COLLISION_RANGE_M]
            if near and self.rng.random() < t.collision_prob:
                other = min(near, key=lambda o: abs(o.dist - c.dist))
                other.retire_at = None
                other.dnf = f"collision, lap {other.lap + 1}"
                self.log(lap, f"{other.d.code} retires (collision with {c.d.code})")
            p = t.sc_prob_after_crash * (t.first_lap_sc_factor if c.lap == 0 else 1.0)
        else:
            p = t.sc_prob_after_failure
        if self.rng.random() < p:
            self._start_sc(lap, "crash" if kind == "crash" else "stopped car")

    def _leader_lap(self):
        lap = self.leader_laps
        if lap >= self.t.laps:
            self.chequered = True
            self.log(lap, "Chequered flag")
            return
        if self.sc_laps_left > 0:
            self.sc_laps_left -= 1
            if self.sc_laps_left == 0:
                self.log(lap, "Safety car in, racing resumes")
                for car in self.cars:        # everyone is back at racing speed at once
                    if not (car.dnf or car.finished):
                        car.lap_target = self._lap_target(car)
        elif lap > 1 and self.rng.random() < self.t.sc_prob_per_lap:
            self._start_sc(lap, "incident")

    def _start_sc(self, lap, why):
        if self.sc_laps_left > 0 or self.chequered:
            return
        weights = self.m["sc_laps_weights"]
        self.sc_laps_left = int(self.rng.choices(list(weights), weights=list(weights.values()))[0])
        self.sc_count += 1
        for car in self.cars:
            car.sc_seen = True
            car.sc_called = False
        self.log(lap, f"Safety car ({why})")

    def _apply_commands(self, c):
        for cmd in self.commands:
            if cmd.code == c.d.code and cmd.lap == c.lap:
                if cmd.action == "pit":
                    c.pending_pit = cmd.arg
                    self.log(c.lap, f"[pit wall] {c.d.code}: box this lap for {cmd.arg}")
                elif cmd.action == "mode" and cmd.arg in MODES:
                    c.mode = cmd.arg
                    c.manual = True
                    self.log(c.lap, f"[pit wall] {c.d.code}: mode {cmd.arg}")

    def _ai_pit(self, c):
        if c.pending_pit or (c.d.player and any(k.code == c.d.code and k.action == "pit" for k in self.commands)):
            return
        laps_left = self.t.laps - c.lap
        nxt = c.plan[1 + c.stops] if len(c.plan) > 1 + c.stops else None
        if self.sc_laps_left > 0 and not c.sc_called:
            # A safety car makes a stop cheap: one call per car per safety car.
            c.sc_called = True
            call = c.tyres.safety_car_call(c.compound, c.tyre_age, c.lap, c.plan[1 + c.stops:], c.compounds_used)
            if call:
                comp, later = call
                c.plan = c.plan[:1 + c.stops] + [(c.lap, comp)] + later
                c.pending_pit = comp
                return
        if nxt and c.lap >= nxt[0]:
            c.pending_pit = nxt[1]
            return
        # tyre beyond the cliff and race not nearly over: react
        comp = self.w.compounds[c.compound]
        if c.tyre_wear > comp.cliff_lap + 3 and laps_left > 5:
            option = c.tyres.rest_of_race(laps_left, c.compounds_used)
            if option:
                _, now, later = option
                c.plan = c.plan[:1 + c.stops] + [(c.lap, now)] + [(c.lap + n, k) for n, k in later]
                c.pending_pit = now
            else:
                c.pending_pit = c.tyres.hardest
            return
        # two-compound rule
        if not nxt and len(c.compounds_used) < 2 and laps_left <= 3:
            c.pending_pit = "S"

    def _pit(self, c):
        m = self.m
        loss = self.t.pit_loss_s * (self.t.pit_loss_sc_factor if self.sc_laps_left > 0 else 1.0)
        base = m["pit_stationary_base_s"]
        stationary = base + (1 - c.d.team.pit_crew) * m["pit_crew_spread_s"] + abs(self.rng.gauss(0, m["pit_sigma_s"]))
        if self.rng.random() < m["pit_fumble_prob"]:
            stationary += m["pit_fumble_min_s"] + self.rng.expovariate(1.0 / m["pit_fumble_mean_s"])
            self.log(c.lap, f"{c.d.code} slow stop")
        if self.rng.random() < m["pit_holdup_prob"]:
            stationary += m["pit_holdup_min_s"] + self.rng.expovariate(1.0 / m["pit_holdup_mean_s"])
            self.log(c.lap, f"{c.d.code} held in the pits")
        c.pit_left = loss + stationary - base
        self.log(c.lap, f"{c.d.code} pits: {c.compound}({c.tyre_age}) -> {c.pending_pit}, {stationary:.1f}s stop")
        if c.row is not None:
            c.row[7] = True
        c.pit_out_lap = True
        c.compound = c.pending_pit
        c.compounds_used.add(c.compound)
        c.tyre_age = 0
        c.tyre_wear = 0.0
        c.stops += 1
        c.pending_pit = None

    # ---- output ------------------------------------------------------
    def log(self, lap, text):
        self.events.append((self.time, lap, text))

    def results(self):
        order = self.running_order()
        winner = order[0]
        out = []
        for pos, c in enumerate(order, 1):
            if c.dnf:
                gap = "DNF"
            elif c.lap < winner.lap:
                gap = f"+{winner.lap - c.lap} lap" + ("s" if winner.lap - c.lap > 1 else "")
            elif c is winner:
                gap = _fmt_time(c.finish_t)
            else:
                gap = f"+{c.finish_t - winner.finish_t:.3f}"
            best = min(c.lap_times[1:] or [math.inf])
            out.append({"pos": pos, "code": c.d.code, "team": c.d.team.name, "gap": gap,
                        "stops": c.stops, "best": best, "overtakes": c.overtakes,
                        "penalty_free_2cmp": len(c.compounds_used) >= 2 or bool(c.dnf)})
        return out


def _fmt_time(s):
    h, rem = divmod(s, 3600)
    m, sec = divmod(rem, 60)
    return f"{int(h)}:{int(m):02d}:{sec:06.3f}"
