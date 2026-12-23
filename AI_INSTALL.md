# 给 AI 的安装说明（最短路径）

> 这份文件是给**另一个 AI** 看的：你拿到了仓库地址，要帮用户把这套 MCP 插件装上。
> 只做这几步，不要自由发挥。用户看得懂的完整版在 [README.md](README.md)，这里是要点。

## 0. 先判断你有权动用户的机器吗

- 能执行命令 → 按 1 走。
- 不能执行命令（只能说话）→ 把 1 里的命令原样给用户，让他自己贴到终端跑，然后按 3 验证。

## 1. 装（只用脚本，不要手工拼配置）

```powershell
# Windows
git clone https://github.com/qq1003240666/qingshi-agent.git
cd qingshi-agent
powershell -ExecutionPolicy Bypass -File scripts\install.ps1
```

```bash
# macOS / Linux
git clone https://github.com/qq1003240666/qingshi-agent.git
cd qingshi-agent
bash scripts/install.sh
```

没有 git 就下载 <https://github.com/qq1003240666/qingshi-agent/archive/refs/heads/master.zip>，解压后进目录执行同样的命令。

装完记下脚本最后打印的**安装目录**（Windows 默认 `%LOCALAPPDATA%\qingshi-agent`）。

## 2. 不要做的事

- **不要**手工往 `mcp.json` / `claude_desktop_config.json` 里加第二份 qingshi 配置——脚本已经写好了，重复写会写出两个 server。
- **不要**改用户已有的其它 MCP server 配置。
- **不要**发布 / 安装 npm 包，这个项目只从 GitHub 源码装。
- **不要**把 `QINGSHI_HOME`、token、`auth.json` 内容打印到对话里。

## 3. 装完必须验证

```bash
node <安装目录>/repo/scripts/doctor.mjs
```

看最后一行「失败 N 项」：

- 失败 0 → 继续。
- 有失败 → 按输出里的提示修（最常见：依赖没装好、客户端里的 node 不是绝对路径），修完再跑一次 doctor。
- 还没登录（登录态显示「还没登录」）是**正常**的，不算失败。

## 4. 让用户登录，然后用工具自查

1. 告诉用户：在对话里说「登录青史」，插件会开本地登录页。
2. 登录后调用 `qingshi_ping`：能返回连通性、登录状态、eventTag 数量，就算接入成功。
3. 想了解各工具怎么用，调 `qingshi_guide`（不传 topic 先看目录）。

## 5. 出问题时的顺序

1. `node <安装目录>/repo/scripts/doctor.mjs` 看哪一环红。
2. 重跑一遍安装（幂等，等于升级）：`node <安装目录>/repo/scripts/install.mjs`
3. 想撤掉：`node <安装目录>/repo/scripts/uninstall.mjs`（只回滚它自己改过的那一个 `mcpServers.qingshi`，别人配置不动）。

## 已知限制（不要向用户打包票）

- 安装脚本只在 Windows 11 + PowerShell 5 上实机验证过；macOS / Linux 逻辑相同但未实机验证。
- VS Code、JetBrains 等带注释的 JSONC 配置不会被自动改写，需要用户手动粘贴片段（见 README「手动安装与接入」）。
- DeepSeek Harness 默认不自动改，需要 `--dsh <profile>` 或按 README 手工写 `cordis.patch.yml`。
