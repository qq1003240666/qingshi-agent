# 青史 AI Agent v2 PRD（终版 · 场景驱动 · tag 对齐前端）

> 版本：2026-12-01 终版
> 核心约束：**所有 eventTag 必须 100% 对齐前端 `useCareerDisplay.js`**，不能自己想
> 核心约束：**agent-v2 是薄 MCP 层**，只做参数转译 + 鉴权 + 格式化，业务全调后端纯接口

---

## 0. eventTag 权威来源（前端 useCareerDisplay.js）

### 🔴 铁律：所有 tag 必须从这里取，不能自己想！

```javascript
// E:\Desktop\项目2\青史\核心代码\pages\career\useCareerDisplay.js
export const CAREER_EVENT_TAG_OPTIONS = [
  // 记录类
  { value: 'record',          label: '记录' },
  // 情感类
  { value: 'happy',           label: '开心' },
  { value: 'sad',             label: '伤心' },
  { value: 'memory',          label: '回忆' },
  { value: 'memorial',        label: '纪念' },
  { value: 'love',            label: '爱情' },
  // 人际类
  { value: 'birthday',        label: '生日' },
  { value: 'family',          label: '家庭' },
  { value: 'friend',          label: '朋友' },
  { value: 'party',           label: '聚会' },
  { value: 'festival',        label: '节日' },
  // 工作/学习/成长/转折类
  { value: 'work',            label: '工作' },
  { value: 'study',           label: '学习' },
  { value: 'growth',          label: '成长' },
  { value: 'achievement',     label: '成就' },
  { value: 'challenge',       label: '挑战' },
  { value: 'turning_point',   label: '转折' },
  // 思考/总结类
  { value: 'idea',            label: '想法' },
  { value: 'summary',         label: '总结' },
  // 生活体验类
  { value: 'travel',          label: '旅行' },
  { value: 'scenery',         label: '风景' },
  { value: 'food',            label: '美食' },
  { value: 'hobby',           label: '爱好' },
  // 财务类
  { value: 'spending',        label: '消费' },
  { value: 'savings',         label: '储蓄' }
]
// 共 25 个 tag
```

### agent-v2 内嵌 tag 映射表（直接从前端复制，不做任何修改）

```javascript
// lib/event-tags.js — 从 useCareerDisplay.js 直接复制，保持同步
export const EVENT_TAGS = [
  { value: 'record',        label: '记录' },
  { value: 'happy',         label: '开心' },
  { value: 'sad',           label: '伤心' },
  { value: 'memory',        label: '回忆' },
  { value: 'memorial',      label: '纪念' },
  { value: 'love',          label: '爱情' },
  { value: 'birthday',      label: '生日' },
  { value: 'family',        label: '家庭' },
  { value: 'friend',        label: '朋友' },
  { value: 'party',         label: '聚会' },
  { value: 'festival',      label: '节日' },
  { value: 'work',          label: '工作' },
  { value: 'study',         label: '学习' },
  { value: 'growth',        label: '成长' },
  { value: 'achievement',   label: '成就' },
  { value: 'challenge',     label: '挑战' },
  { value: 'turning_point', label: '转折' },
  { value: 'idea',          label: '想法' },
  { value: 'summary',       label: '总结' },
  { value: 'travel',        label: '旅行' },
  { value: 'scenery',       label: '风景' },
  { value: 'food',          label: '美食' },
  { value: 'hobby',         label: '爱好' },
  { value: 'spending',      label: '消费' },
  { value: 'savings',       label: '储蓄' }
]
```

### eventTag 常用场景映射（宿主 AI 做分类时参考）

| 场景 | 推荐 tag |
|---|---|
| 旅行 | travel |
| 生日聚会 | birthday 或 party |
| 工作变动 | work + turning_point |
| 退休 | work |
| 公司成立 | record（没有专门的组织 tag！只能用 record 或 growth） |
| 团队变动 | work 或 family |
| 获奖 | achievement |
| 疫情停工 | challenge |
| 读书 | study |
| 搬家 | turning_point 或 family |

