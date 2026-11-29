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
| 安全車、失誤、機械故障 | 按機率發生，失誤同故障可能引發安全車 |

## 校準（下一步最重要嘅工作）

`data/demo_season.json` 入面嘅數值暫時係常見嘅起點，**未經校準**。喺你自己部電腦行：

```bash
pip install fastf1
python calibrate/fastf1_compare.py --year 2024 --races Bahrain "Saudi Arabia" Australia Japan
```

佢會下載公開計時數據，計出每種胎嘅衰退、車隊速度差距、車手圈速波動、平均進站次數、進站損失同名次變化，寫入 `calibrate/targets.json`。然後用 `python run_race.py --stats 300` 對比，調整 `data/demo_season.json` 直至分佈接近。FastF1 係非官方工具，數據只用嚟校準，唔會放入遊戲。

## 已知限制

- 數值未校準，例如目前一隊車太強，勝率偏高
- 超車只計「名次上嘅前車」，未模擬套圈車同藍旗
- 未有天氣、能量部署細節同排位賽
- 冇畫面：比賽畫面設計稿已經定好，之後喺遊戲引擎實作

## 專案結構

```
sim/models.py      資料模型同圈速公式
sim/engine.py      逐格比賽引擎
sim/strategy.py    AI 策略
data/              虛構賽季數據（全部數值喺度調）
calibrate/         FastF1 校準腳本
tests/             基本檢查
docs/              設計文件副本
```
