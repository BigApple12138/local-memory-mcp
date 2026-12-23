# local-memory-mcp

**零依赖、本地优先的跨 AI 编程工具统一记忆与 Obsidian/Markdown 知识库 MCP 服务。**

[English](README.md) · [简体中文](README.zh-CN.md)

[![Node.js >= 22.15](https://img.shields.io/badge/node-%3E%3D22.15-339933.svg)](https://nodejs.org/)
[![Zero Dependencies](https://img.shields.io/badge/dependencies-0-brightgreen.svg)](#核心特性)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)

受 [*The Bitter Lesson for Agent Memory*](https://hatchery.build/blog/the-bitter-lesson-for-agent-memory) 启发：与其在写入时花大量 Token 让模型把对话有损压缩成黑盒向量或知识图谱，不如**把所有工具的原始会话事件无损存进本机 SQLite + FTS5 日志库，把压缩与筛选延迟到查询时，由 Agent 自主检索原文**。

---

## 三层架构（L0 / L1 / L2）

```text
+-----------------------------------------------------------------------+
|  你的多端 AI 编程工具（Claude Code / Codex / Antigravity / Qoder /     |
|  DSH / WorkBuddy）—— 任意支持 stdio MCP 的客户端                       |
+-----------------------------------+-----------------------------------+
                                    | stdio JSON-RPC 2.0（7 个只读工具）
                                    v
+-----------------------------------------------------------------------+
|  local-memory-mcp（纯 Node.js >= 22.15，0 第三方 npm 依赖）            |
|  - 查询期自动增量同步（20s TTL，跨进程锁互斥，缓存命中 0 写锁）        |
|  - 中英文全文检索（FTS5 trigram + <3 字自动回退精确扫描）              |
|  - 入库前与 note_read 出库前自动密钥/口令脱敏                          |
+-------------------+-----------------------------------+---------------+
                    |                                   |
                    v                                   v
   +--------------------------------+   +-------------------------------+
   | L1 · 高信息气味索引层          |   | L2 · 不可变原始事件日志       |
   | - Obsidian / Markdown 知识库   |   | - Claude Code (.jsonl)        |
   | - 各工具 memory/*.md 笔记      |   | - Codex CLI (.jsonl)          |
   | - 会话标题、仓库归类与摘要预览 |   | - Antigravity (transcript)    |
   | - note_read 按行穿透无损原文   |   | - Qoder (.jsonl)              |
   +--------------------------------+   | - DSH（多帧拼接 .zstd 解码）  |
                                        | - WorkBuddy (.jsonl)          |
                                        +-------------------------------+
```

> **L0（热缓存层）**继续留在你现有的全局规则文件（`CLAUDE.md` / `GEMINI.md` / `AGENTS.md`）里；`local-memory-mcp` 负责把所有工具打通成统一的 **L1 + L2 本地共享底座**。

---

## 核心特性

- **零外部依赖、零写入费用**：仅依赖 Node.js 22+ 内置 `node:sqlite`、`FTS5 (trigram)` 与 `zlib.zstdDecompressSync`。无需 Docker、无需 Python 环境、无需向量数据库或云端 API Key，隐私数据 100% 留在本机。
- **开箱支持 6 大编程 Agent**：
  | 工具 | 默认日志扫描路径 | 格式 |
  |---|---|---|
  | **Claude Code** | `~/.claude/projects/*/*.jsonl` | JSONL（含 `~/.claude/CLAUDE.md`） |
  | **OpenAI Codex CLI** | `~/.codex/sessions/**/*.jsonl` | JSONL（含 `~/.codex/AGENTS.md`） |
  | **Antigravity** | `~/.gemini/antigravity/brain/*/.system_generated/logs/transcript.jsonl` | JSONL |
  | **Qoder** | `~/.qoder-cn/projects/*/*.jsonl`、`~/.qoder/projects/*/*.jsonl` | JSONL（含 `memory/*.md`） |
  | **DSH** | `~/.dsh/sessions/*/*/session.v4.jsonl.zstd` | 多帧拼接 zstd 逐帧解码 |
  | **WorkBuddy** | `~/.workbuddy/projects/*/*.jsonl` | JSONL（含 `memory/*.md`、`MEMORY.md`） |
- **无缝融合 Obsidian / Markdown 个人知识库**：支持挂载多个知识库，按目录前缀自定义分区标签（如 `kb-distilled`、`kb-repo-wiki`），支持仓库别名映射、已删文件自动回收，并用 `note_read` 按行号穿透读取长文档原文。
- **中文友好检索**：`>= 3` 字词走 SQLite `FTS5 trigram` 毫秒级倒排索引（免装中文分词插件），`< 3` 字短词（如 `风控`、`AI`）自动回退精确扫描，连字符/路径等特殊字符安全转义不报错。
- **生产级只读安全防线**：
  - 独立只读数据库连接（`readOnly: true` + `PRAGMA query_only = ON`），`sessions_query` 拦截多语句、DDL/DML、`PRAGMA` 写参、`load_extension`，同时放行 `replace(...)` 等合法函数，并用 `stmt.iterate()` 流式截断防全表 OOM。
  - `note_read` 强制 `lstat` 拒绝符号链接 + `realpath` 白名单根目录校验 + 4MB 文件上限。
  - 自动脱敏私钥（带 ReDoS 边界）、API Key、JWT、Bearer/Basic、含 `@` 的数据库 URL 凭据及中英文 `密码：` / `密钥＝` 等字段。

---

## 快速开始

### 环境要求
- **Node.js >= 22.15.0**（内置 `node:sqlite` 与 `zlib.zstdDecompressSync`）。

### 1. 克隆并跑通隔离自测
```bash
git clone https://github.com/BigApple12138/local-memory-mcp.git
cd local-memory-mcp
npm test
```
`npm test` 会在系统临时目录生成 6 大 Agent 合成样本与模拟知识库，跑完自动清理，不触碰本机真实数据。

### 2. 生成本机配置（可选）
零配置即可直接运行（自动发现本机已安装工具，默认落库到 `~/.local-memory/memory.db`）。如需把数据库放到其他磁盘（如 D 盘）或挂载 Obsidian 知识库：
```bash
npm run init-config -- ./config.json
# 编辑 ./config.json（已在 .gitignore 中忽略，不会误提交）
```

### 3. 首次全量同步与查看状态
```bash
npm run sync:full
npm run status
```

---

## 配置说明（`config.json`）

配置加载优先级：
1. 环境变量 `LOCAL_MEMORY_CONFIG`
2. 项目根目录 `./config.json`（已 gitignore）
3. `~/.local-memory/config.json`
4. 内置零配置默认值

完整示例见 [`config.example.json`](config.example.json)（可通过 `toolPaths` 自定义各工具的 `sessionsDir` / `sessionsDirs` / `noteDirs` / `noteFiles`）；另支持以下环境变量覆盖：
- `LOCAL_MEMORY_CONFIG`：指定配置文件路径
- `LOCAL_MEMORY_DB_PATH`：覆盖 SQLite 数据库文件路径
- `LOCAL_MEMORY_SYNC_TTL_MS`：查询期自动增量刷新间隔（默认 `20000` 毫秒）
- `LOCAL_MEMORY_DEBUG=1`：向 `stderr` 输出同步诊断告警

---

## 各客户端 MCP 接入示例

将下面路径替换为你的实际目录（Windows 请使用双反斜杠，如 `D:\\path\\to\\local-memory-mcp\\bin\\cli.mjs`）。

### Claude Code / Antigravity / Qoder / WorkBuddy

```json
{
  "mcpServers": {
    "local-memory": {
      "type": "stdio",
      "command": "node",
      "args": [
        "--no-warnings",
        "/path/to/local-memory-mcp/bin/cli.mjs"
      ]
    }
  }
}
```

> 注：Antigravity（`~/.gemini/config/mcp_config.json`）可省略 `"type": "stdio"`。

### DSH（`cordis.patch.yml`）

```yaml
- insert:
    - id: mcp-local-memory
      name: '@deepseek-ai/dsh-mcp-client'
      config:
        serverName: local-memory
        transport: stdio
        command: node
        args:
          - '--no-warnings'
          - '/path/to/local-memory-mcp/bin/cli.mjs'
```

### 让 Agent 主动“自动查”（推荐 L0 规则）

在你的全局规则文件（`GEMINI.md` / `CLAUDE.md` / `AGENTS.md` / `USER.md`）里加上两行：

> 遇到业务概念、项目架构/避坑红线或历史总结时，先调 `local-memory` 的 `notes_search` + `note_read` 查个人知识库；需要接续其他工具里的历史工作或查原始裁决时，先调 `sessions_list` / `sessions_search` + `sessions_read`。文档与当前源码冲突时，一律以源码与实测为准。

---

## 暴露的 7 个只读 MCP 工具

| 工具名 | 用途 |
|---|---|
| `memory_status` | 查看同步状态、数据库与 WAL 体积、各工具与知识库入库统计 |
| `sessions_list` | 列出最近会话（支持按 `tool` / `repo` / `since` / `until` / `keyword` 过滤） |
| `sessions_search` | 跨工具原始会话全文检索（`FTS5 trigram` + 短词自动回退） |
| `sessions_read` | 按 `session_uid` 与 `from_seq..to_seq` 拉取无损原文窗口 |
| `notes_search` | 检索已配置的 Obsidian/Markdown 知识库与各工具记忆笔记 |
| `note_read` | 按 `file_path` 与行号范围穿透读取知识库原文（含根目录与符号链接沙箱） |
| `sessions_query` | 执行受限流式只读 SQL（`SELECT` / `WITH` / `EXPLAIN` / 白名单只读 `PRAGMA`） |

---

## 常用命令

```bash
node --no-warnings bin/cli.mjs                  # 启动 stdio MCP 服务
node --no-warnings bin/cli.mjs sync             # 增量同步
node --no-warnings bin/cli.mjs sync --full      # 全量重建并清理过期记录
node --no-warnings bin/cli.mjs status           # 查看库状态 JSON
node --no-warnings bin/cli.mjs init-config      # 生成 ~/.local-memory/config.json 模板
node --no-warnings bin/cli.mjs --version        # 查看版本号
node --no-warnings bin/cli.mjs --help           # 查看 CLI 帮助
npm test                                        # 运行全隔离 6-Agent + 安全防线自测
```

---

## 开源协议

[MIT](LICENSE)