**⚠️ 前端没有组织专用 tag（milestone/expansion/team 都不存在）**，组织生涯也用这 25 个通用 tag。后端 event_tag 枚举校验也是从前端来的，agent 传不在列表里的值会 400。

---

## 1. 核心红线

### 1.1 🔴 不能调后端 `/ai/*` 接口

`/ai/find_user_by_appellation` `/ai/family_question` `/ai/chat` `/ai/execute` 等 — 青灵助手专用，内部调用户配置的 DeepSeek。MCP agent 宿主 AI 自己做推理。

### 1.2 agent-v2 是薄 MCP 层，只做三件事

```
1. 参数转译：MCP JSON Schema 参数 → 后端 API body
2. 鉴权：读 auth.json → 拼 Authorization header → autoRefresh 401
3. 格式化输出：后端 JSON → AI 好读懂的文本
```

### 1.3 图片 AI 识图是唯一例外（后端没有 VLM 接口）

agent 自己调外部多模态 API（豆包/通义/GPT-4o），不调后端。

---

## 2. 架构决策

| 决策 | 说明 |
|---|---|
| **OSS staging bucket** | 阿里云控制台改成公共读（PUT 签名保留，GET 直接 endpoint + object_key）|
| **OSS object_key 四层目录** | `/operator_uid/target_uid/session_id/tupian/file_name` |
| **H5 URL 6 参数** | `sid + t + a(7天access_token) + r(refresh_token) + u(my_uid) + public=true` |
| **import.vue 双模式** | `mode=preview`（电脑预览）/ `mode=upload`（手机扫码上传）|
| **commit 硬锁** | session.status != confirmed → 403 拒绝 |
| **commit 清理** | 后端 purge_staging_prefix（OSS） + agent fs.rm（本地临时）|
| **组织树模型** | 对齐族谱树，但 `parent_uids_list` 最多 1 人（单上级约束）|
| **组织生涯** | 共用 `career_timeline` 集合，`of_type="organization"` + `org_id` 区分 |

---

## 3. 后端接口红线

### 3.1 ✅ 可以调（纯数据，不带 LLM）

| 接口 | 说明 |
|---|---|
| `POST /api/user/get_profile` | 用户资料（含 manage/manage_uids 权限字段） |
| `POST /api/user/get_family_layer_deep` | 完整族谱树 |
| `POST /api/profile/get_userinfos` | 批量查资料 |
| `POST /api/profile/get_manageable_tmp_user_list` | 虚拟用户列表 |
| `POST /profile/edit_userinfo` | 改资料 |
| `POST /career/get_career_list` | 生涯列表（天然支持 of_type=organization）|
| `POST /career/get_event` | 生涯详情（同上）|
| `POST /career/add_event` | 直接写生涯（纯文字）|
| `POST /career/edit_event` | 修改生涯 |
| `POST /career/delete_event` | 删除生涯 |
| `POST /import/*`（prepare/status/classify/commit/cancel）| V2 导入全流程 |
| `POST /import/phone_start` | 手机扫码上传 |
| `POST /phone_upload/sign/complete/finish` | OSS 上传 |
| `POST /family_tree/*` | 添加家庭成员 + 二维码 |
| `POST /organization/get_my_org_list` | 我加入/管理/收藏的组织 |
| `POST /organization/orgtree/get_org_tree` | 完整组织树 |
| `POST /organization/orgtree/get_org_tree_branch` | 某节点上级/下级/同级 |
| `POST /organization/orgtree/add_org_relation_member` | 添加组织成员 |
| `POST /organization/orgtree/send_delete_org_relation_member` | 移除组织成员 |
| `POST /organization/orgtree/generate_invite_qrcode` | 组织邀请二维码 |
| `POST /get_token` | refresh_token 续约 |

