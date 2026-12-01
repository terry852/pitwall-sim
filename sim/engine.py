"""Tick-based race engine.

The race advances in small time steps (dt seconds). Each step moves every
car along the track, so the race can be paused, sped up, or given new
orders at any moment (design doc: 'tick-based simulation'). The same
engine runs headless and fast (large dt) for calibration and balance runs.
"""
from __future__ import annotations

import math
import random
from dataclasses import dataclass, field

from . import strategy
from .models import MODES, Driver, World, tyre_time_s

FOLLOW_GAP_M = 10.0      # how close a car can sit when it can't get past
SC_GAP_M = 15.0          # queue spacing behind the safety car
DIRTY_AIR_GAP_S = 1.0    # within this gap the follower loses downforce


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
    dirty_air_laps: float = 0.0
    dnf: str | None = None
    finished: bool = False
    finish_t: float = 0.0
    overtakes: int = 0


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
        self.rng = random.Random(seed)
        self.dt = dt
        self.time = 0.0
        self.cars: list[CarState] = []
        self.events: list[tuple[float, int, str]] = []
        self.sc_laps_left = 0
        self.sc_count = 0
        self.leader_laps = 0
        self.chequered = False
        self.attempts: set = set()
        self.commands = sorted(commands or [], key=lambda c: c.lap)
        self._grid()

    # ---- setup -------------------------------------------------------
    def _expected_pace(self, d: Driver) -> float:
        return self.t.base_lap_s + d.team.car_delta_s(self.t) + d.pace_delta_s()

    def _grid(self):
        quali = []
        for d in self.w.drivers:
            q = self._expected_pace(d) + self.rng.gauss(0, d.lap_sigma_s() * 0.8)
            quali.append((q, d))
        quali.sort(key=lambda x: x[0])
        for pos, (_, d) in enumerate(quali):
            c = CarState(d=d, dist=-pos * 8.0, fuel=self.t.fuel_start_kg)
            wear = d.wear_factor() * self.t.tyre_severity
            c.plan = strategy.plan_race(self.t, self.w.compounds, wear, self.rng)
            c.compound = c.plan[0]
            c.compounds_used.add(c.compound)
            c.lap_target = self._lap_target(c)
            self.cars.append(c)
        self.log(0, "Grid: " + " ".join(c.d.code for c in self.cars))

    # ---- pace --------------------------------------------------------
    def _lap_target(self, c: CarState) -> float:
        if self.sc_laps_left > 0:
            c.clean_target = self.t.base_lap_s * 1.35
            return c.clean_target
        mode = MODES[c.mode]
        pace_bonus = mode["pace_s"] if (c.energy > 3 or mode["pace_s"] > 0) else +0.1
        clean = (self.t.base_lap_s
                 + c.d.team.car_delta_s(self.t)
                 + c.d.pace_delta_s()
                 + tyre_time_s(self.w.compounds[c.compound], c.tyre_age, c.tyre_wear)
                 + c.fuel * self.t.fuel_effect_s_per_kg
                 + pace_bonus)
        c.clean_target = clean  # underlying pace, used for overtaking odds
        lt = clean + self.rng.gauss(0, c.d.lap_sigma_s())
        if self.rng.random() < c.d.error_prob_per_lap():
            loss = self.rng.uniform(0.8, 4.0)
            lt += loss
            self.log(c.lap + 1, f"{c.d.code} mistake, loses {loss:.1f}s")
        if c.lap == 0:
            lt += 4.0  # standing start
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
        for i, c in enumerate(order):
            if c.dnf or c.finished:
                continue
            if c.pit_left > 0:
                c.pit_left -= self.dt
                continue
            new = c.dist + L / c.lap_target * self.dt
            ahead = self._car_ahead(order, i)
            if ahead is not None:
                new = self._interact(c, ahead, new)
            c.dist = new
            if c.dist >= (c.lap + 1) * L:
                self._lap_done(c)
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

    def gap_s(self, behind: CarState, ahead: CarState) -> float:
        return (ahead.dist - behind.dist) / (self.t.length_m / behind.lap_target)

    def _interact(self, c, ahead, new):
        if self.sc_laps_left > 0:
            return min(new, ahead.dist - SC_GAP_M)
        if new < ahead.dist - FOLLOW_GAP_M:
            return new
        key = (c.d.code, ahead.d.code, c.lap)
        if key in self.attempts:
            return ahead.dist - FOLLOW_GAP_M
        self.attempts.add(key)
        # Overtaking needs a real pace advantage: dirty air means a car
        # roughly 0.3-1.0 s/lap quicker (track dependent) still gets stuck.
        adv = ahead.clean_target - c.clean_target
        threshold = 0.3 + self.t.overtake_difficulty * 0.8
        p = (0.04 + max(0.0, adv - threshold) * 0.6 + 0.04 * self.t.drs_zones
             + (c.d.racecraft - ahead.d.racecraft) / 100 * 0.5)
        p = max(0.01, min(0.9, p))
        if self.rng.random() < p:
            c.overtakes += 1
            self.log(c.lap + 1, f"{c.d.code} passes {ahead.d.code}")
            return new
        return ahead.dist - FOLLOW_GAP_M

    # ---- lap events --------------------------------------------------
    def _lap_done(self, c: CarState):
        lap_time = self.time - c.lap_start_t
        c.lap_times.append(lap_time)
        c.lap += 1
        c.lap_start_t = self.time

        order = self.running_order()
        idx = order.index(c)
        ahead = self._car_ahead(order, idx)
        in_dirty = ahead is not None and self.gap_s(c, ahead) < DIRTY_AIR_GAP_S
        mode = MODES[c.mode]
        wear = c.d.wear_factor() * self.t.tyre_severity * mode["wear"] * (1.12 if in_dirty else 1.0)
        c.tyre_age += 1
        c.tyre_wear += wear
        c.fuel = max(0.0, c.fuel - self.t.fuel_burn_kg_per_lap)
        c.energy = max(0.0, min(100.0, c.energy + mode["energy"]))

        if c.lap > self.leader_laps:
            self.leader_laps = c.lap
            self._leader_lap()

        if self.chequered:
            c.finished = True
            c.finish_t = self.time
            return

        if self._retires(c):
            return

        self._apply_commands(c)
        self._ai_pit(c)
        if c.pending_pit:
            self._pit(c)
        lt = self._lap_target(c)
        if in_dirty and self.sc_laps_left == 0:
            lt += 0.3 * (1 - self.gap_s(c, ahead))
        c.lap_target = lt

    def _retires(self, c: CarState) -> bool:
        """Crash (from driver mistakes, worse on lap 1) or mechanical failure."""
        t = self.t
        crash_p = c.d.error_prob_per_lap() * t.crash_share_of_errors
        if c.lap == 1:
            crash_p *= t.first_lap_crash_factor
        if self.sc_laps_left == 0 and self.rng.random() < crash_p:
            c.dnf = f"crash, lap {c.lap}"
            self.log(c.lap, f"{c.d.code} retires (crash)")
            if self.rng.random() < t.sc_prob_after_crash:
                self._start_sc(c.lap, "crash")
            return True
        if self.rng.random() < 1 - c.d.team.reliability ** (1 / t.laps):
            c.dnf = f"mechanical, lap {c.lap}"
            self.log(c.lap, f"{c.d.code} retires (mechanical)")
            if self.rng.random() < t.sc_prob_after_failure:
                self._start_sc(c.lap, "stopped car")
            return True
        return False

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
        elif lap > 1 and self.rng.random() < self.t.sc_prob_per_lap:
            self._start_sc(lap, "incident")

    def _start_sc(self, lap, why):
        if self.sc_laps_left > 0 or self.chequered:
            return
        self.sc_laps_left = self.rng.randint(3, 5)
        self.sc_count += 1
        self.log(lap, f"Safety car ({why})")

    def _apply_commands(self, c):
        for cmd in self.commands:
            if cmd.code == c.d.code and cmd.lap == c.lap:
                if cmd.action == "pit":
                    c.pending_pit = cmd.arg
                    self.log(c.lap, f"[pit wall] {c.d.code}: box this lap for {cmd.arg}")
                elif cmd.action == "mode" and cmd.arg in MODES:
                    c.mode = cmd.arg
                    self.log(c.lap, f"[pit wall] {c.d.code}: mode {cmd.arg}")

    def _ai_pit(self, c):
        if c.pending_pit or (c.d.player and any(k.code == c.d.code and k.action == "pit" for k in self.commands)):
            return
        laps_left = self.t.laps - c.lap
        nxt = c.plan[1 + c.stops] if len(c.plan) > 1 + c.stops else None
        if self.sc_laps_left > 0 and strategy.should_pit_under_sc(c.lap, c.plan, c.stops, self.t.laps):
            c.pending_pit = nxt[1]
            return
        if nxt and c.lap >= nxt[0]:
            c.pending_pit = nxt[1]
            return
        # tyre beyond the cliff and race not nearly over: react
        comp = self.w.compounds[c.compound]
        if c.tyre_wear > comp.cliff_lap + 3 and laps_left > 5:
            c.pending_pit = "H" if laps_left > 22 else "M" if laps_left > 12 else "S"
            return
        # two-compound rule
        if not nxt and len(c.compounds_used) < 2 and laps_left <= 3:
            c.pending_pit = "S"

    def _pit(self, c):
        loss = self.t.pit_loss_s * (self.t.pit_loss_sc_factor if self.sc_laps_left > 0 else 1.0)
        stationary = 2.3 + (1 - c.d.team.pit_crew) * 4 + abs(self.rng.gauss(0, 0.3))
        if self.rng.random() < 0.03:
            stationary += self.rng.uniform(2, 8)
            self.log(c.lap, f"{c.d.code} slow stop")
        c.pit_left = loss + stationary - 2.3
        self.log(c.lap, f"{c.d.code} pits: {c.compound}({c.tyre_age}) -> {c.pending_pit}, {stationary:.1f}s stop")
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
