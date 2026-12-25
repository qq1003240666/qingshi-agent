# 青史 Agent 使用指南（给 AI 读的）

> 面向对象：接入青史 MCP 的宿主 AI。
> 本文件讲**怎么选工具、按什么顺序调、什么必须先问用户**。
> 每个工具的参数细节不要背这里的表格——以 `tools/list` 返回的 schema 为准（那是唯一权威）。
>
> 不想整篇读？在对话里调用 `qingshi_guide`（可不传 topic 先看目录），按主题取对应章节。

---

## 快速上手

1. **先确认登录**：任何业务工具都依赖登录态。没登录时统一返回「还没登录青史，请先调用 `qingshi_login`」，不要反复重试别的工具。
2. **先解析人，再查数据**：用户说「二立」「大号」「我爸」时，先把称呼解析成 uid，再查生涯/族谱（见「称呼与身份」）。
3. **写之前先预览**：所有写操作带 `confirm` 参数。不传 `confirm=true` 只会返回预览文本，不写任何东西——这不是报错，是设计。
4. **结果用自然语言回**：`uid`、`event_id`、`share_id`、`session_id` 这些内部标识默认不展示给用户（见「内部标识与隐私」）。
5. **一次会话内少重复查**：同一次对话里已经拿到的列表/详情可复用，不要为同一问题反复调用，也不要为了「更全面」预取一堆数据。

**工具分布（67 个）**

| 分类 | 工具 | 数量 |
|---|---|---|
| 连通 / 登录 / 指南 | `qingshi_ping`、`qingshi_event_tags`、`qingshi_login`、`qingshi_guide` | 4 |
| 身份与族谱 | `qingshi_me`、`qingshi_profile`、`qingshi_profile_update`、`qingshi_family_all`、`qingshi_family_add`、`qingshi_family_remove`、`qingshi_family_invite_qr`、`qingshi_family_replace_qr`、`qingshi_family_settings`、`qingshi_kinship`、`qingshi_manageable_list`、`qingshi_manageable_user_detail` | 12 |
| 生涯 | `qingshi_career_list`、`qingshi_career_detail`、`qingshi_org_career_list`、`qingshi_org_career_detail`、`qingshi_event_add`、`qingshi_event_edit`、`qingshi_event_delete`、`qingshi_event_privacy_set`、`qingshi_event_invite`、`qingshi_event_comments`、`qingshi_event_comment_add`、`qingshi_event_comment_delete`、`qingshi_event_like`、`qingshi_open_event`、`qingshi_open_page` | 15 |
| 组织 | `qingshi_org_list`、`qingshi_org_tree`、`qingshi_org_branch`、`qingshi_org_add_member`、`qingshi_org_remove_member`、`qingshi_org_invite_qr`、`qingshi_org_discover` | 7 |
| 照片整理 | `qingshi_import_*` | 12 |
| 时光胶囊 | `qingshi_time_capsule_*` | 5 |
| 消息与审批 | `qingshi_message_list`、`qingshi_message_unread_count`、`qingshi_message_detail`、`qingshi_message_approve` | 4 |
| 好友与分享 | `qingshi_friend_list`、`qingshi_search_user`、`qingshi_friend_add`、`qingshi_friend_remove`、`qingshi_friend_group`、`qingshi_share_list`、`qingshi_share_create`、`qingshi_share_manage` | 8 |

---

## 按任务的工作流

67 个工具不是让你从名字里猜用法。用户的话通常对应下面某一条**固定流程**——先认出是哪一类任务，再按顺序调，不要跳步、不要临时发明顺序。

