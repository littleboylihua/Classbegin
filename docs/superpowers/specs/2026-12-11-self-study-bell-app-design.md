# 自学作息与智能排课 APP（暂定名：ClassBegin / 自学铃）方案与架构设计

- **日期**：2026-12-11
- **项目定位**：面向自学者的“学校式作息课表 + 准时打铃 + AI 智能排课与自律复盘”手机端应用（**AI 应用开发方向求职作品集项目**）
- **状态**：已批准（2026-12-11）

---

## 1. 背景、意图与“为什么做”

### 1.1 用户痛点与产品愿景
独自在宿舍、家中或自习室自学的同学，核心痛点往往不是缺资料，而是缺少学校里**确定的作息边界与学习仪式感**——容易起晚、学习节奏松散、不知道每个时段具体学什么，久而久之自律崩盘。

本产品把学校的**作息时间表、自定义周课程表、准时上下课铃声**搬到手机上，帮助自学者建立自律自控；同时通过独立的 **Python AI 引擎** 解决自学者“不会把考纲/教材拆解进每天 8 小时课表”“计划调整麻烦”“拖延缺乏复盘”的问题。

### 1.2 项目定位与真实目的（用户已拍板）
- **核心用途**：作为 **AI 应用开发方向求职作品集项目**，当前没有应用商店正式上线或商业化计划。
- **预算与形态**：采用**第一档（纯本地离线优先 + 零固定服务器成本）**策略——手机端核心作息与打铃 100% 离线运行；Python AI 引擎运行在本地开发机（或免费层）用于开发与面试演示，仅消耗极少量大模型 API 测试 Token 费用。

---

## 2. 目标、非目标与反目标

### 2.1 目标（Goals）
1. **完整的学校式全天作息与自定义固定周课表**：
   - 单节课时长默认 **50 分钟**（支持用户全局或单节自定义）。
   - 每天学习课时默认 **8 课时**（支持自定义）。
   - 全天作息默认涵盖 **起床、早餐时间、早读时间、上午课程、午餐时间、午休、下午课程、晚餐、晚自习** 共 9 个核心时段，所有时段名称、顺序、起止时长与是否响铃均可自定义。
   - 采用**固定周一至周日 7 天循环课表**，按天配置具体自学课程内容（科目、章节/任务、来源章节标签、颜色、备注）。
2. **可靠、准时的校园通知铃声体验**：
   - 设定完成后，到点通过系统精确闹钟唤醒并播放自定义**上课铃声**与**下课铃声**（单次响铃，遵循手机静音/震动模式，在图书馆/自习室不打扰他人）。
3. **具备真实工程深度的 AI 应用能力（求职核心亮点）**：
   - **大纲/教材拆解与任务池（Structure-Aware RAG）**：上传考纲或教材（PDF/Markdown/TXT），提取章节树与本地向量索引，将学习内容拆解为 50 分钟粒度的“大纲任务池（Syllabus Backlog）”并标注来源章节。
   - **强约束智能排课 Agent（Structured Output + 确定性校验 + 自纠错循环）**：结合当前作息骨架与大纲任务池，自动生成无冲突的本周 7 天排课提案。
   - **自然语言动态调课（Tool Calling）**：用口语修改作息或课表（支持区分“修改整套模板”或“仅修改某一天”）。
   - **自律出勤复盘（Memory + Reflection）**：基于每日本地打卡与完成度记录，周期性分析拖延/低效时段，输出复盘报告与可一键应用的下周课表微调提案。
   - **自动化 AI 评测套件（Eval Suite）**：量化输出 Schema 合规率、排课无冲突率、自纠错恢复率、Tool Calling 参数准确率及延迟/Token 成本，用于面试展示与多模型横向对比。

