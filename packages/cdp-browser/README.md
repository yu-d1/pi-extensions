# @liziy/cdp-browser

基于 Playwright 连接 CDP 浏览器的扩展，支持本地与跨机远程调试、单工具粒度开关、自建标签页隔离及 VNC 实时预览日志输出。

## 安装

```bash
pi install npm:@liziy/cdp-browser
```

本地开发安装可直接指定包目录路径，重启 `pi` 或执行 `/reload` 生效。

## 快速上手

1. 执行 `/cdp` 进入菜单，选择 `配置` → `CDP 地址`，填写浏览器远程调试地址（例如 `http://192.168.1.50:9222`）
2. 若浏览器运行在另一台电脑或容器中，继续配置 `本机内网地址`（例如 `192.168.1.100`）
3. 如需观看浏览器实时操作画面，配置 `VNC 预览地址`（例如 `http://192.168.1.50:6080/vnc.html`）
4. 选择 `测试连接` 确认连通后，返回菜单选择 `启用` 开启插件即可使用

## 推荐部署（`browser-use` Docker + Tailscale）

推荐在服务端通过 `browser-use` Docker 部署专用浏览器（提供 CDP 调试端口与 noVNC 实时画面），再借助 Tailscale 组网供本机 `pi` 安全连接：

1. **接入 Tailscale**：服务端与本机登录同一 Tailscale 网络（假设服务端 IP 为 `100.64.0.10`，本机 IP 为 `100.64.0.20`）。
2. **启动容器**：通过 `browser-use` Docker 启动浏览器，将 CDP（如 `9222`）和 noVNC（如 `6080`）端口仅绑定到服务端 Tailscale IP，避免暴露公网。
3. **配置扩展**：
   ```text
   /cdp cdp http://100.64.0.10:9222
   /cdp lan 100.64.0.20
   /cdp vnc http://100.64.0.10:6080/vnc.html
   /cdp test
   /cdp on
   ```
4. **本地联调**：本机开发服务需监听 `0.0.0.0` 并放行 Tailscale 网段，远程浏览器即可通过 `100.64.0.20:<端口>` 直接访问本机页面。

## 命令

`/cdp` 打开分层菜单：

- **一级菜单**：`启用` / `配置` / `查看` / `测试连接`
- **配置菜单**：`CDP 地址` / `本机内网地址` / `VNC 预览地址` / `操作超时` / `工具启用` / `恢复默认`

也支持直接输入子命令：

```text
/cdp                                       打开交互式配置菜单
/cdp on                                    启用插件并向模型注入工具
/cdp off                                   停用插件并从模型移除工具
/cdp cdp http://192.168.1.50:9222          设置浏览器 CDP 地址
/cdp lan 192.168.1.100                     设置本机内网地址（输入 - 清空）
/cdp vnc http://192.168.1.50:6080/vnc.html 设置实时预览 VNC 地址（输入 - 清空）
/cdp tools                                 配置各个浏览器工具的启用状态
/cdp test                                  测试当前 CDP 地址连通性
/cdp status                                查看当前配置与连接状态
/cdp reset                                 恢复默认配置
```

## AI 工具

仅插件启用且对应工具未停用时注入给模型，操作严格限定在插件新建的标签页内，不改动用户原有标签页：

| 工具 | 用途 |
|------|------|
| `browser_navigate` | 打开指定网页（跨机模式下自动将回环地址映射为本机内网地址） |
| `browser_snapshot` | 获取页面可见可交互元素（含 `ref` 编号与选择器）及正文摘要 |
| `browser_click` | 点击页面元素或视口坐标 |
| `browser_fill` | 在输入框填写或逐字键入文本 |
| `browser_press_key` | 发送键盘按键或组合键 |
| `browser_select_option` | 在原生下拉框中选择选项 |
| `browser_hover` | 鼠标悬停在指定元素上 |
| `browser_scroll` | 滚动页面或将目标元素滚入视口 |
| `browser_wait` | 等待元素状态、文本出现、URL 匹配或固定时长 |
| `browser_screenshot` | 截取网页或元素截图并返回图像 |
| `browser_evaluate` | 在页面上下文执行 JavaScript |
| `browser_tabs` | 管理插件自建标签页及页面后退/前进/刷新 |
| `browser_logs` | 查看捕获的控制台消息与失败网络请求 |

## 配置文件

配置文件保存在 `~/.pi/agent/cdp-browser-config.json`（可通过环境变量 `PI_CODING_AGENT_DIR` 修改目录），默认停用：

```json
{
  "enabled": false,
  "cdpUrl": "http://127.0.0.1:9222",
  "localLanHost": "",
  "vncUrl": "",
  "actionTimeout": 30,
  "disabledTools": []
}
```

| 配置项 | 默认值 | 说明 |
|--------|--------|------|
| `enabled` | `false` | 插件总开关；停用时不注入工具与系统提示 |
| `cdpUrl` | `http://127.0.0.1:9222` | 浏览器 CDP 地址 |
| `localLanHost` | `""` | 本机内网地址（跨电脑连接 CDP 时配置） |
| `vncUrl` | `""` | VNC 实时预览地址（操作时输出到命令行日志） |
| `actionTimeout` | `30` | 默认操作超时秒数（范围 `3-300`） |
| `disabledTools` | `[]` | 单独停用的工具名称列表 |

## 版本历史

- **0.2.0** — 会话退出自动清理托管标签页，仅剩最后一个页面时保留待机页，导航失败自动关闭空白标签页
- **0.1.0** — 首个版本：支持 Playwright 连接本地与远程 CDP 浏览器、插件与单工具启停开关、跨机内网地址映射、自建标签页隔离及 VNC 实时预览日志输出

## 许可

MIT
