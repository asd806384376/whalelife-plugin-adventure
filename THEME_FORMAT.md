# 剧本格式

一个故事一个目录。**剧情和设定分开存**：`story.json` 只写能玩的东西，人物、地点、世界观、事件放在旁边几份设定文件里，节点用 id 引用它们，演到那儿才去取那一条。

加故事 = 新建一个目录 + 在 `themes/index.json` 里加一条。**不要改引擎代码。**

> **给 GPT 的写作流程**：每写完一本，先在 `plugins/adventure` 目录下跑一遍校验 `D:\whalelife\runtime\node-v24.21.0-win-x64\node.exe --experimental-strip-types cli.ts --verify`（自动重建 manifest + 整包校验，见第 12 节），**全部通过后再交文件**；如果有报错，把完整报错一起贴回来，别只交文件。

## 1. 目录结构

```
themes/
  index.json
  末日/
    丧尸/
      story.json        剧情（原来那套字段，一个没加）
      characters.json   人物档案
      locations.json    地点资料
      world.json        世界观 / 灾难起因 / 时间线 / 秩序 / 运行规则
      events.json       随机事件 / 隐藏事件 / 遭遇 / 灾害阶段
      manifest.json     极简清单（自动生成，别手改）
      notes.md          设定与资料备注（可选，不校验）
    丧尸-医院/
      story.json
      ...
    自然灾害/
      story.json        半开放：多了 defaultTime + world（世界钟 / 阶段表 / 事件池 / 结局条件）
      characters.json
      locations.json
      world.json
      events.json
      manifest.json
```

- 目录名就是这份故事的名字，同一小分类下可以并列好几个（`末日/丧尸`、`末日/丧尸-医院`、`末日/自然灾害`）。
- 四份设定文件都可选：没有就不用建，引擎和校验器都当「这份故事没有设定」。
- `manifest.json` 是运行时唯一会读的设定索引，由命令或面板生成，**不要手动编辑**。
- 两种写法可以混着放：老节点式（第 3 节）和新半开放（第 4 节）。判断标准只看 `story.json` 里有没有 `world` 段。

## 2. 索引（version 2）

```json
{
  "version": 2,
  "categories": [
    {
      "category": "末日",
      "name": "丧尸",
      "scripts": [
        {
          "id": "doomsday-zombie",
          "title": "末日·丧尸",
          "intro": "楼道里醒来，楼下有不像人的脚步声。",
          "path": "末日/丧尸"
        }
      ]
    }
  ]
}
```

- `path` 一律指**故事目录**（相对 `themes/`，用 `/`），不再指单个 `.json`；指到 `.json` 会直接报错。
- `id` 全局唯一，只用小写字母、数字、连字符；`title` 是玩家看到的标题；`intro` 一句简介。
- `disabled: true` 表示停用：仍留在清单里，但抽不到。
- 空壳也要有目录和 `story.json`，里面写 `"draft": true, "start": "", "nodes": {}`。

同一个小分类有几条线时，开局按最近 3 天这个 QQ 玩过的记录优先避开；都玩过就纯随机。抽定后写进存档，这一局不会中途换线。

## 3. story.json

节点式剧本，字段和以前**完全一样**，一个都不要加（写半开放剧本的话多一个 `defaultTime` 和 `world`，见第 4 节；**新写的恐怖题材**才用下面的 `genre` / `oneLife` / `noHealthBar` / `rescueOnHigh`，旧题材一个字不改）：

```json
{
  "id": "doomsday-zombie",
  "title": "末日·丧尸",
  "summary": "一句话简介",
  "intro": "进题材时先显示的开场白",
  "start": "awake",
  "draft": false,
  "rerollCost": { "stamina": 12 },
  "initial": { "stamina": 70, "load": 0, "wounds": [] },
  "items": { "water": { "name": "矿泉水", "load": 1 } },
  "loot": { "...": "掉落表" },
  "nodes": { "...": "节点" }
}
```

`draft` / `rerollCost` / `initial` / `items` / `loot` 都可以省；`id` 必须和索引里的 `id` 一致。

**新恐怖题材的两个剧本级开关**（只给新写的恐怖题材用，旧题材不写、一个字不改）：

