# 青史 AI Agent 数据流向说明

> 配套阅读：[PRIVACY.md](PRIVACY.md)（结论与授权）、[README.md](README.md)（安装与使用）。
> 本文描述的是**当前代码实际走的路**，每条链路都标了代码位置，便于核对。

---

## 一、总览

```text
                      ┌──────────────────────────────┐
                      │        你的电脑（本机）       │
                      │                              │
  照片目录（只读）──▶ │ 临时区 originals/ 状态 state │
                      │ auth.json（唯一凭证）         │
                      │ 预览页 / 登录页 127.0.0.1     │
                      └───────┬──────────────┬───────┘
                              │              │
              ①业务请求(Bearer)│              │②媒体上传(表单POST)
                              ▼              ▼
                    ┌──────────────┐   ┌──────────────────┐
                    │ 青史后端 API  │──▶│ 对象存储 OSS      │
                    │ api.iyouwc.cn │   │ （域名由后端签名） │
                    └──────┬───────┘   └────────┬─────────┘
                           │                    │
                           ▼                    │
                    生涯 / 族谱 / 消息 / 胶囊 ◀─┘

   附加出口（都可关闭）：
   ③ BigDataCloud（只有经纬度，默认关闭）
   ④ GitHub Releases（只下载压缩工具二进制，需同意）
   ⑤ 宿主 AI 服务商（工具结果；识图时为 512px 缩略图）
```

---

## 二、逐条链路

### ① 登录（手机号验证码 / 微信扫码）

```text
AI 调用 qingshi_login
  → 本机起登录页 http://127.0.0.1:<随机端口>/
  → 手机号：页面 POST /api/sms_send → 插件 → 后端（发短信）
            页面 POST /api/sms_login → 插件 → 后端（校验）→ 返回令牌
  → 扫码：  页面 POST /api/qr_ticket → 后端（小程序码）
            手机在「青史永存」里确认 → 页面 POST /api/qr_poll → 插件 → 后端 → 返回令牌
  → 写 auth.json（0600）→ 登录页 1.5 秒后关闭
```

- 手机号与验证码只在「本机 → 青史后端」之间传递，不经第三方。
- 扫码确认发生在青史小程序内，插件不接触微信账号信息。
- 代码：`lib/login-server.js`、`lib/login-page.js`、`server.mjs` 的 `qingshi_login`。

### ② 业务读写（生涯 / 族谱 / 组织 / 好友 / 消息 / 分享 / 胶囊）

```text
AI 调用工具 → fetch https://api.iyouwc.cn/<接口>
  头：Authorization: Bearer <access_token>、X-Client-Platform: plugin
  → 后端返回业务数据 → 插件格式化成自然语言 → 返回给宿主 AI
```

- 令牌过期时：先本地判断剩余时间（<10 分钟提前续）→ 调 `/get_token` 刷新 → 失败才提示重新登录（`lib/request.js`）。
- 插件不落盘业务数据，只在内存里格式化后返回。
- 这部分数据**最终会出现在宿主 AI 的对话上下文里**（见 ⑤）。

### ③ 照片整理：电脑目录（不写入源目录）

```text
1. 扫描目录（只读）           lib/local-import.js
2. 复制副本 → <TEMP>/qingshi-import/<session>/originals/
   · HEIC/HEIF 先转 JPG 副本（lib/heic.js），转换中转文件用完即删
3. 读 EXIF（拍摄时间 / GPS / 设备）→ 写入 state.json
4. 按 48 小时聚类 → 本地预览页 http://127.0.0.1:<端口>/?k=<一次性密钥>
5.（可选）无损压缩：本地二进制原地改「副本」            lib/lossless-tools.js
6.（可选）GPS 反查地名：只有经纬度 → BigDataCloud       lib/geocode.js（默认关闭）
7.（可选）识图：512px 缩略图 → 宿主视觉模型             lib/thumbnail.js
8. 逐张上传：
   POST /get_oss_upload_signature  → 拿到 host / object_key / form_data
   POST <host>（multipart，字段名 file）  → 对象存储
   POST /confirm_oss_upload        → 后端入库、结算配额
9. 写入生涯：
   POST /add_event（新事件）或 /edit_event（追加到已有事件，media_list 合并）
   —— 只传媒体 URL / upload_file_id，不传原图
10. 全部成功 → 删除整个临时区；有失败 → 保留以便重试（启动时清 24 小时前的）
```

- 原图**只**经过：你本机 → 青史对象存储。不经过 BigDataCloud，也不交给宿主 AI。
- 用户原始目录全程只读。
- 代码：`lib/local-import.js`、`lib/import-commit.js`、`lib/upload.js`、`lib/heic.js`、`lib/preview-server.js`。

### ④ 照片整理：手机扫码上传

```text
AI 调用 qingshi_import_phone_start → 后端创建任务 → 返回小程序码 / 上传页
  → 手机把照片上传到青史侧暂存（对象存储 staging）
  → AI 调用 qingshi_import_phone_pull → 插件逐个 GET files[].url 下载回电脑
  → 落到 <TEMP>/qingshi-import/<session>/phone-download/
  → 之后完全走 ③ 的第 2 步以后
  → 取消任务时调用后端 /import/cancel 清理暂存区
```

