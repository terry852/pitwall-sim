/* Race engine for the browser: a line-by-line translation of sim/engine.py,
 * sim/strategy.py and the formulas in sim/models.py, plus the live orders a
 * pit wall can give (box, running mode, hand the strategy to the engineer).
 *
 * The Python engine stays the reference for calibration. After any change to
 * either engine run `python web/check_parity.py`: it measures races from this
 * file with the same code as the real races and the Python simulator.
 *
 * This file is the source; web/build.py compiles it for the page and for the
 * checking tools.
 *
 * All numbers come from the world object (web/build.py exports it from
 * data/demo_season.json); none are set here.
 */
import type {
  Compound, CrewOdds, Driver, ForecastItem, LapRow, Mode, Model, OutlookStep, PassChance, Plan, RawWorld, Stop,
  TeamOrder, Team, Track, WeatherOptions, WetCurves, World,
} from "./types";
import type { SetupEffect } from "./setup";

const FOLLOW_GAP_M = 10.0;
const PASS_GAP_M = 1.0;
const COLLISION_RANGE_M = 25.0;

// ---- random numbers (seeded, so a race can be replayed) -------------
class RNG {
  private s: number;
  constructor(seed: number) {
    this.s = (seed >>> 0) || 0x9e3779b9;
  }
  random(): number {
    let t = (this.s += 0x6d2b79f5);
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  }
  gauss(mu: number, sigma: number): number {
    const u = 1 - this.random(), v = this.random();
    return mu + sigma * Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * v);
  }
  uniform(a: number, b: number): number { return a + (b - a) * this.random(); }
  randint(a: number, b: number): number { return a + Math.floor(this.random() * (b - a + 1)); }
  expovariate(lambda: number): number { return -Math.log(1 - this.random()) / lambda; }
  choices<T>(items: T[], weights: number[]): T {
    let total = 0;
    for (const w of weights) total += w;
    let x = this.random() * total;
    for (let i = 0; i < items.length; i++) {
      x -= weights[i];
      if (x < 0) return items[i];
    }
    return items[items.length - 1];
  }
}

// ---- weather (play option, not in the calibrated simulator) ------------
// Track wetness w runs from 0 (dry) to 1 (standing water). Seconds per lap
// each kind of tyre loses at that wetness, and how much likelier a mistake is.
const WET: Record<string, boolean> = { I: true, W: true };
// Curve constants; the world's model.weather.curves overrides them (see web/export_world.py).
const WX: WetCurves = { slick_k: 60, slick_p: 1.4, inter_min: 10, inter_k: 16, inter_mid: 0.5, inter_p: 1.6, wet_min: 14, wet_k: 12, wet_p: 1.5,
  risk_slick: 9, risk_inter: 2, risk_wet: 1.5 };
function wetLoss(k: string, w: number): number {
  if (k === "I") return WX.inter_min + WX.inter_k * Math.pow(Math.abs(w - WX.inter_mid), WX.inter_p);
  if (k === "W") return WX.wet_min + WX.wet_k * Math.pow(1 - w, WX.wet_p);
  return WX.slick_k * Math.pow(w, WX.slick_p);
}
function wetRisk(k: string, w: number): number {
  if (k === "I") return 1 + WX.risk_inter * w + (w > 0.8 ? 12 * (w - 0.8) : 0);
  if (k === "W") return 1 + WX.risk_wet * w;
  return 1 + WX.risk_slick * w;
}
const clamp01 = (x: number) => Math.max(0, Math.min(1, x));

/** A shower: one that will fall (real) or one the forecast wrongly expects. */
interface Shower { real: boolean; start: number; dur: number; peak: number; p0: number; bias: number; durBias: number }

class Weather {
  events: Shower[] = [];      // showers that will happen, and ones the forecast is wrong about
  private up: number;
  private down: number;

  constructor(rng: RNG, total: number, opt: WeatherOptions) {
    this.up = opt.ramp_up_s; this.down = opt.ramp_down_s;
    const shower = (real: boolean, start: number): Shower => ({
      real, start, dur: rng.uniform(opt.dur_min_s, opt.dur_max_s), peak: rng.uniform(opt.peak_min, opt.peak_max),
      p0: real ? rng.uniform(0.4, 0.8) : rng.uniform(0.2, 0.55), bias: rng.gauss(0, 240), durBias: rng.gauss(0, 200),
    });
    if (rng.random() < opt.rain_chance) {
      const n = rng.random() < opt.second_shower ? 2 : 1;
      for (let i = 0; i < n; i++) this.events.push(shower(true, rng.random() < opt.start_wet ? -400 : rng.uniform(0.08, 0.9) * total));
    }
    const fake = rng.random() < opt.false_alarm ? (rng.random() < 0.7 ? 1 : 2) : 0;
    for (let i = 0; i < fake; i++) this.events.push(shower(false, rng.uniform(0.15, 0.95) * total));
  }

  rainAt(t: number): number {
    let r = 0;
    for (const e of this.events) {
      if (!e.real) continue;
      const x = t - e.start;
      if (x <= 0 || x >= e.dur) continue;
      r += e.peak * Math.min(1, x / this.up, (e.dur - x) / this.down);
    }
    return Math.min(1, r);
  }

  /* What the pit wall's radar shows: timing and odds are estimates that
     firm up as the shower gets close; some forecast showers never arrive. */
  forecast(t: number): ForecastItem[] {
    const out: ForecastItem[] = [];
    for (const e of this.events) {
      const lead = e.start - t;
      if (lead > 2400) continue;
      if (lead > 0) {
        const eta = Math.max(30, lead + e.bias * Math.min(1, lead / 1200));
        const prob = e.real ? e.p0 + (1 - e.p0) * (1 - Math.min(1, lead / 600)) : e.p0 * Math.min(1, lead / 400);
        if (prob >= 0.1) out.push({ kind: "coming", eta, prob, peak: clamp01(e.peak + e.durBias / 1500), dur: Math.max(180, e.dur + e.durBias) });
      } else if (e.real && -lead < e.dur) {
        out.push({ kind: "raining", left: Math.max(60, e.dur + lead + e.durBias * Math.min(1, (e.dur + lead) / 600)) });
      }
    }
    const eta = (f: ForecastItem) => (f.kind === "coming" ? f.eta : 0);
    return out.sort((a, b) => eta(a) - eta(b));
  }
}

// Python's round(): halves go to the even neighbour
function pyRound(x: number): number {
  const f = Math.floor(x), d = x - f;
  if (d > 0.5) return f + 1;
  if (d < 0.5) return f;
  return f % 2 === 0 ? f : f + 1;
}

// ---- formulas from sim/models.py -------------------------------------
function tyreTime(c: Compound, age: number, wearEquiv: number, m: Model): number {
  let t = c.offset_s + c.deg_s_per_lap * wearEquiv;
  const over = wearEquiv - c.cliff_lap;
  if (over > 0) t += c.cliff_s_per_lap2 * over * over;
  if (age === 0) t += m.outlap_cold_s;
  else if (age === 1) t += m.second_lap_cold_s;
  return t;
}