- `"genre": "…"`：新分类名，自定义，别和现有分类重名。
- `"noHealthBar": true`：整篇不显示也不使用身体三项——不显示「体力 · 负重 · 伤口」状态行，D100 不加身体修正，选项/事件/判定结果里的 `stamina` / `load` / `addWound` / `removeWound` 一律忽略，搜刮和搏一把拿到的东西不记负重，重掷免费；正文里的 `{stamina}` / `{load}` / `{wounds}` 变成空串。旧的 `"body": false` 等价，继续兼容。
- `"oneLife": true`：一条命。判定/搏一把只要不是成功（`partial` / `fail` 或 `bad`），或者失败分支原本通向非结局节点，都直接进死亡结局节点；优先用失败分支指向的结局节点，否则用 `deathEnding` 指定的节点 / 标了 `"death": true` 的结局节点 / 结局名带「死/亡」的结局节点。正文写法：**选错就直接 `to` 或 `failTo` 死亡结局节点，别再写扣血那套；死亡节点必须写 `"ending": "…"`，别悬空**。建议同时在顶层写 `"deathEnding": "节点id"`，或在死亡结局节点上标 `"death": true`。
- 节点级骰子救援 `rescueOnHigh: { "min": 90, "event": "节点id" }`：挂在会掷骰的节点上。一条命剧本（或失败分支通向死亡结局的节点）里，失败时如果这次 D100 **掷出值**（原值，不含修正）≥ `min`，且本局还没用过救援，就不判死，改跳去 `event` 节点继续剧情；每局最多一次。`event` 必须是能继续玩的普通节点，不能是结局节点。没到 `min` 时正文会说明「骰子救援没触发：掷出 X，要到 N 才行」。哪几个节点挂了救援，在题材说明或本文件里写清楚。
- `oneLife` 剧本以剧本为准：开局四档（无血条 / 简单 / 普通 / 困难）里选哪档，选错都会进死亡结局（无血条档也一样），除非触发节点救援；四档只调判定线和失败惩罚。
- 老规矩：人物先登记 `characters.json`，再在节点上用 `cast` 引用，不要把设定原文抄进 `story.json`。

**四档（无血条 / 简单 / 普通 / 困难）**是玩家开局时自己选的，不需要在 `story.json` 里写；旧存档没有 `mode` 按普通算。剧本里 `check` / `gamble` 的 `difficulty` 仍是基准难度：简单/普通/困难在合计上 `+10 / 0 / -10`，失败惩罚 `×0.5 / ×1 / ×1.5`，重掷代价 `半价 / 原价 / 加半`。无血条档对没写 `oneLife` 的剧本：失败不结束也不判死，失败分支若通向结局就改走另一个非结局失败分支，没有就留在原处。

**怪谈类不走四档**：`"genre": "怪谈"` 的剧本（或放在顶层 `怪谈/` 分类下的剧本），开局不弹选档，直接进剧情；判定固定按普通规则（合计 `+0`、失败惩罚 `×1`、重掷原价），没有无血条（无敌）档，「换档」也不生效。存档 `mode` 记 `none`；第一回合正文之后才会问一次「要不要听朗读（听 / 不听）」，回答写进同一个朗读开关；本机没探到 TTS 就不问。`oneLife` / `noHealthBar` / `rescueOnHigh` 照旧生效。旧「恐怖」分类的剧本（即使名字带「怪谈」）不受影响，照旧四档。

### 节点

和以前一样，只是多三个**引用**字段（`title` 可选，面板和存档里当作这一段的小标题）：

```json
"basement": {
  "title": "地下室",
  "text": "地下室很干燥，墙上钉着一张手写的疏散图。",
  "place": "basement",
  "cast": ["lao-chen"],
  "lookup": ["locations:basement", "events:quake-night"],
  "choices": [ { "text": "上楼顶", "to": "roof" } ]
}
```

| 字段 | 写什么 | 说明 |
|---|---|---|
| `title` | 一段小标题 | 可选，显示在面板「玩家进度」和存档摘要里 |
| `place` | 地点 id | 这一幕在哪，来自 `locations.json`；写了就自动把这条地点设定附在正文后 |
| `cast` | 人物 id 数组 | 这一幕在场的人物，全部来自 `characters.json` |
| `lookup` | `"类别:id"` 数组 | 要顺带取出的设定条目，类别是 `characters` / `locations` / `world` / `events` |
| `rescueOnHigh` | `{ "min": 90, "event": "节点id" }` | 仅新恐怖题材：这个节点上掷骰失败要命时，D100 掷出值 ≥ `min` 且本局没用过救援，就跳去 `event` 节点，不判死（每局一次） |
| `death` | `true` | 仅新恐怖题材：标记这个 `ending` 节点是死亡结局（`oneLife` 默认往这里送） |

`place` 和 `lookup` 是一条线有设定可取的**主要**入口：不写这两个，`characters.json` / `locations.json` 就等于没接上，玩家永远看不到。节点式剧本和半开放剧本都认。

规则：

- **只写 id，不写名字。** 名字只在设定文件里，改名字不用动 story。
- **节点里不许夹设定原文**：不写 `detail`、`profile`、`lore`、`loreText` 之类；复制进去会被校验拦下（设定里的正文超过 40 字、原样出现在 story 里就报错）。
- 引用的 id 必须存在，否则报错并指明是哪个文件、第几个条目。
- 演到这个节点时，引擎才去对应文件取那一条，把 `名字 + detail` 拼在正文后面（超过 600 字截断）。没有 `cast` / `lookup` 的节点，一个设定条目都不读。

其余（`text`、`onEnter`、`choices`、`check`、`gamble`、`loot`、`ending`）和以前完全一致，见下面第 7 节。

## 4. 半开放剧本：世界钟与阶段表

上面第 3 节是**节点式**：一条节点链，走到底出结局。这一节是另一种写法——不排主线节点，只写「第几天、世界什么样、这个阶段能碰上什么事」，剧情由时间和玩家的经历推着走。

