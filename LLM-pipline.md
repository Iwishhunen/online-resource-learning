在整个pipline中可以先分为四个部分，① Diff 截断与清洗 (数据预处理)②上下文增强③ 审查引擎④ 结果回写

# Diff过滤

***\*前言：\****调研了一下，目前主流方案应该是这四种https://365.kdocs.cn/l/chl6RRFVDcOb，总结了一下四种方案以及针对前端场景，做出以下方案。方案依据以及案例支撑https://365.kdocs.cn/l/cto25vRh51zx

## 一、设计目标与核心理念

### 1.1 设计目标

- ***\*轻量化\****：拒绝重型依赖（如 ts-morph），将内存峰值控制在数十 MB 级别。
- ***\*高精准\****：消除 LLM 对格式化、代码位移的幻觉，通过 AST 语义重塑实现精准审查。
- ***\*可扩展\****：适配现代大模型（Claude 3.5 / GPT-4o）的长上下文窗口，支持从日常 MR 到史诗级重构的全场景覆盖。
- ***\*低成本\****：通过多级漏斗过滤噪音，将发给 LLM 的 Token 数量降至最低，显著节约 API 费用。

### 1.2 核心理念

> ***\**\*“将代码视为承载开发者意图的语义信号，而非文本差异。”\*\**\***

通过“结构化指纹”过滤噪音，通过“语义聚类”恢复宏观意图，最终向 AI 交付高密度的结构化变更描述，而非原始的 Git Unified Diff。

## 二、整体架构全景图

```
flowchart TD
    A[Git Commit / MR] --> B[L1: 前置粗筛与静态拦截]
    B --> C[L2: 核心脱水与语义重塑]
    C --> D[L3: 语义聚类 - 变更意图聚合]
    D --> E[L4: 三阶动态阈值分发]
    E --> F[LLM 推理与审查]
    
    B --> B1[黑名单丢弃: lockfile / 图片 / dist]
    B --> B2[配置文件降级: package.json → 自然语言提示]
    
    C --> C1[TS文件: 结构指纹Hash + 语义操作流]
    C --> C2[Vue组件: 伪代码压缩 + 数据流边界保留]
    
    D --> D1[批量重命名聚类]
    D --> D2[模块级手术聚类]
    D --> D3[Commit Message意图提取]
    
    E --> E1[1阶 < 8K: 全量透视]
    E --> E2[2阶 8K~50K: 流式摘要模式]
    E --> E3[3阶 > 50K: 依赖骨架降级]
```

## 三、底层基建选型与内存优化

| ***\**\*组件\*\**\***                     | ***\**\*用途\*\**\***  | ***\**\*选型理由\*\**\***                                    |
| ----------------------------------------- | ---------------------- | ------------------------------------------------------------ |
| ***\**\*原生 TypeScript Compiler\*\**\*** | AST 解析与结构指纹计算 | 拒绝 ts-morph，内存峰值从 200MB+ 降至数十 MB                 |
| ***\**\*lru-cache\*\**\***                | AST 结果缓存           | Key = `[文件路径 + Git Blob Hash]`，避免重复解析引发 CPU 飙升 |
| ***\**\*@vue/compiler-sfc\*\**\***        | Vue SFC 结构化拆解     | Vue 官方解析器，精准剪枝 `<template>`                        |
| ***\**\*tiktoken\*\**\***                 | Token 精确计数         | 基于 BPE 分词器，精准卡在模型上下文窗口内                    |

------

## 四、四级漏斗详解

### 第一级漏斗：前置粗筛与静态拦截（防 OOM）

| ***\**\*处理策略\*\**\***       | ***\**\*具体操作\*\**\***                  | ***\**\*产出\*\**\***                                        |
| ------------------------------- | ------------------------------------------ | ------------------------------------------------------------ |
| ***\**\*黑名单直接丢弃\*\**\*** | 过滤 `pnpm-lock.yaml`、`dist/`、图片资源等 | 直接丢弃，不进入后续流程                                     |
| ***\**\*配置文件降级\*\**\***   | `package.json` 仅提取 `dependencies` 变更  | 转化为自然语言提示：“⚠️ 检测到新增依赖 [axios@1.6.0](mailto:axios@1.6.0)，请评估安全与首屏加载风险” |

