/* Car set-up: what each adjustment does to the lap, by type of corner.
 *
 * This is a manager's model, not a physics engine. Each adjustment acts on a
 * few quantities a race engineer talks about (downforce, drag, ride height
 * against the bumps, mechanical grip, balance) and those act on the four kinds
 * of lap time the car model already has: slow corners, fast corners, straights
 * and traction out of corners. Nothing says "the best wing here is 7": the
 * best set-up falls out of the track's mix of corners, its bumps and heat, the
 * weekend's conditions, the fuel in the car and the driver's taste.
 *
 * All numbers here are design values. No real data set measures set-up
 * quality, so they are only bounded by one real figure: a team's pace moves
 * about 0.3 s a lap from race to race for all reasons together.
 */
import { RNG } from "./engine";
import type { Driver, Track } from "./types";

/** The eight adjustments, each a click from 1 to 11. */
export interface Setup {
  /** front wing angle: more = more front downforce */
  fw: number;
  /** rear wing angle: more = more downforce and more drag */
  rw: number;
  /** ride height: more = higher car */
  rh: number;
  /** springs and anti-roll bars: more = stiffer */
  stiff: number;
  /** camber and toe: more = more aggressive */
  camber: number;
  /** brake balance: more = further forward */
  bb: number;
  /** differential: more = more locked */
  diff: number;
  /** tyre pressure above the legal minimum: 1 = at the minimum */
  press: number;
}

export const SETUP_KEYS = ["fw", "rw", "rh", "stiff", "camber", "bb", "diff", "press"] as const;
export type SetupKey = (typeof SETUP_KEYS)[number];
export const CLICK_MIN = 1, CLICK_MAX = 11;

/** The kinds of lap time, as in a track's weights. */
export const SECTORS = ["low_speed", "high_speed", "straight", "traction"] as const;
export type Sector = (typeof SECTORS)[number];

/** What the weekend is like; drawn once per race weekend and hidden from the player. */
export interface Conditions {
  /** 0 = cool, 1 = very hot */
  heat: number;
  /** 0 = smooth, 1 = very bumpy with high kerbs */
  bumps: number;
  /** headwind on the main straight, -1 to 1 */
  wind: number;
  /** where this car's true zero sits for each adjustment, in clicks/5 (differs per save and per team) */
  offsets: Record<SetupKey, number>;
}

export interface Evaluation {
  /** seconds a lap, lower is better; only differences between set-ups mean anything */
  time: number;
  /** the same, split by kind of lap time */
  sectors: Record<Sector, number>;
  /** tyre wear multiplier before it is compared with the field */
  wear: number;
  /** mistake multiplier before it is compared with the field */
  risk: number;
  /** balance: above 0 understeer, below 0 oversteer */
  balance: number;
  /** how hard the car hits the ground, 0 = never */
  bottoming: number;
  drag: number;
  downforce: number;
}

/** Overall size of set-up effects on lap time (design value; see the note at the top). */
const SCALE = 0.7;
/** How far, in clicks, a perfect engineer's first set-up is from the best. */
const START_MISS = 1.7;
const u = (click: number) => (click - 6) / 5;                 // click 1..11 → -1..1
const clampClick = (x: number) => Math.max(CLICK_MIN, Math.min(CLICK_MAX, Math.round(x)));

/** How the driver likes the car: above 0 he wants a stable, understeering car; below 0 a pointy one. */
export function driverTaste(d: Driver): number {
  // aggressive drivers live with a loose rear; smooth tyre managers want it planted
  return Math.max(-0.3, Math.min(0.3, (d.tyre_mgmt - d.aggression) / 100 * 0.6));
}

/** How well the driver can say what the car is doing, 0 to 1. */
export function feedbackQuality(d: Driver): number {
  return Math.max(0.2, Math.min(0.98, (0.3 * d.consistency + 0.7 * (d.sense === undefined ? 70 : d.sense)) / 100));
}