**怎么区分**：`story.json` 里有 `world` 段 → 半开放；没有 → 老规矩，一个字段都不用改。

### 4.1 骨架

```json
{
  "id": "doomsday-natural-disaster",
  "title": "末日·自然灾害",
  "defaultTime": 0.5,
  "world": {
    "clock": { "startDay": 1, "startHour": 5.78 },
    "startPlace": "school",
    "endAfterDay": 3,
    "meters": {
      "water":  { "label": "水位",     "start": 1,  "min": 0,   "max": 5, "unit": "级" },
      "temp":   { "label": "气温",     "start": 21, "min": -40, "max": 45, "unit": "℃" },
      "supply": { "label": "物资紧张", "start": 2,  "min": 0,   "max": 5, "unit": "级" },
      "rescue": { "label": "救援进程", "start": 0,  "min": 0,   "max": 5, "unit": "级" }
    },
    "stages": [ { "id": "quake", "name": "地震瘫痪", "fromDay": 1, "tick": { ... }, "beats": [ ... ], "pools": { ... } } ],
    "events": { "q-child": { ... } },
    "endings": [ { "id": "truth", "name": "真相", "afterDay": 3, "require": { "clues": { "gte": 3 } } } ]
  },
  "nodes": { ... }
}
```

`defaultTime` 是**每个动作的默认耗时，单位小时**，0.5 表示小半天不到；写在这里，单个选项还能再覆盖。

`clock.startHour` 也用小时的小数写（`5.78` = 5 点 47 分），这样"开局天刚亮"能写准。`endAfterDay` 是"到第几天以后才开始考虑收尾"的兜底值，结局自己写的 `afterDay` 优先。

### 4.2 世界钟：时间怎么走

- 引擎里时间只存一个数 `clockMin`（分钟）。**1 小时算一"回合"**，`day` / `hour` 都是从它算出来的，不单独存。
- 每个动作标耗时，单位都是**小时**：

| 写法 | 含义 | 优先级 |
|---|---|---|
| `"time": 0.5` | 这个选项耗 0.5 小时（翻一间屋） | 有就用 |
| `"rest": 8` | 睡觉，耗 8 小时（睡一夜） | 比 `time` 优先 |
| 都不写 | 用 `defaultTime` | 兜底 |

- 做完动作，钟就往前走这么多，然后在这个新时刻上结算两件事：
  1. **`tick`**——「每 N 小时变一次」。按"这一段过去了几个 tick"算增量，不是每次都重算一遍，所以跨阶段也接得上。
  2. **`beats`**——定时世界事件，`day` / `hour` 一到就触发一次。
- **世界变了必须写进正文。** 引擎自己在正文前面输出三种行，作者不用管，但不许偷偷改数值：

```
【世界钟】过了 2 小时，到第 1 天 09:40（地震瘫痪）。水位 1 级 → 1.2 级；气温 21℃ → 20℃。
【世界】天阴透了，雨点砸在瓦砾上，积水开始往低处走。
【阶段】进入「暴雨洪水」：河水漫过堤岸，低洼区成了河道
```

顺序固定：先说过了多久、到几点、世界数值从多少变成多少；再说这段时间里的世界事件；最后才是换阶段。

### 4.3 阶段表

不做节点链，做**阶段表**：`stages` 按 `fromDay` 排队，一天一段。

| 字段 | 写什么 |
|---|---|
| `id` | 阶段 id，小写连字符，**定下来别改**（`textByStage` 和存档都按它） |
| `name` | 给玩家看的阶段名，正文里会写「进入「寒潮抢资源」」 |
| `fromDay` | 从第几天起。整数，必须递增，第一段不得晚于开局那天 |
| `pressure` | 一句话说明这阶段的生存压力（面板和 `--world` 会显示） |
| `tick` | `{ "everyHours": 6, "meters": { "water": 0.2, "temp": -1 } }`，每 6 小时变一次，各数值走这么多 |
| `beats` | 定时世界事件：`{ "day": 1, "hour": 9, "text": "...", "meters": { "rescue": 0.2 } }` |
| `pools` | 这个阶段的事件池，见 4.4 |

阶段起点是该天 00:00（第一段从开局时刻算）。阶段本身不靠"走完 n22"推进，只靠时间：玩家睡觉、跑远路，世界自己就翻页了。

`tick.meters` 的正负就是涨落——洪水阶段水位 `+0.35`，救援阶段水位 `-0.2`、气温 `+0.8`，写在一个字段里就够。

### 4.4 事件池：支线从哪抽

每个阶段三个池子，**一个都不能空**（校验会拦）：

```json
"pools": {
  "search":   ["q-classroom", "q-kitchen", "q-shop", "q-ruin"],
  "survivor": ["q-child", "q-neighbor", "q-family"],
  "special":  ["q-aftershock", "q-radio", "q-gas"]
}
```

