# CloudSeed

轻量、自托管的 Cloudflare DNS 与 R2 对象存储控制台。基于 Cloudflare 官方开源设计系统 [Kumo](https://github.com/cloudflare/kumo) 构建，提供中文界面、深浅色自适应、全页骨架屏、多账号加密管理与 Docker Compose 一键部署。

[![CloudSeed Docker](https://github.com/haoch1/CloudSeed/actions/workflows/docker.yml/badge.svg)](https://github.com/haoch1/CloudSeed/actions/workflows/docker.yml)
· [镜像包 (GHCR)](https://github.com/haoch1/CloudSeed/pkgs/container/cloudseed)
· [构建记录](https://github.com/haoch1/CloudSeed/actions/workflows/docker.yml)

---

## 核心特性

| 模块 | 主要能力 |
| --- | --- |
| **多账号与安全** | 管理多个 Cloudflare 账号并独立校验 DNS / R2 连通性；Token 与 S3 密钥经 AES-256-GCM 加密落盘，接口零明文回传；支持自定义会话有效期（12 小时至 90 天）、改密全端失效与操作审计全文检索 |
| **DNS 管理** | 自动处理分页读取全部域名与记录；支持常见记录及 `SRV` / `CAA` / `HTTPS` / `SVCB` 等结构化 JSON 记录；行内编辑、一键代理切换、多维筛选、批量操作（单次最多 200 条）与 JSON 导入导出 |
| **R2 对象存储** | 浏览器通过预签名 URL 直传 R2（支持多小文件并发与 > 32 MiB 的 3 路并发分片上传、指数退避重试及完成后校验）；目录导航、复制/移动（单文件最大 5 GiB）、自定义域名直链、15 分钟–7 天临时分享，以及自定义域名、`r2.dev`、CORS 与生命周期配置 |
| **预览与交互体验** | 在线预览图片、音视频、PDF 及 1 MiB 以内的代码高亮、Markdown（防 HTML 执行与外链图自动加载）与 CSV/TSV 表格；首屏与页面级骨架屏、跟随系统与手动切换的深浅色主题，以及 `/demo/overview` 免登录演示模式 |
| **性能与部署** | 内置零依赖 Brotli / Gzip 响应压缩、静态哈希资源不可变缓存、R2 S3 长连接池复用与 DNS Zone 归属短时缓存；单容器运行（Node.js 24 + 内置 SQLite），无外部数据库依赖 |

---

## 快速部署（Docker Compose）

预构建镜像为 `ghcr.io/haoch1/cloudseed:latest`（`linux/amd64`），需要 Docker Engine 与 Docker Compose v2。

```bash
mkdir -p CloudSeed && cd CloudSeed
curl -fsSL https://raw.githubusercontent.com/haoch1/CloudSeed/main/compose.yaml -o compose.yaml
curl -fsSL https://raw.githubusercontent.com/haoch1/CloudSeed/main/.env.example -o .env
docker compose pull
docker compose up -d
docker compose logs cloudseed
```

默认监听 `127.0.0.1:3180`。首次启动会自动创建管理员（默认用户名 `admin`），随机初始密码输出在启动日志中，并保存在数据卷 `/app/data/setup-token`。

如需在首次启动前预设管理员账号密码，可在 `.env` 中配置（密码至少 12 位，仅在尚未初始化管理员时生效）：

```dotenv
CLOUDSEED_ADMIN_USERNAME=admin
CLOUDSEED_ADMIN_PASSWORD=请替换为至少12位的强密码
```

启动后可直接访问 `/demo/overview`（或点击登录页 **演示模式**）免登录体验全部界面与交互，演示数据仅存于当前浏览器会话。

### 使用域名与 HTTPS 反向代理

在 `.env` 中配置面板实际访问地址并开启 `TRUST_PROXY`：

```dotenv
BIND_ADDRESS=127.0.0.1
APP_PORT=3180
PUBLIC_URL=https://cloudseed.example.com
TRUST_PROXY=true
```

将反向代理上游指向 `http://127.0.0.1:3180`，正确转发 `Host` 与 `X-Forwarded-Proto`，随后执行 `docker compose up -d` 生效。

### 日常升级与维护

```bash
# 拉取最新镜像并重启升级
docker compose pull && docker compose up -d

# 清理无用旧镜像
docker image prune -f

# 查看日志 / 停止容器
docker compose logs -f cloudseed
docker compose down
```

<details>
<summary>从源码本地构建镜像</summary>

```bash
cp .env.example .env
docker compose -f compose.yaml -f compose.build.yaml up -d --build
```

</details>

---

## Cloudflare 凭据与 CORS 配置

### 1. 创建 API Token

在 [Cloudflare API Tokens](https://dash.cloudflare.com/profile/api-tokens) 创建自定义 Token，并按需授予以下权限：

| 功能范围 | 控制台权限路径 | 说明 |
| --- | --- | --- |
| 域名列表与归属校验 | `Zone → Zone → Read` | 使用 DNS 管理必需 |
| DNS 记录增删改查 | `Zone → DNS → Edit` | 使用 DNS 管理必需 |
| R2 存储桶与配置管理 | `Account → Workers R2 Storage → Edit` | 使用 R2 功能必需 |

在 **Account Resources** 与 **Zone Resources** 中选择目标账号与域名范围，复制 32 位 **Account ID** 后前往面板 **设置 → 账号管理 → 添加账号** 完成接入。

### 2. R2 S3 凭据

对象浏览、上传、预览与分享使用 R2 S3 兼容端点（`*.r2.cloudflarestorage.com`）：

- **自动推导**：添加账号时面板会校验 Token 并按 [Cloudflare 官方规则](https://developers.cloudflare.com/r2/api/tokens/#get-s3-api-credentials-from-an-api-token) 自动推导 S3 凭据（前提是该 Token 具备对应 R2 权限）。
- **独立配置**：如需按桶限制权限或自动推导不可用，可在添加/编辑账号时展开 **R2 S3 凭据**，成对填入在 R2 控制台 **Manage R2 API Tokens** 中生成的 `Access Key ID` 与 `Secret Access Key`。

### 3. 配置桶 CORS（浏览器直传与文本预览）

上传或预览文本文件前，进入目标桶的 **设置 → CORS 跨域规则**，点击 **加入面板直传规则** 并保存。手动配置参考：

```json
{
  "rules": [
    {
      "id": "cloudseed",
      "allowed": {
        "origins": ["https://cloudseed.example.com"],
        "methods": ["GET", "HEAD", "PUT"],
        "headers": ["*"]
      },
      "exposeHeaders": ["ETag"],
      "maxAgeSeconds": 3600
    }
  ]
}
```

> [!NOTE]
> 分片上传依赖响应头 `ETag`，请务必保留 `exposeHeaders: ["ETag"]`；面板域名、协议或端口变更后需同步更新 `origins`。

---

## 数据持久化与备份

容器数据存储在命名卷 `cloudseed-data`（容器内 `/app/data`，本地运行默认 `./data`）：

| 文件 | 说明 |
| --- | --- |
| `cloudseed.sqlite`（含 `-wal` / `-shm`） | 管理员信息、会话、加密后的账号凭据、上传任务与操作记录 |
| `encryption.key` | AES-256-GCM 加密主密钥（**必须与数据库配套备份**） |
| `setup-token` | 首次启动生成的初始管理员密码 |

建议先执行 `docker compose down` 再备份整个数据目录；若存在数据库而 `encryption.key` 缺失，服务将拒绝启动以防数据损坏。

---

## 本地开发与测试

环境要求：Node.js 24+ 及 npm。

```bash
npm ci
npm run dev       # 前端 http://127.0.0.1:5173，后端 http://127.0.0.1:3180
npm run typecheck # TypeScript 类型检查
npm test          # 单元与集成测试（隔离临时 SQLite + 模拟上游）
npm run build     # 构建前后端生产产物
npm start         # 启动生产服务（Express 统一托管前端静态文件与 API）
```

<details>
<summary>环境变量参考</summary>

| 变量 | 默认值 | 说明 |
| --- | --- | --- |
| `HOST` | 本地 `127.0.0.1`，容器 `0.0.0.0` | 服务监听地址 |
| `PORT` | `3180` | 服务监听端口 |
| `DATA_DIR` | 本地 `data`，容器 `/app/data` | SQLite 数据库与密钥目录 |
| `PUBLIC_URL` | 空 | 面板实际访问 URL，用于 Origin 来源校验 |
| `TRUST_PROXY` | `false` | 单层可信反向代理后设为 `true` |
| `CLOUDSEED_ADMIN_USERNAME` | `admin` | 首次初始化管理员用户名 |
| `CLOUDSEED_ADMIN_PASSWORD` | 自动生成 | 首次初始化管理员密码（至少 12 位） |

</details>

---

## 常见问题

<details>
<summary>上传或文本预览报网络错误、CORS 错误或缺少 ETag</summary>

请在目标桶的 **设置 → CORS 跨域规则** 中加入浏览器实际访问的面板来源（保留协议和端口、省略末尾斜杠），确保允许 `GET`、`HEAD`、`PUT` 方法且 `exposeHeaders` 包含 `ETag`。

</details>

<details>
<summary>反向代理后提示“请求来源与面板地址不匹配”</summary>

请检查 `.env` 中的 `PUBLIC_URL` 是否与浏览器地址一致，并确认反向代理正确转发了 `Host`、`X-Forwarded-Proto` 且已设置 `TRUST_PROXY=true`。

</details>

<details>
<summary>能看到 R2 存储桶，但打开对象列表返回 AccessDenied</summary>

桶列表调用 Cloudflare REST API，对象操作调用 R2 S3 接口。请检查账号配置中的 R2 S3 凭据是否属于当前账号，以及是否包含目标桶的读写权限。

</details>

---

## 技术栈

React 19 · TypeScript · Vite 8 · Cloudflare Kumo · TanStack Query · Express 5 · Node.js SQLite · AWS SDK v3