export function weekend(track: Track, seed: number, teamName: string): Conditions {
  // one stream for the weather of the weekend, one for this team's car
  const wr = new RNG((Math.imul(seed, 40503) ^ 0x2545f491) >>> 0);
  let h = 2166136261;
  for (const ch of teamName + "|" + (track.id || track.name || "")) h = Math.imul(h ^ ch.charCodeAt(0), 16777619);
  const cr = new RNG((h ^ Math.imul(seed, 2246822519)) >>> 0);
  const offsets = {} as Record<SetupKey, number>;
  for (const k of SETUP_KEYS) offsets[k] = cr.uniform(-0.14, 0.14);
  return {
    heat: Math.max(0, Math.min(1, (track.heat === undefined ? 0.5 : track.heat) + wr.gauss(0, 0.12))),
    bumps: track.bumps === undefined ? 0.4 : track.bumps,
    wind: Math.max(-1, Math.min(1, wr.gauss(0, 0.45))),
    offsets,
  };
}

/** fuel: 0 = empty (qualifying), 1 = full tank (race start). */
export function evaluate(s: Setup, track: Track, cond: Conditions, d: Driver, fuel: number): Evaluation {
  const o = cond.offsets;
  const fw = u(s.fw) + o.fw, rw = u(s.rw) + o.rw, rh = u(s.rh) + o.rh, st = u(s.stiff) + o.stiff;
  const cam = u(s.camber) + o.camber, bb = u(s.bb) + o.bb, df = u(s.diff) + o.diff, pr = u(s.press) + o.press;
  let total = 0;
  for (const k of SECTORS) total += track.weights[k] || 0;
  const share = (k: Sector) => (track.weights[k] || 0) / total;

  // aerodynamics: wings and a low car make downforce; wings make drag
  const downforce = 0.5 + 0.20 * (0.45 * fw + 0.55 * rw) - 0.14 * rh;
  const drag = 0.5 + 0.30 * (0.35 * fw + 0.65 * rw);
  const aero = 1 - Math.exp(-2.4 * Math.max(0, downforce));          // each extra bit of downforce is worth less
  // the floor: a low car on a bumpy track with a full tank hits the ground; stiff springs hold it up
  const height = (rh + 1) / 2;
  const need = 0.22 + 0.42 * cond.bumps + 0.16 * fuel - 0.16 * (st + 1) / 2;
  const bottoming = Math.max(0, need - height);
  // mechanical grip: soft springs ride kerbs and bumps and find grip in slow corners
  const mech = -st * (0.22 + 0.45 * cond.bumps);
  // too soft and the car rolls and floats; too stiff and it skips: either way the driver loses precision
  const sloppy = 0.4 * st * st;
  // camber gives cornering grip up to a point, and costs straight-line grip
  const camGrip = 0.5 * cam - 0.35 * cam * cam;
  // pressure: the legal minimum grips best but runs the tyre hot
  const pressGrip = -0.22 * pr;
  const overheat = Math.max(0, (0.35 + 0.9 * cond.heat) * (0.3 - pr) * 0.5 + 0.25 * st * cond.heat);
  // differential: lock helps drive out of corners, with a limit
  const drive = 0.35 * df - 0.4 * df * df;
  // balance: front wing against rear wing, plus what the diff, the brakes and the springs do on the way in
  const balance = 0.75 * (0.55 * rw - 0.45 * fw) + 0.28 * df + 0.22 * bb + 0.10 * st + 0.10 * (share("high_speed") - 0.3);
  const off = balance - driverTaste(d);
  // brakes: the best balance moves forward as the track gets grippier at the front (more slow corners)
  const brakeBest = -0.1 + 0.5 * (share("low_speed") - 0.3);
  const braking = (bb - brakeBest) * (bb - brakeBest);

  const sectors: Record<Sector, number> = {
    low_speed: share("low_speed") * (-1.5 * aero - 1.1 * mech - 0.8 * camGrip - 0.7 * pressGrip + sloppy + 1.6 * off * off + 0.9 * braking + 2.4 * bottoming),
    high_speed: share("high_speed") * (-3.4 * aero - 0.35 * st - 1.0 * camGrip - 0.6 * pressGrip + sloppy + 2.2 * off * off + 3.0 * bottoming),
    straight: share("straight") * (3.1 * (drag - 0.5) * (1 + 0.3 * cond.wind) + 0.35 * Math.max(0, cam) + 4.0 * bottoming),
    traction: share("traction") * (-1.0 * mech - 1.3 * drive + 0.7 * Math.max(0, cam) - 0.5 * pressGrip + 0.8 * Math.max(0, -off)),
  };
  let time = 0;
  for (const k of SECTORS) { sectors[k] *= SCALE; time += sectors[k]; }
  // tyres: sliding wears them (either end), camber and heat too; a soft, low-pressure tyre overheats
  const wear = 1 + 0.45 * Math.abs(off) + 0.16 * Math.max(0, cam) * (1 + cond.heat) + 0.5 * overheat + 0.10 * Math.max(0, -pressGrip - 0.1);
  // mistakes: a loose rear and a car that hits the ground are the ones that bite
  const risk = 1 + 1.6 * Math.max(0, -off - 0.1) + 2.5 * bottoming;
  return { time, sectors, wear, risk, balance, bottoming, drag, downforce };
}

