# AI 辅助校对与提示词分层契约

本文档是 `AGENTS.md` 中关于 AI 辅助校对系统（`src/workbenches/translation-compare/ai/`）及相关处理逻辑的详细领域契约。

## 模块定位与职责划分

- `src/workbenches/translation-compare/ai/` 的预筛选、提示词和校对结果属于翻译工作台；共享 AI 传输、连接配置、任务队列与基础 JSON 提示契约已位于 `src/ai/`。目录所有权与跨工作台依赖见 [module-boundaries.md](module-boundaries.md)，共享层不得引入领域 rows、notes 或任务运行状态。
- 共享 LLM 传输层只能请求 `http:`/`https:`，不得接受带用户名/密码的 URL，必须拒绝云元数据、link-local、多播和未指定地址，并禁止自动跟随重定向；本机 Ollama 的回环地址仍属于允许范围。HTTP 200 后读取响应体若发生 `terminated`、`socket hang up`、`UND_ERR_SOCKET` 等流中断，只在传输层对完整请求做最多两次短退避重试；HTTP 错误、超时、JSON 格式错误和调用方取消不得走这条重试。重试成功的断流不进入阶段错误、熔断或并发下调；重试耗尽才交给既有网络异常与并发调度口径。
- 非成功 HTTP 响应的 JSON 错误明确声明账号受限，或同时具有 `code 11140` 与账号限制语义时，传输层标记 `ACCOUNT_RESTRICTED`，保留外层 HTTP 状态、原始响应正文及重试头。该错误优先归入认证/访问限制，不能因外层 429 而进入限流退避，也不进入失败熔断采样；三个翻译阶段沿用致命请求错误的预设通道停用规则。普通 429/503/529、任意正文中的 403 或偶合数字不得据此升级。
- 初审模式契约按 `proofread-contract.js` 的 `modeSchemas` 裁剪：双语对外只用 `decision=keep|replace|unclear` 表达结论、不出现 `better`/`counterpart`，三语保留 `better=target|counterpart|neither|unclear`；解析层把 `keep`/`replace` 归一为内部 `target`/`neither`，双语下 `counterpart` 也归一到 `neither`，旧提示词里的 `better` 必须继续可用。终审在两种模式下都只允许 `finalDecision=keep|replace`，兼容旧模型的存疑输出按下文「终审二元定案」收敛。
- 接口类型（`protocol`）不是必填前置，也不占界面：`src/ai/connection-config.js` 的 `inferProtocolFromBaseUrl` 是页面与服务端共用的唯一推断规则（本机/局域网 → `local`，Anthropic/Claude 主机或 `/v1/messages` 路径 → `claude`，且优先于本地判定，其余可解析公网地址 → `compatible`；显式 `protocol` 优先于推断）。地址是唯一依据，界面不提供手动选择；地址认不出时保留当前值。传输层只认最终 `protocol`，不得在协议选择上再猜供应商或模型。`local` 与 `compatible` 共用 OpenAI-compatible 传输，差别只在默认地址、模型与提示。回归：`node --test scripts/ai-provider-config.test.js scripts/ai-model-presets.test.js`。

---

## 确定性预筛与相似度守卫

- 独立预筛与 AI 初审入口共用 `ai/ai-prefilter.js` 的 `classifyPrefilter`；先处理空行、归一化后完全等价及结构化冲突，再决定是否允许相似度跳过。
- 相似度计算会删除标点与符号，因此 `canUseSimilarityPrefilter` 必须先比较归一化后每个标点、符号的字符及位置。种类、数量、顺序或位置不同都拒绝相似度跳过，单双引号不得混同；传入的 `row.score` 即使为 1 也不能绕过守卫。
- 既有全半角、空白、不可见字符的确定性等价规则保持不变；相似度守卫仍检查结构化内容、正文长度与长度比、英文和数字词元。

验证：`node --test scripts/ai-prefilter.test.js`，覆盖双语、三语任务入口及满分相似度下的标点差异。

## 共享传输层的等待预算与错误证据

