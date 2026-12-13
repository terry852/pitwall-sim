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
PLAY_WORLD = {"tyre_set_sigma": 0.12}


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
    return {"track": asdict(w.track), "compounds": compounds, "teams": teams, "drivers": drivers,
            "model": w.model, "modes": MODES}


if __name__ == "__main__":
    json.dump(world_json(play="--play" in sys.argv), sys.stdout, ensure_ascii=False)
