# dsh-performance-monitor

给 [DeepSeek Harness (DSH)](https://github.com/deepseek-ai/deepseek-harness) 用的**本机耗时监控插件**：在输入框下方加一个「耗时」入口，告诉你一轮任务的时间花在哪一段、哪些工具最慢、以及这些工具是由谁注册的。

> 目标是回答「这一轮为什么慢」，**不是**判定「哪个插件有问题」。工具耗时只说明时间花在该工具的调用链上，可能包含网络、模型、外部服务和调度等待。

## 它显示什么

| 区块 | 内容 |
|---|---|
| 本轮耗时 | 总计、首字延迟、工具累计（wall time 之和） |
| 时间构成 | 模型 / 工具（去重区间）/ 其他，三段相加等于总计 |
| 最慢步骤 | 按耗时排序的工具，含次数与占比 |
| 来源归因 | 每个工具的注册来源（内置 / 某插件 / 来源未识别） |
| 近期任务 | 最近几轮的总时长，用于横向对比 |
| 模型对比 | 各模型累计耗时、轮数、工具耗时、首字中位，按使用轮数排序 |

入口默认安静：只显示「耗时」和一个状态圆点，点开才出详情面板。

## 隐私

只记录计时必需的元数据：`sessionId / turn / step / callId / toolName / kind / phase / source / ms / mode`；监听器观测在内存里先按「阶段 + 来源 + 模式 + 轮次」聚合成一行，只落盘 `count / sumMs / maxMs`。

**不记录**提示词、消息正文、工具参数、工具输出。所有数据留在本机（会话日志里的可忽略插件记录 + 本地报告文件），插件不发起任何网络请求。

## 口径与限制（重要）

- **工具累计**是各次工具 wall time 相加；工具并行时它会大于本轮总时长，所以面板另给「工具（去重）」口径。
- **来源**取自工具注册信息；「来源未识别」表示运行时拿不到可靠归属，插件不会猜。
- **插件监听器耗时**是「含下游累计」的 waterfall 时间，同一段工具耗时可能被多个监听器各记一次，**不可相加**。
- 监听器采样只覆盖**插件安装/重启之后**注册的监听器；安装前已注册的监听器不会被计时。
- 面板只保留最近 20 轮的明细，聚合数据保留更久；被裁剪时界面会标注。
- 监听器观测**不逐条落盘**：同一轮内同一「阶段 + 来源 + 模式」的观测合并成一行（`count` 次、`sumMs` 累计、`maxMs` 最大），聚合结果与逐条记录完全等价（测试覆盖）。工具阶段仍逐条记录，以便定位单次慢调用。

## 写入节奏与上限

插件只在需要时写会话日志（`plugin:dsh-performance-monitor/timing`，可忽略记录，不影响会话恢复/分叉）：

- **检查点写入**：默认每 `checkpointMs`（30 秒）最多写一条；工具观测另有更短的防抖（≤2 秒），一轮内工具行满 50 行会立即写。
- **轮末排空**：`turn/end` 时把本轮剩余观测全部写完，不受每轮条数上限约束。
- **硬上限**：单条记录 ≤ `maxRowsPerRecord` 行（超出只拆成多条，不丢数据）；每会话最多 `maxRecordsPerSession` 条 / `maxRowsPerSession` 行；内存待写缓冲最多 `maxPendingRows` 行。超限的观测会被丢弃并计数。
- **写入失败**：指数退避重试（`retryBaseMs` 起，上限 60 秒），最多 `maxWriteAttempts` 次；遇到永久性错误（会话已关闭/不存在/只读）或重试用尽后，停止该会话的写入并进入 10 分钟冷却，冷却期内新观测直接丢弃，冷却结束后允许一次探测。**不会**每秒重试，也不会刷屏日志（每会话每 60 秒最多一条 warn）。
- **丢弃可见性**：发生丢弃时记录里带 `diagnostics.droppedRecords / writeFailures / truncated`，面板的 `coverage` 会标记 `observationsTruncated` / `incomplete`，界面显示「数据已裁剪，仅显示已采集事件」。

## 安装

要求 DSH `0.2.2-rc.5`（`engines.dsh`）。任选其一：

1. **界面安装**：DSH → 插件 → 添加插件 → 安装第三方插件，在「包名或地址」里填
   `https://github.com/BIOSmode/dsh-performance-monitor`
   （同一入口也接受本地目录路径或 npm 包名）。
2. **让 DSH Agent 执行**：`plugin_manager install_bundle https://github.com/BIOSmode/dsh-performance-monitor`（同样接受本地目录路径或 npm 包名）。

安装后**重启 DSH**（host 侧代码不会热更新）。改前端文件后按 `F12` 打开 DevTools，在 DevTools 里硬刷新（`Ctrl+Shift+R`）即可看到变化；DSH 正式版没有 HMR，窗口内 `Ctrl+R` 无效。

> 若要发布到 npm registry：先把 `package.json` 的 `@local/...` 改成可发布的包名并去掉 `private: true`。

## 使用

- 输入框下方「耗时」→ 点开面板；`Esc` 或点击外部关闭。
- 面板内容随本轮进度实时更新，结束后保留最后一次快照。
- 配置项（插件配置）：

| 配置 | 默认 | 说明 |
|---|---|---|
| `enabled` | `true` | 关闭后不采集、不写入 |
| `verbose` | `false` | 预留 |
| `checkpointMs` | `30000` | 检查点写入间隔（1000–600000） |
| `maxRowsPerRecord` | `120` | 单条记录最多多少行（超出拆条，不丢数据） |
| `maxRecordsPerTurn` | `8` | 每轮检查点记录数上限（轮末排空不受限） |
| `maxRecordsPerSession` | `400` | 每会话记录数上限 |
| `maxRowsPerSession` | `20000` | 每会话行数上限 |
| `maxPendingRows` | `500` | 内存待写缓冲上限 |
| `retryBaseMs` | `1000` | 写入失败的首轮退避 |
| `maxWriteAttempts` | `6` | 连续失败多少次后停止写入并冷却 |
| `sampleMs` | — | **已弃用**：`checkpointMs` 的别名，仅为兼容旧配置保留 |

### 每日复盘报告（可选）

```bash
ELECTRON_RUN_AS_NODE=1 "$DSH_NODE_EXECUTABLE" node daily-report.mjs
```

扫描最近 24 小时全部会话日志，生成 Markdown 报告（默认 `~/.dsh/reports/ds-performance/report-<日期>.md`）。可用环境变量 `DSH_HOME`、`DSH_SESSIONS_ROOT`、`DSH_PERF_REPORT_DIR` 覆盖路径。

## 开发

```bash
node build-client.mjs          # client.source.mjs + client.css -> client.js
node --check client.js
ELECTRON_RUN_AS_NODE=1 "$DSH_NODE_EXECUTABLE" run-tests.mjs
```

`run-tests.mjs` 依次执行：构建 → 对比度门禁（`verify-contrast.mjs`）→ `setup-test-runtime.mjs`（在 `test/node_modules` 建 junction 指向已安装的 DSH 依赖，**不下载任何东西**）→ `node --test test/*.test.mjs`。

需要环境变量 `DSH_INSTALL_DIR` 与 `DSH_NODE_EXECUTABLE`；普通 `node` 无法读取 DSH 的 ASAR。

### 目录

```
index.js              host 入口：事件监听、工具插桩、写入可忽略记录
projection.mjs        纯函数 fold：会话事件 + 计时记录 -> 视图状态
schema.mjs            状态与记录的 zod schema、历史上限
instrumentation.mjs   监听器包装与计时（保留返回值/异常/this/next）
runtime-core.mjs      从已安装 DSH 运行时取 zod / appendPluginRecord
view-model.mjs        视图派生：排序、模型色相、格式化
client.source.mjs     前端源码（React，composer dock 入口 + 面板）
client.css            面板样式（Flexoki 配色，亮/暗双套）
locale.js             中英文案
build-client.mjs      前端打包（无第三方打包器）
verify-contrast.mjs   WCAG 对比度门禁
daily-report.mjs      跨会话复盘报告
test/                 单元测试与真实 Cordis/Session 集成测试
```

## 许可

- 本仓库：MIT（见 `LICENSE`）。
- 配色基于 [Flexoki](https://github.com/kepano/flexoki)（MIT），色值取自其官方 CSS 变量。
- `icon.svg` 为本项目原创。
