"""Build the playable race page: one self-contained HTML file.

    npm install                    # once: the TypeScript compiler and esbuild
    python web/build.py            # checks the types, then writes web/dist/index.html

The engine (web/src/engine.ts) and the race engineer (web/src/engineer.ts) are
TypeScript. This script checks their types, compiles them, and puts them and
the season data (data/demo_season.json, with model defaults filled in) into
web/pitwall.html. It also writes web/dist/node/*.js, the same code as modules
for the checking tools (web/run_node.js).
"""
from __future__ import annotations

import json
import subprocess
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))

from web.export_world import world_json  # noqa: E402

BIN = ROOT / "node_modules" / ".bin"
DIST = ROOT / "web" / "dist"
PARTS = {"engine": "PitwallEngine", "engineer": "PitwallEngineer", "setup": "PitwallSetup"}


def compile_engine(check: bool = True) -> dict[str, str]:
    """Type-check web/src, write the node modules, and return the browser scripts by part."""
    if not (BIN / "esbuild").exists():
        sys.exit("Build tools missing. Run `npm install` in the repository root first.")
    if check:
        subprocess.run([str(BIN / "tsc"), "-p", str(ROOT)], check=True)
    scripts = {}
    for part, global_name in PARTS.items():
        src = str(ROOT / "web" / "src" / f"{part}.ts")
        common = [str(BIN / "esbuild"), src, "--bundle", "--target=es2020", "--log-level=warning", "--charset=utf8"]
        subprocess.run(common + ["--format=cjs", f"--outfile={DIST / 'node' / (part + '.js')}"], check=True)
        out = subprocess.run(common + ["--format=iife", f"--global-name={global_name}"],
                             check=True, capture_output=True, text=True, encoding="utf-8")
        scripts[part] = out.stdout
    return scripts


if __name__ == "__main__":
    html = (ROOT / "web" / "pitwall.html").read_text(encoding="utf-8")
    scripts = compile_engine()
    world = json.dumps(world_json(play=True), ensure_ascii=False).replace("</", "<\\/")
    assert all(f"/*__{part.upper()}__*/" in html for part in PARTS) and "/*__WORLD__*/null" in html
    html = (html.replace("/*__ENGINE__*/", scripts["engine"].replace("</script", "<\\/script"))
            .replace("/*__ENGINEER__*/", scripts["engineer"].replace("</script", "<\\/script"))
            .replace("/*__SETUP__*/", scripts["setup"].replace("</script", "<\\/script"))
            .replace("/*__WORLD__*/null", world))
    DIST.mkdir(exist_ok=True)
    (DIST / "index.html").write_text(html, encoding="utf-8")
    print(DIST / "index.html", len(html) // 1024, "KB")
