/* The race engineer: projections, advice and the driver's radio questions.
 *
 * It only uses what a real pit wall has: its own cars' tyres and plan, and
 * for rivals the public timing screen (lap times, tyre compound and age,
 * gaps). Rivals' tyres are judged with our own tyre numbers and their plans
 * are guessed, so every projection is an estimate and ignores traffic.

 * This file is the source; web/build.py compiles it for the page and for the
 * checking tools.
 */
import type { Car, Race, Tyres } from "./engine";
import type { ForecastItem, Stop } from "./types";

/** What a choice does when picked. The screen carries it out (see act() in web/pitwall.html). */
export type Action =
  | ["pit", string]
  | ["stay"]
  | ["mode", string, (number | null)?]
  | ["letby", string]
  | ["lunge", number]
  | ["wxstay"]
  | ["plan", Stop[]]
  | ["none"];

/** One button under a radio message, with what it gains and what it risks. */
export interface Choice { label: string; act: Action; pro: string; con: string }

/** One radio message for one of our cars. */
export interface Message {
  code: string;
  from: "eng" | "driver";
  kind: string;
  text: string;
  /** the engineer's recommendation, if he has one */
  rec: string | null;
  choices: Choice[];
  lap: number;
  /** the engineer cannot work this one out: no choice is marked as recommended */
  noRec?: boolean;
  /** laps the message may stay on screen after its own */
  keep?: number;
  /** the driver just talking */
  chat?: boolean;
  /** whether the driver's feeling was right; for the checking tools only, never shown */
  truth?: boolean;
}

/** The gaps around a car at the end of one lap. */
interface Around { a?: string | null; aStops: number; ga?: number | null; b?: string | null; bStops: number; gb?: number | null }
interface GapRecord { lap: number; a?: string | null; ga?: number | null; b?: string | null; gb?: number | null }

/** What the engineer remembers about one car between calls. Start with {}. */
export interface Memory {
  /** lap on which each kind of message was last sent */
  marks?: Record<string, number>;
  around?: Around;
  hist?: GapRecord[];
  lastAt?: number;
  startDone?: boolean;
  feelStint?: number;
  stopTold?: number;
  stuck?: number;
  mateStuck?: number;
  // kept by the screen
  revertAt?: number | null;
  wxAt?: number;
}

/** Where a stop now would put the car back on the track. */
export interface Rejoin { loss: number; ahead: string | null; gapAhead: number | null }

/** One strategy option with its estimated result. */
export interface Option {
  id: string;
  name: string;
  plan: Stop[];
  /** seconds from now to the flag */
  time: number;
  pos: number;
  legal: boolean;
  text: string;
  /** the first stop is this lap */
  now: boolean;
  /** seconds against the current plan */
  delta: number;
  pros: string[];
  cons: string[];
  letter: string;
}

export interface Projection { options: Option[]; sc: boolean; rejoin: Rejoin; best: Option }

const isRaining = (f: ForecastItem): f is Extract<ForecastItem, { kind: "raining" }> => f.kind === "raining";
const isLikelyRain = (f: ForecastItem): f is Extract<ForecastItem, { kind: "coming" }> => f.kind === "coming" && f.prob >= 0.4;

const TN: Record<string, string> = { S: "軟胎", M: "中胎", H: "硬胎" };
const running = (c: Car) => !c.dnf && !c.finished;

// time of the lap run at tyre age n-1 → n, from our own tyre table
function inc(T: Tyres, k: string, n: number): number {
  const t = T.cost[k];
  if (!t) return 0;          // rain tyres are not in the dry-tyre table
  const i = Math.max(1, Math.min(n, t.length - 1));
  return t[i] - t[i - 1];
}

// A car's underlying pace: recent clean laps with tyre and fuel effects taken out.
function paceOffsets(race: Race, T: Tyres): Record<string, number> {
  const tr = race.t, need: Record<string, number> = {}, sums: Record<string, number[]> = {};
  for (const c of race.cars) if (running(c)) need[c.d.code] = 3;
  for (let i = race.lapLog.length - 1; i >= 0; i--) {
    const r = race.lapLog[i], code = r[0];
    if (!need[code] || r[7] || r[8] || r[10] || r[2] < 2 || !T.cost[r[4]]) continue;
    const fuel = Math.max(0, tr.fuel_start_kg - tr.fuel_burn_kg_per_lap * (r[2] - 1)) * tr.fuel_effect_s_per_kg * (race.S || 1);
    (sums[code] = sums[code] || []).push(r[3] - inc(T, r[4], r[5]) - fuel);
    need[code]--;
  }
  const out: Record<string, number> = {}, all: number[] = [];
  for (const code in sums) {
    const v = sums[code].slice().sort((a, b) => a - b);
    out[code] = v[Math.floor(v.length / 2)];
    all.push(out[code]);
  }
  all.sort((a, b) => a - b);
  out._field = all.length ? all[Math.floor(all.length / 2)] : tr.base_lap_s;
  return out;
}

// What a car will probably do from here: run its tyres to the end of their life, then the cheapest legal finish.
function guessPlan(T: Tyres, comp: string, age: number, lap: number, used: Set<string>): Stop[] {
  const left = T.N - lap, life = T.life[comp] - age;
  if (life >= left && used.size >= 2) return [];
  const stopLap = lap + Math.max(1, Math.min(life, left - 1));
  const [k0, later] = T.finishPlan(T.N - stopLap, used);
  return ([[stopLap, k0]] as Stop[]).concat(later.map(([n, k]): Stop => [stopLap + n, k]));
}

const effAge = (c: Car) => Math.round(c.tyreWear / c.tyres.wearPerLap);
const sig = (plan: Stop[]) => plan.map(([l, k]) => l + k).join(",");

function describe(plan: Stop[], c: Car): string {
  if (!plan.length) return "唔再入站，跑到完";
  return plan.map(([lap, k]) => (lap <= c.lap + 1 ? "本圈入站換" : `第 ${lap} 圈換`) + TN[k]).join(" → ");
}

