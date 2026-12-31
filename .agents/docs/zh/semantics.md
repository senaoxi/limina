# Limina 语义事实

[English](../semantics.md) | [简体中文](./semantics.md)

本页解释 dependency fact 如何产生及其能力边界；实体和 relation 定义归[系统模型](./system-model.md)，不可意外改变的性质归 [I02–I07](./invariants.md)。本页描述当前 adapter 的行为，不宣称与所有上游版本的完整 checker 完全等价。

公共声明投影在每个语义上下文内只访问一次文件 Inventory。Links 保留全部前驱请求和一项入口可达凭据，不枚举每条 root 到文件的路径。

## 独立 Native Evidence 合同

每个普通源码配置及其直接管辖的 roots 必须共享最近的 `package.json`。一个包可以有多个源码配置，包括由 solution 引用的命名叶子。实现文件只能归属一个叶子，同一作用域的多个叶子可共享 `.d.ts`、`.d.mts`、`.d.cts` 声明根。纯引用 solution 负责组织叶子。导入文件与相对 `compilerOptions.types` 条目是编译输入，消费它们不会取得 root 归属。

普通叶子配置本身及其每个直接 root 都按 TypeScript 使用的路径和物理路径校验最近清单。即使当前 root 集为空，配置也须有唯一绑定。指向整个包的目录链接可以满足这一条件。若链接只暴露另一包的源码子目录，编译器可能采用链接所在包的模块格式或 `#imports`，图准备会拒绝这种归属。

