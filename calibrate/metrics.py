"""Measure how races behave. The same code runs on real and simulated races.

Everything is expressed for the demo track (a 91 s lap, 57 laps) so real
circuits of different lengths can be pooled: lap-time effects are measured
as a share of the lap, tyre life and race progress as a share of the race.
"""
from __future__ import annotations

from collections import Counter, defaultdict

import numpy as np

SLICKS = ("S", "M", "H")
DEMO_LAP_S = 91.0
DEMO_LAPS = 57
BIG_LOSS = 0.012          # a lap this much slower than expected (share of lap) counts as a big loss


def robust_sd(x) -> float:
    x = np.asarray(x, dtype=float)
    x = x[np.isfinite(x)]
    if len(x) < 3:
        return float("nan")
    return float(1.4826 * np.median(np.abs(x - np.median(x))))


def _clean_laps(r) -> np.ndarray:
    """Green-flag racing laps on slicks: no pit laps, no first lap."""
    return (np.isin(r.comp, SLICKS) & np.isfinite(r.time) & np.isfinite(r.life)
            & ~r.pit_in & ~r.pit_out & (r.lap > 1) & r.green & r.accurate)


def tyre_stops(r) -> np.ndarray:
    """True on laps that ended with a real tyre change.

    Driving through the pit lane (the field led through it behind a safety
    car, or a drive-through penalty) is flagged as a pit lap in the timing
    data but is not a stop: the tyres keep ageing.
    """
    out = np.zeros(len(r.drv), bool)
    order = np.lexsort((r.lap, r.drv))
    a, b = order[:-1], order[1:]
    consecutive = (r.drv[a] == r.drv[b]) & (r.lap[b] == r.lap[a] + 1) & r.pit_in[a]
    unknown = ~np.isfinite(r.life[a]) | ~np.isfinite(r.life[b])
    changed = unknown | (r.life[b] <= r.life[a]) | (r.comp[b] != r.comp[a])
    out[a[consecutive & changed]] = True
    return out


def _by_lap(r, values, fill):
    """Spread a per-row column into a (driver, lap) table. Returns (drivers, table)."""
    drivers = np.unique(r.drv)
    row = np.searchsorted(drivers, r.drv)
    table = np.full((len(drivers), int(r.lap.max()) + 2), fill, dtype=type(fill))
    table[row, r.lap] = values
    return drivers, table


# ---------------------------------------------------------------- pace model
def pace_model(races, min_laps: int = 8, trim: float = 1.07) -> dict:
    """Pooled lap-time model on clean dry laps.

    lap time / race reference = driver-race level + trend * (race progress)
        + compound offset + compound deg * (tyre life as share of race)

    The trend is fuel burn-off plus track evolution. Driver-race levels are
    removed by working within each driver's race, so what is left to fit is
    common to all races.
    """
    groups = []
    for r in races:
        if not r.is_dry:
            continue
        base = _clean_laps(r)
        if base.sum() < 100:
            continue
        ref = float(np.median(r.time[base]))
        y = r.time / ref
        f = r.lap / r.total_laps
        lf = r.life / r.total_laps
        cols = np.column_stack([f, r.comp == "S", r.comp == "H",
                                lf * (r.comp == "S"), lf * (r.comp == "M"), lf * (r.comp == "H")]).astype(float)
        fit = base & (r.time <= trim * ref)
        for d in np.unique(r.drv[fit]):
            m = fit & (r.drv == d)
            if m.sum() < min_laps:
                continue
            groups.append({"key": r.key, "season": r.season, "drv": str(d), "team": str(r.team[m][0]),
                           "ref": ref, "y": y, "cols": cols,
                           "fit": np.where(m)[0], "cand": np.where(base & (r.drv == d))[0]})
    if not groups:
        raise ValueError("no usable dry races")

    gi = np.concatenate([np.full(len(g["fit"]), k) for k, g in enumerate(groups)])
    Y = np.concatenate([g["y"][g["fit"]] for g in groups])
    X = np.vstack([g["cols"][g["fit"]] for g in groups])
    keep = np.ones(len(Y), bool)
    G = len(groups)
    for _ in range(3):
        cnt = np.bincount(gi[keep], minlength=G).astype(float)
        cnt[cnt == 0] = np.nan
        ym = np.bincount(gi[keep], weights=Y[keep], minlength=G) / cnt
        xm = np.column_stack([np.bincount(gi[keep], weights=X[keep][:, j], minlength=G) / cnt
                              for j in range(X.shape[1])])
        ok = keep & np.isfinite(ym[gi])
        beta, *_ = np.linalg.lstsq(X[ok] - xm[gi[ok]], Y[ok] - ym[gi[ok]], rcond=None)
        level = ym - xm @ beta
        res = Y - X @ beta - level[gi]
        keep = np.abs(res) <= 4 * robust_sd(res[ok])

    out_groups = []
    big = cand_n = 0
    tail = {0.006: 0, 0.012: 0, 0.02: 0, 0.03: 0}
    for k, g in enumerate(groups):
        if not np.isfinite(level[k]):
            continue
        r_fit = res[gi == k]
        r_cand = g["y"][g["cand"]] - g["cols"][g["cand"]] @ beta - level[k]
        big += int((r_cand > BIG_LOSS).sum())
        cand_n += len(r_cand)
        for thr in tail:
            tail[thr] += int((r_cand > thr).sum())
        out_groups.append({"key": g["key"], "season": g["season"], "drv": g["drv"], "team": g["team"],
                           "a": float(level[k]), "n": int(len(r_fit)), "sigma": robust_sd(r_fit)})
    names = ["trend", "off_S", "off_H", "deg_S", "deg_M", "deg_H"]
    return {"beta": dict(zip(names, (float(b) for b in beta))), "groups": out_groups,
            "big_loss_per_100": 100.0 * big / max(cand_n, 1), "laps_used": int(keep.sum()),
            "loss_tail_per_100": {f"{thr * DEMO_LAP_S:.1f}s": 100.0 * n / max(cand_n, 1) for thr, n in tail.items()},
            "races_used": len({g["key"] for g in out_groups})}