/* Options for one of our cars with an estimated finishing position each. */
function project(race: Race, code: string): Projection | null {
  const c = race.byCode[code];
  if (!c || !running(c) || race.chequered) return null;
  if (race.wet > 0.1 || race.isWetTyre(c.compound)) return null;      // the dry-tyre model says nothing useful on a wet track
  const T = c.tyres, N = T.N, tr = race.t, sc = race.scLapsLeft > 0, m = race.m;
  const order = race.runningOrder().filter(running);
  const leader = order[0];
  const offs = paceOffsets(race, T);
  const off = (o: Car) => (offs[o.d.code] !== undefined ? offs[o.d.code] : offs._field + 0.5);
  const gap = (o: Car, i: number) => sc ? i * 0.7 : (leader.dist - o.dist) / tr.length_m * tr.base_lap_s;
  const rivals: number[] = [], onTrack: [number, string][] = [];
  order.forEach((o, i) => {
    if (o === c) return;
    if (o.pitLeft <= 0) onTrack.push([gap(o, i), o.d.code]);
    let comp = o.compound, oAge = o.tyreAge, plan: Stop[];
    if (race.isWetTyre(comp)) {          // still on rain tyres on a dry track: he will stop for slicks at once
      const fp = T.finishPlan(Math.max(1, N - o.lap - 1), o.compoundsUsed);
      comp = T.hardest; oAge = 0;
      plan = ([[o.lap + 1, fp[0]]] as Stop[]).concat(fp[1].map(([n, k]): Stop => [o.lap + 1 + n, k]));
    } else plan = guessPlan(T, comp, oAge, o.lap, o.compoundsUsed);
    rivals.push(gap(o, i) + (N - o.lap) * off(o) + T.stayOut(comp, oAge, o.lap, plan) + Math.max(0, o.pitLeft));
  });
  const myGap = gap(c, order.indexOf(c)), b = off(c), age = effAge(c), next = c.lap + 1;
  const scSaving = T.pit * (1 - tr.pit_loss_sc_factor);
  const time = (plan: Stop[]) => (N - c.lap) * b + T.stayOut(c.compound, age, c.lap, plan)
    - (sc && plan.length && plan[0][0] <= next ? scSaving : 0) + Math.max(0, c.pitLeft);
  const legal = (plan: Stop[]) => new Set([...c.compoundsUsed, ...plan.map((p) => p[1])]).size >= 2;
  const fix = (plan: Stop[]) => plan.map(([lap, k]): Stop => [Math.max(lap, next), k]);

  const cand: { id: string; name: string; plan: Stop[] }[] = [];
  let planA = fix(c.plan.slice(1 + c.stops) as Stop[]);
  if (c.pendingPit) {
    planA = ([[next, c.pendingPit]] as Stop[]).concat(T.finishPlan(N - next, c.compoundsUsed, c.pendingPit)[1].map(([n, k]): Stop => [next + n, k]));
  }
  cand.push({ id: "A", name: c.pendingPit ? "已叫入站" : "按計劃", plan: planA });
  if (c.pitLeft <= 0 && N - next >= 2 && !c.pendingPit) {
    const o = T.finishPlan(N - next, c.compoundsUsed);
    cand.push({ id: "B", name: sc ? "安全車入站" : "而家入站", plan: ([[next, o[0]]] as Stop[]).concat(o[1].map(([n, k]): Stop => [next + n, k])) });
    const late = guessPlan(T, c.compound, age, c.lap, c.compoundsUsed);
    cand.push({ id: "C", name: "盡量延遲", plan: late });
    const soft = T.finishPlan(N - next, c.compoundsUsed, "S");
    cand.push({ id: "D", name: "換軟胎搏殺", plan: ([[next, "S"]] as Stop[]).concat(soft[1].map(([n, k]): Stop => [next + n, k])) });
  }
  const seen = new Set<string>(), options: Option[] = [];
  for (const cd of cand) {
    const key = sig(cd.plan);
    if (seen.has(key) || (!legal(cd.plan) && cd.id !== "A")) continue;
    seen.add(key);
    const t = time(cd.plan);
    options.push({
      id: cd.id, name: cd.name, plan: cd.plan, time: t,
      pos: 1 + rivals.filter((r) => r < myGap + t).length,
      legal: legal(cd.plan), text: describe(cd.plan, c),
      now: cd.plan.length > 0 && cd.plan[0][0] <= next,
      delta: 0, pros: [], cons: [], letter: "",
    });
  }
  const A = options[0];
  for (const o of options) o.delta = o.time - A.time;
  // where a stop now puts us back on the track
  const loss = T.pit * (sc ? tr.pit_loss_sc_factor : 1);
  const rejoin: Rejoin = { loss, ahead: null, gapAhead: null };
  for (const [g, rc] of onTrack) {
    const d = myGap + loss - g;
    if (d > 0 && (rejoin.gapAhead === null || d < rejoin.gapAhead)) { rejoin.gapAhead = d; rejoin.ahead = rc; }
  }
  const stopsOf = (o: Option) => o.plan.length;
  for (const o of options) {
    const pros: string[] = [], cons: string[] = [];
    // stints this option asks of the tyres
    let over = 0, tight = false, k = c.compound, start = c.lap, used = age;
    const ends = o.plan.map((x) => x[0]).concat([N]);
    ends.forEach((end, i) => {
      const len = used + (end - start), life = T.life[k] + m.stint_margin_laps;
      if (len > life) over = Math.max(over, len - life);
      else if (len >= life - 1) tight = true;
      if (i < o.plan.length) { k = o.plan[i][1]; start = end; used = 0; }
    });
    const lastLen = N - (o.plan.length ? o.plan[o.plan.length - 1][0] : c.lap - age);
    if (o.id === "A") pros.push("唔使改動，入站圈數已經按輪胎壽命排好");
    if (o.delta < -1) pros.push(`成場計快約 ${Math.round(-o.delta)} 秒`);
    if (o.pos < A.pos) pros.push(`預計名次高 ${A.pos - o.pos} 位`);
    if (o.now && sc) pros.push(`安全車期間入站只蝕約 ${Math.round(loss)} 秒，平過平時 ${Math.round(T.pit - loss)} 秒`);
    if (o.now && !sc && (rejoin.gapAhead === null || rejoin.gapAhead > 2.5)) pros.push(rejoin.ahead && rejoin.gapAhead !== null ? `出站後前面有 ${rejoin.gapAhead.toFixed(1)} 秒空位，新胎可以全速跑` : "出站後前面冇車");
    if (stopsOf(o) < stopsOf(A)) pros.push(`少入 ${stopsOf(A) - stopsOf(o)} 次站，每次慳約 ${Math.round(T.pit)} 秒，保住賽道位置`);
    if (o.plan.length && lastLen <= 0.6 * T.life[k] && lastLen < N - c.lap) pros.push(`最後一段輪胎只跑 ${lastLen} 圈，尾段可以放心進攻`);
    if (o.id === "C") pros.push("留喺賽道耐啲，之後如果出安全車可以平價入站");
    const fc = race.wx ? race.wx.forecast(race.time).find(isLikelyRain) : null;
    if (fc) {
      const lapsTo = fc.eta / tr.base_lap_s;
      const stopBefore = o.plan.length && o.plan[0][0] - c.lap <= lapsTo;
      if (stopBefore) cons.push(`預報約 ${Math.round(fc.eta / 60)} 分鐘後落雨（${Math.round(fc.prob * 100)}%）：落雨前換新胎，落咗就要再入站換雨胎`);
      else pros.push(`預報約 ${Math.round(fc.eta / 60)} 分鐘後落雨（${Math.round(fc.prob * 100)}%）：未入站可以等落雨先一次過換雨胎`);
    }
    if (o.delta > 1) cons.push(`成場計慢約 ${Math.round(o.delta)} 秒`);
    if (o.pos > A.pos) cons.push(`預計名次低 ${o.pos - A.pos} 位`);
    if (o.now && !sc && rejoin.gapAhead !== null && rejoin.gapAhead <= 2.5) cons.push(`出站會喺 ${rejoin.ahead} 後面 ${rejoin.gapAhead.toFixed(1)} 秒，新胎可能被阻住`);
    if (o.now && sc) cons.push("全場車距拉埋，入站會跌幾個位，要喺重開後追返");
    if (stopsOf(o) > stopsOf(A)) cons.push(`多入 ${stopsOf(o) - stopsOf(A)} 次站，每次蝕約 ${Math.round(T.pit)} 秒，要靠新胎追返`);
    if (over > 0) cons.push(`有一段要跑過輪胎極限約 ${over} 圈，嗰陣圈速急跌，容易被超越`);
    else if (tight) cons.push("輪胎用到盡，冇餘地應付突發情況");
    if (!o.legal) cons.push("未用第二種輪胎，違反規則");
    if (o.now && !sc && N - c.lap > 12) cons.push("入咗站之後先出安全車，對手可以平價入站，你就蝕底");
    if (o.id === "C" && !o.now) cons.push("舊胎期間圈速慢，容易被已經入站嘅對手 undercut");
    if (o.id === "D") cons.push("軟胎壽命短，衰退快");
    if (!pros.length) pros.push(o.now ? "即刻換上新胎，之後幾圈圈速快啲，可以回應附近對手" : "同現有計劃差唔多，冇明顯著數");
    if (!cons.length) cons.push("冇明顯壞處；預測本身有一兩位誤差");
    o.pros = pros.slice(0, 3); o.cons = cons.slice(0, 3);
  }
  // keep A, B and the better of the rest
  const rest = options.filter((o) => o.id !== "A" && o.id !== "B").sort((x, y) => x.time - y.time).slice(0, 1);
  const keep = options.filter((o) => o.id === "A" || o.id === "B").concat(rest);
  keep.forEach((o, i) => { o.letter = "ABC"[i]; });
  return { options: keep, sc, rejoin, best: keep.slice().sort((x, y) => x.time - y.time)[0] };
}