**当前实现：**[Native Evidence v5](../../../packages/limina/src/domain/analysis/native-evidence.ts) 已接入 Native provider 和[原生持久化分析缓存](./lifecycle.md#原生持久化分析缓存)；领域合同本身不携带 Program、AST、Host 或执行权限，也没有新增用户 API。它保留请求、原始解析、Coverage、停止原因、项目关系、编译义务、完整性与执行失败。[发布](../../../packages/limina/src/domain/analysis/native-evidence-freeze.ts)复制并冻结 JSON 数据，拒绝编译器句柄、可变集合、accessor 和循环。生产切换验收与版本兼容性仍须通过各自门禁，接入代码本身不证明验收通过。

**Coverage 证明：**[索引合同](../../../packages/limina/src/domain/analysis/native-coverage.ts)先从已激活入口和 solution traversal 建立全集，再判断解析成功。成员查询只针对当前 Checker 的实际目标（`resolvedFileName`），使用该 Compiler 的 `toPath`、Host 当前目录与 canonical-name 策略；实际解析输入必须具有相同 key。物理身份和输入版本只校验已有的键关联，物理别名与 Resolver `originalPath` 都不能增加成员。发现闭合且当前枚举有效时才能证明零/唯一成员。同键绑定冲突即使遇到 local root 也为 unavailable；无关的未闭合发现仍保留独立 root 责任。多个已确认成员保留 ambiguity，但不完整证据不能授权委托。完整零成员是 uncovered，继续走 consumer 政策，不选择别名 Owner。

[Coverage 成员视图](../../../packages/limina/src/domain/analysis/native-coverage-members.ts)按传入的 compiler key 索引私有发布的 Coverage。查询按全集顺序访问匹配的配置以及仍可能报告缺口的配置。视图弱引用 compiler key 函数，标准 TypeScript 观测适配器复用 Native Host 策略。可变输入每次重新检查。两条路径都保留同键冲突，包括过期绑定、规范化或大小写折叠后的拼写。Schema 只接受表示 compiler-key 成员关系的 `SourceConfigMember.match: lexical`。[Coverage 测试](../../../packages/limina/src/__tests__/native-evidence-contract.spec.ts)保护这一共同合同。Resolver 原始拼写仍用于 provenance，也可在真实重解析前固定类型入口投影，但不能提供另一成员查询。实际 Reference Map、per-file options、内部请求及 Candidate 检查仍然独立。即使没有 source map 匹配，也可能存在合法的 output mapping。

使用同一份私有发布的索引对象及标准 Host 策略时，不同 Native Program 可以共用相同词法路径对应的冻结身份及 Coverage。每次观测仍会读取当前物理绑定，核实规范身份、证据身份与输入版本一致后才共用。各 Program 继续记录自己的输入观测，检查输入稳定性，并独立决定 frontier。[Native Coverage 复用](../../../packages/limina/src/core/typescript-semantic/native-coverage-memo.ts)

**编译义务证明：**[义务合同](../../../packages/limina/src/domain/analysis/native-obligation.ts)独立保留存在性、引用结构和声明可用性。已证明存在且结构未满足为 `required`，已证明存在且结构满足为 `already-satisfied`，已证明不存在为 `not-required`，其余为 `unknown`。上下文、原始 references 和端点映射必须匹配。产物缺失或陈旧不抹掉已满足的结构，文件存在本身不证明产物可用。解析目标、owner、加载尝试或 TypeEvidence 均不能单独提供存在性证明。

**请求级证明：**`absent` 只否定当前请求的跨单元义务。编译器清单确认的 augmentation、有效的 module `noResolve`（包括解析观察不可用），以及已证明的消费者 root，均可独立证明 absence。解析、Coverage、归属和其他请求继续保留。`present` 还要求目标具备输入及 emit 资格、源码分类已取得资格，并符合现有 composite／生成声明项目编译作用域。Import 诊断、JSDoc 和每个来源的有效选项与 path 选择独立。共用 TS/JS 资格只识别受支持的 TS 与四种 JS 扩展名，并区分 `noEmitForJsFiles` 与 Program 成员资格。Module 输入许可使用有效 `allowJs`，已经合法选择的 path 不再被该 module 规则二次否定。已重定向的 JS path 如果尚未证明生产者的 emit 义务，保持 unknown，不借用消费者的 JS 抑制规则。`allowNonTsExtensions` 不赋予任意文件 JS 身份。JSON emit 仍未证明。`sourceFileMayBeEmitted` 只作为真实目标 SourceFile 的测试 Oracle，不证明请求引入目标，也不授予加载资格。TypeScript 5.4/5.5 缺少每个来源的 callback 选项 receipt 时保持不可用，不借用全局选项。

**引用观察：**[编译器适配](../../../packages/limina/src/core/typescript-semantic/reference-redirect.ts)区分观察完成且无关联、有项目成员关联但无 `outputDts`、真实声明映射和经过审计的局部 API 不可用。候选的引用观察尚未完成时停止物理回退。后续轮次可以在发现候选时查询上一轮 Program 的完整引用表。新 Program 独立解析请求，并按本轮引用表和产物可用性复查加载观察。观察不一致时以输入漂移拒绝本次采集。该轮结束时释放上一轮 Program，最终清单中的目标在发布前完成观察。[事实](../../../packages/limina/src/core/typescript-semantic/native-program-facts.ts)复用这些结果，不在冻结后调用 getter。没有声明路径的成员关联保留原始 reference，并可探测原始路径，绝不伪造 redirect。TypeScript 5.4 没有 JS reference 例外，5.5–5.8 使用编译器经过资格限制的项目成员谓词，5.9/6.0 使用实际 source map 结果；它们对声明输入的关联不必相同：5.9.0–5.9.2 省略声明输入，5.9.3 恢复关联，因此对这些目标的空查询不能证明引用结构缺失。解析 callback 的 redirect 是导入者的解析上下文，不是目标引用结构的证明。

**不确定与失败：**经过审计的 Reference Map API 缺失属于局部 unknown／选择停止，不产生 `NativeEvidenceFailure`。已存在的 getter 抛异常，则按既有 snapshot 合同记录真实失败：`run: unavailable`、traversal 不完整且不能完整恢复缓存。两种情况下均保留独立成立的 absence。解析不可用可以与 `not-required`、观察执行完成及编译关系未确定同时存在，absence 不会删除解析缺口。[结构投影](../../../packages/limina/src/core/typescript-semantic/native-obligation-projection.ts)可从已证明端点及有效 references 为空，或观察完成且无关联的 Map，证明 `unsatisfied`。只有成员关联时保持 `unknown`，真实且适用于当前消费的映射才可证明 `satisfied`。产物就绪状态不能反向修改这些结论。正确类型的候选引用可消除必要 unknown 的风险，但不改写原始证据；framework schedule 不能替代 declaration reference。

**证明恢复：**Audited-rule 的 existence proof 将 evidence ID 绑定到请求 ID 和当前 context；通用 compiler-observation proof 保留独立的 observation ID。[Bounded 恢复](../../../packages/limina/src/core/analysis-cache/bounded-context-validity.ts)还会检查当前 Native 生产者的单请求 audited provenance、义务身份、当前请求确实存在，以及输入／context 绑定，再接纳 fact／snapshot 副本。每个保留的编译器请求都必须恰有一个义务评估，包括 absent 和 unknown。原始 references 为空时，已声明的目标必须匹配从该请求解析结果推导的唯一 Coverage；存在 references 的上下文保留编译器映射的端点优先级。评估缺失或目标错绑会撤销恢复资格并触发冷采集。副本一致与存储 checksum 正确不能代替这些语义连接。Adapter 和 schema 身份使旧证明语义失效。缓存支持的 warm 元组仍小于 cold 编译器兼容范围。[观察](../../../packages/limina/src/__tests__/native-program-observation.spec.ts)、[证明](../../../packages/limina/src/__tests__/native-evidence-contract.spec.ts)、[Admission](../../../packages/limina/src/__tests__/analysis-completion.spec.ts) 和[真实存储腐败](../../../packages/limina/src/__tests__/full-analysis-cache.spec.ts)测试分别拥有这些边界。External-library qualification 仍属于逐请求证明。未受治理声明按公共责任规则保留消费者上下文分析；这不授权非 root 实现展开，也不假定 external-library emit 行为。

**阶段资格：**[上下文合同](../../../packages/limina/src/domain/analysis/native-context.ts)将观察绑定到 TypeScript 实现、host、roots、选项、引用、输入、epoch 和 collection。评估编译义务需要来自对应上下文的证据。物理候选、Program 成员和依赖事实均不参与选择语义权威。

**物理边界：**Bounded Host 接纳真实实现 roots，以及具有当前源配置成员资格的声明 roots。共享声明仍分别作为各项目的独立输入。外部受管声明在创建 SourceFile 前物理截断，保留进入声明的请求与解析结果。生成上下文显式携带源配置身份。候选验证为已选择声明授予独立的 bounded 加载资格，其观察不回写源码分析事实，也不生成消费者的编译边。非 root 实现保持有界。受治理声明只有通过候选验证后才能完成委派。完整 Program 仍仅作测试 Oracle。

Native 和 Vue 在普通建图时，按当前[治理区域索引](../../../packages/limina/src/core/declaration-governance/regions.ts)判断完整 Coverage 为零的非根声明。消费方继续追踪活动包内的声明。对包下已安装依赖和 `regions.scope` 之外的目标，只保留首跳请求、解析、物理绑定与失效证据。软链接按规范目标归属判断，包括重新进入活动工作区包的情况。[Native 加载边界](../../../packages/limina/src/core/typescript-semantic/native-program-frontier.ts)对编译器选中的标准库应用同一规则，包括 `libReplacement`。在这里停止的加载尝试会记录 `outside-declaration-region`。域外文件内部的请求不会带来指回工作区的项目引用。独立的域内请求或 `liminaOptions.implicitRefs` 仍可提供这条引用。类型证据和声明候选验证分别使用各自的加载许可。最终 Checker 保留完整输入。

Path 候选资格使用编译器的有效 `resolveJsonModule` 值，包括随版本变化的默认值。省略选项不能把已选择的 JSON 输入变成已证明不存在；未证明的 JSON emit 保留 unknown，并按候选影响执行准入。Native adapter 身份使旧选择回执失效。

**加载前 path 选择：**[选择 receipt](../../../packages/limina/src/core/typescript-semantic/native-path-selection.ts)在创建 SourceFile 前，按已适配编译器的候选顺序探测真实存在性与实际 reference map。Coverage 截断不能选择低优先级 `.tsx` 或 `.d.ts`。[加载资格](../../../packages/limina/src/core/typescript-semantic/native-program-loads.ts)要求真实 root，或来自已接纳源码的已选请求，同时满足 Coverage。被独立入口引入的备选声明保留自己的前驱。晚到资格与 reference map 发现使用 roots/options/references 相同的新 Bounded Program；不伪造 SourceFile、不扩大 roots、不回退完整 Program。redirect 产物真实缺失时允许编译器的正常回退，已存在但被截断时不允许。无法证明的 occurrence 保留 scoped unavailable。[Path 回归](../../../packages/limina/src/__tests__/native-path-selection.spec.ts)同时比较目标、完整 SourceFile 集合、后续请求与关系。 编译器的源码分类需要单独取得资格：备选声明被独立 external 入口合法加载时，仍可能继承被截断 path 回退产生的元数据。该源码及其已加载的非 root 后继保留原始观察，但受影响的 emit 义务保持 scoped unavailable；纯声明的无义务证明和独立 roots 仍可使用。

**编译准入：**[类型化前提](../../../packages/limina/src/core/build-graph/compilation-prerequisite.ts) 将原始 request 连接到各自的 resolution target，以及生产者登记的当前 locked context 内经过验证、完整且唯一的 Coverage，而不是用旧 origin 与自身比较。反序列化或未绑定候选没有运行期投影资格。证据资格与义务存在性证明分离：required-only 依赖写入器保留原合同，Admission 可以对必要 unknown 取得资格。投影依据已选 source 的语义／框架能力及 producer 共用的声明／源码选择规则，不依据候选恰好具有哪条边。required、already-satisfied、必要 unknown 使用同一身份和关系种类检查。引用身份包含 source config、Checker、实际生成配置与当前投影；原本 already-satisfied 的义务也适用。声明义务需要 declaration reference，同端点 framework schedule 不能替代它。正确引用可以消除候选风险，但不改写原始 unknown。Svelte/Astro 的源码消费能力不意味着必须启动 provider Checker 进程。执行阶段针对实际引用重新检查选定作用域；生命周期和失败规则由[执行准入](./lifecycle.md#受管-checker-的执行准入)拥有。[准入测试](../../../packages/limina/src/__tests__/analysis-completion.spec.ts) 使用真实 required、unknown 和 already-satisfied Native 证据，执行当前 context 与带类型引用的替换，并保留原始状态。

## 从 ownership 候选到 locked context

[归属求解](../../../packages/limina/src/core/build-graph/checker-ownership-resolution.ts)优先采用具名检查器选择及其聚合配置终端约束。其他源配置依据自身直接声明的字段选择。[语义权威](../../../packages/limina/src/core/build-graph/checker-semantic-authority.ts)先冻结选定的语义类型，之后依赖事实才能影响执行。

显式 Checker 配置和文档规定的隐式归属规则决定语义权威。源码全部为 TypeScript 且只含常规编译选项的源项目同样可以归属框架。锁定的源输入将语义权威与引用事实采集所用的 roots、options、parse context 和 config closure 绑定。图构造及生成的声明／产物配置复用同一份输入。后期执行染色不能按最终 Checker 重新解析源配置并扩张成员。因此，TypeScript 源项目染成 `vue-tsc` 后仍保留 TypeScript roots；同目录 Vue 文件要进入这些 roots，必须在冻结前建立 Vue 权威。发现阶段的 Coverage 仍是独立事实，本身不授予 root 成员资格。Source Check 按治理单元的源码成员收集语义导入。Proof 独立解析生成的声明项目，将解析所得 roots 与治理单元冻结的声明输入比较。候选验证使用最终执行 Checker 及其独立的生成配置 context。

每份成功准备的 TypeScript 源配置有一个锁定的源码语义上下文。多轮 Bounded Program、请求级补充评估和生成候选是该上下文内部或下游的独立工作。成功准备的框架源配置直接进入所选框架路径。Astro 和 Svelte 可以在各自框架权威下委派 TypeScript 配套输入的分析，这类上下文有独立用途。Pending Local Owner 描述执行检查器尚待染色。

执行归属待定的项目先沿[合格的消费者请求](../../../packages/limina/src/core/build-graph/checker-ownership-promotion.ts)查找可达框架。[固定点算法](../../../packages/limina/src/core/build-graph/framework-promotion.ts)沿依赖方向经过归属待定的项目，到已锁定的归属为止。只有 `vue-tsc`、`astro` 和 `svelte-check` 参与传播。唯一可达的 Checker 成为执行归属。多个可达 Checker 构成阻断性冲突，诊断按确定的顺序给出最短请求路径。没有可达框架时，项目仍待定，继续参与构建染色和默认选择。

构建染色要求合格声明依赖、选定声明上下文和有效 `implicitRefs` 两端使用完全相同的 Checker。Solution 聚合和框架调度不能建立这种同色关系。[提升约束](../../../packages/limina/src/core/build-graph/checker-ownership-promotion-constraints.ts)在筛选生产者之前拒绝指向已提升为非构建 Checker 项目的必要构建引用，包括 solution 引用、声明引用和隐式引用。这类项目也无法保留 `liminaOptions.outputs` 或 `liminaOptions.implicitRefs`。显式 Astro 项目消费 Svelte 项目中的普通 TypeScript 时，仍可只产生 `framework-schedule` 边，不产生构建引用。无归属约束的 solution 为每个 Checker 仅投影其拥有的终端。构建消费者通过 `implicitRefs` 引用该 solution 时，所有被引用终端仍须具备构建能力。

提升后的 TypeScript 项目使用自身工具链和冻结的根文件。[Proof 覆盖检查](../../../packages/limina/src/governance/proof-membership.ts)统计由选定入口到达的源码配置直接管辖的文件。提升执行目标不会增加直接成员。提升不能保证 Checker 成功。缺少 Svelte 输入或 Astro 输入超出 `rootDir` 都可能让实际检查失败。纯 TypeScript 项目提升为 Astro 或 Svelte 消费者后，[图准入](../../../packages/limina/src/core/build-graph/reference-imports.ts)仍依据冻结的源码根保留声明选择，并在写入产物前检查活动请求的解析目标是否越过工作区边界。未决的声明选择继续阻止准入。

Proof 和 Graph 都在[源码项目准备阶段](../../../packages/limina/src/core/build-graph/source-config-projects.ts)逐一检查直接根文件。选中的路径必须对应物理文件或虚拟文件，冻结后的项目必须能通过生效的编译选项或自身的框架适配器处理它。归属检查保留原始选择。扩大枚举得到的候选文件和其他项目的适配器都不能提供这份证据。[独立 Proof](../../../packages/limina/src/core/build-graph/direct-members.ts)检查到直接输入为止。进入分析后，框架可以提供生成脚本，未变更的根文件可以复用已校验的事实，无须全部进入本轮 bounded Program。[回归测试](../../../packages/limina/src/__tests__/proof.spec.ts)覆盖两个入口。

[依赖收集](../../../packages/limina/src/core/build-graph/checker-ownership-dependency-facts.ts)按选定的语义确定输入要求与声明关系。修改导入可能改变必要引用或声明构建的执行检查器。

仅发现物理文件不能证明 Native 编译义务存在、接纳 SourceFile 或满足引用。Native 源输入要求、编译器目标的成员关系与框架能力保留各自的合同。

**补充输入观察：**对于 Native 未解析的模块请求，[请求发现](../../../packages/limina/src/core/import-analysis/supplemental-resolution.ts)可以使用编译器记录的位置、mode 和有效选项探测物理框架目标。独立物理查找不会增加 roots，也不会改写 Native 编译器的解析结果。只有 Oxc 报告的子路径、条件和两处路径都与当前请求及其链接到的同名工作区提供包一致，且导入方属于另一个包时，才把未导出子路径视为已完成的否定查找。此时 Source 可以在导入行报告私有子路径。非法目标、损坏的清单和无法识别的错误仍会阻断发现。

[补充评估](../../../packages/limina/src/core/build-graph/locked-supplemental-assessment.ts)将候选与当前锁定的请求及有效成员关系绑定。`noResolve` 等独立证据可以证明该请求没有编译义务。必要输入不在冻结语义的解释能力内时，该义务保持 unknown，并可能阻断准入。两种结果都不能改变既定语义类型。[源码封条](../../../packages/limina/src/core/build-graph/source-completeness-seal.ts)在发现请求时独立记录每份冻结的评估，将其绑定到锁定的源码上下文，并在分配 Checker 前封存有序清单。候选准入核对整份序列，执行准入只复核本次调用输入闭包内的相关请求。清单缺失、请求遗漏或使用评估副本均不能消解义务。[提升与执行回归](../../../packages/limina/src/__tests__/generated-graph.spec.ts)

显式 Native 归属保留普通 Locked Native 采集路径。已完成解析、未选中文件输入的 unresolved `.vue` 请求，可以依据 [compiler-completed-resolution-without-file-input 规则](../../../packages/limina/src/core/typescript-semantic/native-program-obligations.ts)得到 Native `not-required`。物理文件或 provider Checker 本身不能制造 supplemental `unknown` 或项目引用。原始 unresolved 观察仍然保留；Graph Admission 不证明类型检查成功，真实 `tsc` 仍可能报告 `TS2307`。

例如，同时命中 Astro 与 Vue 配置意图的源项目采用 Native 基线。在同一次分析中，归属歧义可产生非阻断 Warning，而必要 Vue 请求的 unknown 编译义务仍可能阻断准入。

当前提升流程排除 `not-required` 请求。即使另一个请求指向同一提供方，或双方执行归属相同，补充探测得到的 `unknown` 仍不可用。源文件的 `noResolve` 不会禁用 `compilerOptions.types`。声明输入继续使用 Checker 中立的共享声明治理及其真实 tsc 或 Vue 候选适配器；不支持的自定义插件委派保持 unavailable，不能绕过能力资格。没有 Oxc 声明闭包、新 Source Config、扩大 region 或相互依赖的能力证明。生成产物可用性与义务存在性分离。`noResolve`、augmentation、root 身份、有效 JS 输入／发射规则及引用映射保持共用语义；ambient TypeEvidence、类型导入、`skipLibCheck` 和 `noCheck` 不是通用义务取消规则。Svelte 消费者可以对被提升的提供方做模块扩充，无需为此添加调度边。[交接](../../../packages/limina/src/__tests__/svelte-handoff-admission.spec.ts)跳过提升边上不构成编译义务的请求，独立的必要请求仍然有效。

Locked [ProjectSemanticContext](../../../packages/limina/src/core/project-dependencies/contracts.ts) 在类型层要求 `LockedSemanticAuthority`。它与 pending discovery 是不同入口；构造函数复制 authority 不等于对任意 JavaScript 伪造对象做完整运行时认证。生产调用合法性来自求解流程和类型边界，不能把它写成不可绕过的安全 capability。

### 确定性框架推导

读取终端源码配置自身的 JSONC 字段。每个命中的检查器名称只计一次。唯一结果选定对应框架。零个或多个不同结果保留 Pending Local Owner 并冻结 Native TypeScript 语义。多个结果产生 Warning。

源文件内容、发现的框架文件、解析目标、框架 Program 和检查器能力均不能改变归属。修改源配置或其基配置可能改变解析结果，而不改变语义权威，例如只修改 `strict`。不兼容的显式选择或构建检查器仍遵循原有冲突规则。

[配置触发](../../../packages/limina/src/core/build-graph/framework-intent.ts)识别源配置自身的选择器、框架字段和受支持的 preset 字面名称。[公共检查器参考](../../../docs/zh/config/checkers.md#框架推导)列出精确匹配规则。受支持的触发项在匹配到文件前即生效。选定工具链之后，再解析继承关系和有效的选项、根文件及引用。唯一推导的 Checker 无法准备时，其作用域标记为不可用。

Native parser roots、Native 接纳输入、真实 Program 成员、框架发现文件、Framework Parser 输入和生成声明输入各有独立证据。发现阶段先登记选中入口和可达配置，再证明角色或收集根文件。默认 `tsconfig.json` 有直接声明的 references 且没有非空的字面 `files` 列表时，可能需要有界解析才能判定它是 solution 还是 source。Solution 遍历沿原始 references 进行。失败的访问仍保留在 Coverage 中，影响范围内无法据此证明唯一归属或无归属。Coverage 可以包含按授权 parser 的有效选择器发现的物理框架文件。项目输入归属仍需要独立的 Checker 证据。显式不支持的根不能被过滤成空 solution。无关框架准备失败时，独立 Native 工作仍可完成。

每个多命中 Source Config 在最终报告中产生一条稳定 Warning，列出排序后的精确 Checker 名称。Warning 记录 TypeScript 权威与染色前 Pending 的 Owner，不建立新的 candidate 或持久缓存状态。它不改变 analysis completeness、治理违规、准入拒绝原因或退出状态，并与独立错误一起保留。真实 required、already-satisfied 和必要 unknown 义务继续遵循既有规则。Native baseline freeze 本身不证明框架义务不存在；声明义务仍需有效声明 producer/reference，framework schedule 不能替代它。

## 一个项目的原生语义输入

[依赖入口](../../../packages/limina/src/core/typescript-semantic/index.ts)只有一个 Native 发现权威：[按版本适配的 TypeScript 观察适配器](../../../packages/limina/src/core/typescript-semantic/native-observation-adapter.ts)。请求来自编译器实际 inventory，包括绕过 resolver callback 的自身 ambient 模块、重复 occurrence、JSX/helper 隐式导入、三斜线以及 types/lib。Host 保留原始解析、options、types、lib 和 raw references；普通收集不调用 TypeChecker、完整 semantic diagnostics 或 emit。明确的 TypeEvidence 请求有独立生命周期。

[有效 roots](../../../packages/limina/src/core/typescript-semantic/effective-roots.ts)仍来自配置解析。A→B.ts→C.ts 在 A 中停于 B。对于 A→b.d.ts→C.ts，政策提供 A→B，B 独立观察到的实现编译义务提供 B→C。不能把 B 的闭包或此前按 A 的 paths 得到的解释展开为 A 的直接边。

既有 TypeScript 支持范围保持为 5.4–5.9 和 6.0。窄适配层在 5.4/5.5 使用编译器回调的 redirect options，在 5.8 之前使用编译器的库映射及名称规范化器，在 5.9 之前使用成对的 reference redirect 方法；后续版本使用已暴露的 Program 方法。实际版本和实现始终属于 context 身份。[打包 Native smoke](../../../smoke/native-compiler.spec.ts)覆盖各次版本首个稳定版本的实际 peer；未来补丁和预发布仍须通过 API 资格检查，不能由这些样例证明。[Native 上下文复用](../../../packages/limina/src/core/typescript-semantic/native-program-api.ts)允许使用 Limina 自身加载的 TypeScript 5.9.3 和 6.0.3 实例。这两个版本提供相同的文件纳入原因，可用于重建源文件归属。每份记录仍须匹配当前编译器和输入。其他受支持版本重新采集 Bounded Program。即使没有文件变更通知，缺少合格上下文证据的项目仍会进入准备队列。

不支持的编译器或观察 API 显式产生 unavailable/failure，不切换算法。JS、虚拟配置和原始 references 不触发 Programless 回退。每次冷采集构建新的 Bounded Program，随后释放编译器句柄；首版不保留 `oldProgram`。有效完整 DTO 可以独立恢复而不创建 Program，失效 context 重新采集。不存在按 hook 次数判断完整性的合同。

[义务适配器](../../../packages/limina/src/core/typescript-semantic/native-program-obligations.ts)区分源码选项和生成声明项目的已审计规则，保留 raw reference/redirect 映射。解析命中、Coverage owner、加载尝试或类型证据不单独形成编译边。已有 reference 的结构满足与产物缺失/陈旧可以同时成立；未知产物不冒充可用。生成输出以实际投影选项和 references 建立独立 context，不覆盖源码事实。

## 声明入口治理

框架环境收集器在过滤 root 与投影 origin 前规范化注入的文件名。Windows 原生分隔符不能让外部 `node_modules` 声明被误判为本地 type root。[环境入口回归](../../../packages/limina/src/__tests__/type-environment-entries.spec.ts)在 collector／projection 边界覆盖两种路径形式、自有 root 排除及不可用的本地输入；这些词法检查不证明 Windows 原生文件系统或 Checker 执行。

[声明闭包投影](../../../packages/limina/src/core/typescript-semantic/native-closure.ts)只消费已采集的物理有界事实，保留入口、最后 occurrence、支持关系与正常停止原因。它不重新执行包来源准入策略。相对导入、paths、package imports、公共包入口、托管输出和替换标准库均服从相同 Coverage 规则；解析来源只解释结果，不提供豁免。

多成员声明可以继续展开；实现文件必须具有完整唯一性证明，且非 root 实现仍停止。无覆盖不自动产生治理违规。`noResolve` 的真实编译器行为限制加载，不能用解析成功补出编译义务；`skipLibCheck` 不授予输入删除权限。移除最后入口撤销不可达环；独立入口和菱形前驱保留各自来源。[声明回归](../../../packages/limina/src/__tests__/declaration-policy.spec.ts)覆盖包分支、配置入口、循环、别名改绑与独立 Oracle。

Core 遍历所有可信合格入口；预期 Coverage 边界、确定歧义、正常 miss 和未知义务只停止对应分支。配置/文件/编译器/内部故障单独记录影响范围，独立上下文保留证据。[分析 outcome](../../../packages/limina/src/core/build-graph/analysis-outcome.ts)分别表达执行、范围内遍历、编译关系完整性、Governance 和 materialization Admission。Governance 不改写原始事实，投影不能删除违规/未知关系后宣称完整。Core 工作清单分别记录 baseline、selection、locked 的执行资格和结果。所有合格工作处理完毕后，即使仍有 authority-unavailable，也可完成调度；跳过合格工作不能宣称完整。真正执行故障单独记录。治理拒绝或 output projection 故障只改变建图事务，不改写已完成的 Core。Admission 检查具体候选计划的必要入口和编译引用；必要前提之外的 unknown 不形成统一拒绝。完整遍历不等于所有编译关系已确定。 候选前提分别保留声明引用与框架调度。已有合格候选关系可满足同一目标的必要前提，即使某个 occurrence 的义务仍为 unknown；缺少必要关系仍阻止准入。真正的收集故障在独立合格工作处理完后报告，不改判为治理违规。显式语义族冲突只使受影响的末端入口 unavailable；同语义族的 Checker 冲突仍属于治理判断。

Checker 归属阶段的工具链／语义脚本失败保留为执行失败和受影响上下文；独立项目的证据继续保留，不转换为治理违规。普通解析未命中可供迁移报告说明，仍不构成 Core 执行失败。迁移在 Coverage 边界留下关系不完整状态，并保守保留原生 reference；不能把已知边当成完整关系集。

有执行失败时，只要有项目完成，或本轮 Native 观测包含一个无缺口的分区，结果就报告 `partial`。两者都缺失时报告 `failed`。例如，Astro 工具链不可用时，TypeScript 配套输入仍可能留下可用观测，构建准入保持不可用。

## 持久化 importer 有效性

[Bounded context capture](../../../packages/limina/src/core/analysis-cache/bounded-context-capture.ts)保存编译器 inventory、occurrence 事实及实际输入回执。[快照 header](../../../packages/limina/src/core/analysis-cache/contracts.ts)和 Native 适配器／领域版本校验兼容性。恢复按当前根集、选项、原始引用、配置全集、lexical/canonical 绑定、正负探测、目录成员、影响解析的清单及安装环境校验旧事实。

Bounded capture 保留采集上下文的不可变 occurrence 和依赖事实。[持久化 importer 索引](../../../packages/limina/src/core/analysis-cache/semantic-state.ts)只为每条冻结的 importer 记录关联一次其自身的 occurrence 和事实，供完整性校验、采用和图投影复用。独立复制的 occurrence 和替换后的记录按值查找。图可借用所属上下文的不可变 occurrence。`getImportRecords`、`getDependencyFact` 和 `findDependencyFact` 返回独立副本。编译器、文本和物理输入的版本一致时，上下文可共享不可变的中立语法数据。每个 Native 上下文独立拥有其解析、Coverage、编译义务和来源证据。

[Native context 采用](../../../packages/limina/src/core/analysis-cache/context-records.ts)在使用前校验上下文、编译器 inventory 和 occurrence 事实。完整 clean context 可恢复正常的 Coverage stop，无需创建 Program。通道不完整、类型环境证据不完整或绑定失效时重新观察。当前编译需求及政策判定在同一条建图路径上使用合格事实。参见[生命周期](./lifecycle.md#原生持久化分析缓存)和[独立进程回归](../../../packages/limina/src/__tests__/full-analysis-cache.spec.ts)。

编译器 inventory 是缓存事实的独立完整性见证。有序 occurrence 事实保留重复次数及诊断位置。Compiler-key 成员身份和物理绑定证据独立于源码内容。声明目标保留独立的可重放元数据回执，包括在创建 SourceFile 之前遇到的 Coverage stop。该回执保护生产者输出刷新和执行准入。见[执行交接测试](../../../packages/limina/src/__tests__/execution-input-handoff.spec.ts)。

当前 Source Config 的完整根集决定项目成员身份和编译义务。具备局部观察资格时，Bounded Program 接收本次选出的观察入口。实际 SourceFiles 可以包括未变化的辅助源码与支撑声明。局部完整性校验实际入口加载和已证明的停止。[上下文拼合](../../../packages/limina/src/core/typescript-semantic/native-context-composition.ts)整合新观察和其他来源的有效事实，再按完整的当前根集与环境入口检查全项目的请求可达性和编译义务。

[观察计划](../../../packages/limina/src/core/analysis-cache/bounded-observation-plan.ts)消费查询与 importer 的失效信号，并重新校验 Native 发现、路径选择和编译器读取。它将变化的支撑源码或新出现的候选追溯到可以观察它们的当前入口。重新观察某个来源会替换其全部请求事实，包括请求已变为空的情形。另一有效来源仍可以支持同一引用。已移出根集的源码若仍由当前请求到达，可以保留为支撑输入。根成员、选项、原始引用或 Coverage 变化，或局部计划证据不足时，可以执行整上下文 Bounded 观察。编译器对象只在各次观察中存活。

编辑源码后，Program 重新观察导入位置。[Native 模块回调](../../../packages/limina/src/core/typescript-semantic/bounded-resolution-queries.ts)可以为相同请求复用先前的解析结果。请求绑定导入文件的路径和物理身份、隐含模块格式、清单查找位置、说明符、解析模式、生效选项和重定向。复用前需核对上次的上下文回执、目标归属和所有查找证据，包括未命中项。类型指令仍绑定文本版本。[回归测试](../../../packages/limina/src/__tests__/native-context-incremental.spec.ts)分别覆盖只移动导入位置和同一说明符切换解析模式的情形。

[双向缓存校验](../../../packages/limina/src/core/analysis-cache/bounded-inventory-validity.ts)要求当前编译器观测的成员 inventory 与 source/importer 集合一致，并将具有源码 occurrence 的编译器请求与 occurrence/fact 一一对应。删除、孤立或重复记录不能借空集合取得完整性；配置级请求不强制产生源码 occurrence，合法无导入成员仍保留。原始请求与 resolution 也必须一一对应。存储解析和 [context adoption](../../../packages/limina/src/core/analysis-cache/context-records.ts) 使用同一校验，因此缺失事实的 inventory 无法取得上下文命中资格。Program 释放前会捕获并冻结编译器 inventory 回执：将每个原始 request 绑定到精确 occurrence（UTF-16 范围、kind、ordinal 和 synthetic 元数据），同时记录完整 SourceFile 集合、已接纳 roots 及实际加载别名。恢复时用回执校验消费投影，并将每个成功 load 反向关联到实际成员；两个同时截短的投影相等并不足够。Redirect 保留编译器实际返回的 SourceFile，不强制 lexical 路径相等。缺失回执或旧 adapter 身份必须冷采集；恢复不能从缓存投影重新生成回执。校验只撤销缓存恢复资格，不把 scoped unavailable 改成执行失败，也不改写已完成 Core。损坏存储按既有完整模型策略冷回退；直接 context 恢复仍保留独立合法上下文。[真实 store 回归](../../../packages/limina/src/__tests__/full-analysis-cache.spec.ts)覆盖有效 checksum 封装内的 source／occurrence／fact 损坏、重新采集、发布及下一进程恢复；这不证明正常生产者会自然生成该损坏状态。

Native 上下文锁定后，首次观察、局部拼合和验证恢复共用同一个图输入入口。图推导按编译器加载绑定读取含请求的 root 和支持文件，并使用各 occurrence 已记录的编译义务。完整 inventory 还向准入检查提供配置请求、编译器隐式请求、声明消费、观察缺口和未知义务。当前归属、选定的 Declaration Context 和声明 Provider 映射共同决定生成的引用。Source 和迁移操作继续使用完整依赖集合。框架适配器提供各自的记录。[Native 请求投影](../../../packages/limina/src/core/project-dependencies/native-reference-facts.ts) · [图输入选择](../../../packages/limina/src/core/project-dependencies/reference-facts.ts)

[Vue analysis records](../../../packages/limina/src/core/analysis-cache/vue-records.ts) 支持没有自定义 Vue 插件的物理项目，版本范围限定为 TypeScript 6.0.3、vue-tsc 与 language-core 3.2.4、Volar TypeScript 2.4.27。稳定 identity 包含有效选项、原始 references、source profiles、config closure 和 toolchain identity；运行期 generation 在恢复时重新绑定。受支持的 preparation facts、映射解析及 resource type evidence 使用已校验 DTO，在取得 Vue live context 前查询。查询覆盖必须完整。Host 读取、affectingLocations 的 mtime、成功与失败探测、目录／路径绑定、生成脚本／映射摘要和安装环境构成 context receipt。未观测的目录枚举及 unsupported／opaque 结果不能授予完整性。工具模块字节和绑定在每次调用重新观测。Vue collection 使用现有 Vue context 观察直接源码依赖和支持输入，并将这些查询的覆盖与 resolution、preparation 分开记录。

符合资格的 Volar context 重建 Program 时，可重放[单条 Vue 模块解析](../../../packages/limina/src/core/analysis-cache/vue-module-replay.ts)。每条请求分别绑定导入文件、语法位置、有效选项、affecting location 的 mtime、未命中候选的存在状态及目标路径绑定。原始解析键独立于 Program 根文件成员和声明准入。当前 Source Config Coverage 必须仍确认解析目标具有同一唯一归属或仍属未覆盖。Coverage 歧义或不可用时重新解析。当前 Program 仍决定这些判断涉及哪些请求和目标。未命中缓存的请求由 Volar 处理，包括重定向请求和编译器带有复用名称的请求。本轮 Program 只有唯一匹配编译器 occurrence 时，才可以将恢复的原始结果投影为 Vue 解析结果。声明义务、重定向和类型证据仍分别校验。类型指令回执仍由整个 context 校验。

混合图使用当前 Native 和 Vue 项目身份，合格的上下文与查询事实和实时观察由同一引用推导路径消费。自定义 Vue 插件、虚拟输入、Astro 与 Svelte 需要现场框架分析。[Vue 缓存回归](../../../packages/limina/src/__tests__/vue-analysis-cache.spec.ts)覆盖独立进程、失效、残缺记录、运行期 generation 和缓存访问策略。Checker 诊断和 emit 由 Checker 执行。

## Occurrence、证据与建图需求

Native 数据流为：编译器实际请求 → 原始解析 → Coverage frontier → 独立义务证明 → qualified locked fact → reference projection。没有先验手写 request 列表作为 Native 入口门槛。

| 请求                                           | Native 与 runtime 的边界                                                                                                                    |
| ---------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------- |
| import / export / import type / dynamic import | 保留编译器 occurrence、mode、重复位置及真实解析。                                                                                           |
| CommonJS                                       | JS 中编译器识别的 require（含其实际 shadowed 行为）属于 Native；TS 中普通 require/createRequire 留在独立 runtime 收集器，不自动形成编译边。 |
| ambient / augmentation                         | 保留自身 ambient 快路径；编译器清单确认的 augmentation 证明请求级 absence，单独的解析命中不能确认其角色。                                   |
| JSDoc / declarations                           | 按实际 TS/JS 编译器 inventory 和每个声明的 Coverage 决定，不扫描任意注释字符串。                                                            |
| path / types / lib / JSX / helper              | 保留独立通道、配置来源和真实隐式请求；不删除 types/lib，不制造额外 roots。                                                                  |

JSON 根仍是编译器成员，也可以成为导入目标。TypeScript 的 JSON SourceFile 不产生向外的导入 occurrence，即使开头的注释含三斜线路径指令。当编译器 inventory 已绑定该 JSON 根，且没有来自它的请求时，Native 图可以直接投影。

Source 和发布包检查共用[同一套 CommonJS 收集器](../../../packages/limina/src/core/import-analysis/require-bindings.ts)。只有在所有可能写法都无法指向加载器时，文本扫描才可以排除候选。带引号的导入名可用转义或续行表示 `createRequire`。解析器给出解码后的名称，词法作用域决定哪些调用使用该绑定。

[Runtime source collector](../../../packages/limina/src/core/project-dependencies/runtime-source.ts)保留 source/package 治理及导出图需要的词法 require、createRequire、require.resolve 以及 `.ts` JSDoc `import()`，并通过跨类型范围归一化索引复用已锁定的 Native 编译器观测（覆盖 `import type`、JS `require`、三斜线指令及 `noResolve` 的真实解析目标，同时不混淆被遮蔽的 JS `require` 或 `module-augmentation`）。Core 保留每处请求的显式解析模式。编译器清单中缺少的词法请求由管辖配置的 Bounded Program 模块解析 host 处理，包括 ESM 文件中的 CommonJS 调用。框架 checker 通过有界 host 解析生成代码中的请求，再映射回实际的组件位置。[按订阅执行的 Core 资源生产器](../../../packages/limina/src/core/facts/resource.ts)在语义预设唯一且匹配时复用该次导入的运行时分类。交给 tsgo 执行的项目可以带有 tsc 预设，两者使用同一份宿主 Compiler API 观测，保留每处导入的解析模式。没有可用事实或语义家族不同时，才按请求的 Checker 分类。[Source 回归](../../../packages/limina/integration/tests/daemon-policy.spec.ts)同时检查两条解析路径的调用次数，并删除和恢复物理样式文件。它在 Source 准备阶段记录物理文件或缺失事实。Source Check 读取这些结果并报告缺失资源。文件可由本地文件系统检查、Oxc 包解析或 Node 包条件选定。仅用于运行时的请求保有独立的缓存身份和输出资格，`referenceRequirement` 为 null。Graph Check 的 Native 目标使用[已证明义务](../../../packages/limina/src/core/typescript-semantic/native-fact-qualification.ts)，不由 FileOwnerLookup 命中重新推出。

对于 Astro 或 Svelte 管辖的普通 TypeScript 文件，Graph 导出和 Source Check 使用框架 Program 对每处模块导入的解析结果。同一文件中两次出现的包标识符可以选择不同目标。ESM 导入和显式指定 `resolution-mode: "require"` 的类型导入分别按各自选中的包检查依赖声明。[Source 回归测试](../../../packages/limina/src/__tests__/source.spec.ts)覆盖 NodeNext 和 Bundler。

Graph Check 通过[独立 workspace Governance 消费者](../../../packages/limina/src/graph-check/native-coverage-governance.ts)读取已证明无覆盖的实现文件事实。既有 source-package 策略可报告 unmapped/outside-graph import，不依赖其编译义务资格。不可用 Coverage 与声明停止不满足该诊断条件；缺失或无类型的包入口仍使用既有 runtime 策略诊断。该消费者不创建 reference 边。文件系统 detector fixtures 保留这两类策略反例，也保留被拒绝的生成 reference，后者必须继续在图中可见。

TypeEvidence 是独立按需类型证明，不能创造或抹除编译义务；实际 Checker 负责纯类型诊断。完整 specifier（包括 query/fragment）保持身份，Oxc 不把 Native miss 改写为编译器解析成功。Framework 的映射、能力和调度仍由各自适配器负责，不能把 runtime-use 升格为 Native reference。

JSDoc 定位将既有 occurrence 绑定到真实解析 AST 节点，并覆盖所有相邻注释块；TypeScript 公开的 tag ownership helper 会遗漏部分编译器请求。[定位器](../../../packages/limina/src/core/typescript-semantic/source-file-literals.ts)保留精确 UTF-16 范围与节点身份，不发现新请求、不伪造 SourceFile，也不只凭 specifier 解析。框架类型查询将脱离 Program 的候选重新绑定到当前 Program，并要求其 inventory 包含同一个 JSDoc 字面量后才查询 Symbol。元数据缺失、范围不匹配或歧义仍为 scoped unavailable；已定位的编译器 miss 保持 missing，独立观察继续保留。[JSDoc 回归](../../../packages/limina/src/__tests__/jsdoc-semantic-location.spec.ts)覆盖原始 node:test 注解、重复 occurrence、@import、被忽略的文档、noResolve 和物理截断。缓存 adapter 身份使旧观察失效；不改变 roots、编译器选项、references 或发现权威。

框架支持输入展开在一次解析源码批次中定位合格模块 occurrence，匹配 specifier 和精确范围，并拒绝歧义节点。索引只在本次展开内存在；可变 AST 与后续上下文重新读取。CommonJS 收集器在惰性建立词法作用域图前先预检调用表达式形状（纯标识符或非可选链的 `.resolve` 属性访问），仍保留全文件遮蔽、别名、重新赋值及声明文件（`extends require(...)`）检查。[FileDependencyFacts](../../../packages/limina/src/core/typescript-semantic/file-dependency-facts.ts) 在复用 Bounded Program 的 `SourceFile` AST（创建时 `setParentNodes: true`）的同时，完全基于配置中立的纯 AST 语法计算 `externalModule` 与显式 `resolution-mode`，避免 `moduleDetection: "force"` 或 `impliedNodeFormat` 污染共享语法事实。这消除了重复 AST 工作，不改变准入、解析或发现权威。[Import 收集测试](../../../packages/limina/src/__tests__/import-analysis.spec.ts)、[Core 事实合同测试](../../../packages/limina/src/__tests__/core-facts-and-subscriptions.spec.ts)与 [occurrence 回归](../../../packages/limina/src/__tests__/jsdoc-semantic-location.spec.ts)同时保留计算量边界和语义反例。

## Locked resolution 与 framework preparation

Vue 的 compiler-purpose 发现枚举既有 Vue Program 的模块请求与输入指令，包括普通 TS/JS 支撑文件和实际 SFC service script。[编译器请求记录](../../../packages/limina/src/core/framework-semantic/compiler-requests.ts)保留 occurrence、role 与 resolution mode；面向 Program 的 Bounded Host 在屏蔽外部实现文件前观测解析。支撑准备和手动 runtime 解析不能填充该回执。编译器复用时保留跨 bounded pass 的观测；没有回执的 masked miss 保持 unknown。隐式 JSX 与 importHelpers 元数据只装饰已有编译器请求，不创造请求。

[Vue 编译义务](../../../packages/limina/src/core/vue-semantic/compilation-obligation.ts)独立于 TypeEvidence 和 membership，区分 present、absent 与 unknown。有效 noResolve、augmentation、consumer roots、输入/emit 资格和真实 redirect 分别限定请求。框架目标必须具有实际 service script；consumer 的 root profiles 不代表外部目标能力。已有映射的 SFC 请求在源码关联之外保留 Compiler Request 身份；候选一致性按 Compiler Request 检查。普通 TS require 仅是运行时语法，而编译器收录的 JS require 不因词法遮蔽而丢失。缺少证明时不能退回 resolution-only 推导。[建图回归](../../../packages/limina/src/__tests__/generated-graph.spec.ts)覆盖这些差分、import-equals、路径指令与隐式 JSX 输入；各框架 Program 和治理边界保持独立。

模块输入资格使用 resolver 的实际 extension，因此物理 `.vue` 路径不能让 JS service script 绕过生效的 `allowJs` 或 JS emit 规则。框架正向证明还要求 service extension、ScriptKind 与解析结果一致，仅存在 service script 不足以证明义务。已有映射的 SFC 请求仍按 Compiler Request 检查候选一致性。

没有源码字符映射的真实 compiler inventory 条目保留 `compiler-request` 来源及明确的无范围 locator。其 context、生成文件、role、mode、kind、specifier 和 occurrence 保持独立，包括同时存在的 JSX/runtime 与 helper import。义务证明保留原 Program literal 和原始解析；惰性 TypeEvidence 通过 inventory 成员身份重新绑定，不使用 AST 位置。未映射的源码语法不会获得该权威，inventory 绑定失败保持 unknown。[SFC-only 建图回归](../../../packages/limina/src/__tests__/generated-graph.spec.ts)覆盖合成请求和 noResolve 控制。

TS 5.4/5.5 的 Vue adapter 保留面向 Program 的 module/type 回调选项，包括真实 redirect 的选项。缺失 module 回执仍为 unknown。Path-only 源文件不需要 module 回调：路径选择使用 Program options，与编译器的 path 通道一致。[真实 Vue 矩阵](../../../packages/limina/fixtures/vue-semantic-matrix/cross-project.mjs)通过 CLI 生成与 Checker build 检验跨项目 module 和 path-only 输入。

经过审计的 augmentation-only absence 只排除当前绑定请求的 `declaration-consumption` 贡献。请求、解析、Coverage 和 absence proof 均保留；独立 import、types 和 root 消费继续生效。最终选中声明必须实际加载的检查仍是必经门槛。

[checker-resolution-provider](../../../packages/limina/src/core/import-analysis/checker-resolution-provider.ts) 的 locked routes 将 Oxc 设为 null。checker miss 保留 miss；runtime/resource 分类不能补一个 semantic target。此限制适用于该调用链，不能扩张成“Oxc 在 Limina 的所有分析中都不产生 evidence”。Astro pre-semantic eligibility 只跳过已知 virtual specifier、纯粹的显式非源码扩展名和 Oxc 识别出的 resource 目标；query 或 fragment 语法不是 skip authority，完整 specifier 会到达 Astro adapter，其结果照单接受。

[PreparedDependencyFact](../../../packages/limina/src/core/framework-semantic/contracts.ts) 保留 occurrence、mapping、原始解析及结构 redirect 证据。Native 使用独立编译义务证明，框架保留自身适配器判定，完整 observed miss 不同于观察不可用。Pending 观察产生 dependency-semantics failure，不能发布完整图。不同 provider 必须有可归因的 Checker 结构；路径和扩展不能制造 positive TypeEvidence。

[框架支持贡献](../../../packages/limina/src/core/framework-semantic/support-contributions.ts)在 Astro/Svelte 的完整依赖 preparation 中从各适配器现有 Program 和 Resolver 收集。物理非 Root 支持输入保留 direct-source 来源；生成模块请求独立于源码关联，使用实际 Compiler inventory；源码指令保留既有映射规则。模块 import 和合法 path/types 指令可以贡献义务，但不会成为 Roots。已归属其他 Scope 的实现内部依赖由其自身分析。治理层排除外部支持目标，保留 workspace 目标；声明文件中的 JSDoc 示例不属于编译 occurrence。仅解析的 preparation 仍保持惰性。

Astro/Svelte 模块发现使用现有 bounded Program 与共享 Compiler 请求收据。Host 回调在屏蔽外部实现前记录原始解析；preparation 不因此授权加载这些实现。生成请求通过独立于映射的 Native 输入义务判断，包括 noResolve 和声明负例。Svelte 已映射组件的调度保留适配器源码消费合同：组件声明代理不等于 Native 实现输入。独立的 noResolve 和 augmentation absence 仍然生效；无映射组件目标缺少合格框架消费证明时保持 unsupported。Resolver 收据保留声明闭包准入需要的 resolutionOrigin。既有 direct-source support 贡献继续使用闭包限定的框架策略，不附加 Native emit 义务。请求观察不受支持或缺失时保持不可用。Astro/Svelte 组件分析仍采用 cold fallback；请求与来源分组变化会使 Vue 持久身份失效。

统一的是依赖事实与编译义务，解析器、虚拟文件映射和 Program 生命周期仍由各适配器管理。Vue→Vue 继续依据能力选择 declaration-provider；Astro/Svelte 的组件关系可由治理层选择 framework-schedule。Limina 观察真实 Project Reference Redirect 结构，不重新推断其生产者，不把推断引用回灌 discovery，也不持久化 Program、AST 或 Symbol。

[Astro 加载范围](../../../packages/limina/src/core/astro-semantic/loading-scope.ts)从项目输入出发，沿编译器的本地解析和显式路径引用展开声明闭包，即使目标在 `node_modules` 内也继续加载。注入的环境声明和标准库不授予该权限。同一文件即使已由本地路径引入，独立的包名请求仍在外部声明处停止。

[Astro 依赖 preparation](../../../packages/limina/src/core/astro-semantic/preparation.ts)以 Compiler Program 判定 service script 的成员关系。Volar 为项目根文件注册附加脚本。组件经间接加载且其主脚本已进入 Program 时，preparation 略过 Volar 未注册的附加脚本。主脚本缺失或已注册的附加脚本未进入 Program 时，preparation 仍返回 unsupported。

| Family     | 实际语义通道                                                                                                                                                                           | 必须保留的限制                                                                                                                                                           |
| ---------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| TypeScript | 编译器驱动的物理 Coverage-bounded Program                                                                                                                                              | collection 保留 roots 和合法支持贡献；支持输入不因此取得 Ownership                                                                                                       |
| Vue        | 由 Vue source profile 区分 native channel 与 Vue host/service script；[resolution](../../../packages/limina/src/core/vue-semantic/resolution.ts)                                       | 需要匹配的 VueSemanticIdentity；普通 native TS occurrence 不必都通过 SFC source map。strict mapping 失败不能任意挑另一段映射                                             |
| Astro      | [context](../../../packages/limina/src/core/astro-semantic/context.ts) 的 lazy language-service Program、Astro 类型环境和 generated snapshots；其他原生 channel 可走 TS                | root/config/toolchain 决定上下文；不能把能读取某邻接扩展等同于全部 framework checker 功能                                                                                |
| Svelte     | leaf-owned svelte2tsx / compiler / TS，TS host 解析 generated script；[module-resolution](../../../packages/limina/src/core/svelte-semantic/module-resolution.ts) 保留 occurrence mode | 显式 `.svelte` 解析不传 occurrence mode；虚拟 `.d.svelte.ts` 只在实际源存在且没有真实 `.svelte.d.ts` 时映回 source；真实 declaration 优先，无第二套 package exports 解析 |

[Svelte context manager](../../../packages/limina/src/core/svelte-semantic/context.ts) 在当前 generation 内为每个规范化组件路径保留最近一次成功的 [TSX 转换](../../../packages/limina/src/core/svelte-semantic/transform.ts)。复用要求源码文本（含脚本语言）、namespace、Svelte 编译器实例、parser 函数、编译器版本和 transformer 函数均相同。只有生成代码和 source map 可以跨项目视图复用。每次新的依赖准备都会创建自己的 TypeScript SourceFile 和 Bounded Program，以当前视图的 paths、包模块格式和虚拟文件解析依赖。

同一 Svelte 上下文内，运行时导入可以使用组件预热 Program 为未重定向的物理根文件记录的编译器请求。模块标识符和源码范围必须匹配已解析的请求。查找命中生成脚本、输入被遮蔽或请求不符合条件时，仍使用单独的运行时 Program。复用时会重新发布该 Program 的读取观测，后续输入漂移仍会导致校验失败。[运行时与覆盖测试](../../../packages/limina/src/__tests__/svelte-semantic.spec.ts)覆盖两条路径。

Svelte adapter 的边界是 source transformation、generated host、严格 source mapping 和该 host 的 module resolution；它不加载完整 `svelte.config` / preprocess pipeline，不能据此承诺所有 svelte-check 配置同构。native `.ts/.js` 仍按 native roots/facts 枚举。生成图中 Astro/Svelte 是完整 leaf typecheck targets，不生成 declaration wrappers 或透明 build solutions。

Toolchain 来源、accepted versions 和 capability checks 以 [checker](../../../packages/limina/src/checker) 中具体 resolver/runtime 与各 framework context 为准。source adapter 接受一个版本范围，只证明代码的 admission 条件；已安装 tuple 的测试只证明该 tuple 的样例。跨 minor、Windows、未安装 optional checker 仍需相应验证。

具体 tuple owner 是 [Vue compatibility](../../../packages/limina/src/checker/vue-semantic-compatibility.ts)、[Astro compatibility](../../../packages/limina/src/checker/astro-semantic-compatibility.ts) 和 [Svelte toolchain](../../../packages/limina/src/core/svelte-semantic/toolchain.ts)。版本范围准入仅作用于直接对等依赖（`@astrojs/check`、`vue-tsc`、`svelte2tsx`、`typescript`）与 Astro 7 宿主框架契约（`astro >=7.0.0 <8.0.0`），不对对等依赖的间接传递依赖（`@astrojs/language-server`、`@astrojs/compiler`、`@astrojs/astro2tsx`、`@vue/language-core`、`@volar/*`、`vscode-uri`）做版本号限制。Vue 从 `vue-tsc` 解析 `@vue/language-core`、`@volar/typescript` 和 `typescript`；Astro 从 `@astrojs/check` 解析 `@astrojs/language-server`，仅依据 `@astrojs/language-server` 自身声明的依赖选择转换后端（`@astrojs/compiler` 或 `@astrojs/astro2tsx`），[Astro 语义发现](../../../packages/limina/src/checker/astro-semantic-discovery.ts)同时支持在所属包 manifest 的 `name` 与目标包一致时识别自托管包（例如 Astro 源码仓库自身的 `astro` 包），并继续核验其 manifest 与入口，不能用 workspace-root retry 隐藏 leaf 缺依赖。路径用于 provenance/instance identity，不是 pnpm 布局兼容谓词。

截至 **2026-12-11**，Astro check 准入仅校验 `astro >=7.0.0 <8.0.0`、共享的 `@astrojs/check` external-checker 契约 `>=0.9.6 <0.10.0`（保留既有 `includePrerelease: true` 策略）、leaf/check/Volar Kit 作用域的共享 `typescript` 契约，以及 `@astrojs/language-server` 声明了唯一且无歧义的转换后端（`@astrojs/compiler` 对应 `astro-7-check-0.9`，`@astrojs/astro2tsx` 对应 `astro-7-check-0.9-astro2tsx`）。Vue 准入同样仅按共享对等依赖契约校验 `vue-tsc`（`^2.2.0 || ^3.2.0`，采用 caret 上限以避免在 `includePrerelease: true` 下误放行 `3.0.0-alpha.0` 和 `4.0.0-alpha.0`）与 `typescript`，不再锁死 `@vue/language-core` 或 `@volar/typescript` 版本。持久化 Vue DTO 热缓存复用保留独立的 `isVueCacheTuple` 优化门禁（`TypeScript 6.0.3`、`vue-tsc 3.2.4`、`@vue/language-core 3.2.4`、`@volar/typescript 2.4.27`），其他版本回退冷分析；需注意 `@vue/language-core` `3.3.14+` 会在 `vueOptions` 上挂载函数属性（`isDataAttribute` 与 `isHtmlAttribute`），冷分析与 JSON 哈希会忽略这些函数，但未来若将 `isVueCacheTuple` 扩展至 `3.3.14+`，必须先在 [data-codec](../../../packages/limina/src/core/analysis-cache/data-codec.ts) 的 `encodeData` 之前剥离派生函数。所有间接依赖继续由所属作用域解析、运行时 API 形态检查（`convertToTSX` 与 `convertToTsx`、language plugin、Volar/TypeScript host）以及 [I04](./invariants.md) 下的 fail closed 拒绝保护；[框架工具指纹](../../../packages/limina/src/core/analysis-cache/framework-tools.ts)针对 `@astrojs/astro2tsx` 追踪 `astro2tsx.wasm32-wasi.wasm` 与静态 ESM 闭包，并在遇到动态 `import()` 或 `node:module` 导入时 fail closed。[依赖契约守卫](../../../packages/limina/src/__tests__/dependency-contract.spec.ts)、[Astro toolchain 守卫](../../../packages/limina/src/__tests__/astro-semantic-toolchain.spec.ts)、[Vue 语义守卫](../../../packages/limina/src/__tests__/vue-semantic.spec.ts)与[Vue 类型证据守卫](../../../packages/limina/src/__tests__/vue-type-evidence.spec.ts)覆盖仅约束直接 peer 的准入边界、caret 预发布边界、无歧义转换后端选择与 ESM 工具指纹，[打包消费者守卫](../../../smoke/consumer.spec.ts)覆盖实际安装的 `0.9.6` 搭配 TypeScript `5.9.3`、`0.9.10` 搭配 TypeScript `6.0.3` 以及 `0.9.12`（`@astrojs/language-server` `2.17.3`）搭配 TypeScript `6.0.3`。这些样例不能证明未来所有次版本、补丁、预发布版本或上游 `vue-tsc`/TypeScript 跨版本组合都兼容。

Svelte [source-mapping](../../../packages/limina/src/core/svelte-semantic/source-mapping.ts) 要求 generated dependency 每个 UTF-16 offset 被明确 segments 连续、单调映射到当前 source；部分覆盖、cross-source 或非连续映射产生 mismatch，完全未映射的源码语法保留 observation；具有独立 Compiler 身份的模块请求保留无范围 locator 的依赖事实。[generated-script](../../../packages/limina/src/core/svelte-semantic/generated-script.ts) 构造 TraceMap 不加 map URL，避免 absolute Windows source drive 被再次 rebasing。Vue/Astro 则通过自身 mapping 算法处理 full-token/inner-content、ambiguity 与 mismatch，不能把一种框架的 map 条件套给全部框架。

实际消费者 occurrence 提供 package exports 解析。Graph check 与 graph export 消费同一套保留的 checker facts；两者都不构建 eager exports index、不尝试第二个 profile，也不以 runtime evidence 修复 checker miss。Self-name、conditions 与框架映射遵循所选 checker。[Vue 守卫](../../../packages/limina/src/__tests__/vue-semantic.spec.ts)及 [Astro/native 守卫](../../../packages/limina/src/__tests__/workspace-export-resolution.spec.ts)使用真实消费者；Svelte 守卫使用组件生成依赖。条件行为仍取决于工具链版本。

Vue 语义上下文中的原生文件使用同一套 Vue 所属 TypeScript 实例、语言服务 host 和编译选项计算模块格式。因此，懒加载的 SourceFile 对 .mts、.cts 和受包作用域影响的 .ts 文件选择与最终 Program 一致的 import/require 条件，无须仅为确定格式而构造 Program。[Vue 语义回归](../../../packages/limina/src/__tests__/vue-semantic.spec.ts) 将懒加载解析与实际 checker 的类型提供者比较，并断言 Program 仍保持懒加载。

默认原生 `tsc` 执行使用 Node 调用从 Limina 安装位置解析的 `typescript/bin/tsc`，与运行时依赖预检和原生语义分析保持同源。执行目录的 `.bin` 和环境 PATH 不能选择另一版 TypeScript。显式内部 runner 命令覆盖保留所请求的命令及参数契约。[命令来源测试](../../../packages/limina/src/__tests__/checker-command-origin.spec.ts)在没有 PATH 的情况下检查实际编译器版本，并保留 build/watch 与覆盖命令参数。

## 配置投影的边界

[源配置收集](../../../packages/limina/src/core/build-graph/source-config-collection.ts)在生成图产物前，将受管 solution 中缺失或不支持的成员报告到声明它的配置上。只有普通源配置可作为成员。迁移仍收集输入诊断来制定恢复计划。

如果声明映射是源配置唯一有效的映射设置，生成声明或用户产物配置关闭它时会清除继承的 `mapRoot`。启用 `sourceMap` 或用户产物声明映射时，`mapRoot` 继续生效。[生成配置写入器](../../../packages/limina/src/core/build-graph/generated-configs.ts)

Svelte 检查配置从有生产者声明证据的 `framework-declaration` 边推导引用。`framework-schedule` 边决定执行顺序。检查配置有源码调度依赖且未被其他 Project Reference 指向时，使用覆盖工作区的 `rootDir`，并在 composite 构建成员规则之外检查源码闭包。源码归属和检查配置的根文件仍来自原始项目。

Svelte `.check` 配置继承原配置，显式投影 references 和解析结果中的原始 `svelteOptions`，保留原始源码身份。源配置目录下的受管 namespace 保持依赖查找祖先链。投影核对 Svelte/TypeScript 工具链身份。保留原构建上下文的检查配置固定有效 `rootDir`，包括 composite 隐式默认的原配置目录。有效 `outDir`、`declarationDir` 保持原编译上下文和 Project Reference 声明映射。[映射回归](../../../packages/limina/src/__tests__/svelte-check-config.spec.ts)断言 TypeScript Program 的引用重定向及输出文件名。

真实生产者输出映射决定声明镜像文件名和内容。增加的 `rootDirs` 支持相对路径解析，但不授予归属或构建权限。Svelte 源码重定向保持开启，普通 TypeScript 依赖也可能重定向到源码。Vue 组件请求必须选中 receipt 绑定的声明；通配 ambient 垫片和生产者构建成功均不能证明消费者实际绑定。最终消费者重采集核对最终 references，原始 roots 与 Source/Proof 身份仍与生成文件分离。

两阶段构建由[前台](../../../packages/limina/src/preflight/manager.ts)写入一次声明镜像。[Daemon](../../../packages/limina/src/daemon/compute-service.ts)收到 `prepare-consumer` 后，一次性消费活跃的生产者快照。它根据原始输入基线和实际产物独立签发回执，与前台的回执标识比对，再核对声明镜像，随后准备完整的消费者图。句柄不可用或服务断线时，可以依据前台回执在本地继续准备消费者。代次、回执或镜像不符会使交接失败。空闲分析不能代替生产者构建。

在每个 Svelte 执行视图中，普通 TypeScript 和 JavaScript 根文件共享一个有界 Program。每处导入使用其所在的 SourceFile 和编译器为该处选定的解析模式，包括 NodeNext 的条件导出。如果暂存文本覆盖了同路径的物理根文件，Core 会用该根文件的物理内容单独观测。候选投影和最终投影各自取得编译器证据。

Svelte 执行投影在 `rootDirs` 中保留 Windows 盘符的两种大小写：其 URI 层将盘符转为小写，但 TypeScript 即使使用大小写不敏感的 Host，也按大小写匹配这些前缀。别名保持目录拼写并指向同一盘符，不改变 canonical source key、归属或声明权限。映射回归使用真实 TypeScript resolver，覆盖两种盘符拼写、无关 root 拒绝和大小写敏感的 POSIX 对照。这些与宿主无关的检查不替代原生 Windows Svelte 执行。

输出 target 的继承保留 TypeScript 数组顺序，即使同级分支共享祖先也一样。TypeScript 配置解析器负责继承解析、环诊断和有效选项，并处理包的 `tsconfig` 入口、带点文件名和无后缀文件。解析失败时目标不可用。[Compiler target 回归测试](../../../packages/limina/src/__tests__/compiler-target.spec.ts) 将菱形、深层、重复、反向顺序和自身覆盖情形与 TypeScript parser 对照。

生成配置将有效 `baseUrl`、`paths`、`rootDirs` 和显式 `typeRoots` 固定到源解析器的路径基准。继承的 `${configDir}` 不会在 `.limina` 下重新展开；有序相对 `paths` 回退按编译器保留的 `pathsBasePath` 重定基准。Graph parity 比较这些有效路径。类型入口回执通过编译器重新解析生成配置的继承与覆盖，不再合并旧解析选项；版本 4 撤销旧投影并要求加载身份证据。

[Compiler overrides](../../../packages/limina/src/core/build-graph/compiler-overrides.ts) 通过[类型入口投影](../../../packages/limina/src/core/build-graph/type-input-projection.ts)保持源配置实际选中的 config type-directive 入口。不能直接重定位相对字符串：竞争的 `typeRoots` 候选可能先被源配置选中。直接、继承、绝对和自动／通配入口保留编译器选择，源 miss 不得变成无关 generated hit；不补多余边、扩张 roots 或删除 `typeRoots` 掩盖偏差。投影先按源配置的解析结果固定相对名称，再校验生成配置。首次物化创建兄弟项目的输出目录时，就不会使本次观测失效。区域门禁复用同一组源配置类型入口，也检查没有项目引用义务的条目。

固定 symlink 类型入口时，类型投影保留编译器的 lexical `originalPath`，并同时证明解析目标和 `isExternalLibraryImport`。仅 realpath 相等不能保持 external-library 加载身份及传递输入的编译义务。选择和分类已一致的裸名入口保留原拼写。

[标准库投影](../../../packages/limina/src/core/build-graph/library-projection.ts)在生成配置改变查找起点时保持 TypeScript 的库选择。它复用当前编译器的 `libMap` 和 `resolveLibrary`。准备阶段和执行准入直接从 Limina 加载的 TypeScript 5.9.3 和 6.0.3 获取请求名称、查找起点和内置回退路径。省略 `libReplacement` 时，5.9.3 默认启用替换，6.0.3 默认关闭。[标准库查找](../../../packages/limina/src/core/typescript-semantic/library-lookup.ts)通过编译器枚举可能的包、同级文件和 `@types` 候选。仅在当前查找证明全部候选都不存在时采用内置回退。源配置和生成配置分开记录未命中的查找根，仅在一次同步准入校验中共享。可能存在替换或使用暂存文件时逐名称解析。其他实例、其他版本或辅助函数缺失时仍使用 Program 探测。不加载源码的目录探测向编译器查询全部合法库名，使显式、隐式及声明引入的库请求保持逐名称的选择；这些探测不增加源 roots、Native facts 或 references。`outputs.target` 仍可激活不同的默认库集合。受影响的包族通过生成的 package manifest，将 `types` 指向原来选中的文件，包括同族入口的内置库回退。TypeScript 仍以库角色加载这些文件，保留文件身份、相对依赖及 `skipDefaultLibCheck` 行为。不复制声明内容、不把库改成普通 configured type，`libReplacement` 继续继承。

库回执独立于类型指令回执，绑定实际编译器、源／生成配置及选中目标。[执行检查](../../../packages/limina/src/__tests__/native-output-evidence.spec.ts)将每个转发的替换库的内容摘要与准备阶段的回执比对。即使建图没有加载该声明，启动前也能发现文件改动。源查找查询保留已观察的正负候选；投影探测验证暂存映射，不把生成目录物化前的状态保留为不可变的源证据。每次建图根据当前配置和解析输入推导标准库选择及暂存 manifest。没有暂存转发文件时，生成配置探测已经观察到准备阶段的最终文件视图。包含转发文件的 overlay 需要单独探测。Checker 启动前，Limina 检查已物化 manifest 的字节，并按准备阶段相同的规则使用标准库目录或回退到 Program 探测，重新计算源配置与生成配置的库选择。[标准库回归](../../../packages/limina/src/__tests__/library-projection.spec.ts)比较暂存视图与 Program 探测的有序选择结果，检验其他编译器实例的回退，并检查冷准备和跨进程恢复是否创建零个库 Program。用例也覆盖真实 Checker 产物、默认库检查、配置／指令／默认入口、输出 target、候选变化及 manifest 篡改拒绝。

`TypeInputProjectionReceipt` 仅证明 `config-type-directives` 入口保持，不代表完整类型环境或全部请求关系等价。声明 Proof 在图已证明有序类型指令选择一致、且回执绑定两份当前配置的路径与解析选项时，接受生成配置中的 `types` 写法。缺少该绑定时仍执行原有的选项比较。现有 `outputs.target` 选择及默认值继续有效，默认库集合不同本身不是错误。独立的[输出投影](../../../packages/limina/src/core/build-graph/output-projection.ts)检查实际输出治理依赖是否被既有输出关系覆盖；未覆盖或无法观察的输入报告能力限制和来源链，不扩张源图、不推断任意声明生产者。Native 输出观察同时保留 unknown 义务：发布前按当前 output context 身份、候选影响与编译器证明的引用满足状态执行准入，不能因只过滤 source config 而丢弃。版本 2 输出回执撤销缺少此检查的旧准入。新进程分别校验类型入口保持与输出有效性。类型入口选择和证明查询使用同一观察解析缓存；图回执保留生成入口选择所用的查询，使后续局部变化在干净恢复后仍可复用它们。

Vue 输出投影复用现有 `vue-tsc`／Vue Language Core／Volar provider 和共享声明闭包策略。[独立输出 identity](../../../packages/limina/src/core/vue-semantic/output-identity.ts)保留源 roots、profiles、配置闭包及工具链，并应用有效输出编译选项。Vue Owner 下的原生文件和映射后的 SFC 依赖均通过该 provider 重新收集；源与输出 target 可以不同，但每个受治理输出需求必须已有输出引用。缺失 identity、不支持的观察及未覆盖依赖继续 fail closed。[生成图回归](../../../packages/limina/src/__tests__/generated-graph.spec.ts)通过真实 `vue-tsc -b` 产物检验两个 target 方向，并独立移除输出关系作为负例。不新增依赖或第二套框架 Resolver。

受管声明输出目录通过必要的逐目录 `package.json` 标记保持源 package format。现有编译器计算各 Native 声明输出及源包格式；嵌套源作用域保留独立标记，`.d.mts`／`.d.cts` 继续使用显式格式。合格的 Vue profile 也保持源 package scope，不要求额外存在 Native 根文件。仅用于元数据的编译器探测使用原始目录；实际 CLI Reference Map 独立验证声明输出位置的 package format。不创建伪造 SourceFile 或源分析事实。这些元数据不改变引用拓扑，也不把整个 `.limina` 标记为同一模块类型。冷准备及恢复候选校验准确的标记内容，生成产物所有权与过期清理包含这些文件。

[声明格式校验](../../../packages/limina/src/core/build-graph/declaration-package-format.ts)对每个格式待定的映射调用选定的编译器。同一次同步校验中，来自同一提供方并使用同一组暂存文件的映射可以复用 TypeScript 的包信息。只有输出侧能看到计划创建的目录，因此源码和输出各自使用独立缓存。即使宿主忽略大小写，暂存和校验仍保留包路径的大小写，因为虚拟文件可以区分这些路径。未经规范化的路径绕过缓存，避免把软链后的父目录错误地归到另一包作用域。

输出格式探针根据编译器已确认的输出映射提供目录祖先的可见性，不伪造声明文件或 Program 成员。实际 package.json 查询（包括缺失的嵌套标记及其路径绑定）仍受观察，因此正常 Checker emit 创建目录不会使分析 epoch 失效，同时保留真实包格式冲突和输入漂移拒绝。冷检查与恢复检查使用同一探针，analysis adapter 使旧观察模型失效。[格式回归](../../../packages/limina/src/__tests__/declaration-package-format.spec.ts)与[完整检查回归](../../../packages/limina/integration/tests/declaration-output-freshness.spec.ts)覆盖 emit、真实包变化、最终发布和跨进程恢复。

推断引用可以前向指向随后由有序 `tsc -b` 创建的声明。不要求构建前 Checker 诊断成功或产物已存在，也不许可陈旧输出成为 discovery 证据。生成配置不能建立源 Checker 权威。

治理层的 source type leaf 不允许手写 `references`；[config reader](../../../packages/limina/src/core/build-graph/generated/config-reader-basics.ts) 拒绝该形状，solution 负责聚合，`implicitRefs` 记录明确动态/虚拟关系。底层 semantic context 支持 raw references，不等于治理层放宽 leaf shape。[generated-configs](../../../packages/limina/src/core/build-graph/generated-configs.ts) 保留源码有效 `outDir` 供包解析使用，通过 `declarationDir` 设置内部声明写入根。执行准入分别核对预计产物和构建信息的受管位置。`rewriteRelativeImportExtensions` 仅在 effective source 启用时覆盖，避免无条件引入旧 compiler 不认识的 option。为声明输出关闭 rewrite 时，必须通过启用 `allowImportingTsExtensions` 保留其隐含的 TS 扩展名导入许可，包括 source 未设置该选项或显式设置为 false 的情况。TypeScript 以这两个选项的逻辑或计算有效许可，声明专用输出允许显式开启该许可。[generated-graph 回归](../../../packages/limina/src/__tests__/generated-graph.spec.ts) 通过真实 `tsc -b` 覆盖 source 许可的三种状态，并检查声明中的模块标识符保留 TS 扩展名。[Graph parity](../../../packages/limina/src/graph-check/dts-typecheck-parity.ts) 比较有效许可，包括两份配置都没有显式许可键的情况。许可增加或丢失仍由 Graph 报告。支持的 solution 不带 outputs。

生成声明或用户产物的 Checker 不支持有效 `outFile`，包括继承得到的值。[源项目准入](../../../packages/limina/src/core/build-graph/source-projects.ts)在构图及物化前拒绝它：保留该选项会与受管 `declarationDir` 冲突，静默删除则改变合并声明的语义。源配置保持不变，图缓存身份撤销先前准入，执行层保留独立的受管输出检查。[准入回归](../../../packages/limina/src/__tests__/generated-outfile.spec.ts)覆盖直接／继承选项及已声明 outputs，并以不输出的 Astro／Svelte owner 为正例。不进行声明／产物投影的框架检查保留 `outFile`。

Managed-output lookup 可解释明确管理的输出，但不能将声明消费升级为源码关系。Locked ownership 和 coloring 保留有资格的已解析实现需求，真实 reference redirect 不提升 consumer Checker。框架调度使用合法源码需求及既有 Checker 能力。修改这些边界时应联合检查 [I03–I07](./invariants.md)，包括实际生成配置构建，不能只看 Resolver 命中。

受支持的宿主 TypeScript Compiler API 是当前 Native Reference Graph 的唯一语义权威。在已准入的治理和观察范围内，Limina 必须保持该编译器的编译关系语义，但不保证完整类型检查成功。TypeScript 5.4–6.0 adapter 观察实际安装编译器自身的 API，不模拟其他版本。`tsgo` 是独立的构建执行器。选择它不会改变原始解析、源码归属、Native Compilation Obligation 或引用推导，也不证明其模块解析、加载和 emit 语义与宿主编译器一致。

版本化 `typesVersions` 映射与 `types@` 条件属于正常的编译器选择机制，不是编译器 Bug 的证据。源码采集和生成配置投影采用宿主编译器的实际选择，包括已完成的未命中。[模块投影](../../../packages/limina/src/core/build-graph/module-projection.ts)通过同一编译器检查保留的模块请求；类型输入回执、JSON membership、声明上下文和引用映射保留独立检查。不再通过版本范围比较为另一 Checker 的分支授予资格。即使 tsgo 选择了其他输入，宿主已完成的未命中仍保持未命中。[模块](../../../packages/limina/src/__tests__/generated-graph.spec.ts)与[类型指令回归](../../../packages/limina/src/__tests__/type-directive-checker-qualification.spec.ts)区分宿主图选择和真实 Checker 结果。

有界证据针对 TypeScript 6.0.3 与 `@typescript/native-preview` 7.0.0-dev.20260707.2，不代表所有 v7 版本：

- `../node_modules/../b/index` 这样的相对请求，以及 `preserveSymlinks: false` 下经由 `node_modules` 软链指向 `.ts` 的 workspace 源码包，都会解析到受管 workspace 实现文件。TypeScript 的原始 `isExternalLibraryImport` 标记反映原始路径中的 `node_modules` 片段；[固定版本的 Native resolver](https://github.com/microsoft/typescript-go/blob/9977d6d38fcc78de8ae71770f3aa08256e6cc861/internal/module/resolver.go)则检查解析后的路径。当解析到的实现目标归属于受管 Source Config（Coverage 存在成员或已有观察到的 reference config）时，Limina 在 Native TypeScript 与 Vue 中均不再套用外部库 absence，而是推导常规 Compilation Obligation 和 Project Reference 边，使受管 workspace 源码导入与 `tsgo` 保持一致，并通过 SCC／引用验证暴露循环引用。未受管的外部库目标（例如留在 `node_modules` 内的第三方实现，或 `preserveSymlinks: true` 下停留在 `node_modules` 内的符号链接别名）继续保留外部库 absence。
- `typesVersions` 或 `types@>=6.1` 可以在这两个编译器版本下选择不同类型分支，包括宿主未匹配的分支。这可能改变类型诊断或实现输入。等价分支与显式 custom condition 是对照条件，不是通用兼容性证明。

[外部输入回归](../../../packages/limina/src/__tests__/external-library-checker-qualification.spec.ts)执行选定 Checker，不加载 `@typescript/native-preview/unstable/sync`。启动前不再进行跨版本外部输入准入或 Native preview API 证明。观察器元数据缺失或不同不能改写图，也不能单独拒绝 tsgo。真实诊断和退出状态仍由 Checker 负责；精确 Checker identity、声明依赖约束、配置投影及通用执行准入继续生效。这尤其不授予 tsgo 新的声明上下文委派能力。

非受管声明与外部输入的 `.tsbuildinfo` 增量复用交还给 Checker 自身（`tsc -b` / `tsgo -b`）决定。预计受管输出缺失或无法确认存在匹配的成功交付记录时，Limina 也会使已认证的构建信息失效（详见[受管 Checker 的执行准入](./lifecycle.md#受管-checker-的执行准入)）。

未来接入 v7 的前提是稳定的原生 Compiler API 能提供所需证据。届时使用独立 Semantic Adapter 和 Limina evidence DTO，不将 v7 强转为 `typeof ts`，也不要求共享内部 API。Adapter 选择必须绑定用户指定 Checker、实际安装工具链的依赖解析上下文和 Compiler API 身份，不能假设 workspace 根编译器就是实际工具链。独立编译单元届时可以使用不同 adapter；跨版本声明依赖必须另有兼容性合同，并保持 Checker identity、provider 和 reference 约束。本次不实现 v7 adapter 或多版本声明合同。

已观察到、但不属于任何源配置的 Native 本地 JSON 输入不能静默进入生成的 emit leaf。候选验证在物化前检查 locked 有界清单中 roots 及 consumer 保留声明的 module／path 请求，并要求项目通过源 `files`／`include` 声明 JSON。独立 Native output 观察执行同样的成员检查，即使不存在候选 owner 也不能跳过，包括仅由输出库引入的输入。Output receipt 使用版本 3，旧证明不能授予准入。这些检查不扩大 roots、不虚构 provider。消费者根文件匹配（覆盖模块与 path 指令义务、Vue 义务、遍历链、compiler membership 与贡献输入）、JSON 输入成员校验以及输出投影 owner 查找均通过 `compilerPathPolicy`／`vueCompilerPathPolicy` 遵循当前编译器 Host 的大小写策略，且不合并物理 symlink 别名；对已观察解析目标的 JSON 扩展名识别独立采用大小写不敏感的 `.json` 后缀规则，与 TypeScript 的 `getScriptKindFromFileName` 一致。已列入的 JSON、external-library 输入和编译器证明已禁用的输入保持独立行为；普通类型错误仍由 Checker 负责。

生成 Native 的模块请求，包括 consumer 保留的非 root 声明中的请求，必须保持 locked 编译器选择的目标及 external-library 分类。候选验证使用同一编译器、已解析的生成选项和暂存文件重放这些实际请求，不发现新源码请求、不新增引用。Locked 声明 frontier 保持权威：委派 provider 的请求仍留在其自身上下文，consumer 保留的声明请求无需 root 成员资格也必须接受同一宿主编译器下的搬迁验证。这会捕获搬迁后本地 package imports／self-exports 的输出到源码反向映射变化，包括生成目标无法解析的情况。冷准备和恢复均在物化前拒绝无法证明的搬迁；正确的 provider Reference Map 本身并不足够。

实现文件 provider 选择使用实际 Checker 目标及源码配置解析输入中的编译器文件键成员关系。物理身份用于 Region 准入和身份一致性，不授予实现文件编译归属。Native 成员匹配遵循编译器 Host 的大小写规则；不能通过 inode/realpath 等价补出 alias owner，也不能用先出现的物理别名掩盖后面的精确成员。声明上下文也使用实际目标的 compiler-key 成员关系；其检查责任与 Candidate 证明保持独立。已知必要输入没有有效编译单元时拒绝准入，不能因没有生成边而被忽略。补充解析得到的别名若对应具有实际自定义 Vue profile 的输入，缺少编译归属时仍保持 unavailable；物理身份只揭示这一证明缺口，不能据此选择 provider 或提升 consumer Checker。没有这类 profile 的普通不受支持资源仍交由 Checker 诊断。编译器通过 own ambient module、augmentation 或 `noResolve` 已证明输入义务不存在时，补充资格缺口不能重新引入该义务；独立观察到的解析结果和有效归属仍然保留。

冷生成和恢复均证明最终生成配置的输入与引用投影。符合版本资格时，可以从已解析的引用闭包重建映射，并使用编译器自身的声明输出计算完成证明。需要实际编译器或 Volar 映射的输入形态，继续观察生成配置下的消费方。这些检查不增加 roots 或图边，不要求声明产物已存在，也不执行源码类型检查。Vue 候选排除增量构建信息作为证据。Coverage adapter 和图缓存身份阻止旧归属事实授予准入。[实现映射回归](../../../packages/limina/src/__tests__/implementation-reference-mapping.spec.ts)覆盖提前拒绝别名、共享物理文件的精确 owner、Oxc 与编译器路径不同时的自动 Vue 选择、双拼写、产物独立性及恢复输入漂移。

## 受管声明的配置上下文

声明内部的三斜杠 path 可以在源 Checker 中指向受管实现，在生成 Checker 中查找该实现的声明输出。[候选观察](../../../packages/limina/src/core/declaration-governance/native-candidate.ts)保留实际产物查找结果，并核对这次请求选中的逻辑输入、输出路径和真实 Project Reference 映射。三者一致时，Provider 生成产物前也能证明同一条引用。

当 Vue 声明候选仅映射引用输入时，子进程只读取配置文件，父进程仍核对当前成员绑定。回放时父子进程看到相同的暂存文件及其祖先目录。落到物理文件系统的查找必须在交接时再次匹配。

[公共声明治理合同](../../../packages/limina/src/domain/analysis/declaration-governance.ts)分离 Checker 权威、Coverage、消费、责任与按用途限定的加载。Native 和 Vue 使用同一套上下文选择、政策投影及候选验证器。声明根输入观察和实现文件中的私有声明消费仅约束自身候选上下文。责任传播沿已有声明请求 Inventory 继续，包括未归属声明中间节点，不从引用闭包中的所有项目复制声明消费。每个消费方对同一受管声明使用统一的权威上下文，只有完整 roots 引入该声明时也适用。生成候选的实际映射必须匹配该上下文。其他环境中的原始观察保留来源信息。只有当前有效入口可达的请求贡献边，包括消费方独立进入同一支持声明的请求。完整 Coverage 证明某份声明没有受管成员时，该声明保留实际消费方环境。遍历沿已加载声明的请求继续，并区分请求实际引入的输入。必要的实现必须已是消费方根文件，或通过既有可达引用保留合格的声明输出映射。如果多个配置覆盖同一个非根实现，候选还需要该文件已通过独立证据建立的引用输入。必要的 JSON 必须已是生成配置的根文件。锁定的源码观察可以贡献独立证明的引用。暂存消费方按已有图和根文件列表核对选定声明的闭包，不增加根文件、源码事实或图边。文件名或解析命中均不能证明责任完成。Adapter 保留各自的 Program 与 Resolver 实现。Svelte/Astro 保持既有默认加载行为，不能兑换 Native/Vue 的委派凭据。

Vue 候选 Worker 以短固定 Node Bootstrap 启动，通过私有 stdin 管道传递受信任的 Worker 源码。单任务在同一 JSON 信封中携带源码和请求；进程池先消费一行源码控制消息，再处理既有 NDJSON 任务。候选请求不能提供源码。这保留原生 Node 编译器环境和自包含 Bundle，不会在编译器观察之前向子进程加载 Limina 或 TypeScript Loader。把持续增长的 Worker 源码放入 argv 会超过 Windows CreateProcessW 的 32,767 个 UTF-16 字符上限。[候选回归](../../../packages/limina/src/__tests__/vue-candidate-inputs.spec.ts)在检查真实 Program 观察的同时约束启动预算；发布包消费、独立进程缓存、架构和执行准入测试分别负责交付、分层及输入资格。编译器 Hook 仍与父进程隔离，覆盖层、取消和遥测合同保持不变。

Vue 分析 Adapter 在屏蔽 Program 加载前观察 Volar 原始解析结果，登记实际 module/type/path/lib 请求并保留生成脚本归因。[请求清单](../../../packages/limina/src/core/vue-semantic/request-inventory.ts)按源文件和字面量对象索引最后一次重定向。[根文件集合](../../../packages/limina/src/core/framework-semantic/compiler-requests.ts)只供同一 Program 和编译器路径策略使用。候选验证在隔离、只读进程中运行已安装 `vue-tsc` 的 Program 创建路径，以覆盖层提供暂存配置，不执行 emit。配置元数据读取不受源码 Frontier 限制。这保留 Volar 的扩展名与输出命名；不能用 Language Service Map 代替 CLI 的 `.vue.d.ts` 映射。候选观察不得增加图边。 对没有逐文件选项访问器的旧版 TypeScript，仅当 Program 的 noResolve 明确抑制 type directive、且没有需要缺失回调的模块请求时，才能通过实际 Reference Map 取得其上下文；这不授权为未观察到的模块解析补造默认环境。公共投影消费已登记事实，不再扫描声明或重新解析模块标识符。

[上下文决策](../../../packages/limina/src/core/build-graph/declaration-context-decisions.ts)将声明消费连接到当前 Coverage。完整且唯一的 Coverage 自动选择 B，不要求 Emit 资格。显式选择必须绑定到当前激活且已发现的普通编译单元，Coverage 需证明编译器路径和物理声明身份。唯一有效选择对所有消费方生效。多个有效选择冲突，或多个候选缺少选择时保留 `awaiting-selection`。Coverage 不完整时为 unavailable。无效选择保留诊断，剩余唯一有效单元仍可自动选定。本地消费无需自引用。绑定到请求的 noResolve 证明只排除受影响 occurrence 的声明政策贡献。Program 级 noResolve 也会抑制逐文件 path/type directives；被抑制请求与 Resolver 未命中分别记录。roots 和 configured/automatic types 请求保留各自的输入责任。解析命中、不产生 emit 义务与输入引入资格不能互相替代。Native module 加载授权使用源文件的有效选项；实际 configured/automatic types 请求保留独立授权路径。file/config 路径相对消费者 ordinary source config，不支持 glob，也不继承全局 owner；implicitRefs 是独立的项目关系。

[政策贡献](../../../packages/limina/src/core/build-graph/declaration-context-references.ts)复用 declaration-provider 边与 Checker 相等约束，不修改 NativeCompilationObligation。正常政策停止表示 bounded 观察完成，但候选必要条件未满足。未被消费的共享声明不会制造全局歧义错误。

[候选验证](../../../packages/limina/src/core/build-graph/declaration-context-validation.ts)解析暂存 declaration/output 配置，检查实际引用闭包、声明输入映射（包括没有 outputDts 的输入）、委派请求、Mode、目标和 callback redirect，并与独立归属上下文观察比较。映射合法性由引用闭包决定，不由消费者已加载声明集合决定。只比较该候选实际加载声明的委派请求；本消费者自己的消费决策仍必须加载。自身 ambient 的完整 Inventory 证明不要求 Resolver callback redirect；已解析和完整 unresolved 的 module/type 请求仍需选定上下文，unavailable 观察不能签发准入凭据。多个可达 owner 仅在合格映射能证明显式选择、且每个委派 occurrence 与独立 owner 观察一致时允许。引用环仍拒绝。嵌套声明请求继续参与比较，跨越未归属输入和已独立映射的声明边界。直接消费的显式选择不能掩盖父声明归属环境中不同的嵌套解析。原始有效环境会保留；配置地址不必相同，但解析结果、Mode 与输入权限必须一致。声明上下文选择与声明类型检查策略分离：外部选定与本地 provider 均保留用户配置的 `skipLibCheck`、`skipDefaultLibCheck` 和 `noCheck` 选项，这些选项既不取消跨项目委派资格，也不削弱引用映射和委派请求一致性验证。如需更严格的声明质量治理，应通过独立的显式检查承担，而非反过来决定编译依赖准入。框架自身声明根分析保持可用，新跨项目委派受资格门槛约束。Native tsc 与 Vue 分别提供合格候选 Adapter；未资格化 Checker 和命令覆盖不可用。版本/API 能力缺失不能回退消费者默认 options。 自定义 Vue 插件保留本地分析，但在任意插件输入来源取得资格前，跨项目声明委派返回 unavailable；vue-tsc 构建成功不能替代输入来源证明。

[引用映射重建](../../../packages/limina/src/core/declaration-governance/native-reference-map.ts)按暂存引用的顺序遍历，每个项目只访问一次，并使用编译器 Host 的文件键。TypeScript 5.9.3、6.0.2 和 6.0.3 对重叠输入采用最后一次访问的登记结果。[生成顺序](../../../packages/limina/src/core/build-graph/reference-order.ts)将指向已选声明提供者的直接引用排在其他直接引用之后，每组按路径排序。完整可达映射仍须指向已选归属。TypeScript 5.4–5.8 要求每个相关输入在可达项目中只有一处登记。TypeScript 5.9.0–5.9.2 省略声明关联，只能证明实现映射。本地声明根可以使用自身上下文。Vue 要求工具链匹配，实现映射仍使用实际编译器观察。

符合资格的 Native 重放使用锁定请求清单核对暂存解析。其他情况下，候选验证观察生成配置下的消费方，并将选定声明的请求与独立、锁定的提供者证据比较。该比较无需再为提供者创建生成 Program。版本或映射资格不足、无法提供所需证明时，仍阻止准入。[执行准入](../../../packages/limina/src/typecheck/admission/declaration-contexts.ts)将回执绑定到实际 Checker 入口、工具链、构建命令参数与被执行的配置。

B 的项目检查与 A 的模块解析重定向是两个承诺。A 保留自己的 TypeChecker 选项。增量构建可以复用此前检查；候选 receipt 证明配置/解析绑定，不表示本轮 Checker 已重新检查成功。Generated-graph、full-analysis-cache 和 execution-admission 回归分别保护这些边界。

Native 和 Vue 候选观察使用各自实际 Compiler/Host 的 `toPath` key 关联已加载声明与请求证据。委派遍历、文件／目标比较指纹和直接请求的 redirect 义务，对每份独立观察使用相同策略；receipt 保留原始路径拼写与有效环境。在大小写不敏感的 Host 上，消费者加载的 `API.d.ts` 与提供者列出的 `api.d.ts` 可以一致，包括目录拼写不同的嵌套请求。不同 key 即使绑定同一个 inode，仍是不同目标。这也会消除点路径段，但不合并 realpath 别名。加载、Coverage、选定上下文、Mode、输入权限与实际 reference-map 保护仍独立成立。[generated-graph 回归](../../../packages/limina/src/__tests__/generated-graph.spec.ts)覆盖 Native/Vue 拼写保留、嵌套目标不一致及路径规范化后缺少 redirect 的拒绝；文件系统大小写折叠用例仅在大小写不敏感的 Host 上运行。每次建图执行本轮 Candidate 比较。

迁移比较独立保留未解析依赖观察。即使 Compiler 已判定当前编译关系，源请求仍未解析时，也不能据此删除用户显式引用。迁移从当前依赖证据推导这些观察，并把比较标为不完整，同时保留编译义务证明。
