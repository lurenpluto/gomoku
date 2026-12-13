# 第二阶段调研 · 和自己的 Jarvis 下棋

2026-12-14（北京时间） · 松间五子棋 0.4.0 · BuckyOS 0.7.0 · CLI / SDK 0.7.223

**建议先在同一 Zone 做一次真正的白棋回合。** 棋盘右边用系统会话页把局面发给选定的 Agent，让它用系统自带的 `buckyos bucket put` 提交一个落点。五子棋服务只接收这一手的数据，保留判定和落盘权。0.4.0 里的系统 AI 仍然直接调用 AICC。下文的 Agent 对战是待上机验证的设计，运行中的游戏没有增加此模式。

一手的成功标准是黑棋落下后，选定的 Jarvis 自己选点并提交，白棋恰好落一次，刷新后棋谱相同。**收到聊天回复、回合变成空闲、有人写入同名文件，都不足以判定成功。**

## 现有接口能承担哪一步

| 环节 | 代码里的能力 | 对五子棋的影响 |
|---|---|---|
| 找到棋手 | AppService 用 `buckyos.getServiceRpcClient("control-panel").call("agent.list", {})`。返回 `agents`，管理员可能看到多个账号。另有 `user.main_agent.get`。 | 服务端只保留 `owner_user_id` 等于安装账号且 `install.state === "ready"` 的条目。选手展示 `display_name`，通信使用 `agent_did`，服务寻址用完整 `agent_id`。主 Agent 仅做预选。嵌入组件省略 DID 时会选首个就绪的自有 Agent，和用户指定的主 Agent 可能不同。 |
| 发局面 | `buckyos/app-frame` 的 `ConversationEmbed` 嵌入 Zone 根域的 `/embed/conversation`。选择 `{kind:"agent", agentDid, memoryMode:"no_read_write"}`，用 `send({text})` 以用户身份发可见消息。 | 明示本局会逐手发消息、可能消耗 AI 额度。仅限安装账号主动开局。根域未登录时需要在系统页登录。长期记忆关闭后，本次聊天记录和上下文仍保留。 |
| 恢复和展示 | `onState` 提供聊天 `sessionId`，可用 `{kind:"session",sessionId}` 重新打开本 App 创建的会话。`onTurn` 有 `idle/running/interrupted/paused/answer`，`answer` 表示等用户回答。 | 回调只有状态、标识和错误。正文留在系统界面。相同 App、Agent 和记忆模式默认复用最近的活跃聊天，v1 无强制开新会话选项。首版每名 Agent 同时只下一局，每手发完整棋谱。 |
| 直接发私信 | SDK 有 `getMsgCenterClient().postSend/listSession`。消息中心先核对邮箱主体，再检查用户和 App 两方的资源权限。普通 App 默认策略没有个人 `owners/*` 和 `sent/*` 读写授权。私聊桥还会校验 Owner。 | 当前两个分享权限只服务于邀请。未找到给普通 App 声明 `kapi/msg-center` 就能获准读写个人会话的实现。游戏不申请整箱权限，不借用桌面登录凭据。 |
| 直接调 OpenDAN | NodeGateway 按 `agent_id` 路由。服务层对同 Owner 的普通 App 存在允许 `session.post({sid,text})` 的分支和测试。返回 `{index,key}`。 | 需要已有的 OpenDAN `sid`。没有验证第三方 App 能创建独占会话并取得该请求的结构化终值。详见下节。 |
| 单独交付落子 | Jarvis 默认私聊行为 `chat_route` 允许 `bash_core`，运行时能为命令提供身份。CLI 能条件写入对象桶，AppService SDK 能读元数据和指定版本内容。 | 值得先试已有读写权限、能用命令的 Agent。工具是否可用、是否会按指令提交、写入者标识是否符合预期都要上机验证。只读 Agent 不自动提权。 |

### 为什么不直接把已有聊天当成落子接口

- MessageHub 的 `sessionId` 和 OpenDAN 的 `sid` 分属两层。`ui.conversation({peer_did,session_id})` 查询已有绑定及历代会话，可能返回 `current: null`。`sessions.register` 登记已有会话，不能替应用完成 Agent 会话的初始化。
- `session.post` 创建普通文本消息，没有指定命名聊天的 `to_session`。绑定的回信路径与实际路径不一致时，出站逻辑可能报 `route_mismatch`。同样的文本重投会生成新的消息标识。底层 `sessions.post_input` 还需构造版本化输入记录。
- `session.worklog` 可按 `turn_started/input_batch` 中的输入引用追踪处理，指定 `turn` 后才能按该轮理解 `complete`。同一轮可能合并多条输入、调用工具或开启子任务，消息还可能先发占位再编辑。提取最后一段模型文本可能拿错结果，也会读取棋局之外的内容。建议单独验证普通 App 在 OpenDAN 上的授权范围，产品流程不依赖工作日志或会话内部状态。

