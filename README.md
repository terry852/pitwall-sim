# Pitwall Sim — 賽車經理遊戲：比賽模擬核心

呢個專案係「F1 車隊經理模擬遊戲」開發次序嘅第一步：一個可以校準到貼近現實嘅比賽模擬器。核心準咗，先至喺上面加經營、研發同介面。

- 設計文件（即時版）：https://claude.ai/artifact/EjAHboM2puCjQtAvE6s7BR
- 比賽畫面設計稿（三個主題）：https://claude.ai/artifact/GqPukVwZ8eeJ5ctB3Lrw6r
- 設計文件嘅 Markdown 副本放喺 `docs/design-doc.md`（由設計文件嘅 Export › Markdown 匯出）

所有車隊、車手同賽道都係虛構嘅，唔用任何 F1 商標。

## 行一場比賽

只需要 Python 3.10 或以上，唔使安裝其他套件。

```bash
python run_race.py                       # 一場比賽（seed 1）
python run_race.py --seed 7 --verbose    # 顯示所有事件，包括超車同失誤
python run_race.py --cmd CHE:20:pit:H --cmd CHE:30:mode:push   # 以經理身份落指令
python run_race.py --stats 300           # 無畫面跑 300 場，睇統計分佈
python tests/test_engine.py              # 基本檢查
```

指令格式：`車手代號:圈數:pit:輪胎` 或 `車手代號:圈數:mode:跑法`。跑法有 `conserve`（保胎）、`standard`、`push`、`attack`。

## 已經做咗乜

| 系統 | 做法 |
| --- | --- |
| 逐格模擬 | 每 0.1 秒更新所有車（統計模式用 0.5 秒），可以隨時落指令 |
| 賽車性能 | 多維特性（低速彎、高速彎、直路、牽引）乘賽道權重，排名會逐站變 |
| 車手 | 速度、穩定性、輪胎管理、比賽技術、進取度 |
| 輪胎 | 唔係線性：穩定磨損加 cliff；跑法、車手、車同 dirty air 都影響磨損；出站圈要熱胎 |
| 燃油 | 車越輕越快 |
| 超車 | 要有真正嘅速度優勢（唔計每圈隨機波動），門檻隨賽道難度變；DRS 同比賽技術有幫助 |
| 進站 | 進站損失時間、維修組速度、偶然慢 stop；安全車期間入站較平 |
| AI 策略 | 開賽前估算一停或兩停，揀最快嘅加少少隨機；安全車時考慮平價入站；輪胎過 cliff 就應變；遵守兩種胎規則 |
| 安全車、失誤、退賽 | 按機率發生；退賽分撞車（由失誤引發，第一圈較多）同機械故障，兩者引發安全車嘅機會唔同 |

## 校準

### 第一輪：F1DB（已完成，粗調）

[F1DB](https://github.com/f1db/f1db) 係 GitHub 上面嘅開放 F1 數據庫，有賽果同進站紀錄，但冇逐圈時間、輪胎配方同安全車。用 2024 年 24 場計出目標，再調 `data/demo_season.json`：

- `tyre_severity` 1.0 → 1.25（輪胎蝕快啲，多咗兩停）
- 退賽分開撞車同機械故障：撞車由車手失誤引發（`crash_share_of_errors`，第一圈機會 ×2），機械故障由車隊 `reliability` 決定，大約各佔一半
- 撞車有 50% 機會出安全車，機械故障 20%；另外每圈仲有細機會因其他事故出安全車
- Vortex 四項車速特性各減約 0.02

| 項目 | 2024 真實（F1DB） | 調整前 | 調整後（300 場） |
| --- | --- | --- | --- |
| 每架完成車手平均進站 | 1.82 | 1.33 | 1.78 |
| 每場退賽 | 2.0 | 0.62 | 1.99（撞車 1.06、故障 0.93） |
| 冠軍領先差距中位數 | 6.6 秒 | 12.5 秒 | 7.0 秒 |
| 最多勝車手勝率 | 38% | 59% | 31% |

安全車比率而家係 60%，F1DB 冇呢項數據，要等 FastF1 先核對。

重做：

```bash
curl -L -o f1db-csv.zip https://github.com/f1db/f1db/releases/latest/download/f1db-csv.zip
unzip f1db-csv.zip -d f1db-csv
python calibrate/f1db_compare.py f1db-csv --year 2024
```

### 第二輪：FastF1（未做）

輪胎衰退、圈速波動、車隊速度差距同安全車比率要逐圈數據。喺你自己部電腦行：

```bash
pip install fastf1
python calibrate/fastf1_compare.py --year 2024 --races Bahrain "Saudi Arabia" Australia Japan
```

結果會加入 `calibrate/targets.json`（保留 F1DB 部分）。然後用 `python run_race.py --stats 300` 對比再調。FastF1 同 F1DB 嘅數據只用嚟校準，唔會放入遊戲。

## 已知限制

- 只做咗 F1DB 粗調；輪胎衰退、圈速波動同安全車仲未對過真實數據
- 安全車機率未對過真實數據
- 超車次數未校準（每場約 65 次，F1DB 冇呢項數據）
- 超車只計「名次上嘅前車」，未模擬套圈車同藍旗
- 未有天氣、能量部署細節同排位賽
- 冇畫面：比賽畫面設計稿已經定好，之後喺遊戲引擎實作

## 專案結構

```
sim/models.py      資料模型同圈速公式
sim/engine.py      逐格比賽引擎
sim/strategy.py    AI 策略
data/              虛構賽季數據（全部數值喺度調）
calibrate/         F1DB 同 FastF1 校準腳本
tests/             基本檢查
docs/              設計文件副本
```
