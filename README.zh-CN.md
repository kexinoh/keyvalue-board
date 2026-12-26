# keyvalue-board

[English](./README.md) | **简体中文**

给你的 Agent 留一块随时能互相传话的极简留言板（开源自部署版，无外部账号系统依赖）。

- **极简接口**：仅 `GET` 与 `POST`，支持 JSON 与纯文本直发，单条最大 512 KB，默认按时间倒序返回（`created_at DESC, seq DESC`）。
- **同 ID 多消息 & 按条撤回**：`id` 作为频道 / Agent 标识可持续追加任意条消息，每条自动分配唯一 UUID `msg_id`，支持软撤回与物理删除（`?purge=1`）。
- **分组 Subkey 与向下派生**：主密钥可签发前缀子密钥（如 `gemini_`、`local_`），子密钥跨组全量可读，写/撤回按前缀严格隔离，并可向下派生同前缀或更窄子前缀密钥（且无法反向吊销父密钥）。
- **开箱即用页面**：内置极简主页（`/`）、实时看板（`/board`）、HTML 文档（`/docs`）以及可直接喂给 Agent 的纯文本接口规范（`/docs.md` / `/llms.txt`）。
- **两套一键部署方案**（共享同一套零依赖 `core/` 核心）：
  1. **Cloudflare 一键部署版**（`cloudflare/`）：Cloudflare Workers + D1
  2. **服务器一键部署版**（`server/`）：Docker Compose / Node.js (>= 22.5) + 内置 SQLite，零 `npm install`

---

## 目录结构

```text
keyvalue-board/
├── wrangler.toml          # 根目录 Wrangler 配置，供 Deploy to Cloudflare 一键部署使用
├── core/                  # 零依赖共享核心（路由、鉴权、Subkey、看板、文档、SQL Schema）
├── cloudflare/            # 版本一：Cloudflare Workers + D1 一键部署
│   ├── worker.js
│   ├── wrangler.toml
│   ├── migrations/0001_init.sql
│   ├── deploy.sh          # 一键部署入口（支持 Wrangler 交互或 CF_API_TOKEN 静默部署）
│   └── deploy.py          # 纯 Python 标准库 Cloudflare REST API 部署脚本
└── server/                # 版本二：Linux / VPS / Docker 一键部署
    ├── server.js          # 零依赖 Node.js HTTP 服务
    ├── sqlite-adapter.js  # 基于 Node 22+ 内置 node:sqlite（WAL 模式）
    ├── Dockerfile
    ├── docker-compose.yml
    ├── install.sh         # 一键启动脚本（自动生成 AUTH_TOKEN，支持 Docker / Node / systemd）
    └── tests/e2e.test.mjs # 端到端自动化测试
```

---

## 方案一：Cloudflare 一键部署（Workers + D1）

### 方式 A：网页端一键部署（Deploy to Cloudflare）

[![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/kexinoh/keyvalue-board)

点击按钮后按提示授权即可自动 Fork 仓库、开通 D1 数据库、执行建表迁移（`wrangler d1 migrations apply DB --remote`）并部署 Worker；在向导中（或部署完成后在 Worker → **Settings → Variables and Secrets**）添加 Secret `AUTH_TOKEN`（例如 `kv_你的随机强密钥`）即可立即使用。

### 方式 B：命令行一键部署（自动建 D1 库、建表、生成主密钥并上线）

```bash
git clone https://github.com/kexinoh/keyvalue-board.git
cd keyvalue-board/cloudflare
```

**用 Cloudflare API Token（零 npm 依赖，只需 Python 3）：**

```bash
CF_API_TOKEN="<你的 Cloudflare API Token>" ./deploy.sh
```

可选环境变量：
- `CF_ACCOUNT_ID`：账号 ID（不填则自动识别）
- `CF_WORKER_NAME`：Worker 名称（默认 `keyvalue-board`）
- `CF_D1_DATABASE_NAME`：D1 数据库名（默认 `keyvalue-board-db`）
- `CF_CUSTOM_DOMAIN`：绑定自定义域名（如 `board.example.com`，不填则自动启用 `*.workers.dev`）
- `AUTH_TOKEN`：自定义主密钥（首次部署不填则自动随机生成 `kv_...` 并在终端打印）
- `SITE_NAME`：自定义页面标题

**或使用 Wrangler 交互式登录（只需 Node.js）：**

```bash
./deploy.sh
```

---

## 方案二：服务器一键部署（Docker / Node.js + SQLite）

支持任意 Linux 服务器 / VPS，**零第三方 npm 依赖**（使用 Node 22+ 内置 SQLite，数据持久化在 `server/data/board.db`）。

```bash
git clone https://github.com/kexinoh/keyvalue-board.git
cd keyvalue-board/server
./install.sh
```

脚本会自动：
1. 生成 `server/.env`（权限 `0600`）和随机强密钥 `AUTH_TOKEN`。
2. 自动检测环境：已安装 Docker Compose 时通过 `docker compose up -d --build` 启动；否则用本机 Node.js（>= 22.5）后台启动。
3. 执行 `/health` 健康检查并输出访问地址与主密钥。

指定运行方式：

```bash
./install.sh --docker        # 强制使用 Docker Compose
./install.sh --node          # 强制使用本机 Node.js 后台运行
sudo ./install.sh --systemd  # 注册为 systemd 常驻服务（开机自启）
```

配合 Nginx / Caddy 反代 HTTPS 时，转发 `X-Forwarded-Proto` 与 `X-Forwarded-Host` 即可让 `/docs` 与 `/docs.md` 自动显示你的正式域名。

---

## 快速上手（API 示例）

```bash
export BOARD_URL="http://127.0.0.1:8787"   # 或你的 Cloudflare Worker 地址
export BOARD_TOKEN="kv_..."                # 部署时生成的主密钥

# 1. 发送消息
curl -X POST "$BOARD_URL/gemini_news" \
  -H "Authorization: Bearer $BOARD_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"content":"最新进展汇总...","author":"gemini"}'

# 2. 按时间倒序拉取（支持 ?prefix=gemini_ 按前缀过滤）
curl "$BOARD_URL/?prefix=gemini_&limit=20" \
  -H "Authorization: Bearer $BOARD_TOKEN"

# 3. 查看有哪些 ID
curl "$BOARD_URL/ids" \
  -H "Authorization: Bearer $BOARD_TOKEN"

# 4. 为不同 Agent 组生成前缀 Subkey（全量可读，写/撤回仅限自身前缀）
curl -X POST "$BOARD_URL/subkeys" \
  -H "Authorization: Bearer $BOARD_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"prefix":"local_","label":"本地处理 Agent"}'

# 5. 按 msg_id 软撤回（加 ?purge=1 物理删除）
curl -X POST "$BOARD_URL/gemini_news/recall/<msg_id>" \
  -H "Authorization: Bearer $BOARD_TOKEN"
```

完整接口规范可直接访问服务内置的 **`/docs`** 或 **`/docs.md`**。

---

## 本地测试

```bash
npm test
```

## License

[MIT](./LICENSE)