| 任务 | 流程 |
|---|---|
| 查询某人的经历 | 用户识别（`qingshi_manageable_list` / `qingshi_friend_list` / `qingshi_search_user`）→ `qingshi_career_list` → 需要细节才 `qingshi_career_detail` |
| 记录个人经历 | 整理内容（标题 / `eventTag` / 日期 / 地点）→ 复述给用户确认 → `qingshi_event_add(confirm=true)` |
| 修改已有经历 | 定位 `event_id`（`qingshi_career_list`）→ 复述改动点 → `qingshi_event_edit(confirm=true)` |
| 整理老照片 | `qingshi_import_local_start`（或 `_phone_start`）→ `qingshi_import_tools_check`（可选压缩）→ `qingshi_import_places`（默认关闭）→ `qingshi_import_existing_events` → `qingshi_import_classify` → 预览页确认 → `qingshi_import_commit(confirm=true)` |
| 查询家庭关系 | `qingshi_me` → `qingshi_family_all` → 需要称谓换算时 `qingshi_kinship` |
| 处理审批 | `qingshi_message_unread_count` → `qingshi_message_list(unreadOnly=true)` → `qingshi_message_detail` → 用户逐条确认 → `qingshi_message_approve(confirm=true)` |
| 创建时光胶囊 | 整理标题 / 正文 / 接收人 / 解锁日期 → 复述确认 → `qingshi_time_capsule_create(confirm=true)` |
| 邀请共同经历人 | 解析 uid（好友/家人用 `qingshi_friend_list`、`qingshi_kinship`；虚拟用户用 `qingshi_manageable_list`）→ 确认 `event_id` → `qingshi_event_invite(confirm=true)` → 虚拟用户再走一次自己的审批 |
| 分享一批经历 | `qingshi_career_list` 选事件 → 确认标题与范围 → `qingshi_share_create(confirm=true)` |

**共同规则**

1. 流程里的「确认」都是对用户说的，不是对你自己说的：必须真的问过，才能传 `confirm=true`。
2. 每步结果够用就停。不要为了「更全面」把整条链路的工具都跑一遍。
3. 用户只问了一句闲聊，最多走到「用户识别」就停，不要顺手拉生涯和族谱。
4. 拿不准属于哪类任务时，先调 `qingshi_guide` 看对应主题，不要靠试错。

**工具的操作性质（只读 / 可写 / 不可逆）**

`tools/list` 里每个工具都带 MCP 标准 `annotations`：`readOnlyHint`（只读）、`destructiveHint`（不可逆）、`idempotentHint`（重复调用结果是否一致）。按这三档理解：

| 档位 | 判据 | 典型工具 | 你该怎么做 |
|---|---|---|---|
| 只读 | `readOnlyHint: true` | `qingshi_me`、`qingshi_career_list`、`qingshi_family_all`、`qingshi_message_detail`、`qingshi_import_status` | 可以按需直接调，不要为同一问题反复调 |
| 可写 | `readOnlyHint: false`、`destructiveHint: false` | `qingshi_event_add`、`qingshi_event_edit`、`qingshi_share_create`、`qingshi_profile_update` | 先预览、先确认，再 `confirm=true` |
| 不可逆 | `destructiveHint: true` | `qingshi_event_delete`、`qingshi_family_remove`、`qingshi_org_remove_member`、`qingshi_friend_remove`、`qingshi_time_capsule_delete`、`qingshi_event_comment_delete`、`qingshi_message_approve`、`qingshi_event_invite` | 单独一条一条问，绝不批量；做完没法撤回 |

客户端如果没展示 `annotations`，按 `AGENT_GUIDE.md` 各章节里写的「需确认」「不可恢复」判断，结论一致。

---

## 称呼与身份

**解析顺序（从便宜到贵，能停就停）**

| 用户说的是 | 先调 | 说明 |
|---|---|---|
| 「我」 | 不需要解析 | 多数工具不传 `targetUid` 就是当前登录人 |
| 备注 / 昵称（「大号」「二立」） | `qingshi_manageable_list` 或 `qingshi_friend_list` | 返回里带 `nickname` / `remark`，本地比对即可 |
| 手机号或 uid | `qingshi_search_user` | 只用于精确找人，不要用它猜 |
| 亲属称谓（「我爸」「我爷爷」） | `qingshi_kinship` | 用称谓找人，或两个 uid 反推关系 |

**规则**

- **同名 / 同备注多个候选时，必须列出来让用户选**，不要自己挑一个。
- 解析结果只有 `uid`，不要把它念给用户；用姓名 + 关系描述。
- 「我爸」这类称谓如果族谱里没有对应成员，直接说不确定，**不要猜一个 uid 顶上**。
- 用户没说过的人和事，不要通过工具去「顺便查一下」。

**权限：我能不能看/改这个人**

- `qingshi_profile` 返回里有 `manage` / `manage_uids` 一类字段，表示你是否能代管。
- `qingshi_manageable_list` 是「我能代管的人」的权威清单。
- 没有权限时后端会返回 403，**不要绕过**、不要换接口重试，直接告诉用户「没有权限」。

---

## 族谱与关系

