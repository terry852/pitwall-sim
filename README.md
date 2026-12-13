# Pitwall Sim — 賽車經理遊戲：比賽模擬核心

呢個專案係「F1 車隊經理模擬遊戲」開發次序嘅第一步：一個可以校準到貼近現實嘅比賽模擬器。核心準咗，先至喺上面加經營、研發同介面。

- 設計文件（即時版）：https://claude.ai/artifact/EjAHboM2puCjQtAvE6s7BR
- 比賽畫面設計稿（三個主題）：https://claude.ai/artifact/GqPukVwZ8eeJ5ctB3Lrw6r
- 設計文件嘅 Markdown 副本放喺 `docs/design-doc.md`（由設計文件嘅 Export › Markdown 匯出）

所有車隊、車手同賽道都係虛構嘅，唔用任何 F1 商標。

## 行一場比賽

只需要 Python 3.10 或以上，唔使安裝其他套件（校準腳本另外要 numpy）。

```bash
python run_race.py                       # 一場比賽（seed 1）
python run_race.py --seed 7 --verbose    # 顯示所有事件，包括超車同失誤
python run_race.py --cmd CHE:20:pit:H --cmd CHE:30:mode:push   # 以經理身份落指令
python run_race.py --stats 300           # 無畫面跑 300 場，睇統計分佈
python tests/test_engine.py              # 基本檢查
```

指令格式：`車手代號:圈數:pit:輪胎` 或 `車手代號:圈數:mode:跑法`。跑法有 `conserve`（保胎）、`standard`、`push`、`attack`。

## 玩一場（比賽畫面原型）

```bash
npm install                # 只需一次：TypeScript 編譯器同 esbuild
python web/build.py        # 先檢查類型，再產生 web/dist/index.html，用瀏覽器開就玩到
python web/check_parity.py # 檢查瀏覽器版引擎同 Python 版、真實比賽係咪一致（要 node 同 numpy）
```

- `web/src/engine.ts`：遊戲引擎（TypeScript，嚴格類型檢查）。由 `sim/` 引擎逐行對譯而成，另加維修牆即時指令：本圈入站、改跑法、交唔交畀工程師叫入站。
- `web/pitwall.html`：Pit Wall 畫面（賽道、時序表、車手狀態、策略、指令、差距走勢），另有三把聲嘅旁述同精華「電視」重演（示意動畫）。
- `web/src/engineer.ts`：比賽工程師（TypeScript）。只用維修牆睇得到嘅資訊（自己架車嘅輪胎同計劃、對手嘅公開圈速同輪胎圈數），計出策略方案同預計名次、undercut／overcut 提示、安全車建議，同埋車手嘅無線電提問。瀏覽器版引擎另有隊令（叫隊友讓路，車手可能唔聽）。
- 可以玩嘅版本另外有天氣（落雨、雨胎、預報）、維修組（技術同默契）、每套輪胎嘅差異同風險指令（強攻、搏快換胎），設定喺 `web/export_world.py`。落雨、雨胎同入站出事已按真實數據校準：`python calibrate/play_metrics.py --real ../real-race-data` 量度真實，`python web/check_play.py --rain 0.4` 對比（詳情見校準報告第三輪）。強攻、輪胎差異同預報準確度冇數據可對，係設計數值。
- 賽季：六條虛構賽道（`web/export_world.py` 嘅 `TRACKS`），每條嘅要求、超車難度、輪胎損耗、入站損失、安全車同落雨機會都唔同。引擎按每條賽道嘅圈長同圈速換算每圈嘅數值（輪胎磨損、失誤機會、秒數差距）。`python web/check_season.py` 用量度真實賽季嘅同一段程式檢查成個賽季。畫面有賽前簡報、積分榜同賽季總結，進度每站後儲存喺瀏覽器。
- `web/src/setup.ts`：賽車調校同練習賽。八項調整（前翼、後翼、車身高度、懸掛硬度、外傾角同前束、煞車平衡、差速器、胎壓）經下壓力、阻力、擦地、機械抓地同平衡，影響四類路段（慢彎、快彎、直路、出彎）嘅時間、輪胎損耗同失誤機會。最佳設定冇寫死，由賽道嘅路段比例、顛簸、氣溫、風、油量同車手喜好計出嚟，對玩家隱藏。引擎只收結果（`Race` 第五個參數）：唔畀就同以前一模一樣。數值係設計數值，見校準報告。
- `web/src/types.ts`：資料檔同引擎輸出嘅類型定義，欄位名同資料檔一致。`web/build.py` 會行類型檢查（`npm run check`），有錯就唔出檔；編譯後嘅程式放喺 `web/dist/`，唔入版本庫。畫面（`web/pitwall.html`）暫時仍然係 JavaScript。
- 以瀏覽器版引擎為主：新系統只寫喺 `web/`；Python 版（`sim/`）只做量度同校準對照，只識行參考賽道。
- Python 版仍然係校準嘅基準。改引擎時兩邊都要改，然後行 `check_parity.py`。

