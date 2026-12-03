# 青史 AI Agent（MCP 插件）

> **让你的 AI 工具懂你，知道你的故事。**

青史 AI Agent 是一个 MCP 插件。把它接入 Trae、Cursor、Claude Desktop 等支持 MCP 的 AI 工具后，
你的 AI 就能真正读懂你在「青史」里记录的人生——知道你叫什么、经历过什么，
帮你查族谱、记生涯，把散落在硬盘里的老照片整理成一条可以回望的人生时间线。

- 与 **「青史永存」小程序** 配套使用，读写的是同一个青史账号
- 纯 MCP 层：只做参数转译、鉴权和格式化，业务全部调用青史官方后端接口

  <br />

---

## 一、数据从哪里来

插件本身**不保存任何数据**，它只是你的 AI 和青史之间的桥梁：

| 数据 | 来源 |
|---|---|
| 生涯、族谱、组织、账号资料 | 你在 **青史永存小程序**（或 [qingshi.iyouwc.cn](https://qingshi.iyouwc.cn/)）里已经记录的内容 |
| 老照片与拍摄信息 | 你电脑上的照片目录，或手机拍好上传的照片 |
| 写入结果 | 确认后写回同一个青史账号，在小程序里随时查看 |

所以使用前需要：**先在青史注册账号**（小程序或官网均可），然后在插件里登录授权。
插件读取和写入的，都是你自己账号里有权限访问的数据。

## 二、官网与愿景

官网：[**www.iyouwc.cn**](https://www.iyouwc.cn)

青史是一个「个人史档案馆」，想做的事很简单：

> 把一生，写成可以传下去的书。
>
> 硬盘会坏，平台会关停，记忆会断层。我们想给普通人的一生，找一个能放五十年的地方。
>
> 我们希望通过记录这一代人的真实故事，把它们变成属于我们这个时代的历史，
> 为后代留下一份宝贵的数据资产——让普通人的人生，也能被看见、被记住、被传下去。

青史由三大支柱组成：

- **生涯**：以事件为单位记录每个人的生平故事，自动排成人生时间轴
- **传承 · 族谱**：用父母、夫妻关系把家人连起来，让后代看见名字背后的故事
- **AI · 青灵**：帮你记录、整理和查找经历

这个 MCP 插件，就是把「生涯」和「族谱」的能力开放给你的 AI 工具，
让 AI 不再是一个不认识你的通用助手，而是一个真正懂你的助手。

## 三、它能做什么

| 你说 | 它做 |
|---|---|
| 我是谁？我爸是谁？ | 查登录状态、族谱关系、某位家人的资料 |
| 看看我 2020 年都经历了什么 | 按年份 / 关键词 / 标签查生涯时间线 |
| 帮我记一条：2021 年 10 月去爬泰山 | 确认内容后写入生涯事件 |
| 把「D:\照片\2025春节」这些照片记到我爸的生涯 | 复制照片 → 读 EXIF 拍摄时间 → 48 小时聚类 → 查同期已有事件 → 打开预览页 → 你确认后写入 |
| 把 #3 的标题改成「第一次看海」，标签改成 travel | 按预览页上的 #编号定位事件，重写分组计划 |
| 删掉「五岳-泰山」那条 | 打开青史详情页，由你手动删除 |

更具体地说：

- **懂你的助手**：AI 能查到你的昵称、家谱关系、可代管的人，不再是「陌生人」
- **查生涯**：个人 / 组织的生涯列表与单条详情，支持关键词、年份、标签过滤
- **记生涯**：一句话新增或编辑事件，自动保留未修改的字段
- **整理老照片**：只信 EXIF 拍摄时间，按 48 小时间隔聚类，自动识别阶段事件（跨多天），
  可以把照片追加到已有事件，而不是重复新建
- **本地预览确认**：写入前自动打开本地预览页，每条事件带 `#编号`，照片支持缩略图 / 列表两种视图，
  事件标签可以直接下拉修改
- **族谱与组织**：查关系、加成员、生成邀请二维码（涉及审批的操作按青史规则走）

## 四、如何使用

### 1. 准备

- 一个青史账号（青史永存小程序 / [官网](https://www.iyouwc.cn) 注册）
- Node.js **>= 22.4**（依赖内置 `fetch` / `FormData` / `Blob`）
- 一个支持 MCP 的 AI 客户端

### 2. 安装

```bash
cd qingshi-agent
npm install
```

### 3. 接入 AI 客户端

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

把 `<项目绝对路径>` 换成实际路径。Windows 可以写 `E:/xxx/qingshi-agent/server.mjs`，
也可以写转义后的双反斜杠。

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

**环境变量（都可省略）**

| 变量 | 默认值 | 说明 |
|---|---|---|
| `QINGSHI_HOME` | `~/qingshi-plugin`（Windows 为 `C:\Users\<你>\qingshi-plugin`） | 凭证与本地数据目录 |
| `QINGSHI_API_BASE` | `https://api.iyouwc.cn` | 青史后端地址 |
| `QINGSHI_H5_BASE` | `https://qingshi.iyouwc.cn` | 青史 H5 地址（打开事件详情用） |

### 4. 登录青史

在对话里说「登录青史」，或让 AI 调用 `qingshi_login`：

1. 插件会在 `127.0.0.1` 启动本地登录页并自动打开浏览器
2. 输入手机号 + 短信验证码
3. 登录成功后凭证自动保存到 `QINGSHI_HOME/auth.json`，不需要手动复制 token

token 仍然有效时会直接提示「无需重复登录」。

### 5. 开始使用

**记一条生涯**

```text
你：帮我记一条：2021 年 10 月去爬泰山
AI：确认内容后 → qingshi_event_add(title="五岳-泰山", eventTag="travel", startDate="2021-10-22")
```

**整理一批照片**

```text
你：把「D:\照片\2025春节」这些照片记录到我爸的生涯
AI：找到爸爸 → 复制照片到临时区 → 读 EXIF → 查同期已有事件
    → 分组 → 打开预览页 → 你确认 → 写入青史
```

完整流程：

```text
qingshi_import_local_start   选择电脑目录（只复制，不动原文件）
  或
qingshi_import_phone_start   生成手机上传二维码
qingshi_import_phone_pull    下载手机照片，校验后立即清理临时区
        ↓
qingshi_import_tools_check / optimize   询问是否无损压缩（可选）
qingshi_import_places                   GPS 免费反查中文地名（可选）
qingshi_import_existing_events          查同期已有事件，决定新建还是追加
qingshi_import_classify                 提交完整分组计划
        ↓
        预览页确认（自动打开）
        ↓
qingshi_import_commit                   上传并写入生涯（需你确认）
```

**预览页说明**

- 顶部显示本次录入归属人的头像和名字
- 每条事件带 **`#编号`**，可以按编号让 AI 修改
- 事件头部重点显示：是否阶段事件、开始日期、结束日期（阶段事件才显示）、标题、事件标签
- 事件标签可以直接用下拉框修改，其他修改在对话里让 AI 重跑分组
- 照片支持 **缩略图**（紧凑网格）和 **列表**（左图右信息：拍摄时间、地点、设备、内容分析）两种视图
- 缩略图可点开大图；追加到已有事件的组会显示「只加图片」提示
- 页面每秒自动刷新，AI 改完分组会自动同步

**照片时间规则**

- 只信 **EXIF 拍摄时间**，文件名和文件修改时间一律不用
- 先按 **48 小时** 间隔切成候选簇，再结合 GPS 和画面主体合并 / 拆分
- 没有 EXIF 的照片单独列出，必须问你日期，不会猜
- 跨多天的照片会被标记为「阶段事件」，并带上结束日期

**格式限制**

- **HEIC / HEIF（苹果原图）不支持**，请先导出为 JPG
- 支持 JPG / PNG / WebP / GIF / BMP；无 EXIF 的图片进入「时间待确认」

### 6. 换测试账号

给 MCP 配置换一个 `QINGSHI_HOME`（例如 `.../qingshi-plugin-test`），用测试账号登录即可，
主账号凭证完全不受影响。

## 五、安全与隐私

1. **数据只在你授权范围内流转**：插件读写的是你自己青史账号里有权限的数据，代管他人前必须先查权限。
2. **凭证只留在本地**：token 保存在 `QINGSHI_HOME/auth.json`（权限 0600），不会作为参数或输出进入对话。
3. **预览页只在本地**：只绑定 `127.0.0.1`，端口随机，URL 带一次性密钥，闲置 30 分钟自动关闭。
4. **照片只读**：导入时复制到系统临时目录，原文件不改名、不移动、不删除；任务结束后清理临时目录。
5. **写入必须确认**：`qingshi_import_commit` 需要你明确同意（`confirm=true`）才会执行。
6. **没有删除接口**：删除生涯事件只能由你在青史页面手动操作。
7. **不做数据买卖**：青史是公益项目，不靠出卖数据获利，也不会为了短期收益牺牲数据安全。

## 六、常见问题

| 现象 | 原因 / 处理 |
|---|---|
| 提示「还没登录青史」 | 调 `qingshi_login` |
| 401 / 403 | access_token 失效会自动续期；仍失败则重新登录 |
| 预览页没有自动弹出 | 工具会返回本地预览 URL，手动打开即可 |
| 预览页样式没更新 | 预览页跑在 MCP 进程里，改完代码需要重启 MCP 客户端 |
| commit 被拒「未确认」 | 需要明确同意后传 `confirm=true` |
| 扫描时提示跳过 HEIC | 苹果原图格式不支持，请先导出为 JPG |
| 照片没有拍摄时间 | 文件里没有 EXIF（截图、二次保存常见），需要你确认日期 |
| 手机照片下载失败 | 临时区会保留，稍后重试 `qingshi_import_phone_pull` |
| 想按编号改某条事件 | 预览页每条事件都有 `#编号`，直接告诉 AI「把 #3 改成……」 |

---

## 进阶：工具清单

<details>
<summary>共 38 个工具（点击展开）</summary>

### 基础

| 工具 | 作用 |
|---|---|
| `qingshi_ping` | 连通性、登录状态、eventTag 数量 |
| `qingshi_event_tags` | 25 个合法 eventTag（所有写操作必须从这里选） |
| `qingshi_login` | 本地登录页（手机号 + 验证码） |

### 身份与族谱

| 工具 | 作用 |
|---|---|
| `qingshi_me` | 当前登录人资料 |
| `qingshi_profile` | 查某人资料 + `manage_uids` 权限 |
| `qingshi_profile_update` | 改资料（改别人前必须确认 manage 权限） |
| `qingshi_family_all` | 完整族谱（父母辈 + 子女辈，返回纯 uid） |
| `qingshi_kinship` | 称谓找人 / 两个 uid 推关系 |
| `qingshi_family_add` | 加家庭成员（二维码 / uid / 虚拟用户，审批制） |
| `qingshi_manageable_list` | 能管理的所有人（正式 + 虚拟） |

### 生涯

| 工具 | 作用 |
|---|---|
| `qingshi_career_list` | 个人生涯列表（关键词 / 年份 / tag 过滤） |
| `qingshi_career_detail` | 单事件详情 |
| `qingshi_org_career_list` | 组织生涯列表 |
| `qingshi_org_career_detail` | 组织事件详情 |
| `qingshi_event_add` | 新增生涯事件（写入前须确认内容） |
| `qingshi_event_edit` | 编辑事件（自动保留未修改字段） |
| `qingshi_open_event` | 打开 H5 事件详情页（删除 / 编辑手动操作） |

### 组织

| 工具 | 作用 |
|---|---|
| `qingshi_org_list` | 我的组织列表 |
| `qingshi_org_tree` | 组织树（嵌套节点） |
| `qingshi_org_branch` | 某成员的上 / 下 / 同级分支 |
| `qingshi_org_add_member` | 加成员（anchor_uid + direction） |
| `qingshi_org_remove_member` | 移除成员（审批制） |
| `qingshi_org_invite_qr` | 组织邀请二维码 |

### 图片录入

| 工具 | 作用 |
|---|---|
| `qingshi_import_local_start` | 整理电脑目录：只复制，绝不动原文件 |
| `qingshi_import_phone_start` | 生成手机上传二维码 |
| `qingshi_import_phone_pull` | 下载手机已传照片并清理临时区 |
| `qingshi_import_tools_check` | 检查 / 安装 jpegtran、oxipng |
| `qingshi_import_optimize` | 对临时副本做无损压缩（需同意） |
| `qingshi_import_places` | EXIF GPS 免费反查中文地名 |
| `qingshi_import_view_images` | 返回缩略图给能识图的模型 |
| `qingshi_import_existing_events` | 查同期已有事件，判断新建还是追加 |
| `qingshi_import_classify` | 全量重写分组计划 |
| `qingshi_import_status` | 任务状态 + item_id 清单 + 预览页 |
| `qingshi_import_commit` | 上传并写入生涯（需确认） |
| `qingshi_import_cancel` | 取消任务、清理临时目录 |

</details>

## 进阶：项目结构与开发

```text
qingshi-agent/
├── server.mjs            MCP server 入口（38 个工具）
├── lib/
│   ├── local-import.js   照片扫描、复制、EXIF 时间聚类、分组计划
│   ├── exif.js           只读 EXIF 解析（拍摄时间 / GPS / 设备）
│   ├── preview-server.js 本地预览页（127.0.0.1，只读）
│   ├── import-commit.js  上传 + 写入生涯 / 追加已有事件
│   ├── geocode.js        GPS 逆地理编码（带缓存）
│   ├── lossless-tools.js jpegtran / oxipng 无损压缩
│   └── ...               请求、登录、工作区、上传等基础模块
├── README.md
├── .gitignore
└── package.json
```

```bash
# 直接启动（stdio 方式，通常由 MCP 客户端拉起）
npm start

# 改完代码做一次语法检查
node --check server.mjs
```

- 依赖 `@modelcontextprotocol/sdk` 与 `zod`
- 无损压缩工具按需下载到 `QINGSHI_HOME/tools`，不写入系统目录
- 所有本地数据都在 `QINGSHI_HOME`，删除该目录即可清空登录态与草稿