### 3.2 ❌ 禁调（内部 LLM，青灵助手专用）

`/ai/chat` `/ai/find_user_by_appellation` `/ai/family_question` `/ai/execute` `/ai/career_analysis` `/ai/polish` `/ai/match_user` `/ai/tts`

---

## 4. agent-v2 工具清单（38 个）

### 4.1 登录 & 身份（3 个）

#### `qingshi_login`
- 触发：auth.json 没有效 token
- 实现：小 HTTP server（127.0.0.1 随机端口 + HTML 表单 + 回调存 auth.json）

#### `qingshi_me`
- 无参数
- execute：读 auth.json → profile(uid) → 输出 uid + 昵称 + 年龄 + 可管理人数 + 云端记录数

#### `qingshi_profile`
- **targetUid?**（不填 = 自己）
- execute：POST `/api/user/get_profile`
- description 铁律：
  ```
  🔴 返回权限字段：
  - manage: true → 当前登录人可以管理此人
  - manage_uids: [uid, ...] → 能管理此人的 uid 列表
  🔴 给某人写记录/改资料前必须先确认 manage=true！
  ```

### 4.2 族谱 & 关系（3 个）

#### `qingshi_family_all`
- **targetUid?**（不填 = 自己）
- execute：POST `/api/user/get_family_layer_deep`
- description 必须包含：
  ```
  🔴 返回字段固定约定：

  parent_family_data = 【targetUid 的父母辈核心家庭】
    parent_uids_list[0] = 父亲 uid
    parent_uids_list[1] = 母亲 uid
    child_uids_list     = 兄弟姐妹（含 targetUid 自己）

  child_family_data[] = 【targetUid 的子女辈，每项是一个核心家庭】
    parent_uids_list = [targetUid, 配偶]
    child_uids_list  = 子女 uid 列表

  🔴 返回纯 uid，不含姓名！
  确认谁是谁时用 qingshi_profile 查姓名。
  ```

#### `qingshi_kinship`
- **双向查询**
  - **方向 A（称谓找人）**：`term="表侄"` + `targetUid?`
    → 宿主 AI 解析称谓成关系链 → 递归 family_all → profile 查姓名
  - **方向 B（两个 uid 对查）**：`otherUid="xxx"` + `targetUid?`
    → 两个 family_all → 宿主 AI 找公共祖先 → 推称谓
- **⚠️ 绝对不能调** `/ai/find_user_by_appellation` 或 `/ai/family_question`

#### `qingshi_family_add`
- **targetUid**（必选，修改谁的族谱）+ **relation**（必选）+ **mode**（必选：qr_invite / uid_direct / virtual_user）
- description 必须写：
  ```
  🔴 这是审批流程，不会立即生效，需要对方确认。
  🔴 用户必须明确选哪种 mode！
  ```

### 4.3 生涯查询（个人 + 组织，共用 3 个工具）

#### `qingshi_career_list`
- **targetUid**（个人时必选）+ **keyword?** **year?** **month?** **eventTag?** **limit?**
- execute：POST `/career/get_career_list` `{ uid: targetUid, keyword, year, event_tag }`
- description：查**个人**生涯

#### `qingshi_career_detail`
- **targetUid** + **eventId**（或 year + keyword 定位）
- execute：POST `/career/get_event`

#### `qingshi_org_career_list`
- **orgId**（必选）+ 同上过滤参数
- execute：POST `/career/get_career_list` `{ of_type: "organization", org_id: orgId, keyword, event_tag }`
- description 铁律：
  ```
  🔴 前置：先调 qingshi_org_list 确认目标 org_id！
  🔴 eventTag 必须从前端 25 个里选（见 lib/event-tags.js）！
  没有 milestone/expansion/team 等组织专用 tag！
  🔴 后端 career_visibility 自动控制可见性（public/members_only/manage_only）
  ```