------

### 第二级漏斗：核心脱水与“语义重塑”（核心亮点）

不再向 LLM 发送 Git Unified Diff（`+/-`），而是通过 AST 转化为***\**\*结构化语义操作（JSONL 格式）\*\**\***。

#### 1. 针对 `.ts` / `.js` 文件

| ***\**\*步骤\*\**\***          | ***\**\*具体操作\*\**\***                                    |
| ------------------------------ | ------------------------------------------------------------ |
| ***\**\*结构指纹 Hash\*\**\*** | 遍历 AST，剥离 `WhitespaceTrivia` 和 `Comment`，仅提取核心逻辑节点（`FunctionDecl`、`VariableDecl`）的 `kind + name + 子节点 kind 序列`，生成 SHA-1 哈希。新旧 Hash 一致 → 0 Token 丢弃 |
| ***\**\*语义操作输出\*\**\***  | 将有效 Diff 转化为高密度 JSON 动作描述：`UPDATE_BODY`、`ADD_PARAMETER`、`DELETE_PARAMETER`、`UPDATE_RETURN_TYPE`、`MOVE_SYMBOL` |
| ***\**\*MOVE 视角转换\*\**\*** | 不跳过审查，附加移动前后的 `Import/Export 路径片段`，指示 LLM 重点审查命名冲突与循环依赖风险 |
| ***\**\*级联防线\*\**\***      | 计算扇出（Fan-out）值，> 10 自动打标 `is_breaking_candidate: true` |

#### 2. 针对 `.vue` SFC 组件

| ***\**\*处理策略\*\**\***       | ***\**\*具体操作\*\**\***                                    |
| ------------------------------- | ------------------------------------------------------------ |
| ***\**\*伪代码压缩\*\**\***     | 将 `<template>` 压缩为紧凑结构，而非粗暴剔除                 |
| ***\**\*剥离纯视图\*\**\***     | 剔除 `<div>`、`<span>` 等纯展示型 HTML 标签和静态 class      |
| ***\**\*逻辑交界处保留\*\**\*** | 强制保留 `v-for`、`v-if`、`v-show`、`:key`、动态绑定（`:xxx`） |
| ***\**\*数据流边界保留\*\**\*** | 强制保留所有 `<slot>`、`<template v-slot>` 及其 `name` 和绑定的 `v-bind` 属性 |

***\**\*Template 伪代码示例\*\**\***：

```
[Vue-Template] v-if="isReady" | v-for="item in list" | :key="item.id" | 
<slot name="footer" :total="count">
```

------

### 第三级漏斗：语义聚类（解决大规模重构的“模糊性”）

当检测到大规模变更（如 > 20 个文件或 > 50 个 AST 操作）时，纯算法层面将扁平操作流升维为“人类可读的变更意图”。

| ***\**\*聚类策略\*\**\***                | ***\**\*算法/逻辑\*\**\***                               | ***\**\*产出示例\*\**\***                                    |
| ---------------------------------------- | -------------------------------------------------------- | ------------------------------------------------------------ |
| ***\**\*批量重命名识别\*\**\***          | 提取 `symbol_name`，计算编辑距离（Levenshtein Distance） | `[Pattern] "get*" → "fetch*" across 50 functions (logic unchanged)` |
| ***\**\*模块级手术识别\*\**\***          | 统计受影响文件路径前缀，计算交集                         | `[Module] Entire "payment" directory restructured`           |
| ***\**\*Commit Message 意图提取\*\**\*** | 正则/关键词提取（`refactor:`、`migrate:`）               | `developer_intent: "refactor: migrate from Vuex to Pinia"`   |

------

### 第四级漏斗：三阶动态阈值分发

摒弃“一刀切”的 8000 Token 限制，充分释放现代大模型的长文本推理红利：