- 注意：这条路**照片会先经过青史侧存储**再回到本机，和「电脑目录」不同。
- 代码：`server.mjs` 的 `qingshi_import_phone_start` / `qingshi_import_phone_pull` / `qingshi_import_cancel`。

### ⑤ 宿主 AI 服务商

```text
工具 return 的内容
  ├── text：姓名、日期、事件内容、族谱关系、消息正文…… → 进入对话上下文
  ├── image：仅识图工具的 512px JPEG 缩略图 → 交给宿主视觉模型
  └── 内部标识块：uid / event_id / share_id 等，仅供后续工具调用
```

- 原图不上送宿主；只有显式调用识图工具时才发送缩略图，且**按照片逐张**先征得同意。
- **留存、训练、日志由宿主 AI 服务商决定，插件无权控制，也无法撤回已进入上下文的内容。**
- 代码：`server.mjs`（各工具返回值）、`lib/thumbnail.js`。

### ⑥ 本地 HTTP 服务（只绑 127.0.0.1）

| 服务 | 用途 | 端口 | 保护 |
|---|---|---|---|
| 登录页 | 输入手机号 / 扫小程序码 | 随机 | 登录成功 1.5 秒后关闭；只监听本机 |
| 预览页 | 看照片分组、改标签前先看效果 | 随机 | URL 带 16 字节一次性密钥；闲置 30 分钟自动关闭 |

- 不对外网开放，不接受局域网其他设备连接。

### ⑦ 外部服务（可关闭）

| 服务 | 发送内容 | 默认 | 关闭方式 |
|---|---|---|---|
| BigDataCloud 逆地理编码 | 经纬度数字（`api.bigdatacloud.net/data/reverse-geocode-client`） | 关闭 | 不设 `QINGSHI_REVERSE_GEOCODE_ENABLE` |
| GitHub Releases | 不发送任何用户数据，只下载 `oxipng` / `jpegtran` 二进制 | 关闭 | 不做「安装工具」的操作 |

### ⑧ H5 页面跳转

打开浏览器访问 `https://qingshi.iyouwc.cn/#/pages/...`，URL 里只带 `event_id`、`uid`、`org_id` 等标识，**不携带令牌**；页面里是否已登录取决于浏览器的登录态。

---

## 三、数据驻留在哪里

| 数据 | 本机 | 青史后端 | 对象存储 | 宿主 AI | 第三方 |
|---|---|---|---|---|---|
| 账号令牌 | 是（auth.json） | 是（签发） | 否 | **否** | 否 |
| 生涯事件 / 族谱 / 消息 | 否 | 是 | 否 | 是（工具结果） | 否 |
| 原始照片 | 是（用户目录 + 临时副本） | 否 | 是（提交后） | **否** | 否 |
| 512px 缩略图 | 是（临时区） | 否 | 否 | **是**（识图时） | 否 |
| 拍摄时间 / GPS | 是（临时区 state.json） | 是（写入事件时随事件） | 否 | 是（工具结果） | 经纬度仅在开关打开时 |
| 地名（反查结果） | 是（临时区缓存） | 是（写入地点时） | 否 | 是 | 否 |

---

## 四、清理与删除边界

| 动作 | 本机 | 后端 | 对象存储 |
|---|---|---|---|
| 删 `auth.json` | 登录态清空 | 不变 | 不变 |
| 删 `QINGSHI_HOME` | 凭证 + 无损工具清空 | 不变 | 不变 |
| 删 `<TEMP>/qingshi-import/` | 未完成任务无法续跑 | 不变（手机任务的暂存区仍在，直到取消） | 不变 |
| 任务提交成功 / 取消 | 临时区自动删除 | 不变（已写事件保留） | 不变（已上传媒体保留） |
| 删除生涯事件 | 不变 | 事件删除（不可恢复；共享事件会连带清除共同经历人的记录） | 媒体文件**不会**自动删除 |
| 在小程序 / H5 里删除 | 不变 | 删除 | 按后端策略处理 |

一句话：**本机清理和服务端删除是两件独立的事**，清本机不会删服务端内容。

---

## 五、默认关闭的能力

1. GPS 逆地理编码（`QINGSHI_REVERSE_GEOCODE_ENABLE`，默认 0）。
2. 无损压缩工具下载（需要你在对话里明确同意）。
3. 照片识图（需要你确认后才发送缩略图）。

---

## 六、如何核对本文

| 结论 | 代码 |
|---|---|
| 只复制、不动原目录 | `lib/local-import.js` 的 `importFromPaths` |
| HEIC 转 JPG 副本 | `lib/heic.js`、`lib/local-import.js` |
| 上传三步链路 | `lib/upload.js` |
| 临时区清理时机 | `lib/import-commit.js`、`server.mjs` 的 `main()` |
| 逆地理编码默认关闭 | `lib/geocode.js` |
| 缩略图 512px JPEG | `lib/thumbnail.js` |
| 预览页一次性密钥 + 30 分钟 | `lib/preview-server.js` |
| 登录页只监听本机 | `lib/login-server.js` |
| 令牌不进输出 | `lib/workspace.js` 的 `info()` |
| H5 跳转不带令牌 | `server.mjs` 的 `buildH5PageUrl` |

如需新增任何外发链路（新的第三方服务、新的上传目标），必须同时更新本文与 [PRIVACY.md](PRIVACY.md)，并在工具描述里说明。