function teamPerformance(team: Team, track: Track): number {
  let num = 0, den = 0;
  for (const k in track.weights) {
    num += track.weights[k] * (team[k] as number);
    den += track.weights[k];
  }
  return num / den;
}
const carDelta = (team: Team, track: Track): number => (1.0 - teamPerformance(team, track)) * team.car_scale_s;
const paceDelta = (d: Driver, m: Model): number => (m.driver_pace_ref - d.pace) * m.driver_pace_s_per_point;
const lapSigma = (d: Driver, m: Model): number => m.lap_sigma_base_s + (100 - d.consistency) * m.lap_sigma_s_per_point;
const wearFactor = (d: Driver, m: Model): number => (1.25 - 0.5 * d.tyre_mgmt / 100) * (1.4 - 0.5 * d.team.tyre_kindness) / m.wear_norm;
const errorProb = (d: Driver, m: Model): number => m.error_base + (100 - d.consistency) * m.error_per_consistency_point
  + d.aggression * m.error_per_aggression_point;

/* world: {track, compounds, teams, drivers, model, modes} as exported by web/build.py */
function makeWorld(raw: RawWorld): World {
  const teams: Record<string, Team> = {};
  for (const name in raw.teams) teams[name] = Object.assign({ name }, raw.teams[name]) as Team;
  const compounds: Record<string, Compound> = {};
  for (const k in raw.compounds) compounds[k] = Object.assign({ code: k }, raw.compounds[k]);
  const drivers: Driver[] = raw.drivers.map((d) => Object.assign({}, d, { team: teams[d.team], player: !!d.player }));
  return { track: raw.track, tracks: raw.tracks || [raw.track], compounds, teams, drivers, model: raw.model, modes: raw.modes };
}

// ---- sim/strategy.py -------------------------------------------------
function stintLength(c: Compound, wearPerLap: number, lapsLeft: number, margin: number): number {
  return Math.max(8, Math.min(lapsLeft, Math.trunc(c.cliff_lap / Math.max(wearPerLap, 0.3)) - margin));
}

/** The rest of a race on fresh tyres: [seconds, compound fitted now, later stops as [laps from now, compound]]. */
type RestOfRace = [number, string, Stop[]];

class Tyres {
  N: number;
  pit: number;
  m: Model;
  names: string[];
  free: boolean;
  wearPerLap: number;
  life: Record<string, number>;
  cost: Record<string, number[]>;
  hardest: string;

  /* scale: seconds on this track per second on the reference lap (longer lap, bigger gaps) */
  constructor(track: Track, compounds: Record<string, Compound>, wearPerLap: number, m: Model, scale?: number) {
    scale = scale || 1;
    this.N = track.laps;
    this.pit = track.pit_loss_s;
    this.m = m;
    this.names = Object.keys(compounds).filter((k) => !WET[k]);     // the dry-weather plan uses slicks only
    this.free = false;                                              // a wet race lifts the two-compound rule
    this.wearPerLap = wearPerLap;
    this.life = {};
    this.cost = {};
    this.hardest = this.names[0];
    for (const k of this.names) {
      const c = compounds[k];
      this.life[k] = stintLength(c, wearPerLap, this.N, m.stint_margin_laps);
      if (c.cliff_lap > compounds[this.hardest].cliff_lap) this.hardest = k;
      const table = [0.0];
      let total = 0.0;
      for (let age = 0; age < 2 * this.N + 2; age++) {
        total += tyreTime(c, age, age * wearPerLap, m) * scale;
        table.push(total);
      }
      this.cost[k] = table;
    }
  }

  _split(seq: string[]): number[] | null {
    const lives = seq.map((k) => this.life[k]);
    const total = lives.reduce((a, b) => a + b, 0);
    if (total < this.N) return null;
    const laps = lives.slice(0, -1).map((n) => Math.max(1, Math.min(n, pyRound(this.N * n / total))));
    const last = this.N - laps.reduce((a, b) => a + b, 0);
    if (last < 1 || last > lives[lives.length - 1]) return null;
    laps.push(last);
    return laps;
  }

  plan(rng: RNG): Plan {
    const N = this.N, life = this.life, cost = this.cost, m = this.m, names = this.names;
    const startCost = m.plan_start_cost_s;
    const stopCost = this.pit + m.plan_stop_cost_s;
    const plans: [number, string[], number[]][] = [];
    for (const a of names) for (const b of names) {
      if (a === b || life[a] + life[b] < N) continue;
      const lo = Math.max(1, N - life[b]), hi = Math.min(N - 1, life[a]);
      const stops = Array.from(new Set([lo, Math.floor((lo + hi) / 2), hi])).sort((x, y) => x - y);
      for (const stop of stops) {
        plans.push([cost[a][stop] + cost[b][N - stop] + stopCost + (startCost[a] || 0), [a, b], [stop]]);
      }
    }
    for (const stints of [3, 4]) {
      const idx: number[] = new Array(stints).fill(0);
      for (;;) {
        const seq = idx.map((i) => names[i]);
        if (new Set(seq).size >= 2) {
          const laps = this._split(seq);
          if (laps) {
            let t = (stints - 1) * stopCost + (startCost[seq[0]] || 0);
            const at: number[] = [];
            let run = 0;
            for (let i = 0; i < stints; i++) {
              t += cost[seq[i]][laps[i]];
              if (i < stints - 1) { run += laps[i]; at.push(run); }
            }
            plans.push([t, seq, at]);
          }
        }
        let p = stints - 1;
        while (p >= 0 && ++idx[p] === names.length) idx[p--] = 0;
        if (p < 0) break;
      }
    }
    if (!plans.length) {
      const other = names.find((k) => k !== this.hardest) as string;
      plans.push([0.0, [other, this.hardest, this.hardest, this.hardest, this.hardest],
        [1, 2, 3, 4].map((i) => Math.floor(N * i / 5))]);
    }
    let best = plans[0], bestKey = Infinity;
    for (const p of plans) {
      const key = p[0] + rng.gauss(0, m.plan_noise_s);
      if (key < bestKey) { bestKey = key; best = p; }
    }
    const plan: Plan = [best[1][0]];
    best[2].forEach((lap, i) => plan.push([Math.max(3, lap + rng.randint(-2, 2)), best[1][i + 1]]));
    return plan;
  }

  /* Cheapest way to finish on fresh tyres fitted now: [cost, compound, [[lapsFromNow, compound]...]].
     `first` fixes the compound fitted now (used when the pit wall picks it). */
  restOfRace(lapsLeft: number, used: Iterable<string>, first?: string | null): RestOfRace | null {
    const life = this.life, cost = this.cost;
    const count = (...extra: string[]) => this.free ? 2 : new Set([...used, ...extra]).size;
    let best: RestOfRace | null = null;
    for (const a of this.names) {
      if (first && a !== first) continue;
      if (life[a] >= lapsLeft && count(a) >= 2) {
        const t = cost[a][lapsLeft];
        if (best === null || t < best[0]) best = [t, a, []];
      }
    }
    for (const a of this.names) {
      if (first && a !== first) continue;
      for (const b of this.names) {
        if (life[a] + life[b] < lapsLeft || count(a, b) < 2) continue;
        const n1 = Math.max(1, Math.min(life[a], pyRound(lapsLeft * life[a] / (life[a] + life[b]))));
        const n2 = lapsLeft - n1;
        if (n2 < 1 || n2 > life[b]) continue;
        const t = cost[a][n1] + cost[b][n2] + this.pit;
        if (best === null || t < best[0]) best = [t, a, [[n1, b]]];
      }
    }
    return best;
  }

  /* Like restOfRace, but always finds a way to the flag, with as many stops
     as the tyres need: [compound now, [[lapsFromNow, compound], ...]]. */
  finishPlan(lapsLeft: number, used: Iterable<string>, first?: string | null): [string, Stop[]] {
    const o = this.restOfRace(lapsLeft, used, first);
    if (o) return [o[1], o[2]];
    const now = first || this.hardest;
    const run = Math.max(1, Math.min(this.life[now], lapsLeft - 1));
    if (lapsLeft - run < 1) return [now, []];
    const rest = this.finishPlan(lapsLeft - run, new Set([...used, now]));
    return [now, ([[run, rest[0]]] as Stop[]).concat(rest[1].map(([n, k]): Stop => [run + n, k]))];
  }

