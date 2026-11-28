# 可插拔 Idle Review 实验（Issue #751）

这是基于 `0.5.56 / 4e24b3f18bcec1172b6c932dc91681bd74b45f58` 的本地 fork 实验，不是官方已承诺的 API。Issue 已提交；维护者确认范围前不向上游提交 PR。

## 扩展边界

选中的 Strategy 可以声明 `workflows: ['idle-review']` 与 `idleReviewPolicy`：

- `persona`：自定义维护指令。
- `outputSchema`：DSH 支持的结构化结果 schema，必须有字符串 `summary`、`action`。
- `targets`：Source type 以及允许请求的 route/action ID；同类型实例歧义时拒绝执行。

没有声明 policy 时保留原来的 Runtime/Documents Reviewer。声明只表达所需操作，不授予权限。Host 将目标与固定 View、实际实例、自动参与设置、全局写开关、工具可用性以及无需额外授权的 ActionOffer 取交集，并限制到精确 offer/route ID。委派与静默执行均使用相同限制，嵌套 `run_code` 不能绕过。

仍由官方 Lifecycle 负责空闲计时、准入、限频、取消、任务生命周期和租约释放。没有第二个定时器，也没有供插件任意执行代码的回调。

## 来源和结果

Host 通过模型参数之外的 `context.review` 传入父会话最近已完成轮次的有限直接用户文本，包含原始 sessionId、turn、事件 seq/time。不包含系统消息、隐藏推理或工具正文；它不是永久历史存档或团队共享许可。业务 Source 必须再执行归属、分享、内容和存储权限校验。

自定义 Reviewer 的成功必须由真实 Source receipt 支持。候选是 `candidate`，不是已发布事实；混合个人提交和团队候选不能报成全部 committed。结果输出失败时保留已发生写入的 partial receipt，不声称回滚。

## 个人/团队集成

同级独立的 personal-team-memory 项目启用 `nativeReview: true`，关闭旧 `distillation.enabled`，选择 `personal-team` 主 Strategy。原 V2 和运行中的 profile 未修改。

此实验只自动处理带明确个人/团队记忆标记的直接用户陈述。团队记录先成为候选，审核发布另有权限。无标记轨迹学习、原始历史读取工具、批量历史蒸馏、Skills 改造和第三方 Source 自动备份均未实现。

SDK 导出 `experimentalIdleReviewPolicyVersion = 1` 供消费插件检测；同版本号的官方包不含此能力。升级或回滚必须以实际特性标识为准，不能只检查 semver。

## 验证入口

- `tests/review-policy.spec.ts`：声明校验、精确操作限制、歧义拒绝。
- `tests/review-policy-receipts.spec.ts`：候选 receipt 和模型虚报拒绝。
- `tests/review-evidence.spec.ts`、`tests/composable-memory.spec.ts`：完成轮次和脱离模型输入的上下文。
- `tests/custom-review-host.spec.ts`：真实 DSH Host + 同级个人/团队 Source + HTTP 服务；包括委派、静默和真正空闲触发。该集成测试需要同级消费项目，不是独立上游测试 fixture。

集成测试使用合成 LLM，不等价于生产 GUI、真实模型抽取质量或多人公网部署验收。环境中的既有 Windows 测试限制另见交付记录。