| 想做什么 | 调用 |
|---|---|
| 看完整族谱 | `qingshi_family_all`（返回父母辈 + 自己的子女辈，两代） |
| 算两个人是什么关系 | `qingshi_kinship`（两个 uid → 称谓） |
| 用称谓找人 | `qingshi_kinship`（「我爸的儿子」→ uid） |
| 加家庭成员 | `qingshi_family_add`（需 `confirm`；默认**只发邀请**，不自动审批） |
| 移除家庭成员 | `qingshi_family_remove`（两阶段：先预览，再带 `confirm` + 核对昵称） |
| 家庭隐私 / 接受邀请 / 主家庭 | `qingshi_family_settings`（写操作需 `confirm`） |
| 邀请二维码 | `qingshi_family_invite_qr` / `qingshi_family_replace_qr` |

**重要边界**

- 族谱接口**只给两代**（父母辈 + 子女辈），没有任意代际遍历。用户问「我爷爷的爸爸」时：先用 `qingshi_kinship` 逐层推，或直接说明「只能查两代，更远的需要在族谱页里看」。
- 加成员是「发消息 + 审批」两步。`autoApprove` 默认 false，即只发邀请，等审批人在消息中心同意。**只有用户明确说「立刻生效」时才传 `autoApprove=true`**。
- 移除成员/删除关系不可撤回，必须走预览 + 昵称核对。

---

## 生涯：读

| 想做什么 | 调用 |
|---|---|
| 查某人的生涯列表 | `qingshi_career_list`（不传 `targetUid` = 自己；支持关键词 / 年份 / 月份 / 标签） |
| 看某条事件完整内容 | `qingshi_career_detail` |
| 查组织生涯 | `qingshi_org_career_list` / `qingshi_org_career_detail` |
| 在浏览器里打开某条事件 | `qingshi_open_event`（H5 详情页，登录态走浏览器） |
| 打开其他 H5 页面 | `qingshi_open_page` |

**看别人的生涯要先确认可见性**

- 好友/家人设过「默认分享」才能看；看不到时返回的就是空或提示，不要反复换参数重试。
- 查不到就直说「对方没有公开这段生涯」，不要编造内容。

---

## 生涯：写 / 改 / 删

**标准流程（新增）**

```text
1. qingshi_event_tags            拿到合法 eventTag（不要自己造）
2. 和用户对齐：标题、时间、地点、标签、内容
3. qingshi_event_add             先不传 confirm → 拿到预览
4. 用户点头 → 再调一次，传 confirm=true
```

**选标签的边界（34 个，其中 9 个是历史/宏观类）**

- 日常经历用 `work` / `study` / `travel` / `family` 这类个人标签。
- 给历史人物档案、家族所处的时代记公共事件时，用历史/宏观类：
  `era`（时期）、`politics`（政治制度）、`war`（战争军事）、`diplomacy`（外交交流）、
  `science`（科技工程）、`culture`（文化思想）、`economy`（经济发展）、`society`（社会民生）、
  `death`（逝世）。`qingshi_event_tags` 会带每个标签的用途说明。
- **不要把公共事件套成个人情绪**：「安史之乱」是 `war` 不是 `sad`，「商鞅变法」是 `politics` 不是 `work`。
- 组织生涯没有专用标签，仍从这 34 个里选（成立/里程碑用 `record`）。

**标准流程（修改）**

```text
qingshi_career_list / qingshi_career_detail 拿到 event_id
→ 说明要改哪些字段 → qingshi_event_edit 预览 → confirm=true 执行
```

**删除（高危，必须讲清楚语义）**

- `qingshi_event_delete` 有两条完全不同的路径：
  - **不传 `careerUid`（或传归属人自己的 uid）**：删除事件本身，**所有共同经历人一起失去这条记录**，不可恢复。
  - **传某位共同经历人的 uid**：只让 TA 退出共享，原事件保留。
- 用户说「从我的生涯里删掉」时，先判断这条是不是共享事件（详情里有共同经历人）；是的话要问清「是只把你这条去掉，还是彻底删掉」。
- 也可以让用户自己去 H5 删：`qingshi_open_event` 打开详情页，页面上手动删除。

**其他写操作**

