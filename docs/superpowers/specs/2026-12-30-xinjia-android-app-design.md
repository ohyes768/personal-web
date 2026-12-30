# 「信夹」Android App 产品与交互设计规范

日期：2026-12-30  
适用目录：`apps/clipboard-sync-android`  
状态：端到端设计定稿（后端与 `task-web` 投递接入设计见 [2026-12-30-xinjia-backend-and-taskweb-design.md](file:///F:/personal-projects/personal-web/docs/superpowers/specs/2026-12-30-xinjia-backend-and-taskweb-design.md)）

---

## 1. 产品定位与边界

「信夹」由原有剪贴板同步工具演进为**个人短通知 + 跨端剪贴板**二合一 Android 客户端：

- **信（个人短通知流）**：承接 `task-web` 等私有任务的即时推送，目标是在息屏/锁屏时通过通知、震动与亮屏及时提醒，点击通知直达完整内容；内容定位为**精炼短通知（推荐 ≤200 字轻量 Markdown）**，本地自动保留 **7 天**历史并支持按业务分类查看。
- **夹（跨端剪贴板同步）**：延续现有手机 ⇄ Windows 剪贴板同步与实体 NFC 贴纸一碰即发能力，保持后台无感运行与极简交互。
- **职责边界（不做）**：
  - 不做长文阅读器（长篇资讯与文章流继续留在 `rss-relay`）。
  - 不做重型消息管理（不做搜索、收藏、手动删除、多级文件夹、批注或跨端已读同步）。
  - 不单列「告警」频道或固定分类，分类与提醒强度完全正交。
- **兼容性硬约束**：
  - 包名保持 `cn.duomi77.clipboardsync` 不变，确保已有实体 NFC 贴纸（内含 AAR）及 Keystore 凭据覆盖安装后无损保留。

---

## 2. 视觉系统（纸墨信笺风）

替换当前 `MainActivity.kt` 中硬编码的默认 `lightColorScheme()`，建立自动跟随系统浅色 / 深色模式的主题方案：

| 语义角色 | 浅色模式（纸墨） | 深色模式（炭墨） | 用途 |
| :--- | :--- | :--- | :--- |
| 页面画布（Canvas） | `#F7F5F0` | `#161614` | 页面背景，低刺激暖纸 / 柔炭黑 |
| 卡片表面（Surface） | `#FFFFFF` | `#201F1D` | 消息卡片、设置卡片、详情纸面 |
| 次级表面（Surface Variant） | `#F0EDE6` | `#2A2825` | 静默标签、引用底色、行内代码底色 |
| 主文字 / 次文字 / 弱文字 | `#1C1B18` / `#57534E` / `#8A847C` | `#ECE9E2` / `#ABA59B` / `#78736B` | 标题、摘要、时间与留存说明 |
| 细分隔线（Outline） | `#E7E2D8` | `#302E2A` | 卡片描边、区块分割 |
| 主色（Indigo） | `#33528A`（浅底 `#EBF0F8`） | `#88A9E2`（浅底 `#232E42`） | 选中态 Tab/筛选胶囊、普通未读点、链接与开关 |
| 强调色（Vermilion） | `#C84031` | `#E56B5D` | 未读徽标、`urgent` 强提醒未读点、错误提示 |
| 在线色（Jade） | `#2E7D5B`（浅底 `#E8F4EE`） | `#57B48A`（浅底 `#1D3329`） | 后台通道在线灯、NFC 已绑定状态 |

---

## 3. 信息架构与页面设计

### 3.1 顶层外壳

- **共用顶栏**（消息 / 剪贴板两 Tab 共享）：
  - 左侧：应用名「信夹」。
  - 右侧：**连接状态胶囊灯**（翠绿「在线」 / 琥珀「重连中」 / 朱红「已暂停或失败」，点击展开轻量状态横幅并支持一键重试或恢复）+ **齿轮图标**（进入「设置」二级页）。
- **底部双 Tab 栏**：
  - `消息`（默认落点，未读数 > 0 时显示小红点数字徽标）
  - `剪贴板`
- **返回与直达行为**：
  - 从详情页/设置页按系统返回键回到来源 Tab；从非默认 Tab 按返回键可退出或先回默认 Tab（遵循 Android Compose 标准返回栈）。
  - 点击系统通知打开 App 时，直接进入对应 `message_id` 的消息详情页；从详情页点返回回到「消息」Tab。

### 3.2 「消息」Tab（极简通知流）

- **顶部筛选栏**：
  - 左侧可横向滚动筛选胶囊：`全部`、`未读（N）`，其后按最近消息动态列出所有非空业务 `channel`（如 `任务`、`投资`、`生活`、`简报`、`私密`），App 端不硬编码任何固定分类名，也不单列「告警」。
  - 右侧轻量文字按钮：`全部已读`（无未读时置灰禁用）。
- **时间线列表**：
  - 按 `created_at` 倒序平铺全部消息卡片，支持下拉刷新手动触发一次增量补拉。
  - 单张卡片展示：频道标签 + 未读小圆点（`urgent` 未读用朱红点，`normal`/`silent` 未读用靛蓝点；已读卡片整体略降对比度）+ 相对/绝对时间（当天 `HH:mm`，昨天 `昨天 HH:mm`，更早 `M/d HH:mm`）+ 标题（`sensitive = true` 时前置锁图标）+ 最多 2 行纯文本摘要。
  - 列表尾部轻提示：`仅保留最近 7 天消息 · 超期自动清理`。
- **空状态**：
  - 未配置消息通知主题时，给出明确引导卡片（跳转设置页配置）。
  - 当前分类无消息时，展示简洁空态文案。

### 3.3 消息详情页

- **顶栏**：返回按钮 + 右上角「复制正文」按钮（点击复制原始 Markdown 或纯文本并提示「已复制」）。
- **内容区（纸面卡片）**：
  - 元信息行：业务频道标签 + 提醒方式标签（`响铃亮屏` / `震动亮屏` / `静默入箱`）+ 可选 `锁屏脱敏` 标签 + 到达时间。
  - 标题 + 轻量 Markdown 渲染正文：支持标题、加粗/斜体、无序/有序列表、引用块、行内代码与代码块、可点击外链（调用系统默认浏览器打开）；短消息（≤200 字）一屏舒适阅读，偶发较长内容平滑垂直滚动且不截断。
- **底部脚注**：来源任务标识（`source`）与剩余清理天数（如 `7 天后自动清理`）。
- **已读联动**：进入详情页即立刻将本地 `read_at` 置为当前时间，并自动清除通知栏中对应的单条通知。

### 3.4 「剪贴板」Tab（克制极简三件套）

保持原有工具的克制体验，不堆砌低频操作：

1. **「自动写入剪贴板」开关卡片**：
   - 仅控制电脑发来剪贴板时是否自动写入手机剪贴板。
   - 副标题明确说明：「关闭后不影响接收「消息」推送」。
   - 与底层后台长连接解耦：后台长连接由全局后台服务维持，关闭此开关不会断掉消息推送。
2. **最近同步区块**：延续现有 `RecentSyncSection`，保留最近 5 条记录、点击展开短暂预览与「清空」按钮。
3. **NFC 贴纸入口**：保留现有单行入口（显示 `已绑定` / `未绑定`，点击进入 `TagManagerScreen`）。

> 手动发/收剪贴板与诊断日志保持在「设置 → 诊断」内，不占用主界面空间。

### 3.5 「设置」与「诊断」二级页

- **连接配置**：
  - 复用现有服务器地址、手机令牌、ntfy 地址、剪贴板主题（`ntfyTopic`）、ntfy 订阅令牌。
  - 新增可选字段：**消息通知主题（`notifyTopic`）**。留空时仅启用剪贴板同步，不拉取消息、不订阅消息主题，确保向后兼容。
  - 后台服务总开关：允许在设置页显式暂停/恢复整个「信夹」后台常驻通道（剪贴板与消息一并停启）。
- **HyperOS 提醒与保活自检区块**（纯客户端本机状态检测 + 快捷跳转）：
  - 通知权限（`POST_NOTIFICATIONS`）状态与授权入口；
  - 提醒渠道快捷入口（跳转系统「信夹」通知类别设置，便于开启锁屏通知与息屏亮屏）；
  - 省电策略提示与快捷跳转（`ACTION_IGNORE_BATTERY_OPTIMIZATION_SETTINGS` / 应用详情页，指引选择「省电策略 → 无限制」）；
  - 「ntfy 通知补收（可选）」入口（从原首页迁移至此，保持现有逻辑与隐私说明）。
- **诊断入口**：保留现有 `DiagnosticsScreen`（版本信息、手动发/收剪贴板、100 条环形诊断日志，新增消息同步阶段日志，严禁记录消息正文、令牌和主题名）。

---

## 4. 通知提醒与后台通道架构

### 4.1 单连接双主题分流（零新增常驻连接）

继续复用 `ReceiveService` 维护的唯一一条 `OkHttpNtfyStream` 长连接：

- **主题拼接**：当 `ntfyTopic` 与 `notifyTopic` 均非空时，按 `ntfy` 原生逗号语法订阅 `GET {ntfyUrl}/{ntfyTopic},{notifyTopic}/json`；仅配置其一时只订阅对应主题。
- **事件路由**（基于已解析的 `NtfyEvent.Message.topic`）：
  - `topic == ntfyTopic`：仅在 `clipboardAutoWrite == true` 时进入原 `ReceiveEngine`（保持锁屏延后写入、解锁补查、5 分钟过期等既有规则不变）。
  - `topic == notifyTopic`：**不受锁屏状态限制**，立即触发 `MessageSyncEngine.syncOnce()` 拉取新消息并发送系统通知。
- **补查触发点**：
  - 长连接首次连上 / 断流重连成功时，同步触发一次 `MessageSyncEngine.syncOnce()`；
  - `NtfyNotificationListener` 备用补收触发时，同样同时补查剪贴板（若开启）与消息增量；
  - 锁屏解锁或 App 切回前台时，静默补拉一次消息增量确保无遗漏。

### 4.2 系统通知分级、亮屏与锁屏脱敏

创建两个高优先级用户通知渠道（加上现有低优先级常驻服务渠道与异常恢复渠道）：

| `priority` | Android 通知渠道 | 行为 |
| :--- | :--- | :--- |
| `urgent` | `xinjia_msg_urgent`（`IMPORTANCE_HIGH`） | 响铃 + 震动 + 锁屏亮屏横幅（需在 HyperOS 系统设置开启信夹的锁屏通知与通知亮屏） |
| `normal` | `xinjia_msg_normal`（`IMPORTANCE_HIGH`，默认静音 + 震动） | 震动 + 锁屏亮屏横幅，可在系统渠道页自行开启声音 |
| `silent` | 不发送系统通知 | 仅静默写入本地数据库并刷新未读数 |

- **通知文案与隐私**：
  - 默认（`sensitive = false`）：`subText` / 标题前缀体现业务频道（如 `信夹 · 投资`），标题显示 `title`，正文显示 `summary`（或从 `body` 去除 Markdown 标记截取前 80 字），`VISIBILITY_PUBLIC`。
  - 私密（`sensitive = true`）：使用 `Notification.VISIBILITY_PRIVATE` + `publicVersion`；锁屏态仅显示 `信夹 · {channel}` / `收到 1 条私密消息，解锁后查看`，解锁后展示完整标题与摘要。
- **点击直达**：每条通知使用独立 `requestCode`（基于消息 `id` 哈希）创建 `PendingIntent` 指向 `MainActivity`（携带 `EXTRA_OPEN_MESSAGE_ID`），点击直接打开该消息详情页并自动取消通知。
- **批量补拉防连震**：单次 `syncOnce()` 拉回多条未读新消息时：
  - 所有 `urgent` 消息均正常提醒；
  - 若存在多条 `normal` 消息，仅对最新一条触发震动/提醒，其余 `normal` 消息静默补发或设置 `setOnlyAlertOnce(true)`，避免解锁或网络恢复时连续震动轰炸。

### 4.3 本地存储与 7 天留存

采用 Android 原生 `SQLiteOpenHelper`（避免引入重型 ORM 依赖，保持 APK 精简）维护单张表 `messages`：

- 字段：`id TEXT PRIMARY KEY`、`channel TEXT NOT NULL`、`priority TEXT NOT NULL`、`sensitive INTEGER NOT NULL`、`title TEXT NOT NULL`、`summary TEXT NOT NULL`、`body TEXT NOT NULL`、`source TEXT NOT NULL`、`created_at INTEGER NOT NULL`（epoch ms）、`read_at INTEGER`（可空，NULL 表示未读）。
- 索引：`idx_messages_created_at (created_at DESC)`、`idx_messages_channel_created_at (channel, created_at DESC)`。
- 游标持久化：在本地保存 `last_message_cursor`（最近一次成功拉取的服务端游标/最大时间戳），用于增量拉取。
- 清理策略：每次 `syncOnce()` 与 App 冷启动时执行 `DELETE FROM messages WHERE created_at < (now - 7 days)`；消息按 `id` 做 `INSERT OR IGNORE`，确保网络重放与多通道补收绝不重复入库或重复弹窗。

### 4.4 轻量 Markdown 渲染选型

正文以 ≤200 字短通知为主，需支持标题、加粗/斜体、列表、引用、行内代码、代码块与可点击外链（支持表格兜底）：

- 优先评估轻量 Compose Markdown 库（如 `multiplatform-markdown-renderer-m3` 或 `compose-markdown`），或针对上述子集实现无外部重依赖的 `AnnotatedString` + Compose 块级渲染器（与现有零重依赖风格一致，且视觉可与纸墨主题像素级贴合）。具体库选型在制定实现计划时按编译体积与 Compose BOM `2025.05.01` 兼容性敲定。

---

## 5. 客户端反推的最小后端契约

按“提醒与正文分离”的安全原则，后端仅需提供 1 个唤醒约定 + 1 个增量拉取端点，不维护手机端已读状态：

### 5.1 ntfy 唤醒约定

- 目标主题：`{notifyTopic}`（独立于剪贴板主题，沿用只读订阅令牌）。
- 载荷：固定短信号 `message_available`（绝不含消息标题、正文或令牌）。

### 5.2 增量拉取接口

- 请求：`GET {serverUrl}/api/v1/messages?since={cursor}&limit=50`
  - 鉴权：`Authorization: Bearer {phoneToken}`（默认复用 `serverUrl` 与 `phoneToken`；若后续后端确定独立部署，客户端再决定通过反代同域路由还是增加独立端点配置）。
  - 规则：不跟随重定向、Release 强制 `https://`、响应带 `Cache-Control: no-store`。
- 响应 `200 OK`（`application/json; charset=utf-8`，按服务端单调游标升序返回）：

```json
{
  "cursor": "inst_9f2a1c4b:42",
  "has_more": false,
  "messages": [
    {
      "id": "msg_01J...",
      "channel": "投资",
      "priority": "normal",
      "sensitive": false,
      "title": "今日新股申购：沪市 1 只",
      "summary": "申购代码 787xxx · 发行价 28.40 元 · 15:00 前完成。",
      "body": "**科创板新股**今日开放申购：\n- 申购代码：`787xxx`\n- 发行价：**28.40 元**",
      "source": "a-stock-push",
      "created_at": "2026-12-30T00:30:00Z"
    }
  ]
}
```

  - 当 `has_more == true` 时客户端连续分页拉取直至 `false`；每次成功写入本地 SQLite 后持久化最新的不透明 `cursor`。

- 字段约束：
  - `id`：全局唯一非空字符串，客户端按此幂等去重；
  - `channel`：业务分类展示名（非空短词，如 `任务`、`投资`、`生活`、`简报`、`私密`），客户端动态聚合；
  - `priority`：`urgent` | `normal` | `silent`（未知值客户端回退为 `normal`）；
  - `sensitive`：布尔值，缺省 `false`；
  - `summary`：可选，缺省时客户端自动对 `body` 去 Markdown 语法截取前 80 字；
  - `body`：UTF-8 Markdown 正文，推荐 ≤200 字，客户端单条接收上限放宽至 16 KiB 防偶发长日志截断；
  - `source`：来源任务名（可选，空则不显示脚注来源）；
  - `created_at`：RFC 3339 UTC 时间戳，服务端同样保留最近 7 天数据。

---

## 6. 现有代码改造落点

| 模块 | 现有文件 | 变更要点 |
| :--- | :--- | :--- |
| 主题与导航 | `MainActivity.kt` | 纸墨信笺主题（跟随系统深浅色）；双 Tab `AppScaffold` + 共用顶栏状态灯；处理通知直达 `EXTRA_OPEN_MESSAGE_ID`（与现有 HyperOS NFC AAR 启动逻辑互不干扰） |
| 配置存储 | `storage/CredentialStore.kt`、`background/ReceiveState.kt` | `Settings` 增加 `notifyTopic`；拆清 `backgroundEnabled`（全局通道开关）与 `clipboardAutoWrite`（剪贴板独立写入开关） |
| 长连接分流 | `network/NtfyStream.kt`、`network/NtfyEvents.kt`、`sync/AutoReceiveLoop.kt`、`background/ReceiveService.kt` | 支持逗号多主题订阅与按 `topic` 分流；消息通道不受锁屏限制 |
| 消息拉取与存储 | 新增 `messages/` 包（`MessageApi.kt`、`MessageStore.kt`、`MessageSyncEngine.kt`、`MessageNotifier.kt`） | 增量拉取、SQLite 7 天留存与去重、三档渠道通知与锁屏脱敏、批量防连震 |
| 界面页面 | `ui/Screens.kt` + 新增 `ui/MessageScreens.kt`、`ui/Theme.kt` | 拆出「消息」列表页与 Markdown 详情页；精简「剪贴板」Tab；「设置」页增加 `notifyTopic` 与 HyperOS 提醒/保活自检入口 |

---

## 7. 后续实测与演进门禁

- **后端归属与 `task-web` 投递接入（已定稿）**：详见 [2026-12-30-xinjia-backend-and-taskweb-design.md](file:///F:/personal-projects/personal-web/docs/superpowers/specs/2026-12-30-xinjia-backend-and-taskweb-design.md)（独立 Go 服务 `backend/xinjia-inbox` + Nginx 同域挂载 `GET /api/v1/messages` + `task-web` 统一 `deliver: kind: xinjia` + 首批最小试点 `a-stock-push` / `hk-stock-push`）。
- **HyperOS 24 小时息屏实测（待上线试点后执行）**：验证「省电无限制 + 自启动 + 多任务加锁 + 通知亮屏」下息屏 1~2 小时与 Wi-Fi/5G 切换后的实际推送延迟；达标后再批量迁移其余任务，若存在深度冻结延迟再单独评估为 `urgent` 消息增加飞书脱敏兜底。