| 池子 | 抽什么 | 选项里怎么写 |
|---|---|---|
| `search` | 搜刮 | `{ "text": "翻体育馆器材室", "event": "search" }` |
| `survivor` | 幸存者 | `{ "text": "看看还有没有活着的人", "event": "survivor" }` |
| `special` | 特殊遭遇 | `{ "text": "出去看看动静", "event": "special" }` |

抽的顺序是死的：

1. **先按地点过滤**——只留 `where` 里有当前地点的事件；
2. 去掉**已经历过的**（`once: true` 的事件进 `doneEvents`，永久摘掉）；
3. 避开**最近 3 条**，防止连着抽到同一件；
4. 剩下的用这一局的种子随机抽。

**结构上只能抽到当前阶段池子里的东西**，所以"刚地震就抽到寒潮"这种事不会发生。反过来说也有一条硬规矩：**同一个事件不能挂在两个阶段上**（校验直接报错），否则就等于允许它提前出现。

抽空了（这地方这类事都经历过了）不会硬凑一条，正文会说"这一带这类事都经历过了"。

### 4.5 事件条目

写在 `world.events` 里，不是 `events.json`（那是给人看的设定）：

```json
"q-child": {
  "once": true,
  "class": "survivor",
  "title": "压在板下的孩子",
  "where": ["school"],
  "time": 0.5,
  "cast": ["xiao-man"],
  "text": "器材室门口压着个七八岁的男孩……",
  "counters": { "rescued": 1, "met": 1 },
  "status": { "stamina": -6 }
}
```

| 字段 | 说明 |
|---|---|
| `class` | `search` / `survivor` / `special`，必须和挂它的池子一致 |
| `title` | 小标题，存档和日志里用 |
| `text` | 正文，必填 |
| `where` | 地点 id 数组（来自 `locations.json`），只有站在这些地方才可能抽到；不写就是哪儿都行 |
| `time` | 这件事自己耗多少小时，覆盖选项上的 `time` |
| `loot` | 掉落表名，同第 7 节。**正文只写「怎么翻、看见什么」，别提前说捞到什么**——捞到什么由掉落表掷骰决定，先说「摸到电池和绷带」再掷个空手，就自相矛盾了 || `counters` | 记账：`rescued` / `met` / `looted` / `clues` / `danger` |
| `status` | 身体变化：`stamina` / `load` / `wounds` |
| `meters` | 直接改世界数值（谨慎用，一般交给 `tick`） |
| `cast` / `lookup` | 同第 3 节，只写 id |
| `to` | 抽到后跳到哪个节点（返回节点）；不写就留在原地 |
| `once` | **一次性事件**。救过的人、拿过的线索、改过气温的天气，都要标 `true`；`search` 类不写（搜刮本来就是反复的动作，靠掉落表换结果），其余事件必须明确写 `true` 或 `false` |

`once` 这条不是可选项：不标的话，救过的人能被反复抽到，"救下的人数"会一路虚涨，气温也会被连着压穿。

**`search` 类事件还有两条额外约定：**

- **用哪张掉落表由节点决定**（`node.searchLoot`，见 4.6），这里的 `loot` 只是兜底。掉落表是按「这一处有什么」写的，让事件随机决定用哪张，就会出现人在器材室、翻出食堂的蒸箱。
- **`text` 只写「怎么翻」**，不许出现节点标题或地点名（校验会拦「你摸进小学操场…」这种）。场景那句写在节点的 `searchText` 里——玩家站在哪儿，引擎就从那个节点取。

### 4.6 节点：半开放里还要节点吗

要，但只做「地方」，不做主线。每个地方一个节点：

```json
"hS": {
  "title": "小学操场",
  "place": "school",
  "searchText": "操场的裂缝从中间穿过去，器材室在角落，铁皮门的锁早被撬了。",
  "searchLoot": "shelter",
  "text": "操场的塑胶跑道裂开几道口子……",
  "textByStage": {
    "flood": "操场成了浅水塘，球架只露出半截。",
    "cold": "操场冻得发白，裂缝里结着冰。"
  },
  "choices": [
    { "text": "翻体育馆器材室", "event": "search" },
    { "text": "钻过围墙缺口去街口", "to": "hSt", "time": 0.5 },
    { "text": "在器材堆里眯一会儿", "rest": 2 }
  ]
}
```

- `place`：这个节点在哪（`locations.json` 的 id），抽事件、算 `where` 全靠它。同时会自动把该地点的设定条目附在正文后。
- `searchText`：**能搜刮的节点必写**。这就是搜刮正文的第一句「眼前这一处是什么」，一句话、不超过 120 字。搜刮事件是按地点随机抽的，正文不可能自己知道玩家站在哪，所以这句话只能挂在节点上——不然就会出现「人在操场翻器材室，正文说踩楼板上三楼」。
- `searchLoot`：**能搜刮的节点必写**，这张表就是这一处翻得到什么（`loot` 里的 key）。同一个节点的搜刮永远用这张表，不受抽到哪条事件影响。
- `textByStage`：同一个地方随阶段换描写，键必须是**真实阶段 id**，写个还没到的阶段会报错。
- `event`：抽事件，值只能是 `search` / `survivor` / `special`。
- `to`：换地方。**换地方要写 `to`，不要写 `move`**——`move` 只改坐标不改节点，页面不会变。`move` 只为老存档兼容保留。
- `counters` / `zone`：这个选项发生就记账 / 记下进过的地界（`zone` 的值必须是地点 id）。

