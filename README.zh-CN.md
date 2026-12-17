# Chat Demo Cloud

[English](README.md) · [安全设计与验收](deploy/SECURITY.zh-CN.md) · [ZIP 格式](src/services/chat/history/README.md)

这是基于 [DeepSeek Chat Demo](https://github.com/deepseek-ai/chat-demo) 的私有聊天服务。保留原有多会话、编辑分支、重新生成、思考、搜索、语音和附件界面。管理员手动建号，账号之间独立保存历史。面向一台 Linux 云主机、一个域名和少数受邀用户。

```text
浏览器 ── HTTPS ── 宿主机 Caddy ── 127.0.0.1:3000
                                  │
                     app · 静态页面、登录、会话、附件
                     chat_data · SQLite
                                  │ 共享私有 Key
                                  ▼
                     gateway · 转发、限额、用量账本
                     gateway_data · SQLite
                                  │ 官方 Key + HTTPS
                                  ▼
                           DeepSeek API
```

## 部署到云主机

需要 Docker Engine 和 Compose 插件、Bash、OpenSSL、宿主机 Caddy，以及一个解析到主机的域名。公网开放网站的 TCP 80、443，运维端口单独限制来源。应用仅绑定宿主机回环地址，网关不发布端口。生产环境只运行一个 app 和一个 gateway 实例。

### 1. 配置

在仓库根目录执行以下命令。已有配置时保留它。

```bash
cp -n .env.example .env
bash deploy/keys.sh
```

在终端的隐藏输入提示中粘贴 DeepSeek 官方 Key。脚本会创建权限为 0700 的 `secrets/` 目录，生成 256 位随机私有 Key 和对应的 SHA-256 摘要。再次执行初始化会保留已有密钥。官方 Key 只挂载给网关，私有 Key 只挂载给应用。文件需要让容器内的 UID 1000 可读，所以脚本将单个文件设为 0444。请保留上层目录的 0700 权限，勿将该目录共享或提交。

编辑 `.env`，将 `APP_ORIGIN` 设为完整公网来源，例如 `https://chat.example.com`，结尾不带斜线。试运行按北京时间每天 5 元、每月 50 元控制全站估算金额。日、月任一额度不足均会拒绝新调用。请求次数仍单独限制。

入口网络默认使用 `172.30.73.0/24`。如果与主机路由或现有 Docker 网络冲突，把 `ENTRY_NETWORK_PREFIX` 设成空闲私有网段的前三段。Compose 将该网段的 `.1` 设为网桥网关，app 只信任该地址发来的代理头。Caddy 应直接面向浏览器。使用额外的负载均衡器或 CDN 时，需要单独核对来源 IP。

| 变量 | 默认值 | 作用 |
|---|---:|---|
| DAILY_CNY / MONTHLY_CNY | 5 / 50 | 估算金额，单位人民币元。任一设为 0 可暂停新调用 |
| DOCUMENT_FALLBACK_PAGES | 100 | 无法确认文档页数时的估算页数，1 到 1000，默认每份约 0.15 元 |
| DAILY_REQUESTS / MONTHLY_REQUESTS | 300 / 5000 | 全站每日、每月最多转发的请求数 |
| REQUESTS_PER_MINUTE | 20 | 最近 60 秒内的请求上限 |
| CONCURRENCY | 5 | 同时在途的上游请求数 |
| MAX_OUTPUT_TOKENS | 8192 | 每次模型请求的最大输出，含思考 |

日期按北京时间归档。额度不足返回 402，频率或并发超限返回 429。金额按 [DeepSeek 价格](https://api-docs.deepseek.com/zh-cn/quick_start/pricing/) 保守估算，和真实账单有差异，详见[计费边界](deploy/SECURITY.zh-CN.md#计费边界)。

### 2. 启动服务

```bash
docker compose config --quiet
COMPOSE_PARALLEL_LIMIT=1 docker compose build
docker compose up -d --wait --wait-timeout 120
docker compose ps
curl -fsS http://127.0.0.1:3000/ > /dev/null
docker compose exec -T app node build/cloud/app/user.js create alice
```

两个容器的健康检查只在容器内访问回环地址，检查 HTTP 和数据库读取，不会发起付费请求。建号命令只显示一次随机初始密码。通过私密渠道交给本人，登录后在「设置 → 通用设置」修改。用户名以字母、数字或下划线开头，可以含点号、短横线，最长 40 个字符。密码长度为 12 到 256 个字符。

1 核 2 GB 主机优先在同架构的开发机构建。开发机使用相同源码和上面的构建命令，执行 `docker save chat-demo-app:local chat-demo-gateway:local | gzip > /tmp/chat-images.tar.gz`。将镜像包传到云主机后执行 `docker load -i /tmp/chat-images.tar.gz` 和 `docker compose up -d --no-build`。密钥只在部署主机上生成。

### 3. 启用 HTTPS

将 [deploy/Caddyfile](deploy/Caddyfile) 的站点块合入宿主机 Caddy 配置，把域名改为与 `APP_ORIGIN` 一致的主机名。保留现有站点。以下命令假设系统使用默认路径和 systemd。

```bash
sudo caddy validate --config /etc/caddy/Caddyfile
sudo systemctl reload caddy
```

用浏览器打开域名，检查登录、发送、停止、刷新后继续对话。Caddy 对 `text/event-stream` 默认及时转发，其他代理也要允许流式响应。请勿给网关配置公网反代。详见 [Caddy 反向代理](https://caddyserver.com/docs/caddyfile/directives/reverse_proxy)。

### 从早期双容器版本升级

建议先执行备份并核对校验文件。更新源码和镜像后，原账号、会话及账本将继续使用原数据卷。新版本首次启动会补全旧会话的附件归属索引、为账本和上传记录增加估算字段，保留旧消费金额。升级前的明细中，无法追溯的预占金额及估算依据为空。

入口网络从自动分配改成了固定网段。已有项目更新时先构建新镜像，在无人生成的时间执行 `docker compose down` 移除旧容器和网络，保留命名卷。继续用原项目名执行 `docker compose up -d --wait --wait-timeout 120`。检查网段和实际代理来源是否一致。若旧项目有自定义预算，检查已有 `.env` 中的 `DAILY_CNY`，模板不会覆盖现有配置。

### 日常管理

```bash
docker compose exec -T app node build/cloud/app/user.js list
docker compose exec -T app node build/cloud/app/user.js usage
docker compose exec -T app node build/cloud/app/user.js passwd alice
docker compose exec -T app node build/cloud/app/user.js revoke alice
docker compose exec -T app node build/cloud/app/user.js disable alice
docker compose exec -T app node build/cloud/app/user.js enable alice
docker compose exec -T gateway node build/cloud/gateway/status.js
```

`passwd` 重置随机密码。密码变更、撤销和禁用使已有会话无法再发起请求，已开始的生成可能继续到结束或连接断开。应用按账号记录每日各功能的调用数和已收到最终用量的输入、输出 Token。网关按天和接口展示预估金额、在途及结算不确定的请求。

### 核对某一天的费用

不传日期时按天和接口分组。`estimatedCny` 为单个接口的当日金额，`dailyCny` 为全站当日总额，同一天的各行会重复该总额。传入北京时间日期可列出当天每一笔已转发请求。例如核对 2026 年 12 月 16 日的记录可执行

```bash
docker compose exec -T gateway node build/cloud/gateway/status.js 2026-12-16
```

- `reservedCny` 是请求发出前的预占，`estimatedCny` 是当前计入账本的金额。两项不能相加。状态 `running` 表示尚未结束，`uncertain` 表示无法确认最终用量，两者都保留预占。
- `details` 记录估算方法、页数或 Token 用量。部分记录仅有估算。比对时保留时间、接口、状态、金额、用量和对应官方账单行即可。明细不含用户名、附件名、正文、文件句柄和密钥。请先遮盖账单截图里的个人信息。
- 一次网页操作可能产生多笔请求。上传文件、过期补传和发送对话分别记账。聊天按返回的使用量和高峰单价估算。官方时段折扣、文档页数、语音时长、流中断等均会造成差额。详见[计费边界](deploy/SECURITY.zh-CN.md#计费边界)。

### 轮换密钥

私有 Key 泄露时执行第一组命令。更换官方 Key 时执行第二组，在供应商后台撤销旧 Key。轮换不会清空预算账本。

```bash
bash deploy/keys.sh rotate-private
docker compose up -d --force-recreate gateway app
```

```bash
bash deploy/keys.sh rotate-official
docker compose up -d --force-recreate gateway
```

### 备份与恢复

定期运行 `bash deploy/backup.sh`。脚本通过 SQLite 在线备份生成两个独立快照，执行完整性检查，清掉快照里的登录态，先写入隐藏临时目录，两个快照和校验文件全部完成后，才将目录原子重命名为 `backups/<UTC 时间>/`。常规失败会清理临时目录。机器掉电残留的 `.pending.*` 目录不能用作备份。快照含聊天正文、密码哈希和附件，请加密后异机保存，监控剩余空间。两个快照的时间可能有少量差异。另行保管配置和密钥，避免与数据库打包在一起。

恢复时先验证快照，使用 `docker compose down` 释放原项目占用的固定网段并保留旧卷，再以**新的 Compose 项目名**创建空卷。恢复命令遇到已有数据库会拒绝覆盖。以下示例在仓库根目录运行，将路径换成选定快照。

```bash
snapshot=backups/20261216T120000Z
(cd "$snapshot" && sha256sum -c SHA256SUMS)
docker compose down
docker compose -p chat-recovered run --rm --no-deps -T app node build/cloud/restore.js chat < "$snapshot/chat.sqlite"
docker compose -p chat-recovered run --rm --no-deps -T gateway node build/cloud/restore.js gateway < "$snapshot/gateway.sqlite"
docker compose -p chat-recovered up -d --wait --wait-timeout 120
```

后续操作都使用同一项目名，可用 `export COMPOSE_PROJECT_NAME=chat-recovered`。旧卷仍保留。历史账本缺少备份后的消费，恢复前先将预算调低或设为 0，核对官方账单后再放开。不要执行 `docker compose down -v` 清理生产数据。

### 使用限制与隐私

- 聊天和原件存入 app 的 SQLite 数据卷。当前账号每个会话包含完整消息树，写入时校验版本。换设备后刷新获取新列表，已打开的会话没有实时多端协作。切换会话会取消原会话的读取轮询。遇到生成正在收尾会短暂重试，真实版本冲突时请先复制未保存内容再刷新。
- 单文件最多 16 MiB，每次新附加最多 10 个，单次会话写入请求最多 16 MiB。每个服务最多同时解析 8 个写请求，同时处理 3 个二进制上传。每账号正式会话与原件数据合计限 1024 MiB，导入暂存单独计额，提交后原子替换旧数据。
- 大批量导入提交时，SQLite 需要写入临时文件。Compose 为 app 设置 `SQLITE_TMPDIR=/data`，使用可写的数据卷，根文件系统保持只读。请为新旧数据、临时文件、数据库日志、索引和快照预留磁盘空间。
- ZIP 导入会替换当前账号的历史和原件。原版 ZIP 只携带图片原件，其他文件只含元数据。旧版浏览器的 IndexedDB 需要先从原页面导出再导入。不会自动读取或上传旧页面的 Key。
- 聊天上下文、所选位置、附件和语音会按功能发送给 DeepSeek。选中附件后立即上传。上游文件设置 7 天有效期，后续引用失效时会尝试用云端原件补传。删除云端会话不会立即删除供应商副本或已有备份。详见 [Files API](https://api-docs.deepseek.com/zh-cn/guides/files_api/)。
- 账号之间做访问隔离。主机管理员可以读取服务器数据，网关也能看到转发内容。请向受邀用户说明这一点。

## 开发和测试

使用 Node.js 24.15+ 和 pnpm 10.34.10。测试只监听本机临时端口，使用内存数据库、临时快照和模拟 DeepSeek，完全不需要真实 Key。

```bash
pnpm install --frozen-lockfile
pnpm type
pnpm lint
pnpm test
pnpm build
```

要本机连接真实上游，先运行 `bash deploy/keys.sh` 和上述构建，新开终端分别运行以下命令。默认只监听回环地址。

```bash
GATEWAY_KEY_HASH_FILE=secrets/gateway_key_hash DEEPSEEK_API_KEY_FILE=secrets/official_key pnpm gateway
```

```bash
pnpm user create alice
GATEWAY_KEY_FILE=secrets/gateway_key pnpm start
```

打开 http://localhost:3000 。需要前端热更新时，可在应用启动命令中额外设置 `APP_ORIGIN=http://localhost:8090`，再运行 `pnpm dev`，使用 8090 端口。容器外的命令读取当前进程环境，不自动加载 Compose 的 `.env`。

## 许可证

沿用 [MIT](LICENSE)。构建会把许可证复制到 `dist/LICENSE`，请随分发保留。第三方依赖遵循各自的许可证。
