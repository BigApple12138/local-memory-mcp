<div align="center">

<img src="docs/banner.svg" alt="local-memory-mcp banner" width="100%" />

<h3>在多个 AI 编程工具之间切换，从此不再丢失记忆与知识。</h3>

<p>
  <strong>零依赖、本地优先的 SQLite + FTS5（trigram）跨 Agent 统一记忆与可选 Markdown/Obsidian 知识库 MCP 服务。</strong><br/>
  开箱打通 <strong>Claude Code</strong>、<strong>Codex（CLI &amp; 桌面端）</strong>、<strong>Antigravity</strong>、<strong>Qoder</strong>、<strong>DSH</strong>、<strong>WorkBuddy</strong> 与 <strong>Cursor</strong> —— <code>$0</code> 写入成本，闲时 <code>0</code> 上下文膨胀。
</p>

<p>
  <a href="https://github.com/BigApple12138/local-memory-mcp/actions/workflows/ci.yml"><img src="https://github.com/BigApple12138/local-memory-mcp/actions/workflows/ci.yml/badge.svg" alt="CI" /></a>
  <a href="https://www.npmjs.com/package/bitter-memory-mcp"><img src="https://img.shields.io/npm/v/bitter-memory-mcp?style=flat-square&color=cb3837&label=npm" alt="npm 版本" /></a>
  <a href="https://glama.ai/mcp/servers/BigApple12138/local-memory-mcp"><img src="https://glama.ai/mcp/servers/BigApple12138/local-memory-mcp/badges/score.svg" alt="Glama MCP 服务" /></a>
  <a href="https://m8ven.ai/mcp/bigapple12138/local-memory-mcp?s=readme"><img src="https://m8ven.ai/badge/mcp/bigapple12138/local-memory-mcp" alt="M8ven Trust Index" /></a>
  <a href="https://nodejs.org/"><img src="https://img.shields.io/badge/Node.js-%3E%3D22.15-339933?style=flat-square&logo=node.js&logoColor=white" alt="Node.js >= 22.15" /></a>
  <img src="https://img.shields.io/badge/Dependencies-0-10b981?style=flat-square" alt="零依赖" />
  <img src="https://img.shields.io/badge/Agents-7%20Built--in%20%2B%20Markdown%20KB-6366f1?style=flat-square" alt="7大工具+Markdown知识库" />
  <img src="https://img.shields.io/badge/Search-CJK%20%2B%20Latin%20FTS5-0ea5e9?style=flat-square" alt="中英文FTS5" />
  <a href="LICENSE"><img src="https://img.shields.io/badge/License-MIT-f59e0b?style=flat-square" alt="MIT 协议" /></a>
</p>

<p>
  <a href="README.md">English</a> · <strong>简体中文</strong>
</p>

<p>
  <a href="#为什么需要-local-memory-mcp">为什么</a> ·
  <a href="#真实场景一览">实战效果</a> ·
  <a href="#架构设计">架构设计</a> ·
  <a href="#快速开始">快速开始</a> ·
  <a href="#客户端接入">客户端接入</a> ·
  <a href="#mcp-工具清单">工具清单</a> ·
  <a href="#默认安全防线">安全防线</a>
</p>

</div>

---

## 为什么需要 `local-memory-mcp`？

当你同时使用多个 AI 编程工具（比如用 **Claude Code** 做深度重构、**Codex** 跑后台任务、**Cursor / Antigravity / Qoder / DSH / WorkBuddy** 处理日常研发），你的上下文、架构裁决与排查细节会被锁死在各自的孤岛里。