一个节点至少要有选项，不能既没选项又没 `ending`，否则玩家卡在这儿（校验会拦）。

**选项是按「当前阶段 × 当前地点 × 已演过的事」现算的**，不是写死的清单：

- `event` 选项：这类事件在这一带还有能演的才显示。演完了（`once: true` 的都进过 `doneEvents`）就自动收起，不会留一个点下去只回「这一带这类事都经历过了」的死键。
- 搜刮选项（`event: "search"` 或直接挂 `loot` 的）：这一处刚翻过、或者已经翻空，同样收起（见下面「同一处不会无限刷」）。
- 因为会收起，**编号按节点里的原始位置给，不重排**：选项 2 收起后，界面显示的是 `1 / 3 / 4`，玩家输「我选 2」会得到「没有第 2 个选项，现在能选的是 1 / 3 / 4」。这是故意的——重排会让习惯性输 2 的玩家悄悄做了另一件事。
- 所以**每个节点至少要留一条不靠事件池的选项**（`to` / `rest` / `check` / `gamble` / `loot`）。全是 `event` 的话，池子一空就没路可走了，校验会拦。
- 事件写了 `to`（返回节点）就跳到那儿；没写就留在原地。留下也不会重复演同一个故事，只会少一条选项。

**同一处不会无限刷**

搜刮不是「点一次拿一次」，账记在存档的 `lootMarks` 里（按节点记，教学楼三层和小学操场各算各的）。同一处翻得越多，给的越差，压到底档就算**翻空**，这一处以后不再摆「翻…」这个选项：

| 这一处第几遍 | 结果 |
|---|---|
| 第 1 遍 | 按掉落表掷骰，该几档给几档 |
| 第 2 遍 | 往下压一档（最高档摸不到了） |
| 翻到第 N 遍（N = 这张掉落表的档位数，三档表就是第 3 遍） | 压到最底一档：只剩垃圾，或者空手——**翻空**，之后不再出现 |
| 隔一回合再来 | 能再翻，但账一直记着，起步就比上次低一档 |

- **一回合只翻一次**：这一处刚翻过，「翻…」立刻从选项里收起来，等世界钟往前走过一回合（做别的动作、睡一觉都算）才重新摆出来。翻空的地方则永远不再摆。
- 收起时正文里会带一句说明（`（教学楼三层刚翻过一遍，等时间往前走一段再翻。）` / `（教学楼三层已经翻空了，不用再翻。）`），免得玩家以为是漏了一条选项。
- 一个选项都不剩时（翻空 + 这一带也没别的动静），引擎会让世界钟自动往前推一回合再看有没有新的事可做，不会摆一屏空白干耗。正常写法下到不了这一步：校验要求每个节点至少留一条不靠事件池的选项。
- 骰子照旧掷、照旧显示（`掷 D100 = 87`）。压的是**落到的档位**，不是骰子，也不是掉落表内容。
- 记账记的是「这一趟走完之后」的世界钟，所以翻完立刻收起是准的；歇一回合再回来，正好卡过恢复期。
- 掉落表里最底那一档必须是「垃圾 / 空手」（`items` 为空），否则第 3 遍会给出一个不垃圾的东西，读着就假。
- 只有写了 `world` 段、带世界钟的剧本才这么做；老节点链（丧尸那两条）的 `loot` 保持原样，翻多少次都不掉档，也不会收起选项。
- 正文会明说为什么少了：`同一处翻第 2 遍，柜子深处早被人挑过一轮。` / `同一处翻到第 3 遍，能搬的早被搬空了。` / `这一处翻空了。`——不偷偷把数值压下去。

### 4.7 结局：按经历判，不按天给

```json
"endings": [
  { "id": "truth",        "name": "真相",     "priority": 3, "afterDay": 3, "require": { "clues":   { "gte": 3 } } },
  { "id": "outpost",      "name": "新生据点", "priority": 2, "afterDay": 3, "require": { "rescued": { "gte": 2 } } },
  { "id": "rescue-team",  "name": "救援队",   "priority": 1, "afterDay": 3,
    "require": { "zones": { "has": "blockade" }, "rescued": { "gte": 1 } } }
]
```

| 字段 | 说明 |
|---|---|
| `afterDay` | 第几天起才允许收尾 |
| `require` | **必填**。不写就成了"到点硬给结局"，校验直接报错 |
| `priority` | 同时满足几条时，数大的先算 |
| `text` | 收尾正文 |

`require` 能用的键只有这几个，键名必须在引擎里真实存在（写错立刻报）：

| 键 | 判什么 | 写法 |
|---|---|---|
| `rescued` | 救下的人 | `{ "gte": 2 }` / `{ "lte": 1 }` / `{ "eq": 3 }` |
| `met` | 遇上过的幸存者 | 同上 |
| `looted` | 搜刮次数 | 同上 |
| `clues` | 关键线索 | 同上 |
| `danger` | 险情次数 | 同上 |
| `zones` | 进过的地界 | `{ "has": "blockade" }` |
| `flags` | 剧情旗标 | `{ "has": "found-radio" }` |

