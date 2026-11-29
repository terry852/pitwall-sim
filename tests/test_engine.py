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


if __name__ == "__main__":
    for name, fn in list(globals().items()):
        if name.startswith("test_"):
            fn()
            print("ok", name)