受 [*The Bitter Lesson for Agent Memory*](https://hatchery.build/blog/the-bitter-lesson-for-agent-memory) 启发，`local-memory-mcp` 选择了一条极简、顺应模型进化的路线：

> **不要在写入时花钱让 LLM 把对话有损压缩成黑盒向量或实体图谱；把所有原始会话事件无损存进本机 SQLite + FTS5，把筛选和压缩延迟到查询时，由 Agent 自主精准检索原文。**

| 维度 | 云端向量记忆（Mem0 等） | 开机强注入 / Prompt 堆砌 | **`local-memory-mcp`** |
| :--- | :--- | :--- | :--- |
| **写入费用** | 每轮调用 LLM 抽取事实 | `¥0` | **`¥0`（纯本机 SQLite + FTS5）** |
| **闲时上下文占用** | 每轮盲注 Top-K 噪声 | 固定占用大量窗口 | **数据库 `0 Token` 常驻（按需闭环拉取）** |
| **信息保真度** | 写入期有损压缩，易丢细节 | 截断或遗忘 | **100% 无损原始日志 + 按行穿透笔记** |
| **数据隐私** | 对话与代码片段上传云端 | 本机 | **100% 留在本机 + 入库/读库自动脱敏** |
| **跨工具打通** | 需逐端维护写 Hook | 单工具孤岛 | **直读 7 大 Agent 原生本地日志** |
| **长期演进** | 手工启发式易过时 | 窗口受限 | **模型越强，写 SQL/搜索越准，天然吃红利** |

---

## 真实场景一览

假设你昨天在 **Claude Code** 里修了一个限流令牌桶的边界 Bug，并把幂等设计规范沉淀进了本地 **Markdown 笔记**（或 Obsidian 知识库）；今天切到 **Antigravity**（或 **Qoder / DSH**），直接问：

```text
你：“动网关中间件之前，帮我查一下昨天为什么把突发桶上限调小了，
    另外我知识库里关于幂等性是怎么约定的？”
```

Agent 在后台毫秒级完成精准按需拉取：

```text
1. sessions_search({ query: "突发桶", repo: "payments-api" })
   -> 命中 claude-code:sess-9f2a（第 42 步）返回高信噪比片段与时间
2. sessions_read({ session_uid: "claude-code:sess-9f2a", from_seq: 40, to_seq: 45 })
   -> 拉取昨天一字不差的原始排查结论与报错上下文
3. notes_search({ query: "幂等性", source: "kb-distilled" }) -> note_read(...)
   -> 从你的本地 Markdown 笔记精准读出第 1~45 行原文
```

零复制粘贴、零云端费用、零开场无关噪声。

---

## 架构设计

采用类比计算机存储体系的 **L0 / L1 / L2 三层分层架构**：

```mermaid
flowchart LR
  subgraph Sources["本机数据源（只读采集）"]
    A1["Claude Code<br/>~/.claude/projects/*.jsonl"]
    A2["Codex CLI<br/>~/.codex/sessions/**/*.jsonl"]
    A3["Antigravity<br/>~/.gemini/antigravity/brain/*"]
    A4["Qoder<br/>~/.qoder-cn/projects/*.jsonl"]
    A5["DSH<br/>~/.dsh/sessions/**/*.jsonl.zstd"]
    A6["WorkBuddy<br/>~/.workbuddy/projects/*.jsonl"]
    A7["Cursor（VS Code 存储）<br/>workspaceStorage + globalStorage/state.vscdb"]
    KB["可选本地 Markdown 目录<br/>(docs/、Obsidian、Logseq 等) + 各工具 memory/*.md"]
  end

  subgraph Core["local-memory-mcp（纯 Node 22+，0 第三方依赖）"]
    ING["增量采集器<br/>mtime+size · 多帧 zstd 解码<br/>O(n) 密钥脱敏 · 跨进程互斥锁"]
    DB[("SQLite WAL + FTS5 (trigram)<br/>L1 知识库与会话索引<br/>L2 不可变原始事件日志")]
    MCP["只读 stdio MCP 服务<br/>7 工具 · 流式只读 SQL 沙箱<br/>防符号链接越界 note_read"]
  end

  subgraph Clients["任意 MCP 客户端（+ L0 全局规则）"]
    C["Claude Code · Codex · Antigravity<br/>Qoder · DSH · WorkBuddy · Cursor"]
  end

  A1 & A2 & A3 & A4 & A5 & A6 & A7 & KB --> ING
  ING --> DB
  DB --> MCP
  MCP <-->|"按需精准拉取<br/>(20s TTL 自动增量)"| C
```

- **L0 · 热缓存层（0 跳）**——保留你现有的 `CLAUDE.md`、`GEMINI.md`、`AGENTS.md` 硬规则。
- **L1 · 高气味索引层（1 跳）**——可选本地 Markdown 目录 / Obsidian 知识库（支持自定义目录分区标签）、工具记忆笔记、会话标题与预览。
- **L2 · 不可变事件日志（唯一事实源）**——统一汇聚 7 大 Agent 原始会话的本地 SQLite WAL + `FTS5 trigram` 全文库。

---

## 核心亮点

- **真正零依赖**：只用 **Node.js >= 22.15** 内置的 `node:sqlite`、`FTS5 (trigram)` 与 `zlib.zstdDecompressSync`。无需 `npm install`、无需 Docker、无需 Python 环境或向量数据库。
- **开箱支持 7 大编程 Agent**：
  | 工具 | 默认日志路径 | 格式与附带记忆 |
  | :--- | :--- | :--- |
  | **Claude Code** | `~/.claude/projects/*/*.jsonl` | JSONL + `~/.claude/CLAUDE.md` |
  | **OpenAI Codex（CLI & 桌面端）** | `~/.codex/sessions/**/*.jsonl`（支持 `$CODEX_HOME`） | JSONL（`response_item` / `event_msg`）+ `AGENTS.md` |
  | **Antigravity** | `~/.gemini/antigravity/brain/*/.system_generated/logs/transcript.jsonl` | JSONL（`USER_INPUT` / `PLANNER_RESPONSE`） |
  | **Qoder** | `~/.qoder-cn/projects/*/*.jsonl`、`~/.qoder/projects/*/*.jsonl` | JSONL + `~/.qoder-cn/memory/*.md` |
  | **DSH** | `~/.dsh/sessions/*/*/session.v4.jsonl.zstd` | 多帧拼接 zstd 逐帧无损解码 |
  | **WorkBuddy** | `~/.workbuddy/projects/*/*.jsonl` | JSONL + `~/.workbuddy/memory/*.md` 与 `MEMORY.md` |
  | **Cursor** *（VS Code 存储架构）* | `%APPDATA%\Cursor\User\workspaceStorage\*\state.vscdb`（Win）/ `~/Library/Application Support/Cursor/User/workspaceStorage/*/state.vscdb`（macOS）/ `~/.config/Cursor/User/workspaceStorage/*/state.vscdb`（Linux）及同级 `globalStorage/state.vscdb` | 原生只读 `node:sqlite`（`cursorDiskKV` 的 `composerData:` / `bubbleId:` + 兼容老版 `aiService.prompts`）+ `workspace.json` 项目归属。*说明：面向基于 VS Code 存储的 Cursor 版本（不含 2026-11-30 更名后的 Grok Build 新存储）；未安装 Cursor 的机器跑 `doctor` 会看到一条非致命缺失目录 `warn`，可在 `config.json` 的 `enabledTools` 中剔除 `"cursor"` 关闭提示。* |
- **原生中文 + 英文精准检索**：`>= 3` 字词走 SQLite `FTS5 trigram` 毫秒级倒排索引（免装中文分词器）；`1~2` 字短词（如 `AI`、`DB`、`风控`）由紧凑的 `FTS5` 单字+双字索引直接命中（13 万+ 事件仍毫秒级，无扫描上限）；含标点/符号的短词退回有界大小写不敏感扫描；连字符/路径等特殊字符安全转义不报错。
- **可选融合任意本地 Markdown / Obsidian 知识库**：完全**不依赖 Obsidian**，不配任何外部知识库也能零配置用满跨 Agent 会话记忆与各工具自带记忆文件；需要挂载笔记时，指向任意本地 Markdown 文件夹（项目 `docs/`、普通笔记目录、Typora、Logseq、Notion 导出或 Obsidian 仓库均可）即可，支持按目录前缀自定义 `source` 标签、配置仓库别名映射、自动清理已删文件，并通过 `note_read` 按行穿透长文档原文。
- **近实时、零锁争用**：读查询先走无写锁 `isSyncFresh()` 判定（缓存命中 0 写锁）；超过 20s TTL 时由跨进程互斥锁协调毫秒级增量同步。活跃追加写 JSONL 日志走 O(delta) 字节偏移尾部续读，并以首部 4 KB + 游标前 4 KB 双锚点校验防截断/轮转/边界改写（如需对大文件中间篡改强制全量重建，可执行 `sync --full`）。

---

## 快速开始

### 环境要求
- **Node.js >= 22.15.0**（内置 `node:sqlite` 与 `zlib.zstdDecompressSync`）。

### 1. 一行 `npx` 零克隆启动，或克隆源码跑自测

**方式 A — npm 零克隆即用**（包名 [`bitter-memory-mcp`](https://www.npmjs.com/package/bitter-memory-mcp)，致敬 *The Bitter Lesson for Agent Memory*）：
```bash
npx -y bitter-memory-mcp sync --full
npx -y bitter-memory-mcp status
```

**方式 B — 克隆源码并跑通全隔离自测**：
```bash
git clone https://github.com/BigApple12138/local-memory-mcp.git
cd local-memory-mcp
npm test
```
> [!NOTE]
> `npm test` 在系统临时目录自动生成 7 大 Agent 合成夹具 + 模拟 Markdown/Obsidian 知识库 + 安全回归测试，跑完自动销毁，绝不触碰本机真实数据。

### 2. 生成本机配置（可选）
默认**零配置开箱即用，无需安装 Obsidian**（自动发现本机已安装工具及其自带记忆文件，库文件默认在 `~/.local-memory/memory.db`）。

如果想把数据库放到其他磁盘，或按需挂载任意本地 Markdown 文件夹（如项目 `docs/`、普通笔记、Logseq、Obsidian 仓库等）：
```bash
# 推荐 npx 用户使用（任意工作目录都会自动识别）：
npx -y bitter-memory-mcp init-config
# 编辑 ~/.local-memory/config.json

# 若使用源码克隆（生成在仓库根目录，已 gitignore）：
npm run init-config -- ./config.json
```
> [!TIP]
> 通过 `npx` 运行时，包根目录位于 npm 缓存中，**不会**自动读取当前工作目录下的 `./config.json`（避免误加载不可信仓库配置）。请使用 `~/.local-memory/config.json`，或通过环境变量 `LOCAL_MEMORY_CONFIG=/path/to/config.json` 显式指定。

### 3. 首次全量入库与核验（如使用源码克隆）
```bash
npm run sync:full
npm run status
```

---

## 客户端接入

以下配置默认使用 **`npx -y bitter-memory-mcp`**（零克隆、自动拉取 npm 包；Windows 下如客户端无法直接识别 `npx`，请改用 `"command": "npx.cmd"`）。如果想直接跑本地源码克隆，把 `command` / `args` 换成 `"node"` 和 `["--no-warnings", "/path/to/local-memory-mcp/bin/cli.mjs"]`（Windows 路径用双反斜杠）即可。

> [!IMPORTANT]
> 请务必使用 **`npx -y bitter-memory-mcp`**，**不要**运行 `npx local-memory-mcp` —— npm 上未加作用域的 `local-memory-mcp` 属于另一个无关的第三方包。`package.json` 中的 `local-memory-mcp` 命令别名仅在已本地/全局安装 `bitter-memory-mcp` 后生效。

<details open>
<summary><strong>Claude Code / Qoder / WorkBuddy（JSON <code>mcpServers</code>）</strong></summary>

```json
{
  "mcpServers": {
    "local-memory": {
      "type": "stdio",
      "command": "npx",
      "args": [
        "-y",
        "bitter-memory-mcp"
      ]
    }
  }
}
```

</details>

<details>
<summary><strong>Antigravity（<code>~/.gemini/config/mcp_config.json</code>）</strong></summary>

```json
{
  "mcpServers": {
    "local-memory": {
      "command": "npx",
      "args": [
        "-y",
        "bitter-memory-mcp"
      ]
    }
  }
}
```

</details>

<details>
<summary><strong>OpenAI Codex CLI / 桌面端（<code>~/.codex/config.toml</code>）</strong></summary>

```toml
[mcp_servers.local-memory]
command = "npx"
args = ["-y", "bitter-memory-mcp"]
```

</details>

<details>
<summary><strong>Cursor（<code>~/.cursor/mcp.json</code>）</strong></summary>

```json
{
  "mcpServers": {
    "local-memory": {
      "command": "npx",
      "args": [
        "-y",
        "bitter-memory-mcp"
      ]
    }
  }
}
```

</details>

<details>
<summary><strong>DSH（<code>~/.dsh/profiles/desktop/cordis.patch.yml</code>）</strong></summary>

```yaml
- insert:
    - id: mcp-local-memory
      name: '@deepseek-ai/dsh-mcp-client'
      config:
        serverName: local-memory
        transport: stdio
        command: npx
        args:
          - '-y'
          - 'bitter-memory-mcp'
```

</details>

> [!TIP]
> **让各编程工具遇到问题时“自动先查”（推荐 L0 路由提示）**
>
> 把下面 3 行写进你的全局 `GEMINI.md` / `CLAUDE.md` / `AGENTS.md` / `USER.md`：
> ```markdown
> - 涉及业务概念、项目架构/避坑红线或个人笔记时，先调 `local-memory`（`notes_search` → `note_read`）。
> - 需要接续其他编程工具里的历史工作或查原始报错/裁决时，先调 `local-memory`（`sessions_list` / `sessions_search` → `sessions_read`）。
> - 知识库或历史日志与当前源码冲突时，一律以当前源码和实测为准。
> ```

---

## MCP 工具清单

全部 **7 个工具对源会话日志与 Markdown 文件严格只读**。MCP 的 `annotations.readOnlyHint` 设为 `false`，仅因为查询会按 TTL 懒更新本地 SQLite 索引缓存（绝不修改任何源日志文件或笔记）：

| 工具名 | 职责说明 | 典型跳数 |
| :--- | :--- | :---: |
| `memory_status` | 查看同步状态、数据库与 WAL 体积、各工具与知识库入库统计 | 状态 |
| `sessions_list` | 列出 7 大工具最近会话（支持按 `tool` / `repo` / `since` / `until` / `keyword` 过滤），以 `next_cursor` 游标翻页 | 1 跳 |
| `sessions_search` | 跨工具原始会话全文搜索（`FTS5 trigram` + 1~2 字 bigram 索引，符号短词退回有界扫描），返回片段与 `seq` | 1 跳 |
| `sessions_read` | 按 `session_uid` 与 `from_seq..to_seq` 拉取无损原文窗口（单次上限 200 条） | 2 跳 |
| `notes_search` | 检索已配置的 Markdown/Obsidian 知识库与工具笔记（支持 `source` / `repo`），返回 `note_uid` 与 1 起始的命中行号 `match_line` | 1 跳 |
| `note_read` | 按 `file_path` 与行号范围读取原文（单次上限 500 行，含根目录沙箱） | 2 跳 |
| `sessions_query` | 执行受限流式只读 SQL（`SELECT` / `WITH` / `EXPLAIN` / 白名单只读 `PRAGMA`） | 高阶 |

---

## 配置与 CLI 参考

配置加载优先级：`LOCAL_MEMORY_CONFIG` 环境变量 → `<package-root>/config.json`（已 gitignore；仅适用于源码克隆，`npx` 下**不**读调用者当前目录）→ `~/.local-memory/config.json` → 零配置默认。

<details>
<summary><strong>默认 <code>config.example.json</code>、可选知识库示例与环境变量</strong></summary>

`config.example.json` 中 `knowledgeBases` 默认为 `[]` —— 如果只使用跨 Agent 会话记忆与各工具自带记忆文件，直接留空即可。

```json
{
  "dbPath": "~/.local-memory/memory.db",
  "syncTtlMs": 20000,
  "noteMaxChars": 524288,
  "enabledTools": ["claude-code", "codex", "antigravity", "qoder", "dsh", "workbuddy", "cursor"],
  "toolPaths": {
    "claude-code": { "sessionsDir": "~/.claude/projects" },
    "qoder": { "sessionsDirs": ["~/.qoder-cn/projects", "~/.qoder/projects"] }
  },
  "knownRepos": ["my-backend-service", "my-frontend-app"],
  "repoAliases": {},
  "workspaceRoots": ["~/workspace"],
  "knowledgeBases": [],
  "extraNoteDirs": [],
  "extraNoteFiles": []
}
```

可选：如需挂载普通 Markdown 目录（如 `~/notes` 或项目 `docs/`），或带目录分区的知识库 / Obsidian 仓库，按需填入 `knowledgeBases`：

```json
"knowledgeBases": [
  { "path": "~/notes", "defaultSource": "kb-note" },
  {
    "path": "~/Documents/ObsidianVault",
    "defaultSource": "kb-note",
    "maxChars": 524288,
    "skipDirs": [".git", ".obsidian", ".trash", "node_modules", "__pycache__"],
    "skipFilenameContains": ["template"],
    "rules": [
      { "prefix": "02_Distilled/", "source": "kb-distilled" },
      { "prefix": "05_Projects/", "source": "kb-repo-wiki" }
    ]
  }
]
```

**环境变量覆盖：**
- `LOCAL_MEMORY_CONFIG`：指定 `config.json` 路径
- `LOCAL_MEMORY_DB_PATH`：覆盖 SQLite 数据库路径
- `LOCAL_MEMORY_SYNC_TTL_MS`：自动增量刷新 TTL（默认 `20000` 毫秒）
- `CODEX_HOME`：Codex 主目录（含 `sessions/` 与 `AGENTS.md`，可选）
- `LOCAL_MEMORY_DEBUG=1`：向 `stderr` 输出同步诊断告警
- `LOCAL_MEMORY_STRICT_REPO=1`：可选开启多项目硬隔离模式（默认关闭；强制要求 `repo` 或 `LOCAL_MEMORY_DEFAULT_REPO`，拦截跨项目读取除非显式传 `cross_repo: true`，且默认禁用 `sessions_query`）
- `LOCAL_MEMORY_DEFAULT_REPO`：严格模式下把当前 MCP 实例钉死在指定项目（自动按 `repoAliases` 归一化；也可在 `config.json` 中配置 `defaultRepo`）。配置后除非显式传 `cross_repo: true`，否则拒绝用 `repo` 参数切到其他项目
- `LOCAL_MEMORY_ALLOW_QUERY_IN_STRICT_REPO=1`：严格隔离模式下显式放行 `sessions_query`（默认关闭）

**CLI 命令：**
```bash
npx -y bitter-memory-mcp                  # 启动 stdio MCP 服务（或：node --no-warnings bin/cli.mjs）
npx -y bitter-memory-mcp sync             # 增量同步
npx -y bitter-memory-mcp sync --full      # 全量重建并清理已删文件
npx -y bitter-memory-mcp status           # 查看库状态 JSON
npx -y bitter-memory-mcp doctor           # 只读体检：运行时、配置、数据库、各工具与知识库路径（有失败项时退出码 1）
npx -y bitter-memory-mcp init-config      # 生成 ~/.local-memory/config.json
npx -y bitter-memory-mcp --version        # 查看版本
npx -y bitter-memory-mcp --help           # 查看帮助
```

</details>

---

## 默认安全防线

| 风险面 | 内置防护机制 |
| :--- | :--- |
| **SQL 注入与写绕过** | 独立 `{ readOnly: true }` 句柄 + `PRAGMA query_only = ON` + 剥离注释与字符串字面量后的校验器（拦截多语句、DML/DDL、`PRAGMA` 写参、`load_extension` 与 `randomblob`/`zeroblob`） |
| **大查询撑爆内存** | `stmt.iterate()` 流式拉取 + 硬性 `max_rows <= 200` 与 `24 KB` 输出上限（单行超长同样安全截断） |
| **任意文件读取 / 符号链接逃逸** | `note_read` 强制 `lstat` 拒绝符号链接 + `realpath` 根目录白名单校验 + 入库与读库双侧 `4 MB` 上限 |
| **敏感凭据泄露** | 严格 `O(n)` 线性私钥扫描器（杜绝 ReDoS）+ API Key / JWT / Bearer & Basic / URL 凭据 / 中英文 `密码：` `密钥＝` 自动脱敏 |
| **多端并发写锁争用** | SQLite WAL + `busy_timeout = 8000` + 无写锁 TTL 快路径 + 带身份令牌的跨进程 `.sync.lock` + 目录瞬态故障防误删 |

---

## 路线图

- [x] 超大活跃会话文件按字节偏移尾部增量续读（`v0.4.0`）
- [ ] 按需扩展更多 Agent/编辑器适配器（随编程工具格局变化）
- [ ] 支持 MCP `resources` 暴露常驻 L1 知识库索引
- [x] 提供 npm 包 `bitter-memory-mcp`，支持一行 `npx -y bitter-memory-mcp` 零克隆启动（`v0.4.1`）
- [x] 收录至官方 MCP Registry：`io.github.BigApple12138/local-memory-mcp`（`v0.4.2`）
- [x] 1~2 字短词检索改为紧凑 FTS5 单字+双字索引（`v0.5.0`）
- [x] `sessions_list` 游标分页 + `notes_search` 返回 `note_uid` / `match_line` 引用定位（`v0.5.0`）
- [x] `doctor` CLI 体检命令（`v0.5.0`）
- [x] 可选严格仓库隔离模式：`defaultRepo` 钉死 + `cross_repo` 显式放行（`v0.6.0`）
- [x] Cursor（VS Code 存储）适配器，真实 `cursorDiskKV`/`bubbleId` 解析（`v0.6.0`）
- [x] 适配器模块化（`src/adapters/*`）、原生 `node:test` 测试、Cursor WAL 同步与时间排序、Node 22/24 CI 与开源治理文档（`v0.7.0`）

<details>
<summary><strong>在 MCP 目录查看与试用（Glama / M8ven / mcpservers.org）</strong></summary>

可在 [Glama（`BigApple12138/local-memory-mcp`）](https://glama.ai/mcp/servers/BigApple12138/local-memory-mcp) 浏览工具定义与质量评分，或通过 [MCP Inspector](https://glama.ai/mcp/inspector) 在线试用。

可在 [M8ven Trust Index（`local-memory-mcp`）](https://m8ven.ai/mcp/bigapple12138/local-memory-mcp) 查看独立代码安全评级。

可在 [mcpservers.org（`local-memory-mcp`）](https://mcpservers.org/servers/bigapple12138/local-memory-mcp) 查看快速上手卡片。

已发布至 [官方 MCP Registry](https://registry.modelcontextprotocol.io)，名称 `io.github.BigApple12138/local-memory-mcp`。

</details>

---

## 贡献与协议

欢迎提 Issue、补充新 Agent 日志解析器或提交 PR，提交前请确保 `npm test` 全绿。

基于 [MIT 协议](LICENSE) 开源。如果它帮你省下了在多个 AI 工具之间反复解释上下文的时间，欢迎点一颗 ⭐ 支持！
