"""Measurements for the parts the playable page adds to the simulator:
rain and rain tyres, pit-stop errors by crew, and how much one set of tyres
differs from the next. Same idea as metrics.py: one piece of code measures
real races and simulated ones.

    python calibrate/play_metrics.py --real ../real-race-data        # -> targets.json "play"
    python web/check_play.py                                           # real vs the playable page
"""
from __future__ import annotations

import argparse
import json
import sys
from collections import defaultdict
from pathlib import Path

import numpy as np

ROOT = Path(__file__).resolve().parents[1]
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

from calibrate import metrics  # noqa: E402
from calibrate.racedata import load_real_seasons  # noqa: E402

SLICK, RAIN = ("S", "M", "H"), ("I", "W")
med = lambda x: float(np.median(x)) if len(x) else float("nan")
q = lambda x, p: float(np.percentile(x, p)) if len(x) else float("nan")


def _plain(r):
    """Laps that can be compared: green, timed, not in or out of the pits, not lap 1."""
    return r.green & np.isfinite(r.time) & ~r.pit_in & ~r.pit_out & (r.lap > 1)


def weather(races) -> dict:
    wet = [r for r in races if not r.is_dry]
    out = {"races": len(races), "wet_race_share": len(wet) / max(1, len(races)),
           "rain_tyre_seen_share": float(np.mean([bool(np.isin(r.comp, RAIN).any()) for r in races]))}
    inter, full, before_wet, last_rain, first_slick, spread, stops, ret, starts, sc, changes = [], [], [], [], [], [], [], 0, 0, 0, []
    for r in wet:
        ok = _plain(r)
        slick = ok & np.isin(r.comp, SLICK)
        if r.sc.any():
            sc += 1
        ret += sum(v["retired"] for v in r.results.values())
        starts += sum(v["started"] for v in r.results.values())
        stop = metrics.tyre_stops(r)
        fin = [d for d, v in r.results.items() if v["classified"]]
        if fin:
            stops.append(np.mean([stop[r.drv == d].sum() for d in fin]))
        # dry reference: the quicker half of slick laps in this race (slick laps in a wet race are often on a damp track)
        if slick.sum() < 40:
            continue
        ref = float(np.percentile(r.time[slick], 25))
        if (ok & (r.comp == "I")).sum() >= 20:
            inter.append(med(r.time[ok & (r.comp == "I")]) / ref)
        if (ok & (r.comp == "W")).sum() >= 20:
            full.append(med(r.time[ok & (r.comp == "W")]) / ref)
        first_wet = []
        for d in np.unique(r.drv):
            idx = np.where(r.drv == d)[0]
            idx = idx[np.argsort(r.lap[idx])]
            comp, t, lap = r.comp[idx], r.time[idx], r.lap[idx]
            good = ok[idx]
            n_change = 0
            for i in range(1, len(idx)):
                a, b = comp[i - 1], comp[i]
                if a in SLICK and b in RAIN:
                    n_change += 1
                    if not first_wet or True:
                        first_wet.append(lap[i]) if n_change == 1 else None
                    pre = [t[j] for j in range(max(0, i - 3), i - 1) if good[j]]      # the laps before the in-lap
                    before_wet += [x / ref for x in pre]
                if a in RAIN and b in SLICK:
                    n_change += 1
                    pre = [t[j] for j in range(max(0, i - 3), i - 1) if good[j]]
                    last_rain += [x / ref for x in pre]
                    post = [t[j] for j in range(i + 1, min(len(idx), i + 3)) if good[j]]
                    first_slick += [x / ref for x in post]
            changes.append(n_change)
        if len(first_wet) >= 8:
            spread.append(q(first_wet, 80) - q(first_wet, 20))
    out.update({
        "wet_races": len(wet),
        "inter_lap_vs_dry": med(inter), "wet_lap_vs_dry": med(full),
        "slick_lap_before_going_to_rain_tyres": med(before_wet),
        "rain_tyre_lap_before_going_to_slicks": med(last_rain),
        "first_slick_laps_after_rain_tyres": med(first_slick),
        "laps_for_field_to_switch_p20_p80": med(spread),
        "weather_tyre_changes_per_car": float(np.mean(changes)) if changes else float("nan"),
        "stops_per_finisher_wet": float(np.mean(stops)) if stops else float("nan"),
        "retirements_per_start_wet": ret / max(1, starts),
        "wet_races_with_safety_car": sc / max(1, len(wet)),
    })
    return out


def pit_errors(races) -> dict:
    """How often a stop goes wrong, and how much crews differ. Each stop's
    loss (in-lap + out-lap against two normal laps) is compared with the
    usual loss in that race."""
    excess, by_team = [], defaultdict(list)
    for r in races:
        if not r.is_dry or r.has_red:
            continue
        base = metrics._clean_laps(r)
        if base.sum() < 100:
            continue
        stop = metrics.tyre_stops(r)
        here = []
        for d in np.unique(r.drv):
            idx = np.where(r.drv == d)[0]
            idx = idx[np.argsort(r.lap[idx])]
            norm = np.median(r.time[idx][base[idx]]) if base[idx].sum() >= 5 else np.nan
            for a, b in zip(idx[:-1], idx[1:]):
                if (stop[a] and r.pit_out[b] and r.lap[b] == r.lap[a] + 1 and r.green[a] and r.green[b]
                        and np.isfinite(r.time[a]) and np.isfinite(r.time[b]) and np.isfinite(norm)):
                    here.append((r.time[a] + r.time[b] - 2 * norm, r.team[a]))
        if len(here) < 8:
            continue
        m = np.median([x[0] for x in here])
        for loss, team in here:
            excess.append(loss - m)
            by_team[(r.season, team)].append(loss - m)
    e = np.array(excess)
    team_med = [np.median(v) for v in by_team.values() if len(v) >= 12]
    team_slow = [np.mean(np.array(v) > 2.5) for v in by_team.values() if len(v) >= 12]
    return {"stops": int(len(e)), "share_over_2_5s": float(np.mean(e > 2.5)), "share_over_5s": float(np.mean(e > 5)),
            "share_over_10s": float(np.mean(e > 10)), "core_sd_s": float(1.4826 * np.median(np.abs(e - np.median(e)))),
            "slow_stop_mean_extra_s": float(np.mean(e[e > 2.5])) if (e > 2.5).any() else float("nan"),
            "team_median_spread_s": float(np.std(team_med)), "team_slow_share_min": float(np.min(team_slow)),
            "team_slow_share_max": float(np.max(team_slow))}