## 第一版建议

1. **单独的 Agent 棋手。** 在「好友」「系统 AI」旁增加「我的 Agent」。先支持房主执黑、自有 Agent 执白。沿用 `app/ai.ts` 的 `shortlist`、`app/game.ts` 的 `play` 与现有计时和同步。为 Agent 保留独立的服务端身份，禁止邀请访客和浏览器代下白棋。单手验收选非必胜、非必挡的局面。若保留战术直落，单列规则手数。
2. **先记请求再通知。** 黑棋确认后，服务端生成随机 `request`，绑定房间、版本、白方、Agent、候选点、截止时间和状态。对同一版本只允许一条生效的请求。让服务端只授权一个页面发送这一手的请求。传数字棋谱、至多 8 个合法选点、请求号、版本和目标对象路径。路径由服务端生成，不拼入用户聊天或昵称，不传 Cookie、分享密钥或访问令牌。
3. **通过临时桶交付。** 在未来版本的 `dapp_meta/app.json` 的 `service_config_tips` 中加下方声明。桶属于安装用户，临时对象保留一天。让 Agent 在它的工作目录写一份很小的 JSON，然后执行一次条件写入。第一手先用明确的消息说明操作，验证可靠后再考虑把步骤写成可选的五子棋 skill。skill 包只装手册，命令来自系统。
4. **只认服务端验收。** 用 `buckyos.getBucketClient().get(bucketId,key)` 取得 `created_by/version/size/etag`，再用 `fetchObject(bucketId,key,{version})` 读同一版本，核对对象标识并限制大小。先验证来自预期的用户和棋手，再核对请求号、版本、候选点、当前轮次、时限、终局和空位。仅接受固定字段和整数落点。最终仍由 `play` 判定。对象桶的 `created_by` 由存储端按 `用户|Agent 或 App` 生成，不能证明具体哪次模型推理做了决定。若实际身份无法区分选定的棋手，停止自动落子。
5. **避免重复调用。** 用 `/bucket/<bucketId>` 的 kevent 提醒服务端读取，同时定时补读这个键。重连、服务重启先恢复未决请求并查桶。发送结果不明时向用户显示状态，避免自动再发聊天消息。两个标签页、迟到回包和重复事件都只能提交一次。超时或认输后使请求失效，游戏停止等待不代表 Agent 已停止。首版超时默认暂停并允许用户明确选择本地接管。只读、命令不可用或身份校验失败时可退回人工确认，注明来源。
6. **单独统计。** 展示请求到白棋落盘的总耗时、会话状态、回传延迟、拒绝原因和接管次数。聊天和工具展示留在系统面板里。Agent 可能使用多个模型、工具和工作会话，无法取得逐手用量时显示「未知」，不并入 AICC 的直接调用统计。

建议给 `service_config_tips` 增加的字段已用临时包验证过序列化。4 MiB 是实验配额。

```json
{
  "storage_quota_mib": 4,
  "buckets": {
    "moves": {"scope": "user", "kind": "data", "data_policy": "temp", "default_ttl_days": 1}
  }
}
```

例如一手白棋的 `move.json` 可以是 `{"request":"example-1","revision":2,"point":113}`。实际请求号随机生成，位置从 0 开始按行编号。示例命令中的 AppId 和用户名仅作演示。

```sh
buckyos bucket put obj://bucket/user/gomoku.example.bns.did/alice/moves/turns/example-1.json move.json --content-type application/json --if-absent
```

游戏当前只复制 `node.mjs` 及其依赖。接入时要在 `prepare.mjs` 单独处理浏览器用的 `app-frame.mjs` 依赖图，在 `app/server.ts` 只开放所需静态文件，并在 CSP 的 `frame-src` 中精确放行Zone 根域的完整来源（协议、主机和端口）。当前 `default-src 'self'` 会阻止跨源嵌入。游戏服务端的 `respond` 在重启后可能直接本地接管，Agent 需有独立的恢复逻辑。

## 还需要 BuckyOS 提供什么

