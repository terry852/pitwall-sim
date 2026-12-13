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
# Driver "sixth sense" (0-100): how well he reads what only he can feel from the seat - this set of
# tyres, the first drops of rain, the state of the car ahead. A design value; no real data measures it.
PLAY_SENSE = {"CHE": 88, "FEL": 62}
# Chief engineer's ability (0-100): how close his suggested set-up is to the best, and how
# reliable his worries about the player's changes are. 72 is a typical team. A design value.
PLAY_CHIEF_ENGINEER = {"Aurora": 72}
PLAY_COHESION = {"Vortex": 0.9, "Helix": 0.85, "Kestrel": 0.8, "Aurora": 0.6, "Meridian": 0.7, "Titan": 0.75,
                 "Nova": 0.65, "Orion": 0.7, "Falcon": 0.6, "Zenith": 0.55, "Cobalt": 0.5}


# The season's circuits (all fictional). Each is described by what it asks of a
# car and how it races; the rest is worked out from the reference track.
# weights: low-speed corners, high-speed corners, straights, traction.
TRACKS = [
    {"id": "harbour", "name": "港灣街道賽", "length_m": 4600, "base_lap_s": 88.0, "weights": [0.50, 0.15, 0.15, 0.20],
     "overtake_difficulty": 0.80, "drs_zones": 1, "pit_loss_s": 18.5, "tyre_severity": 0.76, "sc_factor": 2.0, "rain_chance": 0.15,
     "note": "窄身街道賽：慢彎多，超車好難，撞欄就出安全車。排位同入站時機最緊要。",
     "path": "M150 90 H560 L600 110 L600 170 L680 190 L690 260 L600 280 L590 340 L500 350 L480 410 L150 410 L80 350 V150 L120 90 Z"},
    {"id": "highland", "name": "高原高速賽道", "length_m": 5800, "base_lap_s": 82.0, "weights": [0.15, 0.30, 0.45, 0.10],
     "overtake_difficulty": 0.25, "drs_zones": 3, "pit_loss_s": 23.5, "tyre_severity": 0.80, "sc_factor": 0.8, "rain_chance": 0.10,
     "note": "長直路高速賽道：直路速度決定一切，超車容易，入站蝕得多。",
     "path": "M150 90 H600 L690 150 L700 300 L640 390 L500 420 H160 L80 340 V150 L120 90 Z"},
    {"id": "demo", "name": "示範大獎賽", "reference": True, "rain_chance": 0.13,
     "note": "各方面平均嘅賽道，模擬器就係喺呢條賽道校準。",
     "path": "M150 90 H560 L650 130 L680 210 L620 260 L470 250 L400 300 L420 370 L340 410 H150 L80 350 V150 L120 90 Z"},
    {"id": "desert", "name": "沙漠賽道", "length_m": 5400, "base_lap_s": 92.0, "weights": [0.30, 0.25, 0.25, 0.20],
     "overtake_difficulty": 0.35, "drs_zones": 2, "pit_loss_s": 21.0, "tyre_severity": 1.22, "sc_factor": 0.7, "rain_chance": 0.02,
     "note": "又熱又粗糙：輪胎蝕得好快，多數要兩停甚至三停。幾乎唔會落雨。",
     "path": "M150 90 H520 L600 140 L560 200 L660 240 L700 330 L620 400 L460 360 L400 420 H150 L80 350 V150 L120 90 Z"},
    {"id": "forest", "name": "森林賽道", "length_m": 6000, "base_lap_s": 103.0, "weights": [0.20, 0.50, 0.20, 0.10],
     "overtake_difficulty": 0.55, "drs_zones": 2, "pit_loss_s": 20.0, "tyre_severity": 1.02, "sc_factor": 1.0, "rain_chance": 0.30,
     "note": "又長又快嘅高速彎：考下壓力，天氣多變，成日落雨。",
     "path": "M150 90 H560 L660 110 L700 190 L640 250 L700 320 L660 400 L520 410 L440 340 L400 400 L300 420 H150 L80 350 V150 L120 90 Z"},
    {"id": "coast", "name": "海岸賽道", "length_m": 4300, "base_lap_s": 72.0, "weights": [0.35, 0.20, 0.20, 0.25],
     "overtake_difficulty": 0.50, "drs_zones": 2, "pit_loss_s": 17.5, "tyre_severity": 0.90, "sc_factor": 1.2, "rain_chance": 0.20,
     "note": "短圈賽道：圈數多，車陣密，出彎牽引好重要。入站蝕得少，策略變化多。",
     "path": "M150 90 H500 L560 130 L640 120 L690 180 L650 260 L560 250 L520 330 L420 330 L390 400 L150 410 L80 350 V150 L120 90 Z"},
]
RACE_DISTANCE_M = 305000
# With circuits that really differ, less of the race-to-race variety has to come from dice
# (values found with web/check_season.py against the real seasons).
SEASON_MODEL = {"race_tyre_sigma": 0.19, "team_race_sigma_s": 0.25}


# Set-up model: how bumpy each circuit is and how hot it usually gets (design values)
TRACK_SETUP = {"harbour": (0.90, 0.50), "highland": (0.20, 0.40), "demo": (0.40, 0.50),
               "desert": (0.30, 0.95), "forest": (0.35, 0.30), "coast": (0.60, 0.60)}


def season_tracks(ref: dict) -> list:
    out = []
    for spec in TRACKS:
        t = dict(ref)
        t.update({"id": spec["id"], "name": spec["name"], "note": spec["note"], "path": spec["path"], "rain_chance": spec["rain_chance"]})
        t["bumps"], t["heat"] = TRACK_SETUP[spec["id"]]
        if not spec.get("reference"):
            laps = round(RACE_DISTANCE_M / spec["length_m"])
            d = spec["length_m"] / ref["length_m"]
            t.update({
                "length_m": spec["length_m"], "laps": laps, "base_lap_s": spec["base_lap_s"],
                "weights": dict(zip(("low_speed", "high_speed", "straight", "traction"), spec["weights"])),
                "overtake_difficulty": spec["overtake_difficulty"], "drs_zones": spec["drs_zones"],
                "pit_loss_s": spec["pit_loss_s"], "tyre_severity": spec["tyre_severity"],
                "sc_prob_per_lap": ref["sc_prob_per_lap"] * d * spec["sc_factor"],
                "sc_prob_after_crash": min(0.9, ref["sc_prob_after_crash"] * spec["sc_factor"] ** 0.5),
                "fuel_burn_kg_per_lap": ref["fuel_burn_kg_per_lap"] * ref["laps"] / laps,
            })
        out.append(t)
    return out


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
                        "aggression": d.aggression, "player": d.player,
                        **({"sense": PLAY_SENSE.get(d.code, 70)} if play else {})})
    compounds = {k: {f: v for f, v in asdict(c).items() if f != "code"} for k, c in w.compounds.items()}
    if play:
        compounds.update(PLAY_COMPOUNDS)
        for name, t in teams.items():
            t["crew_cohesion"] = PLAY_COHESION.get(name, 0.7)
            t["chief_engineer"] = PLAY_CHIEF_ENGINEER.get(name, 72)
    track = asdict(w.track)
    out = {"track": track, "compounds": compounds, "teams": teams, "drivers": drivers, "model": w.model, "modes": MODES}
    if play:
        w.model.update({"ref_lap_s": track["base_lap_s"], "ref_length_m": track["length_m"]})
        out["tracks"] = season_tracks(track)
        out["season_model"] = SEASON_MODEL
    return out


if __name__ == "__main__":
    json.dump(world_json(play="--play" in sys.argv), sys.stdout, ensure_ascii=False)