### 2.2 非目标（Non-Goals，V1 明确不做）
- 不做按真实日历日期绑定的多周跨月排课日历（采用更贴近学校习惯的固定 7 天循环课表 + 独立大纲任务池）。
- 不做穿透系统静音/勿扰模式的定制 Android 全屏闹钟服务（采用遵循静音/震动的高优先级自定义铃声通知）。
- 不做用户注册/登录、不做云端多设备实时同步、不做联网自习室或社交打卡社区。
- 不做应用商店上架合规流程（软著、APP 备案、Apple 开发者年费）、不做商业化。
- 不要求在 Windows 主机本地编译 iOS 真机包（代码保持 React Native 跨端兼容，本地开发与演示以 Android 模拟器/真机为主）。

### 2.3 反目标（Anti-Goals，即使跑通也算失败的情况）
- **定时触发不可靠**：手机在正常响铃模式下锁屏或退后台却漏响、严重延迟响铃，破坏“学校作息”的信任感。
- **AI 幻觉破坏本地课表**：LLM 生成重叠时间段、负数时长、丢失生活时段或非法槽位 ID 并直接覆盖本地数据。
- **离线不可用**：Python AI 服务未启动或手机断网时，导致看课表、倒计时、打卡或打铃等基础功能不可用。
- **沦为“套壳聊天框”**：AI 只吐一段纯文字建议让用户手动抄写，缺少结构化落库、确定性校验与量化评测。

---

## 3. 现实约束（Constraints）

1. **开发环境**：主机为 **Windows**，本地直接运行 Python FastAPI 后端与 Android 模拟器/真机（USB 或局域网联调）；无本地 Mac/Xcode 环境。
2. **零固定运维成本**：不租用常驻付费云服务器；大模型调用通过 **OpenAI 兼容协议**统一适配（支持 DeepSeek、通义千问、OpenAI 或本地 Ollama），密钥存放在 Python 后端本地 `.env`。
3. **Android 系统定时与权限要求**：
   - Android 12+（API 31+）需引导开启精确闹钟权限（`SCHEDULE_EXACT_ALARM`）；
   - Android 13+（API 33+）需请求通知权限（`POST_NOTIFICATIONS`）；
   - 国产 ROM 需提供应用内“准时打铃权限自检页”，引导关闭省电限制；同时明确提示用户：因铃声遵循系统静音/勿扰设置，若夜间依赖 07:00 起床铃需关闭勿扰或保持通知音量开启。

---

## 4. 方案比选与选型决定（Approaches）

我们评估了三条面向 AI 应用开发求职的架构路线（排除了完全不含 AI 的纯传统工具方案，因其与求职定位错位）：

| 方案 | 核心架构 | 优点 | 取舍与局限 |
| :--- | :--- | :--- | :--- |
| **方案一（已选定）**：React Native 离线底座 + Python FastAPI AI 引擎 | 手机端本地 SQLite + 系统级精准打铃（100% 离线）；AI 排课/RAG/Tool Calling/复盘/Eval 独立在 Python FastAPI 后端 | **与 AI 应用开发岗 JD 高度重合（Python + TypeScript + Agent + RAG + Eval）**；打铃与 AI 解耦、断网不丢铃；零服务器费 | 需维护手机端与 Python 后端两套工程；使用 AI 功能时需连通后端 |
| **方案二**：纯手机端 APP 直连大模型 API（BYOK） | 仅一套跨端代码直连 OpenAI 兼容 API | 开发最快；单手机随时独立演示 | AI 逻辑在客户端而非 Python，难承载文档 RAG 与后端级 Eval 体系 |
| **方案三**：Android 原生（Kotlin）+ 端侧小模型 | Kotlin 原生闹钟 + 本地 1.5B~3B 端侧模型 | 完全离线零 Token 费 | 端侧小模型多约束排课稳定度低、开发重心偏离通用 AI 应用开发 |

**最终决定**：用户选定 **方案一**，并确认手机端采用 **React Native（Expo Development Build + TypeScript）**。

---

## 5. 核心产品与领域模型设计