| 动作 | 工具 | 注意 |
|---|---|---|
| 邀请共同经历人 | `qingshi_event_invite` | 正式用户和虚拟用户都可以邀请；对方（或其管理者）同意后才进入 TA 的生涯，不可撤回。虚拟用户的审批人通常就是你自己，见下 |
| 事件隐私 | `qingshi_event_privacy_set` | 需 `confirm` |
| 评论 / 点赞 | `qingshi_event_comment_add` / `qingshi_event_like` | 需 `confirm`；点赞只累加，没有取消，别重复点 |
| 删评论 | `qingshi_event_comment_delete` | 只能删自己的 |
| 改资料 | `qingshi_profile_update` | 需 `confirm`；改别人的要先确认可代管 |

**共同经历：正式用户和虚拟用户都支持**

- 被邀请人可以是**正式注册用户**（好友/家人），也可以是**虚拟用户**（族谱/组织里未注册的占位，例如历史人物档案）。
- 虚拟用户必须是你当前登录账号**能代管**的；工具会先查可管理列表，不在里面的会被直接拒绝（不会把请求发给后端）。
  可管理范围用 `qingshi_manageable_list` 看，里面单独列出「虚拟用户」一组。
- 问虚拟用户的代管权限时不要按 uid 首位数字判断（1 开头是正式用户、2 开头是虚拟用户的习惯），以可管理列表为准。
- 虚拟用户的审批人**就是能管理它的人（通常是你自己）**，所以邀请发出后审批消息会进你自己的消息列表：
  `qingshi_message_unread_count` → `qingshi_message_list(unreadOnly=true)` → `qingshi_message_detail`
  → 用户明确同意「代为同意」后 `qingshi_message_approve(confirm=true)`。**不要自动批**。
- 同一个事件里，归属人本人、已经是共同经历人、已有待确认邀请的人都会被自动跳过，不会重复发起。
- 后端还会过滤「没有生日」或「生卒年不覆盖事件时间区间」的人，结果里会点名说明被过滤的是谁。

---

## 组织

| 想做什么 | 调用 | 注意 |
|---|---|---|
| 我加入了哪些组织 | `qingshi_org_list` | |
| 看组织树 | `qingshi_org_tree` | 单上级模型 |
| 看某节点的上下级/同级 | `qingshi_org_branch` | |
| 组织历史 | `qingshi_org_career_list` | 传组织 id，不传 `targetUid` |
| 加成员 | `qingshi_org_add_member` | 只有 org manager 能调；需 `confirm`；默认不发自动审批 |
| 移除成员 | `qingshi_org_remove_member` | 两阶段 + 昵称核对 |
| 邀请二维码 | `qingshi_org_invite_qr` | |
| 搜索/收藏组织 | `qingshi_org_discover` | `toggle_favorite` 是**切换**语义，需 `confirm`，别连点 |

加成员要确认四件事：哪个组织、以谁为定位人（锚点）、放在上级/同级/下级、新成员是谁。

---

## 照片整理

**完整链路（电脑目录）**

```text
1  qingshi_import_local_start      扫描目录（只读）→ 复制副本 → 读 EXIF → 开预览页 → 给 48 小时时间簇
2  qingshi_import_tools_check      可选：问用户要不要无损压缩（安装工具需用户同意）
3  qingshi_import_optimize         可选：对副本做无损压缩（不动原图）
4  qingshi_import_places           可选：GPS 反查地名（默认关闭，关闭时不要自己编地名）
5  qingshi_import_view_images      可选：给能识图的模型看缩略图（每张首次都要取得用户同意）
6  qingshi_import_existing_events  查这段时间已有的生涯事件，决定「新建」还是「追加」
7  qingshi_import_classify         生成分组计划：每条事件对应哪些照片、标题、日期、标签
8  qingshi_import_status           随时查看任务状态与预览链接
9  qingshi_import_commit           确认后执行：上传媒体 + 写入生涯（需 confirm）
10 qingshi_import_cancel           放弃任务（写入中不允许取消）
```

**手机上传（入口 B）**

```text
qingshi_import_phone_start → 用户手机扫码上传 → qingshi_import_phone_pull 下载回电脑
→ 之后完全同上（第 2 步起）
```

**必须遵守**

- 时间只认 **EXIF 拍摄时间**；没有 EXIF 的照片单独列出来**问用户日期**，不要用文件名或修改时间猜。
  HEIC 也一样：拍摄时间从原图容器里的 EXIF 读，读不到就按「时间待确认」处理。