  stayOut(compound: string, age: number, lap: number, planned: Stop[]): number {
    const cost = this.cost, max = 2 * this.N + 1;
    let total = 0.0, start = lap, comp = compound;
    for (const [stopLap, nxt] of planned) {
      const n = Math.max(0, stopLap - start);
      total += cost[comp][Math.min(age + n, max)] - cost[comp][Math.min(age, max)] + this.pit;
      start = Math.max(stopLap, start); comp = nxt; age = 0;
    }
    const n = Math.max(0, this.N - start);
    return total + cost[comp][Math.min(age + n, max)] - cost[comp][Math.min(age, max)];
  }

  safetyCarCall(compound: string, age: number, lap: number, planned: Stop[], used: Iterable<string>): [string, Stop[]] | null {
    const lapsLeft = this.N - lap;
    if (lapsLeft < this.m.sc_stop_min_laps_left) return null;
    const option = this.restOfRace(lapsLeft, used);
    if (option === null) return null;
    const [tPit, now, later] = option;
    if (tPit + this.m.sc_stop_cost_s >= this.stayOut(compound, age, lap, planned)) return null;
    return [now, later.map(([n, comp]): Stop => [lap + n, comp])];
  }
}

// ---- sim/engine.py ---------------------------------------------------
/** One car in the race: where it is, what it is running on and the orders it has. */
export interface Car {
  d: Driver;
  dist: number; lap: number; lapStartT: number; lapTarget: number; cleanTarget: number;
  compound: string; tyreAge: number; tyreWear: number; fuel: number; energy: number; mode: string;
  pitLeft: number; pitTotal?: number; pendingPit: string | null; stops: number; plan: Plan;
  compoundsUsed: Set<string>; lapTimes: number[]; dnf: string | null; finished: boolean; finishT: number;
  overtakes: number; grid: number; form: number; launch: number; scSeen: boolean; scCalled: boolean;
  ease: number; manual: boolean; tyres: Tyres; pitOutLap: boolean; row: LapRow | null;
  retireAt: number | null; retireKind: string;
  gapAhead?: number | null; gapBehind?: number | null; aheadCode?: string | null; behindCode?: string | null;
  /** how early this car's strategist reads the sky (1 = average) */
  wxBias?: number;
  /** the pit wall said: no change of tyre type before this lap */
  wxHoldUntil?: number;
  // live orders from the pit wall (not in the Python engine)
  /** the engineer runs the pit strategy */
  auto: boolean;
  /** the pending stop was ordered by the pit wall */
  playerCall: boolean;
  /** team order: this car lets that team-mate through */
  letBy: TeamOrder | null;
  /** team order: this car does not attack that team-mate */
  noAttack: TeamOrder | null;
  /** this set of tyres against the nominal one (hidden; the driver feels it first) */
  setLife: number;
  /** the crew goes for a quick stop: faster, but far more likely to go wrong */
  fastStop: boolean;
  /** the driver takes big risks to pass until this lap */
  lungeUntil: number;
  // car set-up against a typical rival's (0, 1, 1 when no set-up was given)
  /** seconds a lap in the race */
  setupS: number;
  wearMul: number;
  riskMul: number;
}

function newCar(d: Driver, tyres: Tyres): Car {
  return {
    d, dist: 0.0, lap: 0, lapStartT: 0.0, lapTarget: 0.0, cleanTarget: 0.0, compound: "M",
    tyreAge: 0, tyreWear: 0.0, fuel: 0.0, energy: 60.0, mode: "standard", pitLeft: 0.0,
    pendingPit: null, stops: 0, plan: ["M"], compoundsUsed: new Set(), lapTimes: [], dnf: null,
    finished: false, finishT: 0.0, overtakes: 0, grid: 0, form: 0.0, launch: 0.0, scSeen: false,
    scCalled: false, ease: 0.0, manual: false, tyres, pitOutLap: false, row: null,
    retireAt: null, retireKind: "",
    auto: true, playerCall: false, letBy: null, noAttack: null, setLife: 1.0, fastStop: false, lungeUntil: 0,
    setupS: 0, wearMul: 1, riskMul: 1,
  };
}

/** The stops still to come in a car's plan. */
const stopsToCome = (c: Car): Stop[] => c.plan.slice(1 + c.stops) as Stop[];
/** The plan so far (start compound and the stops made), followed by new stops. */
const replan = (c: Car, later: Stop[]): Plan => (c.plan.slice(0, 1 + c.stops) as (string | Stop)[]).concat(later) as Plan;

/** One line of the event log: clock, lap, text. */
type LogLine = [number, number, string];

class Race {
  w: World;
  t: Track;
  /** seconds on this track per second of the reference lap */
  S: number;
  /** laps of the reference track per lap of this one, for per-lap rates */
  D: number;
  m: Model;
  modes: Record<string, Mode>;
  rng: RNG;
  dt: number;
  time: number;
  cars: Car[];
  byCode: Record<string, Car>;
  events: LogLine[];
  lapLog: LapRow[];
  scLapsLeft: number;
  scCount: number;
  leaderLaps: number;
  chequered: boolean;
  over: boolean;
  private attempts: Set<string>;
  tyreSeverity: number;
  private wxRng: RNG;
  wx: Weather | null;
  rain: number;
  wet: number;
  ruleOff: boolean;
  private setups: Record<string, SetupEffect>;

  /* track: one of world.tracks; leave out for the reference track the simulator was calibrated on */
  /* setups: what each of the pit wall's cars gains or loses from its set-up (see setup.ts); cars left out run a typical one */
  constructor(world: World, seed?: number | null, dt?: number, track?: Track, setups?: Record<string, SetupEffect>) {
    this.setups = setups || {};
    this.w = world;
    this.t = track || world.track;
    // The model's numbers are per lap of the reference track. S turns its
    // seconds into seconds on this track; D turns its per-lap rates (tyre
    // wear, mistakes, battery) into rates for a lap of this length.
    this.S = world.model.ref_lap_s ? this.t.base_lap_s / world.model.ref_lap_s : 1;
    this.D = world.model.ref_length_m ? this.t.length_m / world.model.ref_length_m : 1;
    this.m = world.model;
    this.modes = world.modes;
    if (seed === undefined || seed === null) seed = (Math.random() * 2 ** 32) >>> 0;
    this.rng = new RNG(seed);
    this.dt = dt || 0.1;
    this.time = 0.0;
    this.cars = [];
    this.byCode = {};
    this.events = [];
    this.lapLog = [];
    this.scLapsLeft = 0;
    this.scCount = 0;
    this.leaderLaps = 0;
    this.chequered = false;
    this.over = false;
    this.attempts = new Set();
    this.tyreSeverity = this.t.tyre_severity;
    if (this.m.race_tyre_sigma && this.m.race_tyre_sigma > 0) this.tyreSeverity *= Math.exp(this.rng.gauss(0, this.m.race_tyre_sigma));
    // weather has its own random stream, so a dry race is the same race with or without it
    this.wxRng = new RNG((Math.imul(seed, 2654435761) ^ 0x5bd1e995) >>> 0);
    if (this.m.weather) Object.assign(WX, this.m.weather.curves || {});
    // each circuit has its own chance of rain; rain_factor is the start screen's "more rain" switch
    const wxOpt = this.m.weather ? Object.assign({}, this.m.weather, {
      rain_chance: Math.min(0.9, (this.t.rain_chance === undefined ? this.m.weather.rain_chance : this.t.rain_chance) * (this.m.weather.rain_factor || 1)) }) : null;
    this.wx = wxOpt ? new Weather(this.wxRng, this.t.laps * this.t.base_lap_s * 1.06, wxOpt) : null;
    this.rain = this.wx ? this.wx.rainAt(0) : 0;
    this.wet = Math.min(1, this.rain * 1.15);
    this.ruleOff = false;
    this._grid();
    if (this.wet > 0.2) this._declareWet(0);
  }