### 5.1 两层时间模型 + 独立大纲任务池
1. **作息模板层（ScheduleTemplate）**：定义一天的作息骨架（支持多套模板，如“默认工作日”“周末轻量日”，周一至周日各自绑定一套模板）。
   - 由按时间递增、互不重叠的 **时段块（TimeBlock）** 构成：
     - `routine`（生活/常规时段）：起床、早餐时间、午餐时间、午休、晚餐。默认起床与午休结束开启提示铃，其余静音，均可自定义。
     - `class_slot`（学习课时槽）：隶属于“早读时间”“上午课程”“下午课程”“晚自习”。每节正课默认 **50 分钟上课 + 10 分钟课间休息**（架构师默认提案，支持一键全局修改或单节微调），起止分别触发上课铃与下课铃。
   - **共享模板修改作用域与课表保护（架构师默认决策）**：
     - 当修改某个被多天共用的模板（例如 Mon–Fri 共用“默认工作日”）时，界面与 AI 工具均显式支持 `scope: "template" | "day_only"`：
       - `template`：修改该共享模板，绑定此模板的所有星期同步生效；
       - `day_only`：系统自动克隆当前模板为该日专属副本（如“周三自定义”）并重新绑定 `weekday_template_map`，避免改周三误伤周一/二/四/五。
     - 当模板切换或单日课时数调整时，原有课程内容按当天的 `slot_index`（第 1 节、第 2 节…）顺序自动保底映射，而非级联删除；若新模板节数少于原课程数，多余课程保留在当日“暂存溢出列表”提示用户重新安排，绝不静默丢数据。
2. **固定周课程表层（WeeklyAssignment，用户选定 1A）**：
   - 维护**周一至周日（1~7）循环课表**，每条记录按 `(day_of_week, slot_index)` 绑定当天的第 N 节课时槽，记录科目名、具体学习任务、颜色标签、备注，以及轻量级的 `source_ref` 字符串（如“高数第2章 2.1 导数定义”，离线点开课表即可查看出处）。
3. **独立大纲任务池（Syllabus Backlog，存放于 Python 后端）**：
   - 上传的长周期考纲/教材被拆解为按顺序排列的 50 分钟学习单元列表（含状态 `pending` / `scheduled` / `completed`）。
   - AI 排课时从任务池中按用户当前进度抽取本周需要学习的单元，填入 7 天循环课表；用户完成本周学习并复盘后，将已完成单元标记完成，再拉取下一批任务滚动更新下周课表。

#### 默认一天作息排布（8 课时，每节 50 分钟 + 课间 10 分钟，架构师默认提案，支持全自定义）

```text
07:00 - 07:15  [起床]     起床铃（单次通知铃）
07:15 - 07:45  [早餐时间] 30分钟（静音）
07:45 - 08:20  [早读时间] 35分钟（起止打铃，可自定义开关）
08:30 - 11:20  [上午课程] 第1节 08:30-09:20 | 课间10分 | 第2节 09:30-10:20 | 课间10分 | 第3节 10:30-11:20  (3课时)
11:30 - 12:30  [午餐时间] 60分钟（静音）
12:30 - 13:50  [午休]     80分钟（13:50 预备铃）
14:00 - 16:50  [下午课程] 第4节 14:00-14:50 | 课间10分 | 第5节 15:00-15:50 | 课间10分 | 第6节 16:00-16:50  (3课时)
17:00 - 18:30  [晚餐]     90分钟（静音）
18:30 - 20:20  [晚自习]   第7节 18:30-19:20 | 课间10分 | 第8节 19:30-20:20  (2课时)
```

- **联动重算规则（架构师提案）**：修改全局默认单节时长（如 50→45 分钟）或课间时长时，支持一键顺延重排上午/下午/晚自习时段，若与午餐/晚餐时间重叠则高亮拦截并提示调整。

### 5.2 教室状态屏与自律出勤闭环（架构师提案）
- **今日教室屏（主 Tab）**：模拟教室电子课表与黑板倒计时，展示当前时段/科目/任务、剩余倒计时、下一节预告与今日进度条。
- **轻量打卡闭环**：
  - 上课铃响后可一键“准时入座（签到）”，记录是否准点/迟到分钟数；
  - 下课铃响后弹出轻量卡片，标记本节完成度（`completed` / `partial` / `missed`）并可选填一句卡点备注；
  - 本地实时汇总“本周出勤率与有效学习课时”，同时作为 AI 周复盘 Agent 的结构化输入。