| ***\**\*阶数\*\**\*** | ***\**\*Token 范围\*\**\*** | ***\**\*处理策略\*\**\***                                    | ***\**\*System Prompt 覆盖指令\*\**\***           |
| --------------------- | --------------------------- | ------------------------------------------------------------ | ------------------------------------------------- |
| ***\**\*1 阶\*\**\*** | < 8K                        | 发送全量结构化脱水 Diff，逐行细粒度审查                      | 标准审查指令                                      |
| ***\**\*2 阶\*\**\*** | 8K ~ 50K                    | 保留完整脱水 Diff，采用流式摘要输出                          | “先输出宏观架构评估，再列出具体边界条件/安全缺陷” |
| ***\**\*3 阶\*\**\*** | > 50K                       | 触发骨架降级：清空函数体，仅保留 Interface、Type、Exported Function 签名，***\**\*必须挂载 Import/Export 依赖拓扑图\*\**\*** | “重点审查接口签名变更引发的级联爆炸风险”          |

------

## 五、最终数据结构（发送给 LLM 的标准化 JSON Schema）

### 5.1 形态一：1阶 & 2阶（< 50K Token）—— 全量“语义操作流”

```
interface ReviewPayload {
  metadata: {
    repo_name: string;
    source_branch: string;
    target_branch: string;
    total_files_changed: number;
    total_semantic_actions: number;
    change_intensity: 'LARGE_SCALE_REFACTOR' | 'DAILY_PATCH';
  };

  // 语义聚类后的高层变更意图（解决大规模重构模糊性）
  batch_context: {
    aggregated_patterns: string[];      // 例如 ["[Pattern] 'get*' → 'fetch*' across 50 files"]
    developer_provided_intent: string;  // 从 Commit Message 提取
    risk_focus: string;                 // 例如 "🔴 高危 - 核心DTO接口变更，影响20+下游"
  };

  file_changes: Array<{
    file_path: string;
    extension: '.ts' | '.vue' | '.js';
    
    // .ts/.js 的 AST 操作流
    ast_actions?: Array<{
      action_type: 'UPDATE_BODY' | 'ADD_PARAMETER' | 'DELETE_PARAMETER' | 'UPDATE_RETURN_TYPE' | 'MOVE_SYMBOL';
      symbol_name: string;
      symbol_kind: 'Function' | 'Class' | 'Interface' | 'Variable';
      signature_before: string;
      signature_after: string;
      move_context?: { from_path: string; to_path: string; is_export_changed: boolean };
      fan_out_count: number;
      is_breaking_candidate: boolean;
    }>;

    // .vue 的压缩结构
    vue_analysis?: {
      script_actions: ast_actions;      // 复用上述结构
      template_skeleton: string;        // 伪代码压缩后的字符串
      preserved_slots: Array<{ slot_name: string; binded_props: string[] }>;
    };
  }>;
}
```

### 5.2 形态二：3阶（> 50K Token）—— “依赖骨架”降级模式

```
interface SkeletonPayload {
  metadata: { repo_name: string; trigger_reason: 'EPIC_REFACTOR_EXCEED_50K'; total_exports_scanned: number };
  
  exported_symbols: Array<{
    symbol_name: string;
    symbol_kind: 'Interface' | 'Type' | 'ExportedFunction' | 'Class';
    full_signature: string;   // 完整 TS 类型签名，函数体替换为 "..."
  }>;

  dependency_graph: {
    nodes: string[];                     // 被修改的文件列表
    edges: Array<{
      from: string;                      // 导入方
      to: string;                        // 被导入方
      imported_names: string[];          // 具体导入的函数/类型
    }>;
    circular_dependencies_detected: Array<[string, string]>; // 自动检测的循环依赖
  };
}
```

------

## 六、各漏斗层输入输出总览

| ***\**\*层级\*\**\*** | ***\**\*名称\*\**\*** | ***\**\*输入\*\**\*** | ***\**\*输出\*\**\***         | ***\**\*核心价值\*\**\***      |
| --------------------- | --------------------- | --------------------- | ----------------------------- | ------------------------------ |
| ***\**\*L1\*\**\***   | 前置粗筛              | Git Diff 原始数据     | 过滤后的文件列表 + 配置提示   | 防 OOM，拦截 70%+ 噪音文件     |
| ***\**\*L2\*\**\***   | 核心脱水              | 文件源码（前后版本）  | JSONL 语义操作流 + Vue 伪代码 | 消除 LLM 幻觉，Token 压缩 80%+ |
| ***\**\*L3\*\**\***   | 语义聚类              | L2 产出的扁平操作流   | 聚合后的 `batch_context`      | 恢复大规模重构的宏观意图       |
| ***\**\*L4\*\**\***   | 动态分发              | 聚类后的完整 Payload  | 适配三阶阈值的最终 Prompt     | 充分释放长上下文模型潜力       |