  // ---- setup -----------------------------------------------------
  _expectedPace(d: Driver): number {
    return this.t.base_lap_s + this.S * (carDelta(d.team, this.t) + paceDelta(d, this.m));
  }

  _grid() {
    const m = this.m, rng = this.rng;
    const teamForm: Record<string, number> = {};
    for (const name in this.w.teams) teamForm[name] = rng.gauss(0, m.team_race_sigma_s);
    const quali: [number, Driver, number][] = [];
    for (const d of this.w.drivers) {
      // a car with a known set-up: part of its team's race-to-race swing is now that set-up, not luck
      const fx = this.setups[d.code];
      const form = teamForm[d.team.name] * (fx ? Math.sqrt(1 - fx.explained) : 1) + rng.gauss(0, m.driver_race_sigma_s);
      const q = this._expectedPace(d) + this.S * (form + (fx ? fx.quali_s : 0) + rng.gauss(0, lapSigma(d, m) * m.quali_sigma_factor));
      quali.push([q, d, form]);
    }
    quali.sort((a, b) => a[0] - b[0]);
    quali.forEach(([, d, form], pos) => {
      const fx = this.setups[d.code];
      const wear = wearFactor(d, m) * this.tyreSeverity * this.D * (fx ? fx.wear : 1);
      const c = newCar(d, new Tyres(this.t, this.w.compounds, wear, m, this.S));
      if (fx) { c.setupS = fx.race_s; c.wearMul = fx.wear; c.riskMul = fx.risk; }
      c.dist = -pos * 8.0;
      c.fuel = this.t.fuel_start_kg;
      c.grid = pos + 1;
      c.form = form;
      c.launch = rng.gauss(0, 1);
      c.plan = c.tyres.plan(rng);
      if (this.wet > 0.2) c.plan = [wetLoss("I", this.wet) <= wetLoss("W", this.wet) ? "I" : "W"];
      // strategists do not all read the sky alike: some jump early, some wait
      c.wxBias = this.wx && this.m.weather ? Math.exp(this.wxRng.gauss(0, this.m.weather.call_sigma)) : 1;
      c.compound = c.plan[0];
      this._newSet(c);
      c.launch += m.start_launch_shift[c.compound] || 0.0;
      c.compoundsUsed.add(c.compound);
      c.lapTarget = this._lapTarget(c);
      this._planRetirement(c);
      this.cars.push(c);
      this.byCode[d.code] = c;
    });
    this.log(0, "Grid: " + this.cars.map((c) => c.d.code).join(" "));
  }

  // ---- pace ------------------------------------------------------
  /* Play option (model.tyre_set_sigma, off in the calibrated data): no two
     sets of tyres are the same. A poor set wears faster and gives up
     earlier; the engineer only knows the nominal tyre. */
  _newSet(c: Car): void {
    const sigma = this.m.tyre_set_sigma || 0;
    c.setLife = sigma > 0 ? Math.exp(this.rng.gauss(0, sigma)) : 1.0;
  }

  _compound(c: Car): Compound {
    const comp = this.w.compounds[c.compound];
    if (c.setLife === 1.0) return comp;
    return Object.assign({}, comp, { cliff_lap: comp.cliff_lap * c.setLife, deg_s_per_lap: comp.deg_s_per_lap * (2 - c.setLife) });
  }

  _lapTarget(c: Car): number {
    const m = this.m;
    if (this.scLapsLeft > 0) {
      c.cleanTarget = this.t.base_lap_s * m.sc_pace_factor;
      return c.cleanTarget;
    }
    const mode = this.modes[c.mode];
    const paceBonus = (c.energy > 3 || mode.pace_s > 0) ? mode.pace_s : 0.1;
    const S = this.S, D = this.D;
    const clean = this.t.base_lap_s + S * (carDelta(c.d.team, this.t) + paceDelta(c.d, m) + c.form
      + tyreTime(this._compound(c), c.tyreAge, c.tyreWear, m)
      + c.fuel * this.t.fuel_effect_s_per_kg + paceBonus + c.ease + c.setupS
      + (this.wx ? wetLoss(c.compound, this.wet) : 0));
    c.cleanTarget = clean;
    const risk = this.wx ? wetRisk(c.compound, this.wet) : 1;
    let lt = clean + S * this.rng.gauss(0, lapSigma(c.d, m) * (1 + this.wet));
    if (this.rng.random() < errorProb(c.d, m) * risk * D * c.riskMul) {
      const loss = S * this.rng.uniform(m.error_loss_min_s, m.error_loss_max_s);
      lt += loss;
      this.log(c.lap + 1, `${c.d.code} mistake, loses ${loss.toFixed(1)}s`);
    }
    if (m.disruption_prob && this.rng.random() < m.disruption_prob * D) {
      lt += S * (m.disruption_min_s + this.rng.expovariate(1.0 / m.disruption_mean_s));
    }
    if (c.lap === 0) lt += m.standing_start_s;
    return lt;
  }

  // ---- main loop -------------------------------------------------
  run() {
    while (!this.step()) { /* keep going */ }
    return this.results();
  }

  /* Advance one tick. Returns true when the race is over. */
  step(): boolean {
    if (this.over) return true;
    this.time += this.dt;
    if (this.wx) this._weatherTick();
    const order = this.runningOrder();
    const L = this.t.length_m;
    const sc = this.scLapsLeft > 0;
    let scSpeed = 0, catchupSpeed = 0;
    if (sc) {
      scSpeed = L / (this.t.base_lap_s * this.m.sc_pace_factor);
      catchupSpeed = L / (this.t.base_lap_s * this.m.sc_catchup_factor);
    }
    for (let i = 0; i < order.length; i++) {
      const c = order[i];
      if (c.dnf || c.finished) continue;
      if (c.pitLeft > 0) { c.pitLeft -= this.dt; continue; }
      const ahead = this._carAhead(order, i);
      const speed = sc ? (ahead === null ? scSpeed : catchupSpeed) : L / c.lapTarget;
      const old = c.dist;
      let nw = old + speed * this.dt;
      if (ahead !== null) nw = this._interact(c, ahead, nw);
      c.dist = nw;
      if (c.retireAt !== null && c.dist >= c.retireAt) {
        this._retire(c);
        if (c.dnf) continue;
      }
      const line = (c.lap + 1) * L;
      if (c.dist >= line) {
        const crossed = c.dist > old ? this.time - this.dt * (c.dist - line) / (c.dist - old) : this.time;
        this._lapDone(c, crossed);
      }
    }
    this.over = this.cars.every((c) => c.finished || c.dnf);
    return this.over;
  }