### 5.3 通知型校园铃声与可靠调度机制（用户选定 2A）
- **铃声行为**：采用**通知型校园铃声**——到点通过系统精确闹钟触发高优先级本地通知，播放内置的自定义校园铃声音频（单次约 5~10 秒，内置 4 类免版权音效：上课铃、下课铃、预备/起床铃、柔和提示铃），**遵循系统静音/震动与勿扰设置**，适合图书馆与自习室环境；支持全局“今日暂停打铃（放假模式）”开关。
- **48 小时滚动事件队列（Rolling Queue）**：
  - 纯 TypeScript 调度引擎基于周一~周日作息与课表，计算未来 **48 小时内**所有响铃事件（精确毫秒时间戳、对应 Android Notification Channel ID、标题如“第 2 节上课：高等数学”）。
  - 在课表/作息变更、应用冷启动、跨午夜、时区变化或设备重启后，幂等清空旧定时任务并重新注册最新 48 小时队列。
- **前后台防双响**：
  - APP 处于前台时：由 `expo-av` 直接播放音频并展示课中横幅动效，抑制系统通知重复发声；
  - APP 处于后台或锁屏时：由 `@notifee/react-native`（Android `AlarmManager` 精确触发 + 自定义 `raw` 声音通知渠道）准时响铃。

---

## 6. 整体系统架构

```mermaid
flowchart TB
    subgraph Mobile["手机端 App (React Native + Expo Dev Build + TypeScript, Offline-First)"]
        UI["UI 页面层\n今日教室屏 / 周课表 / 作息与铃声设置 / AI助手与Diff预览 / 出勤统计"]
        Engine["纯函数调度引擎 (Pure TS, 高单测覆盖)\n时间轴计算 / 冲突校验 / 48h 铃声事件生成 / slot_index 保底映射"]
        Bell["原生通知铃声桥接\n@notifee/react-native (Android AlarmManager 精确触发 + 自定义铃声通道)\n+ expo-av (前台播音) + 权限自检页"]
        DB[("手机本地 SQLite (权威数据源)\n作息模板 / 周课表 / 出勤日志 / 回滚快照")]
        Sync["AI 同步客户端\nHTTP + SSE / 在线探测与离线降级 / Diff 预览与事务写入"]
    end

    subgraph Backend["Python AI 引擎 (FastAPI + Python 3.11+, 本地运行/零服务器费)"]
        API["FastAPI 接口层\nREST + SSE 流式响应"]
        RAG["Structure-Aware RAG 模块\nPDF/MD/TXT 目录树提取 + 章节切块 + 本地向量检索 (≤20MB/300页)"]
        Agent["排课与调课 Agent 工作流 (LangGraph)\nPlan -> Deterministic Verifier -> Self-Repair (≤3次)\n+ 沙盒 Tool Calling 自然语言编辑"]
        Reflect["自律复盘 Agent\n出勤日志确定性聚合 + 诊断与下周调课提案"]
        PyStore[("后端本地存储\nSQLite (大纲任务池/多轮会话) + 本地向量库 (Chroma/sqlite-vec)")]
        Eval["自动化评测套件 (Pytest Eval)\nSchema合规率 / Pass@1 / Pass@Repair / Tool准确率 / 多模型对比"]
    end

    LLM["外部大模型 API (OpenAI 兼容协议)\nDeepSeek / 通义千问 / OpenAI / 本地 Ollama"]

    UI --> Engine
    Engine --> DB
    Engine --> Bell
    UI --> Sync
    Sync --> DB
    Sync -- "局域网 HTTP/SSE (离线不影响本地功能)" --> API
    API --> RAG
    API --> Agent
    API --> Reflect
    RAG --> PyStore
    Agent --> PyStore
    Agent --> LLM
    Reflect --> LLM
    Eval --> Agent
```

