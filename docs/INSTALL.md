# Audiobookshelf STRM Plus 安装指南

Audiobookshelf STRM Plus 需要一台运行服务的设备，例如 NAS、Linux 服务器或日常开机的电脑。装好后，用浏览器或兼容的 Audiobookshelf 客户端连接这台设备。服务端停止运行时，其他设备无法访问书库。

## 选择安装方式

| 你的设备 | 安装方式 | 你需要准备什么 |
| --- | --- | --- |
| 群晖、威联通或其他支持 Docker 的 NAS | [NAS 图形界面](#nas-图形界面)或 [Docker Compose](#docker-compose-安装) | 厂商的容器管理工具或 Docker，能读到书库的共享文件夹 |
| Linux 服务器、树莓派等 64 位 ARM 主机 | [Docker Compose](#docker-compose-安装) | Docker Engine 和 Compose 插件，Linux AMD64 或 ARM64 |
| Windows 或 macOS 电脑 | [Docker Desktop](#docker-compose-安装) | 能运行 Linux 容器的 Docker Desktop |
| 使用 systemd 的 Debian 或 Ubuntu AMD64 | [自行构建并安装 Debian 二进制包](#debian-二进制包) | x86-64 主机、管理员权限及构建环境 |
| 想在现有系统上直接运行 | [从源码运行](#从源码运行) | Node.js 24、Git、pnpm 和能编译 Node 原生依赖的环境 |

本项目公开发布的成品是 GHCR 上的 Docker 镜像。GitHub Releases 当前没有本项目预编译的 Windows 安装程序、macOS 安装包或 Debian 包。Git 标签页面的 **Source code** 压缩包是源码。官方 Audiobookshelf 的安装包属于上游项目，安装后提供的是上游功能。[Docker 镜像](https://github.com/zxyxyxx/audiobookshelf-strm/pkgs/container/audiobookshelf-strm) · [GitHub Releases](https://github.com/zxyxyxx/audiobookshelf-strm/releases)

## Docker Compose 安装

### 1. 确认 Docker 可用

- **Linux** 按 Docker 官方指南安装 Docker Engine 和 Compose 插件。如果提示无权访问 Docker 服务，使用系统管理员授予的 Docker 权限，或在已配置 sudo 的 Linux 上用 `sudo docker` 执行下文命令。[Docker Engine 安装](https://docs.docker.com/engine/install/) · [Compose 插件](https://docs.docker.com/compose/install/linux/)
- **Windows 或 macOS** 安装并启动 Docker Desktop。Windows 使用 Linux 容器，需要时按安装器提示启用 WSL 2。[Docker Desktop 安装](https://docs.docker.com/desktop/setup/install/)
- **NAS** 在套件中心安装厂商提供的容器管理工具。有 Compose 项目功能时可以直接用 [NAS 图形界面](#nas-图形界面)完成部署。

在运行服务的设备上打开终端。Windows 使用 PowerShell，Linux 和 macOS 使用终端。执行下面三条命令，确认 Docker 的系统类型为 Linux，架构为 AMD64 或 ARM64。32 位 ARM 需要换用支持的 64 位系统和设备。

```sh
docker version
docker compose version
docker info --format '{{.OSType}}/{{.Architecture}}'
```

常见输出是 `linux/x86_64` 或 `linux/aarch64`，分别对应 AMD64 和 ARM64。出现 `Cannot connect to the Docker daemon` 时，先启动 Docker Desktop 或系统的 Docker 服务。

### 2. 建立部署目录

在文件管理器中创建一个名为 `audiobookshelf-strm` 的目录。在其中建好三个子目录，并将一本可播放的有声书复制到 `audiobooks`，例如 `audiobooks/示例书/01.mp3`。

```text
audiobookshelf-strm/
├── audiobooks/       有声书或 .strm 文件
├── config/           数据库和账号配置
├── metadata/         封面、备份和缓存
└── compose.yaml      下一步创建
```

可以用现有媒体目录替代 `./audiobooks`。下方挂载格式是「宿主机目录:容器内目录:模式」，例如 YAML 中可写成 `"/volume1/media/有声书:/audiobooks:ro"`。左边填写 NAS 上的真实路径，右边是应用中选择的路径。Windows 用 `"D:/Media/Audiobooks:/audiobooks:ro"`。下面的示例把书库设置为只读；需要网页上传或编辑文件时，再根据实际需要移除书库挂载的 `:ro`。

### 3. 创建 Compose 文件并启动

用纯文本编辑器在部署目录中保存以下内容，文件名为 `compose.yaml`。Windows 记事本保存时选择「所有文件」，避免生成 `compose.yaml.txt`。YAML 缩进用空格。配置固定到已发布的 `3.0.0.1`，今后可以按 [升级与回退](#升级与回退) 切换到更新标签。

```yaml
services:
  audiobookshelf-strm:
    image: ghcr.io/zxyxyxx/audiobookshelf-strm:3.0.0.1
    ports:
      - "2048:80"
    environment:
      TZ: Asia/Shanghai
    volumes:
      - ./config:/config
      - ./metadata:/metadata
      - ./audiobooks:/audiobooks:ro
    restart: unless-stopped
```

在终端进入保存了 `compose.yaml` 的目录。路径含空格时加引号，例如 `cd "/home/user/audiobookshelf-strm"`（请换成自己的路径）。逐条执行以下命令。第一条验证配置，第二条下载镜像，第三条在后台启动容器。

```sh
docker compose config --quiet
docker compose pull
docker compose up -d
docker compose ps
```

等待 `docker compose ps` 显示容器在运行。Docker 启动健康检查后可看到 `healthy`。常用命令如下。

```sh
docker compose logs --tail 100 audiobookshelf-strm
docker compose stop
docker compose start
```

### 4. 打开网页并添加第一本书

1. 在运行服务的电脑上打开 `http://localhost:2048/audiobookshelf/`。在另一台电脑或手机上，把 `localhost` 换成运行服务的设备的局域网 IP。NAS 的管理页面或路由器的设备列表通常会显示这个地址。
2. 在首次设置页创建管理员账号和密码。登录后进入设置中的「书库」，新增有声书库，选择 `/audiobooks`，然后运行扫描。
3. 从书库打开测试书籍，确认播放、暂停和跳转正常。再添加更多媒体或 [设置 STRM 云端播放](#添加-strm-云端音频)。
4. 如需核对服务状态，在同一主机浏览器打开 `http://localhost:2048/healthcheck`，应得到 `OK`。`http://localhost:2048/status` 会显示 `serverVersion` 和镜像的 `strmBuild` 信息。镜像修订号是镜像标签的一部分，基础服务版本可能仍显示 `3.0.0`。

容器的端口是 `80`，左边的 `2048` 是浏览器连接的端口。若被占用，可以改成 `"2050:80"`，重新执行 `docker compose up -d`，浏览器改用 `2050`。如果只在服务所在设备使用，可以将端口写成 `"127.0.0.1:2048:80"`。跨互联网访问使用 HTTPS 反向代理，并开启 WebSocket 转发。[Audiobookshelf 反向代理指南](https://www.audiobookshelf.org/docs/category/reverse-proxy)

### NAS 图形界面

通过 NAS 的文件管理器创建部署目录和三个子目录。在支持 Compose 的工具中，例如群晖 Container Manager 的「项目」，选择部署目录，导入或粘贴 [上面的 Compose 文件](#3-创建-compose-文件并启动)，然后构建或启动项目。容器运行后，在浏览器输入 NAS 局域网地址和 `2048` 端口。

只有「创建容器」向导时，可以使用下表中的设置。不同厂商的菜单名称可能不同，文件夹选 NAS 上的实际目录。

| 界面设置 | 填写内容 |
| --- | --- |
| 容器镜像 | `ghcr.io/zxyxyxx/audiobookshelf-strm:3.0.0.1` |
| 网络模式 | Bridge（桥接） |
| 端口 | NAS `2048` → 容器 `80`，TCP |
| 配置目录 | NAS 的 `config` → `/config`，可读写 |
| 元数据目录 | NAS 的 `metadata` → `/metadata`，可读写 |
| 有声书目录 | NAS 的有声书文件夹 → `/audiobooks`，可只读 |
| 时区环境变量 | `TZ=Asia/Shanghai`，按需修改 |
| 重启策略 | `unless-stopped`（界面支持时） |

使用 Unraid 时，仓库提供了可导入的 [Unraid XML 模板](../docker-template.xml)。使用 ARM64 VPS 或需要 OpenList 映射的 NAS，可以先跑通上述最简配置，再参考 [NAS 模板](../nas/docker-compose.yml)和 [海外 ARM64 模板](../nas/docker-compose.overseas-arm64.yml)增加对应配置。

### Docker CLI 单容器安装

如果只有 Docker Engine 而没有 Compose，可在包含三个子目录的部署目录中运行下方 Linux 命令。如果同名 Compose 容器正在运行，请继续使用原有项目管理它。选择一种方式即可。

```sh
docker run -d --name audiobookshelf-strm --restart unless-stopped \
  -p 2048:80 -e TZ=Asia/Shanghai \
  --mount "type=bind,src=$PWD/config,dst=/config" \
  --mount "type=bind,src=$PWD/metadata,dst=/metadata" \
  --mount "type=bind,src=$PWD/audiobooks,dst=/audiobooks,readonly" \
  ghcr.io/zxyxyxx/audiobookshelf-strm:3.0.0.1
docker logs --tail 100 audiobookshelf-strm
```

## 添加 STRM 云端音频

先选一本书做测试。在书库中创建一个子文件夹，用纯文本编辑器新建 `01.strm`，确认扩展名为 `.strm`。一个文件写一条音频地址，可将多个 `.strm` 文件按 `01`、`02` 等名称放在同一个书籍目录中。保存后重新扫描书库。

### 方式一　直接使用 HTTP(S) 音频地址

在 `01.strm` 中写入服务所在设备能访问的真实音频直链。例如，下面是格式示例，需换成自己的地址。

```text
https://media.example.com/audiobooks/demo/01.mp3
```

分享页面通常返回网页。服务需要能直接读取音频的地址，拖动进度条还取决于音频来源是否支持 HTTP Range。临时签名地址过期后需要重新生成，提交日志或截图前请移除签名和访问令牌。

### 方式二　通过 OpenList 映射路径

1. 在 OpenList 中确认实际 WebDAV 路径和访问方式。例如，下面用 `192.168.1.20:5244` 表示局域网设备，`/dav` 表示其 WebDAV 前缀。先确认地址对运行 Audiobookshelf 的设备可达。
2. 在 `01.strm` 中写入应用侧路径，例如 `/CloudNAS/示例书/01.mp3`。将下面两行加入 Compose 文件的 `environment` 段，保留原有的 `TZ`。
3. 执行 `docker compose up -d` 应用配置，重新扫描并播放测试文件。示例会尝试访问 `http://192.168.1.20:5244/dav/示例书/01.mp3`，路径中的字符会按 URL 规则编码。若 OpenList 和播放器位于同一个 Docker 网络，也可以用可解析的服务名，例如 `http://openlist:5244/dav`。

```yaml
      STRM_DIRECT_URL_MAP: "/CloudNAS=http://192.168.1.20:5244/dav"
      STRM_ALLOWED_LOCAL_ROOTS: "/CloudNAS"
```

容器里的 `localhost` 指向容器本身。通过 HTTP 映射时，仍要挂载包含 `.strm` 文件的书库；如果还要让应用直接读取真实挂载上的文件，再额外挂载 `/CloudNAS`。直链、缓存和探测的参数见 [STRM 环境变量](../nas/README.md#环境变量参考)。

## 升级与回退

初次部署建议固定版本标签，手动确认新版本后再升级。`latest` 跟随通过发布检查的镜像，每次重新拉取时可能发生变化。只执行 `docker compose pull` 不会替换正在运行的容器。[可用镜像标签](https://github.com/zxyxyxx/audiobookshelf-strm/pkgs/container/audiobookshelf-strm)

1. 记录当前镜像标签和原媒体挂载路径。执行 `docker compose stop`，从文件管理器把 `compose.yaml`、`config` 和 `metadata` 复制到部署目录之外的备份位置。如果使用绝对路径挂载，复制对应的宿主机目录。对于已存在的媒体，按自己的策略单独备份。
2. 修改 `image` 指向要安装的新版本，依次执行 `docker compose pull` 和 `docker compose up -d`。检查登录、书库及播放进度，再测试播放与拖动。
3. 如果要回退，先停服务，将升级后的配置和元数据目录移到旁边留存。把升级前的备份复制回原路径，恢复旧镜像标签，再启动。数据库跨版本后可能已经迁移，旧程序要搭配升级前的数据使用。

从 v2 升级到 v3 时，需要将仍依赖旧版用户令牌的脚本或集成迁移到 API Key。保持同一套媒体挂载路径，并避免两个实例同时写入同一套配置和元数据。[v2 到 v3 的迁移步骤](../nas/README.md#从-v2-升级) · [官方 v3.0.0 说明](https://github.com/advplyr/audiobookshelf/releases/tag/v3.0.0)

### NAS 图形界面或单容器的升级

- 用 NAS 的 Compose 项目安装时，在项目界面编辑镜像标签，更新镜像并重新部署。用「创建容器」向导安装时，先停止旧容器并备份其数据目录，再用新镜像创建容器，沿用原配置、元数据、书库和端口映射。
- 用 `docker run` 安装时，先执行 `docker stop audiobookshelf-strm`，再备份原目录。执行 `docker rename audiobookshelf-strm audiobookshelf-strm-old` 暂存旧容器。从原部署目录重新执行 [单容器安装](#docker-cli-单容器安装) 中的命令，换成新镜像标签。要回退时，停止新容器，恢复升级前的数据，再启动旧容器。

## Debian 二进制包

本节适用于使用 systemd 的 **Debian 或 Ubuntu AMD64** 主机。可在 Ubuntu 24.04 x86-64 上按仓库打包流程自行生成 `.deb`。该流程将本仓库的服务端打包，并配套上游 React 运行时。完整的 Plus 定制界面可通过 Docker 或 [从源码运行](#从源码运行) 获得。Debian 包使用 `audiobookshelf` 包名及同名服务，已有原版安装的用户应先备份并在独立主机或虚拟机试装。[打包脚本](../build/linuxpackager) · [打包工作流](../.github/workflows/debian-package.yml)

### 1. 在构建机生成安装包

在构建机安装 Git、Node.js 24 和 npm。Node.js 可通过官方页面列出的版本管理工具安装，执行 `node --version` 应显示 `v24` 开头。`dpkg --print-architecture` 应输出 `amd64`。[Node.js 下载](https://nodejs.org/en/download)

```sh
node --version
dpkg --print-architecture
sudo apt update
sudo apt install git jq fakeroot build-essential python3 curl
npm install -g @yao-pkg/pkg
git clone --branch strm-v3.0.0.1 --depth 1 https://github.com/zxyxyxx/audiobookshelf-strm.git
cd audiobookshelf-strm
npm run build-linux
ls dist/audiobookshelf_*_amd64.deb
```

以以上 Git 标签构建时，产物是 `dist/audiobookshelf_3.0.0_amd64.deb`，文件名来自服务端基础版本。构建期间需要访问 npm 和 GitHub。可在安装前运行仓库的启动测试，它会将包解到临时目录并检查健康接口。

```sh
bash build/smoke-test-deb.sh dist/audiobookshelf_3.0.0_amd64.deb
```

### 2. 安装并启动服务

若在同一台电脑上安装，先执行 `cd dist`。若部署机与构建机不同，把 `.deb` 复制到部署机，再进入存放安装包的目录。把下方文件名换成实际名称。apt 命令中的 `./` 表示安装当前目录里的本地文件。

```sh
sudo apt install ./audiobookshelf_3.0.0_amd64.deb
sudo systemctl enable --now audiobookshelf
sudo systemctl status audiobookshelf --no-pager
curl -fsS http://127.0.0.1:2048/healthcheck
```

首次启动可能会自动下载 FFmpeg 和 FFprobe 5.1 等组件，需要部署机能够联网。默认浏览器地址是 `http://服务器IP:2048/audiobookshelf/`。端口和数据目录可在 `/etc/default/audiobookshelf` 中查看或修改，修改后运行 `sudo systemctl restart audiobookshelf`。默认数据目录如下，日志可通过 `journalctl` 查看。

| 用途 | 位置 |
| --- | --- |
| 服务配置文件 | `/etc/default/audiobookshelf` |
| 数据库和账号 | `/usr/share/audiobookshelf/config` |
| 封面及缓存 | `/usr/share/audiobookshelf/metadata` |
| 最近日志 | `sudo journalctl -u audiobookshelf -n 100 --no-pager` |

创建书库时输入 Linux 上的实际媒体路径，例如 `/srv/audiobooks`。服务以 `audiobookshelf` 用户运行，需要读文件、进入其上级目录。可以用 `sudo -u audiobookshelf ls /srv/audiobooks` 检查访问权限，再在浏览器创建书库。更新包前应停服务，另存配置文件、两个数据目录和旧 `.deb`。应用回退时还原对应的数据备份。

## 从源码运行

适合需要 Plus 定制界面、希望直接运行 Node 服务的用户。准备 Git、Node.js 24 和 npm。构建期间需要访问 GitHub、npm 及前端依赖下载源。Linux 原生依赖编译工具一般为 `build-essential` 和 `python3`；Windows 若 npm 报 `node-gyp` 错误，需要按其要求安装 Python 和 Visual Studio 的 C++ Build Tools。长期运行优先使用 Docker 或系统服务管理器。

### Linux 或 macOS 终端

```sh
npm install -g pnpm@12.11.2
git clone --branch strm-v3.0.0.1 --depth 1 https://github.com/zxyxyxx/audiobookshelf-strm.git
cd audiobookshelf-strm
npm ci
npm run build:client:strm
npm run build:server
mkdir -p "$HOME/audiobookshelf-strm-data/config" "$HOME/audiobookshelf-strm-data/metadata"
export CONFIG_PATH="$HOME/audiobookshelf-strm-data/config"
export METADATA_PATH="$HOME/audiobookshelf-strm-data/metadata"
export REACT_CLIENT_PATH="$PWD/client-react"
export HOST=127.0.0.1 PORT=2048
npm start
```

### Windows PowerShell

```powershell
npm.cmd install -g pnpm@12.11.2
git clone --branch strm-v3.0.0.1 --depth 1 https://github.com/zxyxyxx/audiobookshelf-strm.git
Set-Location audiobookshelf-strm
npm.cmd ci
npm.cmd run build:client:strm
npm.cmd run build:server
$dataDir = Join-Path $env:USERPROFILE 'audiobookshelf-strm-data'
$env:CONFIG_PATH = Join-Path $dataDir 'config'
$env:METADATA_PATH = Join-Path $dataDir 'metadata'
New-Item -ItemType Directory -Force -Path $env:CONFIG_PATH, $env:METADATA_PATH | Out-Null
$env:REACT_CLIENT_PATH = Join-Path (Get-Location) 'client-react'
$env:HOST = '127.0.0.1'
$env:PORT = '2048'
npm.cmd start
```

在运行服务的电脑上打开 `http://localhost:2048/audiobookshelf/`。书库选择操作系统的实际路径。示例以本机访问为主，在可信局域网中需要跨设备访问时，可将 `HOST` 改为 `0.0.0.0`，放行所选端口，并用主机的局域网 IP 访问。第一次启动会检查或下载 FFmpeg 和 FFprobe，启动失败时先看终端中的第一条错误。此方式在前台运行，按 Ctrl+C 停止。新版可以检出到另一个源码目录，使用同一套数据路径之前先备份并停止旧进程。

## 常见问题

| 现象 | 处理方法 |
| --- | --- |
| `docker: command not found` 或 `docker compose version` 报错 | 安装 Docker 和 Compose 插件，重新打开终端后执行检查命令。 |
| Compose 找不到配置文件 | 从包含 `compose.yaml` 的目录运行。Windows 打开扩展名显示，确认实际文件名。 |
| `no matching manifest` | 核对镜像标签，以及 Docker 是否在运行受支持的 64 位 Linux 容器。 |
| `port is already allocated` | 修改端口映射左边的宿主端口，再运行 `docker compose up -d`。浏览器使用新端口。 |
| 本机能打开，手机打不开 | 确认手机和主机在同一网络，浏览器使用主机局域网 IP，检查宿主防火墙和端口映射。 |
| 容器启动后退出、显示权限错误 | 运行 `docker compose logs --tail 100`，核对配置和元数据挂载为可写，书库挂载可读。在 NAS 界面检查共享目录权限。 |
| 扫描结果为空 | 确认媒体文件放在挂载源目录，界面选择容器侧的 `/audiobooks`。用 `docker compose exec audiobookshelf-strm ls -la /audiobooks` 核对容器能否看到文件。 |
| 本地书能播，STRM 报错或无法拖动 | 检查 `.strm` 中的地址是否返回音频，签名是否过期，目标是否允许 Range。OpenList 映射还需核对宿主地址、端口和 WebDAV 前缀。 |
| 源码运行报 `REACT_CLIENT_PATH is required` | 先完成 `npm run build:client:strm`，再把该变量指向构建输出 `client-react` 的绝对路径。 |
| 升级后出现首次设置界面 | 核对挂载源和旧配置目录。若应用接入了空目录，停服务并修正路径后再启动。 |

反馈问题时附上版本标签、平台、部署方式、复现步骤和脱敏日志。[提交部署或播放问题](https://github.com/zxyxyxx/audiobookshelf-strm/issues/new/choose)