  _weatherTick(): void {
    const o = this.m.weather;
    if (!this.wx || !o) return;
    const was = this.rain;
    this.rain = this.wx.rainAt(this.time);
    const target = Math.min(1, this.rain * 1.15);
    this.wet += target > this.wet ? (target - this.wet) * this.dt / o.wet_tau_s : -Math.min(this.wet - target, this.dt / o.dry_s);
    const lap = this.leaderLaps + 1;
    if (was <= 0.02 && this.rain > 0.02) this.log(lap, "Rain starts");
    if (was > 0.02 && this.rain <= 0.02) this.log(lap, "Rain stops");
    if (this.wet > 0.2 && !this.ruleOff) this._declareWet(lap);
  }

  /* The radar picture for the next `horizon` seconds in steps: expected rain,
     how sure the forecast is, the track wetness that would follow and the
     tyre that would suit it. Built only from the forecast, so it is wrong
     in the same ways the forecast is. */
  weatherOutlook(horizon?: number, step?: number): OutlookStep[] {
    horizon = horizon || 2400; step = step || 120;
    const o = this.m.weather, out: OutlookStep[] = [];
    if (!this.wx || !o) return out;
    const fc = this.wx.forecast(this.time);
    let wet = this.wet;
    for (let x = 0; x < horizon; x += step) {
      const tt = x + step / 2;
      let rain = 0, prob = 0, likely = 0;
      for (const f of fc) {
        let r = 0, p = 0;
        if (f.kind === "raining") {
          if (tt < f.left) { r = Math.max(this.rain, 0.05) * Math.min(1, (f.left - tt) / o.ramp_down_s); p = 1; }
        } else {
          const y = tt - f.eta;
          if (y > 0 && y < f.dur) { r = f.peak * Math.min(1, y / o.ramp_up_s, (f.dur - y) / o.ramp_down_s); p = f.prob; }
        }
        if (r * p > rain * prob) { rain = r; prob = p; }
        if (p >= 0.5) likely = Math.max(likely, r);
      }
      const target = Math.min(1, likely * 1.15);
      wet += target > wet ? (target - wet) * (1 - Math.exp(-step / o.wet_tau_s)) : -Math.min(wet - target, step / o.dry_s);
      const rainTyre = wetLoss("I", wet) <= wetLoss("W", wet) ? "I" : "W";
      out.push({ min: (x + step) / 60, rain, prob, wet, tyre: wetLoss("M", wet) <= wetLoss(rainTyre, wet) ? "dry" : rainTyre });
    }
    return out;
  }

  _declareWet(lap: number): void {
    this.ruleOff = true;
    for (const c of this.cars) c.tyres.free = true;
    this.log(lap, "Track declared wet");
  }

  /* The strategist's weather call at the end of a lap. Returns true when
     the dry-weather plan must not be looked at this lap. */
  _weatherCall(c: Car): boolean {
    const cur = c.compound, onWet = !!WET[cur], lapsLeft = this.t.laps - c.lap, o = this.m.weather;
    if (!o) return false;
    if (lapsLeft <= 1) return onWet;
    if (c.wxHoldUntil && c.lap < c.wxHoldUntil) return onWet || this.wet > 0.15;    // the pit wall said: wait
    // where the track is heading over the next couple of laps, as far as he can tell
    const w = clamp01(this.wet + (Math.min(1, this.rain * 1.15) - this.wet) * o.look_ahead + this.rng.gauss(0, o.read_sigma));
    const b = c.wxBias || 1;
    // a change of tyre type is a big call: with the numbers in favour, a strategist still only commits some laps
    const commits = () => this.rng.random() < o.call_prob;
    const bestWet = wetLoss("I", w) <= wetLoss("W", w) ? "I" : "W";
    const fit = (k: string, later?: Stop[]) => {
      c.plan = replan(c, ([[c.lap, k]] as Stop[]).concat(later || []));
      c.pendingPit = k;
    };
    if (!onWet) {
      if (wetLoss(cur, w) - wetLoss(bestWet, w) > o.to_wet_s * b && commits()) { fit(bestWet); return true; }
      return false;
    }
    if (wetLoss(cur, w) - wetLoss("M", w) > o.to_dry_s * b && this.rain < o.dry_rain_max && commits()) {
      const fp = c.tyres.finishPlan(lapsLeft, c.compoundsUsed);
      fit(fp[0], fp[1].map(([n, k]): Stop => [c.lap + n, k]));
    } else if (bestWet !== cur && wetLoss(cur, w) - wetLoss(bestWet, w) > o.swap_wet_s * b) fit(bestWet);
    else if (c.tyreWear > this.w.compounds[cur].cliff_lap + 2 && lapsLeft > 4) fit(cur);
    return true;
  }

  runningOrder(): Car[] {
    const key = (c: Car): [number, number, number] => c.finished ? [0, -c.lap, c.finishT] : c.dnf ? [2, -c.dist, 0] : [1, -c.dist, 0];
    return this.cars.map((c): [[number, number, number], Car] => [key(c), c])
      .sort((a, b) => a[0][0] - b[0][0] || a[0][1] - b[0][1] || a[0][2] - b[0][2])
      .map((x) => x[1]);
  }

  _carAhead(order: Car[], i: number): Car | null {
    for (let j = i - 1; j >= 0; j--) {
      const a = order[j];
      if (!a.dnf && !a.finished && a.pitLeft <= 0) return a;
    }
    return null;
  }

  _carBehind(order: Car[], i: number): Car | null {
    for (let j = i + 1; j < order.length; j++) {
      const a = order[j];
      if (!a.dnf && !a.finished && a.pitLeft <= 0) return a;
    }
    return null;
  }

  gapS(behind: Car, ahead: Car): number {
    return (ahead.dist - behind.dist) / (this.t.length_m / behind.lapTarget);
  }

  _interact(c: Car, ahead: Car, nw: number): number {
    const m = this.m;
    if (this.scLapsLeft > 0) return Math.max(c.dist, Math.min(nw, ahead.dist - m.sc_queue_gap_m));
    if (nw < ahead.dist - FOLLOW_GAP_M) return nw;
    if (ahead.letBy && ahead.letBy.code === c.d.code) {
      // team order: the car ahead moves over and does not fight back
      ahead.noAttack = { code: c.d.code, until: ahead.lap + 6 };
      ahead.letBy = null;
      this.log(c.lap + 1, `${ahead.d.code} lets ${c.d.code} through`);
      return Math.max(nw, ahead.dist + PASS_GAP_M);
    }
    if (c.noAttack && c.noAttack.code === ahead.d.code) {
      if (c.lap < c.noAttack.until) return ahead.dist - FOLLOW_GAP_M;
      c.noAttack = null;
    }
    const key = `${c.d.code}|${ahead.d.code}|${c.lap}`;
    if (this.attempts.has(key)) return ahead.dist - FOLLOW_GAP_M;
    this.attempts.add(key);
    let success: boolean;
    if (c.lap === 0 && m.start_margin_sigma !== null && m.start_margin_sigma !== undefined) {
      success = c.launch < ahead.launch - m.start_margin_sigma;
    } else {
      const adv = (ahead.cleanTarget - c.cleanTarget) / this.S;
      const threshold = m.overtake_threshold_base_s + this.t.overtake_difficulty * m.overtake_threshold_per_difficulty_s;
      const p = m.overtake_base + Math.max(0.0, adv - threshold) * m.overtake_per_s
        + m.overtake_drs_bonus * this.t.drs_zones
        + (c.d.racecraft - ahead.d.racecraft) / 100 * m.overtake_racecraft;
      const lunge = c.lungeUntil > c.lap;
      success = this.rng.random() < Math.max(m.overtake_min, Math.min(m.overtake_max, p + (lunge ? m.lunge_bonus : 0)));
      if (lunge && !success) {
        // a move that did not come off: sometimes it costs time, now and then the race
        const x = this.rng.random();
        if (x < m.lunge_crash_prob) {
          c.retireKind = "crash";
          c.retireAt = c.dist;
          this.log(c.lap + 1, `${c.d.code} lunges at ${ahead.d.code} and hits the wall`);
        } else if (x < m.lunge_crash_prob + m.lunge_lockup_prob) {
          const loss = this.rng.uniform(1.5, 3.5);
          c.lapTarget += loss;
          c.tyreWear += 1.5;
          this.log(c.lap + 1, `${c.d.code} locks up attacking ${ahead.d.code}, loses ${loss.toFixed(1)}s`);
        }
      }
    }
    if (!success) return ahead.dist - FOLLOW_GAP_M;
    c.overtakes += 1;
    this.attempts.add(`${ahead.d.code}|${c.d.code}|${ahead.lap}`);
    this.log(c.lap + 1, `${c.d.code} passes ${ahead.d.code}`);
    return Math.max(nw, ahead.dist + PASS_GAP_M);
  }