------

## 七、方案优势总结

| ***\**\*维度\*\**\***         | ***\**\*传统方案\*\**\*** | ***\**\*本方案\*\**\***          |
| ----------------------------- | ------------------------- | -------------------------------- |
| ***\**\*输入形式\*\**\***     | 原始 Git Diff（`+/-`）    | 结构化语义操作（JSONL）          |
| ***\**\*格式噪音处理\*\**\*** | 依赖 LLM 自行识别         | AST 结构指纹 0 Token 清洗        |
| ***\**\*大规模重构\*\**\***   | LLM 迷失在数百条 Diff 中  | 语义聚类还原宏观意图             |
| ***\**\*Token 效率\*\**\***   | 原始代码量                | 压缩 70%~90%                     |
| ***\**\*内存占用\*\**\***     | ts-morph 200MB+           | 原生 TS + LRU 缓存 < 50MB        |
| ***\**\*幻觉风险\*\**\***     | 高（移动/格式化误判）     | 极低（显式标注 MOVE/格式化不变） |

# 上下文增强

***\*前言：\****依据来源https://365.kdocs.cn/l/chzgEmomxC3T

## 一、目标

解决 Monorepo 下底层包变更引发上游应用级联风险的问题，在有限 Token 内让 AI 获得精准的跨包影响上下文。

## 二、整体流程

text

包变更 → 风险定级 → 宏观拓扑锁定 → 微观调用点射 → 上下文截断 → 注入 Prompt

## 三、四步流水线

### 1. 动态风险分流

根据变更路径判断追踪深度：

- ***\*低风险\****（`packages/client-api` 等接口层）：不触发全局检索，仅打 `[Low Risk]` 标签，限制模型做语法走查
- ***\*高风险\****（`packages/util`、`packages/request` 等底层）：强制追踪上下游引用，重点检查向下兼容性

### 2. 宏观拓扑锁定

用包管理工具快速获取影响范围，不构建全量依赖图：

```
pnpm ls --depth 0 --filter ...{changed-package}
```

输出依赖该包的上游工作空间列表（如 `apps/frontend`、`apps/admin`），毫秒级完成。

### 3. 微观调用点射

在锁定的上游应用中，精准提取调用链：

- `ripgrep` 快速定位变更函数名的引用文件0
- 对命中的少量文件按需 AST 解析，丢弃注释节点过滤误报

> 注：宏观拓扑锁定（pnpm ls）是跨包级的，锁定的是“哪些应用依赖了这个包”；微观点射（ripgrep + AST）是文件级的，在锁定范围内找具体调用位置。两者互补，不重复。

### 4. 上下文深度截断

不整文件抓取，只提取包含调用的最小闭环逻辑块（函数体、watch 回调等），作为 Snippet 注入 Prompt。

# 审查引擎与团队规范 

***\*前言：\****依据来源https://365.kdocs.cn/l/cskS3H1Du0ar

本阶段的核心目标是将大模型从“泛泛而谈的聊天机器人”彻底改造为“极其严苛、深度掌握团队工程潜规则的审查机器” 。基于前两步高密度的脱水代码与跨包上下文，本方案采用“底层解耦 + 路由级规范注入 + 强结构化 JSON 输出”的混合引擎架构 。

### 一、 职责解耦：确定性工程与 AI 边界划分

为防止大模型产生幻觉并浪费 Token，必须严格界定传统静态分析工具与 AI 的审查边界 。

- ***\*语法与基础规范（拦截层）：\**** 坚决禁止 AI 充当语法检查员。空指针、缩进、分号、未使用变量等有明确规则的错误，交由传统基建（Husky + lint-staged、SonarQube）在流水线前置拦截 。
- ***\*深层逻辑与业务防线（AI 专职）：\**** 引导大模型将 100% 的注意力强制集中于深层漏洞，如并发竞争、内存泄漏、异常未捕获、边界条件缺失以及架构向下兼容性 。

### 二、 规范注入：路由级动态知识库加载

