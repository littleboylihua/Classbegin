# ClassBegin（自学铃）

**面向自学者的「离线优先学校作息课表 + 准时打铃」手机端与「Python FastAPI AI 排课 / RAG / 复盘 / 评测」双端协同应用**

[中文](README.md) | [English](README_EN.md)

[![Backend Tests](https://img.shields.io/badge/Backend%20Pytest-60%20passed-2ea44f)](#测试与评测体系)
[![Mobile Tests](https://img.shields.io/badge/Mobile%20Jest-50%20passed-2ea44f)](#测试与评测体系)
[![TypeScript](https://img.shields.io/badge/TypeScript-strict%200%20errors-3178c6)](#测试与评测体系)
[![AI Evals](https://img.shields.io/badge/AI%20Eval%20Suite-36%20cases-8957e5)](#ai-自动化评测体系eval-suite)

---

## 1. 项目定位与解决的问题

独自在宿舍、家中或自习室自学的同学，核心痛点往往不是缺资料，而是缺少学校里**确定的作息边界**，同时又面临**“不知道怎么把厚考纲拆进每天 8 小时课表”“计划一变就懒得维护”“拖延原因缺乏复盘”**三大难题。

**ClassBegin** 采用 **Offline-First 移动端底座 + 独立 Python AI 引擎** 架构：
- **手机端（React Native + TypeScript + SQLite）**：即使断网、开飞行模式或未启动后端，默认 **9 大全天时段（起床→早餐→早读→上午课程→午餐→午休→下午课程→晚餐→晚自习）**、**单节 50 分钟 + 课间 10 分钟**、**每日 8 课时**、**周一至周日固定循环课表**与**系统级精确闹钟校园铃声**均 100% 本地可靠运行。
- **Python AI 引擎（FastAPI + LangGraph + Structure-Aware RAG + Pytest Eval）**：零固定服务器成本（本地运行，OpenAI 兼容协议可自由切换 DeepSeek / 通义千问 / OpenAI / Ollama），专注解决**大纲拆解、强约束排课、自然语言调课与自律复盘**，并附带可量化的 **36 条自动化 Eval 评测套件**。

---

## 2. 系统架构

```mermaid
flowchart TB
    subgraph Mobile["手机端 App (React Native + Expo Dev Build + TypeScript, Offline-First)"]
        UI["5 大核心页面\n今日教室屏 / 周课表 / 作息与铃声编辑 / 出勤统计 / AI 助手 & Diff 预览"]
        Engine["纯函数调度引擎 (Pure TS)\n时间轴校验 / 课时顺延重算 / 48h 滚动铃声队列"]
        Bell["原生通知铃声桥接\n@notifee/react-native (Android AlarmManager + 4 组自定义 WAV 通道)\n+ expo-av (前台播音防双响) + Android 14+ 精确闹钟降级与权限自检"]
        DB[("手机本地 SQLite (权威数据源)\n作息模板 / 周课表 / 出勤日志 / 撤销快照 / 本地偏好")]
        Sync["AI 同步客户端\ncamelCase↔snake_case 双向序列化 / 分片安全 SSE + UTF-8 流式解码\n健康探测离线降级 / 快照优先原子落库"]
    end

    subgraph Backend["Python AI 引擎 (FastAPI + Python 3.12 + LangGraph)"]
        API["FastAPI 接口层 (REST + SSE)\n单例 LLM 连接池 + Lifespan 优雅关闭"]
        RAG["Structure-Aware RAG 模块\nPDF/MD/TXT 目录树与章节切块 (≤20MB / 300页)\nSQLite CJK+英文 TF-IDF 余弦检索 / 50 分钟大纲任务池"]
        Agent["排课与调课 Agent 工作流\nLangGraph: Plan → Deterministic Verifier → Self-Repair (≤3次)\n+ 内存沙盒 Tool Calling 自然语言调课"]
        Reflect["自律复盘 Agent\nPython 确定性指标聚合 + 低数据防幻觉保护 (<3条直出)"]
        PyStore[("后端 SQLite 工作区\n大纲文档与任务池 / 多轮对话会话 / RAG 切片索引")]
        Eval["36 条自动化 Eval 评测套件\nObservingLLMClient 真实异常遥测 / 多模型横向对比报告"]
    end

    LLM["外部大模型 API (OpenAI 兼容协议)\nDeepSeek / Qwen / OpenAI / Ollama"]

    UI --> Engine --> DB
    Engine --> Bell
    UI --> Sync --> DB
    Sync -- "局域网 HTTP/SSE (离线不影响本地功能)" --> API
    API --> RAG & Agent & Reflect
    RAG & Agent --> PyStore
    Agent & Reflect & RAG --> LLM
    Eval --> Agent & RAG
```

---

## 3. 核心工程亮点（AI 应用开发视角）

### 3.1 确定性规则门禁 + LangGraph 自纠错闭环（Plan → Verify → Repair）
- **痛点**：直接让大模型生成周课表极易出现时间段重叠、编造不存在的节次 ID、误删午休/午餐时段或超出 24 小时边界。
- **工程实现**：
  - 使用 LangGraph 编排显式状态机（[`backend/app/agents/planner_graph.py`](backend/app/agents/planner_graph.py)）：`LLMPlanDraft` 刻意放宽字段范围以捕获模型幻觉，再在独立内存沙盒 [`ScheduleSandbox`](backend/app/engine/sandbox.py) 中应用，并由纯 Python 扫描线校验器 [`verify_schedule_state`](backend/app/engine/verifier.py) 检查时间范围、零重叠、槽位合法性、生活时段保护与课时数约束。
  - 若发现违规，将精确结构化 `ValidationViolation` 列表回传给模型定向修复（最多重试 **3 次**）；超限则安全失败返回错误，**绝不向下游输出脏课表**。
  - **AI 永不直接写手机库**：后端只返回校验通过的 `SchedulePlanProposal`（Diff 变更集 + 完整目标状态），手机端在 [`ScheduleDiffModal.tsx`](mobile/src/components/ScheduleDiffModal.tsx) 高亮对比，经用户确认后执行本地二次校验、自动写入 `"AI 修改前自动备份"` 快照并事务落库（[`useAppStore.ts`](mobile/src/store/useAppStore.ts)），随时支持**一键撤销**。

### 3.2 内存沙盒 Tool Calling 与共享模板作用域防误伤
- **工程实现**：定义 7 个最小化原子工具（`inspect_schedule`、`update_time_block`、`batch_update_class_duration`、`assign_course`、`swap_courses`、`clear_slot`、`pull_syllabus_tasks`，见 [`editor_tools.py`](backend/app/agents/editor_tools.py)），支持中文学科简称有序子序列匹配（如“高数”→“高等数学”）。
- **双端一致的 `template` vs `day_only` 隔离**：周一至周五共用“默认工作日”模板时，用户说“把周三早读缩到 25 分钟”，沙盒自动克隆周三专属模板（`scope="day_only"`）且去重前缀，绝不误伤其他工作日；增减课时按 `slot_index` 保底映射，溢出课程自动保留在手机端“暂存溢出列表”中不级联丢失。
- **步数上限保护**：[`chat_editor.py`](backend/app/agents/chat_editor.py) 限制最多 6 轮工具调用，若耗尽仍未收敛直接报错拒发半成品提案。

### 3.3 结构感知 RAG（Structure-Aware RAG）与 50 分钟大纲任务池
- **工程实现**：[`parser.py`](backend/app/rag/parser.py) 按 1 MB 流式读取拦截 `>20 MB`（HTTP 413）与 `>300 页` PDF（HTTP 422）；优先提取 PDF 目录树（TOC）或 Markdown 标题层级生成 `source_ref`（如 `第2章 导数 > 2.1 定义`），无 TOC PDF 自动降级为标题/分页切块；超过 50 节的长教材采用均匀分组批处理（[`decomposer.py`](backend/app/rag/decomposer.py)）确保全书尾章不截断。
- **轻量确定性检索**：[`vector_store.py`](backend/app/rag/vector_store.py) 基于本地 SQLite + CJK 二元组/英文词元 TF-IDF 余弦相似度实现章节级（`section_id`）检索，并预留可选外部 Embedding 回调钩子；上传失败自动清理孤儿切片，CPU/SQLite 同步操作通过 `anyio.to_thread.run_sync` 卸载防阻塞事件循环。
- **全生命周期闭环**：手机端确认应用 AI 排课提案后，自动同步关联的 `referenced_syllabus_item_ids` 状态从 `pending` 流转为 `scheduled`（[`AiAssistantScreen.tsx`](mobile/src/screens/AiAssistantScreen.tsx)），避免下次重复排入。

### 3.4 确定性优先的周自律复盘（防幻觉低数据保护）
- [`reflection.py`](backend/app/agents/reflection.py) 先用纯 Python 确定性聚合每时段准点率、每科目完成率、最佳/最差节次与过载科目；当打卡记录 `< 3` 条时直接短路进入 `low_data_mode`，**不调用 LLM** 杜绝凭空编造拖延规律；任何下周调课建议同样经沙盒与规则校验兜底。

### 3.5 离线优先移动端工程与可靠打铃
- **48 小时滚动事件队列**（[`bellQueue.ts`](mobile/src/domain/bellQueue.ts)）：跨周日 `23:55` 顺滑卷绕周一/周二，支持放假静音日期持久化（`app_preferences`）。
- **Android 实战健壮性**（[`bellScheduler.ts`](mobile/src/services/bellScheduler.ts)、[`App.tsx`](mobile/App.tsx)）：内置 4 组 CC0 合成 WAV 校园铃声与 Expo Config Plugin（[`withBellSounds.js`](mobile/plugins/withBellSounds.js)）；遵循静音/震动通知铃声方案（图书馆不社死）；内置 Android 14+ 未授权 `SCHEDULE_EXACT_ALARM` 时的非精确闹钟降级保护、过期时间戳过滤与前台防双响机制。

---

## 4. AI 自动化评测体系（Eval Suite）

评测套件位于 [`backend/evals/`](backend/evals/)，包含 **36 条中文自学真实评测用例**（6 大类别 × 6 条）：
1. `standard_8h_plan`（标准 8 节排课：考研、校招、雅思、全栈、法考、408）
2. `extreme_duration_cascade`（极端单节时长与午餐冲突级联校验：25m~90m）
3. `scope_day_only_vs_template`（共享模板单日 vs 全局作用域 Tool Calling 识别）
4. `conflict_self_repair`（冲突/越界槽位触发 LangGraph 自纠错与重试上限验证）
5. `syllabus_decomposition`（多学科考纲拆解与 `source_ref` 溯源）
6. `ambiguous_clarification`（模糊指令反问澄清、拒绝盲目改课）

为防止 Agent 内部异常捕获掩盖真实模型解析失败，评测器通过 [`ObservingLLMClient`](backend/evals/runner.py) 代理拦截底层 `ValidationError` / `JSONDecodeError` / 运行时错误，准确统计 5 大核心指标。

### 离线确定性基线（`--mode mock`，验证全链路引擎与自纠错机制）

| 评估指标 (Metric) | `mock-baseline` | 说明 |
| :--- | ---: | :--- |
| 断言通过率 (Passed Cases) | **36/36 (100.0%)** | 6 大类别全部达标 |
| Schema 合规率 | **100.0%** | 由 `ObservingLLMClient` 实测校验 |
| Pass@1（首次零冲突率） | **80.6%** | `conflict_self_repair` 刻意注入首轮违规 |
| Pass@Repair（自纠错后合法率） | **97.2%** | 35/36 成功合法，剩余 1 条为预期不可修复冲突拦截 |
| Tool Calling 参数准确率 | **100.0%** | 含 `scope` 与参数断言 |
| P50 / P95 延迟（纯引擎开销） | **3.54 ms / 9.51 ms** | 离线零网络耗时 |

### 真实多模型横向评测报告（`--mode live`）
> 配置 `backend/.env` 中的真实大模型 API Key 后，运行下方命令即可生成并回填多模型对比报告至 [`docs/eval-reports/`](docs/)：
> ```powershell
> cd backend
> .\.venv\Scripts\python.exe -m evals.runner --mode live --models deepseek-chat,qwen-plus --out ..\docs\eval-report-live.md --json-out ..\docs\eval-report-live.json
> ```

---

## 5. 目录结构

```text
Classbegin/
├── backend/                          # Python FastAPI AI 引擎
│   ├── app/
│   │   ├── agents/                   # LangGraph 排课图、沙盒调课、周复盘 Agent
│   │   ├── api/                      # FastAPI REST & SSE 路由 (schedule / syllabus / reflection)
│   │   ├── engine/                   # 纯 Python 确定性校验器 & 内存沙盒
│   │   ├── llm/                      # OpenAI 兼容客户端 (Token/延迟/is_configured)
│   │   ├── rag/                      # PDF/MD/TXT 解析器、SQLite 检索索引、任务池拆解
│   │   ├── schemas/                  # Pydantic v2 契约 (与手机端 SQLite 1:1 对齐)
│   │   └── storage/                  # 后端 SQLite (多轮会话 & 大纲任务池)
│   ├── evals/                        # 36 条评测集、指标聚合与多模型对比 Runner
│   └── tests/                        # 60 项后端 Pytest 单元与集成测试
├── mobile/                           # React Native (Expo Dev Build + TypeScript) 手机端
│   ├── assets/sounds/                # 4 组 CC0 合成校园 WAV 铃声
│   ├── plugins/withBellSounds.js     # Expo Android res/raw 音频打包插件
│   ├── src/
│   │   ├── components/               # PermissionChecklist、ScheduleDiffModal
│   │   ├── data/                     # SQLite 迁移、课表/出勤/快照/偏好仓储
│   │   ├── domain/                   # 纯 TS 类型、默认作息、校验引擎、48h 铃声队列
│   │   ├── screens/                  # 今日教室、周课表、作息编辑、出勤统计、设置、AI 助手
│   │   ├── services/                 # Notifee 铃声桥接、前台播音、权限自检、AI SSE 客户端
│   │   └── store/                    # Zustand 状态中心 (可注入依赖、原子应用 AI 提案)
│   └── __tests__/                    # 8 套件 50 项 Jest 测试 (sql.js 真实 SQLite)
└── docs/superpowers/                 # 完整设计文档与分阶段实现计划
```

---

## 6. 快速启动与测试

### 6.1 启动 Python AI 引擎（Windows PowerShell）

```powershell
cd backend
python -m venv .venv
.\.venv\Scripts\pip.exe install -e ".[dev]"
Copy-Item .env.example .env
# 编辑 backend/.env 填入 OPENAI_BASE_URL / OPENAI_API_KEY / OPENAI_MODEL

# 启动 FastAPI 服务（默认 http://127.0.0.1:8000，Swagger 文档 /docs）
.\.venv\Scripts\uvicorn.exe app.main:app --host 0.0.0.0 --port 8000 --reload
```

### 6.2 运行全量测试与 Eval 评测

```powershell
# 1. 后端 60 项测试
cd backend
.\.venv\Scripts\pytest.exe -v

# 2. 离线 Mock Eval（零费用，验证全链路 36 条用例）
.\.venv\Scripts\python.exe -m evals.runner --mode mock --models mock-baseline

# 3. 手机端 50 项测试 + TypeScript 严格检查
cd ..\mobile
npm install
npm test
npx tsc --noEmit
```

### 6.3 运行手机端（Android Development Build）
> 需本地安装 Android Studio（JDK + Android SDK + `adb`）以编译原生 Notifee 精确闹钟与自定义 WAV 资源：
```powershell
cd mobile
npx expo prebuild --platform android
npx expo run:android
```
> 手机/模拟器与电脑在同一局域网时，在 APP「设置」页填入 `http://<电脑局域网IP>:8000`（Android 模拟器默认 `http://10.0.2.2:8000`）即可联调 AI 引擎；未连接后端时全部离线课表与打铃功能不受影响。

---

## 7. 设计与规划文档
- 系统方案与架构设计：[docs/superpowers/specs/2026-12-11-self-study-bell-app-design.md](docs/superpowers/specs/2026-12-11-self-study-bell-app-design.md)
- 阶段一实施计划（移动端离线底座）：[docs/superpowers/plans/2026-12-11-phase1-mobile-offline-core.md](docs/superpowers/plans/2026-12-11-phase1-mobile-offline-core.md)
- 阶段二 & 三实施计划（Python AI 引擎与联调）：[docs/superpowers/plans/2026-12-11-phase2-3-python-ai-engine.md](docs/superpowers/plans/2026-12-11-phase2-3-python-ai-engine.md)