def pace_structure(model: dict, min_laps: int = 12) -> dict:
    """Team gaps, team race-to-race movement, team-mate gaps, driver form.

    Computed per season (a simulated 'season' is a batch of races with the
    same teams), then averaged.
    """
    seasons = defaultdict(lambda: defaultdict(dict))
    for g in model["groups"]:
        if g["n"] >= min_laps:
            seasons[g["season"]][g["key"]][g["drv"]] = (g["a"], g["team"])
    per = {}
    for season, races in seasons.items():
        team_rel, pair = defaultdict(list), defaultdict(list)
        for drivers in races.values():
            teams = defaultdict(list)
            for d, (a, t) in drivers.items():
                teams[t].append((d, a))
            if len(teams) < 6:
                continue
            eff = {t: float(np.mean([a for _, a in v])) for t, v in teams.items()}
            med = float(np.median(list(eff.values())))
            for t, e in eff.items():
                team_rel[t].append(e - med)
            for t, v in teams.items():
                if len(v) == 2:
                    (d1, a1), (d2, a2) = sorted(v)
                    pair[(t, d1, d2)].append(a1 - a2)
        means = {t: float(np.mean(v)) for t, v in team_rel.items() if len(v) >= 5}
        if len(means) < 6:
            continue
        prof = np.sort(np.array(list(means.values())))
        resid = np.concatenate([np.array(v) - means[t] for t, v in team_rel.items() if t in means])
        pmeans = {k: float(np.mean(v)) for k, v in pair.items() if len(v) >= 5}
        presid = (np.concatenate([np.array(v) - pmeans[k] for k, v in pair.items() if k in pmeans])
                  if pmeans else np.array([]))
        per[season] = {
            "profile": (prof - prof[0]).tolist(),
            "team_race_sd": robust_sd(resid),
            "mate_gap_mean": float(np.mean(np.abs(list(pmeans.values())))) if pmeans else float("nan"),
            "driver_race_sd": robust_sd(presid) / np.sqrt(2) if len(presid) else float("nan"),
        }
    return per


def interp_profile(profile, n: int = 11) -> np.ndarray:
    """Stretch a sorted team-gap profile onto n teams (10-team seasons vs an 11-team grid)."""
    p = np.asarray(profile, dtype=float)
    return np.interp(np.linspace(0, 1, n), np.linspace(0, 1, len(p)), p)


# ------------------------------------------------------------------ pit stops
def pit_loss(races) -> dict:
    """Time lost by a green-flag stop: in-lap + out-lap minus two normal laps."""
    losses, per_race = [], []
    for r in races:
        if not r.is_dry:
            continue
        base = _clean_laps(r)
        stop = tyre_stops(r)
        here = []
        for d in np.unique(r.drv):
            idx = np.where(r.drv == d)[0]
            idx = idx[np.argsort(r.lap[idx])]
            if base[idx].sum() < 5:
                continue
            med = float(np.median(r.time[idx][base[idx]]))
            for a, b in zip(idx[:-1], idx[1:]):
                if (stop[a] and r.pit_out[b] and r.lap[b] == r.lap[a] + 1 and r.green[a] and r.green[b]
                        and np.isfinite(r.time[a]) and np.isfinite(r.time[b])):
                    loss = r.time[a] + r.time[b] - 2 * med
                    if 8 < loss < 50:
                        here.append(float(loss))
        if len(here) >= 3:
            per_race.append(float(np.median(here)))
            losses += here
    return {"median": float(np.median(losses)), "per_race_low": float(np.percentile(per_race, 10)),
            "per_race_high": float(np.percentile(per_race, 90)), "n": len(losses)}