/** What a set-up costs over a race stint: lap time plus the laps the tyres give up. */
const raceCost = (e: Evaluation) => e.time + 0.9 * (e.wear - 1) + 0.25 * (e.risk - 1);

export function middle(): Setup {
  return { fw: 6, rw: 6, rh: 6, stiff: 6, camber: 6, bb: 6, diff: 6, press: 6 };
}

const bestCache = new WeakMap<Conditions, Map<string, Setup>>();

/** The best set-up for a purpose, found by moving one or two adjustments a click at a time. Hidden from the player. */
export function best(track: Track, cond: Conditions, d: Driver, purpose: "quali" | "race"): Setup {
  let cache = bestCache.get(cond);
  if (!cache) bestCache.set(cond, cache = new Map());
  const key = `${track.id || track.name}|${d.code}|${purpose}`;
  const hit = cache.get(key);
  if (hit) return { ...hit };
  const cost = (s: Setup) => purpose === "quali" ? evaluate(s, track, cond, d, 0.05).time : raceCost(evaluate(s, track, cond, d, 0.6));
  const s = middle();
  let now = cost(s);
  const ok = (v: number) => v >= CLICK_MIN && v <= CLICK_MAX;
  for (let pass = 0; pass < 40; pass++) {
    let moved = false;
    for (let a = 0; a < SETUP_KEYS.length; a++) for (let b = a; b < SETUP_KEYS.length; b++) {
      const ka = SETUP_KEYS[a], kb = SETUP_KEYS[b];
      for (const da of [-1, 1]) for (const db of a === b ? [0] : [-1, 1]) {
        if (!ok(s[ka] + da) || !ok(s[kb] + db)) continue;
        s[ka] += da; s[kb] += db;
        const c = cost(s);
        if (c < now - 1e-9) { now = c; moved = true; } else { s[ka] -= da; s[kb] -= db; }
      }
    }
    if (!moved) break;
  }
  cache.set(key, { ...s });
  return s;
}

/** What a set-up does to the car in the race engine, against a typical rival's set-up. */
export interface SetupEffect {
  /** seconds a lap in qualifying; below 0 is better than a typical team */
  quali_s: number;
  /** seconds a lap in the race */
  race_s: number;
  /** tyre wear multiplier, 1 = typical */
  wear: number;
  /** mistake multiplier, 1 = typical */
  risk: number;
  /** share of the team's race-to-race pace swing that set-up explains (the engine shrinks its random draw by this) */
  explained: number;
}

interface Reference { quali: number; race: number; wear: number; risk: number; qualiBest: number; raceBest: number; raceSd: number }

/* How good a typical rival's set-up is: his engineers start from a sensible
   compromise and miss each adjustment by a click or so. */
function reference(track: Track, cond: Conditions, d: Driver, seed: number): Reference {
  const q = best(track, cond, d, "quali"), r = best(track, cond, d, "race");
  const rng = new RNG((Math.imul(seed, 668265263) ^ 0x1b873593) >>> 0);
  const qualiBest = evaluate(q, track, cond, d, 0.05).time, raceBest = evaluate(r, track, cond, d, 0.6).time;
  let sq = 0, sr = 0, sw = 0, sk = 0, sr2 = 0;
  const n = 160;
  for (let i = 0; i < n; i++) {
    const s = {} as Setup;
    for (const k of SETUP_KEYS) s[k] = clampClick(0.35 * q[k] + 0.65 * r[k] + rng.gauss(0, 1.25));
    const eq = evaluate(s, track, cond, d, 0.05), er = evaluate(s, track, cond, d, 0.6);
    sq += eq.time - qualiBest; sr += er.time - raceBest; sr2 += (er.time - raceBest) * (er.time - raceBest);
    sw += er.wear; sk += er.risk;
  }
  const mr = sr / n;
  return { quali: sq / n, race: mr, wear: sw / n, risk: sk / n, qualiBest, raceBest, raceSd: Math.sqrt(Math.max(0, sr2 / n - mr * mr)) };
}