### 6.1 数据归属边界（架构师默认决策）
为兼顾“手机 100% 离线可用”与“Python 端展现完整 RAG/Agent 工程能力”，数据归属明确划分：
- **手机端 SQLite（离线权威源）**：拥有全部作息模板、时段块、周一~周日课表（含轻量 `source_ref` 章节出处文本）、每日出勤打卡日志、以及操作回滚快照。断开后端后所有课表查看、手动编辑、打卡和打铃完全不受影响。
- **Python 后端本地存储（AI 工作区）**：拥有上传的原始学习文档、解析后的大纲章节树与“大纲任务池（Syllabus Backlog）”进度、本地向量索引（Chroma 或 `sqlite-vec`）、以及 AI 多轮调课会话历史。手机端在联网进入“AI 助手 / 大纲管理”页面时实时拉取。

### 6.2 Python AI 引擎核心亮点（求职面试核心）

1. **确定性校验与自纠错排课闭环（Plan → Verify → Repair）**：
   - 使用 LangGraph 编排显式状态机，LLM 通过 Pydantic Structured Output 输出 `SchedulePlanProposal`（变更 Diff + 理由 + 引用的任务池 ID）。
   - 纯 Python **Deterministic Verifier** 强制校验：`0 ≤ start_min < end_min < 1440`、单日时段零重叠、目标 `slot_index` 合法、未误删受保护生活时段、总课时符合约束。
   - 若不通过，将精确错误列表回传 LLM 定向修复（最多 3 次）；仍失败则安全报错，绝不向客户端返回脏数据。
   - 手机端收到提案后展示 **旧课表 vs 新课表 Diff 预览**，用户点击确认才先保存 `schedule_snapshots` 快照、再事务写入 SQLite 并刷新 48h 铃声队列，随时支持**一键撤销**。
2. **结构感知大纲 RAG（Structure-Aware RAG，架构师默认决策）**：
   - 兼容**简短考纲/路线图（1~10 页）**与**完整教材/讲义 PDF（上限约 20MB / 300 页）**。
   - 优先解析 PDF 目录树（PyMuPDF TOC）或 Markdown 标题层级，按章节语义切块并写入带章节元数据的本地向量库；拆解任务时既能按目录结构快速生成 50 分钟粒度学习单元，也能在细分难点章节时检索正文上下文避免凭空编造。
3. **沙盒化自然语言调课（Tool Calling）**：
   - 原子工具集：`inspect_schedule`、`update_time_block(scope, ...)`、`batch_update_class_duration(scope, duration_min, break_min)`、`assign_course(day, slot_index, ...)`、`swap_courses`、`clear_slot`、`pull_syllabus_tasks`。
   - 所有工具仅修改后端的**内存沙盒副本**，执行完经过 Verifier 校验后，打包成一份统一的 `SchedulePlanProposal` 返回给手机端预览确认。
4. **出勤记忆与自律复盘（Memory + Reflection）**：
   - 先用确定性 Python 代码对手机传来的近 7~14 天 `attendance_logs` 做客观统计（分时段准点率、分科目完成率、高发迟到/未完成时段），再由 LLM 结合用户备注产出结构化诊断与可直接应用的下周课表微调提案（同时提示可将已学完的任务池节点标记完成）。
5. **离线自动化评测套件（Eval Suite）**：
   - 准备 30~50 条带标准断言的测试集（覆盖标准 8 课时排课、极端单节时长重算、共享模板 `day_only` vs `template` 作用域识别、冲突拦截与自纠错、多章节大纲拆解、模糊指令反问）。
   - 自动输出 Markdown/JSON 评测报告：`Schema 合规率`、`Pass@1 零冲突率`、`Pass@Repair 自纠错后合法率`、`Tool Calling 参数准确率`、`P50/P95 延迟与单次 Token 成本`，支持多模型横向对比。

---

## 7. 核心数据模型与接口契约

### 7.1 手机端本地 SQLite 核心表结构