def strategy(races) -> dict:
    """Stops, stint lengths and starting tyres of classified finishers in dry, uninterrupted races."""
    stops, start = [], Counter()
    stint = defaultdict(list)
    n_races = 0
    race_means = []
    for r in races:
        if not r.is_dry or r.has_red:
            continue
        n_races += 1
        stop = tyre_stops(r)
        first = len(stops)
        for d, res in r.results.items():
            if not res["classified"]:
                continue
            idx = np.where(r.drv == d)[0]
            if len(idx) < 0.9 * r.total_laps:
                continue
            idx = idx[np.argsort(r.lap[idx])]
            pin = stop[idx]
            comp = r.comp[idx]
            cuts = [i + 1 for i in np.where(pin[:-1])[0]]
            stops.append(len(cuts))
            bounds = [0] + cuts + [len(idx)]
            for s, (a, b) in enumerate(zip(bounds[:-1], bounds[1:])):
                c = Counter(comp[a:b]).most_common(1)[0][0]
                if c in SLICKS:
                    stint[c].append((b - a) / r.total_laps * DEMO_LAPS)
                if s == 0:
                    start[c] += 1
        if len(stops) - first >= 8:
            race_means.append(float(np.mean(stops[first:])))
    stops = np.array(stops)
    race_means = np.array(race_means)
    tot = sum(start[c] for c in SLICKS) or 1
    out = {"races": n_races, "stops_mean": float(stops.mean()),
           "share_1_stop": float((stops == 1).mean()), "share_2_stop": float((stops == 2).mean()),
           "share_3plus": float((stops >= 3).mean()),
           # how much the usual number of stops differs from one race to the next
           "stops_race_sd": float(race_means.std()),
           "races_mostly_one_stop": float((race_means < 1.4).mean()),
           "races_mostly_two_plus": float((race_means >= 1.8).mean())}
    for c in SLICKS:
        out[f"stint_median_{c}"] = float(np.median(stint[c])) if stint[c] else float("nan")
        out[f"stint_p90_{c}"] = float(np.percentile(stint[c], 90)) if stint[c] else float("nan")
        out[f"start_share_{c}"] = start[c] / tot
    return out


# -------------------------------------------------------- race-level counts
def neutralisations(races) -> dict:
    has_sc, has_vsc, has_red, sc_laps, periods = [], [], [], [], []
    for r in races:
        lead = r.sc & (r.pos == 1)
        laps = np.sort(r.lap[lead])
        has_sc.append(bool(r.sc.any()))
        has_vsc.append(bool(r.vsc.any()))
        has_red.append(r.has_red)
        sc_laps.append(len(laps))
        if len(laps):
            periods.append(1 + int((np.diff(laps) > 1).sum()))
    n_periods = sum(periods)
    return {"sc_race_share": float(np.mean(has_sc)), "vsc_race_share": float(np.mean(has_vsc)),
            "red_flag_share": float(np.mean(has_red)), "sc_laps_per_race": float(np.mean(sc_laps)),
            "sc_periods_per_race": n_periods / len(races),
            "sc_laps_per_period": (sum(sc_laps) / n_periods) if n_periods else float("nan")}