## 已經做咗乜

| 系統 | 做法 |
| --- | --- |
| 逐格模擬 | 每 0.1 秒更新所有車（統計模式用 0.5 秒，結果一致），可以隨時落指令 |
| 賽車性能 | 多維特性（低速彎、高速彎、直路、牽引）乘賽道權重；每場再有起跌 |
| 車手 | 速度、穩定性、輪胎管理、比賽技術、進取度；每場狀態有起跌 |
| 輪胎 | 唔係線性：穩定磨損加 cliff；跑法、車手、車同 dirty air 都影響磨損；每場損耗程度唔同 |
| 超車 | 要有真正嘅速度優勢，門檻隨賽道難度變；成功先會真正換位 |
| 起步 | 按起步質素決定第一圈位置變動 |
| 節奏管理 | 後面安全、前面追唔到嘅車會收油保胎 |
| 進站 | 進站損失時間、維修組速度、偶然慢 stop |
| AI 策略 | 開賽前計晒一停、兩停、三停方案；安全車時衡量平價入站同失位；輪胎過 cliff 就應變 |
| 安全車 | 車陣會拉埋，被套圈嘅車追返一圈；長度按真實分佈 |
| 退賽 | 喺圈中途發生；撞車（第一圈特別多，可能撞埋隔籬車）同機械故障 |

## 校準

**完整對比見 [docs/calibration-report.md](docs/calibration-report.md)。**

### 第二輪：逐圈數據（已完成）

用 2024–2026 三季 71 場正賽嘅公開逐圈數據（[TracingInsights](https://github.com/TracingInsights)），真實同模擬用同一段程式量度。重做：

```bash
pip install numpy
python calibrate/fetch_real_data.py --out ../real-race-data    # 下載去專案庫外面
python calibrate/compare.py --real ../real-race-data           # 量度真實比賽 → calibrate/targets.json
python calibrate/compare.py --sim data/demo_season.json --races 240
```

真實數據只用嚟校準，唔好放入專案庫，亦唔會放入遊戲。`calibrate/targets.json` 只存量度結果。

### 第一輪：F1DB（粗調，已被第二輪取代）

用 [F1DB](https://github.com/f1db/f1db) 2024 年賽果粗調進站次數、退賽同勝率。目標仲保留喺 `calibrate/targets.json` 嘅 `f1db` 部分，`calibrate/f1db_compare.py` 可以重做。

## 已知限制

- 未有：虛擬安全車、紅旗、落雨、套圈車同藍旗、排位賽、能量部署細節
- 得一條示範賽道，用每場隨機變化代替真實賽曆
- 一停比例同冠軍領先差距仲有少少偏差（見校準報告）
- 比賽畫面係原型：未有輪胎溫度、能量部署、隊令同無線電

## 專案結構

```
sim/models.py      資料模型同圈速公式
sim/engine.py      逐格比賽引擎
sim/strategy.py    AI 策略
data/              虛構賽季數據（全部數值喺度調）
calibrate/         校準：下載真實數據、量度、對比
web/               可以玩嘅比賽畫面（瀏覽器版引擎 + Pit Wall 畫面）
tests/             基本檢查
docs/              校準報告、設計文件副本
```
