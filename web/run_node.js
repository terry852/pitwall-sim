// Run headless races with the browser engine (web/src/engine.ts, compiled by web/build.py) and print them as JSON lines
// (one race per line) for web/check_parity.py.
//   node web/run_node.js <world.json> <races> [first seed] [dt] [season]
const fs = require("fs");
let engine;
try { engine = require("./dist/node/engine.js"); } catch (e) {
  console.error("Compiled engine not found. Run `python web/build.py` first."); process.exit(1);
}
const { Race, makeWorld } = engine;
const raw = JSON.parse(fs.readFileSync(process.argv[2], "utf8"));
// 6th argument "season": race round the season's circuits in turn, with the season's model settings
const season = process.argv[6] === "season";
if (season) Object.assign(raw.model, raw.season_model || {});
const world = makeWorld(raw);
const n = parseInt(process.argv[3] || "24", 10);
const first = parseInt(process.argv[4] || "1", 10);
const dt = parseFloat(process.argv[5] || "0.5");
for (let s = first; s < first + n; s++) {
  const race = new Race(world, s, dt, season ? world.tracks[(s - first) % world.tracks.length] : undefined);
  race.run();
  const order = race.runningOrder();
  const winner = order[0];
  const results = {};
  order.forEach((c, i) => {
    const done = !c.dnf;
    results[c.d.code] = {
      grid: c.grid, started: true, classified: done, retired: !!c.dnf, laps: c.lap, pos: done ? i + 1 : null,
      team: c.d.team.name, gap_s: done && c.lap === winner.lap ? c.finishT - winner.finishT : null,
      dnf_kind: c.dnf ? c.dnf.split(",")[0] : null,
    };
  });
  process.stdout.write(JSON.stringify({ seed: s, laps: race.t.laps, lap_log: race.lapLog, results }) + "\n");
}
