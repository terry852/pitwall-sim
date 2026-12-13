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
    const T = c.tyres, N = T.N, tr = race.t, sc = race.scLapsLeft > 0, m = race.m;
    const order = race.runningOrder().filter(running);
    const leader = order[0];
    const offs = paceOffsets(race, T);
    const off = (o) => (offs[o.d.code] !== undefined ? offs[o.d.code] : offs._field + 0.5);
    const gap = (o, i) => sc ? i * 0.7 : (leader.dist - o.dist) / tr.length_m * tr.base_lap_s;
    const rivals = [], onTrack = [];
    order.forEach((o, i) => {
      if (o === c) return;
      if (o.pitLeft <= 0) onTrack.push([gap(o, i), o.d.code]);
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
    // where a stop now puts us back on the track
    const loss = T.pit * (sc ? tr.pit_loss_sc_factor : 1);
    const rejoin = { loss, ahead: null, gapAhead: null };
    for (const [g, rc] of onTrack) {
      const d = myGap + loss - g;
      if (d > 0 && (rejoin.gapAhead === null || d < rejoin.gapAhead)) { rejoin.gapAhead = d; rejoin.ahead = rc; }
    }
    const stopsOf = (o) => o.plan.length;
    for (const o of options) {
      const pros = [], cons = [];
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
      if (o.now && !sc && (rejoin.gapAhead === null || rejoin.gapAhead > 2.5)) pros.push(rejoin.ahead ? `出站後前面有 ${rejoin.gapAhead.toFixed(1)} 秒空位，新胎可以全速跑` : "出站後前面冇車");
      if (stopsOf(o) < stopsOf(A)) pros.push(`少入 ${stopsOf(A) - stopsOf(o)} 次站，每次慳約 ${Math.round(T.pit)} 秒，保住賽道位置`);
      if (o.plan.length && lastLen <= 0.6 * T.life[k] && lastLen < N - c.lap) pros.push(`最後一段輪胎只跑 ${lastLen} 圈，尾段可以放心進攻`);
      if (o.id === "C") pros.push("留喺賽道耐啲，之後如果出安全車可以平價入站");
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
        nowCost = B ? { delta: B.delta, pos: B.pos, posA: p.options[0].pos, rejoin: p.rejoin } : null;
      }
      return nowCost;
    };
    const msg = (from, kind, text, rec, choices) => { mark(kind); return { code, from, kind, text, rec, choices, lap }; };
    const md = (k) => modes[k];
    const pct = (x) => Math.round(Math.abs(x - 1) * 100);
    // every choice says what it gains and what it risks
    const ch = (label, act, pro, con) => ({ label, act, pro, con });
    const pitCh = (k, label) => {
      const perLap = inc(T, c.compound, age + 2) - inc(T, k, 3);
      const sc = race.scLapsLeft > 0;
      const loss = race.t.pit_loss_s * (sc ? race.t.pit_loss_sc_factor : 1);
      const pc = pitNowCost();
      let con = `入站蝕約 ${Math.round(loss)} 秒賽道位置`;
      if (pc) {
        con += pc.delta > 1 ? `；成場計慢約 ${Math.round(pc.delta)} 秒` : pc.delta < -1 ? "" : "；成場計差唔多";
        if (!sc && pc.rejoin.ahead && pc.rejoin.gapAhead <= 2.5) con += `；出站會塞喺 ${pc.rejoin.ahead} 後面`;
        if (sc) con += "；車陣拉埋咗，會跌幾個位";
      }
      let pro = `換上新${TN[k]}，每圈即時快約 ${Math.max(0, perLap).toFixed(1)} 秒`;
      if (pc && pc.delta < -1) pro += `；成場計快約 ${Math.round(-pc.delta)} 秒`;
      if (pc && !sc && (!pc.rejoin.ahead || pc.rejoin.gapAhead > 2.5)) pro += "；出站前面有空位";
      return ch(label || `本圈入站換${TN[k]}`, ["pit", k], pro, con);
    };
    const modeCh = (k, laps, label) => {
      const d = md(k);
      if (k === "conserve") return ch(label || "保胎", ["mode", k, laps], `輪胎耗損少 ${pct(d.wear)}%，套胎撐耐啲；電池每圈 +${d.energy}%`,
        `每圈慢約 ${d.pace_s.toFixed(2)} 秒` + (gB !== null && gB < 4 ? `，後面 ${c.behindCode} 只差 ${gB.toFixed(1)} 秒會追近` : ""));
      if (k === "standard") return ch(label || "轉返標準", ["mode", k], "唔再額外耗胎耗電", "冇咗催谷嘅速度");
      return ch(label || (k === "push" ? "推進" : "攻擊"), ["mode", k, laps], `每圈快約 ${Math.abs(d.pace_s).toFixed(2)} 秒`,
        `輪胎耗損多 ${pct(d.wear)}%，套胎早啲到極限；電池每圈 ${d.energy}%（而家 ${Math.round(c.energy)}%）`);
    };
    const keep = (label, pro, con) => ch(label || "照計劃", ["none"], pro || "唔使冒險，按原定計劃行", con || "冇明顯壞處");
    const pitChoice = (k) => pitCh(k);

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
        [pitChoice(call[0]), ch("留喺賽道", ["stay"], "保住而家嘅位置，仲可能因為前面啲車入站而升位", `套胎已經 ${c.tyreAge} 圈，重開後換咗新胎嘅對手會快過你；之後要喺綠旗下入站，蝕足 ${Math.round(race.t.pit_loss_s)} 秒`)]);
      return msg("driver", "sc", "安全車！入唔入站？",
        `建議留喺賽道。套胎先跑咗 ${c.tyreAge} 圈，入站會失位，唔抵。`,
        [ch("留喺賽道", ["stay"], `保住位置；套胎先 ${c.tyreAge} 圈，仲好新`, "如果好多對手入站，佢哋重開後有新胎優勢"), pitChoice(pitK)]);
    }
    if (race.scLapsLeft > 0 || lap < 2) return null;

    // --- a rival near us has just stopped ------------------------------
    if (prev.b && prev.gb !== null && prev.gb < 3 && left > 6 && c.tyreAge >= 6 && !cool("covered", 3)) {
      const r = race.byCode[prev.b];
      const pc = r && running(r) && r.stops > prev.bStops ? pitNowCost() : null;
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
    if (prev.a && prev.ga !== null && prev.ga < 3 && left > 6 && !cool("overcut", 4)) {
      const r = race.byCode[prev.a];
      if (r && running(r) && r.stops > prev.aStops && toCliff > 3) {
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
      for (const [r, g, lim] of [[ahead, gA, 3.0], [behind, gB, 2.5]]) {
        if (!r || r === mate || g === null || g > lim) continue;
        const nx = r.plan[1 + r.stops];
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
      const noise = Math.exp(0.04 * Math.sqrt(-2 * Math.log(1 - Math.random())) * Math.cos(2 * Math.PI * Math.random()));
      const est = c.setLife * noise, life = T.life[c.compound];
      if (est > 1.08 || est < 0.92) {
        const n = Math.max(2, Math.round(Math.abs(est - 1) * life));
        const good = est > 1;
        const lapTo = good ? Math.min(N - 2, nextStop[0] + n) : Math.max(next, nextStop[0] - n);
        const mm = msg("driver", "feel", good ? "呢套胎感覺好好，應該撐得耐過預期。" : "呢套胎唔對路，抓地跌得快過平時。",
          "數據要多幾圈先睇得出，而家我計唔到。車手嘅感覺通常準，但唔係次次。",
          [ch(good ? `延遲 ${n} 圈入站` : `提早 ${n} 圈入站`, ["plan", [[lapTo, nextStop[1]]].concat(future.slice(1))],
            good ? "如果車手啱，可以用盡呢套好胎，下一段輪胎短啲、新啲" : "如果車手啱，可以避開輪胎急跌嗰幾圈",
            good ? "如果車手錯，尾嗰幾圈會跑過極限，圈速急跌" : "如果車手錯，就白白提早入站，下一段輪胎要跑耐啲"),
            keep("照計劃", "按數據行，唔靠感覺", good ? "如果車手啱，就浪費咗一套好胎嘅壽命" : "如果車手啱，入站前幾圈會好慢，易失位")]);
        mm.noRec = true;
        return mm;
      }
    }

    // --- planned stop is close -----------------------------------------
    if (c.auto && nextStop && nextStop[0] === lap + 2 && mem.stopTold !== nextStop[0]) {
      mem.stopTold = nextStop[0];
      return msg("eng", "window", `計劃兩圈後（第 ${nextStop[0]} 圈）入站換${TN[nextStop[1]]}。`, null,
        [keep("照計劃", "圈數已按輪胎壽命排好", "未必配合到前後對手嘅動向"), pitChoice(nextStop[1]),
          ch("延遲三圈", ["plan", [[Math.min(N - 2, nextStop[0] + 3), nextStop[1]]].concat(future.slice(1))],
            "下一段輪胎短三圈、新啲；多三圈機會等安全車", `套胎大約仲有 ${Math.max(0, Math.floor(toCliff))} 圈壽命，拖得耐會慢，亦易被 undercut`)]);
    }

    // --- team-mate in the way ------------------------------------------
    mem.mateStuck = (ahead && ahead === mate && gA !== null && gA < 1.3) ? (mem.mateStuck || 0) + 1 : 0;
    if (mem.mateStuck >= 2 && !cool("mate", 8) && c.cleanTarget < mate.cleanTarget - 0.2) {
      return msg("driver", "mate", `我快過 ${mate.d.code}，可唔可以叫佢讓？`,
        `${code} 每圈快約 ${(mate.cleanTarget - c.cleanTarget).toFixed(1)} 秒。換位可以唔使互相阻住。車手未必肯聽。`,
        [ch(`叫 ${mate.d.code} 讓路`, ["letby", mate.d.code], `${code} 唔使再被阻，兩架車合計快啲`, `${mate.d.code} 跌一位；佢可能唔肯聽，進取嘅車手更易拒絕`),
          keep("自由比賽", "唔干預車手，公平", `${code} 繼續喺亂流入面蝕時間蝕胎，兩架車可能互相拖慢`)]);
    }

    // --- stuck behind a rival ------------------------------------------
    mem.stuck = (ahead && ahead !== mate && gA !== null && gA < 1.0) ? (mem.stuck || 0) + 1 : 0;
    if (mem.stuck >= 3 && c.mode !== "attack" && c.energy > 30 && !cool("stuck", 6)) {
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
    return null;
  }

  return { project, advise, describe };
});