/** The set-up the team's engineers bring to first practice. skill: the chief engineer's ability, 0-100. */
export function baseline(track: Track, cond: Conditions, d: Driver, seed: number, skill = 72): Setup {
  const q = best(track, cond, d, "quali"), r = best(track, cond, d, "race");
  let h = 0;
  for (const ch of d.code) h = Math.imul(h ^ ch.charCodeAt(0), 16777619);
  const rng = new RNG((Math.imul(seed, 362437) ^ h) >>> 0);
  // clicks he is typically out by before any running. Rivals end practice about 1.25 clicks out; a typical
  // engineer (72) starts further away and gets there by the end of practice (see docs/calibration-report.md)
  const miss = START_MISS + 3.0 * (1 - skill / 100);
  const s = {} as Setup;
  for (const k of SETUP_KEYS) s[k] = clampClick(0.35 * q[k] + 0.65 * r[k] + rng.gauss(0, miss));
  return s;
}

/** teamSigma: the model's team_race_sigma_s, to work out how much of it set-up explains. */
export function effect(s: Setup, track: Track, cond: Conditions, d: Driver, seed: number, teamSigma: number): SetupEffect {
  const ref = reference(track, cond, d, seed);
  const eq = evaluate(s, track, cond, d, 0.05), er = evaluate(s, track, cond, d, 0.6);
  return {
    quali_s: eq.time - ref.qualiBest - ref.quali,
    race_s: er.time - ref.raceBest - ref.race,
    wear: er.wear / ref.wear,
    risk: er.risk / ref.risk,
    explained: teamSigma > 0 ? Math.min(0.9, (ref.raceSd * ref.raceSd) / (teamSigma * teamSigma)) : 0,
  };
}

// ---- practice: what the pit wall sees of a run ------------------------------

export interface Run {
  program: "short" | "long";
  setup: Setup;
  /** lap time: best lap of a short run, average of a long one */
  lap: number;
  /** seconds in each kind of sector, with the measuring noise of a real run */
  sectors: Record<Sector, number>;
  /** speed-trap figure, km/h */
  topSpeed: number;
  /** times the floor hit the ground in the run */
  strikes: number;
  /** tyre fall-off over a long run, seconds a lap per lap; null on a short run */
  deg: number | null;
  /** front and rear tyre temperature against the window: above 0 too hot */
  frontTemp: number;
  rearTemp: number;
  /** what the driver said, and which adjustment and direction he was pointing at (null: nothing to report) */
  feedback: string;
  hint: { key: SetupKey; dir: 1 | -1 } | null;
}

/* What the driver feels when an adjustment should move up (+) or down (-). */
const SYMPTOMS: Record<SetupKey, [string, string]> = {
  fw: ["入彎推頭，車頭唔跟方向盤。", "車頭太靈，高速彎車尾好鬆，唔敢踩盡。"],
  rw: ["高速彎車尾唔穩，下壓力唔夠。", "直路好慢，俾人一路拉開。"],
  rh: ["直路尾同過路肩成日擦地，架車彈到我睇唔清。", "車身好似太高，高速彎冇乜下壓力。"],
  stiff: ["轉向反應慢，車身搖嚟搖去。", "過路肩彈到飛起，慢彎冇抓地力。"],
  camber: ["彎中段抓地力唔夠，個胎好似企得太直。", "煞車同出彎唔穩，胎內側磨得好快。"],
  bb: ["重煞車時車尾想甩。", "煞車鎖前輪，入唔到彎。"],
  diff: ["出彎內輪空轉，冇牽引力。", "一鬆油架車就推頭，唔肯轉。"],
  press: ["啲胎好快過熱，幾圈就冇晒抓地力。", "啲胎好似太硬，抓地力唔夠。"],
};