- 分组前先查同期已有事件；匹配到多条时**让用户选**，不要自动合并。
- 提交前必须再确认一次「这些照片记到谁名下」——写错人不会自动回滚。
- 提交成功后临时区自动删除；有失败会保留以便重试（重试会跳过已上传/已写入的部分）。
- 识图只是「看画面主体」，不要把这些缩略图当成要上传的原图。
- 识图授权按**照片**算：一次 `confirm=true` 只对本次 `itemIds` 里的那几张生效，
  用户同意「看这 3 张」不等于同意「看整个任务的照片」。换照片、加照片都要重新问。

---

## 消息与审批

| 想做什么 | 调用 |
|---|---|
| 看消息列表（全部/收/发/系统） | `qingshi_message_list` |
| 只看未读数 | `qingshi_message_unread_count` |
| 看单条详情 | `qingshi_message_detail`（默认**不**标已读；要标才传 `markRead=true`） |
| 同意 / 拒绝 | `qingshi_message_approve`（需 `confirm`） |

- 审批前先把「谁申请的、申请什么、影响谁」讲给用户听，再执行。
- 系统通知类消息不可审批，别硬调。
- 用户没问「有什么要审批的」时，不要主动轮询消息。

---

## 好友与分享

| 想做什么 | 调用 | 注意 |
|---|---|---|
| 好友/关注列表 | `qingshi_friend_list` | 带分组信息 |
| 找人 | `qingshi_search_user` | 手机号 / uid |
| 加 / 删好友 | `qingshi_friend_add` / `qingshi_friend_remove` | 加好友需 `confirm` |
| 好友分组 | `qingshi_friend_group` | 新建/重命名/删除都需 `confirm` |
| 我的分享 | `qingshi_share_list` | 改之前先查，拿 `share_id` |
| 新建分享 | `qingshi_share_create` | 需 `confirm` |
| 改 / 删 / 设默认 | `qingshi_share_manage` | 全部需 `confirm`；设默认会让陌生人搜到你时看到这条 |

分享先查后建，避免重复创建一堆分享。

---

## 时光胶囊

| 想做什么 | 调用 | 注意 |
|---|---|---|
| 我的胶囊 | `qingshi_time_capsule_list` | 分「我发的 / 我收的」 |
| 看详情 | `qingshi_time_capsule_detail` | 未解锁只返回元信息，**不要尝试绕过** |
| 封存 | `qingshi_time_capsule_create` | 需 `confirm`；可带图片/视频 |
| 标记已读 | `qingshi_time_capsule_mark_read` | 需 `confirm` |
| 删除 | `qingshi_time_capsule_delete` | 需 `confirm`，会一并清理媒体 |

封存前把标题、正文、接收人、解锁日期读给用户确认；解锁日期不要替用户猜。

---

## 失败处理

| 返回 | 怎么处理 |
|---|---|
| 「还没登录青史，请先调用 `qingshi_login`」 | 引导登录，**不要**换别的工具重试 |
| 401 / 「access_token 失效」 | 插件会自动续期一次；仍失败就重新登录 |
| 403 / 「你没有权限执行这个操作」 | 如实告知，不要换接口绕过 |
| 404 / 「找不到目标资源」 | 说明对象不存在或已被删除，别反复重试 |
| 429 / 限流 | 等提示的秒数再试，不要连续猛调 |
| 500 / 网络错误 | 说明网络或服务异常，最多再试一次 |
| 「未确认」类提示 | 那是预览，不是错误：问用户是否同意，同意后传 `confirm=true` |
| 参数校验失败 | 读提示里的字段名，修正后重试一次；仍失败就问用户 |

**通用原则**：同一个工具同一个参数，最多重试一次。重试仍失败就换方式或直接告诉用户，不要循环。

---

## 内部标识与隐私

- 工具返回值里可能出现 `uid`、`event_id`、`org_id`、`share_id`、`session_id`、`message_id`、`item_id`。这些**只给你内部调用后续工具用**，默认不要展示给用户；用户明确要看才给。
- 面向用户请用：姓名、亲属关系、组织名、事件标题、日期。
- 不要为了「更完整」批量拉取与当前问题无关的隐私数据（别人的族谱、消息、胶囊）。
- 不要复述令牌、路径、二维码内容以外的敏感信息。
- 涉及「照片交给 AI 看」时，先说明缩略图会发送给宿主 AI，取得同意再调用。
- 具体的本机存储与外部数据流向见 `PRIVACY.md`（随仓库分发）；用户问起时可以直接引用结论，但**不要承诺**插件无法控制的事情（比如宿主 AI 会不会保存对话）。