```sql
-- 1. 作息模板表
CREATE TABLE schedule_templates (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  default_class_min INTEGER NOT NULL DEFAULT 50,
  default_break_min INTEGER NOT NULL DEFAULT 10,
  is_default INTEGER NOT NULL DEFAULT 0,
  updated_at INTEGER NOT NULL
);

-- 2. 时段块表
CREATE TABLE time_blocks (
  id TEXT PRIMARY KEY,
  template_id TEXT NOT NULL REFERENCES schedule_templates(id) ON DELETE CASCADE,
  section_group TEXT NOT NULL,    -- wakeup | breakfast | morning_read | morning_class | lunch | nap | afternoon_class | dinner | evening_study | custom
  block_type TEXT NOT NULL,       -- routine | class_slot
  slot_index INTEGER,             -- 仅 class_slot 有值：当天第 1..N 节课，用于切换模板时保底映射
  title TEXT NOT NULL,
  start_min INTEGER NOT NULL,     -- 0..1439
  end_min INTEGER NOT NULL,       -- start_min < end_min <= 1440
  sort_order INTEGER NOT NULL,
  start_bell_sound TEXT,          -- null 表示静音
  end_bell_sound TEXT
);

-- 3. 星期与作息模板绑定表（day_of_week: 1=周一 .. 7=周日）
CREATE TABLE weekday_template_map (
  day_of_week INTEGER PRIMARY KEY,
  template_id TEXT NOT NULL REFERENCES schedule_templates(id)
);

-- 4. 固定周课程内容表（按 day_of_week + slot_index 绑定，避免切换模板级联丢失课程）
CREATE TABLE weekly_assignments (
  id TEXT PRIMARY KEY,
  day_of_week INTEGER NOT NULL,   -- 1..7
  slot_index INTEGER NOT NULL,    -- 当天第 N 节课时槽
  subject TEXT NOT NULL,
  task_detail TEXT,
  syllabus_item_id TEXT,          -- 可选：关联后端大纲任务池 ID
  source_ref TEXT,                -- 轻量来源章节文本，离线可见
  color_hex TEXT NOT NULL,
  UNIQUE(day_of_week, slot_index)
);

-- 5. 每日出勤与自律打卡日志表
CREATE TABLE attendance_logs (
  id TEXT PRIMARY KEY,
  date_str TEXT NOT NULL,         -- YYYY-MM-DD
  day_of_week INTEGER NOT NULL,
  slot_index INTEGER NOT NULL,
  subject TEXT NOT NULL,
  checked_in_at INTEGER,
  late_minutes INTEGER DEFAULT 0,
  completion_status TEXT NOT NULL,-- completed | partial | missed | skipped
  note TEXT,
  created_at INTEGER NOT NULL
);

-- 6. 变更快照表（支持一键撤销 AI 或批量修改）
CREATE TABLE schedule_snapshots (
  id TEXT PRIMARY KEY,
  reason TEXT NOT NULL,
  payload_json TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
```

### 7.2 手机端 ↔ Python AI 引擎接口契约

| 接口 | 方法 | 传输 | 说明 |
| :--- | :--- | :--- | :--- |
| `/api/v1/health` | GET | JSON | 探测 AI 引擎可用性与当前模型；离线时手机端优雅置灰 AI 入口 |
| `/api/v1/syllabus/upload` | POST | Multipart → JSON | 上传 PDF/MD/TXT 大纲或教材，解析章节树、建向量索引并生成 50 分钟粒度任务池 |
| `/api/v1/syllabus` | GET / PATCH | JSON | 获取大纲列表与任务池条目；更新任务完成状态（`pending` / `scheduled` / `completed`） |
| `/api/v1/schedule/generate` | POST | JSON → SSE | 传入当前作息模板、已有 7 天课表、学习目标/选中的任务池 ID，流式输出规划与校验进度及 `SchedulePlanProposal` |
| `/api/v1/schedule/chat-edit` | POST | JSON → SSE | 多轮自然语言调课（含 `session_id`、沙盒 Tool Calling + 校验），返回回复与可选 Diff 提案 |
| `/api/v1/reflection/weekly` | POST | JSON | 传入近 7~14 天 `attendance_logs` 与当前周课表，返回统计洞察、文字复盘与可选下周调课提案 |

---

