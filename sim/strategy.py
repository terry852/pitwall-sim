"""AI race strategy. Uses only information a real pit wall would have:
its own tyres and the race state, never other cars' hidden values."""
from __future__ import annotations

import random

from .models import Compound, Track


def stint_length(c: Compound, wear_per_lap: float, laps_left: int) -> int:
    """Laps before the cliff, minus a margin."""
    return max(8, min(laps_left, int(c.cliff_lap / max(wear_per_lap, 0.3)) - 2))


def plan_race(track: Track, compounds: dict, wear_per_lap: float, rng: random.Random) -> list:
    """Return a list of (pit_lap, next_compound). Candidates are scored by a
    rough total-time estimate, then one is picked with a little noise so
    the field doesn't all run the same plan."""
    laps = track.laps
    candidates = []
    for start in ("S", "M"):
        for second in ("M", "H"):
            if second == start:
                continue
            first_len = stint_length(compounds[start], wear_per_lap, laps)
            if laps - first_len <= stint_length(compounds[second], wear_per_lap, laps):
                candidates.append(((start, second), [first_len]))
            third_len = stint_length(compounds["M"], wear_per_lap, laps)
            if first_len + third_len < laps:
                mid = first_len + (laps - first_len) // 2
                candidates.append(((start, second, "M"), [first_len, mid]))
    scored = []
    for compounds_seq, stops in candidates:
        est = _estimate(track, compounds, compounds_seq, stops, wear_per_lap)
        scored.append((est + rng.gauss(0, 2.5), compounds_seq, stops))
    scored.sort(key=lambda s: s[0])
    _, seq, stops = scored[0]
    plan = []
    for i, lap in enumerate(stops):
        plan.append((max(5, lap + rng.randint(-3, 2)), seq[i + 1]))
    return [seq[0]] + plan


def _estimate(track, compounds, seq, stops, wear):
    from .models import tyre_time_s

    total, lap, edges = 0.0, 0, stops + [track.laps]
    for i, end in enumerate(edges):
        c = compounds[seq[i]]
        for age in range(end - lap):
            total += tyre_time_s(c, age, age * wear)
        lap = end
    return total + track.pit_loss_s * len(stops)


def should_pit_under_sc(lap: int, plan: list, stops_done: int, laps_total: int) -> bool:
    """Cheap stop under a safety car if the next planned stop is near."""
    pending = plan[1 + stops_done:] if len(plan) > 1 + stops_done else []
    if not pending:
        return False
    next_lap, _ = pending[0]
    return next_lap - 10 <= lap <= next_lap + 5 and laps_total - lap > 6