/* One radio message (or null) for one of our cars. Called when the car
   completes a lap, and once when a safety car comes out (event = "sc").
   `mem` is this car's memory between calls. */
function advise(race: Race, code: string, mem: Memory, event?: "sc" | "wx"): Message | null {
  const c = race.byCode[code];
  if (!c || !running(c) || race.chequered || c.pitLeft > 0) return null;
  const T = c.tyres, N = T.N, lap = c.lap, left = N - lap, next = lap + 1;
  const modes = race.modes, m = race.m;
  const marks = mem.marks = mem.marks || {};
  const cool = (kind: string, laps: number) => marks[kind] !== undefined && lap - marks[kind] < laps;
  const mark = (kind: string) => { marks[kind] = lap; };
  const ahead = c.aheadCode ? race.byCode[c.aheadCode] : null;
  const behind = c.behindCode ? race.byCode[c.behindCode] : null;
  const gA = c.gapAhead === undefined ? null : c.gapAhead, gB = c.gapBehind === undefined ? null : c.gapBehind;
  const mate = race.mateOf(code);
  const age = effAge(c);
  const comp = race.w.compounds[c.compound];
  const toCliff = (comp.cliff_lap - c.tyreWear) / (T.wearPerLap * modes[c.mode].wear);
  const future = c.plan.slice(1 + c.stops) as Stop[];
  const nextStop = future.length ? future[0] : null;
  const fresh = left > 2 ? T.finishPlan(left - 1, c.compoundsUsed) : null;
  const pitK = fresh ? fresh[0] : (nextStop ? nextStop[1] : T.hardest);
  // what stopping now costs over the whole race, against the current plan (seconds; null = cannot stop now)
  let nowCost: { delta: number; pos: number; posA: number; rejoin: Rejoin } | null | undefined;
  const pitNowCost = () => {
    if (nowCost === undefined) {
      const p = project(race, code), B = p && p.options.find((o) => o.id === "B");
      nowCost = p && B ? { delta: B.delta, pos: B.pos, posA: p.options[0].pos, rejoin: p.rejoin } : null;
    }
    return nowCost;
  };
  const msg = (from: "eng" | "driver", kind: string, text: string, rec: string | null, choices: Choice[]): Message => { mark(kind); mem.lastAt = lap; return { code, from, kind, text, rec, choices, lap }; };
  const md = (k: string) => modes[k];
  const pct = (x: number) => Math.round(Math.abs(x - 1) * 100);
  // every choice says what it gains and what it risks
  const ch = (label: string, act: Action, pro: string, con: string): Choice => ({ label, act, pro, con });
  const pitCh = (k: string, label?: string): Choice => {
    const perLap = inc(T, c.compound, age + 2) - inc(T, k, 3);
    const sc = race.scLapsLeft > 0;
    const loss = race.t.pit_loss_s * (sc ? race.t.pit_loss_sc_factor : 1);
    const pc = pitNowCost();
    let con = `入站蝕約 ${Math.round(loss)} 秒賽道位置`;
    if (pc) {
      con += pc.delta > 1 ? `；成場計慢約 ${Math.round(pc.delta)} 秒` : pc.delta < -1 ? "" : "；成場計差唔多";
      if (!sc && pc.rejoin.ahead && pc.rejoin.gapAhead !== null && pc.rejoin.gapAhead <= 2.5) con += `；出站會塞喺 ${pc.rejoin.ahead} 後面`;
      if (sc) con += "；車陣拉埋咗，會跌幾個位";
    }
    let pro = `換上新${TN[k]}，每圈即時快約 ${Math.max(0, perLap).toFixed(1)} 秒`;
    if (pc && pc.delta < -1) pro += `；成場計快約 ${Math.round(-pc.delta)} 秒`;
    if (pc && !sc && (!pc.rejoin.ahead || pc.rejoin.gapAhead === null || pc.rejoin.gapAhead > 2.5)) pro += "；出站前面有空位";
    return ch(label || `本圈入站換${TN[k]}`, ["pit", k], pro, con);
  };
  const modeCh = (k: string, laps?: number | null, label?: string): Choice => {
    const d = md(k);
    if (k === "conserve") return ch(label || "保胎", ["mode", k, laps], `輪胎耗損少 ${pct(d.wear)}%，套胎撐耐啲；電池每圈 +${d.energy}%`,
      `每圈慢約 ${d.pace_s.toFixed(2)} 秒` + (gB !== null && gB < 4 ? `，後面 ${c.behindCode} 只差 ${gB.toFixed(1)} 秒會追近` : ""));
    if (k === "standard") return ch(label || "轉返標準", ["mode", k], "唔再額外耗胎耗電", "冇咗催谷嘅速度");
    return ch(label || (k === "push" ? "推進" : "攻擊"), ["mode", k, laps], `每圈快約 ${Math.abs(d.pace_s).toFixed(2)} 秒`,
      `輪胎耗損多 ${pct(d.wear)}%，套胎早啲到極限；電池每圈 ${d.energy}%（而家 ${Math.round(c.energy)}%）`);
  };
  const keep = (label?: string, pro?: string, con?: string): Choice => ch(label || "照計劃", ["none"], pro || "唔使冒險，按原定計劃行", con || "冇明顯壞處");
  const pitChoice = (k: string) => pitCh(k);
  // the driver's sixth sense: how far to trust what only he can feel
  const S = c.d.sense === undefined ? 70 : c.d.sense, s01 = S / 100;
  const senseNote = `${code} 第六感 ${S}（${S >= 80 ? "高，呢類感覺好少錯" : S >= 65 ? "中等，間中會錯" : "偏低，唔少時候會錯"}）。`;

  // remember who is around us, to notice when one of them stops
  const prev: Partial<Around> = mem.around || {};
  if (event !== "wx") mem.around = { a: c.aheadCode, aStops: ahead ? ahead.stops : 0, ga: gA, b: c.behindCode, bStops: behind ? behind.stops : 0, gb: gB };

  // gaps lap by lap, for the routine reports
  const hist = mem.hist = mem.hist || [];
  if (!event && (!hist.length || hist[hist.length - 1].lap !== lap)) { hist.push({ lap, a: c.aheadCode, ga: gA, b: c.behindCode, gb: gB }); if (hist.length > 6) hist.shift(); }

  // --- safety car ---------------------------------------------------
  if (event === "sc") {
    if (left < m.sc_stop_min_laps_left || race.wet > 0.12 || race.isWetTyre(c.compound)) return null;
    const call = T.safetyCarCall(c.compound, age, lap, future, c.compoundsUsed);
    const cost = (race.t.pit_loss_s * race.t.pit_loss_sc_factor).toFixed(0);
    if (call) return msg("driver", "sc", "安全車！入唔入站？",
      `建議入站換${TN[call[0]]}。而家入站只蝕約 ${cost} 秒，套胎已經跑咗 ${c.tyreAge} 圈。`,
      [pitChoice(call[0]), ch("留喺賽道", ["stay"], "保住而家嘅位置，仲可能因為前面啲車入站而升位", `套胎已經 ${c.tyreAge} 圈，重開後換咗新胎嘅對手會快過你；之後要喺綠旗下入站，蝕足 ${Math.round(race.t.pit_loss_s)} 秒`)]);
    return msg("driver", "sc", "安全車！入唔入站？",
      `建議留喺賽道。套胎先跑咗 ${c.tyreAge} 圈，入站會失位，唔抵。`,
      [ch("留喺賽道", ["stay"], `保住位置；套胎先 ${c.tyreAge} 圈，仲好新`, "如果好多對手入站，佢哋重開後有新胎優勢"), pitChoice(pitK)]);
  }
  // --- after the start: where we are and what the plan is -----------------
  if (!event && lap >= 1 && lap <= 3 && !mem.startDone && race.scLapsLeft <= 0) {
    mem.startDone = true;
    const pos = race.runningOrder().indexOf(c) + 1, d = c.grid - pos;
    const m0 = msg("eng", "start", `起步後 P${pos}（${d > 0 ? `升咗 ${d} 位` : d < 0 ? `跌咗 ${-d} 位` : "守住起步位置"}）。${TN[c.compound]}起步，計劃：${future.length ? describe(future, c) : "唔入站"}。`,
      "頭幾圈車陣好密，留意前後車嘅差距。", [keep("知道", "按計劃行", "冇")]);
    m0.keep = 1;
    return m0;
  }
  if (race.scLapsLeft > 0 || (lap < 2 && event !== "wx")) return null;

  // --- weather ---------------------------------------------------------
  if (race.wx) {
    // judge tyres by where the track is heading over the next lap or two, not only by how wet it is this second
    const target = Math.min(1, race.rain * 1.15);
    const w = Math.max(0, Math.min(1, race.wet + (target - race.wet) * 0.6));
    const trend = target > race.wet + 0.08 ? "，仲濕緊" : target < race.wet - 0.08 ? "，乾緊" : "";
    const onWet = race.isWetTyre(c.compound), wl = (k: string) => race.wetLossOf(k, w);
    const fc = race.wx.forecast(race.time), raining = fc.find(isRaining), coming = fc.find(isLikelyRain);
    const lapS = c.lapTimes.length ? Math.min(c.lapTimes[c.lapTimes.length - 1], race.t.base_lap_s * 1.3) : race.t.base_lap_s;
    const pitS = Math.round(race.t.pit_loss_s), wetPct = Math.round(race.wet * 100) + "%" + trend;
    const bestWet = wl("I") <= wl("W") ? "I" : "W";
    const RN: Record<string, string> = { I: "半雨胎", W: "全雨胎" };
    const outlook = raining ? `雷達估雨仲會落約 ${Math.max(1, Math.round(raining.left / 60))} 分鐘（約 ${Math.max(1, Math.round(raining.left / lapS))} 圈）。` : race.rain > 0.02 ? "" : "雨已經停咗，路面會慢慢乾。";
    if (!onWet && left > 2 && !c.pendingPit) {
      const d = wl(c.compound) - wl(bestWet);
      if (d > 1.2 && !cool("rain", 1)) {
        const risk = race.wetRiskOf(c.compound, w);
        const mk = (k: string) => ch(`本圈入站換${RN[k]}`, ["pit", k], `而家每圈快過光頭胎約 ${(wl(c.compound) - wl(k)).toFixed(1)} 秒；失誤同撞車風險大減`,
          `入站蝕約 ${pitS} 秒；如果雨好快停，要再入站換返光頭胎（再蝕 ${pitS} 秒）` + (k === "W" ? "；細雨時全雨胎慢過半雨胎" : "；雨勢再大就要換全雨胎"));
        const stay = ch("再跑一圈睇定啲", ["wxstay"], `如果雨好快停，慳返兩次入站（約 ${pitS * 2} 秒）`, `每圈蝕約 ${d.toFixed(1)} 秒；光頭胎喺濕地失誤同撞車機會係平時約 ${risk.toFixed(0)} 倍`);
        const choices = [mk(bestWet)];
        if (bestWet === "I" && w > 0.6) choices.push(mk("W"));
        if (bestWet === "W") choices.push(mk("I"));
        choices.push(stay);
        const mm = msg("driver", "rain", "路面好滑，抓地力跌緊！要唔要換雨胎？", `路面濕度 ${wetPct}，${RN[bestWet]}而家每圈快約 ${d.toFixed(1)} 秒。${outlook}`, d > 2 ? choices : [stay].concat(choices.slice(0, -1)));
        if (d <= 2) mm.noRec = true;
        return mm;
      }
    }
    if (onWet && left > 2 && !c.pendingPit) {
      const dDry = wl(c.compound) - wl("M"), other = c.compound === "I" ? "W" : "I", dSwap = wl(c.compound) - wl(other);
      if (dDry > 1.0 && !cool("dry", 1)) {
        const k = T.finishPlan(left - 1, c.compoundsUsed)[0];
        const go = ch(`本圈入站換${TN[k]}`, ["pit", k], `光頭胎而家每圈快約 ${dDry.toFixed(1)} 秒；雨胎喺乾地磨得好快`, `入站蝕約 ${pitS} 秒；賽道仲有濕位（濕度 ${wetPct}），出站頭幾圈易失誤` + (coming ? `；預報約 ${Math.round(coming.eta / 60)} 分鐘後可能再落雨` : ""));
        const stay = ch("再等一圈", ["wxstay"], "等路面再乾啲先換，穩陣啲", `每圈蝕約 ${dDry.toFixed(1)} 秒，雨胎過熱會越嚟越慢`);
        const mm = msg("driver", "dry", "乾線出嚟喇，雨胎開始過熱。換唔換返光頭胎？", `路面濕度 ${wetPct}。${outlook}`, dDry > 1.5 && race.rain < 0.05 ? [go, stay] : [stay, go]);
        if (!(dDry > 1.5 && race.rain < 0.05)) mm.noRec = true;
        return mm;
      }
      if (dSwap > 1.5 && !cool("swapwet", 3)) {
        return msg("driver", "rain", other === "W" ? "雨越落越大，半雨胎排唔切水！" : "雨細咗，全雨胎太慢。", `路面濕度 ${wetPct}，${RN[other]}而家每圈快約 ${dSwap.toFixed(1)} 秒。${outlook}`,
          [ch(`本圈入站換${RN[other]}`, ["pit", other], `每圈快約 ${dSwap.toFixed(1)} 秒`, `入站蝕約 ${pitS} 秒；雨勢再變又要再換`),
            ch("留喺賽道", ["wxstay"], "唔使蝕入站時間", `每圈蝕約 ${dSwap.toFixed(1)} 秒` + (other === "W" ? "，水多時半雨胎易打滑失控" : ""))]);
      }
    }
    if (race.wet <= 0.1 && !onWet && coming && coming.eta < 720 && left > 6 && !cool("forecast", 8)) {
      const lapEta = lap + Math.ceil(coming.eta / lapS);
      const size = coming.peak > 0.7 ? "大雨" : coming.peak > 0.45 ? "中雨" : "細雨";
      const text = `天氣雷達：約 ${Math.max(1, Math.round(coming.eta / 60))} 分鐘後（大約第 ${lapEta} 圈）可能落雨，機率 ${Math.round(coming.prob * 100)}%，預計${size}，持續約 ${Math.round(coming.dur / 60)} 分鐘。`;
      if (nextStop && nextStop[0] > lap && nextStop[0] <= lapEta + 1 && lapEta + 2 < N - 1) {
        const mm = msg("eng", "forecast", text, "預報唔係次次準，時間亦可能有幾分鐘出入。原定入站啱啱喺落雨之前。",
          [ch(`延遲到第 ${lapEta + 2} 圈先入站`, ["plan", ([[lapEta + 2, nextStop[1]]] as Stop[]).concat(future.slice(1))], `如果真係落，一次入站直接換雨胎，慳一次站（約 ${pitS} 秒）`, `如果冇落或者遲落，舊胎要跑多 ${lapEta + 2 - nextStop[0]} 圈，會慢，仲可能跑過極限`),
            keep("照計劃", "唔賭天氣；冇落雨就完全冇損失", `如果真係落，啱啱換嘅新胎冇用，要再入站換雨胎（多蝕 ${pitS} 秒）`)]);
        mm.noRec = true;
        return mm;
      }
      mark("forecast");
      return msg("eng", "weather", text, "暫時唔使改計劃。落雨時光頭胎會好快變慢，到時要即刻決定換唔換雨胎。", [keep("知道", "有心理準備", "預報可能唔準")]);
    }
    if (race.wet > 0.12 || onWet) return null;      // the dry-weather advice below does not apply
  }
  if (event === "wx") return null;

  // --- a rival near us has just stopped ------------------------------
  if (prev.b && prev.gb != null && prev.gb < 3 && left > 6 && c.tyreAge >= 6 && !cool("covered", 3)) {
    const r = race.byCode[prev.b];
    const pc = r && running(r) && r.stops > (prev.bStops ?? Infinity) ? pitNowCost() : null;
    if (pc) {
      const cheap = pc.delta <= 2;
      const choices = [pitChoice(pitK), keep("照計劃", "唔打亂輪胎計劃，尾段輪胎新過佢", `${prev.b} 用新胎每圈快過你，你入站後佢好可能已經喺你前面`),
        modeCh("push", 2, "推進兩圈先入")];
      if (!cheap) choices.splice(0, 2, choices[1], choices[0]);
      return msg("eng", "covered", `${prev.b} 啱啱入咗站，想 undercut 你。`,
        cheap ? `本圈跟住入站可以守住位置，成場計只慢約 ${Math.max(0, pc.delta).toFixed(0)} 秒。`
          : `而家跟入太早，成場計要慢約 ${pc.delta.toFixed(0)} 秒。建議照計劃，位置遲啲用新胎追返。`, choices);
    }
  }
  if (prev.a && prev.ga != null && prev.ga < 3 && left > 6 && !cool("overcut", 4)) {
    const r = race.byCode[prev.a];
    if (r && running(r) && r.stops > (prev.aStops ?? Infinity) && toCliff > 3) {
      return msg("eng", "overcut", `前面 ${prev.a} 入咗站，你而家前面冇車。`,
        `套胎仲有約 ${Math.floor(toCliff)} 圈。可以推進兩圈試 overcut，或者本圈跟入。`,
        [modeCh("push", 2, "推進兩圈"), pitChoice(pitK), keep("照計劃", "慳胎慳電，按原定圈數入站", `${prev.a} 用新胎喺度追時間，你入站後未必過到佢`)]);
    }
  }

  // --- undercut chance on the car ahead -------------------------------
  if (ahead && ahead !== mate && gA !== null && gA < 3.2 && left > 8 && c.tyreAge >= 7 && ahead.tyreAge >= 6
      && fresh && !c.pendingPit && !cool("undercut", 5)) {
    let gain = 0;
    for (let j = 0; j < 2; j++) gain += inc(T, c.compound, age + 1 + j) - inc(T, fresh[0], 1 + j);
    const pc = gain - gA > 0.3 ? pitNowCost() : null;
    if (pc && pc.delta <= 1.5) {      // only when stopping now does not cost the race
      return msg("eng", "undercut", `Undercut 機會：${ahead.d.code} 喺前面 ${gA.toFixed(1)} 秒，套${TN[ahead.compound]}已經 ${ahead.tyreAge} 圈。`,
        `而家入站換${TN[fresh[0]]}，新胎兩圈可以賺約 ${gain.toFixed(1)} 秒，夠過佢；成場計${pc.delta < -0.5 ? '仲快約 ' + (-pc.delta).toFixed(0) + ' 秒' : '差唔多'}。未計出站會唔會塞車。`,
        [pitChoice(fresh[0]), keep("唔使，照計劃", "唔提早入站，尾段輪胎新啲", `繼續喺 ${ahead.d.code} 後面受亂流影響，蝕時間兼蝕胎`)]);
    }
  }

  // --- tyres nearly finished -----------------------------------------
  if (toCliff <= 2 && left > 4 && !c.pendingPit && (!nextStop || nextStop[0] > lap + 2 || !c.auto) && !cool("tyres", 3)) {
    return msg("driver", "tyres", "後胎開始滑，仲要撐幾多圈？",
      `套${TN[c.compound]}大約 ${Math.max(0, Math.floor(toCliff))} 圈後圈速會急跌。建議入站。`,
      [pitChoice(pitK), modeCh("conserve", null, "保胎撐多幾圈")]);
  }

  // --- things the engineer cannot work out: the player decides ---------
  // 1. overheard radio: a rival near us is about to stop (right about three times in four)
  if (left > 8 && c.tyreAge >= 5 && !c.pendingPit && !cool("intel", 4)) {
    for (const [r, g, lim] of [[ahead, gA, 3.0], [behind, gB, 2.5]] as [Car | null, number | null, number][]) {
      if (!r || r === mate || g === null || g > lim) continue;
      const nx = r.plan[1 + r.stops] as Stop | undefined;
      const real = !!nx && nx[0] === r.lap + 2;
      const pc = pitNowCost();
      if (!pc || pc.delta > 3) continue;          // too far from our own stop to be worth a gamble
      if (real ? Math.random() < 0.8 : Math.random() < 0.025) {
        const mm = msg("eng", "intel", `情報：截聽到 ${r.d.team.name} 嘅無線電，${r.d.code} 準備下圈入站。`,
          `呢類情報大約四次準三次，我核實唔到。搶先本圈入站可以${r === ahead ? ' undercut 佢' : '唔畀佢 undercut'}` + (pc ? `；成場計${pc.delta > 0.5 ? '慢約 ' + pc.delta.toFixed(0) + ' 秒' : '差唔多'}。` : '。'),
          [pitCh(pitK, `搶先本圈入站換${TN[pitK]}`), keep("唔理", "唔會因為假消息白白提早入站", `如果情報準，${r.d.code} 用新胎${r === ahead ? "會拉開" : "好可能 undercut 你"}`)]);
        mm.noRec = true;
        return mm;
      }
    }
  }
  // 2. the driver's feel for this set of tyres, before it shows in the lap times
  if (c.tyreAge === 5 && nextStop && left > 8 && mem.feelStint !== c.stops) {
    mem.feelStint = c.stops;
    const noise = Math.exp((0.015 + 0.28 * (1 - s01)) * Math.sqrt(-2 * Math.log(1 - Math.random())) * Math.cos(2 * Math.PI * Math.random()));
    const est = c.setLife * noise, life = T.life[c.compound];
    if (est > 1.08 || est < 0.92) {
      const n = Math.max(2, Math.round(Math.abs(est - 1) * life));
      const good = est > 1;
      const lapTo = good ? Math.min(N - 2, nextStop[0] + n) : Math.max(next, nextStop[0] - n);
      const mm = msg("driver", "feel", good ? "呢套胎感覺好好，應該撐得耐過預期。" : "呢套胎唔對路，抓地跌得快過平時。",
        "數據要多幾圈先睇得出，而家我計唔到。" + senseNote,
        [ch(good ? `延遲 ${n} 圈入站` : `提早 ${n} 圈入站`, ["plan", ([[lapTo, nextStop[1]]] as Stop[]).concat(future.slice(1))],
          good ? "如果車手啱，可以用盡呢套好胎，下一段輪胎短啲、新啲" : "如果車手啱，可以避開輪胎急跌嗰幾圈",
          good ? "如果車手錯，尾嗰幾圈會跑過極限，圈速急跌" : "如果車手錯，就白白提早入站，下一段輪胎要跑耐啲"),
          keep("照計劃", "按數據行，唔靠感覺", good ? "如果車手啱，就浪費咗一套好胎嘅壽命" : "如果車手啱，入站前幾圈會好慢，易失位")]);
      mm.truth = good ? c.setLife > 1.03 : c.setLife < 0.97;     // for the checks only, never shown
      mm.noRec = true;
      return mm;
    }
  }

  // 3. what the driver sees of the car in front: its tyres are finished (the pit wall only knows their age)
  if (ahead && ahead !== mate && gA !== null && gA < 2.5 && running(ahead) && !race.isWetTyre(ahead.compound) && left > 4 && c.mode !== "attack" && !cool("sense", 8)) {
    const ac = race.w.compounds[ahead.compound];
    const aLeft = (ac.cliff_lap - ahead.tyreWear) / (ahead.tyres.wearPerLap * modes[ahead.mode].wear);
    const real = aLeft <= 5;
    if (Math.random() < (real ? 0.25 + 0.6 * s01 : 0.014 * (1 - s01))) {
      const mm = msg("driver", "sense", `前面 ${ahead.d.code} 啲胎唔掂，出彎成日滑。我想而家攻。`,
        `對手輪胎嘅真實狀況我睇唔到，只知佢套${TN[ahead.compound]}跑咗 ${ahead.tyreAge} 圈；跟喺後面嘅車手先見到。` + senseNote,
        [modeCh("attack", 3, "攻擊三圈"),
          keep("保持", "唔使額外耗胎耗電", `如果車手啱，${ahead.d.code} 會愈嚟愈慢，唔攻就白白塞喺後面`)]);
      mm.truth = real;
      mm.noRec = true;
      return mm;
    }
  }
  // 4. the first drops of rain on his visor, before the radar shows anything
  if (race.wx && race.rain < 0.03 && race.wet < 0.1 && left > 3 && !cool("drops", 6)) {
    const real = race.wx.rainAt(race.time + 90 * race.S) > 0.1;
    if (Math.random() < (real ? 0.3 + 0.6 * s01 : 0.0011 * (1 - s01))) {
      const mm = msg("driver", "drops", "有雨點打落頭盔，後段彎位開始滑。",
        "雷達暫時未見到有雨。如果車手啱，一兩圈內就會落。" + senseNote,
        [keep("知道", "早一步諗定換唔換雨胎；啱啱想入站換光頭胎嘅話可以等一等", "車手可能睇錯，唔使急住改計劃")]);
      mm.truth = real;
      mm.noRec = true;
      mm.keep = 1;
      return mm;
    }
  }

  // --- planned stop is close -----------------------------------------
  if (c.auto && nextStop && nextStop[0] === lap + 2 && mem.stopTold !== nextStop[0]) {
    mem.stopTold = nextStop[0];
    return msg("eng", "window", `計劃兩圈後（第 ${nextStop[0]} 圈）入站換${TN[nextStop[1]]}。`, null,
      [keep("照計劃", "圈數已按輪胎壽命排好", "未必配合到前後對手嘅動向"), pitChoice(nextStop[1]),
        ch("延遲三圈", ["plan", ([[Math.min(N - 2, nextStop[0] + 3), nextStop[1]]] as Stop[]).concat(future.slice(1))],
          "下一段輪胎短三圈、新啲；多三圈機會等安全車", `套胎大約仲有 ${Math.max(0, Math.floor(toCliff))} 圈壽命，拖得耐會慢，亦易被 undercut`)]);
  }

  // --- team-mate in the way ------------------------------------------
  mem.mateStuck = (ahead && ahead === mate && gA !== null && gA < 1.3) ? (mem.mateStuck || 0) + 1 : 0;
  if (mate && mem.mateStuck >= 2 && !cool("mate", 8) && c.cleanTarget < mate.cleanTarget - 0.2) {
    return msg("driver", "mate", `我快過 ${mate.d.code}，可唔可以叫佢讓？`,
      `${code} 每圈快約 ${(mate.cleanTarget - c.cleanTarget).toFixed(1)} 秒。換位可以唔使互相阻住。車手未必肯聽。`,
      [ch(`叫 ${mate.d.code} 讓路`, ["letby", mate.d.code], `${code} 唔使再被阻，兩架車合計快啲`, `${mate.d.code} 跌一位；佢可能唔肯聽，進取嘅車手更易拒絕`),
        keep("自由比賽", "唔干預車手，公平", `${code} 繼續喺亂流入面蝕時間蝕胎，兩架車可能互相拖慢`)]);
  }

  // --- stuck behind a rival ------------------------------------------
  mem.stuck = (ahead && ahead !== mate && gA !== null && gA < 1.0) ? (mem.stuck || 0) + 1 : 0;
  if (ahead && mem.stuck >= 3 && c.mode !== "attack" && c.energy > 30 && !cool("stuck", 6)) {
    // worth burning tyres only when this set is coming off soon anyway
    const soon = left <= 6 || (nextStop && nextStop[0] - lap <= 5);
    const go = [modeCh("attack", 3, "攻擊三圈"),
      ch("強攻三圈（有風險）", ["lunge", 3], "每次出手嘅超車機會大幅提高", "每次失敗有 8% 機會鎖死衝闊（蝕 1.5 至 3.5 秒兼磨胎），2% 機會撞欄退賽")];
    const hold = keep("保持", "唔蝕胎、唔冒險，等對手入站或者犯錯", `繼續被 ${ahead.d.code} 阻住，每圈蝕時間`);
    return msg("driver", "stuck", `跟咗 ${ahead.d.code} 幾圈都過唔到。可唔可以用多啲電攻？`,
      soon ? `呢套胎就嚟換，可以搏。攻擊每圈快 ${Math.abs(modes.attack.pace_s).toFixed(2)} 秒，電池 ${Math.round(c.energy)}%。`
        : `呢套胎仲要用好耐。攻擊每圈快 ${Math.abs(modes.attack.pace_s).toFixed(2)} 秒，但輪胎耗損多六成，未必過到，建議忍住。`,
      soon ? go.concat([hold]) : [hold].concat(go));
  }

  // --- battery ---------------------------------------------------------
  if (c.energy <= 8 && modes[c.mode].pace_s < 0 && !cool("battery", 4)) {
    return msg("eng", "battery", `電池得返 ${Math.round(c.energy)}%，再催谷已經冇用。`, null,
      [modeCh("standard"), modeCh("conserve", null, "保胎充電")]);
  }

  // --- last laps -------------------------------------------------------
  if (left <= 5 && left >= 2 && ahead && ahead !== mate && gA !== null && gA < 2.5 && c.energy > 35 && c.mode !== "attack" && !cool("finale", 10)) {
    return msg("driver", "finale", `最後 ${left} 圈，${ahead.d.code} 就喺前面 ${gA.toFixed(1)} 秒。可唔可以全力攻？`, null,
      [ch("全力攻到完", ["mode", "attack"], `每圈快約 ${Math.abs(md("attack").pace_s).toFixed(2)} 秒，得返幾圈唔使再慳胎`, `電池每圈 ${md("attack").energy}%（而家 ${Math.round(c.energy)}%），用盡就冇效`),
        keep("保持", "穩陣攞而家嘅名次", "放棄咗追上一位嘅機會")]);
  }

  // --- nothing around ---------------------------------------------------
  if ((gA === null || gA > 7) && (gB === null || gB > 9) && c.mode === "standard" && left > 8 && lap > 5 && !cool("clear", 14)) {
    return msg("eng", "clear", "前後都冇車。", "可以保胎延長呢套胎，或者推進拉開差距預備入站。",
      [keep("照舊", "車手自己會收油保胎", "冇特別著數"), modeCh("conserve"), modeCh("push")]);
  }

  // --- the driver just talking: nothing to decide ---------------------------
  if (lap >= 4 && left > 3 && !cool("chat", 7) && Math.random() < 0.22) {
    const pool: string[] = [];
    if (ahead && gA !== null && gA < 1.2) pool.push(`跟住 ${ahead.d.code} 好難，啲亂流搞到前輪冇晒抓地。`, `${ahead.d.code} 直路好快，我埋唔到去。`, `${ahead.d.code} 煞車煞得好早，差啲撞上去。`);
    if (behind && gB !== null && gB < 1.0) pool.push(`${behind.d.code} 痴到好實，倒後鏡入面全部都係佢。`, `後面 ${behind.d.code} 成日探頭，好煩。`);
    if ((gA === null || gA > 5) && (gB === null || gB > 5)) pool.push("前後都冇車，有啲悶。有冇嘢報告？", "架車今日幾順，平衡好好。", "而家咩名次？唔好淨係話我知差距。");
    if (c.tyreAge > 15) pool.push("啲胎開始攰，不過仲頂得住。", "後輪開始有啲滑，我會小心啲出彎。");
    if (c.energy < 25) pool.push("電池成日唔夠用，直路好蝕底。");
    pool.push("飲水系統又冇水出。", "今日車廂好熱。", "頭盔擋風片黐咗好多蚊蟲。", "頭先有架慢車阻咗我半個彎。", "唔使成日同我講嘢，我知自己做緊乜。");
    const mm = msg("driver", "chat", pool[Math.floor(Math.random() * pool.length)], null, [keep("收到", "呢句只係車手講吓，唔使決定", "冇")]);
    mm.chat = true;
    return mm;
  }

  // --- routine report: nothing urgent, but the pit wall keeps talking ------
  if (lap >= 3 && left > 3 && (mem.lastAt === undefined || lap - mem.lastAt >= 4)) {
    const h = hist.find((x) => x.lap === lap - 3);
    const trend = (now: number, was: number | null | undefined, same: boolean | undefined) => (same && was !== null && was !== undefined) ? (was - now) / 3 : null;
    const parts: string[] = [];
    let catching = false, caught = false;
    if (ahead && gA !== null) {
      const r = trend(gA, h && h.ga, h && h.a === c.aheadCode);
      let t = `前車 ${ahead.d.code} ${gA.toFixed(1)} 秒`;
      if (r !== null) {
        if (r > 0.05) { const n = Math.ceil(gA / r); t += `，近三圈每圈追近 ${r.toFixed(2)} 秒` + (n <= left ? `，照咁約 ${n} 圈後追到` : "，照咁到完場都追唔到"); catching = n <= left; }
        else if (r < -0.05) t += `，近三圈每圈拉遠 ${(-r).toFixed(2)} 秒`;
        else t += "，差距冇變";
      }
      parts.push(t);
    } else parts.push("前面冇車");
    if (behind && gB !== null) {
      const r = trend(gB, h && h.gb, h && h.b === c.behindCode);
      let t = `後車 ${behind.d.code} ${gB.toFixed(1)} 秒`;
      if (r !== null) {
        if (r > 0.05) { const n = Math.ceil(gB / r); t += `，每圈追近 ${r.toFixed(2)} 秒` + (n <= left ? `，約 ${n} 圈後到你車尾` : ""); caught = n <= left; }
        else if (r < -0.05) t += `，每圈拉開 ${(-r).toFixed(2)} 秒`;
        else t += "，差距冇變";
      }
      parts.push(t);
    }
    const tyre = `${TN[c.compound]}已跑 ${c.tyreAge} 圈` + (toCliff > 0 ? `，預計仲有約 ${Math.floor(toCliff)} 圈先急跌` : "，已經過咗極限") + (nextStop ? `；計劃${describe([nextStop], c)}` : "；計劃跑到完");
    const opts = [keep("照舊", "唔改跑法，按計劃行", catching || caught ? "差距會照而家嘅趨勢變" : "冇明顯壞處")];
    if (c.mode !== "push" && c.mode !== "attack") opts.push(modeCh("push", 3, caught ? "推進三圈守位" : "推進三圈"));
    if (c.mode !== "conserve") opts.push(modeCh("conserve"));
    const m2 = msg("eng", "status", parts.join("；") + "。" + tyre + "。", "例行報告，唔使即刻決定。", opts);
    m2.keep = 2;
    return m2;
  }
  return null;
}

export { project, advise, describe };