  // ---- lap events ------------------------------------------------
  _lapDone(c: Car, now: number): void {
    const lapTime = now - c.lapStartT;
    c.lapTimes.push(lapTime);
    c.lap += 1;
    c.lapStartT = now;
    c.row = [c.d.code, c.d.team.name, c.lap, lapTime, c.compound, c.tyreAge + 1, c.stops + 1,
      false, c.scSeen || this.scLapsLeft > 0, now, c.pitOutLap];
    this.lapLog.push(c.row);
    c.scSeen = false;
    c.pitOutLap = false;

    const m = this.m;
    const order = this.runningOrder();
    const idx = order.indexOf(c);
    const ahead = this._carAhead(order, idx);
    const behind = this._carBehind(order, idx);
    const gapAhead = ahead !== null ? this.gapS(c, ahead) : null;
    const gapBehind = behind !== null ? this.gapS(behind, c) : null;
    c.gapAhead = gapAhead; c.gapBehind = gapBehind;
    c.aheadCode = ahead ? ahead.d.code : null; c.behindCode = behind ? behind.d.code : null;
    const inDirty = gapAhead !== null && gapAhead < m.dirty_air_gap_s;
    const mode = this.modes[c.mode];
    let wear = wearFactor(c.d, m) * this.tyreSeverity * this.D * c.wearMul * mode.wear * (inDirty ? m.dirty_air_wear : 1.0);
    if (c.ease > 0) wear *= 1 - m.manage_wear_saving * c.ease / m.manage_max_s;
    if (WET[c.compound] && this.m.weather) wear *= 1 + this.m.weather.rain_tyre_dry_wear * (1 - this.wet);       // rain tyres tear themselves up on a drying track
    c.tyreAge += 1;
    c.tyreWear += wear;
    c.fuel = Math.max(0.0, c.fuel - this.t.fuel_burn_kg_per_lap);
    c.energy = Math.max(0.0, Math.min(100.0, c.energy + mode.energy * this.D));

    if (c.letBy && c.lap >= c.letBy.until) c.letBy = null;
    if (c.lap > this.leaderLaps) {
      this.leaderLaps = c.lap;
      this._leaderLap();
    }
    if (this.chequered) {
      c.finished = true;
      c.finishT = now;
      return;
    }
    this._planRetirement(c);
    this._aiPit(c);
    if (c.pendingPit) this._pit(c);
    c.ease = this._ease(c, gapAhead, gapBehind);
    let lt = this._lapTarget(c);
    if (inDirty && ahead && this.scLapsLeft === 0) lt += this.S * m.dirty_air_loss_s * (1 - this.gapS(c, ahead));
    c.lapTarget = lt;
    if (this.scLapsLeft > 0) c.scSeen = true;
  }

  _ease(c: Car, gapAhead: number | null, gapBehind: number | null): number {
    const m = this.m;
    if (m.manage_max_s <= 0 || c.manual || this.scLapsLeft > 0 || c.pitLeft > 0) return 0.0;
    if (gapAhead !== null && gapAhead < m.manage_gap_ahead_s) return 0.0;
    let target: number;
    if (gapBehind === null) target = m.manage_max_s;
    else {
      const surplus = gapBehind - m.manage_gap_behind_s;
      if (surplus <= 0) return 0.0;
      target = Math.min(m.manage_max_s, surplus * m.manage_gain);
    }
    return Math.min(target, c.ease + m.manage_step_s);
  }

  _planRetirement(c: Car): void {
    const t = this.t;
    c.retireAt = null; c.retireKind = "";
    let crashP = errorProb(c.d, this.m) * this.D * c.riskMul * t.crash_share_of_errors * (this.wx ? wetRisk(c.compound, this.wet) : 1);
    if (c.lap === 0) crashP *= t.first_lap_crash_factor;
    if (this.scLapsLeft === 0 && this.rng.random() < crashP) c.retireKind = "crash";
    else if (this.rng.random() < 1 - Math.pow(c.d.team.reliability, 1 / t.laps)) c.retireKind = "mechanical";
    if (c.retireKind) c.retireAt = (c.lap + this.rng.random()) * t.length_m;
  }

  _retire(c: Car): void {
    const t = this.t, kind = c.retireKind, lap = c.lap + 1;
    c.retireAt = null;
    if (kind === "crash" && this.scLapsLeft > 0) return;
    c.dnf = `${kind}, lap ${lap}`;
    this.log(lap, `${c.d.code} retires (${kind})`);
    let p: number;
    if (kind === "crash") {
      const near = this.cars.filter((o) => o !== c && !(o.dnf || o.finished) && o.pitLeft <= 0
        && Math.abs(o.dist - c.dist) <= COLLISION_RANGE_M);
      if (near.length && this.rng.random() < t.collision_prob) {
        let other = near[0];
        for (const o of near) if (Math.abs(o.dist - c.dist) < Math.abs(other.dist - c.dist)) other = o;
        other.retireAt = null;
        other.dnf = `collision, lap ${other.lap + 1}`;
        this.log(lap, `${other.d.code} retires (collision with ${c.d.code})`);
      }
      p = t.sc_prob_after_crash * (c.lap === 0 ? t.first_lap_sc_factor : 1.0);
    } else p = t.sc_prob_after_failure;
    if (this.rng.random() < p) this._startSc(lap, kind === "crash" ? "crash" : "stopped car");
  }

  _leaderLap(): void {
    const lap = this.leaderLaps;
    if (lap >= this.t.laps) {
      this.chequered = true;
      this.log(lap, "Chequered flag");
      return;
    }
    if (this.scLapsLeft > 0) {
      this.scLapsLeft -= 1;
      if (this.scLapsLeft === 0) {
        this.log(lap, "Safety car in, racing resumes");
        for (const car of this.cars) if (!(car.dnf || car.finished)) car.lapTarget = this._lapTarget(car);
      }
    } else if (lap > 1 && this.rng.random() < this.t.sc_prob_per_lap) this._startSc(lap, "incident");
  }

  _startSc(lap: number, why: string): void {
    if (this.scLapsLeft > 0 || this.chequered) return;
    const weights = this.m.sc_laps_weights;
    const keys = Object.keys(weights);
    this.scLapsLeft = parseInt(this.rng.choices(keys, keys.map((k) => weights[k])), 10);
    this.scCount += 1;
    for (const car of this.cars) { car.scSeen = true; car.scCalled = false; }
    this.log(lap, `Safety car (${why})`);
  }

