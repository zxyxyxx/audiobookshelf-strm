# Audiobookshelf STRM Plus 部署指南

[项目主页](../readme.md) · [反馈问题](https://github.com/zxyxyxx/audiobookshelf-strm/issues/new/choose) · [镜像版本](https://github.com/zxyxyxx/audiobookshelf-strm/pkgs/container/audiobookshelf-strm)

## 首次安装

先按零基础指南创建部署目录、启动容器、添加一本本地书并测试播放。群晖、威联通等设备可用容器管理界面填写镜像、端口和目录。[Docker Compose](../docs/INSTALL.md#docker-compose-安装) · [NAS 图形界面](../docs/INSTALL.md#nas-图形界面)

本页的 Compose 模板含 STRM 和 OpenList 调优参数，适合已有网络映射和书库的用户。使用纯 HTTP 地址时可以移除模板中的 `/CloudNAS` 挂载和示例映射，保留存放 `.strm` 文件的书库挂载。[添加 STRM 云端音频](../docs/INSTALL.md#添加-strm-云端音频)

## 从 v2 升级

1. 记录旧镜像的版本或摘要，停止服务，备份配置和元数据卷（含数据库）。用备份副本试运行，避免两个实例同时写入同一份数据。回退时用旧镜像和升级前的备份一起恢复。
2. v3 移除了旧版用户令牌。把仍依赖它的客户端和脚本迁移到 API Key。保留原有的媒体容器路径，确保已有库和 STRM 文件继续指向正确位置。[官方发布说明](https://github.com/advplyr/audiobookshelf/releases/tag/v3.0.0)
3. 复制 [NAS 模板](docker-compose.yml) 或 [海外 ARM64 模板](docker-compose.overseas-arm64.yml)，根据实际部署修改卷路径、端口和直链映射。OpenList 与 ABS 同 Docker 网络时可用服务名，否则填容器可达的主机地址。仅通过 HTTP 读取云文件时，仍需挂载存放 .strm 文件的书库。
4. 可用 `ghcr.io/zxyxyxx/audiobookshelf-strm:3.0.0.1` 锁定版本。模板默认使用 `latest`。执行以下命令启动并核对版本、提交和健康状态。

```sh
docker compose pull
docker compose up -d
curl -fsS http://127.0.0.1:2048/healthcheck
curl -fsS http://127.0.0.1:2048/status
```

浏览器打开 `http://NAS_IP:2048/audiobookshelf/`。容器内端口为 80。外部代理按实际的 `ROUTER_BASE_PATH` 添加前缀。核对 `serverVersion` 和 `strmBuild`，再抽查续播、拖动、换集和有章节表的书籍。

## 从源码构建

Debian AMD64 二进制打包、Windows PowerShell 和 Linux/macOS 安装步骤见 [非容器安装](../docs/INSTALL.md#debian-二进制包)。

在仓库根目录执行 `docker build -t audiobookshelf-strm:local .`。将模板的 image 改为 `audiobookshelf-strm:local`，运行 `docker compose up -d --pull never`。

本地开发需要 Git、Node.js 24、pnpm 12.11.2 和 FFmpeg。构建脚本读取 package.json 中的 clientReactRelease，检出对应的 React 标签，应用 [定制补丁](../scripts/strm-react.patch)，通过锁文件安装依赖并生成 client-react 运行目录。仅检查补丁可运行 `node scripts/build-strm-client.js --check`。

```sh
npm ci
npm run build:client:strm
npm run build:server
REACT_CLIENT_PATH="$PWD/client-react" NODE_ENV=production npm start
```

账号页面可以切换 6 套 STRM 主题和 6 个 Logo。初次访问默认星潮（Nebula），同站点浏览器的旧版主题设置会迁移到 Cookie，Logo 沿用 localStorage。管理员可在常规设置中调整首页的 8 组开关和 10 个栏目的顺序。

## 发布与同步

仓库由 [zxyxyxx](https://github.com/zxyxyxx/audiobookshelf-strm) 维护，源自 [2222221029 的 STRM 项目](https://github.com/2222221029/audiobookshelf-strm)。自动更新从 [Audiobookshelf](https://github.com/advplyr/audiobookshelf) 直接获取稳定版。Git 标签 `strm-vX.Y.Z` 对应镜像 `X.Y.Z`，同一基础版本的 Plus 修订使用 `strm-vX.Y.Z.N` 和 `X.Y.Z.N`。`/status` 中的 `strmBuild` 可用于核对提交。

- [自动更新](../.github/workflows/auto-update-strm.yml) 每两小时检查官方稳定版。同主版本使用 merge，先检查客户端补丁、STRM 回归、lint 和服务端测试，再通过原子推送同时更新 strm 分支与版本标签。跨主版本需要人工迁移，冲突文件列在 Actions 摘要里。
- [镜像构建](../.github/workflows/build-strm-image.yml) 接收 `strm-vX.Y.Z` 或 `strm-vX.Y.Z.N` 标签。amd64 和 arm64 在各自原生 runner 上启动容器，检查健康、提交、登录页和 Logo，均通过后才合并镜像。正式标签指向当前 strm 分支头时同步更新 latest。手动测试默认使用 v3-test。
- 构建失败可在 Actions 重跑失败的作业。也可以手动选择与正式标签相同的提交，填写对应数字版本号重新构建。自动更新发现已存在的标签会跳过。
- 本地运行 STRM 测试用 `node --test "strm-test/*.test.js"`，服务端测试用 `npm test`。更新客户端后用 `node scripts/build-strm-client.js --check` 确认兼容性。

## 环境变量参考

| 变量 | 默认 | 作用 | 备注 |
|---|---|---|---|
| `STRM_DIRECT_URL_MAP` | 空 | `/CloudNAS=http://IP:19798/dav`，逗号分隔多条 | 把云挂载路径映射成 HTTP 直链，绕开 FUSE 读取 |
| `STRM_SCAN_PROBE` | `0` | `1`=扫描时对 STRM 目标跑 ffprobe | 开了会在扫描期把整本从云盘拉下来，不建议 |
| `STRM_SCAN_PROBE_FALLBACK` | 开 | `0`=没有章节表时**也不**兜底探测（duration 保持 0） | 想彻底零外连就设 0 |
| `STRM_SCAN_PROBE_DELAY_MS` | `200` | 每次探测前 sleep，防限流 | 大库扫描会明显变慢 |
| `STRM_SCAN_SIZE_CONCURRENCY` | `4` | 扫描及重扫查询远程大小的全局并发上限 | HTTP 目标和映射路径共用 |
| `STRM_SCAN_SKIP_PROBE_PATHS` | `/CloudNAS` | 这些前缀的本地文件跳过探测 | 逗号分隔，前缀匹配 |
| `STRM_SCAN_TARGET_SIZE` / `STRM_SCAN_URL_SIZE` | `0` | `1`=读取远端真实大小 | 两个名字等价；每文件最多 2 次远程请求 |
| `STRM_ALLOWED_LOCAL_ROOTS` | 空 | STRM 文件里本地路径必须落在这些根目录内 | **安全项**：不设=允许任意绝对路径 |
| `STRM_PRELOAD_NEXT` | 开 | `0`=关闭下一轨预热 | 详情页与会话预热独立生效 |
| `STRM_PRELOAD_DELAY_MS` | `60000` | 预热延迟 | 调太小会和首播抢 OpenList |
| `STRM_PRELOAD_CONCURRENCY` | `2` | 预热并发上限 | 多用户同时播放时保护云盘 API |
| `STRM_SESSION_RESOLVE_CONCURRENCY` | `8` | 打开会话时解析 STRM 路径的并发 | 大播客/大书库响应更快 |
| `STRM_URL_CACHE_MAX` | `500` | 签名 URL 缓存条数上限（LRU） | 长期运行防内存增长 |
| `STRM_LOG_FULL_PATH` | `0` | `1`=日志打印完整本地路径 | 默认只打文件名 |
| `STRM_LOG_FULL_REDIRECT_URL` | `0` | `1`=日志打印完整签名 URL | **等于把云盘 token 写进日志**，别开 |
| `STRM_WARM_ON_ITEM_OPEN` | 开 | 打开书籍详情页预热续播轨道 | 首播最快的一招；`0` 关闭 |
| `STRM_URL_REFRESH_AHEAD` | 开 | 签名 URL 到期前自动续签 | `0` 关闭 |
| `STRM_URL_REFRESH_AHEAD_MS` | `60000` | 提前多久续签 | 太小会频繁打 OpenList |
| `STRM_SESSION_RESOLVE_LIMIT` | `100` | 建会话时最多预解析多少轨 | `0`=不限；大播客调小可加快响应 |
| `STRM_STREAM_TIMEOUT_MS` | `15000` | **cache hit** 时拉流超时（只打 CDN） | 跨境黑洞多建议调小到 `8000`，失败快、重试快 |
| `STRM_RESOLVE_TIMEOUT_MS` | `45000` | **cache miss** 时解析超时 | 解析要**翻云盘目录**（1500 集 = 15+ 页 API），掐太短会中断并让 OpenList 回 500 |
| `STRM_PROBE_TIMEOUT_MS` | `10000` | 探测/取大小超时 | 跨洲建议 `20000` |
| `STRM_WARM_TIMEOUT_MS` | `RESOLVE+10s`（默认 55s） | 预热与续签超时 | **必须 ≥ `STRM_RESOLVE_TIMEOUT_MS`**，否则预热会在翻目录途中被掐断（就是「预热经常失败」的原因） |
| `STRM_STREAM_RETRY` | `1` | 瞬时失败（5xx/连接重置/超时）重试次数 | 每次重试都换新连接；`0`=关闭 |
| `STRM_HEDGE_MS` | `2500` | 多久没响应就**并行开第二条连接**（对冲，cache hit 路径） | 谁先回用谁，慢的那条取消；`0`=关闭。跨境黑洞时能把 8~9 秒的等待压到 ~3 秒 |
| `STRM_RESOLVE_HEDGE_MS` | `0` | 解析路径的对冲延迟（默认**关闭**） | 解析 = 列目录，并行两条 = 双倍夸克请求 → 会触发限流；只有云盘列表很快时才设 5000 |
| `STRM_RETRY_FAST_FAIL_MS` | `0` | 单次尝试超过这个耗时就不再重试（`0`=关闭） | 需要超时后重试时应大于 `STRM_RESOLVE_TIMEOUT_MS` 才有意义**，否则慢路径的重试会被废掉 |
| `STRM_KEEPALIVE` | 开 | `0`=关闭到上游的长连接池 | 跨境链路常被黑洞时最稳（每次重连多 ~200ms） |
| `STRM_KEEPALIVE_MSECS` | `15000` | 空闲连接保活时长 | 上游/反代提前掐空闲连接时调小 |
| `STRM_DNS_IPV4_FIRST` | 开 | `0`=不强制 IPv4 优先 | 海外机器到国内 CDN 的 IPv6 常是黑洞，IPv6 优先会白等 ~2.5s |
| `STRM_DISK_CACHE` | 开 | `0`=关闭本地磁盘缓存 | 首次播放边转发边落盘，之后**拖动/重播直接从磁盘切**，不再跨境 |
| `STRM_DISK_CACHE_MB` | `512` | 缓存总上限（MB），LRU 淘汰 | 6MB/轨的话约 85 轨（≈30~40 小时音频），够「当前+下一轨」绰绰有余 |
| `STRM_DISK_CACHE_TTL_HOURS` | `168` | 缓存保留多少小时（7 天） | 超期自动删除重取；`0`=永不过期（只按容量 LRU） |
| `STRM_DISK_CACHE_MIN_RATIO` | `0.05` | 客户端断开时允许后台补全的最低落盘比例，前台拖动优先 | 播放器缓冲够就断开，比例设太高（如 0.3）会让热门轨永远缓存不上 |
| `STRM_DISK_CACHE_MAX_FILE_MB` | `64` | 单文件超过这个大小就不缓存 | 防止单个大文件把缓存挤爆 |
| `STRM_PARTIAL_CACHE_MIN_KB` | `256` | 落盘未完成时，至少能给出多少 KB 才用半成品服务 | 首播时「边下边播」，避免播放请求和落盘抢同一条链路 |
| `STRM_RESOLVE_CONCURRENCY` | `2` | 同时进行的**冷解析**上限 | 一次解析 = OpenList 翻一遍云盘目录（15+ 页）；并发太多会触发夸克限流 |
| `STRM_WARM_RETRY_MS` | `8000` | 预热失败后多久在后台重试一次（`0`=不重试） | 预热失败会让下一轨变成冷解析，落在播放关键路径上 |
| `STRM_BREAKER_THRESHOLD` | `3` | 按源站分别统计连续 5xx 并熔断（`0`=关闭） | 上游持续 500 时（OpenList 挂了 / 夸克限流）快速失败，不再每次白等 36~60 秒 |
| `STRM_BREAKER_COOLDOWN_MS` | `30000` | 熔断后多久放一个请求探路 | 探路成功即恢复 |
| `STRM_PRELOAD_SESSION_DELAY_MS` | `8000` | 会话启动预热的延迟 | **别调小**：预热和首播请求同时打 OpenList 会 500/超时 |
| `STRM_WAIT_WARM_MS` | `20000` | 播放请求等待「同轨预热」完成的上限 | 冷解析实测 20~25s；设太大（如 45s）会让起播被卡住的预热拖住 |
| `STRM_UPSTREAM_PROXY` | 空 | 出口代理 `http://user:pass@host:port` | `direct`=忽略环境里的 `HTTP(S)_PROXY` |
| `STRM_GIT_SHA` / `STRM_UPSTREAM_TAG` / `STRM_BUILD_TIME` | 构建注入 | 镜像构建时由 CI 自动写入，`/status` 的 `strmBuild` 与启动日志会显示 | **不用手动设置**；排障时用它确认镜像是哪个补丁 |
| `STRM_HTTP_MAX_SOCKETS` | `64` | 到 OpenList/CDN 的 keep-alive 连接上限 | 首播少一次 TCP/TLS 握手 |
| `STRM_PERSIST_URL_CACHE` | 关 | `1`=签名 URL 缓存落盘 `/metadata/strm-url-cache.json` | 重启/自动升级后免冷启动；文件含签名，权限 0600 |

## 三层缓存与「变旧窗口」

改云盘上的文件之后，多久能在 ABS 里看到/听到新内容，取决于三层缓存：

| 层 | 缓存什么 | 默认有效期 | 怎么清 |
|---|---|---|---|
| OpenList `cache_expiration` | 目录列表 / 路径→文件 id | 30 分钟 | 后台该存储点「刷新」，或调小该值 |
| 签名 URL 缓存（`STRM_PERSIST_URL_CACHE`） | 文件 → 直链 | 链接自身有效期（数小时） | `docker exec audiobookshelf-strm rm -f /metadata/strm-url-cache.json && docker restart audiobookshelf-strm` |
| 磁盘音频缓存（`STRM_DISK_CACHE`） | 音频字节 | `STRM_DISK_CACHE_TTL_HOURS`（7 天） | 见下 |

**新增**文件不受磁盘缓存影响（URL 变了 → 缓存键也变），只受 OpenList 目录缓存影响；**替换同名文件**三层都会继续吐旧内容，需要手动清。

按文件名精准清某一集（meta 里记录了源 URL）：

```bash
# 1) 找出对应的缓存条目（把关键词换成书名/集名）
docker exec audiobookshelf-strm sh -c "grep -l '1187 考古队' /metadata/strm-cache/*.json"
# 2) 删掉同名的 .bin 和 .json（HASH 换成上一步输出的文件名去掉 .json）
docker exec audiobookshelf-strm rm -f /metadata/strm-cache/HASH.bin /metadata/strm-cache/HASH.json
# 3) 想全清就一条
docker exec audiobookshelf-strm sh -c 'rm -f /metadata/strm-cache/*.bin /metadata/strm-cache/*.json'
```

## 排错

| 现象 | 看什么 |
|---|---|
| 换集要等 ~10 秒 | `[STRM-PRELOAD] Warmed next track` 有没有出现；没有就检查 `STRM_PRELOAD_NEXT` / `STRM_PRELOAD_DELAY_MS` |
| 播放报 403/404 | `[STRM-PLAY] redirect=...` 与 `cache=hit/miss`；签名过期会自动重试一次，仍失败说明 STRM 目标本身失效 |
| 拖动进度条卡住 | `[STRM-PLAY] upstream does not support byte ranges` 告警 = 该 CDN 不支持 Range，只能顺序播放 |
| 播放 30 秒后跳转/整本下载 | 说明进了转码兜底；检查 `checkCanDirectPlay` 是否被绕过、`usePlayerHandler` 是否抑制了 HLS |
| 502 / 504 | `[STRM-PLAY] Upstream request failed: status=... code=...`；504=超时（云盘慢），502=连不上 |
| 扫描把云盘拖死 | `STRM_SCAN_PROBE=0`、`STRM_SCAN_PROBE_FALLBACK=0`、`STRM_SCAN_TARGET_SIZE=0` 三个一起关 |
