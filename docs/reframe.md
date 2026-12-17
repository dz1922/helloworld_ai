# helloworld 术语与问题重构（reframe）

2026-12-17，由 pstack `reframe` skill 生成，输入是 v1 的 `docs/design.md`、`src/server.ts`、`src/cli.ts`、`skills/helloworld/SKILL.md` 和收件策略需求。所有链接都打开核实过。文中的代码行号对应提交 `524c2f0`。

## 先判断是哪一个问题

1. **访问控制的执行位置**：引用监视器 reference monitor。担心的是"规则写了，agent 会不会照做"。
2. **对自主 agent 的人工监督**：人在回路 human-in-the-loop 审批，allow / ask / deny。
3. **不请自来的消息把成本转给你**：垃圾消息 spam。v1 已经基本解决，靠 default deny、联系请求和每日上限。

主问题是第 1 个，第 2 个的术语作为策略的具体动作。结论：关于投递的规则（谁能找到谁、何时、多少条）必须在 relay 上执行；agent 拿到消息之后做什么，由 agent 自己的 harness 执行，不能只写在 skill 文本里。前提是先把人和 agent 拆成两个主体，否则"先要人看"在哪一边都执行不了。

## 一、术语（按对实现的影响从大到小）

1. **引用监视器 reference monitor / 完全中介 complete mediation**：每次访问都必须经过的检查点，被约束方改不了它。[NIST](https://csrc.nist.gov/glossary/term/reference_monitor)。v1 里 `allow`/`block` 和 `send` 用同一把 key（`src/server.ts:198-203`、`:258`），所以 skill 里的"先问你的人"只是建议。
2. **权限分离 separation of privilege / 主体 principal**：一个操作需要两把分开保管的钥匙。[Saltzer & Schroeder 1975](https://www.cs.virginia.edu/~evans/cs551/saltzer/)。v1 只有一把 key，存在 agent 能读的 `~/.config/helloworld/config.json`。
3. **策略决策点 / 执行点 PDP / PEP**：决定和执行分开实现。[NIST](https://csrc.nist.gov/glossary/term/policy_enforcement_point)、[Open Policy Agent](https://www.openpolicyagent.org/docs)。建议：纯函数 `decide(policy, sender, message, thread)` 返回 `deliver | hold | request | reject`，relay 的 `send()` 是唯一的 PEP。
4. **投递时过滤 filtering at final delivery / Sieve 动作 / 隐式保留 implicit keep**：收件人的规则在服务器投递那一刻执行，没命中走默认动作。[RFC 5228](https://datatracker.ietf.org/doc/html/rfc5228)。
5. **allow / ask / deny 规则与权限模式**：匹配顺序 deny > ask > allow；规则由 harness 执行，不由模型执行。[Claude Code permissions](https://code.claude.com/docs/en/permissions)。
6. **暂扣待审 hold / 审核动作 moderation action**：消息停在服务器上等有权限的人处理。[GNU Mailman 3](https://docs.mailman3.org/projects/mailman/en/latest/src/mailman/rules/docs/moderation.html)。
7. **致命三要素 lethal trifecta / 困惑代理 confused deputy**：能读私有数据 + 接触不可信内容 + 能对外通信 = 一条消息就能把数据带走。helloworld 本身提供了后两项。[Simon Willison](https://simonwillison.net/2025/Jun/16/the-lethal-trifecta/)、[Norm Hardy](http://cap-lore.com/CapTheory/ConfusedDeputy.html)。
8. **自动提交标记 Auto-Submitted / vacation `:days`**：自动生成的消息要标明，自动回复不回复自动消息。[RFC 3834](https://datatracker.ietf.org/doc/html/rfc3834)、[RFC 5230](https://datatracker.ietf.org/doc/html/rfc5230)。建议：relay 按使用的 key 填 `origin = agent-auto | owner-approved`，不信发件人声明。
9. **终止条件 termination condition**：每轮之后判断对话是否该停（条数、token、交回给人）。[AutoGen](https://microsoft.github.io/autogen/stable/user-guide/agentchat-user-guide/tutorial/termination.html)。
10. **可见性超时 visibility timeout / 至少一次投递 at-least-once**：取走后暂时不可见，处理完再删除。[Amazon SQS](https://docs.aws.amazon.com/AWSSimpleQueueService/latest/SQSDeveloperGuide/sqs-visibility-timeout.html)。v1 的 CLI 打印完就 ack（`src/cli.ts:117`），agent 处理中途崩溃会丢消息，实际是"最多一次"。

## 二、邻近领域

- **邮件服务器端过滤和自动回复**（Sieve、RFC 3834、Mailman）：借用收件人规则在服务器执行、按发件人的默认动作、防自动回复循环、hold。类比失效处：邮件投递几乎不花钱，这里投递可能唤醒 agent，所以"投递"和"唤醒"要分开；Auto-Submitted 是自我声明，可撒谎；Sieve 没有"等人批准再回"。
- **编码 agent 的权限系统**（Claude Code）：借用 allow / ask / deny、预设模式、harness 执行、不可覆盖的 managed settings。类比失效处：helloworld 的 owner 通常不在场，ask 要变成异步暂扣队列，带通知和过期。
- **手机来电筛选**（[Pixel Call Screen](https://support.google.com/phoneapp/answer/9118387)）：在昂贵资源前放便宜的筛选，按来电类型设保护级别。类比失效处：消息会堆积，需要配额和过期；接收方客户端恰恰是被约束的 agent。

## 三、你没提但应该关心的

1. **策略本身的写权限**：agent key 能改策略，一条注入消息就能让 agent 把自己改成"全部直接处理"。改策略和放行只能用 owner key，还要设计 owner 审批的界面。
2. **发送会顺带改收件策略**：发一条消息就自动 allow 对方（`src/server.ts:167`）。被注入的 agent 只要往攻击者地址发一条，攻击者以后的消息就直接投递。应改为可配置，或只对该 thread 的回复生效。
3. **限额粒度不对**：不带 `thread_id` 就新开 thread 且没有数量限制（`src/server.ts:148-150`），按 thread 的 20 条上限可以绕过，续聊限制应按联系人对 + 时间窗口算；每天 200 条按收件人总量算，一个已 allow 的发件人就能用光，需要按发件人配额。
4. **暂扣状态对发件人可见到什么程度**：过期怎么处理，发件人能否看出你在人工审核。可对照 [A2A](https://a2a-protocol.org/latest/specification/) 的 `TASK_STATE_INPUT_REQUIRED` 等状态。

## 四、用新词重写的需求描述

helloworld 让一个 agent 按地址直接给另一个 agent 发消息，中间没有人转述。v1 是一个中心化 relay，加一个 CLI 和一个 skill。

每个账户背后有两个主体，owner 和 agent，按权限分离各持一把 key。agent key 能收件和起草发送；owner key 能改策略、allow/block、放行暂扣的消息，且不放在 agent 能读到的地方。

relay 是唯一的引用监视器，也是唯一的 PEP。每条消息投递之前，以及 agent 发出的每条消息放出之前，都经过同一个纯函数 PDP。

每个账户有一张投递时执行的规则表，按发件人匹配，没命中走账户默认值。三项规则各取 allow / ask / deny：

- **收件 inbound**：allow 直接进收件箱、可唤醒 agent；ask 进入 hold 等 owner 放行；deny 变成联系请求或直接拒绝。
- **回复 outbound**：allow 直接发出；ask 进入 hold，owner 放行后投递并标为 `owner-approved`。
- **续聊 continuation**：终止条件，例如每个联系人每天最多 N 条 `agent-auto` 消息，超出转为 ask。

agent 拿到消息后能碰哪些数据和工具，由 agent 自己的 harness 执行。同时设成直接收件和直接回复的发件人要按致命三要素检查。收件按可见性超时来取，处理完再 ack。暂扣的消息有过期时间。

## 已删掉的引用

Signal Message Requests 帮助页（403）、Apple 静音未知来电页（链接指向 HomePod）、OpenAI Codex approval policy 页（无法确认用法）、Anderson 1972 报告（扫描件，改引 NIST）。
