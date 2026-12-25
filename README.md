# 青史 AI Agent（MCP 插件）

> **让你的 AI 工具懂你，知道你的故事。**

青史 AI Agent 是一个 MCP 插件。接入 Trae、Cursor、Claude Desktop、WorkBuddy、DeepSeek Harness
等支持 MCP 的 AI 工具后，你的 AI 不再是一个不认识你的通用助手——它知道你是谁、经历过什么，
能帮你查族谱、记生涯、整理老照片，也能在你聊天时听懂「二立」「大号」这些称呼指的是谁。

- 与 **「青史永存」小程序** 配套使用，读写同一个青史账号
- 一套代码，多客户端：Trae / Cursor / Claude Desktop / WorkBuddy / DeepSeek Harness
- 纯 MCP 层：只做参数转译、鉴权和格式化，业务全部调用青史官方后端接口
- **当前稳定版本：0.32.0**（以 `package.json` 为准；装好后可以调 `qingshi_ping` 看实际运行的版本号）

---

## 一、数据从哪里来

插件本身**不保存业务数据**，它只是你的 AI 和青史之间的桥：

| 数据 | 来源 |
|---|---|
| 生涯、族谱、组织、好友、消息、胶囊 | 你在「青史永存」小程序或 [qingshi.iyouwc.cn](https://qingshi.iyouwc.cn/) 里已有的内容 |
| 老照片与拍摄信息 | 电脑上的照片目录，或手机拍好上传的照片 |
| 写入结果 | 确认后写回同一个青史账号，小程序里随时查看 |

使用前需要：**先在青史注册账号**，然后在插件里登录授权。插件只能读写你账号里有权限访问的数据。

> 关心隐私的话先看 [PRIVACY.md](PRIVACY.md)：本机存了什么、哪些数据会出去、怎么清理。
> 想知道「AI 该怎么用这些工具」看 [AGENT_GUIDE.md](AGENT_GUIDE.md)：场景化调用流程、称呼解析、权限与确认规则。AI 也可以在对话里调 `qingshi_guide` 现读。
> **让别人（或别的 AI）帮你装**：把仓库地址和 [AI_INSTALL.md](AI_INSTALL.md) 给它，那是给 AI 看的十行版部署说明。

## 二、官网与愿景

官网：[**www.iyouwc.cn**](https://www.iyouwc.cn)

青史是一个「个人史档案馆」，想做的事很简单：

> 把一生，写成可以传下去的书。
>
> 硬盘会坏，平台会关停，记忆会断层。我们想给普通人的一生，找一个能放五十年的地方。
>
> 我们希望通过记录这一代人的真实故事，把它们变成属于我们这个时代的历史，
> 为后代留下一份宝贵的数据资产——让普通人的人生，也能被看见、被记住、被传下去。

三大支柱：**生涯**（事件时间轴）、**传承 · 族谱**（家人关系）、**AI · 青灵**（记录与查找）。
这个插件，就是把「生涯」「族谱」「消息」「好友」等能力开放给你的 AI 工具。

## 三、它能做什么

| 你说 | 它做 |
|---|---|
| 我是谁？我爸是谁？ | 查登录状态、族谱关系、家人资料 |
| 看看我 2020 年都经历了什么 | 按年份 / 关键词 / 标签查生涯时间线 |
| 帮我记一条：2021 年 10 月去爬泰山 | 确认内容后写入生涯事件 |
| 二立最近在忙什么？ | 把「二立」解析成好友，按需拉取 TA 的默认生涯再回答 |
| 大号在哪里上学的？ | 按备注「大号」找到人，查学习类事件后回答 |
| 把这条经历也邀请大号一起记录 | 解析好友 → 发出共同经历邀请，对方同意后事件进入 TA 的生涯 |
| 把「D:\照片\2025春节」这些照片记到我爸的生涯 | 读 EXIF → 聚类 → 查同期事件 → 预览页确认 → 写入 |
| 给十年后的女儿写一颗时光胶囊 | 确认标题、正文、接收人、解锁日期后封存 |
| 我有什么要审批的？ | 查消息、标出待我审批的条目，确认后代为同意 / 拒绝 |

能力分组：

- **懂你**：昵称、家谱关系、可代管的人，不再把你当陌生人
- **查 / 记生涯**：个人与组织的时间线、单条详情、新增与编辑
- **整理老照片**：只信 EXIF 拍摄时间，48 小时聚类，自动识别阶段事件，可追加到已有事件
- **本地预览确认**：每条事件带 `#编号`，缩略图 / 列表两种视图，标签可直接改
- **族谱与组织**：查关系、加成员、邀请二维码（按青史审批规则）
- **消息与审批**：7 种审批 + 12 种系统通知，查未读、看详情、逐条审批
- **好友与找人**：单向关注（收藏）、按昵称 / 备注 / 手机号 / UID 解析称呼，判断能否看默认生涯
- **共同经历**：记录事件后可邀请好友、家人或虚拟用户，对方（或其管理者）同意后，同一个事件进入对方的生涯时间轴
- **时光胶囊**：写给未来或家人，解锁前正文和媒体对所有人都不可见
- **分享与互动**：把若干事件打包成分享、设默认分享、评论 / 点赞、单条事件隐私设置

## 四、快速开始

### 1. 准备

- 一个青史账号（小程序或 [官网](https://www.iyouwc.cn) 注册）
- Node.js **>= 22.4**（DSH 自身可能要求更高版本，以 DSH 安装提示为准；Windows 上缺 Node 时安装脚本会用 winget 帮你装）
- 一个支持 MCP 的 AI 客户端
- git（可选）：有 git 才能增量更新，没有的话脚本会自动改用 zip 下载

### 2. 安装（推荐：一条命令）

**Windows（PowerShell）**

```powershell
git clone https://github.com/qq1003240666/qingshi-agent.git
cd qingshi-agent
powershell -ExecutionPolicy Bypass -File scripts\install.ps1
```

没有 git 就下载 [master.zip](https://github.com/qq1003240666/qingshi-agent/archive/refs/heads/master.zip)，解压后进那个目录执行同样的命令。

**macOS / Linux**

```bash
git clone https://github.com/qq1003240666/qingshi-agent.git
cd qingshi-agent
bash scripts/install.sh
```

脚本会一条条打印它做了什么：

1. 检查 Node（>= 22.4）；Windows 上缺失就用 winget 装 LTS
2. 把代码放到系统标准目录（Windows `%LOCALAPPDATA%\qingshi-agent`、macOS `~/Library/Application Support/qingshi-agent`、Linux `~/.local/share/qingshi-agent`）；目录已存在就 `git pull --ff-only` 更新
3. `npm install --omit=dev`
4. 探测已经装了的客户端（Trae / Trae CN / Cursor / Claude Desktop / WorkBuddy），**只改 `mcpServers.qingshi` 这一个键**，改前先备份成 `mcp.json.bak-<时间戳>`
5. 写安装清单 `<安装目录>/install.json`：记下改过哪些文件、原来的值是什么（卸载靠它精确回滚）
6. 跑一遍自检，把还不通的环指出来

重复执行就是升级，不会重复加配置。

常用参数：

| 参数 | 作用 |
|---|---|
| `--dir <路径>` | 换安装目录 |
| `--home <路径>` | 把凭证目录写进客户端配置（不写就用默认 `~/qingshi-plugin`） |
| `--client trae-cn,workbuddy` | 只接这几个客户端 |
| `--no-clients` | 只装代码，不碰任何客户端配置 |
| `--version <tag>` | 切到指定 tag / 分支 |
| `--dsh <profile>` | 顺便把插件装进 DSH 的某个 profile（需要本机已有 DSH） |
| `--dry-run` | 只打印计划，不改任何文件 |
| `--skip-deps` | 跳过 npm install |

装完之后的维护命令：

```bash
node <安装目录>/repo/scripts/doctor.mjs      # 自检：Node / 依赖 / 网络 / 握手 / 登录态 / 客户端配置
node <安装目录>/repo/scripts/install.mjs     # 升级（重跑安装）
node <安装目录>/repo/scripts/uninstall.mjs   # 卸载（--purge 连代码一起删，--purge-credentials 再删登录凭证）
```

卸载是**按清单精确回滚**：只处理安装时改过的那个 `mcpServers.qingshi`，其它 server 一个字都不动。
如果那份配置在安装之后被你手改过，卸载会跳过并告诉你（确要覆盖加 `--force`）。
跳过的配置还能指向这个代码目录，所以 `--purge` 会**拒绝删除代码目录**，避免客户端里多一个永远启动不了的服务；
确实要连代码一起删，加 `--force`。

### 3. 手动安装与接入（不想用脚本时）

当前**不发布 npm 包**，直接克隆仓库：

```bash
git clone https://github.com/qq1003240666/qingshi-agent.git
cd qingshi-agent
npm install
```

下面所有 `<项目绝对路径>` 都指这个克隆目录。

**Trae / Cursor（`mcp.json`）**

```json
{
  "mcpServers": {
    "qingshi": {
      "command": "node",
      "args": ["<项目绝对路径>/server.mjs"]
    }
  }
}
```

**Claude Desktop（`claude_desktop_config.json`）**

```json
{
  "mcpServers": {
    "qingshi": {
      "command": "node",
      "args": ["<项目绝对路径>/server.mjs"],
      "env": { "QINGSHI_HOME": "<自定义凭证目录，可省略>" }
    }
  }
}
```

**WorkBuddy（`~/.workbuddy/mcp.json` 或项目 `.workbuddy/mcp.json`）**

```json
{
  "mcpServers": {
    "qingshi": {
      "type": "stdio",
      "command": "node",
      "args": ["<项目绝对路径>/server.mjs"],
      "env": { "QINGSHI_HOME": "<自定义凭证目录，可省略>" }
    }
  }
}
```

保存后到「设置 → 插件 → MCP 服务器」确认状态变绿。

> 手动写配置时，`command` 建议填 **node 的绝对路径**（安装脚本写的就是绝对路径）。
> 带图形界面的客户端启动子进程时不一定继承你终端里的 PATH，只写 `node` 会出现
> `spawn node ENOENT`。查路径：Windows `where node`，macOS / Linux `which node`。

**DeepSeek Harness（DSH）**

当前没有 npm 包，直接从 GitHub 源码安装：

```bash
npx -y @deepseek-ai/dsh plugin --profile web add git+https://github.com/qq1003240666/qingshi-agent.git
```

安装后 DSH 会读取包内的 `cordis.patch.yml`，自动插入 MCP 客户端，工具名变成 `mcp__qingshi__*`。
`cordis.patch.yml` 会以当前 DSH profile 目录为 `cwd`，直接运行 profile 内安装的 `server.mjs`，所以不需要 npm 发布。
如果 profile 里缺少官方客户端插件，先补装 `@deepseek-ai/dsh-mcp-client`。

也可以使用本地克隆安装：

```bash
npx -y @deepseek-ai/dsh plugin --profile web add "<项目绝对路径>"
```

如果自动 patch 没有生效，可手动写 `~/.dsh/profiles/web/cordis.patch.yml`：

```yaml
- insert:
    - id: qingshi
      name: '@deepseek-ai/dsh-mcp-client'
      config:
        serverName: qingshi
        transport: stdio
        command: node
        args: ['<项目绝对路径>/server.mjs']
        toolCallTimeoutMs: 300000
```

验证：`npx -y @deepseek-ai/dsh --profile web --dump-config`。

DSH 注意：DSH 自身有 Node 版本要求（以 `dsh --version` 或安装提示为准）；本插件要求 Node **>= 22.4**。
它会过滤掉环境里像凭证的变量和所有 `DSH_*` 变量，自定义 `QINGSHI_HOME` 要写在 `config.env` 里。

**环境变量（都可省略）**

| 变量 | 默认值 | 说明 |
|---|---|---|
| `QINGSHI_HOME` | `~/qingshi-plugin` | 凭证与本地数据目录 |
| `QINGSHI_API_BASE` | `https://api.iyouwc.cn` | 青史后端地址 |
| `QINGSHI_H5_BASE` | `https://qingshi.iyouwc.cn` | H5 地址（打开事件详情用） |
| `QINGSHI_REVERSE_GEOCODE_ENABLE` | `0` | 设为 `1` 才调用 BigDataCloud 把照片坐标反查成地名 |

### 已知限制

- **客户端自动配置的范围**：脚本只写 Trae / Trae CN / Cursor / Claude Desktop / WorkBuddy 的 `mcp.json`。
  VS Code、JetBrains 等用 JSONC（带注释）的配置文件**不会被自动改写**——注释一进去就没了，
  请按上面「手动安装与接入」自己粘贴片段。
- **不一致的配置不会被强改**：配置文件如果本身不是合法 JSON（有语法错误、带注释），脚本会跳过并提示，
  不会去猜你的意思。
- **DSH 默认不自动改**：DSH 的 profile 由 DSH 自己管理，脚本默认只打印命令；确认要自动装才加 `--dsh <profile>`。
- **npm registry 不通时**：`npm install` 会失败（脚本会提示换镜像 `npm config set registry https://registry.npmmirror.com`）。
  已经装好的插件不受影响。
- **没有 npm 包**：当前只支持从 GitHub 源码安装 / 更新，不发布 npm 包。

### 4. 登录青史

在对话里说「登录青史」，或让 AI 调用 `qingshi_login`：

1. 插件在 `127.0.0.1` 启动本地登录页并自动打开浏览器
2. 任选一种方式登录：
   - **手机号登录**：输入手机号 + 短信验证码
   - **扫码登录**：微信扫页面上的小程序码，在小程序「青史永存」里确认（二维码 60 秒有效，可刷新）
3. 凭证自动保存到 `QINGSHI_HOME/auth.json`

token 仍有效时会提示「无需重复登录」。

### 5. 验证

说一句「我是谁？」或「查一下我的生涯」，能返回你的资料或事件列表，就说明接入成功。

## 五、使用场景

### 场景一：聊天里提到一个名字或备注

这是最常用的场景。你不需要说「帮我查某人的 uid」，直接像平时聊天一样提名字就行。

```text
你：大号在哪里上学的？
AI：识别「大号」是一个人的备注
    → qingshi_friend_list(keyword="大号")        ← 备注也能匹配
    → 命中「二立（备注：大号）」，拿到 uid
    → 判断需要具体经历 → qingshi_career_list(targetUid=..., eventTag="study")
    → 回答：北大青鸟（2014-09 起的阶段事件）
```

AI 会自己判断「要不要拉数据」：

| 你的话 | 判断 | 行为 |
|---|---|---|
| 大号最近在忙什么？ | 提到人 + 问近况 | 解析称呼 → 拉近期生涯 → 回答 |
| 大号在哪里上学的？ | 提到人 + 问具体经历 | 解析称呼 → 查学习类事件 |
| 大号这个人挺有意思 | 只是叙述 | 不拉任何个人数据 |
| 二立和大号是什么关系？ | 需要关系信息 | 解析双方 → 查族谱 / 好友关系 |

解析顺序：**好友昵称 / 备注 → 家人 / 可管理 → 手机号 / UID 精确搜索**。
重名或备注重复时，AI 会列出候选让你选，不默认猜一个。
好友只能看到对方「默认分享」内的事件，回答时会说明数据范围。

### 场景二：整理一批老照片

```text
你：把「D:\照片\2025春节」这些照片记录到我爸的生涯
AI：找到爸爸 → 复制照片到临时区 → 读 EXIF → 查同期已有事件
    → 48 小时聚类 → 打开预览页 → 你确认 → 上传写入
```

```text
qingshi_import_local_start         选择电脑目录（只复制，不动原文件）
  或 qingshi_import_phone_start    生成手机上传二维码
qingshi_import_tools_check/optimize  可选无损压缩
qingshi_import_places              GPS 反查中文地名（默认关闭，需设置 QINGSHI_REVERSE_GEOCODE_ENABLE=1）
qingshi_import_existing_events     查同期事件，决定新建还是追加
qingshi_import_classify            提交分组计划
        ↓
预览页确认（#编号 / 缩略图 / 列表 / 标签下拉）
        ↓
qingshi_import_commit              上传并写入（需确认）
```

时间规则：只信 **EXIF 拍摄时间**；按 **48 小时** 聚类；无 EXIF 的照片单独列出让你确认日期；
跨多天自动标为「阶段事件」。**文件名、文件创建/修改时间都不会被当成拍摄时间**，也不会被写进图片。
HEIC / HEIF 会自动转成 JPG 副本再导入（Windows 需装「HEIF 图像扩展」，macOS 自带）；转换只做格式，不改 EXIF、不改文件时间——
拍摄时间直接读 **HEIC 原图容器里的 EXIF**，不依赖解码器是否保留；只有容器里确实没有 EXIF 时才标「时间待确认」。
转换不了的会跳过并说明原因。

### 场景三：写一颗时光胶囊

```text
你：给十年后的女儿写一颗胶囊，告诉她我现在为什么做青史
AI：整理标题 / 正文 / 接收人 / 解锁日期 → 复述给你确认
    → qingshi_time_capsule_create(confirm=true)
    → 返回解锁时间和胶囊编号
```

规则：解锁前正文和媒体**对所有人都不可见**（发送人也不行）；创建后不能修改，只能删除重建；
删除仅发送人可做，会清理媒体并释放空间。

### 场景四：查看并处理消息审批

```text
你：我有什么要审批的？
AI：qingshi_message_unread_count → qingshi_message_list(unreadOnly=true)
    → 标出「待我审批」的消息
    → 打开详情：谁发起的、涉及谁、同意后会发生什么
    → 你确认后 qingshi_message_approve(confirm=true)
```

审批会真实改变族谱 / 组织 / 生涯关系，没有撤回；AI 会逐条确认，不做批量同意。
系统通知只能看，不能审批。

### 场景五：记一条生涯

```text
你：帮我记一条：2021 年 10 月去爬泰山
AI：确认内容后 → qingshi_event_add(title="五岳-泰山", eventTag="travel", startDate="2021-10-22")
```

**记完想把同行的人也拉进来**

```text
你：把这条也邀请大号一起记录，他当时也在
AI：qingshi_friend_list(keyword="大号") 解析成 uid
    → 确认 event_id
    → 复述「事件 + 被邀请人 + 会发审批消息」给你确认
    → qingshi_event_invite(eventId, targetUids=[...], confirm=true)
    → 对方（或其管理者）同意后，事件进入 TA 的生涯时间轴
```

注意：邀请不能撤回；审批人是被邀请人本人或其管理者；对方拒绝后可以重新邀请。

**虚拟用户之间的共同经历**（历史人物档案这类场景）

```text
你：「司马谈卒于前 110 年」这条已经记在司马谈名下，也给司马迁的生涯挂一份，他们是父子
AI：qingshi_manageable_list 解析「司马迁」→ 拿到虚拟用户 uid
    → 确认 event_id 和名单，复述给你确认
    → qingshi_event_invite(eventId, targetUids=[司马迁], confirm=true)
    → 审批消息进你自己的消息列表（虚拟用户的管理者就是你）
    → 你确认后 qingshi_message_approve(confirm=true)
    → 同意后同一个 eventId 出现在两边生涯里，而不是各建一条
```

- 虚拟用户必须是你当前账号**能代管**的，不在可管理列表里的会被工具直接拒绝，不会发给后端；
- 归属人本人、已经是共同经历人、已有待确认邀请的人会被自动跳过，不会重复发起；
- 后端还会过滤「没有生日 / 生卒年不覆盖事件时间」的人，结果里会点名说清楚。

### 场景六：分享经历、看评论

```text
你：把我 2025 年春节这几条整理成一个分享
AI：qingshi_career_list 找到事件 → 确认标题和范围 → qingshi_share_create
    → 需要公开给陌生人时，再 qingshi_share_manage(set_default, confirm=true)

你：这条经历有人评论吗？
AI：qingshi_event_comments(eventId) 查一次；要回复再用 qingshi_event_comment_add
```

## 六、工具调用原则（避免频繁调用）

- **列表类只查一次**：消息、胶囊、好友、分享、评论、组织搜索，一次会话内拿到结果后复用；不要轮询，没有新操作时不要重复查。
- **不预取详情**：先用列表里的 ID，用户点开哪条再查哪条，不要为每条数据批量拉详情。
- **写操作要么幂等要么确认**：加好友、切收藏是幂等的；删除、审批、设默认分享、接受邀请必须 `confirm=true`。
- **互动有上限**：点赞 / 评论有每日额度；点赞接口只累加、没有取消，同一对象不要重复点。
- **分享先查后建**：先 `qingshi_share_list`，再 `qingshi_share_create` / `qingshi_share_manage`，避免重复创建。
- **隐私与删除逐条处理**：不要批量改隐私、批量删事件或批量审批。

## 七、安全与隐私

1. **只在你授权范围内流转**：读写的是你青史账号里有权限的数据，代管他人前先查权限。
2. **凭证只留在本地**：token 保存在 `QINGSHI_HOME/auth.json`，不会出现在对话里。
3. **预览页与登录页只在本地**：都只绑 `127.0.0.1`、端口随机。预览页 URL 带一次性密钥、闲置 30 分钟自动关闭；登录页额外校验 `Host` / `Origin`、限制短信与扫码接口的调用频率、登录成功后立即关闭。
4. **照片只读**：导入时把照片复制成副本放在系统临时目录（`<TEMP>/qingshi-import/<session_id>/`），原文件不改名、不移动、不删除；提交成功或取消后立即删除副本，只有失败的任务为了重试才保留，且启动时清理超过 24 小时的残留。
5. **写入必须确认**：导入、发胶囊、审批等写操作都需要明确的 `confirm=true`。
6. **删除必须确认**：`qingshi_event_delete` 删除事件不可恢复；共享事件传 `careerUid` 只让某位共同经历人退出共享，不删除原事件。
7. **不为闲聊拉隐私**：提到人名不等于要查数据，只有问题确实需要时才拉取资料或生涯。
8. **不做数据买卖**：青史是公益项目，不靠出卖数据获利。
9. **共同经历邀请不可撤回**：发出后会通知被邀请人本人或其管理者；只有对方同意后，事件才会进入 TA 的生涯。
10. **照片识图逐张问**：把缩略图交给宿主 AI 前，必须逐张取得你的同意（同意哪几张只放哪几张，之后新增的照片会再问一次）；原图不会交给 AI。

完整的字段说明、外发链路和删除边界见 [PRIVACY.md](PRIVACY.md) — 隐私说明：本机存了什么、哪些数据会出去、怎么清理。

## 八、常见问题

| 现象 | 原因 / 处理 |
|---|---|
| 提示「还没登录青史」 | 调 `qingshi_login` |
| 401 / 403 | token 失效会自动续期；仍失败则重新登录 |
| 预览页没有自动弹出 | 工具会返回本地预览 URL，手动打开 |
| 预览页样式没更新 | 预览页跑在 MCP 进程里，改完代码需重启 MCP 客户端 |
| commit 被拒「未确认」 | 需要明确同意后传 `confirm=true` |
| 扫描时提示跳过 HEIC | 这台机器没有 HEIC 解码器（Windows 装「HEIF 图像扩展」，macOS 自带 sips），或先手动导出 JPG |
| HEIC 照片都提示「时间待确认」 | 说明这张 HEIC 容器里确实没有 EXIF（部分相机/社交软件会剥离）。插件不会用文件名或文件时间凑日期，请手动给个日期 |
| 照片没有拍摄时间 | 文件里没有 EXIF，需要你确认日期 |
| 手机照片下载失败 | 临时区会保留，稍后重试 `qingshi_import_phone_pull` |
| 好友工具没出现 | 新版本需要重启 MCP 客户端才会加载 |
| 找不到 npm 包 | 正常，当前只支持源码 / 安装脚本，见「快速开始 → 安装」 |
| 安装脚本说「有未提交的本地修改」 | 更新前要保证代码目录干净：cd 进去 `git stash` 或 `git checkout -- .` 后重跑 |
| 装完客户端里没出现青史 | 先重启客户端；再跑 `node <安装目录>/repo/scripts/doctor.mjs` 看它怎么说（常见是 command 不是绝对路径） |
| 客户端里显示青史是红点 / 启动失败 | 跑 doctor；多半是 `npm install` 没装完（registry 不通）或代码目录被移动过，重跑一次安装即可 |
| 看不到好友的生涯 | 对方没有设置「默认分享」，只能看基础资料 |
| 想按编号改某条事件 | 预览页每条事件都有 `#编号`，直接说「把 #3 改成……」 |
| 邀请了共同经历人但对方没看到 | 需要对方本人或其管理者在消息里同意，同意后才进入 TA 的生涯 |

---

## 进阶：工具清单

<details>
<summary>共 67 个工具（点击展开）</summary>

### 基础

| 工具 | 作用 |
|---|---|
| `qingshi_ping` | 连通性、登录状态、eventTag 数量 |
| `qingshi_event_tags` | 34 个合法 eventTag（所有写操作必须从这里选；后 9 个是历史/宏观类，带用途说明） |
| `qingshi_login` | 本地登录页（手机号验证码 / 微信扫码） |
| `qingshi_guide` | 按主题读取使用指南（`AGENT_GUIDE.md` 的入口），AI 不确定怎么调时先看它 |

### 身份与族谱

| 工具 | 作用 |
|---|---|
| `qingshi_me` | 当前登录人资料 |
| `qingshi_profile` | 查某人资料 + `manage_uids` 权限 |
| `qingshi_profile_update` | 改资料（改别人前必须确认 manage 权限） |
| `qingshi_family_all` | 完整族谱（父母辈 + 子女辈，返回纯 uid） |
| `qingshi_kinship` | 称谓找人 / 两个 uid 推关系 |
| `qingshi_family_add` | 加家庭成员（二维码 / uid / 虚拟用户；需确认，默认只发邀请不自动审批） |
| `qingshi_manageable_list` | 能管理的所有人（正式 + 虚拟） |
| `qingshi_manageable_user_detail` | 虚拟用户详情与关联（判断为什么删不掉） |
| `qingshi_family_settings` | 家庭隐私查看/修改、接受家庭邀请、设置主要子家庭（写操作需确认） |

### 生涯

| 工具 | 作用 |
|---|---|
| `qingshi_career_list` | 个人生涯列表（关键词 / 年份 / tag 过滤） |
| `qingshi_career_detail` | 单事件详情 |
| `qingshi_org_career_list` | 组织生涯列表 |
| `qingshi_org_career_detail` | 组织事件详情 |
| `qingshi_event_add` | 新增生涯事件（写入前须确认内容） |
| `qingshi_event_edit` | 编辑事件（自动保留未修改字段） |
| `qingshi_event_invite` | 邀请共同经历人，正式用户和虚拟用户都可以（虚拟用户须可代管；对方同意后进入对方生涯，需确认） |
| `qingshi_share_list` | 查已有生涯分享，拿 share_id |
| `qingshi_share_create` | 把若干事件打包成分享（先确认标题和范围） |
| `qingshi_share_manage` | 修改 / 删除 / 设为或取消默认分享（都需确认） |
| `qingshi_event_comments` | 查事件评论；传 rootCommentId 展开回复 |
| `qingshi_event_comment_add` | 发表评论 / 回复（1-500 字，有每日上限） |
| `qingshi_event_comment_delete` | 删除评论（需确认，顶层评论级联删回复） |
| `qingshi_event_like` | 给事件 / 评论点赞（只累加，无取消） |
| `qingshi_event_delete` | 删除事件；传 careerUid 可只让某位共同经历人退出共享 |
| `qingshi_event_privacy_set` | 设置单条事件可见范围（all / private / selected） |
| `qingshi_open_event` | 打开 H5 事件详情页（备用入口） |
| `qingshi_open_page` | 打开 H5 指定页面（事件 / 消息 / 胶囊 / 组织 / 生涯 / 资料等），用于把用户带到页面自行操作 |

### 组织

| 工具 | 作用 |
|---|---|
| `qingshi_org_list` | 我的组织列表 |
| `qingshi_org_tree` | 组织树（嵌套节点） |
| `qingshi_org_branch` | 某成员的上 / 下 / 同级分支 |
| `qingshi_org_add_member` | 加成员（anchor_uid + direction；需确认，默认只发邀请不自动审批） |
| `qingshi_org_remove_member` | 移除成员（审批制） |
| `qingshi_org_invite_qr` | 组织邀请二维码 |
| `qingshi_org_discover` | 搜索组织、收藏列表、收藏/取消收藏（切换需确认）、组织详情 |

### 图片录入

| 工具 | 作用 |
|---|---|
| `qingshi_import_local_start` | 整理电脑目录：只复制，绝不动原文件 |
| `qingshi_import_phone_start` | 生成手机上传二维码 |
| `qingshi_import_phone_pull` | 下载手机已传照片并清理临时区 |
| `qingshi_import_tools_check` | 检查 / 安装 jpegtran、oxipng |
| `qingshi_import_optimize` | 对临时副本做无损压缩（需同意） |
| `qingshi_import_places` | EXIF GPS 免费反查中文地名 |
| `qingshi_import_view_images` | 返回缩略图给能识图的模型（**逐张需用户同意**：缩略图会发送给宿主 AI） |
| `qingshi_import_existing_events` | 查同期已有事件，判断新建还是追加 |
| `qingshi_import_classify` | 全量重写分组计划 |
| `qingshi_import_status` | 任务状态 + item_id 清单 + 预览页 |
| `qingshi_import_commit` | 上传并写入生涯（需确认） |
| `qingshi_import_cancel` | 取消任务、清理临时目录 |

### 时光胶囊

| 工具 | 作用 |
|---|---|
| `qingshi_time_capsule_list` | 我发送的 / 我收到的胶囊列表（待解锁 / 已解锁 / 未读筛选） |
| `qingshi_time_capsule_detail` | 胶囊详情（未解锁时只返回元信息） |
| `qingshi_time_capsule_create` | 封存胶囊：标题、正文、接收人、解锁日期、可选图片 / 视频（需确认） |
| `qingshi_time_capsule_mark_read` | 接收人标记已读（必须已解锁） |
| `qingshi_time_capsule_delete` | 发送人删除胶囊，清理媒体并释放空间（需确认） |

### 消息与审批

| 工具 | 作用 |
|---|---|
| `qingshi_message_list` | 全部 / 接收 / 发送 / 系统通知，支持只看未读、分页，标出「待我审批」 |
| `qingshi_message_unread_count` | 未读消息总数 + 最近几条未读 |
| `qingshi_message_detail` | 消息详情：业务内容、审批组进度、当前用户能否审批（默认只读，不标已读；传 `markRead=true` 才标） |
| `qingshi_message_approve` | 同意 / 拒绝审批（需确认；系统通知不可审批） |

### 好友与找人

| 工具 | 作用 |
|---|---|
| `qingshi_friend_list` | 好友（关注/收藏）列表，支持分组、昵称/备注/UID 筛选，可检查谁开放了默认生涯 |
| `qingshi_search_user` | 按 18 位 UID / 11 位手机号精确找人，返回是否好友、能否管理、是否开放默认生涯 |
| `qingshi_friend_add` | 加好友 / 收藏，已关注则更新分组和备注（不通知对方） |
| `qingshi_friend_remove` | 取消关注（需确认，不通知对方） |
| `qingshi_friend_group` | 新建 / 重命名 / 删除好友分组（都需确认） |

找人顺序：`qingshi_manageable_list`（家人/虚拟用户）→ `qingshi_friend_list`（好友）→
`qingshi_search_user`（手机号/UID）。好友开放默认生涯后，可直接用 `qingshi_career_list` 分析。

</details>

## 进阶：项目结构与开发

```text
qingshi-agent/
├── server.mjs            MCP server 入口（67 个工具）
├── lib/
│   ├── local-import.js   照片扫描、复制、EXIF 时间聚类、分组计划
│   ├── exif.js           只读 EXIF 解析（拍摄时间 / GPS / 设备）
│   ├── preview-server.js 本地预览页（127.0.0.1，只读）
│   ├── import-commit.js  上传 + 写入生涯 / 追加已有事件
│   ├── geocode.js        GPS 逆地理编码（带缓存）
│   ├── lossless-tools.js jpegtran / oxipng 无损压缩
│   └── ...               请求、登录、工作区、上传等基础模块
├── cordis.patch.yml      DSH 组合包配置层（源码安装时自动插入 MCP 客户端）
├── PRIVACY.md            隐私说明（本机存什么、哪些数据会外发）
├── AGENT_GUIDE.md        AI 使用指南（场景 → 调用链 → 权限与确认）
├── scripts/
│   └── tools-snapshot.mjs 工具清单快照（改完代码对比 schema 有没有变）
├── README.md
├── .gitignore
└── package.json
```

```bash
npm start          # 直接启动（通常由 MCP 客户端拉起）
node --check server.mjs   # 改完代码做一次语法检查
```

- 依赖 `@modelcontextprotocol/sdk` 与 `zod`
- **发版清单**：版本号只写在 `package.json` 一处，但对外声明的版本要一起改——`package.json` / `package-lock.json`、`PRIVACY.md` 顶部「适用版本」、本文件「当前稳定版本」；改完跑 `node scripts/doctor.mjs`（会显示握手版本）和 `node scripts/tools-snapshot.mjs`（工具数应为 67）
- 无损压缩工具按需下载到 `QINGSHI_HOME/tools`，不写入系统目录
- 凭证与工具都在 `QINGSHI_HOME`：凭证只有 `auth.json` 一份，删掉它即可清空登录态
- 照片导入的中间副本和任务状态不放在 `QINGSHI_HOME`，而在系统临时目录 `<TEMP>/qingshi-import/`，成功或取消后即删