## 8. 分阶段交付路线图（Milestones）

1. **阶段一：离线学校作息与精准打铃底座（手机端 MVP）**
   - 搭建 React Native (Expo Dev Build + TypeScript) 工程、SQLite 数据库与默认 8 课时/50 分钟/9 大时段模板；
   - 实现今日教室屏、周一~周日课表网格编辑、作息自定义与 `template`/`day_only` 作用域编辑、打卡与本地统计；
   - 打通 `@notifee/react-native` Android 精确闹钟触发与自定义铃声通道、前后台防双响、权限自检页、重启重调度，并补齐纯 TS 调度引擎单元测试。
2. **阶段二：Python AI 排课与自然语言调课引擎**
   - 搭建 FastAPI + Pydantic + LangGraph 后端服务；
   - 实现 `Plan → Deterministic Verifier → Self-Repair` 排课流、沙盒 Tool Calling 自然语言调课；
   - 手机端接入在线探测、SSE 对话页、Diff 对比预览、事务写入与一键回滚快照。
3. **阶段三：大纲 RAG 任务池 + 自律复盘 + Eval 评测体系**
   - 实现 PDF/MD/TXT 结构感知解析、本地向量索引与大纲任务池；
   - 实现基于出勤日志的周复盘与下周调课提案；
   - 完成 30~50 条 Eval 评测集与多模型对比报告脚本，补齐面试展示用 README、架构图与演示脚本。

---

## 9. 决策归属清单

### 9.1 已由用户拍板
- **产品目标**：帮自学者建立自律自控，还原学校作息与学习环境。
- **默认作息规则**：单节默认 50 分钟（可改）、每日默认 8 课时（可改）、默认 9 大全天时段（全部可自定义）、上下课铃声。
- **形态与预算**：手机端、纯本地离线优先、零固定服务器成本、当前无上线计划。
- **项目定位与路线**：AI 应用开发方向求职作品集，选定 **方案一（手机端离线底座 + Python FastAPI AI 引擎）**。
- **关键细化定案**：
  - 课表维度（1A）：**固定周一至周日 7 天循环课表 + 独立大纲任务池**；
  - 铃声行为（2A）：**通知型校园铃声**（精确触发自定义铃声单次响铃，遵循静音/震动设置）；
  - 手机端框架（3）：**React Native（Expo Development Build + TypeScript）**。

### 9.2 架构师默认决策（请审阅确认，如有异议可直接调整）
1. **默认课间与 8 课时排布**：默认课间 **10 分钟**，8 课时按“上午 3 节 + 下午 3 节 + 晚自习 2 节”分布（随时可改）。
2. **共享模板修改与课表防丢失策略**：修改多天共用的作息模板时显式区分 `template`（同步所有绑定日）与 `day_only`（自动复制出该日独立模板）；课表按 `slot_index` 映射，增减课时或切换模板时保底保留已有课程不级联删除。
3. **端云数据归属划分**：手机 SQLite 是课表/作息/打卡/撤销快照的权威源（附带轻量 `source_ref` 确保离线可读）；Python 后端负责存储上传文档、大纲任务池、本地向量索引与多轮对话会话。
4. **RAG 文档支持范围**：同时支持短考纲与多章节教材 PDF（单文件上限约 20MB / 300 页），采用目录树 + 章节语义切块混合检索。
5. **AI 安全写入机制**：AI 永远只返回 Diff 提案，需用户预览确认后才自动存快照并事务写入本地 SQLite，随时支持一键撤销。
6. **模型接入方式**：Python 后端通过 OpenAI 兼容协议统一调用，API Key 放在后端本地 `.env`。

### 9.3 留给实现阶段决定的细节（Left to the Builder）
- 界面视觉配色、字体与 RN UI 组件库具体选型（如 NativeWind / React Native Paper）；
- 内置免版权校园铃声音频素材的具体挑选与剪辑；
- 具体 Prompt 模板措辞、few-shot 示例与温度参数；
- 后端向量库最终二选一（Chroma vs `sqlite-vec`）及数据库迁移工具与日志格式。