#### `qingshi_org_career_detail`
- **orgId** + **eventId**
- execute：POST `/career/get_event` `{ of_type: "organization", org_id: orgId, event_id }`

### 4.4 可管理用户 & 资料（3 个）

#### `qingshi_manageable_list`
- 无参数
- execute：
  ```
  1. POST /profile/get_manageable_tmp_user_list → 虚拟用户
  2. POST /api/user/get_family_layer_deep → 族谱里的正式用户
  3. 合并 → 按 manage=true 过滤 → 输出带分类标记（正式/虚拟 + 与我的关系）
  ```

#### `qingshi_profile_update`
- **targetUid?** + 可选字段：`nickname?` `gender?` `birthday?` `avatar?` `bio?`
- execute：POST `/profile/edit_userinfo`
- description：给别人改资料前必须先确认 manage=true

### 4.5 生涯事件直接写（纯文字无图 —— 3 个）

#### `qingshi_event_add`
- **targetUid**（归属人 uid，必选）
- **必填**：`title` + `startDate`
- **可选**：`endDate?` `eventTag?`（必须从 25 个里选） `content?` `isStage?` `location?`
- execute：POST `/career/add_event`
- description 铁律：
  ```
  🔴 直接写入，不走 H5 预览页！
  🔴 AI 调之前必须先跟用户确认内容！
     "我要给 XXX 写一条：'2023 年 6 月退休'，对吗？"
     用户说"对"/"可以"之后才能调！
  🔴 eventTag 必须从前端 25 个里选！不要自己想！
  🔴 有图片的必须走 import 流程，不要用这个工具！
  🔴 给别人写前先确认 manage=true。
  ```

#### `qingshi_event_edit`
- **eventId**（必选）+ 更新字段（同 event_add）
- execute：POST `/career/edit_event`

#### `qingshi_event_delete`
- **eventId**（必选）
- execute：POST `/career/delete_event`

### 4.6 组织管理（6 个）

#### `qingshi_org_list`
- 无参数
- execute：POST `/organization/get_my_org_list`
- description：返回我加入/管理/收藏的所有组织，每个带角色标记（【管理】/【加入】/【收藏】）

#### `qingshi_org_tree`
- **orgId**（必选）
- execute：POST `/organization/orgtree/get_org_tree`
- 宿主 AI 解析 tree JSON → 输出层级文本

#### `qingshi_org_branch`
- **orgId** + **nodeId** + **mode**（parent / children / siblings）
- execute：POST `/organization/orgtree/get_org_tree_branch`

#### `qingshi_org_add_member`
- **orgId** + **anchorUid** + **direction**（parent/child）+ 三种添加方式
- description 铁律：
  ```
  🔴 前置：先调 qingshi_org_list 确认 org_id 且你是 is_org_manager=true！
  🔴 只有组织管理员能调这个工具！
  🔴 direction="child" = 加到 anchorUid 下级；direction="parent" = 加到 anchorUid 上级（一般只在顶层用）
  ```

#### `qingshi_org_remove_member`
- **orgId** + **anchorUid** + **deleteUid** + **direction**
- description 铁律：
  ```
  🔴 移动 = 先 remove 再加 add！没有直接移动接口！
  🔴 AI 必须先跟用户确认再执行！
  ```

#### `qingshi_org_invite_qr`
- **orgId**（必选）
- execute：POST `/organization/orgtree/generate_invite_qrcode`
- 返回：`qr_image: "data:image/png;base64,..."` → agent 渲染在对话里

### 4.7 图片录入（12 个 —— 电脑目录 / 手机上传同一条流水线）

两个入口，一条流水线：
- 电脑目录：`import_local_start`（只复制到临时区，不动用户原文件）
- 手机上传：`import_phone_start` + `import_phone_pull`（下载校验后立即清 OSS staging）

之后的压缩、分组、预览、写入完全一致。