  _aiPit(c: Car): void {
    if (c.pendingPit || !c.auto) return;
    if (this.wx && this._weatherCall(c)) return;
    const lapsLeft = this.t.laps - c.lap;
    const nxt = c.plan.length > 1 + c.stops ? (c.plan[1 + c.stops] as Stop) : null;
    if (this.scLapsLeft > 0 && !c.scCalled && this.wet < 0.15) {
      c.scCalled = true;
      const call = c.tyres.safetyCarCall(c.compound, c.tyreAge, c.lap, stopsToCome(c), c.compoundsUsed);
      if (call) {
        const [comp, later] = call;
        c.plan = replan(c, ([[c.lap, comp]] as Stop[]).concat(later));
        c.pendingPit = comp;
        return;
      }
    }
    if (nxt && c.lap >= nxt[0]) { c.pendingPit = nxt[1]; return; }
    const comp = this._compound(c);
    if (c.tyreWear > comp.cliff_lap + 3 && lapsLeft > 5) {
      const option = c.tyres.restOfRace(lapsLeft, c.compoundsUsed);
      if (option) {
        const [, now, later] = option;
        c.plan = replan(c, ([[c.lap, now]] as Stop[]).concat(later.map(([n, k]): Stop => [c.lap + n, k])));
        c.pendingPit = now;
      } else c.pendingPit = c.tyres.hardest;
      return;
    }
    if (!nxt && c.compoundsUsed.size < 2 && lapsLeft <= 3 && !this.ruleOff) c.pendingPit = "S";
  }

  _pit(c: Car): void {
    const m = this.m, fit = c.pendingPit;
    if (fit === null) return;
    if (c.playerCall) {
      // the pit wall chose the tyre: the engineer re-plans the rest of the race around it
      const lapsLeft = this.t.laps - c.lap;
      const later = WET[fit] ? [] : c.tyres.finishPlan(lapsLeft, c.compoundsUsed, fit)[1].map(([n, k]): Stop => [c.lap + n, k]);
      c.plan = replan(c, ([[c.lap, fit]] as Stop[]).concat(later));
      c.playerCall = false;
    }
    const loss = this.t.pit_loss_s * (this.scLapsLeft > 0 ? this.t.pit_loss_sc_factor : 1.0);
    const base = m.pit_stationary_base_s;
    let stationary = base + (1 - c.d.team.pit_crew) * m.pit_crew_spread_s + Math.abs(this.rng.gauss(0, m.pit_sigma_s));
    const crew = this.crewOdds(c.d.team);
    if (c.fastStop) stationary = Math.max(1.8, stationary - crew.fastGain);
    if (this.rng.random() < (c.fastStop ? crew.fastErr : crew.safeErr)) {
      stationary += m.pit_fumble_min_s + this.rng.expovariate(1.0 / m.pit_fumble_mean_s);
      this.log(c.lap, `${c.d.code} slow stop`);
    }
    if (this.rng.random() < m.pit_holdup_prob) {
      stationary += m.pit_holdup_min_s + this.rng.expovariate(1.0 / m.pit_holdup_mean_s);
      this.log(c.lap, `${c.d.code} held in the pits`);
    }
    c.pitLeft = loss + stationary - base;
    c.pitTotal = c.pitLeft;
    this.log(c.lap, `${c.d.code} pits: ${c.compound}(${c.tyreAge}) -> ${fit}, ${stationary.toFixed(1)}s stop`);
    if (c.row !== null) c.row[7] = true;
    c.pitOutLap = true;
    c.compound = fit;
    c.compoundsUsed.add(c.compound);
    c.tyreAge = 0;
    c.tyreWear = 0.0;
    this._newSet(c);
    c.stops += 1;
    c.pendingPit = null;
  }

  // ---- live orders from the pit wall -------------------------------
  /* Box at the end of the current lap for the given compound. */
  orderPit(code: string, compound: string): boolean {
    const c = this.byCode[code];
    if (!c || c.dnf || c.finished || !this.w.compounds[compound] || this.chequered) return false;
    c.pendingPit = compound;
    c.playerCall = true;
    this.log(c.lap + 1, `[pit wall] ${code}: box this lap for ${compound}`);
    return true;
  }

  cancelPit(code: string): boolean {
    const c = this.byCode[code];
    if (!c || !c.pendingPit) return false;
    c.pendingPit = null;
    c.playerCall = false;
    this.log(c.lap + 1, `[pit wall] ${code}: stay out`);
    return true;
  }

  /* Running mode. "standard" hands pace management back to the driver. */
  setMode(code: string, mode: string): boolean {
    const c = this.byCode[code];
    if (!c || c.dnf || c.finished || !this.modes[mode] || mode === c.mode) return false;
    if (this.scLapsLeft === 0 && c.pitLeft <= 0) {
      const change = this.S * (this.modes[mode].pace_s - this.modes[c.mode].pace_s - (mode === "standard" ? 0 : c.ease));
      c.lapTarget += change;
      c.cleanTarget += change;
    }
    if (mode !== "standard") c.ease = 0.0;
    c.mode = mode;
    c.manual = mode !== "standard";
    this.log(c.lap + 1, `[pit wall] ${code}: mode ${mode}`);
    return true;
  }

  /* true: the engineer calls the stops; false: only the pit wall does. */
  setAuto(code: string, on: boolean): boolean {
    const c = this.byCode[code];
    if (!c) return false;
    c.auto = !!on;
    this.log(c.lap + 1, `[pit wall] ${code}: strategy ${on ? "engineer" : "manual"}`);
    return true;
  }

  /* Weather: the pit wall tells the engineer not to change tyre type at the end of this lap. */
  weatherHold(code: string): boolean {
    const c = this.byCode[code];
    if (!c) return false;
    c.wxHoldUntil = c.lap + 2;
    if (c.pendingPit && !c.playerCall) c.pendingPit = null;
    this.log(c.lap + 1, `[pit wall] ${code}: stay out`);
    return true;
  }

  wetLossOf(k: string, w?: number): number { return wetLoss(k, w === undefined ? this.wet : w); }
  wetRiskOf(k: string, w?: number): number { return wetRisk(k, w === undefined ? this.wet : w); }
  isWetTyre(k: string): boolean { return !!WET[k]; }

  /* How likely a stop goes wrong. With the crew model (play option) it
     depends on the crew's skill and on how well they work together; a
     quick stop gains more with a skilled crew and risks more with a crew
     that is not used to one another. */
  crewOdds(team: Team): CrewOdds {
    const m = this.m;
    if (!m.crew_model) return { safeErr: m.pit_fumble_prob, fastErr: m.pit_fumble_prob * m.fast_stop_risk_factor, fastGain: m.fast_stop_gain_s, skill: team.pit_crew, cohesion: null, holdup: m.pit_holdup_prob };
    const skill = team.pit_crew, coh = team.crew_cohesion === undefined ? 0.7 : team.crew_cohesion;
    const rel = Math.max(0.4, Math.min(2.5, 1 + 4 * (0.85 - skill) + 2 * (0.7 - coh)));
    const safeErr = m.pit_fumble_prob * rel;
    return { safeErr, fastErr: Math.min(0.5, safeErr * (1.5 + 2.5 * (1 - coh))), fastGain: 0.4 + 0.6 * skill, skill, cohesion: coh, holdup: m.pit_holdup_prob };
  }