摒弃将所有规范一股脑塞给大模型的“一刀切”做法，采用基于路径的路由级精准注入策略 。在代码仓库根目录统一维护 `.ai-review-rules.yml` 文件 。Koa 中间件在拦截到 Webhook 后，根据变更的文件类型动态提取并拼装规则 。

| ***\**\*规范类别\*\**\***         | ***\**\*动态匹配路径\*\**\*** | ***\**\*注入大模型的具体规则描述示例\*\**\***                |
| --------------------------------- | ----------------------------- | ------------------------------------------------------------ |
| ***\**\*Vue 3 专属规范\*\**\***   | `src/**/*.vue`                | 禁止在 setup 中直接修改 props 的值；复杂响应式对象必须使用 reactive 而非 ref；确保外部依赖在 onUnmounted 中正确销毁以防 SSR 内存溢出 。 |
| ***\**\*Koa 服务端规范\*\**\***   | `server/**/*.ts`              | 异步路由 Controller 必须包裹在统一的 catchError 高阶函数中；禁止抛出原生 Error，必须使用自定义 BusinessError 并携带状态码 。 |
| ***\**\*KDesign 组件规范\*\**\*** | `src/views/**/*.vue`          | 使用 Table 组件涉及海量数据时强制开启虚拟滚动属性；禁止通过深度穿透（:deep）强行覆盖核心主题变量 。 |

### 三、 输出控制：强结构化 JSON 与防话痨机制

为实现像真人 Reviewer 一样的“逐行内联评论（Inline Comment）”，并满足 GitLab API 精确回写的回调要求，必须对 LLM 的输出进行严格的格式压制 。

- ***\*强制 JSON Schema 输出：\**** 彻底禁止大模型输出带有 Markdown 的纯文本长文 。要求其严格输出包含 `file_path`（文件路径）、`line`（行号）、`severity`（严重程度）和 `comment`（评论内容）的 JSON 对象，供 Koa 服务后续解析组装 。
- ***\*标签绝对标准化：\**** 在 Prompt 中利用枚举值（Enum）硬性规定标签格式（如 `严重程度: 严重`、`建议类别: 代码缺陷`），防止模型自由发挥产生词汇漂移 。
- ***\*克制与防话痨机制：\**** 在 Prompt 中硬性约束：若未发现 `High` 或 `Medium` 级别的逻辑漏洞，仅涉及 `Low` 级别（如变量命名建议），则强制输出空数组。系统绝不为了评论而评论，保持对开发者的极度克制 。

### 四、 核心引擎 Prompt 骨架 (The Master Prompt)

Koa 中间件最终会将第一步清洗后的代码、第二步提取的上下文与上述规则融合，向大模型发送如下高度结构化的 System Prompt ：

```
# Role
你是一个极其严苛的全栈资深架构师。你的任务是审查以下代码变更，重点关注架构安全性与边界条件。

# Context & Scope
- 技术栈：Vue3 (SSR), TypeScript, Koa2, KDesign。
- 风险定级：[High Risk] - 涉及底层 packages 变更，请严格校验向下兼容性。
- 补充上下文：以下是受本次变更影响的上游调用片段，请结合审查：
${STEP_2_CONTEXT_SNIPPETS}

# Team Rules
请严格按照以下团队规范进行审查，违背规范的代码必须标记为严重错误：
${STEP_3_DYNAMIC_RULES}

# Diff Payload
以下是经过脱水处理的代码语义操作与伪代码，请进行深度审查：
${STEP_1_CLEANED_DIFF}

# Constraint & Output Format
1. 保持克制：如果没有发现实质性逻辑错误或安全漏洞，禁止输出无关注释建议，直接返回空数组 []。
2. 格式要求：你的输出必须是纯净的 JSON 数组，禁止包含任何 Markdown 标记，Schema 如下：
[
  {
    "file_path": "string (必须精确对应提供的文件路径)",
    "line": "number (触发漏洞的具体行号)",
    "severity": "Enum('High', 'Medium')",
    "category": "Enum('并发竞争', '内存泄漏', '边界缺失', '向下兼容性', '安全漏洞')",
    "comment": "string (直接指出问题，无需客套)",
    "suggestion_code": "string (提供修复代码片段，若无则为空)"
  }
]
```