| 优先级 | 建议及验收方式 |
|---|---|
| 高 | 给已授权 App 一个限定 Agent 和用途的结构化请求接口。应用传入请求号、截止时间和结果格式，可查状态、取唯一终值、请求取消。断线重试相同请求只执行一次，不要求读聊天或工作日志。 |
| 高 | 让用户能授权一个会话或一种动作。统一验证 MessageHub、OpenDAN 和普通 App 的权限边界，提供只列自有可用 Agent 的轻量 SDK，标明是否支持工具、结构化返回及可写范围。 |
| 中 | 嵌入会话支持按应用业务 ID 新建或恢复，返回发送确认和关联 ID。用同一 Agent 开两盘棋能独立恢复，用户仍可管理对话。 |
| 中 | 提供按请求归集的模型、耗时、用量、子任务及最终取消结果。允许只读 Agent 返回单次结构化结果，减少临时存储和命令授权的需要。 |

## 已验证和下一轮上机验收

运行 `./gomoku agent-probe` 复现两项独立的离线检查。使用已安装的 BuckyOS 工具和 ext-core，无需登录。

- [嵌入测试](tests/agent-embed.mjs) 在 Chromium 中用两个模拟 HTTPS 来源、真实 `ConversationEmbed` 和 `ConversationEmbedHost` 验证指定 Agent、记忆参数、握手前排队和发棋谱。状态回调只得到会话标识与运行状态。这里没有运行完整 Desktop、SSO 或模型。
- [回传测试](tests/agent-bucket.mjs) 调用真实 CLI 的 `bucket put` 处理函数，以内存文件模拟 Agent 的选择。真实 AppService SDK 通过模拟网关查询绑定并按版本读取。验证条件写入请求头、模拟 412 的错误映射和棋局拒绝重复版本。测试禁用联网，写入者和权限由测试数据提供。
- 另在临时目录用最小脚本和上述桶声明完成 `pikg doctor/build/pack/info`，回读保留 `moves`、一天 TTL 和配额，默认的 `user` 被省略。没有更改正式安装包。节点检查显示已激活，核心服务可达，仍有端口归属及 scheduler 近期 PID 变化警告。CLI 列表要求确认设备身份，未用设备权限替代游戏身份。

下一轮先测一个读写 Jarvis 的单手，再测只读 Agent、非房主、工具不可用、根域未登录和无可用 Agent。实测要同时确认选手目录、会话来源、桶的实际写入者、条件冲突和事件可达性。单手通过后才跑整局，覆盖切后台、双开、刷新、重启、重复和迟到落子、认输。与系统 AI 对比时用相同局面和候选点，分开记录成功率、耗时中位数与 P95、工具调用次数和可归属的 Token。

## 核对入口

本地 BuckyOS 源码为 `2da9d484c`，节点构建标识以 `ae3307d7` 开头。比对了下列关键实现及 SDK 分发文件。源码核对不能替代节点授权和实际推理测试。

- BuckyOS 的 [嵌入文档](https://github.com/buckyos/buckyos/blob/main/sdk/zh_CN/app-conversation-embed.md) 和 `src/frame/desktop/src/components/conversation/embed/ConversationEmbedApp.tsx`、`src/frame/desktop/src/app/messagehub/conversationBackend.ts`。SDK 见 [app-frame.ts](https://github.com/buckyos/buckyos-websdk/blob/main/src/app-frame.ts)。
- 发现与鉴权见 `src/frame/control_panel/src/{agent_mgr,main_agent,sys_auth_backend}.rs`、`src/frame/msg_center/src/{owner_session,msg_center}.rs`、`src/kernel/buckyos-api/src/rbac_config.rs`、`src/kernel/scheduler/src/system_config_agent.rs` 和 [RBAC enforce](https://github.com/buckyos/buckyos-base/blob/main/src/rbac/src/lib.rs)。
- Agent 服务见 `src/frame/opendan/src/{service,ui}.rs`、`src/frame/lib_opendan/src/{bridge/msg,protocol/input,protocol/worklog,runner/outbound,session_context}.rs`、`src/apps/jarvis_agent/agent/behaviors/chat_route.toml`。
- 桶声明与执行见 `src/frame/control_panel/src/app_install_deployer.rs`、`src/kernel/buckyos-api/src/bucket_client.rs`、`src/frame/nfs_server/src/bucket/{spec,mod,rpc,http}.rs`、[写入者与权限](https://github.com/buckyos/cyfs-ndn/blob/main/src/bucket_store/src/access.rs)、[CLI](https://github.com/buckyos/buckyos-websdk/blob/main/cli/modules/bucket.ts) 和 [SDK](https://github.com/buckyos/buckyos-websdk/blob/main/src/bucket_client.ts)。