def safety_car(races) -> dict:
    """How the field behaves behind the safety car (dry races, no red flag)."""
    factor, before, after, loss, n_sc, n_all = [], [], [], [], 0, 0
    for r in races:
        if not r.is_dry or r.has_red:
            continue
        base = _clean_laps(r)
        if base.sum() < 100:
            continue
        ref = float(np.median(r.time[base]))
        N = int(r.lap.max())
        _, T = _by_lap(r, r.time, np.nan)
        _, SC = _by_lap(r, r.sc, False)
        _, PIT = _by_lap(r, r.pit_in | r.pit_out, False)
        _, STOP = _by_lap(r, tyre_stops(r), False)
        ok = np.isfinite(T)
        # 1. pace of laps run wholly behind the safety car
        full = SC[:, 1:-1] & SC[:, :-2] & SC[:, 2:] & ~PIT[:, 1:-1] & ok[:, 1:-1]
        factor += (T[:, 1:-1][full] / ref).tolist()
        # 2. what a stop costs behind the safety car, against cars that stayed out
        for d, L in zip(*np.where(STOP[:, :N])):
            if not (ok[d, L] and ok[d, L + 1]):
                continue
            n_all += 1
            if not (SC[d, L] and SC[d, L + 1]):
                continue
            n_sc += 1
            out = ~PIT[:, L] & ~PIT[:, L + 1] & ok[:, L] & ok[:, L + 1]
            if out.sum() >= 4:
                loss.append((T[d, L] + T[d, L + 1] - np.median(T[out, L] + T[out, L + 1])) / ref * DEMO_LAP_S)
        # 3. bunching: leader-to-tenth gap on the lap before the safety car and on its last lap
        cum = np.cumsum(T[:, 1:N + 1], axis=1)           # column k = time at the end of lap k+1
        laps = np.sort(r.lap[r.sc & (r.pos == 1)])
        if not len(laps):
            continue
        for run in np.split(laps, np.where(np.diff(laps) > 1)[0] + 1):
            first, last = int(run[0]), int(run[-1])
            if last - first < 2 or first < 3:
                continue
            gaps = []
            for lap in (first - 1, last):
                v = np.sort(cum[np.isfinite(cum[:, lap - 1]), lap - 1])
                gaps.append((v[9] - v[0]) / ref * DEMO_LAP_S if len(v) >= 10 else None)
            if None not in gaps:
                before.append(gaps[0])
                after.append(gaps[1])
    med = lambda x: float(np.median(x)) if len(x) else float("nan")
    return {"lap_factor": med(factor), "p10_gap_before_s": med(before), "p10_gap_after_s": med(after),
            "stop_loss_s": med(loss), "stop_share": n_sc / max(n_all, 1), "periods_measured": len(before)}


def retirements(races) -> dict:
    ret, starters = [], []
    for r in races:
        if not r.results:
            continue
        ret.append(sum(1 for v in r.results.values() if v["retired"]))
        starters.append(sum(1 for v in r.results.values() if v["started"]))
    out = {"per_race": float(np.mean(ret)), "per_start": float(np.sum(ret) / np.sum(starters))}
    kinds = [v.get("dnf_kind") for r in races for v in r.results.values() if v["retired"]]
    if any(kinds):     # only the simulator knows why a car stopped
        n = len([r for r in races if r.results])
        out["crash_per_race"] = sum(k in ("crash", "collision") for k in kinds) / n
        out["mechanical_per_race"] = sum(k == "mechanical" for k in kinds) / n
    return out


def passes(races) -> dict:
    """On-track position changes: two cars swap order between consecutive
    laps, neither is in its pit window, the lap is green. Lap 1 excluded."""
    per_race = []
    for r in races:
        if not r.is_dry:
            continue
        drivers = {d: i for i, d in enumerate(np.unique(r.drv))}
        row = np.array([drivers[d] for d in r.drv])
        N, D = int(r.lap.max()), len(drivers)
        P = np.full((D, N + 2), np.nan)
        T = np.full((D, N + 2), np.nan)
        pit = np.zeros((D, N + 2), bool)
        green = np.zeros((D, N + 2), bool)
        P[row, r.lap], T[row, r.lap] = r.pos, r.time
        pit[row, r.lap] = r.pit_in | r.pit_out
        green[row, r.lap] = r.green
        base = _clean_laps(r)
        if base.sum() < 100:
            continue
        slow = ~(T <= 1.3 * np.median(r.time[base]))
        count = 0
        for L in range(2, N + 1):
            v = (np.isfinite(P[:, L - 1]) & np.isfinite(P[:, L]) & ~pit[:, L - 1] & ~pit[:, L]
                 & green[:, L] & ~slow[:, L] & ~slow[:, L - 1])
            p0, p1 = P[v, L - 1], P[v, L]
            count += int(((p0[:, None] > p0[None, :]) & (p1[:, None] < p1[None, :])).sum())
        per_race.append(count)
    return {"mean": float(np.mean(per_race)), "median": float(np.median(per_race)),
            "low": float(np.percentile(per_race, 10)), "high": float(np.percentile(per_race, 90))}


def lap_one(races) -> dict:
    """Average places gained or lost between the grid and the end of lap 1."""
    moves = []
    for r in races:
        first = {d: p for d, p, l in zip(r.drv, r.pos, r.lap) if l == 1 and np.isfinite(p)}
        for d, res in r.results.items():
            if res["grid"] and res["started"] and d in first:
                moves.append(abs(res["grid"] - first[d]))
    return {"mean_abs_change": float(np.mean(moves)) if moves else float("nan")}


