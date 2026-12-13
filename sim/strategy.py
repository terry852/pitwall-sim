"""AI race strategy. Uses only information a real pit wall would have:
its own tyres and the race state, never other cars' hidden values."""
from __future__ import annotations

import itertools
import random

from .models import MODEL_DEFAULTS, Compound, Track, tyre_time_s


def stint_length(c: Compound, wear_per_lap: float, laps_left: int, margin: int = 2) -> int:
    """Laps this compound can do before the cliff, minus a margin."""
    return max(8, min(laps_left, int(c.cliff_lap / max(wear_per_lap, 0.3)) - margin))


class Tyres:
    """What one car's strategist knows about its tyres: how long each
    compound lasts on this car and what a stint of any length costs."""

    def __init__(self, track: Track, compounds: dict, wear_per_lap: float, m: dict = MODEL_DEFAULTS):
        self.N = track.laps
        self.pit = track.pit_loss_s
        self.m = m
        self.names = list(compounds)
        self.life = {k: stint_length(c, wear_per_lap, self.N, m["stint_margin_laps"]) for k, c in compounds.items()}
        self.hardest = max(self.names, key=lambda k: compounds[k].cliff_lap)
        # cost[k][n] = tyre time summed over the first n laps of a stint (table runs past race length
        # so a worn set can be costed too)
        self.cost = {}
        for k, c in compounds.items():
            table, total = [0.0], 0.0
            for age in range(2 * self.N + 2):
                total += tyre_time_s(c, age, age * wear_per_lap, m)
                table.append(total)
            self.cost[k] = table

    # -- before the race ------------------------------------------------
    def _split(self, seq) -> list | None:
        """Share the race between the stints in proportion to tyre life."""
        lives = [self.life[k] for k in seq]
        total = sum(lives)
        if total < self.N:
            return None
        laps = [max(1, min(n, round(self.N * n / total))) for n in lives[:-1]]
        last = self.N - sum(laps)
        if last < 1 or last > lives[-1]:
            return None
        return laps + [last]

    def plan(self, rng: random.Random) -> list:
        """Return [start_compound, (pit_lap, next_compound), ...].

        Every legal plan with one, two or three stops (at least two
        different compounds, no stint longer than the tyre's life) is
        costed, a little noise is added so the field does not all pick the
        same plan, and the cheapest wins.
        """
        N, life, cost, m = self.N, self.life, self.cost, self.m
        start_cost = m["plan_start_cost_s"]
        stop_cost = self.pit + m["plan_stop_cost_s"]
        plans = []  # (estimated time, compounds, stop laps)
        for a, b in itertools.permutations(self.names, 2):
            if life[a] + life[b] < N:
                continue
            lo, hi = max(1, N - life[b]), min(N - 1, life[a])
            for stop in sorted({lo, (lo + hi) // 2, hi}):   # early, middle or late stop
                t = cost[a][stop] + cost[b][N - stop] + stop_cost + start_cost.get(a, 0.0)
                plans.append((t, (a, b), [stop]))
        for stints in (3, 4):
            for seq in itertools.product(self.names, repeat=stints):
                if len(set(seq)) < 2:
                    continue
                laps = self._split(seq)
                if laps is None:
                    continue
                t = (sum(cost[k][n] for k, n in zip(seq, laps)) + (stints - 1) * stop_cost
                     + start_cost.get(seq[0], 0.0))
                plans.append((t, seq, list(itertools.accumulate(laps[:-1]))))
        if not plans:  # tyres too fragile even for three stops: four even stints
            other = next(k for k in self.names if k != self.hardest)
            plans.append((0.0, (other,) + (self.hardest,) * 4, [N * i // 5 for i in range(1, 5)]))
        _, seq, stops = min(plans, key=lambda p: p[0] + rng.gauss(0, m["plan_noise_s"]))
        plan = [seq[0]]
        for i, lap in enumerate(stops):
            plan.append((max(3, lap + rng.randint(-2, 2)), seq[i + 1]))
        return plan

    # -- during the race ------------------------------------------------
    def rest_of_race(self, laps_left: int, used: set):
        """Cheapest way to finish from here on fresh tyres fitted now.

        Returns (cost, compound_now, [(laps_from_now, compound), ...]) with
        at most one more stop, or None if nothing legal fits.
        """
        life, cost = self.life, self.cost
        best = None
        for a in self.names:
            if life[a] >= laps_left and len(used | {a}) >= 2:
                t = cost[a][laps_left]
                if best is None or t < best[0]:
                    best = (t, a, [])
        for a in self.names:
            for b in self.names:
                if life[a] + life[b] < laps_left or len(used | {a, b}) < 2:
                    continue
                n1 = max(1, min(life[a], round(laps_left * life[a] / (life[a] + life[b]))))
                n2 = laps_left - n1
                if n2 < 1 or n2 > life[b]:
                    continue
                t = cost[a][n1] + cost[b][n2] + self.pit
                if best is None or t < best[0]:
                    best = (t, a, [(n1, b)])
        return best

    def stay_out(self, compound: str, age: int, lap: int, planned: list) -> float:
        """Cost of carrying on with the current plan from this lap."""
        cost, total, start, comp = self.cost, 0.0, lap, compound
        table_max = 2 * self.N + 1
        for stop_lap, nxt in planned:
            n = max(0, stop_lap - start)
            total += cost[comp][min(age + n, table_max)] - cost[comp][min(age, table_max)] + self.pit
            start, comp, age = max(stop_lap, start), nxt, 0
        n = max(0, self.N - start)
        return total + cost[comp][min(age + n, table_max)] - cost[comp][min(age, table_max)]

    def safety_car_call(self, compound: str, age: int, lap: int, planned: list, used: set):
        """Under a safety car a stop is cheap. Return (compound, new future
        stops as (lap, compound)) if stopping now beats staying out, counting
        what the lost places are judged to be worth; else None."""
        laps_left = self.N - lap
        if laps_left < self.m["sc_stop_min_laps_left"]:
            return None
        option = self.rest_of_race(laps_left, used)
        if option is None:
            return None
        t_pit, now, later = option
        if t_pit + self.m["sc_stop_cost_s"] >= self.stay_out(compound, age, lap, planned):
            return None
        return now, [(lap + n, comp) for n, comp in later]


def plan_race(track: Track, compounds: dict, wear_per_lap: float, rng: random.Random,
              m: dict = MODEL_DEFAULTS) -> list:
    """Pre-race plan for one car (kept for callers that do not need the Tyres object)."""
    return Tyres(track, compounds, wear_per_lap, m).plan(rng)