**到 `afterDay` 那天条件不满足，绝不硬收尾。** 正文改成提示差什么，玩家可以接着玩：

```
【还没有能收尾的经历】到第 4 天了，硬收尾的事我不干；差这些：
· 真相：✗ 关键线索 0/3
· 救援队：✗ 进过 blockade、✗ 救下的人 0/1
```

这三条结局分别对应三种收尾：攒够线索是「真相」，救够人是「新生据点」，进过封锁区且带出人是「救援队」。

### 4.8 半开放剧本的校验

除了第 8 节那套，还会查：

- 每个阶段的三个池子**都不能空**；
- 池子里的 id 必须存在于 `world.events`，`class` 必须和池子对得上；
- **同一事件不能挂两个阶段**；
- `where` / `to` / `zone` / `startPlace` / `place` 指向的地点必须存在；
- `textByStage` 的键必须是真实阶段 id；
- `tick.meters` / 事件的 `meters` 改的数值必须存在；
- `counters` 的键必须是 4.7 那五类之一；
- `stages[].fromDay` 必须递增，第一段不能晚于开局；
- 事件没挂进任何池子要报（写了没用上）；
- 带 `loot` 的事件，正文里不许出现物品名（提前说了战利品，掷到空手就打架）；
- **能搜刮的节点**（选项里有 `event: "search"`）必须写 `searchText`（一句话、≤120 字）和 `searchLoot`（必须指向真实掉落表）；`searchText` 写空也算没写；
- 搜刮事件的正文里不许出现节点标题（写死了场景，换个地方就念错）；
- 非 `search` 类事件必须明确写 `once`（`true` 只演一次 / `false` 允许反复演），不写就报——否则同一个故事会被抽到好几遍；
- 节点的选项不能全挂在事件池上（池子演空了会连一条路都不剩）；
- 结局表不能空、`require` 不能省、`afterDay` 必须是整数；
- 节点不能既没选项也没 `ending`。

结构速览：

```bash
D:\whalelife\runtime\node-v24.21.0-win-x64\node.exe --experimental-strip-types cli.ts --world            # 全部半开放剧本
D:\whalelife\runtime\node-v24.21.0-win-x64\node.exe --experimental-strip-types cli.ts --world 末日/自然灾害
```

会列阶段表、每段三个池子各有几条、结局条件。

### 4.9 存档

- 存档里除了节点和种子，还存 `clockMin` / `day` / `stage` / `meters` / `counters` / `zones` / 地点 / `lootMarks`（每处翻过几遍，见 4.6）/ `scriptVersion`，读档时**一起回去**，世界不重走一遍，也不会读个档就把翻过的记录清掉。
- 存档带着故事版本号；版本对不上的老档，先提示「这条线改过了」，不会静默接着跑。
- 老档没有世界进度（以前是节点式剧本），读进来按开局时刻接上，不会崩。

## 5. 设定文件

四份文件结构完全相同：

```json
{
  "id": "doomsday-zombie",
  "kind": "characters",
  "entries": [
    {
      "id": "lin-wan",
      "name": "林晚",
      "oneLine": "对面楼顶打灯的药店店员。",
      "tags": ["信号", "药品"],
      "detail": "二十七岁，在街角药店上了三年夜班……",
      "seeAlso": ["locations:roof"]
    }
  ]
}
```

| 字段 | 必填 | 说明 |
|---|---|---|
| `id` | 是 | 故事 id，和索引一致 |
| `kind` | 建议 | `world` / `characters` / `locations` / `events` |
| `entries[].id` | 是 | 条目 id，**稳定不变**；story 只认它 |
| `entries[].name` | 是 | 给人看的名字 / 小标题 |
| `entries[].oneLine` | 是 | 一句简介（≤60 字），写进清单 |
| `entries[].detail` | 否 | 正文，按需读；剧情需要的那部分写到 400 字以内更好用 |
| `entries[].tags` | 否 | 字符串数组，纯检索用 |
| `entries[].seeAlso` | 否 | `"类别:id"` 数组，关联其它条目（会对存在性校验） |

id 规则：小写字母、数字、连字符，`^[a-z0-9-]+$`，同一文件内唯一。**定下来就别改**——存档和 story 都按它引用。

按文件放什么：

| 文件 | 放什么 | 常用 id 例子 |
|---|---|---|
| `world.json` | 世界观、灾难起因、时间线、社会秩序、世界运行规则 | `outbreak-day0`、`rule-no-noise` |
| `characters.json` | 重要人物、幸存者档案、性格、背景、关系 | `lao-chen`、`lin-wan` |
| `locations.json` | 城市、避难所、医院、超市、军事基地等地点资料 | `basement`、`roof` |
| `events.json` | 随机事件、隐藏事件、特殊遭遇、灾害阶段 | `aftershock`、`stage-flood` |