#### `qingshi_import_local_start`
- **path**（必选）+ **targetUid?** + **maxFiles?**
- 执行：POST `/import/session` 建任务 → 复制到 `%TEMP%/qingshi-import/<sid>/originals` → 读 EXIF → 打开预览页
- 🔴 只复制，绝不移动/修改用户原文件
- 🔴 代管场景必须先 `qingshi_manageable_list` 找到 uid 再传 `targetUid`
- 🔴 HEIC/HEIF 跳过并提示导出 JPG
- 🔴 只信 EXIF 拍摄时间；文件名 / 文件修改时间不作为时间依据
- 返回 48 小时间隔的时间候选簇；没有 EXIF 的照片单独列出，必须问用户日期
- 同一天必合并；相邻日期 ≤48h 且主体/地点连续可合并；>48h 拆开；同一天主体差异大允许拆多条

#### `qingshi_import_phone_start`
- **targetUid?**
- execute：POST `/import/phone_start` → 二维码 + 本地预览
- 手机只负责把照片送到 OSS 临时区，不记录逐张图片

#### `qingshi_import_phone_pull`
- **sessionId?** + **waitSeconds?**
- 轮询 `/import/status`（按 OSS prefix 实时列举）→ 下载并校验大小 → 写本地任务 → `/import/cancel` 清 staging

#### `qingshi_import_tools_check`
- **install?**
- 检查/安装 jpegtran（JPEG）与 oxipng（PNG）到插件 `tools/`

#### `qingshi_import_optimize`
- **sessionId?** + **confirm=true** + **install?**
- 只对临时副本做无损压缩，用户原文件不动

#### `qingshi_import_places`
- **sessionId?** + **itemIds?** + **maxPlaces?**
- 用 BigDataCloud 免费反查 EXIF GPS 中文地名，结果缓存到 `state.geocode_cache`
- 反查失败不写地名，绝不编造

#### `qingshi_import_view_images`
- **sessionId?** + **itemIds（1~9）** + **maxSize?**
- 返回缩略图（MCP image content）给模型判断画面主体
- 🔴 仅当宿主模型能识图时调用；不能识图就跳过，直接用时间 + GPS + 用户描述

#### `qingshi_import_existing_events`
- **sessionId?** + **targetUid?** + **startDate?** + **endDate?**
- 查被录入人同期个人生涯事件，返回 event_id / 标题 / 日期 / 标签 / 地点 / 已有图片数
- 🔴 时间重叠 + 地点/主题相似 → 可追加；匹配到多条必须让用户选

#### `qingshi_import_status`
- **sessionId?**
- 任务状态 + `item_id` 清单 + 预览页（每秒自动刷新，卡片可展开，缩略图点开大图，标签可下拉修改）

#### `qingshi_import_classify`
- **sessionId?** + **plannedEvents[]**
- 🔴 每次全量重写，不能只传改动
- 🔴 照片用 `item_id` 关联，eventTag 必须从 25 个里选
- 有 EXIF 的组：日期 / 阶段由插件按照片时间自动校正（≥2 天 → 阶段事件）
- 没有 EXIF 的组：传 `dateSource="user"`，日期必须用户确认
- 追加用 `existingEventId`；`appendModify`：`none` 只加图片 / `dates` 改日期阶段 / `all` 改标题内容标签

#### `qingshi_import_commit`
- **sessionId?** + **confirm=true**
- 插件侧唯一写入路径：逐图上传正式桶（幂等）→ 新建 `/add_event` 或追加 `/edit_event`（target_uid = 任务归属人）
- 追加时合并已有 `media_list`，默认只加图片；`appendModify=dates/all` 才改其它字段
- 全部成功才回填 `/import/session_done`，然后清理临时目录

#### `qingshi_import_cancel`
- **sessionId?** + **removeBackend?**
- 关预览 + 清临时目录；手机任务才调后端 `/import/cancel` 清 staging
- ⚠️ 电脑任务 prefix 为空，禁止调后端 cancel（会清空整个 staging 桶）

### 4.8 H5 打开（1 个）