def stint_spread(races) -> dict:
    """How much the wear rate differs from one stint to the next on the same
    compound in the same race (car, driver and tyre-set differences plus noise)."""
    rel = []
    for r in races:
        if not r.is_dry or r.has_red:
            continue
        base = metrics._clean_laps(r)
        slopes = defaultdict(list)
        for d in np.unique(r.drv):
            m = (r.drv == d) & base
            for st in np.unique(r.stint[m]):
                k = m & (r.stint == st)
                if k.sum() >= 12 and len(set(r.comp[k])) == 1:
                    x, y = r.life[k], r.time[k]
                    if np.ptp(x) >= 10:
                        slopes[r.comp[k][0]].append(np.polyfit(x, y, 1)[0])
        for c, v in slopes.items():
            if len(v) >= 6:
                rel.append(float(np.std(v)))
    return {"groups": len(rel), "stint_slope_sd_s_per_lap": med(rel)}


def measure(by_season) -> dict:
    races = [r for rs in by_season.values() for r in rs]
    return {"weather": weather(races), "pit_errors": pit_errors(races), "stint": stint_spread(races)}


ROWS = [
    ("Races run mostly on rain tyres", ("weather", "wet_race_share"), 3, ""),
    ("Races where rain tyres appear", ("weather", "rain_tyre_seen_share"), 3, ""),
    ("Intermediate lap vs dry lap", ("weather", "inter_lap_vs_dry"), 3, "x"),
    ("Full-wet lap vs dry lap", ("weather", "wet_lap_vs_dry"), 3, "x"),
    ("Slick lap just before rain tyres", ("weather", "slick_lap_before_going_to_rain_tyres"), 3, "x"),
    ("Rain-tyre lap just before slicks", ("weather", "rain_tyre_lap_before_going_to_slicks"), 3, "x"),
    ("First slick laps after rain tyres", ("weather", "first_slick_laps_after_rain_tyres"), 3, "x"),
    ("Laps for the field to switch", ("weather", "laps_for_field_to_switch_p20_p80"), 1, ""),
    ("Weather tyre changes per car", ("weather", "weather_tyre_changes_per_car"), 2, ""),
    ("Stops per finisher, wet race", ("weather", "stops_per_finisher_wet"), 2, ""),
    ("Retirements per start, wet race", ("weather", "retirements_per_start_wet"), 3, ""),
    ("Wet races with a safety car", ("weather", "wet_races_with_safety_car"), 2, ""),
    ("Stops over 2.5 s slower than usual", ("pit_errors", "share_over_2_5s"), 3, ""),
    ("Stops over 5 s slower", ("pit_errors", "share_over_5s"), 3, ""),
    ("Stops over 10 s slower", ("pit_errors", "share_over_10s"), 3, ""),
    ("Extra time of a slow stop (mean)", ("pit_errors", "slow_stop_mean_extra_s"), 1, "s"),
    ("Normal stop scatter", ("pit_errors", "core_sd_s"), 2, "s"),
    ("Crews: spread of typical stop", ("pit_errors", "team_median_spread_s"), 2, "s"),
    ("Crews: fewest slow stops", ("pit_errors", "team_slow_share_min"), 3, ""),
    ("Crews: most slow stops", ("pit_errors", "team_slow_share_max"), 3, ""),
    ("Stint-to-stint wear spread", ("stint", "stint_slope_sd_s_per_lap"), 3, "s/lap"),
]


def table(columns: dict) -> str:
    names = list(columns)
    lines = [f"{'':38}" + "".join(f"{n:>12}" for n in names)]
    for label, path, nd, unit in ROWS:
        cells = ""
        for n in names:
            v = columns[n]
            for k in path:
                v = v.get(k, float("nan")) if isinstance(v, dict) else float("nan")
            cells += f"{v:>12.{nd}f}"
        lines.append(f"{label:38}{cells}  {unit}")
    return "\n".join(lines)


if __name__ == "__main__":
    ap = argparse.ArgumentParser()
    ap.add_argument("--real", required=True, help="folder written by fetch_real_data.py")
    a = ap.parse_args()
    real = measure(load_real_seasons(Path(a.real)))
    path = ROOT / "calibrate" / "targets.json"
    targets = json.loads(path.read_text())
    targets["play"] = real
    path.write_text(json.dumps(targets, indent=1))
    print(table({"real": real}))
    w = real["weather"]
    print(f"\n{w['wet_races']} wet races of {w['races']}; {real['pit_errors']['stops']} green-flag stops measured")