## 6. manifest.json（极简清单）

```json
{
  "version": 1,
  "storyId": "doomsday-zombie",
  "files": {
    "characters": {
      "file": "characters.json",
      "entries": [{ "id": "lin-wan", "name": "林晚", "oneLine": "对面楼顶打灯的药店店员。" }]
    },
    "locations": { "file": "locations.json", "entries": [] }
  }
}
```

生成方式，任选其一：

```bash
D:\whalelife\runtime\node-v24.21.0-win-x64\node.exe --experimental-strip-types cli.ts --manifest     # 重建全部故事的清单
```

或者后台面板打开故事后点那条 `manifest.json（清单 N 条）` 按钮；保存 story 时也会自动重建一次。

清单和设定对不上（多条目、少条目、简介改了没重建）时，`--check` 会报 `清单没跟上`，按上面任意一种方式重建即可。

## 7. 判定 / 搏一把 / 搜刮（与以前相同）

- `check`：`label`、`attr`（`move` `climb` `stealth` `fight` `strength` `flee` `will` `perception`）、`difficulty` 1–100，四档 `outcomes.great/pass/partial/fail`，或简写 `to`/`text` + `failTo`/`failText`。
  - **没有 `success` / `fail` 这两个键**，写了不跳转，校验会报错。
  - `climb: true` + 腿伤会压一档；`fallOnFail: true` 时失败扣 15 体力、加腿伤、跳 `fallTo`。
- `gamble`：`attr`、`difficulty`、`good` / `bad`（各自 `text`、`to`、`items`、`setFlag`、`status`）。
- `loot`：顶层 `loot` 里定义区间表，选项写 `"loot": "apartment", "to": "next"`。
  - 半开放剧本里不这么写：用 `"event": "search"` + 节点的 `searchLoot`，掉落表由那一处决定，这样同一处连翻才会掉档（见 4.6）。
- 物品在顶层 `items` 里：`{ "water": { "name": "矿泉水", "load": 1 } }`。

身体只有三项：`stamina` 0–100、`load`、`wounds`（`leg` / `arm` / `head` / `chest`）。体力 <30 减 15、<60 减 5；负重 >12 减 15、>6 减 5。`story.json` 写 `"noHealthBar": true`（或旧的 `"body": false`）时这三项整篇关闭（见第 3 节）。

## 8. 校验

```bash
cd plugins/adventure
D:\whalelife\runtime\node-v24.21.0-win-x64\node.exe --experimental-strip-types cli.ts --check     # 全部故事
D:\whalelife\runtime\node-v24.21.0-win-x64\node.exe --experimental-strip-types cli.ts --manifest  # 重建清单
```

报错格式：`文件相对路径: [故事 id] 第 N 行 [字段路径] 说明`，例如

```
末日/丧尸/story.json: [doomsday-zombie] 第 40 行 [nodes["roof"].cast[0]] 引用的 lin-wan2 在 characters.json 里没有这个 id
末日/丧尸/characters.json: [doomsday-zombie] 第 6 行 [entries[0].oneLine] 缺 oneLine：一句简介，会被写进极简清单
末日/丧尸/manifest.json: [doomsday-zombie] 第 1 行 [(manifest.json)] characters.json 多了条目 lin-wan，清单没跟上
```

校验内容：

- **索引**：目录结构、`id/title/intro/path`、id 唯一且合法、path 是目录且目录里有 `story.json`。
- **story**：和以前一样（节点、跳转目标、判定档位、掉落表、结局可达、「id 与索引一致」），外加 `cast` / `lookup` 的写法与指向、节点里不许夹设定原文。
- **设定文件**：`id` 一致、`entries` 结构与字段、条目 id 唯一合法、`seeAlso` 指向。
- **跨文件**：`cast` → `characters.json`；`lookup` / `seeAlso` / `place` → 对应文件；清单与设定是否一致。
- **半开放剧本**（写了 `world` 段的）：阶段表、事件池、结局条件那一套，清单见 4.8。
- **提示（不算错）**：设定里写了却还没被任何节点 `cast` 引用的人物。
- **提示（不算错）**：掉落表某一段的正文没提到它掉的东西（正文说「一板止痛片」、实际给「绷带」这种口径不一致）。改正文或者改 `items`，别让玩家一眼看出两边各写各的。

后台面板的「只校验」跑的是同一套：剧情 + 设定 + 清单，报错同样带文件名和故事 id。

## 9. 加东西

**加一个人物**（不动 story 逻辑）

1. 在 `characters.json` 的 `entries` 里加一条，写好 `id`、`name`、`oneLine`、`detail`。
2. 重建清单（`cli.ts --manifest` 或面板点 `manifest.json`）。
3. 想让他出场，就在相应节点的 `cast` 里加这个 id —— 只有这一处要动 story。

**加一个新地点**

同上，写进 `locations.json`，节点里 `"lookup": ["locations:新id"]`。

**半开放剧本里加一个阶段**（只在 `world` 模式）

