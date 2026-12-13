"""Build the playable race page: one self-contained HTML file.

    python web/build.py            # writes web/dist/index.html

It puts the browser engine (web/engine.js) and the season data
(data/demo_season.json, with model defaults filled in) into web/pitwall.html.
"""
from __future__ import annotations

import json
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))

from web.export_world import world_json  # noqa: E402

if __name__ == "__main__":
    html = (ROOT / "web" / "pitwall.html").read_text(encoding="utf-8")
    engine = (ROOT / "web" / "engine.js").read_text(encoding="utf-8")
    world = json.dumps(world_json(play=True), ensure_ascii=False).replace("</", "<\\/")
    assert "/*__ENGINE__*/" in html and "/*__WORLD__*/null" in html
    engineer = (ROOT / "web" / "engineer.js").read_text(encoding="utf-8")
    assert "/*__ENGINEER__*/" in html
    html = (html.replace("/*__ENGINE__*/", engine.replace("</script", "<\\/script"))
            .replace("/*__ENGINEER__*/", engineer.replace("</script", "<\\/script"))
            .replace("/*__WORLD__*/null", world))
    out = ROOT / "web" / "dist"
    out.mkdir(exist_ok=True)
    (out / "index.html").write_text(html, encoding="utf-8")
    print(out / "index.html", len(html) // 1024, "KB")
