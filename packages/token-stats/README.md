# @liziy/token-stats

pi 的 Token 用量与配额监控扩展。状态栏实时显示当前模型的 token 用量、缓存命中率、输出速率、上下文占用与套餐余量，`/stats` 提供配置面板与本地网页报表。

## 安装

```bash
pi install npm:@liziy/token-stats
```

## 状态栏

![状态栏示例](./assets/statusbar.png)

| 标记 | 含义 |
|---|---|
| `↓` / `↑` / `Σ` | 当前模型输出 / 新增输入（不含缓存）/ 总计（按模型独立累计） |
| `$` | 会话花费（供应商返回计价时显示） |
| `CH` | 缓存命中率；`CH!` 表示最新一轮前缀缓存失效（附 `↓单轮命中率`） |
| `t/s` | 最近输出速率（支持 `t/s` / `tok/s` / `T/s` / `已生成量@速率`） |
| `TH` | 思考强度（`reasoning` 档位） |
| `ctx` | 上下文占用（支持已用/窗口、百分比、进度条等多种样式）。折叠后宿主退回本地估算期间，若 context-fold 已启用，显示校正后的估算；收到新响应后恢复真实用量。 |
| `5h` / `7d` / `◈ ¥ $` | 套餐余量、重置倒计时（`◷`）或余额（积分 `◈` / 人民币 `¥` / 美刀 `$`） |

## 套餐配额

通过 `/stats` → `套餐配额`（或 `/stats plan`）为当前供应商绑定套餐并自定义查询方式、展示样式、余额单位、展示内容、查询间隔/超时与显示位置（第一行或第二行）。

| 套餐 | 适用 provider | 凭据 |
|---|---|---|
| MiniMax (Coding Plan) | `minimax-cn` / `minimax` | `MINIMAX_API_KEY` |
| GLM (智谱) | `zhipu-cn` / `zhipu` / `glm` / `bigmodel` | `GLM_API_KEY` |
| Kimi | `moonshot-cn` / `moonshot` / `moonshotai` / `moonshotai-cn` / `kimi` / `kimi-coding` | `MOONSHOT_API_KEY` 或 OAuth |
| DeepSeek | `deepseek-cn` / `deepseek` | `DEEPSEEK_API_KEY` |
| mimo（小米） | `mimo` | `MIMO_API_KEY`（`sk-` 查余额，`tp-`/`ttp-` 查 Token Plan） |
| Command Code (GO 套餐) | `commandcodego` | Pi `/login` |
| GPT（Codex 订阅） | `openai-codex` | Pi `/login`（超时需检查 `~/.pi/agent/settings.json` 中的 `httpProxy`） |
| OpenAI格式客户端通用 | 任意兼容服务商（`*`） | 对应服务商 `API Key`（支持自动探测或指定 `/credits`、`/api/usage/token/`、`/usage`） |

## 网页报表与命令

日志按本地日期存放在 `~/.pi/agent/extensions/token-stats-logs/raw/`，打开报表时会在 `127.0.0.1:7788` 启动本地控制服务供页面启停自动统计（随 Pi 退出关闭）。

```bash
/stats                          # 主菜单（用量报表 / 套餐配额 / 状态栏配置 / 清除数据）
/stats plan                     # 套餐配额配置
/stats config                   # 状态栏配置（显示内容 / 展示样式 / 数值精度 / 恢复默认）
/stats html                     # 打开网页报表
/stats day [YYYY-MM-DD]         # 日统计
/stats hour [YYYY-MM-DD]        # 小时分布
/stats week | month | year      # 周 / 月 / 年汇总
/stats models [from] [to]       # 按模型归类（默认近 7 天）
/stats clear                    # 按区间或全部清除历史统计（不可撤销）
```

## 版本历史

- **v1.12.0** — 优化折叠后上下文占用计算：折叠后宿主退回本地估算时使用校正估算，收到新响应后恢复真实用量。
- **v1.11.0** — mimo 改用官方 OpenAPI，去除状态栏 Emoji 图标，新增 OpenAI格式客户端通用余额查询，并重构菜单与修复已知 bug。
- **v1.10.0** — 新增 OpenAI Codex 订阅额度统计，支持 5h/7d 余量与重置倒计时。
- **v1.9.4** — 修复部分 provider 输入含缓存导致的重复累加问题。
- **v1.9.3** — 配额查询超时默认 15s，新增「查询超时」配置（1-120s）。
- **v1.9.2** — 修复部分 provider 缓存命中率未归一化问题。
- **v1.9.0** — 新增网页报表、本地控制服务、清除历史统计及按模型独立分桶统计。
- **v1.8.0** — 状态栏配置支持显示项分组、精度设置与按终端宽度自适应裁剪。

## 许可

MIT