- OpenCode Go 复用 `compatible` 预设与 Bearer 鉴权。BetweenLines 自身的 `User-Agent` 和 `x-opencode-session` 只发往 `https://opencode.ai` 上的 Go Chat Completions 路径 `/inference/go/openai/v1/chat/completions` 和 `/zen/go/v1/chat/completions`。路径匹配基于拼接后的请求地址。模型列表沿用通用兼容接口的读取方式。 [OpenCode Go 客户端要求](https://opencode.ai/v2/docs/console/go/#where-can-i-use-it)
- Go 会话 ID 由服务端生成。每次启动的翻译校对（含级联阶段）、每批说话人推断和每次连通性测试各自持有标识，重试复用原标识。标识独立于正文、项目路径和密钥，预设继续使用原有连接字段。
- 非流式模型生成共用 `src/ai/llm-client.js` 导出的 `MODEL_RESPONSE_TIMEOUT_MS`，默认 5 分钟；翻译校对包装层与其他模型调用方不得各自硬编码另一份默认值。共享预设池在有快同行基线、循环冷启动空闲替代或足够自身样本时，可在调用侧向下收紧单次超时并由池级看门狗动态评估，独立调用与旧阶段接口继续使用默认预算。计时从发起 HTTP 请求开始，到响应体完整读完为止，包含等待响应头和读取正文；出站地址安全校验不占这段预算。模型列表与连通性测试继续显式使用各自的短超时。
- 本机计时器主动截止时，错误码为 `REQUEST_TIMEOUT`，错误对象携带 `timeoutPhase`（`waiting_response` / `reading_body`）、`timeoutMs`、`elapsedMs`、`receivedHeaders` 与 `httpStatus`，诊断文案必须保留所处阶段及已收到的 HTTP 状态。共享池自适应超时或冷启动切换触发的截止另带 `adaptiveTimeout: true` 与 `adaptiveReason`（`peer_baseline` / `cold_start_failover` / `self_baseline`），在日志以 `[超时调度]` 标明原因与参考预设。`waiting_response` 只表示本机尚未收到响应头，不能据此断言请求未到达提供商；`reading_body` 表示已收到响应头、完整正文仍未读完。
- 本地超时与调用方取消必须区分，取消优先按 `ABORTED` 收尾。超时不得走传输层响应流中断重试；常规模式与旧阶段接口保留失败行供用户继续，显式启动的共享池循环模式可按下文的有限重试策略继续。中止本机等待不能证明上游停止生成，循环模式的用户说明须告知重发可能产生额外请求和费用。
- 收到非成功 HTTP 状态后，即使读取错误正文发生超时或断流，也必须保留 `HTTP_ERROR`、`httpStatus` 和响应头中的 `Retry-After`，不得改报 `REQUEST_TIMEOUT` 或进入成功响应的断流重试。尤其是 429/503 的限流证据和 401 的认证证据必须继续交给既有分类、退避及致命错误门禁。

验证：`node --test scripts/ai-connectivity.test.js scripts/ai-opencode-go.test.js scripts/ai-model-timeout.test.js scripts/ai-error-kinds.test.js scripts/ai-smart-concurrency.test.js`。

## Token 用量与缓存命中统计

- `src/ai/token-usage.js` 是接口用量归一化的纯能力入口；翻译请求与共享连通性探测复用它，不在客户端解析供应商字段。OpenAI-compatible 读取 `prompt_tokens_details.cached_tokens`（兼容 `input_tokens_details.cached_tokens`），DeepSeek 读取 `prompt_cache_hit_tokens` / `prompt_cache_miss_tokens`，Claude 读取 `cache_read_input_tokens` / `cache_creation_input_tokens`。
- Claude 的 `input_tokens` 不含缓存读取和写入，归一化的 `promptTokens` 必须将三者相加；缓存写入是未命中输入的子集，不得再次加入输入总量。缓存命中仅描述输入处理，不推算费用或输出节省。
- 翻译任务的 `metrics` 按本轮响应累计 `cachedPromptTokens`、`cacheMissPromptTokens`、`cacheWritePromptTokens`、`cacheReportedPromptTokens` 与 `cacheReportedCalls`。后两项分别是明确报告缓存用量的输入 token 分母与调用数；未报告不可当作零命中，也不可用其输入量稀释已知命中率。有效零命中仍属于已报告。
- 页面只在项目与行集一致时显示本轮缓存统计；命中率为 `cachedPromptTokens / cacheReportedPromptTokens`，没有有效分母显示「—」，部分调用报告时标「部分」。悬停与 ARIA 给出统计明细；切轮、清除及外项目响应不得保留旧比率。本轮汇总属于运行状态，不写入长期备注或旧结果快照。

验证：`node --test scripts/ai-token-usage.test.js scripts/ai-cache-metrics-client.test.js scripts/ai-model-timeout.test.js scripts/ai-connectivity.test.js`，共享传输或客户端变更另运行 `npm test`。

## 模型能力与思考档位

- `ai/model-capabilities.js` 是两端能力识别的唯一实现；`browserModelCapabilitiesSource()` 将清单与纯解析函数、显式依赖注入翻译比较和说话人工作台，不带网络调用或服务端缓存。`workbench-shared.js` 不得另写一套模型正则。
- 能力优先级为内置人工清单、端点声明、models.dev、名称启发式、保守默认。端点读取 `reasoning_supported_efforts` / `reasoningSupportedEfforts` / `reasoning_efforts` / `reasoningEfforts`、网关的 `supported_reasoning_levels`（`{ effort }` 对象数组）与 `reasoning_levels`（字符串数组），以及 `reasoning_options` 中 effort 类型的 values；取到的值按思考档位词汇表过滤（如网关声明但本机未登记的 `ultra` 被丢弃），没有声明档位的推理模型只允许模型默认，不臆造 low/medium/high。
- 名字匹配可剥显式区域前缀、vendor 前缀及档位变体后缀，但请求与显示 ID 不变。`max` 模型档和 Ollama 冒号标签不得误剥。网关在 models.dev 未注册时先查可识别的上游厂商，再跨提供方查找。
- Gemini 3.8 Flash 路由清单限定 low/medium/high；客户端、配置清洗、子阶段、角色上下文及请求体均遵守该档位集，思考参数不能错误映射成 temperature。
- 预设与全局/项目配置通过 `modelMetadata` 保存能力白名单；浏览器恢复时继续核对模型列表的接口地址，并在切换连接后清除旧能力。请求携带的 `modelMeta` 必须与当前模型 ID 完全相同才参与解析；各阶段从自己的预设选择能力，禁止借用主配置的同名模型能力。
- 回归：`node --test scripts/ai-model-capabilities.test.js scripts/ai-provider-config.test.js scripts/translation-module-boundaries.test.js`，修改共享浏览器规则后还须运行 `npm test`。

## 提示词五层组装体系

本文规定提示词的**五层**组装契约，`proofread-contract.js` 顶部保留与实现同步的摘要，任何模块都不得另立一套口径：

1. **① 通用侧**（`sharedInstructions`，标 `【通用校对规则】`）＝与作品/模式无关的任务契约；其中片段、noteref 语义与原文外内容分别按 `fragment`/`noteref`/`outOfScope` 现象命中，其余核心契约每行常驻。
2. **② 模式层**（`modeContracts`）＝当前模式的列语义与结论字段。
3. **③ 特化侧**（`ai/profiles/` 档案，标 `【成品校对规范：<name>】`）＝工作阶段规范。
4. **④ 动态上下文**＝**五个段**（译名表命中段、说话习惯段、说话人判断段、低分归因段、线上查证段），命中该行/该章/该轮才注入。
5. **⑤ 固定输出约束**＝noteref 硬性约束、全局术语表、JSON 输出约定，每行全量。

五层划分表达规则归属；实际组装按缓存前缀安排：**①常驻 → ② → ③常驻 → ⑤ → ③本行命中 → ①本行命中 → ④**。常驻规范与固定约束构成稳定前缀，按行裁剪仍保留，不能为缓存改成全量注入或改变条目文字。用户载荷的固定任务、模式、档案和输出 schema 同样位于行号、文本、命中资料与上下文之前；复审与仲裁的固定 schema 说明先于当前行载荷。

- `buildProofreadSystemPromptParts` 提供完整正文与稳定前缀，原字符串构造接口继续可用；默认提示词的完整预填、旧版自定义提示词清理、实体闸门及双语裁剪仍须兼容，条件规则不能残留或重复。
- `src/ai/prompt-contract.js` 的 `createSystemMessage` 用非枚举 Symbol 标记稳定前缀的字符边界，正文仍是完整字符串。该标记只在同一进程传到共享请求构造器，不进入 OpenAI-compatible JSON、生成快照或模型可见文本。
- Claude 原生请求将标记的 system 拆成稳定、动态文本块，仅稳定块添加 `cache_control: { type: "ephemeral" }`（默认 5 分钟），不为当前行或动态后缀创建缓存断点。未标记的旧调用保留原字符串格式；共享传输不得自行猜测领域稳定边界。最多发送四个显式断点，多 system 消息一旦出现动态或未声明内容，就不再为后续消息添加断点，避免累计前缀把动态内容纳入缓存写入。
- 说话人推断复用相同传输能力，固定 system 可声明全长稳定前缀，user 的输出 schema 位于逐行事实之前；不改变说话人结果缓存与备注空间。调度仍按既有成功、限流与熔断反馈运行，不以未知缓存统计盲目降并发，也不添加额外付费预热请求。

缓存机制依提供商而异，断点与前缀优化不保证实际命中；官方接口约定见 [Claude 提示词缓存](https://platform.claude.com/docs/en/build-with-claude/prompt-caching)、[OpenAI 提示词缓存](https://developers.openai.com/api/docs/guides/prompt-caching) 与 [DeepSeek 上下文缓存](https://api-docs.deepseek.com/guides/kv_cache/)。验证使用本地 mock 请求、提示词条目集合等价和稳定前缀回归，不以字符数声称 token 命中率。

### 「提示词分层」与「判定链」两个视角

- **分层回答“这一次请求里注入了什么”**（①②③④⑤）。
- **判定链回答“结论怎么一步步来的”**：
  译名表预处理（只有纯术语行直接出结论，其余命中行——含术语冲突——把术语与冲突线索注入提示词）
  → 模型基础轮 + 上下文轮
  → 低分归因与修复（极低分行按相邻行解释原因再修）
  → 线上查证（按站点顺序 + 自行检索）
  → 输出侧确定性工序（成品格式门禁 → 标点规范化 → 语言护栏）
  → 阶段结论分发（尚未终审的存疑行待终审；终审成功后只定案为改或不改）。
- **两者的对应关系**：
  - 译名表对应第 ④ 层的术语段；
  - 模型基础轮与上下文轮对应第 ①②③⑤ 层加相邻行；
  - 极低分复核对应第 ④ 层的低分归因段；
  - 线上查证对应第 ④ 层的线上查证段；
  - 输出侧三步（成品格式门禁、标点规范化、语言护栏）都是结论产出**之后**的确定性工序、不读提示词，不对应任何一层；终审改案被作废时保留原译并记明原因，不注入任何新层。
- 新增任何一层/一段时，更新本文及代码顶部摘要；`AGENTS.md` 只维护契约入口，用户可观察行为改变时才更新 README 的功能说明，避免复制一套分层细则。

### 分层纪律与前缀表

- 第 ④ 层的段一律经 `proofread-contract.js` 的 `dynamicBlockPrefixes` 剥离后再注入，段首标记由各自的注入层定义并导出（`TERM_BLOCK_PREFIX`、`speechHabitPrefix`、`【说话人判断（`、`LOW_SCORE_PREFIX`、`WEB_LOOKUP_PREFIX`），**新增动态段必须同时登记到那张前缀表**，否则自定义提示词里的旧段会残留成两份。
- 段内顺序按“由内到外补充资料”排列：术语命中 → 说话习惯 → 说话人判断 → 低分归因（相邻行）→ 线上查证。实现将说话习惯与说话人判断合成一个 `speechHabitBlock` 参数，二者仍是独立的动态段。
- **同一条判据只写一层**：字段默认值、档位定义、needsContext 口径、片段处理只写在通用侧；`modeSchemas` 只负责“键名 + 类型/枚举”（不重复定义档位，也不用分数区间描述 grade）；特化档案不复述任务契约；说话人判断口径只由动态段 `speakerCheckBlock` 自己带。
- **不要在别的层里复述固定输出约束的段首标记**：`硬性格式约束`、JSON 约定行这些字面量在最终提示词里必须唯一。
- **不要引用动态段**：`【说话习惯】`/`【说话人判断】` 这两段只在命中该章/该行时才存在，档案里不要写“判断依据见【说话习惯】段落”。
- `modeSchemas` 是每一行都要重发一份的对象（在 user 载荷里），它只留键名与类型/枚举，把含义留在系统提示词或命中的动态段里。

---

## 特化档案与按行裁剪（Row Features & Entity Gating）

### 规范来源与同步义务

通用档案 `profiles/novel.js` 提供不依赖具体作品的成品校对规则，默认供不同作品使用。项目采用的译名与说话习惯由所选档案和导入表格决定；`profiles/demo.js` 是显式选用的作品示范，其设定与译名裁定不成为其他项目的默认前提。

维护与 index-X 共享的内置规范条目或该项目适配时，规范正文来自 index-X 的 `docs/translation-spec.md`（标点与字形、成对标记与句末点号、注音与译注、语气词与拟声词、语义、译名、证据边界），`tools/check_translation_spec.py` 的 `P1`–`P16` 是同一规范的机器检查实现。其 `translation-name-selection-spec.md` 管译名取舍，`translation-name-rulings.md` 管该项目已生效的译名裁定，`x-translation-differences.md` 记录其与维基译名表的人为固有差异；这些作品或版本裁定只约束相应档案与适配。

上述共享条目仍须遵守「规范正文 → 机器检查 → AI 档案」三处同步：上游改规范时同步本仓库对应条目，修改共享条目时回头校准 `translation-spec.md` §七 的「AI 档案」列；共享范围内口径不一致时以上游规范正文为准。逐条对应关系见该节，其中 `P12`（单个省略号）有意不在 AI 档案里单列。其他项目独立档案不自动继承示范作品的裁定。

上游新增的整句语义分轨、防过度修改及超 BMP 码位证据边界由 novel 常驻条目实现；核心设定、達人三层裁定和材料字码位由 demo 持有。标题译名不进入正文校对；维护脚本中的超 BMP 字面量使用显式码位转义。

第 ③ 层分**三种**条目形态（写法与选择标准写在 `profiles/novel.js` 文件头）：
1. **字符串**＝常驻（语义判断类：遗漏信息、否定时态、译名一致性、作品专有写法、证据边界）。
2. **`{ text, features: [...] }`**＝按行条目（离开特定版式/文字现象就无从谈起的规范：注音、傍点加粗、译注标记、分页图片、空行、省略号、「！？」、引号用途、括号与成对标记内侧的句末点号、间隔号与西文缩写、连接词衔接、拟声词语气词、数字单位）。拿不准就写常驻。
3. **`{ text, characters: [...] }`**＝第三形态（实体条目），只在「这条规则离开那个名字就无从谈起」时使用。

### 裁剪规则与纪律

- 角色口癖与说话特色**不写常驻档案**：只在动态说话块真正注入时随块出现，避免每条普通叙述都背负一套说话规范。
- 排版层里只有**标点全角化**破例常驻；它和省略号条目都必须正面约束模型**自己写出**的 `revisedText`。`ellipsis` 特征的门槛是**两个**连续半角点（`\.{2,}`）。
- 按行裁剪的依据是 `ai/row-features.js`（`detectRowFeatures({ source, target })`）：
  - **探测不出/行数据缺失一律按命中处理**（`detectRowFeatures({})` 返回全部特征，宁可多花 token 也不丢规范）；
  - **特征只描述现象不描述结论**；
  - **不猜语义**；
  - `FEATURE_RULES` 与 `FEATURE_IDS` 必须一一对应。
  - **注音特征两侧同权**：`ruby` 在原文侧的 `<ruby>基文<rt>注文</rt></ruby>` 形态同样算命中。
  - `fragment` 是保守现象探测：缺句末标点、以接续词/助词或逗号收尾均算命中。
  - `outOfScope` 只在目标文本出现特典、后记、译注、制作信息等类别词时命中。
  - `directionalSymbol` 负责通信标识等方向敏感符号（如 `∨` 与 `＞`）。
  - `middleDot` 只探测**目标列**的间隔号与西文缩写（中文间隔号 `·`、日文点号 `・`、字母后的下脚点）：原文（日文）里的 `・` 本来就是日文点号，拿它触发会把整卷人名行都算进来，而这条规范管的是中文成品怎么写。
- **实体闸门**（`ai/name-entities.js`）：档案用 `characters: ["甲野一郎"]` 声明适用范围，`detectRowEntities({ source, target, entities })` 命中才注入。
  - 声明名单只能由档案给出；
  - 探测不出按命中；
  - 长别名优先；
  - 必须能审计（走 `profileLineStats().entityGated/entitySkipped`、`promptLayerReport().entities` 与 `promptTrimSummary()`）。
- `profiles/index.js` 的 `normalizeLine` 必须保留对象形态；声明了未注册特征的条目按常驻处理并告警一次。页面预填和审计用全量（`proofreadPromptFor(...).system`）；只有发请求时才按行裁剪，`TRANSCOMPARATOR_FULL_PROMPT=1` 可退回全量。
- **常驻条目直接抬高每一行的成本**：`scripts/proofread-prompt-layers.test.js` 的「真实行样本保持压缩后的请求预算」用带成对标记的 demo 样本分别约束 system、user 与单行请求总字符数，上限以测试断言为准，字符数不等于 token 或费用。新增规范时优先挂到按行特征上；确实要常驻或调整预算时，先运行该测试并测量样本，按实测值调整对应基线，在所属契约说明规则归属，在提交正文记录扩容原因与验证结果。历次条目与测量变化归档到 [AI 审核历史](../architecture/AI_REVIEW_HISTORY.md#规范同步与请求预算演变)，测试注释只解释当前样本和测量口径。

---

## 输出侧确定性三大门禁（漏斗模型）

「提示词只能要求，确定性闸门才能保证」。结论产出之后的工序是漏斗顺序：
`ensureRevisedText` → `applyFormatGuard` → `normalizeDecisionPunctuation` → `guardTargetScript` → `decisionToResult`。

### 1. 成品格式门禁（`ai/format-guard.js`，`applyFormatGuard`）

`revisedText` 会被人工直接写回成品，结构必须严格保证：
- 一行就是一个成品段落，段数由目标列当前行给定（按 `\n{2,}` 切出的片段）。
- **三档处置**：
  1. 能确定性还原就修：并回模型插入的换行/空行/`<br>`、去掉首尾空白；目标列单段时段落分隔一并并回（中日文之间不加分隔符、两侧 ASCII 补空格）。
  2. 结构性事实对不上就作废修订：目标列 ≥2 段而段数不一致，或 noteref 标记增减，作废 `revisedText`、置 `needsContext=true`，原因并入 `summary`；尚未终审时转终审，终审后按「终审二元定案」一节保守定案为不改。
  3. 防呆：`summary`/`suggestion` 里的换行折叠成空格，防止破坏按行解析层。
- **三条纪律**：只动结构与内联标记不动文字；修不了的上游改案转终审，终审改案不合格则保留原译；改动必须留痕（备注分析栏写「格式自动规范化：…」）。
- 计数走 `status.formatFixes`/`formatLineBreaks`/`formatParagraphs`/`formatNoteFields`/`formatVoids`，开关为 `formatGuard:false` / `TRANSCOMPARATOR_FORMAT=0`。

### 2. 输出侧标点规范化（`ai/punctuation.js`，`normalizeDecisionPunctuation`）

- **宽度与体例**：
  - 中文语境（标点最近的左右非空白字符里有中日文）的半角标点转全角（`，。？！；：（）`，省略号统一成 `……`）。
  - **英文句子保持半角**：反向还原要求**正向 ASCII 证据**（标点紧邻的左右字符都是字母/数字，或一侧是、另一侧是行边界且整段无汉字/假名）。纯标点行或拟声行不会被误判为英文。
  - 中文语境可配对双引号转直角引号：`“…”` 与 `"…"` → `「…」`；无法配对或英文语境弯引号作废整条修订（`status.punctQuoteVoids`），终审前转终审，终审后保留原译。
  - 紧贴 ASCII 字母/数字的点豁免（`3.5`、`e.g.`、`S1_01`）。
  - 内联标记（`<ruby>`/`<rt>`/`<a epub:type="noteref">`）先摘后还原。
- **成对标记内侧句末点号还原**（`restoreTerminalPunctuation`）：
  - 中文规范要求完整句末点号在收尾标记内侧，日文常在收尾前省略。若模型误删，确定性补回。
  - 判据四条同时成立：被删段是单独一个 `。！？`；目标列里紧跟收尾符号（`」』）】〕`）；该收尾符号在修订结果仍在原位；补回后不连成「。。」。
- 留痕与计数：备注分析栏写「标点自动规范化：…」，计数走 `status.punctFixes`/`punctToFull`/`punctToHalf`/`punctQuotes`/`punctQuoteVoids`/`punctRestored`，开关 `punctNormalize:false` / `TRANSCOMPARATOR_PUNCT=0`。

### 3. 输出侧语言护栏（`ai/ai-proofread.js`，`guardTargetScript`）

- 目标列当前行**本来不含假名**而 `revisedText` 含假名时，作废修订结果、置 `needsContext=true`、备注写明原因；尚未终审时转终审，终审后保守定案为不改。
- 拦截诱因：原文有注音而目标列没有时模型照抄读音，或上下文轮把相邻行原文当成可复制文本。
- 计数走 `status.scriptLeaks`。

---

## 档案注册与叠加规范

- 档案通过 `profiles/index.js` 注册（`listProfiles`/`resolveProfile`，未注册回落 `DEFAULT_PROFILE_ID`）。内置档案为 `profiles/novel.js` 与 `profiles/demo.js`；用户档案走 `profiles/local/*.js` 或环境变量 `TRANSCOMPARATOR_PROFILE_FILES`。
- 本机档案走**叠加**：文件写 `{ extends: "<既有 id>", ...差异字段 }`，合并后沿用基底 id（`name`/`summary`/`speechHabitScope` 覆盖，`sections` 按标题追加/替换，`termTables`/`speechTables` 合并去重）。
- 档案 id 是稳定槽位，文档与测试一律按 id 引用档案。
- 作品相关具体内容集中在 `profiles/demo.js` 与 `text-utils.js` 正文边界清单；测试夹具优先使用中性人名。
- 通用界面、用户文档、错误提示和模型上下文使用「项目写法 / 其他版本 / 参考写法」。历史表头只在读取边界兼容：`x版` / `x版本` 对应项目写法，`网翻` 对应其他版本，`台版` / `台版（转简中）` 对应参考写法；`Base_Ori` / `Base_Trans` 等旧译名表列名也继续识别。保留内部 `x` / `net` / `tw` 键以读取已发布快照，不把这些兼容细节写成产品的版本前提。

---

## 译名表与注音口径（`ai/term-table.js`）

### 生成前挂载与项目边界

- 控制台 `public/setup.html` 在生成前登记两类可选辅助表，`input-selection.json` 的 `termTables` / `speechTables` 保存归一化后的路径数组。空数组明确禁用对应表，不得回落到档案或环境变量；两项互不依赖。
- 新生成项目的构建层与 AI 校对/预筛均只用该快照的选择；请求体不能替换它，切换特化规范不改变挂载。表层仍按档案槽位组织，作用范围由档案决定，但表来源由项目决定。辅助表不参与 `projectKey`、`rowsSignature` 或行签名。
- 两类表均只接收外部 XLSX / CSV / TSV / JSON，不提供内置数据或 JavaScript 模块读取路径。旧快照缺少这两个字段时保留旧档案/环境变量解析口径。离线脚本默认读取项目选择，显式 `--table` 可临时替换用于诊断。
- 应用布局保留项目选择，旧版表层重算使用同一份选择；不能因数组为空重新启用档案表。原路径仅保存在服务端输入选择与本机状态中，浏览器内嵌的表层仍仅存文件名。
- 导入按归一化后的显式表头匹配：共享读取器拒绝重名表头与未闭合的分隔符引号，支持 CSV 引号内换行。译名表需原文与译名列；说话习惯表需角色列，另至少有口癖、项目写法或备注中的一类列。保留旧表别名及仅备注的角色规则；空项目写法不得变成明确的 `-`。格式与列名的用户说明归根 README 和控制台，不以猜列位置兼容未知表。
- 新产出备注使用 `[译名表]`，读取备注及剥离旧动态提示段时兼容历史 `[对照表]` 与旧标题，避免旧备注失去阶段识别或重复注入术语段。

验证：`node --test scripts/auxiliary-tables.test.js scripts/input-selection.test.js scripts/term-layer.test.js scripts/speech-habit-layer.test.js scripts/setup-import.test.js`。

译名表由 `ai/term-table.js` 在预处理阶段查表，按 `evaluateTermRow` 四类结论分流：
1. **`term-only`**：整行只有术语，直接出结果，**跳过模型**。
2. **`consistent`**：术语一致但整行不止术语，注入术语后交模型。
3. **`advisory`**（存疑）：命中基文全是假名，可能为普通词，注入术语交模型结合上下文判断。
4. **`conflict`**：强证据差异，注入冲突线索后照常交模型；并在预筛阶段豁免规则/相似度预筛。

### 判定口径与注音规则

- 判定门槛为 `TERM_STRONG_MIN_LENGTH`（3 字）。2 字词、读音别名、分段别名只能确认一致，不能指控译名错误。
- 表里原文列的 `【】` 仅用于注音定位，匹配与展示一律用去括号的 `plainSource`/`plainTarget`。
- **人名内部断句**：达到强证据门槛的人名完整基文别名允许跨行内逗号、顿号、省略号、间隔号、横线或水平空白匹配，姓名各字仍须按顺序完整出现，相邻姓名字符之间最多 8 个分隔符；不跨句末点号、引号、换行或普通正文拼接，日语长音符 `ー` 不作为分隔符。该命中按完整术语参与判定、覆盖率、页面术语块与模型提示词，原文和译文中的断句标点保留。
- 译文侧按同一人名内部断句口径核对完整标准译名；标准姓名区间之外出现与标准译名不同的完整原文姓名或表内「其他译名」时，差异优先于正确姓氏或同一行另一处正确全名。嵌在标准姓名内部的较短旧写法不构成冲突；同一行标准姓名与独立旧写法并存时，只提供证据交模型定位，不生成全局替换改案。未知错名不靠姓后相邻汉字猜测。只出现姓或名仍按分段证据处理，不因此把同姓的其他角色注入提示词；非人名不使用这条跨标点匹配规则。
- **注音条目双侧证据**：非人名条目声明注音时，原文侧需有注音对或正文出现注文，译文侧需注在中文译名上或注音内容为该读音。两侧同时成立为 `full`，仅一侧或无证据则降级为 `demoted`（只作一致性证据，不指控、不计入覆盖率）。人名条目（`PERSON_TYPE`）豁免双侧注音要求。
- 口径变化必须递增 `TERM_LAYER_VERSION`（当前为 **9**）。旧版人名断句判定不得复用，应用布局时重算术语层；既有审核结论不会自动改写。
- 判定分工：构建期算一次落盘到 `translation-compare.json` 顶层 `termPrefilter`；运行期交叉校验命中集合与跳过集合。

---

## 低分归因层（`ai/low-score.js`）

排在模型轮之后、线上查证之前：译名表 → 模型 → **低分归因与修复** → 线上查证 → 输出门禁与阶段结论分发。
- 解决极低分在逐行视角下原因不同的问题（整行错位、互换、残片、代词省略等）。
- **触发条件**：`needsEdit=true`、非 `needsContext`/`unclear`、扣分达 `lowScorePenalty`（默认 60，score ≤ 40）、前后至少有一行可供复核。不用档位兜底。
- **纪律**：错位必查（核对相邻行配对）；**原文行序不动**（禁止建议对调两行译文）；上下文优先（归因不了继续补行）。
- 归因结论写在备注分析栏（`分析：` 之后、「修改结果：」之前）。开关 `lowScoreCheck:false` / `TRANSCOMPARATOR_LOW_SCORE=0`，窗口 `lowScoreRows`（1–4）。
- 阈值配置优先采用请求的 `lowScorePenalty`，否则读取 `TRANSCOMPARATOR_LOW_SCORE_PENALTY`，均限制在 0–100；未配置时使用默认值。

---

## 线上查证层（`ai/web-lookup.js`）

排在低分归因之后、输出门禁与阶段结论分发之前：
- 档案声明 `wikiSites`（有序：声明顺序即查询顺序）。
- 站点列表按请求 `wikiSites` → 环境变量 `TRANSCOMPARATOR_WIKI_SITES` → 档案声明的顺序取首个非空来源；环境变量中的多个入口用分号或换行分隔。
- **触发条件**：本行有 `advisory` 命中（假名写法存疑），且模型返回 `needsContext`/`unclear` 且已补过相邻行。
- **执行方式**：程序分轮驱动，一轮只给一个站点，最后一轮为自行检索，最多 4 轮。模型定论后立即 break。
- **纪律**：不给直达链接，只给站点入口与词条名；本机不抓网页；不许凭记忆猜；只发术语名与片段。开关 `webLookup:false` / `TRANSCOMPARATOR_WEB_LOOKUP=0`。

---

## 说话习惯与说话人判断层

- 章级判定与模型无关，构建期算一次落盘到 `translation-compare.json` 顶层 `speechHabits` 块；指纹过期才回退现算。改动判定语义必须递增实现中的 `LAYER_VERSION`，本文不缓存其当前数值。
- **按角色收窄**（`speechHabitBlockForRow`）：单行提示词只带“本行提到了该角色”或“本行原文出现了其任一口癖”的角色规则。收窄单位为角色而非单条口癖。
- **口癖位置判据**（`hasHabitOccurrence`）：句末语气词必须落在句末；单字汉字口癖必须落在词首；判定前先剥掉注音标记。
- 说话习惯表与译名表统一经 `core/spreadsheet.js` 读取外部表格；档案只持有规范和作用范围，不持有表条目。`-` 是明确不作特殊处理，保留为 `noSpecialHandling`。
- 说话人判断段里“只作线索”的候选按真实原因（`clue-only`、`none`、`locked`）分组说明。

---

## 上下文主动补充机制（请求级优化）

为避免单行孤立输入造成模型误判，基础轮在以下形态下主动补充相邻行：
1. **引语跨行合并前置**（`findSpeechMergeContext`）：日文原文为未终结接续片段，中文译文末尾引入言语动词（如“叹了口气问道”），主动补同章下一行，避免误判增译。
2. **承接重复开头**（`findContinuationContext`）：短行是下一行开头的先现（如 `それは。` → `それはとても…`），主动补下一行，禁止当独立句另译。
3. **零主语代词承接**（`findInferredSubjectContext`）：日文省略主语而中文依前文补出第三人称代词，主动补前序 1~2 行，避免臆测主体或误判擅改。

---

## 阶段编排与旧接口兼容（`stagePlan` / `runQueue`）

三阶段（Gatekeeper 初审、Stylist 文学复审、Arbiter 终审仲裁）的领域顺序由 `stagePlan` 归一。新页面的共享池按允许阶段形成流水线，通道容量及循环规则见[共享预设池与循环调度](#共享预设池与循环调度)。以下独立阶段与一键接口保留给旧快照：

- **单阶段**：`targetStage` = `stage1`/`stage2`/`stage3` 时，只执行对应阶段，不因下游配置齐全而扩大执行范围。阶段二/三只消费启动时最新备注快照中的已有候选，不接收其它独立阶段随后产生的结果。
- **一键流水线**：`targetStage: "all"` 才将全部已启用阶段连成逐行流水线。配了 `stylistConfig`（或 `singleModelPersona`）才启用复审；配了 `arbiterConfig`（或 `singleModelPersona`）且 `arbiterEnabled !== false` 才启用仲裁。阶段三配置不依赖阶段二；未启用复审时，仲裁只处理已有复审分歧，不把初审直接接成仲裁输入。

执行范围如下：

| 请求阶段 | 执行范围 | 队列来源 |
| --- | --- | --- |
| stage1 | 只跑初审 | 本次初审候选 |
| stage2 | 只跑复审 | 启动时已有的初审候选 |
| stage3 | 只跑仲裁 | 启动时已有的复审分歧 |
| all | 初审及已启用的复审/仲裁 | 已有待办与本次上游逐行产出 |

启动前必须逐一校验本次参与阶段的所有实际连接；空白模型与 `custom` 占位值作为配置错误返回 HTTP 400，不得进入派发队列或改写运行状态、结果及异常计数。只有顶层旧请求省略 `model` 字段时才允许协议默认值，显式空值不得被默认模型掩盖；子配置与池内预设必须自带模型，缺失或空值不得被过滤后回退其它配置。热更新同样先校验完整新集合（包含移除全部预设后的阶段回退配置），失败时保留当前通道与运行状态。独立阶段不校验未参与阶段的模型。回归：`node --test scripts/ai-stage-controls.test.js`。

流水线的阶段之间靠内存队列衔接，谁都不等前一阶段整体收尾：`executeStage1` 每完成一行，判定 `isNeedsEdit || isUnclearOrNeedsContext` 且复审仍启用时，通过 `dispatchers.stage2.enqueue` 把完整 `s1` 交给复审；`executeStage2` 判定 `arbCheck.triggered` 且仲裁仍启用时，通过 `dispatchers.stage3.enqueue` 交给仲裁。旧接口定向停止某阶段后不再向它派发或追加候选，其它已运行阶段继续处理自己的队列。共享池阶段外观复用上述领域调用，真正请求派发统一进入 `pool-dispatch.js`；只有旧路径使用 `stage-dispatch.js` 的阶段独立通道及 **stage3 → stage2 → stage1** 顺序。

### 终审二元定案

三个阶段成功处理完的行，最终只能是 `是否需要修改：是` 或 `是否需要修改：否`，不得生成「待人工确认 / 待人工检查」终局：

- **终审提示词**：双语、三语统一只允许 `finalDecision=keep|replace`。证据不足以支持修改时返回 `keep`，不能把判断转交人工。
- **终审成功返回**：只有确定采纳且有可用完整改案时才能定案为改。证据不足、旧模型仍返回 `unclear`，或没有可用完整改案时，一律保守保留原译，清除最终存疑状态与默认修改结果，并在分析栏保留原因；初审和复审过程稿仍可查看。
- **终审成品门禁**：终审改案被格式、标点或语言护栏作废后，同样定案为不改并保留作废原因，不得重新落入待人工或待终审。
- **成品门禁新增的仲裁候选**：一键流水线已启用仲裁时，复审原本无分歧、但成品门禁作废改案后产生的待终审也须追加到仲裁队列，不能因早先未触发分歧而漏审。单独阶段仍只处理自身，不因此级联启动仲裁。
- **尚未完成终审**：存疑行继续为 `是否需要修改：待终审`，统计为 `finalPendingArbiter`，不是终局结论。真正的终审调用异常继续保留异常与仲裁待办，不能伪装成成功的 `keep`。
- **未定案记录兼容**：不改写旧存疑备注，`finalNeedsCheck` 继续兼容旧版 AI 存疑与预筛结构冲突；界面仅在有数据时显示「未定案记录」。旧终审存疑须重新运行终审，才能得到新的二元结论；预筛结构冲突继续按预筛规则进入审核，不自动改成待终审。人工确认、人工编辑与显式选中的阶段版本均按既有契约保留。

配套两条纪律：

1. **复审「采纳」必须定案**：`runStage2Stylist` 在 `attitude === "accept" && decision.stage1RevisedText` 时要把 `better` 一并改成定案值（双语 `neither`、三语 `counterpart`），同时解除 `needsContext`，不得让初审残留的 `unclear` 把完整改案重新判为待终审。
2. **存疑未解除必须升级终审**：`shouldTriggerArbitration` 的第 5 条判据是「初审存疑（`needsContext` / `better === "unclear"`）且复审没能解除它」。复审「采纳初审改案 / 给出自己的改案 / 驳回」都算解除；只表态采纳、却没有可用改案的行仍须交终审。

**措辞纪律**：终审前的格式、语言、标点作废及低分归因、线上查证兜底写「转终审确认」「已作废，等待终审裁决」。终审成功后证据不足或改案作废写明「保留原译」及原因；真实调用异常仍写调用异常，不得写「转人工确认」或成功定案。

### 独立阶段二/三的队列来源

`startProofread` 在项目校验、结果与任务初始化之后调用 `ai/stage-inputs.js` 的 `prepareStageInputs`。它接收限定配置、现有 `stagePlan`、最新备注、明确的备注快照存在标志、上一轮可复用结果与本轮结果查询，返回初审候选、完整 `stageItems.stage2`/`stageItems.stage3` 及 `skippedDone` 增量，不共享可变 `status`。术语定案、规则/相似度预筛、日志与网络执行继续归任务入口。

行的上一阶段结论有两个来源，**优先内存**：

1. **复用上一轮的内存结论**：任务入口的 `reusePreviousResults` 判断独立 stage2/stage3，或 `continueOnly` 且本次覆盖到仲裁，并要求结果实例有同 `projectKey`/`rowsSignature` 的结果；`resetStatus` 从结果实例取得上一轮集合。准备 module 逐行优先读该集合，再读本轮结果，且仍核对最新备注。项目或真实行集变化后不得复用，重新发布相同行集不因此失效。
2. **从备注文本反推**：准备 module 内部重建初审与复审条目。有损路径保留 `lowScore:null`、评分 `80` 兜底与「参考/对照」的 `better` 反推。服务重启或缺少满足作用域与备注约束的内存结论时走这条。

- 备注快照存在与否由原始请求明确传入：`rowNotes:{}` 仍是有快照，会阻止旧内存复活；缺失/null 不强加吻合校验。不能从清洗后总存在的 `config.rowNotes` 猜测。
- 内存复审条目浅拷贝 decision 并修正存疑 `better`；继续仲裁且内存带完整 `decision.stylistReview` 时保留原 decision 引用，其余从备注重建。标签与文本保留 `||` fallback；`tw` 仍取原 `row.tw`，不换成 `twCn`。条目与 rows 不冻结，派发随后还会附加预设字段。
- 跳过统计沿用各起点口径：初审只把 completed 行计入 `skippedDone`，续跑下游和术语定案不计；独立复审/仲裁不计 completed 行，非候选和 continueOnly 下已经完成对应阶段的行才计入，直接续跑仲裁也不计入复审跳过。
- 术语预处理只在初审起点先运行，再把 `resolvedByTermTable` 交给准备；独立复审/仲裁不新增术语预筛。返回的初审候选继续由入口做规则/相似度预筛，`queued` 仍按最终初审队列加下游条目计算。
- `isStage2Candidate`、`isStage3DisputeRow` 的现有调用契约保留，由任务模块重导出同一实现；准备 module 不反向加载任务入口。验证：`node --test scripts/stage-inputs.test.js scripts/ai-smart-concurrency.test.js scripts/multi-stage-pipeline.test.js scripts/stage-note-state.test.js scripts/multiline-stage-notes.test.js scripts/translation-module-boundaries.test.js`。

### 当前轮次备注与待办的唯一判据

- `ai/stage-note-state.js` 是当前轮次备注与阶段待办判定的共享实现，由构建器序列化到页面。统计、点击筛选、续跑跳过和服务端队列都读取最新 `[AI校对]` 块，历史块不参与本轮完成判断；人工确认行不计待办。
- 请求携带备注快照时，内存结论还须与该行最新块一致才可复用；已清空或不在备注快照里的行不得借旧内存重新入队。
- 复审完成读 `.reviewed`，仲裁完成读 `.arbitrated`；阶段名、调用异常行或历史结论都不是本轮完成证据。
- 复审调整和改案差异保留为历史分歧，但不等于仍需仲裁。已复审、没有下游异常及显式升级标签，且明确不改，或明确修改并已有非空「修改结果」的记录为复审定案；不再计入仲裁待办或被恢复成仲裁任务。显式待终审、提交/升级仲裁、真实仲裁异常和缺少定案证据的旧分歧仍须续跑。复审实际命中仲裁判据时，即使本次不级联仲裁，也须发布显式待终审，不交付默认成品。服务端 `stage3Pending` 按各行共享判据增减，不能用 `stage2Diverged - stage3Arbitrated` 推算；结果摘要缺少完整阶段备注时可补充阶段证据，但不得越过备注中的异常或未定案状态。
- `splitAiNoteParts` 按轮次标记与结构化字段收齐记录，字段内部空行不得截断本轮复审或仲裁。备注没有结束标记，末尾「修改结果」续段仅在与独立阶段改案完整匹配时纳入；无匹配证据的人工尾注仍隔离。`splitNoteFields` 为客户端显示与服务端重建提供完整字段，保留多段改案的换行与空行。
- 旧空行截断导致 `revisionText` 与 `revisionTarget` 均为空的未人工确认记录，载入时可从完整最新块恢复改案；有目标列的人工清空、非空人工改案与人工确认记录不得被此恢复覆盖。

验证：`node --test scripts/stage-note-state.test.js scripts/multiline-stage-notes.test.js scripts/ai-smart-concurrency.test.js`。

### 默认修改结果只认末阶段真正采纳的改案

行上的「修改结果」是人工写回成品的唯一来源，默认值必须来自**被采纳的成品改案**，不能是过程稿：

- 终审结论是「不需要修改」（`是否需要修改：否`）的行没有默认修改结果：初审/复审改案只是过程稿，`parseAutomatedNote` 不得把它们回填成仲裁定案，`revisionTextFor` 也不得按「仲裁 ＞ 复审 ＞ 初审」把它当成待写回文本（真实事件：某卷 14 行写回了终审明确「维持原译」的阶段改案）。
- 下游阶段明确「驳回 / 维持原译 / 存疑」时不把上游改案向下传播；只有「采纳 / 同意」或终审标出「初审方案 / 复审方案 / 结合方案」时才传播。
- 用户显式切换过版本（`revisionStageActive`）或自己写过文本时以人工内容为准；存量备注在载入时只清「正好等于某个阶段改案」的自动推导值，不碰人工内容。
- 页面脚本内嵌在已发布快照里：改这一层后必须「应用新布局」+ F5，存量备注才会按新规则归一化。

验证：`node --test scripts/stage-review-reports.test.js`。

### 流水线续跑（`stage-inputs.js`）

启动共享池（或旧一键开始）、配了复审时，客户端固定发送 `continueOnly: true`，**已经有初审结论、只差复审的行直接进复审队列**，不再重跑初审：

- 判据是 `isStage2Candidate(noteText, memoryResult)` 成立、且 `stageNoteState(noteText).reviewed`、`.arbitrated` 与 `memoryResult?.stylistReview` 均不成立；不能用 `includes("Stylist复审")` 把异常留证或历史块当成已完成。
- 准备 module 将这些行放入 `stageItems.stage2` 并从初审候选排除；与初审刚产出的行进入同一个阶段派发实例。
- 译名表已经直接定案的行（`resolvedByTermTable`）不续跑，否则会白花一次调用。
- **没有这一步**，界面上「待复审 N 行」只能等初审把它们重新产出一遍，复审并发配得再高也派不出活来（现象：并发 20、实际只有 1 处理中，一行一行慢慢审）。
- 服务端兼容的 `continueOnly: false` 不走该续跑分支；工作台开始入口不再发送这一模式，也不在启动时清除备注。

### 阶段异常不得静默吞掉

一键流水线续跑时，`prepareStageInputs` 把已有复审结论、仍待仲裁的行直接交给已启用的 `stageItems.stage3`，不得重复上游或跳过它们；初始仲裁队列与其它初始队列一并计入 `status.queued`。单独开始复审不处理这些仲裁待办，单独开始仲裁则只准备当时已有的仲裁候选。仲裁条目优先复用带完整 `decision.stylistReview` 的内存结论；内存只留汇总 `stageResult` 时必须从最新备注重建复审意见与方案，不能把初审方案误当复审稿。`stageNoteState` 的复审候选包括「待终审」，即使初审没有提出改案、摘要也不含「存疑」字样。

`runStage2Stylist` / `runStage3Arbiter` **不在自己内部吞异常**：它们把错误挂在返回值的 `stageError` 上，由 `executeStage2` / `executeStage3` 统一 `throw`，再走那两处的标准错误处理——频控时重试、其余计入 `stage2Errors`/`stage3Errors` 并回退到上一阶段的方案。

- 反过来做（内部 `catch` 后只 `pushLog` 就回退）会让这一行**在指标上凭空消失**：既不算复审/仲裁，也不算异常。用户看到的就是「阶段三处理了很多行，定案数却一直不动、异常还是 0」。
- `proofreadRow` 的单行路径仍会拿到带 `stageError` 的返回值，调用方自行决定处置。

### 异常分类明细（悬停展开）

卡片上的「异常」只是数字，用户还需要知道**到底出了哪些问题**。因此异常在计数之外另存一份明细：

- **服务端**：`status.stageErrors`（阶段 → 行号 → `{ kind, message }`），随 `clientStatus().stageErrors` 回报聚合后的 `{ [kind]: { count, rows, sample } }`。记录点与计数同源：初审在两条失败 `addResult` 之前，复审/仲裁在 `stageNErrors += 1` 的同一处。
- **重跑要撤旧账**：`executeStage1/2/3` 进入时先 `clearStageError(阶段, 行号)`，成功即不再补记。只在失败处新增而不清除的话，一行重跑成功后旧明细会一直挂在悬停提示里。
- **三阶段统一保留未解决异常**：初审失败仍写独立失败备注；复审/仲裁失败在回退方案的当前 `[AI校对]` 块内写 `Stylist复审调用异常：…` / `Arbiter仲裁调用异常：…`，消息压成一行、置于「修改结果」之前，保留上游结论与成品正文。`stageNoteState().errors` 为统计与分类提供共享证据；下游失败不等于整行初审失败，继续留在对应待办队列。成功的新块不带失败标记，旧块退出本轮统计。下游取消与初审一致记作 `stopped`，备注包含「校对已终止」。
- **分类规则只有一份**：`ai/error-kinds.js` 是纯函数模块，服务端直接 `require`，构建器把常量与函数 `.toString()` 注入页面（见 `render-workbench.js`）。判定顺序有语义：拒答不算接口故障、503/529 及携带明确在途调用/并发超限语义的网关响应（例如 `too many plugin calls are in flight`）算频控 `rate_limit` 而非 5xx（普通 `502 Bad Gateway` 仍归 `server_error`，由 `isConcurrencyOrRateLimitError` 与 `parseRateLimitReason` 保持同口径）、非 JSON 响应优先于网络故障；客户端拿不到 `httpStatus`，用消息里的三位状态码兜底（`域名解析失败` 与 `JSON 解析失败` 都含「解析失败」，所以 bad_response 只认限定说法）。
- **余额与额度单列**：HTTP 402，或明确的 `insufficient_balance`、`insufficient_quota`、`billing_hard_limit_reached` 及余额不足、可用额度耗尽语义归为 `billing`，展示「余额或额度不足」。该判定优先于外层 429 和认证关键词；普通 429/503/529、每分钟请求数或 token 数限制仍归频控，不能因出现泛称 quota 就判为余额问题。客户端使用同一规则解析已有失败备注，无需改写备注或重新调用模型。
- **两端口径合并**：`computeStageMetricsFromNotes` 从失败备注得到本地分类（备注口径把「校对已终止。」也算失败行），`updateStageMetricsDashboard` 用 `mergeAiErrorKinds` 与服务端明细合并——**按行号去重、同一行以服务端为准**。两端观察的常是同一批行，但对同一行的归类可能不同（服务端看得到 `code`，备注只有文本），按类别取 max 会让这一行同时出现在两类里。服务端已登记的行号从本地各类里剔除，行号不重叠时取并集；行号样本有上限（`AI_ERROR_ROW_SAMPLE_LIMIT`），超出部分只有计数、无法逐行去重，同类里按 max 处理，宁可低估也不重复累加。
- **渲染**：`renderStageMetricsDashboard` 把明细写进 `stage{1,2,3}ErrorItem.title`——逐类只给「类别：N 行」，**不列行号、不带代表性消息**：悬停文本是给人看的摘要，异常定位靠失败备注与 AI 日志，把行号列进去只会把它撑成一份台账。无异常时恢复构建器写在 HTML 上的静态 title。明细里的 `rows` 只服务于上面的两端口径合并（去重键），`sample` 只随状态接口回报供排查；两者都不进悬停文本。
- **生命周期**：服务端 `stageMetrics` / `stageErrors` 仍只表示本次任务，启动新任务、清除运行记录、重启服务时清空；页面的三个阶段均从最新备注恢复仍未解决的异常，计数和分类按本地与服务端行号的并集显示。续跑不提前抹掉旧失败，成功结论到达后才解除；刷新与服务重启也遵守相同口径。旧版阶段二/三未写进备注的失败无法事后重建。
- 页面里不带服务端明细的 `updateStageMetricsDashboard()` 调用（如手动确认一行后的 `updateDoneCount`）会让数字与悬停最多失效到下一次轮询（≤1.5 秒），**不要为此在客户端另缓存一份服务端明细**：多出的状态要处理切项目、清空、换任务的失效，而收益只是一个自愈的闪动。

验证：`node --test scripts/ai-error-kinds.test.js scripts/ai-stage-metrics.test.js scripts/ai-smart-concurrency.test.js`。

### 共享预设池与循环调度

`poolEnabled: true` 启用共享池；旧请求省略该字段时保留原阶段接口语义。新页面只启动池，不再暴露单阶段与一键启动两套入口。预设池属于翻译工作台领域，不能把阶段、行、备注或结果塞进共享 `src/ai/`。

- **配置与范围**：`presetPool` 是显式的完整池，按 `presetId` 标识条目，每条携带完整连接、`stages`、`stagePriorities`。缺省允许三个阶段，显式空数组保持禁用；`poolPriorityEnabled` 默认关闭，开启时数值越大越优先。`poolMode` 为 `normal` 或 `loop`。空池或无效模型启动前拒绝，不能从主配置或协议默认模型补出另一条通道。
- **唯一容量**：`pool-dispatch.js` 为每个预设持有一份并发控制器、断路器、退避、运行计数及反馈统计，三个阶段共同占用。高优先级暂时无可执行任务时，空闲容量可执行其他允许阶段；不能预先把整批行绑定到某个预设，也不能给同一预设复制三份配额。`ai-proofread.js` 保留提示词、结果发布、阶段衔接和指标归属。
- **分配顺序**：阶段允许范围、通道健康、等待期限、拒答回避与重试预算先过滤候选；可选优先级和性能偏好只在可行任务间排序。优先级不抢占已发请求。多预设共享池使用结合近期窗口与指数加权平均的延迟估计，无样本通道仍保留冷启动探索与轮转顺序；形成明显快慢分化（差距超过阈值）时优先喂满快预设、相近速度保持轮转均衡，重试优先避开此前失败过的预设；慢通道在显著落后于快同行时触发有效配额软压制与尾单保护（快预设即将排空时不把最后待办交给慢预设，快预设停用或冷却过长时慢预设立即兜底）。短内容偏好根据本轮超时反馈，收尾偏好根据容量压力及队列余量；这些是派发启发式，不是模型质量评测。默认无阶段优先级时不能暗中把固定 3 → 2 → 1 当作用户优先级。
- **自适应超时与慢预设冷却**：`pool-dispatch.js` 导出 `TIMEOUT_SCHEDULING_POLICY` 与 `resolveTimeoutPolicy`（硬上限沿用 `MODEL_RESPONSE_TIMEOUT_MS`）。在途请求由池级看门狗在每次请求接入、释放或预设更新后实时重算并中断，底层 `fetch` 仅保留硬上限，不将发包瞬间的瞬态预算静态锁死进请求计时器：`peer_baseline` 依据同阶段/跨阶段非慢健康同行的近期延迟收紧上限（循环模式更激进，常规模式保留保守倍数）；只要同行已有样本且已建立基线（含推算上限封顶至硬上限的情形），即视为脱离冷启动、不再退回 `cold_start_failover`；`cold_start_failover` 仅在循环模式尚无同行基线、自身未证明为慢通道且存在完全空闲（无在途、无冷却、无待派发、自身观测耗时未超冷启动阈值）的未尝试健康同行时按其空闲配额受控切走，推迟同步状态过渡期的即时抢杀，并对同一行二次尝试放宽回默认上限避免全池慢模型连续误杀；`self_baseline` 在自身积累足够成功样本后拦截异常卡死。多预设下连续超时对故障通道逐步收紧并发并进入 15s → 30s → 60s → 120s 冷却（`waitReason: "cooldown"`），收紧后的并发压制需累积整轮成功且满足步进间隔后才逐步翻倍放宽；池中无其他健康替代预设时冷却与软压制自动失效；循环模式超时且存在未尝试健康预设时走短延迟快速换预设。由同行或冷启动主动切换触发的超时在前 4 次不计入永久错误率熔断窗口，连续第 5 次仍无成功则恢复计入；任意连续 6 次超时且期间无成功穿插直接触发 `timeout-streak` 熔断，隔离长时间挂起的僵尸独苗。取消信号仍优先按 `ABORTED` 收尾。`TRANSCOMPARATOR_POOL_TIMEOUT_SCALE` 与 `TRANSCOMPARATOR_BREAKER_TIME_SCALE` 仅用于单测时间缩放。
- **常规模式**：按当前待办和正常上游产出逐行推进，沿用限流退避与不可逆通道熔断；普通失败保留异常，结束本轮。
- **循环模式**：失败保留同一阶段的输入，每行按已重派次数独立等待 1 秒、2 秒等，封顶 30 秒（存在未尝试健康预设的超时重试使用短切换延迟）；等待到期且不在任何阶段待派发或执行中的行回到共享池，由可行的空闲通道接手，不等待其它阶段的慢请求全部结束。重试等待不阻挡普通待办、正常上游产出或其他已到期异常；同一行不得重复进入并行阶段。池的轮次表示当前最高重试深度，不作为全池清空屏障。成功后直接衔接下游，不要求用户重新启动一、二、三阶段；阶段暂时空闲不等于用户停止，重派后恢复运行投影。拒答记录绑定本轮的阶段、行号、预设 ID，禁止再给同一组合。非致命熔断（`failure-rate`、`timeout-streak` 按 1 分钟 → 3 分钟 → 6 分钟 → 10 分钟四档冷却；池内尚有其他未永久停用预设时，`limit-saturation` 按 10 分钟 → 10 分钟探测）在循环模式下自动换代隔离旧在途响应并进入冷却与单发半开探测，探测成功（或正常拒答）后从并发 1 起步慢启动复活、清零当前代次失败计数并触发 `recovered` 重新评估滞留待办（仍保留本轮拒答记忆及单预设同行累计尝试硬上限 6 次）；探测挡位耗尽或遇到 401/402/账号受限等 `fatal-request` 时才永久停用该预设。每条通道对同阶段同行累计三次普通失败后不再分配，限流另沿用既有退避与断路器。热更新不得绕过未到期等待或重复派发行，支持携带 `resetPresetIds` 原地换代恢复已停用预设并保留序位；用户停止后不再触发重派。已完成上游不因下游失败重新调用，原始上游输入不得被失败回退稿污染。
- **结果恢复补队**：启动时核对已有结果，各请求释放后仅核对该行最新结果（或预设恢复复活时），在下一次派发前补入真实待办，不等待三个阶段全部清空；预设热更新仍核对全部行。待派发及执行中的行不重复入队，停止的阶段不补队，异常行继续走保留原输入的重试计时器，不从失败回退稿重建。复审已定案的调整不补成仲裁，补队成本不随每次响应重复扫描全页。
- **完成与阻塞**：全部已启用阶段待办处理完且无可重试异常才是完成；仍有待办却找不到任何可行预设（不含处于自动冷却探测恢复中的预设）或尝试耗尽时保留异常并回报阻塞原因。限流/重试等待、冷却恢复和正在执行的请求不是阻塞，也不能因某个阶段暂时空队列提前结束整个池。用户停止不再触发循环，停止后的晚到反馈不能发起新请求。
- **热更新与归属**：`POST /api/ai-proofread/presets` 的 `stage: "all"` 更新整个池及优先级开关，并支持通过 `resetPresetIds` 在运行中原地恢复指定已停用预设。校验整批配置后再生效；空池不回退主配置。阶段开关和优先级调整影响后续派发；已发请求继续使用原连接与通道。已停用通道的迟到成功/失败不得再触发并发上调或降速日志；移除或换代重建时隔离旧响应对新通道并发、延迟与熔断的影响；本轮拒答回避不能被移除重加或手动恢复清除。
- **观测边界**：状态接口声明 `poolSupported: true`，新客户端缺少能力标记时阻止启动并提示重启服务，避免旧服务静默忽略池字段。`poolRuntime` 提供模式、轮次、运行/等待/完成/阻塞状态及原因；每预设统计必须以共享总量为准，不得将同一容量的三阶段投影重复相加。停止后的结果与异常仍可从备注恢复，性能经验只描述本轮，不宣称跨服务重启持久学习。任务收尾在存在有效样本时追加 `[预设池] 通道耗时统计：…`。
- **管道延迟统计**：按当前预设通道代次与阶段分别累计 `latencyTotalMs`（已完成请求的总耗时，毫秒）和 `latencySamples`（有效完成样本数），`averageLatencyMs = latencyTotalMs / latencySamples`；只有样本数大于零时平均值可用。每次请求尝试在释放时至多计入一次，成功、失败和超时均计入，用户取消不计入；耗时只覆盖请求执行，不把排队、重试等待或通道冷却混入请求延迟。`presetPipelines.stageN[]` 回报对应预设、对应阶段的统计，`poolRuntime.presets[]` 回报该通道各阶段样本合并后的统计；合并按总耗时与样本数计算，不能直接平均各阶段的平均值，也不能把共享通道均值复制给每条管道。同 ID 移除再加入创建新代次，旧请求完成不得污染新代次统计。调度器内部的近期滑动窗口、EWMA 估计及 `recentLatencyMs` 只读观测字段不改变上述 `averageLatencyMs` 口径。前端的周期映射与暂无数据行为归 [客户端布局缓存边界](workbench-notes-spaces.md#客户端布局缓存边界)。

验证覆盖共享并发上限、优先级回落、默认阶段开关、拒答换预设、循环成功衔接下游、慢仲裁未完成时初审失败仍由空闲通道重派、速度感知选型、近期延迟突变感知、重试换预设、尾单保护、超时冷却与并发软压制、受控放宽、高并发超时乘性退让、在途看门狗与冷启动二次放宽、主动切换熔断隔离、连续超时快速熔断、循环模式非致命熔断多档冷却探测复活与滞留补队、超时短内容偏好、致命错误全池隔离、运行中 `resetPresetIds` 原地热恢复、重试耗尽阻塞、停止及热更新请求归属；使用本地模拟模型，不以单测声称真实模型吞吐提升。

### 旧阶段接口的异常闸门（与初审对称）

「计入异常」只解决了可见性，还必须有东西**拦住它**，否则一次配置错误就是一行行刷到队列尽头：

1. **致命请求错误当场停用所属预设通道**：`executeStage2` / `executeStage3` 与 `executeStage1` 一样判 `isFatalRequestError`（400/401/402/403/404/405/415/422、非 JSON 响应、明确账号限制与 `billing` 错误）。余额/额度错误日志明确提示检查 API Key 的余额、额度或更换可用预设，不进入限流重试。命中后停止故障通道的后续派发，其余健康预设继续处理待办；原失败行保留异常，不自动交给其它预设重试，用户可在后续继续处理。该停用不进入限流冷却，也不等待自动探测恢复。只有当前阶段全部预设都不可用时才沿用定向阶段停止，令该阶段 `stageControls.stopRequested` 为真；不因此设置全局 `stopRequested`，其它阶段继续运行，任务按既有收尾条件结束。启动前及热更新前的配置校验、用户主动停止仍按各自契约处理。
2. **非频控失败进熔断采样**：`stage-dispatch.feedback(request, { kind: "failure", error })`；成功路径同样反馈 `kind: "success"`，否则窗口里只剩失败样本，错误率虚高到 100%。限流耗尽的行不进这个窗口（见下节的限流轨）。
3. **熔断器按通道隔离**：阶段派发实例为每次加入的预设通道持有独立 `createStageBreaker()`；一个预设失败或持续限流时，只暂停该通道并把待派发行改派给健康预设。只有当前阶段选择的所有预设都熔断，阶段才进入熔断状态；只有本次流水线参与的所有阶段都进入该状态，才由 `ai-proofread.js` 设置 `stopRequested` 终止整条任务。冷却中的通道仍可自动探测，不计入全部通道不可用的汇总。

### 阶段派发状态与请求归属（`ai/stage-dispatch.js`）

仅旧阶段接口为每个阶段创建一个 `createStageDispatch` 实例，内部复用预设池、并发与熔断规则。实例拥有待办队列、预设集合及绑定版本、通道反馈、正在处理的请求数与唤醒定时器；旧路径的 `ai-proofread.js` 保留三阶段 **3 → 2 → 1** 派发优先级、级联条件、领域异常和结果、指标及整体终止裁决。新共享池的请求归属由 `pool-dispatch.js` 持有，不将这套领域调度搬到共享 `src/ai/`。

- `enqueue` 支持单条或批量待办；队列及预设版本变化时才重算绑定。绑定只统计待派发负载，`take` 仍由当前可用预设接 FIFO 队头，不能改成按绑定寻找对应行。
- `take` 原子取行并占用配额，返回不可变的请求句柄，内部固定实际预设条目、并发通道、熔断记录与发出时间。调用方不直接读取通道实例或池内 Map。
- 成功 `feedback` 先于领域结果处理执行，成功后领域处理抛错时仍允许该请求再反馈失败；普通失败先登记领域异常，再反馈通道；限流反馈先决定是否回队。`release` 在 `finally` 中归还计数且只能生效一次，成功统计仍按是否登记 `stageErrors` 决定，不改成 HTTP 成功率口径。
- 热移除后，请求保持原通道归属；同 ID 加回创建新通道。旧响应不会改变新通道的配额、完成计数或熔断窗口，已移除通道的熔断或致命错误停用不进入当前阶段汇总，也不得停止当前阶段。旧 429 仍按原规则反馈并将待办放回当前队头，下一次派发重新取得当前配置，不继承旧退避时间或样本。
- 阶段正在处理的请求总数包含已移除通道中尚未完成的请求；预设列表及配额只投影当前集合，两者不能互相替代。`snapshot` 的内部待办行号、起步配额和预设列表由调用方投影，现有 HTTP 字段保持原形状。
- 等待状态由派发实例投影为 `waitReason`（空串、`rate_limit` 或 `cooldown`）与 `retryAt`（下一次尝试的 epoch 毫秒；无等待为 0），预设分别报告。阶段只在有待办且全部未熔断通道均被退避/冷却阻挡时汇总，取最早可重试通道的原因与时间；部分通道等待不代表整个阶段暂停。到期、恢复、移除、停止与收尾必须撤销失效读数；读取等待状态不重设退避期限或启动请求。
- `updatePresets` 保留已有 ID 的连接及上限，只增删预设，预设全部移除时改用阶段配置；`drainPending` 仅取出待办，异常结果仍由调度生成。`cancelWakeups` 与 `dispose` 覆盖当前及已移除的通道；已移除的通道最后一条请求 `release` 时清理其定时器，结束后晚到收尾仍可归还句柄。

验证：`node --test scripts/stage-dispatch.test.js scripts/ai-smart-concurrency.test.js scripts/ai-preset-pool.test.js scripts/circuit-breaker.test.js scripts/concurrency-controller.test.js`。包含真实 HTTP 的同 ID 移除重加交错、迟到成功/失败/429，以及可控时钟下对已移除通道的清理。

### 熔断是内部决策，不接受外部开关

熔断由 `ai/circuit-breaker.js`（纯函数模块，时钟可注入）裁决，策略是冻结常量 `BREAKER_POLICY`。**页面、预设、请求体都不得再携带熔断开关或阈值**：`cleanConfig` 不读 `circuitBreakerEnabled` / `circuitBreakerErrorRate`，预设的 `sanitizePreset` 会丢弃遗留的 `breakerThreshold` / `breakerDisabled`，页面里也没有对应控件（`build-compare.test.js` 断言页面不含 `aiBreaker`）。旧客户端仍带这两个字段时被静默忽略，`scripts/ai-proofread-status.test.js` 有回归。不要为了「某个场景想看完整失败」重新加开关；测试要观察大量失败，用样本数低于 10 行的场景，或用下面的时间缩放缝。

两类证据走两条独立的轨道，因为代价与可恢复性不同：

| 轨道 | 证据 | 决策 | 为什么 |
|---|---|---|---|
| 失败轨 | 非限流的真实失败（5xx、超时、断连、输出坏掉） | 最近 20 次里失败占比 ≥ 50% 且样本满 10 → **暂停当前通道**；阶段及任务按预设汇总裁决 | 每次调用都计费，且往往不会自愈 |
| 限流轨 | 429/503/529 且**单行重试已用尽**（派发实例的限流反馈） | 连续 3 行重试用尽且期间没有任何成功 → **打开断路器**：当前通道停止派发，按 30s → 90s → 4min → 10min 冷却（累计 16 分钟）；冷却后放行探测（半开），探测成功即恢复并把阶梯清零，探测再被限流进入下一档；全部档位用尽仍被限流 → **暂停当前通道**；阶段及任务按预设汇总裁决 | 被限流的请求会被上游直接拒掉、不计费，冷却后通常能恢复；一刀切终止会白丢进度，硬打则是无退避的死循环 |

实现要点：

- 成功样本也要重新评估窗口（成功把旧成功挤出、错误率抬到阈值时同样成立），不只看失败那一刻。
- 限流轨前两行按原逻辑记失败；第三行起进入冷却的行**不记失败**，回到队头，并把 `rowRetryCounts` 置满：再被限流就立即回报断路器，而不是再烧一轮退避。
- **与单行自动重试（派发实例的 3 次退避重试）的分工**：单行重试处理「偶发限流」，用尽后才把证据交给断路器；断路器处理「持续限流」。两层不能互相绕过——重试用尽的行**必须**经 `recordLimitExhausted()` 裁决，不得直接记失败；冷却中的 `hold` 不得再触发新一轮退避重试。二者共用通道的 `backoffUntil` 做派发闸门（取较大值），不各自维护第二套计时。
- **半开只放行一个请求**：每条预设通道在断路器 `half-open` 时只放行一个探测请求；同阶段其它预设不被这条通道的半开状态阻挡。
- **限流轨的解除条件是「拿到非限流的答复」**，不只是成功：探测得到普通失败（进失败窗口）或拒答（`recordNotLimited`，不进窗口）同样解除，否则半开会停在并发 1 上。恢复时由派发实例撤销 `backoffUntil` 并清零 `consecutiveLimits`（固定并发下它原本只增不减，恢复后的下一次 429 仍按最长退避）。
- 冷却期内到达的迟到结果（发出时断路器还没打开）只回队，不推进阶梯；冷却期内的迟到成功说明上游已放行，提前恢复并撤销 `backoffUntil`。
- 阶梯用尽时限流反馈返回 `retry:false`，让这一行沿用原有「记失败 / 回退上一阶段方案」收尾；派发实例标记通道熔断，调度消费熔断事件并汇总阶段与整体任务是否终止。
- 拒答与致命配置错误不进失败窗口：前者是上游的正常应答，后者当场停用请求所属的预设通道，只有当前阶段全部预设不可用时才定向停止阶段。三个阶段一致：拒答反馈 `kind: "not-limited"`（只解除限流轨，不计成败）。阶段一标记待终审；阶段二/三回退到上一阶段方案，且仍如实计入 `stageNErrors`（指标口径不变，只是不再喂熔断——此前阶段二/三的拒答会被当成失败样本，一批敏感内容就能把整条流水线熔断掉）。
- `TRANSCOMPARATOR_BREAKER_TIME_SCALE` 只缩放冷却时长，供回归测试把分钟级冷却压到毫秒级，不是运行时开关。
- **冷却阶梯的取值依据**（`BREAKER_POLICY.limit.cooldownsMs`，只在这一处定义，测试与文案均从它推算）：被限流的请求由上游直接拒掉、不计费，等待只花时间不花钱，而过早放弃要人工点「开始」续跑，所以整体宁长勿短。30s：单行退避重试用尽时已过去约 10~20 秒，再等 30 秒正好盖过常见的 1 分钟速率窗口；90s：覆盖一个完整分钟窗口再加抖动；4min、10min：中转渠道自动熔断与上游过载（503/529）常按分钟级恢复。累计约 16 分钟仍被限流，基本是额度耗尽或长时间故障，继续等没有意义。档间比约 3，探测频率随时间指数衰减。约束由 `scripts/circuit-breaker.test.js` 锁住：逐档变长、首档不低于 30s、末档不超过 10 分钟、累计不超过 20 分钟。
- 冷却时长文案统一走 `formatDuration`（不足 1 分钟按秒，整分钟按分钟，其余分秒并列），日志、终止原因与策略摘要口径一致。

终止消息带阶段名：

- 失败轨：当前预设先记录带预设名的错误率熔断；阶段内所有预设熔断后才暂停阶段，所有参与阶段都熔断时才追加“任务已自动终止”。
- 限流轨：当前预设先记录带预设名的持续限流熔断；健康预设继续派发，已完成的行保留。

冷却与恢复会以 `[熔断] <阶段>：……` 写进日志。管家的「防放飞熔断」（`pipeline-butler.js`）是另一回事，只判断改稿是否偏离，与本节无关。

验证：`node --test scripts/circuit-breaker.test.js scripts/ai-smart-concurrency.test.js scripts/ai-proofread-status.test.js`。

### 旧阶段接口的执行范围与控制状态

`stagePlan` 描述本次执行范围与一键流水线的衔接关系；`clientStatus().stageControls` 按阶段回报 `{ running, stopRequested }`，是客户端启停按钮与运行状态的依据：

- 每个阶段有独立运行与停止状态；停止请求只取消该阶段正在处理的请求并停止该阶段派发，不能借同一个任务的全局取消信号终止其它阶段。
- 一键流水线是否衔接下游与某阶段是否正在独立运行是不同信息。客户端不得用 `stageMode` 或 `stageCascade` 推断三个阶段的启停状态，避免单独仲裁运行时显示「未接入」。
- 页面刷新后仍从服务端恢复阶段状态；本地最后点击的按钮、预设是否配置和聚合 `running` 都不能替代阶段状态。

### 旧版阶段客户端的可观测性

任务运行中，服务端回报了 `stagePipelines` 却没有 `stageControls` 时，客户端提示重启控制台服务，不能继续按旧版「三个开始共用起点、三个停止均全停」的语义解释按钮。判据要求同时看到运行信息，避免把精简的状态桩误判成旧服务。

### 旧阶段接口的运行作用域与客户端兼容

- **同一项目与行集可同时启用多个独立阶段**：单阶段开始可加入当前运行作用域，保留其它阶段的队列、正在处理的请求、运行结果与统计；不同项目、行集或目标文本不得混入。重复启动同一运行阶段，或候选行与其它阶段待派发或正在处理的行重叠时，拒绝本次启动，不能创建重复派发或覆盖同一行结果。
- **旧快照三个卡片按钮只控制自身**：开始发送对应阶段，停止发送对应阶段的定向停止请求；其它阶段运行时仍可启动空闲阶段。开始入口固定发送 `continueOnly: true`，保留已有备注与人工确认。新页面已移除这些按钮。
- **旧快照总控按钮**：`#aiStartAll` 发送 `stage: "all"` 与 `continueOnly: true`，仅全部阶段空闲时可用；`#aiStopAll` 请求全部停止。旧请求不在已有运行中重新创建流水线；新页面使用共享池入口。运行范围、结果指标及下述衔接语义仍由同一领域编排维护。
- `continueOnly` 的跳过口径随覆盖范围变化：**一路推进时**整行必须走完从起点往下的所有阶段才算处理过——已终审、复审已定案、初审明确通过且非复审候选都算走完；`提交仲裁`/`升级仲裁` 是复审的**中途态不是结论**，有分歧却还没仲裁的行、初审提改却还没复审的行都必须留在流水线里。只跑单阶段时才用「本阶段已处理」的宽松口径。
- 运行中的「复审数 / 立场分布」用 `stagePipelines.stage2.reviewed` 与 `.attitudes` 的**实时计数**显示（复审一结束就 +1，不等仲裁定案），否则会出现「阶段二只复审 1 行、阶段三却在仲裁 4 行」的假象；任务结束后流水线重置，自动回落到 `stageMetrics` 的最终值。
- **复审与仲裁交接**：复审成功移交仲裁前，通过同一结果修订链发布「已复审、待终审」中间结果，保留真实初审/复审痕迹，不附默认成品修改结果、不运行成品门禁，也不改变传给仲裁的原始输入。该结果更新逐行阶段指标并解除旧复审异常，但不累计 `processed` / `handled` / `modelProcessed` / `modelHandled` / `suggested` / `errors`；最终结果按行替换中间贡献，只结算一次。已复审且显式「待终审」的行均为仲裁待办，包括复审采纳但无可用改案的情形；刷新、停止或重启后仍可直接续跑仲裁。同一运行内重试下游阶段时，清理旧异常明细也必须撤销其手动累计的阶段异常数，初审异常继续由行结果贡献替换。

---

## 结果落盘与刷新恢复（`ai/proofread-results.js`、`ai/result-store.js`）

AI 结果是可重新交付的服务端产物，按下述规则保留运行结果。工作台的完整备注（含人工编辑和确认）另由 [备注契约](workbench-notes-spaces.md#长期磁盘存储与旧空间迁移) 的独立磁盘存储长期保存；AI 运行缓存不替代备注空间，清除运行记录不删除磁盘备注。

- **状态所有权**：`createProofreadResults` 的单个实例持有最新结果集合、修订日志、游标、脏行计数与定时器；`ai-proofread.js` 只通过 `begin` / `record` / `get` / `restore` / `read` / `forget` / `reset` / `finish` 使用它。任务运行、领域结果规范化、指标贡献的撤销与累加、异常和日志仍由调度持有；恢复与局部清除不重算阶段指标。实例只保存 `projectKey`、`rowsSignature`、`runId`、`kind`、`total`、`finishedAt` 六项元数据，`result-store.js` 继续拥有文件读写与项目删除。
- **轮次切换**：`begin` 先按身份取得可复用旧结果的独立集合快照，再初始化本轮；是否符合复审/仲裁续跑条件由调度判断。`begin`、`reset` 与落盘均取消所属轮次的定时器，防止回调跨轮次残留。`restore` 返回任务展示是否需要复位及受限元数据；跨项目时调度先复位旧任务展示，再应用元数据，不再次清除刚恢复的结果。
- **落盘位置**：`out/runtime/ai-results/<projectKey>-<rowsSignature>.json`（`storageLayout().runtimeDir` 下）。项目键与行集签名都限制为文件名安全字符，避免路径穿越。
- **写入时机**：`record` 后累计脏更新，攒够 200 次或首个尚未落盘的结果等待满 30 秒写一次；后续更新不延长该期限，`finish` 收尾时立即写（不等阈值）。整份快照一次是几 MB，若按秒级节流会在 2000+ 行的任务里写成几个 GB 的写放大。代价是进程被强杀时最多丢这一批，而「页面刷新」不受影响——任务还在服务端跑，页面重新连上继续拉。写盘失败按原日志口径回报，内存结果仍可交付。
- **合并而非覆盖**：写盘时与盘上已有结果按行号 upsert 合并。新一轮可能只跑了少数行（其余被判定为「已完成」而跳过），整份覆盖会把上一轮的结论抹掉。
- **恢复路径**：`clientStatus({ projectKey, rowsSignature })` 在「没有运行中的任务、且内存里没有任何结果」时，通过结果实例认领落盘结果，并重新编号 `resultRevision`，让页面照常按修订游标增量拉取。工作台在每次状态轮询时自报这两个身份（见 `public/workbench-client.js` 的 `refreshAiStatus`）。
- **浏览器接收**：`ai-result-reception.js` 持有交付游标、去重与清除拦截，页面经两阶段接收把合格结果写入备注；请求追赶、异常时序及清除兼容细则归 [工作台契约](workbench-notes-spaces.md#浏览器-ai-结果接收ai-result-receptionjs)。
- **交付兼容**：无分页且游标为 0 时按行号交付最新结果；分页或非零游标则交付修订日志，同一行的多个版本不去重。`runId` 不匹配时忽略旧游标，`resultLimit` 仍为 0–500（0 不限量），`includeResults:false` 不消费游标。缺项目身份不能触发磁盘恢复，但仍可读取已在内存的结果；身份不匹配时只隐藏结果。恢复及显式局部清除按现行规则重编号并保留 `runId`。
- **身份校验**：读盘时校验文件里的 `projectKey` / `rowsSignature` 与请求方一致，对不上就当作没有——宁可让页面显示「无结果」，也不把别的项目的结论交付出去。
- **部分清除**：服务端 `/api/ai-proofread/results/clear` 接收显式行号，结果实例移除对应项目 + 行集的磁盘结果，并同步清除同身份的内存结果。工作台开始不主动清空备注或结果；启动请求仍携带已有的 `forgetResultIndexes`，作为显式遗忘行的重试兜底，只先删磁盘，再按既有条件取得旧内存快照并初始化本轮。
- **清理**：`clearProofreadCache()`（页面的「清除 AI 运行记录」）连盘上那一份一起删，否则刷新页面又会把它装回来。删除项目时同路径一并清理。
- 回归：`node --test scripts/proofread-results.test.js scripts/ai-results-persist.test.js scripts/ai-proofread-status.test.js scripts/ai-stage-metrics-regression.test.js`。结果实例测试使用真实临时目录与可控定时器；任务入口回归同时验证重复行更新的指标撤销与分页交付。

---

## 相关测试集

修改 AI 校对与提示词逻辑必须执行：
```powershell
node --test scripts/proofread-prompt-layers.test.js scripts/format-guard.test.js scripts/punctuation.test.js scripts/term-table.test.js scripts/low-score.test.js scripts/web-lookup.test.js scripts/ai-smart-concurrency.test.js scripts/speech-habit-layer.test.js scripts/speech-habit-source.test.js
```
