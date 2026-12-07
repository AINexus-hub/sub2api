# Claude 号池与溯源

独立的只读看板，复用 Sub2API 的自定义菜单、登录与主题，不需要修改、重编译或重启 Sub2API。页面只绘制主内容，宿主提供侧边栏。

## 本地预览

需要 Node.js 22+，没有 npm 依赖。在仓库根目录运行：

```bash
DASHBOARD_DEMO=1 node tools/claude-pool-dashboard/server.mjs
```

打开 `http://127.0.0.1:8788/claude-pool/?theme=dark`，或用 `?theme=light` 看浅色模式。演示数据始终标记「演示数据」，不会请求上游。运行测试：

```bash
node --test tools/claude-pool-dashboard/server.test.mjs
```

## 正式部署

1. 在服务器上运行 `node tools/claude-pool-dashboard/server.mjs`（**不要**设置 `DASHBOARD_DEMO=1`）。在进程管理器中配置下列环境变量：

   | 变量 | 值 |
   | --- | --- |
   | `ZAYU_API_KEY_FILE` | 推荐。服务端秘密文件路径；只读挂载包含文件的目录，支持原子替换和热轮换 |
   | `ZAYU_API_KEY` | 备选，直接从服务端进程环境读取；不能与 `ZAYU_API_KEY_FILE` 同时设置 |
   | `SUB2API_PUBLIC_ORIGIN` | 用户在浏览器访问的站点 origin，如 `https://api.example.com`，不带路径 |
   | `SUB2API_INTERNAL_ORIGIN` | 建议指向 Sub2API 的内部服务，如 `http://127.0.0.1:8080`；未设置时使用公开 origin |
   | `DASHBOARD_ACCESS` | 默认 `admin`，仅管理员能读数据；明确要给所有已登录用户看时才设为 `user` |
   | `DASHBOARD_HOST` / `DASHBOARD_PORT` | 默认 `127.0.0.1` / `8788`。跨容器部署时监听可达的内部地址，不对外发布该端口 |

2. 在现有反向代理为看板加一条同域路径，保留原请求路径，其余流量继续发给 Sub2API。以 Caddy 为例，在现有站点块加上：

   ```caddy
   @claudePool path /claude-pool /claude-pool/*
   log_skip @claudePool
   reverse_proxy @claudePool 127.0.0.1:8788
   ```

   若使用 Nginx，使用 `location ^~ /claude-pool/`，在其中配置 `proxy_pass http://127.0.0.1:8788;`（不要在端口后附加 `/`）、`access_log off;`，并确认 CDN、WAF、错误日志和链路追踪也不记录此路径的查询串或 `Authorization`。

3. Sub2API 管理员后台 → **系统设置 → 通用设置 → 自定义菜单页面**。添加「Claude 号池」，填 `https://api.example.com/claude-pool/`，选择与 `DASHBOARD_ACCESS` 一致的角色（默认管理员），保存。可以勾选「隐藏“新窗口打开”按钮」，避免遮挡看板的刷新按钮。

## Docker Compose 快速部署（Linux）

需要 Docker Compose v2 和 Python 3。在新服务器拉取看板分支：

```sh
git clone --depth 1 --branch feat/claude-pool-dashboard https://github.com/AINexus-hub/sub2api.git
cd sub2api/tools/claude-pool-dashboard
sudo python3 rotate-key.py default
```

在终端的不回显提示里输入 Zayu 密钥，不要放进命令参数、聊天、Compose 配置或 Git。脚本存到 `/etc/claude-pool-dashboard/secrets/default/api-key`（`root:1000`、`0440`），Compose 只读挂载对应目录。再次运行同一命令即可轮换；下一个请求自动读取新密钥，无须重启。若上游支持细分权限，看板密钥只需 `/v1/accounts` 和 `/v1/service`。

修改示例域名后启动。若留空 `SUB2API_INTERNAL_ORIGIN`，容器会通过公开域名验证登录；若要走内网，可设为 `http://host.docker.internal:8080`，但该端口必须从 Docker bridge 可达（不是仅监听宿主 `127.0.0.1`）。

```sh
SUB2API_PUBLIC_ORIGIN=https://api.example.com \
  docker compose -p claude-pool up -d
```

按上节第 2–3 步配置同域反向代理和自定义侧边栏。未登录直接打开页面只会看到登录提示；从侧边栏打开才会带上登录态。

**同机多站：** 每站设置自己的 `SUB2API_PUBLIC_ORIGIN`、Compose 项目名（`-p`）和 `DASHBOARD_HOST_PORT`（默认 `8788`）。用 `DASHBOARD_KEY_GROUP` 选择密钥组（默认 `default`）。同用一把密钥的站点选择同组；要隔离的站点先用 `sudo python3 rotate-key.py <组名>` 初始化另一组。每站都独立校验本站的 Sub2API 会话，建议各站设置独立的 JWT 签名密钥。

## 数据与权限

- 服务端用 `Authorization: Bearer …` 调用 Zayu 的 `GET /v1/accounts` 与 `GET /v1/service`。全站复用短期缓存，避免随着访客数量增加而打满上游限额。上游限流时等待至少 60 秒再尝试；失败时保留上次成功数据并标记，冷启动失败不显示虚假的零值。
- 今日封禁率 = 上游当日封禁数 ÷ 当前账号总数；缺少当日统计或无法计算时显示 `—`。不以“当前封禁数”替代。调度未单独返回时参考上游站点口径，以正常状态判定可用。
- 看板不返回邮箱、原始账号名、凭据或请求明细；账号统一显示为「账号 + ID」。不提供修改账号或调度的操作。
- Sub2API 自定义 iframe 会把登录 Token 放进初始 URL，无法只靠反向代理避免浏览器的首次传递。看板前端读取后立即清除查询参数中的 Token，只在内存持有，用请求头请求看板。看板服务端调用**预先配置**的 Sub2API `/api/v1/auth/me` 验证账号与角色，不信任 `user_id` 参数，也不会把 Sub2API Token 转发给 Zayu。部署请使用 HTTPS、同域可信环境，并确保不记录上面的敏感信息。访问令牌过期后，从侧边栏重新打开看板即可。