/** One practice run. base: the car's lap time here with a perfect set-up and no fuel; scale: seconds here per second on the reference lap. */
export function practiceRun(s: Setup, program: "short" | "long", track: Track, cond: Conditions, d: Driver, base: number, rng: RNG, scale = 1): Run {
  const fuel = program === "short" ? 0.08 : 0.65;
  const e = evaluate(s, track, cond, d, fuel);
  const ref = evaluate(best(track, cond, d, program === "short" ? "quali" : "race"), track, cond, d, fuel);
  const fq = feedbackQuality(d);
  const noise = (100 - d.consistency) * 0.006 + 0.03;                 // how repeatable the driver's laps are
  const sectors = {} as Record<Sector, number>;
  let total = 0, lap = 0;
  for (const k of SECTORS) total += track.weights[k] || 0;
  for (const k of SECTORS) {
    const sh = (track.weights[k] || 0) / total;
    sectors[k] = (base + (program === "long" ? 1.9 * scale : 0)) * sh + scale * (e.sectors[k] - ref.sectors[k]) + rng.gauss(0, noise * (program === "long" ? 0.6 : 1) * Math.sqrt(sh));
    lap += sectors[k];
  }
  const off = e.balance - driverTaste(d);
  // what would help most: the one-click change with the biggest gain for this kind of run
  const cost = (x: Evaluation) => program === "short" ? x.time : raceCost(x);
  let bestGain = 0, hint: Run["hint"] = null;
  const moves: { key: SetupKey; dir: 1 | -1; gain: number }[] = [];
  for (const k of SETUP_KEYS) for (const dir of [1, -1] as const) {
    const v = s[k] + dir;
    if (v < CLICK_MIN || v > CLICK_MAX) continue;
    const gain = cost(e) - cost(evaluate({ ...s, [k]: v }, track, cond, d, fuel));
    moves.push({ key: k, dir, gain });
    if (gain > bestGain) { bestGain = gain; hint = { key: k, dir }; }
  }
  let feedback = "架車幾好，冇乜大問題。";
  if (hint && bestGain > 0.02) {
    // a driver with a poor feel for the car points at the wrong thing some of the time
    if (rng.random() > 0.05 + 0.75 * fq) {
      const other = moves[Math.floor(rng.random() * moves.length)];
      hint = { key: other.key, dir: other.dir };
    }
    feedback = SYMPTOMS[hint.key][hint.dir === 1 ? 0 : 1];
  } else hint = null;
  return {
    program, setup: { ...s },
    lap,
    sectors,
    topSpeed: Math.round(328 - 36 * (e.drag - 0.5) * (1 + 0.3 * cond.wind) - 60 * e.bottoming + rng.gauss(0, 0.8)),
    strikes: Math.max(0, Math.round(e.bottoming * (program === "long" ? 90 : 30) + rng.gauss(0, 0.6))),
    deg: program === "long" ? Math.max(0.01, 0.06 * e.wear * track.tyre_severity + rng.gauss(0, 0.006)) : null,
    frontTemp: 0.9 * Math.max(0, off) + 0.5 * (cond.heat - 0.5) - 0.4 * u(s.press) + rng.gauss(0, 0.08),
    rearTemp: 0.9 * Math.max(0, -off) + 0.5 * (cond.heat - 0.5) - 0.4 * u(s.press) + rng.gauss(0, 0.08),
    feedback, hint,
  };
}

// ---- the chief engineer's worries about a set-up -----------------------------

export interface Concern {
  kind: "floor" | "understeer" | "oversteer" | "wear" | "speed" | "pace";
  /** the adjustment he blames, when he blames one */
  key?: SetupKey;
  /** what he believes the size is (clicks, %, km/h or seconds, by kind) */
  size: number;
  /** whether the worry is real; for the checking tools only, never shown */
  truth: boolean;
}

/* What the chief engineer says about the player's set-up against the one he
   suggested. He works from his own estimate of each effect, which is off by
   an amount that depends on his ability (0-100). The same set-up always gets
   the same answer, so asking twice tells the player nothing new. */
