"""Export the season data, with model defaults filled in, as the JSON the browser engine reads."""
from __future__ import annotations

import json
import sys
from dataclasses import asdict
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

from sim.models import MODES, load_world  # noqa: E402


# Options of the playable page that are not in the calibrated simulator:
# risk orders for the pit wall and tyre sets that differ from one another.
PLAY_RISK = {"fast_stop_gain_s": 0.8, "fast_stop_risk_factor": 4.0,
             "lunge_bonus": 0.18, "lunge_crash_prob": 0.02, "lunge_lockup_prob": 0.08}
# Weather. Fitted to the wet races among the 71 real ones (calibrate/play_metrics.py, web/check_play.py).
WEATHER = {
    "rain_chance": 0.13,       # chance that it rains during a race ("demo" on the start screen raises it)
    "start_wet": 0.3, "second_shower": 0.1, "false_alarm": 0.35,
    "dur_min_s": 500, "dur_max_s": 4000, "peak_min": 0.3, "peak_max": 0.85,
    "ramp_up_s": 500, "ramp_down_s": 200, "wet_tau_s": 300, "dry_s": 1200,
    # the strategists: how far ahead they look, how noisily they read the track, how much they differ,
    # how readily they commit, and the gain per lap they want before changing tyre type
    "look_ahead": 0.4, "read_sigma": 0.06, "call_sigma": 0.4, "call_prob": 0.35,
    "to_wet_s": 3.0, "to_dry_s": 2.5, "swap_wet_s": 3.0, "dry_rain_max": 0.25, "rain_tyre_dry_wear": 1.0,
    # seconds per lap lost against a dry track, by tyre and track wetness, and how much likelier mistakes are
    "curves": {"slick_k": 60, "slick_p": 1.4, "inter_min": 12.5, "inter_k": 14, "inter_mid": 0.5, "inter_p": 1.6,
               "wet_min": 14, "wet_k": 12, "wet_p": 1.5, "risk_slick": 4, "risk_inter": 1.2, "risk_wet": 1.5},
}
PLAY_WORLD = {
    "tyre_set_sigma": 0.12,
    # pit crews: stop errors depend on skill (pit_crew) and on how well the crew works together
    "crew_model": True,
    # weather: chance of rain in a race is set high so the demo shows it often (real dry-race share is far higher)
    "weather": WEATHER,
}
PLAY_COMPOUNDS = {      # rain tyres: intermediate and full wet
    "I": {"offset_s": 0.0, "deg_s_per_lap": 0.05, "cliff_lap": 45, "cliff_s_per_lap2": 0.03, "wet": True},
    "W": {"offset_s": 0.0, "deg_s_per_lap": 0.04, "cliff_lap": 50, "cliff_s_per_lap2": 0.03, "wet": True},
}
PLAY_COHESION = {"Vortex": 0.9, "Helix": 0.85, "Kestrel": 0.8, "Aurora": 0.6, "Meridian": 0.7, "Titan": 0.75,
                 "Nova": 0.65, "Orion": 0.7, "Falcon": 0.6, "Zenith": 0.55, "Cobalt": 0.5}


def world_json(data_path=ROOT / "data" / "demo_season.json", play: bool = False) -> dict:
    w = load_world(data_path)
    w.model = {**w.model, **PLAY_RISK, **(PLAY_WORLD if play else {})}
    teams = {}
    for name, t in w.teams.items():
        teams[name] = {k: v for k, v in asdict(t).items() if k != "name"}
    drivers = []
    for d in w.drivers:
        drivers.append({"code": d.code, "num": d.num, "team": d.team.name, "pace": d.pace,
                        "consistency": d.consistency, "tyre_mgmt": d.tyre_mgmt, "racecraft": d.racecraft,
                        "aggression": d.aggression, "player": d.player})
    compounds = {k: {f: v for f, v in asdict(c).items() if f != "code"} for k, c in w.compounds.items()}
    if play:
        compounds.update(PLAY_COMPOUNDS)
        for name, t in teams.items():
            t["crew_cohesion"] = PLAY_COHESION.get(name, 0.7)
    return {"track": asdict(w.track), "compounds": compounds, "teams": teams, "drivers": drivers,
            "model": w.model, "modes": MODES}


if __name__ == "__main__":
    json.dump(world_json(play="--play" in sys.argv), sys.stdout, ensure_ascii=False)