def finish(races) -> dict:
    margin, p5, lead_lap, classified = [], [], [], []
    for r in races:
        by_pos = {v["pos"]: v for v in r.results.values() if v["pos"]}
        if 2 in by_pos and by_pos[2]["gap_s"] is not None:
            margin.append(by_pos[2]["gap_s"])
        if 5 in by_pos and by_pos[5]["gap_s"] is not None:
            p5.append(by_pos[5]["gap_s"])
        lead_lap.append(sum(1 for v in by_pos.values() if v["pos"] == 1 or v["gap_s"] is not None))
        classified.append(len(by_pos))
    return {"win_margin_median": float(np.median(margin)), "p5_gap_median": float(np.median(p5)),
            "lead_lap_finishers": float(np.mean(lead_lap)), "classified": float(np.mean(classified)),
            "lead_lap_share": float(np.sum(lead_lap) / np.sum(classified))}


def concentration(by_season: dict) -> dict:
    """How concentrated wins are within a season."""
    top_driver, distinct, top_team = [], [], []
    for races in by_season.values():
        drivers, teams = Counter(), Counter()
        for r in races:
            for d, v in r.results.items():
                if v["pos"] == 1:
                    drivers[d] += 1
                    teams[v.get("team")] += 1
        n = sum(drivers.values())
        if n < 10:
            continue
        top_driver.append(drivers.most_common(1)[0][1] / n)
        top_team.append(teams.most_common(1)[0][1] / n)
        distinct.append(len(drivers) * 24 / n)   # scaled to a 24-race season
    return {"top_driver_win_share": float(np.mean(top_driver)), "top_team_win_share": float(np.mean(top_team)),
            "distinct_winners": float(np.mean(distinct)),
            "top_driver_by_season": [round(x, 3) for x in top_driver]}


# ------------------------------------------------------------------ summary
def measure(by_season: dict) -> dict:
    """All metrics for a set of seasons, in demo-track units (seconds, laps)."""
    races = [r for rs in by_season.values() for r in rs]
    model = pace_model(races)
    b = model["beta"]
    per_lap = DEMO_LAP_S / DEMO_LAPS      # share-of-race coefficient -> seconds per demo lap
    struct = pace_structure(model)
    profiles = np.array([interp_profile(s["profile"]) for s in struct.values()])
    sig = np.array([g["sigma"] for g in model["groups"] if g["n"] >= 15])
    out = {
        "races": len(races), "dry_races": sum(r.is_dry for r in races), "laps_used": model["laps_used"],
        "trend_s_per_lap": b["trend"] * per_lap,
        "deg_S_s_per_lap": b["deg_S"] * per_lap, "deg_M_s_per_lap": b["deg_M"] * per_lap,
        "deg_H_s_per_lap": b["deg_H"] * per_lap,
        "offset_S_s": b["off_S"] * DEMO_LAP_S, "offset_H_s": b["off_H"] * DEMO_LAP_S,
        "lap_sigma_s": float(np.nanmedian(sig)) * DEMO_LAP_S,
        "lap_sigma_low_s": float(np.nanpercentile(sig, 25)) * DEMO_LAP_S,
        "lap_sigma_high_s": float(np.nanpercentile(sig, 75)) * DEMO_LAP_S,
        "big_loss_per_100_laps": model["big_loss_per_100"],
        "loss_tail_per_100_laps": model["loss_tail_per_100"],
        "team_profile_s": (profiles.mean(axis=0) * DEMO_LAP_S).round(3).tolist(),
        "team_spread_s": float(profiles.mean(axis=0)[-1] * DEMO_LAP_S),
        "team_race_sd_s": float(np.nanmean([s["team_race_sd"] for s in struct.values()]) * DEMO_LAP_S),
        "mate_gap_mean_s": float(np.nanmean([s["mate_gap_mean"] for s in struct.values()]) * DEMO_LAP_S),
        "driver_race_sd_s": float(np.nanmean([s["driver_race_sd"] for s in struct.values()]) * DEMO_LAP_S),
    }
    out["pit_loss_s"] = pit_loss(races)
    out["strategy"] = strategy(races)
    out["neutral"] = neutralisations(races)
    out["safety_car"] = safety_car(races)
    out["retire"] = retirements(races)
    out["passes"] = passes(races)
    out["lap1"] = lap_one(races)
    out["finish"] = finish(races)
    out["wins"] = concentration(by_season)
    return out