export function concerns(s: Setup, suggested: Setup, track: Track, cond: Conditions, d: Driver, seed: number, skill: number): Concern[] {
  let h = seed | 0;
  for (const k of SETUP_KEYS) h = Math.imul(h ^ (s[k] + 31 * suggested[k]), 16777619);
  for (const ch of d.code) h = Math.imul(h ^ ch.charCodeAt(0), 16777619);
  const rng = new RNG(h >>> 0);
  const blur = 1.5 * (1 - skill / 100);                 // 0.42 at 72, 0.9 at 40, 0.08 at 95
  const seen = (x: number, noise: number) => x + rng.gauss(0, noise * blur);
  const out: Concern[] = [];
  const full = evaluate(s, track, cond, d, 1), race = evaluate(s, track, cond, d, 0.6), quali = evaluate(s, track, cond, d, 0.05);
  const ref = evaluate(suggested, track, cond, d, 0.6);
  const off = race.balance - driverTaste(d);

  const floor = seen(full.bottoming, 0.06);
  if (floor > 0.03) out.push({ kind: "floor", size: floor, truth: full.bottoming > 0.03 });
  const bal = seen(off, 0.25);
  if (bal > 0.2) out.push({ kind: "understeer", size: bal, truth: off > 0.2 });
  if (bal < -0.2) out.push({ kind: "oversteer", size: -bal, truth: off < -0.2 });
  const wear = seen(race.wear / ref.wear - 1, 0.10);
  if (wear > 0.06) out.push({ kind: "wear", size: wear, truth: race.wear / ref.wear - 1 > 0.06 });
  const kmh = 36 * (race.drag - ref.drag);
  const slow = seen(kmh, 6);
  if (slow > 4) out.push({ kind: "speed", size: slow, truth: kmh > 4 });
  // the one change he likes least, if he thinks it costs real time in both trims
  let worst: Concern | null = null;
  for (const k of SETUP_KEYS) {
    if (s[k] === suggested[k]) continue;
    const back = { ...s, [k]: suggested[k] };
    const cost = Math.min(race.time - evaluate(back, track, cond, d, 0.6).time, quali.time - evaluate(back, track, cond, d, 0.05).time);
    const c = seen(cost, 0.12);
    if (c > 0.08 && (!worst || c > worst.size)) worst = { kind: "pace", key: k, size: c, truth: cost > 0.08 };
  }
  if (worst) out.push(worst);
  return out;
}

// ---- the chief engineer's advice after a run ---------------------------------

export interface Advice {
  key: SetupKey;
  dir: 1 | -1;
  /** seconds a lap he believes the click is worth */
  gain: number;
  /** whether the click really helps; for the checking tools only, never shown */
  truth: boolean;
}

/* After a run the chief engineer reads the data and names up to two one-click
   changes. He ranks them by his own estimate of each, which is off by an
   amount that depends on his ability; the same set-up and kind of run always
   get the same advice. */
export function advice(s: Setup, program: "short" | "long", track: Track, cond: Conditions, d: Driver, seed: number, skill: number): Advice[] {
  let h = (seed | 0) ^ (program === "short" ? 0x51ed27 : 0x7a11c3);
  for (const k of SETUP_KEYS) h = Math.imul(h ^ s[k], 16777619);
  for (const ch of d.code) h = Math.imul(h ^ ch.charCodeAt(0), 16777619);
  const rng = new RNG(h >>> 0);
  const blur = 1.5 * (1 - skill / 100);
  const fuel = program === "short" ? 0.08 : 0.65;
  const cost = (x: Evaluation) => program === "short" ? x.time : raceCost(x);
  const now = cost(evaluate(s, track, cond, d, fuel));
  const seen: Advice[] = [];
  for (const k of SETUP_KEYS) for (const dir of [1, -1] as const) {
    const v = s[k] + dir;
    if (v < CLICK_MIN || v > CLICK_MAX) continue;
    const real = now - cost(evaluate({ ...s, [k]: v }, track, cond, d, fuel));
    seen.push({ key: k, dir, gain: real + rng.gauss(0, 0.2 * blur), truth: real > 0 });
  }
  seen.sort((a, b) => b.gain - a.gain);
  const out: Advice[] = [];
  for (const a of seen) {
    if (a.gain < 0.025 || out.length === 2) break;
    if (!out.some((o) => o.key === a.key)) out.push(a);
  }
  return out;
}