#### `qingshi_open_h5`
- **route?**（如 `/pages/familytree/familytree`）
- description：浏览用途（看族谱/时间线），不是预览页！

---

## 5. 后端改动清单

| # | 位置 | 改动 |
|---|---|---|
| **1** | `modules/ai_plugin/import_router.py` | 新增 `/import/session`、`/import/session_done`；`phone_start` 二维码指向手机上传页 |
| **2** | `modules/ai_plugin/service.py` | `create_import_session` / `finish_session` / `build_phone_upload_url` |
| **3** | `modules/ai_plugin/service.py` | 手机上传不逐张落库：`phone_complete` 只校验，文件清单按 OSS prefix 实时列举 |
| **4** | `modules/ai_plugin/service.py` | 全链路拒绝 HEIC/HEIF（临时区白名单移除 heic/heif） |
| **5** | `pages/import/phoneUpload.vue` | 手机上传页：选图分批、逐张上传、失败重试、拒绝 HEIC |
| **6** | `db/schema/collections.json` | `import_sessions` 新字段/索引；`import_files` 标记为历史集合 |
| **7** | `modules/ai_plugin/service.py` | 旧 `/import/commit` 已停用（避免静默写入 0 条并清空 staging） |

---

## 6. 开发排期

### Phase 1：底层（lib/）
- `request.js` — Node.js fetch + autoRefresh
- `workspace.js` — auth.json 读写
- `open-browser.js` — rundll32 系统默认浏览器
- `upload.js` — Node http.request PUT 直传 OSS
- `event-tags.js` — 从 useCareerDisplay.js 复制（25 个 tag）

### Phase 2：登录 + 身份 + 族谱 + 资料
- login → me → profile → family_all → kinship → family_add → manageable_list → profile_update

### Phase 3：生涯查询 + 直接写
- career_list（个人）→ career_detail → org_career_list → org_career_detail → event_add → event_edit → event_delete

### Phase 4：组织管理
- org_list → org_tree → org_branch → org_add_member → org_remove_member → org_invite_qr

### Phase 5：图片录入（核心）
- local_start / phone_start + phone_pull → tools_check → optimize
  → classify → status（预览页）→ commit → cancel

---

## 7. 验收标准

| # | 场景 | 验收 |
|---|---|---|
| A1 | 第一次用没 token | login 弹登录页 → auth.json 落盘 |
| A2 | "我是谁" | me 返回 uid + 昵称 + 年龄 + 可管理人数 |
| A3 | "我爸是谁" | family_all → profile → manage=true |
| A4 | 双向 kinship | 称谓找人 + uid 对查 |
| A5 | 可管理用户列表 | manageable_list 返回正式+虚拟合并 |
| A6 | 改资料 | profile_update 修改自己或可管理用户 |
| A7 | 个人生涯关键词查 | career_list(keyword="北京") |
| A8 | 直接写生涯 | event_add（AI 先确认内容）|
| A9 | 组织列表 + 树 | org_list → org_tree → ASCII 树 |
| A10 | 组织加人 | org_add_member 三种模式 |
| A11 | 组织生涯查询 | org_career_list（后端自动权限控制）|
| A12 | 图片录入全链路 | local_start / phone_pull → 分组 → 预览 → 用户确认 → commit |
| A13 | eventTag 不瞎编 | classify 传不在 25 个里的 tag → 本地直接拦截 |
| A14 | 代管归属 | 记录到他人（如父亲）生涯前先 manageable_list，事件写入 target_uid |
| A15 | commit 需确认 | 未传 confirm=true 不允许写入 |
| A16 | staging 清理 | 手机下载校验后立即清 staging；commit 成功后清本地临时目录 |
| A17 | 原文件安全 | 电脑目录只复制，任务结束后用户原目录内容不变 |
| A18 | HEIC 拒绝 | 扫描 / 手机上传 / 后端登记都拒绝 heic、heif |
