/* The race engineer: projections, advice and the driver's radio questions.
 *
 * It only uses what a real pit wall has: its own cars' tyres and plan, and
 * for rivals the public timing screen (lap times, tyre compound and age,
 * gaps). Rivals' tyres are judged with our own tyre numbers and their plans
 * are guessed, so every projection is an estimate and ignores traffic.
 */
(function (root, factory) {
  if (typeof module === "object" && module.exports) module.exports = factory();
  else root.PitwallEngineer = factory();
})(typeof self !== "undefined" ? self : this, function () {
  "use strict";

  const TN = { S: "軟胎", M: "中胎", H: "硬胎" };
  const running = (c) => !c.dnf && !c.finished;

  // time of the lap run at tyre age n-1 → n, from our own tyre table
  function inc(T, k, n) {
    const t = T.cost[k], i = Math.max(1, Math.min(n, t.length - 1));
    return t[i] - t[i - 1];
  }

  // A car's underlying pace: recent clean laps with tyre and fuel effects taken out.
  function paceOffsets(race, T) {
    const tr = race.t, need = {}, sums = {};
    for (const c of race.cars) if (running(c)) need[c.d.code] = 3;
    for (let i = race.lapLog.length - 1; i >= 0; i--) {
      const r = race.lapLog[i], code = r[0];
      if (!need[code] || r[7] || r[8] || r[10] || r[2] < 2) continue;
      const fuel = Math.max(0, tr.fuel_start_kg - tr.fuel_burn_kg_per_lap * (r[2] - 1)) * tr.fuel_effect_s_per_kg;
      (sums[code] = sums[code] || []).push(r[3] - inc(T, r[4], r[5]) - fuel);
      need[code]--;
    }
    const out = {}, all = [];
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
  function guessPlan(T, comp, age, lap, used) {
    const left = T.N - lap, life = T.life[comp] - age;
    if (life >= left && used.size >= 2) return [];
    const stopLap = lap + Math.max(1, Math.min(life, left - 1));
    const [k0, later] = T.finishPlan(T.N - stopLap, used);
    return [[stopLap, k0]].concat(later.map(([n, k]) => [stopLap + n, k]));
  }

  const effAge = (c) => Math.round(c.tyreWear / c.tyres.wearPerLap);
  const sig = (plan) => plan.map(([l, k]) => l + k).join(",");

  function describe(plan, c) {
    if (!plan.length) return "唔再入站，跑到完";
    return plan.map(([lap, k]) => (lap <= c.lap + 1 ? "本圈入站換" : `第 ${lap} 圈換`) + TN[k]).join(" → ");
  }

  /* Options for one of our cars with an estimated finishing position each. */
  function project(race, code) {
    const c = race.byCode[code];
    if (!c || !running(c) || race.chequered) return null;
    const T = c.tyres, N = T.N, tr = race.t, sc = race.scLapsLeft > 0;
    const order = race.runningOrder().filter(running);
    const leader = order[0];
    const offs = paceOffsets(race, T);
    const off = (o) => (offs[o.d.code] !== undefined ? offs[o.d.code] : offs._field + 0.5);
    const gap = (o, i) => sc ? i * 0.7 : (leader.dist - o.dist) / tr.length_m * tr.base_lap_s;
    const rivals = [];
    order.forEach((o, i) => {
      if (o === c) return;
      const plan = guessPlan(T, o.compound, o.tyreAge, o.lap, o.compoundsUsed);
      rivals.push(gap(o, i) + (N - o.lap) * off(o) + T.stayOut(o.compound, o.tyreAge, o.lap, plan) + Math.max(0, o.pitLeft));
    });
    const myGap = gap(c, order.indexOf(c)), b = off(c), age = effAge(c), next = c.lap + 1;
    const scSaving = T.pit * (1 - tr.pit_loss_sc_factor);
    const time = (plan) => (N - c.lap) * b + T.stayOut(c.compound, age, c.lap, plan)
      - (sc && plan.length && plan[0][0] <= next ? scSaving : 0) + Math.max(0, c.pitLeft);
    const legal = (plan) => new Set([...c.compoundsUsed, ...plan.map((p) => p[1])]).size >= 2;
    const fix = (plan) => plan.map(([lap, k]) => [Math.max(lap, next), k]);

    const cand = [];
    let planA = fix(c.plan.slice(1 + c.stops));
    if (c.pendingPit) {
      planA = [[next, c.pendingPit]].concat(T.finishPlan(N - next, c.compoundsUsed, c.pendingPit)[1].map(([n, k]) => [next + n, k]));
    }
    cand.push({ id: "A", name: c.pendingPit ? "已叫入站" : "按計劃", plan: planA });
    if (c.pitLeft <= 0 && N - next >= 2 && !c.pendingPit) {
      const o = T.finishPlan(N - next, c.compoundsUsed);
      cand.push({ id: "B", name: sc ? "安全車入站" : "而家入站", plan: [[next, o[0]]].concat(o[1].map(([n, k]) => [next + n, k])) });
      const late = guessPlan(T, c.compound, age, c.lap, c.compoundsUsed);
      cand.push({ id: "C", name: "盡量延遲", plan: late });
      const soft = T.finishPlan(N - next, c.compoundsUsed, "S");
      cand.push({ id: "D", name: "換軟胎搏殺", plan: [[next, "S"]].concat(soft[1].map(([n, k]) => [next + n, k])) });
    }
    const seen = new Set(), options = [];
    for (const o of cand) {
      const key = sig(o.plan);
      if (seen.has(key) || (!legal(o.plan) && o.id !== "A")) continue;
      seen.add(key);
      o.time = time(o.plan);
      o.pos = 1 + rivals.filter((r) => r < myGap + o.time).length;
      o.legal = legal(o.plan);
      o.text = describe(o.plan, c);
      o.now = o.plan.length > 0 && o.plan[0][0] <= next;
      options.push(o);
    }
    const A = options[0];
    for (const o of options) o.delta = o.time - A.time;
    // keep A, B and the better of the rest
    const rest = options.filter((o) => o.id !== "A" && o.id !== "B").sort((x, y) => x.time - y.time).slice(0, 1);
    const keep = options.filter((o) => o.id === "A" || o.id === "B").concat(rest);
    keep.forEach((o, i) => { o.letter = "ABC"[i]; });
    return { options: keep, sc, best: keep.slice().sort((x, y) => x.time - y.time)[0] };
  }

  /* One radio message (or null) for one of our cars. Called when the car
     completes a lap, and once when a safety car comes out (event = "sc").
     `mem` is this car's memory between calls. */
  function advise(race, code, mem, event) {
    const c = race.byCode[code];
    if (!c || !running(c) || race.chequered || c.pitLeft > 0) return null;
    const T = c.tyres, N = T.N, lap = c.lap, left = N - lap, next = lap + 1;
    const modes = race.modes, m = race.m;
    const cool = (kind, laps) => mem[kind] !== undefined && lap - mem[kind] < laps;
    const mark = (kind) => { mem[kind] = lap; };
    const ahead = c.aheadCode ? race.byCode[c.aheadCode] : null;
    const behind = c.behindCode ? race.byCode[c.behindCode] : null;
    const gA = c.gapAhead, gB = c.gapBehind;
    const mate = race.mateOf(code);
    const age = effAge(c);
    const comp = race.w.compounds[c.compound];
    const toCliff = (comp.cliff_lap - c.tyreWear) / (T.wearPerLap * modes[c.mode].wear);
    const future = c.plan.slice(1 + c.stops);
    const nextStop = future.length ? future[0] : null;
    const fresh = left > 2 ? T.finishPlan(left - 1, c.compoundsUsed) : null;
    const pitK = fresh ? fresh[0] : (nextStop ? nextStop[1] : T.hardest);
    // what stopping now costs over the whole race, against the current plan (seconds; null = cannot stop now)
    let nowCost;
    const pitNowCost = () => {
      if (nowCost === undefined) {
        const p = project(race, code), B = p && p.options.find((o) => o.id === "B");
        nowCost = B ? { delta: B.delta, pos: B.pos, posA: p.options[0].pos } : null;
      }
      return nowCost;
    };
    const msg = (from, kind, text, rec, choices) => { mark(kind); return { code, from, kind, text, rec, choices, lap }; };
    const pitChoice = (k) => ({ label: `本圈入站換${TN[k]}`, act: ["pit", k] });

    // remember who is around us, to notice when one of them stops
    const prev = mem.around || {};
    mem.around = { a: c.aheadCode, aStops: ahead ? ahead.stops : 0, ga: gA, b: c.behindCode, bStops: behind ? behind.stops : 0, gb: gB };

    // --- safety car ---------------------------------------------------
    if (event === "sc") {
      if (left < m.sc_stop_min_laps_left) return null;
      const call = T.safetyCarCall(c.compound, age, lap, future, c.compoundsUsed);
      const cost = (race.t.pit_loss_s * race.t.pit_loss_sc_factor).toFixed(0);
      if (call) return msg("driver", "sc", "安全車！入唔入站？",
        `建議入站換${TN[call[0]]}。而家入站只蝕約 ${cost} 秒，套胎已經跑咗 ${c.tyreAge} 圈。`,
        [pitChoice(call[0]), { label: "留喺賽道", act: ["stay"] }]);
      return msg("driver", "sc", "安全車！入唔入站？",
        `建議留喺賽道。套胎先跑咗 ${c.tyreAge} 圈，入站會失位，唔抵。`,
        [{ label: "留喺賽道", act: ["stay"] }, pitChoice(pitK)]);
    }
    if (race.scLapsLeft > 0 || lap < 2) return null;

    // --- a rival near us has just stopped ------------------------------
    if (prev.b && prev.gb !== null && prev.gb < 3 && left > 6 && c.tyreAge >= 6 && !cool("covered", 3)) {
      const r = race.byCode[prev.b];
      const pc = r && running(r) && r.stops > prev.bStops ? pitNowCost() : null;
      if (pc) {
        const cheap = pc.delta <= 2;
        const choices = [pitChoice(pitK), { label: "照計劃", act: ["none"] }, { label: "推進兩圈先入", act: ["mode", "push", 2] }];
        if (!cheap) choices.splice(0, 2, choices[1], choices[0]);
        return msg("eng", "covered", `${prev.b} 啱啱入咗站，想 undercut 你。`,
          cheap ? `本圈跟住入站可以守住位置，成場計只慢約 ${Math.max(0, pc.delta).toFixed(0)} 秒。`
            : `而家跟入太早，成場計要慢約 ${pc.delta.toFixed(0)} 秒。建議照計劃，位置遲啲用新胎追返。`, choices);
      }
    }
    if (prev.a && prev.ga !== null && prev.ga < 3 && left > 6 && !cool("overcut", 4)) {
      const r = race.byCode[prev.a];
      if (r && running(r) && r.stops > prev.aStops && toCliff > 3) {
        return msg("eng", "overcut", `前面 ${prev.a} 入咗站，你而家前面冇車。`,
          `套胎仲有約 ${Math.floor(toCliff)} 圈。可以推進兩圈試 overcut，或者本圈跟入。`,
          [{ label: "推進兩圈", act: ["mode", "push", 2] }, pitChoice(pitK), { label: "照計劃", act: ["none"] }]);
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
          [pitChoice(fresh[0]), { label: "唔使，照計劃", act: ["none"] }]);
      }
    }

    // --- tyres nearly finished -----------------------------------------
    if (toCliff <= 2 && left > 4 && !c.pendingPit && (!nextStop || nextStop[0] > lap + 2 || !c.auto) && !cool("tyres", 3)) {
      return msg("driver", "tyres", "後胎開始滑，仲要撐幾多圈？",
        `套${TN[c.compound]}大約 ${Math.max(0, Math.floor(toCliff))} 圈後圈速會急跌。建議入站。`,
        [pitChoice(pitK), { label: "保胎撐多幾圈", act: ["mode", "conserve"] }]);
    }

    // --- things the engineer cannot work out: the player decides ---------
    // 1. overheard radio: a rival near us is about to stop (right about three times in four)
    if (left > 8 && c.tyreAge >= 5 && !c.pendingPit && !cool("intel", 4)) {
      for (const [r, g, lim] of [[ahead, gA, 3.0], [behind, gB, 2.5]]) {
        if (!r || r === mate || g === null || g > lim) continue;
        const nx = r.plan[1 + r.stops];
        const real = !!nx && nx[0] === r.lap + 2;
        const pc = pitNowCost();
        if (!pc || pc.delta > 3) continue;          // too far from our own stop to be worth a gamble
        if (real ? Math.random() < 0.8 : Math.random() < 0.025) {
          const mm = msg("eng", "intel", `情報：截聽到 ${r.d.team.name} 嘅無線電，${r.d.code} 準備下圈入站。`,
            `呢類情報大約四次準三次，我核實唔到。搶先本圈入站可以${r === ahead ? ' undercut 佢' : '唔畀佢 undercut'}` + (pc ? `；成場計${pc.delta > 0.5 ? '慢約 ' + pc.delta.toFixed(0) + ' 秒' : '差唔多'}。` : '。'),
            [{ label: `搶先本圈入站換${TN[pitK]}`, act: ["pit", pitK] }, { label: "唔理", act: ["none"] }]);
          mm.noRec = true;
          return mm;
        }
      }
    }
    // 2. the driver's feel for this set of tyres, before it shows in the lap times
    if (c.tyreAge === 5 && nextStop && left > 8 && mem.feelStint !== c.stops) {
      mem.feelStint = c.stops;
      const noise = Math.exp(0.04 * Math.sqrt(-2 * Math.log(1 - Math.random())) * Math.cos(2 * Math.PI * Math.random()));
      const est = c.setLife * noise, life = T.life[c.compound];
      if (est > 1.08 || est < 0.92) {
        const n = Math.max(2, Math.round(Math.abs(est - 1) * life));
        const good = est > 1;
        const lapTo = good ? Math.min(N - 2, nextStop[0] + n) : Math.max(next, nextStop[0] - n);
        const mm = msg("driver", "feel", good ? "呢套胎感覺好好，應該撐得耐過預期。" : "呢套胎唔對路，抓地跌得快過平時。",
          "數據要多幾圈先睇得出，而家我計唔到。車手嘅感覺通常準，但唔係次次。",
          [{ label: good ? `延遲 ${n} 圈入站` : `提早 ${n} 圈入站`, act: ["plan", [[lapTo, nextStop[1]]].concat(future.slice(1))] }, { label: "照計劃", act: ["none"] }]);
        mm.noRec = true;
        return mm;
      }
    }

    // --- planned stop is close -----------------------------------------
    if (c.auto && nextStop && nextStop[0] === lap + 2 && mem.stopTold !== nextStop[0]) {
      mem.stopTold = nextStop[0];
      return msg("eng", "window", `計劃兩圈後（第 ${nextStop[0]} 圈）入站換${TN[nextStop[1]]}。`, null,
        [{ label: "照計劃", act: ["none"] }, pitChoice(nextStop[1]),
          { label: "延遲三圈", act: ["plan", [[Math.min(N - 2, nextStop[0] + 3), nextStop[1]]].concat(future.slice(1))] }]);
    }

    // --- team-mate in the way ------------------------------------------
    mem.mateStuck = (ahead && ahead === mate && gA !== null && gA < 1.3) ? (mem.mateStuck || 0) + 1 : 0;
    if (mem.mateStuck >= 2 && !cool("mate", 8) && c.cleanTarget < mate.cleanTarget - 0.2) {
      return msg("driver", "mate", `我快過 ${mate.d.code}，可唔可以叫佢讓？`,
        `${code} 每圈快約 ${(mate.cleanTarget - c.cleanTarget).toFixed(1)} 秒。換位可以唔使互相阻住。車手未必肯聽。`,
        [{ label: `叫 ${mate.d.code} 讓路`, act: ["letby", mate.d.code] }, { label: "自由比賽", act: ["none"] }]);
    }

    // --- stuck behind a rival ------------------------------------------
    mem.stuck = (ahead && ahead !== mate && gA !== null && gA < 1.0) ? (mem.stuck || 0) + 1 : 0;
    if (mem.stuck >= 3 && c.mode !== "attack" && c.energy > 30 && !cool("stuck", 6)) {
      // worth burning tyres only when this set is coming off soon anyway
      const soon = left <= 6 || (nextStop && nextStop[0] - lap <= 5);
      const go = [{ label: "攻擊三圈", act: ["mode", "attack", 3] }, { label: "強攻三圈（有風險）", act: ["lunge", 3] }];
      const hold = { label: "保持", act: ["none"] };
      return msg("driver", "stuck", `跟咗 ${ahead.d.code} 幾圈都過唔到。可唔可以用多啲電攻？`,
        soon ? `呢套胎就嚟換，可以搏。攻擊每圈快 ${Math.abs(modes.attack.pace_s).toFixed(2)} 秒，電池 ${Math.round(c.energy)}%。`
          : `呢套胎仲要用好耐。攻擊每圈快 ${Math.abs(modes.attack.pace_s).toFixed(2)} 秒，但輪胎耗損多六成，未必過到，建議忍住。`,
        soon ? go.concat([hold]) : [hold].concat(go));
    }

    // --- battery ---------------------------------------------------------
    if (c.energy <= 8 && modes[c.mode].pace_s < 0 && !cool("battery", 4)) {
      return msg("eng", "battery", `電池得返 ${Math.round(c.energy)}%，再催谷已經冇用。`, null,
        [{ label: "轉返標準", act: ["mode", "standard"] }, { label: "保胎充電", act: ["mode", "conserve"] }]);
    }

    // --- last laps -------------------------------------------------------
    if (left <= 5 && left >= 2 && ahead && ahead !== mate && gA !== null && gA < 2.5 && c.energy > 35 && c.mode !== "attack" && !cool("finale", 10)) {
      return msg("driver", "finale", `最後 ${left} 圈，${ahead.d.code} 就喺前面 ${gA.toFixed(1)} 秒。可唔可以全力攻？`, null,
        [{ label: "全力攻到完", act: ["mode", "attack"] }, { label: "保持", act: ["none"] }]);
    }

    // --- nothing around ---------------------------------------------------
    if ((gA === null || gA > 7) && (gB === null || gB > 9) && c.mode === "standard" && left > 8 && lap > 5 && !cool("clear", 14)) {
      return msg("eng", "clear", "前後都冇車。", "可以保胎延長呢套胎，或者推進拉開差距預備入站。",
        [{ label: "照舊", act: ["none"] }, { label: "保胎", act: ["mode", "conserve"] }, { label: "推進", act: ["mode", "push"] }]);
    }
    return null;
  }

  return { project, advise, describe };
});
