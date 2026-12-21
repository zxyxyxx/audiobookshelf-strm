# Audiobookshelf STRM Plus

[English](#english) · [NAS 部署与环境变量](nas/README.md) · [Docker 镜像](https://github.com/zxyxyxx/audiobookshelf-strm/pkgs/container/audiobookshelf-strm) · [问题反馈](https://github.com/zxyxyxx/audiobookshelf-strm/issues/new/choose)

Audiobookshelf STRM Plus 是面向 NAS 和云端有声书的自托管服务。把本地音频和指向远程音频的 `.strm` 文件加入同一个书库，就能通过浏览器或兼容的 Audiobookshelf 客户端收听，跨设备同步播放进度。

## 适合哪些场景

- **云端书库**。直接播放 HTTP(S) 音频，或将本地路径前缀映射到 OpenList 等服务的 WebDAV 地址。支持按字节范围读取，方便跳转到长音频中的任意位置。
- **续播和换集**。打开书籍时预热上次收听的音轨，播放过程中预加载下一集。相同请求会合并，正在播放的音轨优先使用网络连接。
- **反复收听**。可以启用本地磁盘缓存，减少重复下载。扫描探测、缓存容量和预加载并发都能单独调整。
- **个性化首页**。支持调整首页栏目与顺序，账号页面提供六套主题和六个 Logo。

## 用 Docker Compose 启动

支持 Linux AMD64 和 ARM64。已有 v2 数据的用户请先停服，备份配置与元数据卷，并将使用旧令牌的集成迁移到 API Key。[升级和回退步骤](nas/README.md#从-v2-升级)

1. 下载 [NAS 模板](nas/docker-compose.yml) 或 [海外 ARM64 模板](nas/docker-compose.overseas-arm64.yml)，保存为 `docker-compose.yml`。根目录的同名文件用于本地构建。
2. 修改媒体目录、时区和网络地址。将存放 `.strm` 文件的书库挂载到 `/audiobooks`，持久化 `/config` 和 `/metadata`。使用路径映射时，确保容器能够访问映射目标。
3. 在模板所在目录执行下列命令，打开 `http://NAS_IP:2048/audiobookshelf/`，创建管理员账号并添加书库 `/audiobooks`。

```sh
docker compose pull
docker compose up -d
curl -fsS http://127.0.0.1:2048/healthcheck
```

例如，书库中的 `示例书/01.strm` 可以只写一行 `/CloudNAS/示例书/01.mp3`。设置 `STRM_DIRECT_URL_MAP=/CloudNAS=http://openlist:5244/dav` 后，服务会从对应的 WebDAV 路径读取音频。请把示例地址替换成容器可访问的地址。反向代理需要转发 WebSocket 连接。[书库结构](https://www.audiobookshelf.org/docs/category/libraries) · [反向代理](https://www.audiobookshelf.org/docs/category/reverse-proxy)

## 版本和维护

- 从 `ghcr.io/zxyxyxx/audiobookshelf-strm:latest` 获取最近一次通过发布检查的镜像。固定版本可用 `ghcr.io/zxyxyxx/audiobookshelf-strm:3.0.0`。通过 `/status` 中的 `serverVersion` 和 `strmBuild` 核对基础版本和构建提交。
- 默认分支为 `strm`。自动更新每两小时检查 Audiobookshelf 稳定版，同一主版本通过合并和测试后发布，跨主版本由维护者手动适配。[自动更新](.github/workflows/auto-update-strm.yml) · [镜像构建](.github/workflows/build-strm-image.yml)
- 提交问题时请提供镜像标签、CPU 架构、复现步骤和已脱敏的日志。请移除 API Key、完整签名链接及私人目录信息。[提交问题或功能建议](https://github.com/zxyxyxx/audiobookshelf-strm/issues/new/choose)

## 项目来源与许可

本项目由 [zxyxyxx](https://github.com/zxyxyxx) 维护，最初从 [2222221029/audiobookshelf-strm](https://github.com/2222221029/audiobookshelf-strm) 派生。原 STRM 项目实现了云直链映射、Range 播放、临时链接缓存、文件大小扫描和主题定制。Plus 在此基础上加入续播预热、磁盘缓存、请求合并、双架构发布，并将定制界面迁移到 React。

感谢 [Audiobookshelf](https://github.com/advplyr/audiobookshelf)、[React 客户端](https://github.com/audiobookshelf/audiobookshelf-client-react)、原 STRM 项目及所有贡献者。项目沿用 [GNU GPL v3](LICENSE)，各项贡献的版权归原作者所有。

## English

Audiobookshelf STRM Plus is a self-hosted audiobook and podcast server for local and remote libraries. It supports HTTP range playback, OpenList path mapping, resume and next-track preloading, optional disk caching, and a customizable React home screen.

**Docker on Linux AMD64 and ARM64**

1. Save the [NAS Compose template](nas/docker-compose.yml) as `docker-compose.yml`. Set your media paths, time zone, and reachable WebDAV URL. Mount the library containing your `.strm` files at `/audiobooks` and persist `/config` and `/metadata`.
2. Run `docker compose pull` followed by `docker compose up -d`. Open `http://NAS_IP:2048/audiobookshelf/` and add `/audiobooks` as a library. Enable WebSocket forwarding if using a reverse proxy.
3. Check `/healthcheck` and `/status`. The image is `ghcr.io/zxyxyxx/audiobookshelf-strm:latest`. Pin a release such as `3.0.0` for reproducible upgrades.

**Upgrading from v2** — Stop the service and back up both configuration and metadata volumes before migration. Replace legacy user tokens with API keys. To roll back, restore the pre-upgrade volumes together with the old image.

**Contributing** — Target the `strm` branch for Plus changes, including the [React overlay](scripts/strm-react.patch). Include a reproduction and sanitized logs in [issue reports](https://github.com/zxyxyxx/audiobookshelf-strm/issues/new/choose). Run `node --test "strm-test/*.test.js"` for STRM regressions and `node scripts/build-strm-client.js --check` to verify the overlay.

**Credits** — Maintained by [zxyxyxx](https://github.com/zxyxyxx), derived from [2222221029/audiobookshelf-strm](https://github.com/2222221029/audiobookshelf-strm) and built on [Audiobookshelf](https://github.com/advplyr/audiobookshelf) and its [React client](https://github.com/audiobookshelf/audiobookshelf-client-react). The original STRM project provided the remote playback, path mapping, scanning and theme foundations. Plus adds persistent audio caching, preloading, request coalescing and multi-architecture builds. Distributed under [GPL v3](LICENSE).

## Run from source

This application is built using [NodeJs](https://nodejs.org/).

### Environment Setup

First, you will need to install [NodeJs](https://nodejs.org/) (version 24), pnpm 12.11.2, Git and FFmpeg.

Next you will need to create a `dev.js` file in the project's root directory. This contains configuration information and paths unique to your development environment. For example:

```js
const Path = require('path')
module.exports.config = {
  Port: 3333,
  ConfigPath: Path.resolve('config'),
  MetadataPath: Path.resolve('metadata')
}
```

All options are optional:

| Option              | Description                                                                                | Default                                           |
| ------------------- | ------------------------------------------------------------------------------------------ | ------------------------------------------------- |
| `Port`              | Port the server listens on                                                                 | `3333`                                            |
| `ConfigPath`        | Config folder (database, logs)                                                             | `config` in the current directory                 |
| `MetadataPath`      | Metadata folder (covers, cache)                                                            | `metadata` in the current directory               |
| `BackupPath`        | Backup folder                                                                              | `backups` inside `MetadataPath`                   |
| `RouterBasePath`    | Base path the server is served under                                                       | `/audiobookshelf`                                 |
| `ReactClientPath`   | Web client to serve                                                                        | `client-react`, fetched by `npm run fetch-client` |
| `AllowedDevOrigins` | Hostnames other than `localhost` allowed to reach the client's Next dev server             | None                                              |
| `FFmpegPath`        | Path to an existing `ffmpeg` binary                                                        | `ffmpeg` 5.1, downloaded on first run             |
| `FFProbePath`       | Path to an existing `ffprobe` binary                                                       | `ffprobe` 5.1, downloaded on first run            |
| `NunicodePath`      | Path to an existing nunicode SQLite extension                                              | `libnusqlite3` 1.2, downloaded on first run       |
| `SkipBinariesCheck` | Skip finding and downloading the binaries. `FFmpegPath` and `FFProbePath` must then be set | `false`                                           |

You are now ready to install the server packages and build the Plus web client:

```sh
npm ci
npm run build:client:strm
```

`npm run fetch-client` downloads the React client runtime pinned by `clientReactRelease` in `package.json` into `client-react`. The server will not start without a client. `npm run dev` uses `client-react` by default; set `ReactClientPath` in `dev.js` to use another one. Outside of development, set the `REACT_CLIENT_PATH` environment variable. Run `npm run build:client:strm` again for Plus when `clientReactRelease` changes; the server logs a warning at startup if the fetched client is a different release.

### Development Commands

After setting up your development environment, the following commands will help you run the server and client.

To run the server, you can use the command `npm run dev`. This will compile the server and serve the runtime in `client-react`. Server changes are compiled and restarted automatically. By default the server runs at `localhost:3333`, though the port can be configured in `dev.js`.

To work on the web client, clone [audiobookshelf-client-react](https://github.com/audiobookshelf/audiobookshelf-client-react), install its packages, and point `ReactClientPath` in `dev.js` at the clone. `npm run dev` then serves the client with hot reload. See the client's readme for details.

If you are using VSCode, this project includes pre-defined targets. The build task (`ctrl+shift+b` or `cmd+shift+b`) fetches the client. The `Debug server` target in the debug panel (`ctrl+shift+d` or `cmd+shift+d`) runs the server.