1. 在 `world.stages` 里插一段，`fromDay` 排在现有阶段中间或末尾，`id` / `name` / `tick` 写全。
2. 三个 `pools` 各至少放一条事件，事件写进 `world.events` 并挂上 `class`；**id 不能和已有阶段共用**。
3. 想让老地方在这一阶段换个样子，给节点加 `textByStage.<新阶段id>`；不加就沿用 `text`。
4. 结局的 `afterDay` 记得跟着挪，否则新阶段还没开始就能收尾。
5. 跑 `cli.ts --check` 和 `cli.ts --world`。

**半开放剧本里加一个地方**

在 `locations.json` 加条目 → 建一个节点（带 `place` 和 `choices`）→ 别的节点的 `choices` 里用 `"to": "新节点id"` 连过去。想让它有专属事件，就给事件的 `where` 加上这个地点 id。

**加一个新灾害 / 新故事**

1. 复制一个现成目录（`末日/丧尸-医院/`）作为骨架，改成新目录名。
2. 改 `story.json` 的 `id`、`title`、`summary`、`intro`、`start` 和节点。
3. 设定文件里的 `id` 也要改成新故事 id（面板「复制成空壳」会一起复制并改好）。
4. 在 `themes/index.json` 对应小分类的 `scripts` 里加一条，`path` 写新目录。
5. 跑 `cli.ts --manifest` 和 `cli.ts --check`。

**加一条时间线 / 规则 / 随机事件**：直接往对应文件的 `entries` 里加条目，story 一个字都不用改；要引用就在节点 `lookup` 里写 id。

## 10. 版本与存档

- 故事版本 = `story.json` + 四份设定文件按固定顺序拼起来取 sha256 前 16 位。**设定改了也算改了**。
- 存档记故事 id + 版本号；读档时版本不一致会提示「这条线改过了，可能会对不上」，然后按新版本继续玩。
- 换目录名（改 `path`）不用改存档：存档按故事 `id` 找。

## 11. 自测

```bash
D:\whalelife\runtime\node-v24.21.0-win-x64\node.exe --experimental-strip-types cli.ts --selftest
```

改过插件代码后要**重启整个宿主**让 `scan()` 重新载入；只改 JSON 走面板保存即可，不用重启。后台面板还会自动处理索引备份与写路径隔离，详见 [README.md](README.md) 的「后台面板」一节。

## 12. 常见错误（写完自查）

交稿前逐条对照。`cli.ts --verify` 能拦下的会直接报错（缺 `start`、id 对不上、孤岛节点、两条选项所有档都落到同一组节点、物品只登记没发出去、怪谈缺 `rescueOnHigh` 或判定少于 6 处、模板句等），拦不下的靠写完自己读一遍；只看某一本可在命令后加故事 id 或目录（例如 `--verify 恐怖/新本子`）：

```bash
cd plugins/adventure
D:\whalelife\runtime\node-v24.21.0-win-x64\node.exe --experimental-strip-types cli.ts --verify
```

1. **缺顶层 `start`**：剧本最外层必须有 `"start": "start"`（第一个节点的 key），缺了校验直接报错。
2. **`check` / `gamble` 写在节点上**：它们只能写在 `choices` 的选项里；写在节点上引擎不会执行，玩家会卡在「这段没有选项」。
3. **id 对不上**：剧本最外层的 `id` 要和目录名（`path` 目录）、`manifest.json` 里的 `storyId` 保持一致，别起两个名字。
4. **孤岛节点**：每个节点都得能走到某个结局；不许留孤岛节点（没有任何选项指过去的节点）。
5. **同一个模板填内容**：固定句式的四选一（「沿主通道调查现场」「整理现有线索，前往最后现场」）、「·另一侧」「你选择了更谨慎的办法……」这类一律不许出现；每段正文、每个选项都要按当前场景单独写。
6. **篇幅和判定不够**：每本至少 20–25 个节点、3–5 条岔路；恐怖、怪谈每本至少 6 处判定，难度 40–60；四档 `outcomes`（`great` / `pass` / `partial` / `fail`）要能对上；四档判定尽量各自落到不同节点，两个选项也别指向同一个节点（`--verify` 会报「两条选项所有档都落到同一组节点」的选项）。
7. **抄设定原文**：`locations` / `world` / `events` 的 `detail` 不许整段抄进节点的 `text`（只写摘要或改写成正文，设定原文留在设定文件里）。
8. **物品只登记不发**：`items` 里列了名字的物品，必须在某个节点用 `loot` 或 `gamble` 的 `items` 把它发出去；发不出去就把顶层 `items` 删掉。
9. **怪谈缺开关**：怪谈必须挂上 `oneLife`、`noHealthBar`、`deathEnding`，再在会掷骰的节点挂上 `rescueOnHigh` 留一次救援（每局一次；`event` 指向能继续玩的普通节点，不能是结局节点）。
10. **人物没登记或没写到**：人物要先登记进 `characters.json` 再上 `cast`；挂了 `cast` 的节点，正文里得真的写到这个人。
11. **手写 `manifest.json`**：manifest 自动生成，不用手写，也不用改它（`--verify` / `--manifest` 会重建）。
