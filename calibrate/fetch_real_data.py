"""Download real race data for calibration.

Sources (both public on GitHub, so no API key and no FastF1 install needed):
  - TracingInsights/<year>            lap-by-lap times, tyres, pit in/out, track status
  - TracingInsights-Archive/Stats     official results (grid, finish status, gaps)

    python calibrate/fetch_real_data.py --out ../real-race-data --seasons 2024 2025 2026

The data is only used to measure how real races behave. Keep the download
folder OUTSIDE this repository: nothing from it ships with the game.
Only the standard library is needed.
"""
from __future__ import annotations

import argparse
import json
import time
import unicodedata
import urllib.error
import urllib.parse
import urllib.request
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

LAPS = "https://raw.githubusercontent.com/TracingInsights/{year}/HEAD/{event}/Race/{file}"
STATS = "https://raw.githubusercontent.com/TracingInsights-Archive/Stats/HEAD/{year}/{path}"

# Official race name (results archive) -> folder names to try in the lap archive.
ALIASES = {
    "Brazilian Grand Prix": ["São Paulo Grand Prix", "Sao Paulo Grand Prix"],
    "São Paulo Grand Prix": ["Sao Paulo Grand Prix", "Brazilian Grand Prix"],
    "Barcelona Grand Prix": ["Barcelona-Catalunya Grand Prix", "Barcelona Catalunya Grand Prix"],
    "Mexico City Grand Prix": ["Mexican Grand Prix"],
    "Bahrain Grand Prix in Malaysia": ["Malaysian Grand Prix", "Bahrain Grand Prix", "Malaysia Grand Prix"],
}


def fetch(url: str, tries: int = 3) -> bytes | None:
    """Return the body, or None when the file does not exist."""
    for attempt in range(tries):
        try:
            with urllib.request.urlopen(url, timeout=60) as r:
                return r.read()
        except urllib.error.HTTPError as e:
            if e.code == 404:
                return None
            if attempt == tries - 1:
                raise
        except (urllib.error.URLError, TimeoutError):
            if attempt == tries - 1:
                raise
        time.sleep(1.5 * (attempt + 1))
    return None


def ascii_fold(s: str) -> str:
    return unicodedata.normalize("NFKD", s).encode("ascii", "ignore").decode()


def slug(s: str) -> str:
    return "-".join(s.lower().split())


def lap_url(year: int, event: str, file: str) -> str:
    return LAPS.format(year=year, event=urllib.parse.quote(event), file=file)


def one_race(year: int, race: dict, out: Path) -> dict:
    name = race["raceName"]
    rnd = int(race["round"])
    folder = out / str(year) / f"{rnd:02d}-{slug(ascii_fold(name))}"
    folder.mkdir(parents=True, exist_ok=True)
    entry = {"year": year, "round": rnd, "name": name, "date": race.get("date"),
             "circuit": race.get("Circuit", {}).get("circuitName"), "folder": str(folder.relative_to(out)),
             "laps": False, "info": False, "results": False}

    candidates = [name] + ALIASES.get(name, []) + [ascii_fold(name)]
    for cand in dict.fromkeys(candidates):
        info = fetch(lap_url(year, cand, "session_info.json"))
        if info is None:
            continue
        laps = fetch(lap_url(year, cand, "session_laptimes.json"))
        if laps is None:
            continue
        (folder / "info.json").write_bytes(info)
        (folder / "laps.json").write_bytes(laps)
        entry.update(laps=True, info=True, lap_folder=cand)
        break

    for s in dict.fromkeys([slug(name), slug(ascii_fold(name))] + [slug(a) for a in ALIASES.get(name, [])]):
        res = fetch(STATS.format(year=year, path=urllib.parse.quote(s) + "/results.json"))
        if res is not None:
            (folder / "results.json").write_bytes(res)
            entry["results"] = True
            break
    return entry


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--out", type=Path, required=True, help="download folder (keep it outside the repo)")
    ap.add_argument("--seasons", type=int, nargs="+", default=[2024, 2025, 2026])
    a = ap.parse_args()
    a.out.mkdir(parents=True, exist_ok=True)

    index = []
    for year in a.seasons:
        raw = fetch(STATS.format(year=year, path="events.json"))
        if raw is None:
            print(f"{year}: no calendar found, skipped")
            continue
        races = json.loads(raw)["MRData"]["RaceTable"]["Races"]
        with ThreadPoolExecutor(max_workers=6) as pool:
            entries = list(pool.map(lambda r: one_race(year, r, a.out), races))
        index.extend(entries)
        ok = sum(e["laps"] for e in entries)
        print(f"{year}: {ok}/{len(entries)} races with lap data, "
              f"{sum(e['results'] for e in entries)} with results")
        for e in entries:
            if not e["laps"]:
                print(f"   no lap data: round {e['round']} {e['name']}")
    (a.out / "index.json").write_text(json.dumps(index, indent=1, ensure_ascii=False), encoding="utf-8")
    print(f"Wrote {a.out / 'index.json'}")


if __name__ == "__main__":
    main()