  /* Chance per lap that this car gets past the one ahead, normally and when lunging. */
  passChance(code: string): PassChance | null {
    const c = this.byCode[code], m = this.m;
    if (!c || c.dnf || c.finished) return null;
    const order = this.runningOrder(), ahead = this._carAhead(order, order.indexOf(c));
    if (!ahead) return null;
    const adv = (ahead.cleanTarget - c.cleanTarget) / this.S;
    const threshold = m.overtake_threshold_base_s + this.t.overtake_difficulty * m.overtake_threshold_per_difficulty_s;
    const p = m.overtake_base + Math.max(0.0, adv - threshold) * m.overtake_per_s + m.overtake_drs_bonus * this.t.drs_zones
      + (c.d.racecraft - ahead.d.racecraft) / 100 * m.overtake_racecraft;
    const cap = (x: number) => Math.max(m.overtake_min, Math.min(m.overtake_max, x));
    return { ahead: ahead.d.code, base: cap(p), lunge: cap(p + m.lunge_bonus), crash: m.lunge_crash_prob, lock: m.lunge_lockup_prob };
  }

  /* Risk order: the driver throws the car at every chance to pass, for `laps` laps (0 calls it off). */
  orderLunge(code: string, laps: number): boolean {
    const c = this.byCode[code];
    if (!c || c.dnf || c.finished) return false;
    c.lungeUntil = laps > 0 ? c.lap + laps : 0;
    this.log(c.lap + 1, laps > 0 ? `[pit wall] ${code}: lunge ${laps}` : `[pit wall] ${code}: lunge off`);
    return true;
  }

  /* Risk order: the crew goes for a quick stop. */
  setFastStop(code: string, on: boolean): boolean {
    const c = this.byCode[code];
    if (!c) return false;
    c.fastStop = !!on;
    return true;
  }

  /* Replace the engineer's future stops: [[lap, compound], ...]. */
  setPlan(code: string, later: Stop[]): boolean {
    const c = this.byCode[code];
    if (!c || c.dnf || c.finished) return false;
    c.plan = replan(c, later.map(([lap, k]): Stop => [lap, k]));
    c.pendingPit = null;
    c.playerCall = false;
    return true;
  }

  /* Stay out under this safety car: the engineer will not call a cheap stop. */
  stayOut(code: string): boolean {
    const c = this.byCode[code];
    if (!c) return false;
    c.scCalled = true;
    if (c.pendingPit && !c.playerCall) c.pendingPit = null;
    this.log(c.lap + 1, `[pit wall] ${code}: stay out`);
    return true;
  }

  mateOf(code: string): Car | null {
    const c = this.byCode[code];
    return c ? this.cars.find((o) => o !== c && o.d.team === c.d.team) || null : null;
  }

  /* Team order: ask `code` to let its team-mate through. A driver can refuse
     (more likely the more aggressive he is, and when a podium is at stake). */
  orderLetBy(code: string): "ok" | "refused" | "na" {
    const c = this.byCode[code], mate = this.mateOf(code);
    if (!c || !mate || c.dnf || c.finished || mate.dnf || mate.finished) return "na";
    const pos = this.runningOrder().indexOf(c) + 1;
    const refuse = 0.35 * c.d.aggression / 100 + (pos <= 3 && this.t.laps - c.lap <= 8 ? 0.2 : 0);
    this.log(c.lap + 1, `[pit wall] ${code}: let ${mate.d.code} through`);
    if (this.rng.random() < refuse) {
      this.log(c.lap + 1, `[radio] ${code}: refuses team order`);
      return "refused";
    }
    c.letBy = { code: mate.d.code, until: c.lap + 3 };
    if (this.scLapsLeft === 0 && c.pitLeft <= 0) c.lapTarget += 1.0;     // he lifts to let the other car close up
    return "ok";
  }

  // ---- output ----------------------------------------------------
  log(lap: number, text: string): void { this.events.push([this.time, lap, text]); }

  /* Everything a screen needs, in running order. */
  snapshot() {
    const order = this.runningOrder();
    const L = this.t.length_m, leader = order[0];
    const cars = order.map((c, i) => {
      let gap: number | null = null, lapsDown = 0;
      if (i > 0 && !c.dnf) {
        if (c.finished && leader.finished) {
          lapsDown = leader.lap - c.lap;
          gap = c.finishT - leader.finishT;
        } else {
          const d = leader.dist - c.dist;
          lapsDown = leader.finished ? leader.lap - c.lap : Math.floor(d / L);
          gap = d / (L / c.lapTarget);
        }
      }
      const comp = this.w.compounds[c.compound];
      const n = c.lapTimes.length;
      return {
        code: c.d.code, num: c.d.num, team: c.d.team.name, player: c.d.player, pos: i + 1, grid: c.grid,
        frac: ((c.dist % L) + L) % L / L, dist: c.dist, lap: c.lap, gap, lapsDown,
        compound: c.compound, tyreAge: c.tyreAge, wear: c.tyreWear / comp.cliff_lap,
        lapsToCliff: Math.max(0, (comp.cliff_lap - c.tyreWear) / (c.tyres.wearPerLap * this.modes[c.mode].wear)),
        inPit: c.pitLeft > 0, pitLeft: c.pitLeft, pitTotal: c.pitTotal || 0, dnf: c.dnf, finished: c.finished,
        last: n ? c.lapTimes[n - 1] : null, best: n > 1 ? Math.min(...c.lapTimes.slice(1)) : null,
        stops: c.stops, mode: c.mode, manual: c.manual, auto: c.auto, energy: c.energy, fuel: c.fuel,
        pendingPit: c.pendingPit, plan: c.plan, used: Array.from(c.compoundsUsed), ease: c.ease,
        gapAhead: c.gapAhead === undefined ? null : c.gapAhead, gapBehind: c.gapBehind === undefined ? null : c.gapBehind,
        aheadCode: c.aheadCode || null, behindCode: c.behindCode || null, overtakes: c.overtakes,
        pitOut: c.pitOutLap, fastStop: c.fastStop, lunge: c.lungeUntil > c.lap ? c.lungeUntil - c.lap : 0,
        crew: c.d.player ? this.crewOdds(c.d.team) : null,
        life: c.tyres.life, letBy: c.letBy ? c.letBy.code : null,
      };
    });
    return {
      time: this.time, lap: Math.min(this.t.laps, this.leaderLaps + (this.chequered ? 0 : 1)), laps: this.t.laps,
      sc: this.scLapsLeft > 0, scLapsLeft: this.scLapsLeft, chequered: this.chequered, over: this.over,
      tyreSeverity: this.tyreSeverity, cars,
      weather: !!this.wx, rain: this.rain, wet: this.wet, ruleOff: this.ruleOff, forecast: this.wx ? this.wx.forecast(this.time) : [], outlook: this.wx ? this.weatherOutlook() : null,
    };
  }

  results() {
    const order = this.runningOrder();
    const winner = order[0];
    return order.map((c, i) => ({
      pos: i + 1, code: c.d.code, team: c.d.team.name, dnf: c.dnf, laps: c.lap, grid: c.grid,
      gapS: (!c.dnf && c.lap === winner.lap) ? c.finishT - winner.finishT : null,
      lapsDown: winner.lap - c.lap, time: c.finishT, stops: c.stops, overtakes: c.overtakes,
      best: c.lapTimes.length > 1 ? Math.min(...c.lapTimes.slice(1)) : null,
      twoCompounds: c.compoundsUsed.size >= 2 || !!c.dnf || this.ruleOff,
    }));
  }
}

export { Race, Tyres, RNG, Weather, makeWorld, tyreTime, wetLoss, wetRisk, WET, carDelta };
export type Snapshot = ReturnType<Race["snapshot"]>;
export type CarView = Snapshot["cars"][number];
export type Result = ReturnType<Race["results"]>[number];
