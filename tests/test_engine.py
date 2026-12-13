"""Sanity checks: run with `python -m pytest -q` or `python tests/test_engine.py`."""
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from sim.engine import Command, Race  # noqa: E402
from sim.models import load_world, tyre_time_s  # noqa: E402

DATA = Path(__file__).resolve().parents[1] / "data" / "demo_season.json"


def test_tyre_wear_is_not_linear():
    w = load_world(DATA)
    m = w.compounds["M"]
    early = tyre_time_s(m, 10, 11) - tyre_time_s(m, 9, 10)
    late = tyre_time_s(m, 35, 36) - tyre_time_s(m, 34, 35)
    assert late > early * 2, "the cliff should make late-stint laps lose much more time"


def test_race_finishes_and_everyone_uses_two_compounds():
    race = Race(load_world(DATA), seed=5, dt=0.5)
    res = race.run()
    assert len(res) == 22
    assert all(r["penalty_free_2cmp"] for r in res)
    assert res[0]["gap"].count(":") == 2  # winner shows race time


def test_same_seed_same_result():
    a = Race(load_world(DATA), seed=11, dt=0.5).run()
    b = Race(load_world(DATA), seed=11, dt=0.5).run()
    assert [r["code"] for r in a] == [r["code"] for r in b]


def test_manager_pit_command_is_obeyed():
    race = Race(load_world(DATA), seed=2, dt=0.5, commands=[Command("CHE", 12, "pit", "H")])
    race.run()
    assert any("CHE pits" in t and lap == 12 for _, lap, t in race.events)


def test_passes_really_change_the_order():
    race = Race(load_world(DATA), seed=4, dt=0.5)
    race.run()
    passes = [t for _, _, t in race.events if " passes " in t]
    assert passes, "a race without a single pass means overtaking is broken"
    # grid order and finishing order must differ among cars that never retired
    grid = [c.d.code for c in sorted(race.cars, key=lambda c: c.grid) if not c.dnf]
    finish = [c.d.code for c in race.running_order() if not c.dnf]
    assert grid != finish


def test_safety_car_bunches_the_field():
    for seed in range(40):
        race = Race(load_world(DATA), seed=seed, dt=0.5)
        spread_at_restart = None
        while not race.step():
            if race.sc_laps_left == 1 and race.leader_laps > 8:
                run = [c for c in race.running_order() if not (c.dnf or c.finished) and c.pit_left <= 0]
                if len(run) >= 10:
                    spread_at_restart = run[0].dist - run[9].dist
        if spread_at_restart is not None:
            assert spread_at_restart < 1500, "the top ten should be queued up behind the safety car"
            return
    raise AssertionError("no mid-race safety car in 40 races")


def test_lap_times_do_not_depend_on_time_step():
    # exact line-crossing times: a lap is not rounded to the tick
    race = Race(load_world(DATA), seed=3, dt=0.5)
    race.run()
    times = [row[3] for row in race.lap_log]
    assert any(abs(t * 2 - round(t * 2)) > 0.01 for t in times)


def test_plans_are_legal():
    from sim.strategy import Tyres
    import random
    w = load_world(DATA)
    for severity in (0.6, 1.0, 1.6):
        plan = Tyres(w.track, w.compounds, severity, w.model).plan(random.Random(1))
        used = {plan[0]} | {c for _, c in plan[1:]}
        assert len(used) >= 2, "two different compounds are required"
        laps = [lap for lap, _ in plan[1:]]
        assert laps == sorted(laps) and laps[-1] < w.track.laps


if __name__ == "__main__":
    for name, fn in list(globals().items()):
        if name.startswith("test_"):
            fn()
            print("ok", name)
