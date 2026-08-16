# dsh-lan-access

让 DeepSeek Harness Web GUI 可在局域网内被其他设备访问的 DSH 插件（可信内网专用）。
基于 [Leon0555/dsh-lan-access](https://github.com/Leon0555/dsh-lan-access) v0.1.0，
fork 维护：增加 Basic Auth 与上游特权 API 兼容。

[![npm version](https://img.shields.io/npm/v/dsh-lan-access)](https://www.npmjs.com/package/dsh-lan-access)
[![License](https://img.shields.io/npm/l/dsh-lan-access)](LICENSE)

- **npm**: https://www.npmjs.com/package/dsh-lan-access
- **GitHub (upstream)**: https://github.com/Leon0555/dsh-lan-access
- **GitHub (this fork)**: https://github.com/mtty-ai/dsh-lan-access

## 功能

1. **局域网绑定**：把 webserver 的 `host` 改为 `0.0.0.0`，手机/其他电脑可通过
   `http://<Mac局域网IP>:3080` 访问（查 IP：`ipconfig getifaddr en0`）。
2. **crypto.randomUUID polyfill**：浏览器只在安全上下文（HTTPS/localhost）暴露
   `crypto.randomUUID`，局域网明文 HTTP 下不存在，会导致 DSH 的 RPC 全部失败
   （项目/会话列表加载不出、无法添加工作区）。本插件向每次返回的 index.html
   注入兜底实现，任何设备的浏览器访问都正常。
3. **HTTP Basic Auth（v0.2.0+）**：可选开启；设置环境变量
   `DSH_LAN_ACCESS_USER` 与 `DSH_LAN_ACCESS_PASSWORD` 后启用。localhost
   与本机精确内网 IP 自动放行，远程请求要求账号密码。
4. **特权 API LAN 访问（v0.2.0+）**：插件启动时检测 `dsh-client-connection`
   上游，把特权方法（`settings.describe` / `agentPreset.*` /
   `credentials.*` / `host.*`）的 trustedHosts 检查从硬编码空数组
   修正为读 `trustedHosts`，使局域网浏览器能正常使用 Settings 与
   Agent 预设面板。

## 安装（从 npm）

```sh
dsh plugin --profile web add dsh-lan-access
```

> 需要 pnpm（`npm i -g pnpm`）。本地开发安装可用
> `dsh plugin --profile web add file:/path/to/dsh-lan-access`。

安装后重启服务生效：

```sh
launchctl kickstart -k gui/$(id -u)/com.deepseek.dsh.web
# 或
~/Documents/deepseek/dsh-web-daemon.sh restart
```

## 配置（v0.2.0+）

| 环境变量 | 含义 |
|---------|------|
| `DSH_LAN_ACCESS_USER`     | Basic Auth 用户名（明文） |
| `DSH_LAN_ACCESS_PASSWORD` | Basic Auth 密码（明文，HTTP Basic 仅适合可信内网） |

- 两个变量**都设置** → 启用 Basic Auth + LAN 访问限制
- **任一缺失** → 不启用 Auth（保持原 v0.1.0 行为），启动日志告警
- 都未设置 → 同 v0.1.0：纯绑定 + polyfill

**白名单**（无需配置）：`127.0.0.1`、`::1`、以及本机所有网卡 IPv4/v6 精确 IP
自动放行。路由器同网段其它设备仍需密码。

**上游 patch**：插件启动时检查
`~/.npm/_npx/*/node_modules/@deepseek-ai/dsh-client-connection/lib/index.js`
是否仍写有特权方法硬编码 `request, []`；若是则替换为 `request, trustedHosts`。
幂等（sentinel 标记），上游已修则跳过。

⚠️ **必须重启 DSH 后 patch 生效**（V8 编译后的代码改文件不影响已运行进程）。
启动日志会打印需重启的提示。

## 卸载

```sh
dsh plugin --profile web remove dsh-lan-access
```

卸载后 webserver 恢复默认仅 `127.0.0.1`，polyfill 与 Basic Auth 不再注入；
**之前 patch 过的上游文件不会自动还原**——`pnpm install` 重装时会拉回上游原版。

## 安全提醒

- 绑定 `0.0.0.0` 后，同一网络内任何设备都能连接 DSH。
  v0.1.0 无认证；v0.2.0+ 默认 LAN 内免密、外网要求 Basic Auth。
  HTTP Basic 本质 base64，嗅探即破。**仅限家庭/公司可信内网使用**，
  公共 WiFi 请勿开启。
- 建议：路由器/防火墙限制来源 IP；出外网访问请叠加 Tailscale / Cloudflare Tunnel。
- 启用 Basic Auth 时把 `DSH_LAN_ACCESS_PASSWORD` 写在 launchd plist
  而不是 shell 历史里（明文存于 `~/Library/LaunchAgents/com.deepseek.dsh.web.plist`
  的 `<key>EnvironmentVariables</key>` 段）。

## 技术说明

- 绑定：以 bundle patch 覆盖 `webserver` 行（`host: 0.0.0.0`，port 保持
  `ctx.webStartup.port ?? 3080` 表达式）。
- polyfill：代码行注入 `webServer`，用官方预留的 `tapIndex` 钩子向
  index.html `<head>` 注入内联脚本；带幂等守卫，非安全上下文才生效，
  本机 localhost 访问不受影响。
- Basic Auth：注册 `prefix '/'` 路由接管 HTTP，未白名单或未认证请求
  返回 401；通过后复用 `dsh-host-frontend-static` 的 `serveStatic`
  行为（复制内联以避免依赖，行为与上游一致）。
- 特权 API patch：on-start 检测上游 + 文件级单行替换 + sentinel 幂等。

## 许可证

MIT © Leon0555 (original), mtty-ai (fork additions)
