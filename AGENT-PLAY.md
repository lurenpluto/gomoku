# Jarvis 对战与好友挑战

2026-12-16（北京时间） · 松间五子棋 0.11.0 · BuckyOS 0.7.0 · CLI / SDK 0.7.223

0.5.0 已接入同一 Zone 内的「我的 Agent」。棋盘用系统会话把局面发给选定的 Agent，让它用系统自带的 `buckyos bucket put` 提交一个落点。五子棋服务负责验证和落盘。原「人机对战」继续直接调用 AICC。**已在 OOD 核对真实 Jarvis 的 29 次回传，含一局完整的 28 手白棋。** [实测口径与结果](PLATFORM.md#050-jarvis-对战)

一手的成功标准是黑棋落下后，选定的 Jarvis 自己选点并提交，白棋恰好落一次，刷新后棋谱相同。**收到聊天回复、回合变成空闲、有人写入同名文件，都不足以判定成功。**

## DID Object 与私人教练

按照 [#855 中的建议](https://github.com/buckyos/buckyos/issues/855#issuecomment-7729002070)，一盘棋对应一个对象。**对象负责告诉 Jarvis 正在看哪盘棋、局面有多新、允许做什么。对话系统另行决定这些消息会进入哪段聊天。** 下列两个实验使用本机系统工具或源码和模拟数据，未把对象接口部署到 OOD，未调用模型。0.10.1 的对战仍用原有回传方式。

### 0.11.0 只读教练

[教练面板](app/web/coach.js)和[只读服务](app/coach.ts)已经接入五子棋。下方独立实验中的 `play` 仅存在于测试服务。安装包中，教练只有 `position` 属性和 `review` 只读动作。原有 Agent 对战继续走桶回传。无需改变 v7 棋局数据、服务端点、桶或安装权限。

| 入口 | 权限与行为 |
|---|---|
| `GET /api/rooms/<id>/coach` | [安装用户认证](app/platform.ts)和棋局席位校验后，返回本局有效授权、有效期及访问计数。授权以服务进程内存为准。 |
| `POST /api/rooms/<id>/coach` | 同一用户入口。授权时用 `op=grant`、`revision` 和 `agentId`，服务端复核自有就绪 Agent 和代下占用。提问时用 `op=ask`、授权 ID、版本、问题类型及可选手数生成提示。撤销时用 `op=revoke` 和原授权 ID，避免旧标签撤销新授权。 |
| `GET /objects/rooms/<id>` 及 `?type=profile` | 只接受所选 Agent 的 Bearer 会话，先验证才返回卡片和能力说明。卡片使用应用 DID 加 `:rooms:<id>`，访问地址由应用名和本区域名生成，不采信请求中的 Host。 |
| `GET …/props/position` | 当前版本、规则、棋谱、末手坐标、轮次、结果、认输标记和连线。不含玩家身份、邀请、落子请求、对话或模型输出。 |
| `POST …/methods/review` | 只接受 `review`，参数为当前 `revision` 和整数 `ply`。从权威棋谱截取前 0 至当前总手数的记录，旧版本返回 409。前缀不包含随后的胜负及连线。 |

玩家入口只接受面向当前五子棋实例的用户会话。对象入口另行校验所选 Agent 的完整应用实例、账号、主体类别和有效期，再由 Verify Hub 按服务端确定的 Agent 实例验签。OpenDAN 的应用主体须属于安装账号，Agent 主体须匹配所选 DID 或安装账号，均要求相同的实例绑定。未携带 Bearer、用户身份、外区身份、受限身份和分享会话均不能读取。验签和读取请求体后重新核对授权，防止撤销中的请求继续读棋。**授权覆盖这个 Agent 实例在有效期内的请求，无法区分其不同聊天或工作会话。** 已授权的 Agent 在其他会话里也可能读取这一盘。

教练使用 `ConversationEmbed` 的 Agent 目标和 `no_read_write`，不自动清理原对话。面板根据连接时的状态标明会话复用情况。提问只发地址、短局号、版本、问题和需要的手数，不附带棋谱或访问凭据。页面不读取聊天正文。收到嵌入框状态不能证明消息已送达，收到对象请求也不能证明具体的模型调用。授权、刷新、重连和换局均不会自动请求分析。

运行 `./gomoku coach-probe` 复现[桌面与移动端测试](tests/coach-play.mjs)，运行 `./gomoku test` 复现[单局权限与版本测试](tests/coach_test.ts)。实机状态和排查入口见[平台记录](PLATFORM.md#0110-私人教练)。

### 独立实验中的棋局对象

在项目目录运行 `./gomoku did-probe`。本机使用 Node 24、BuckyOS 分发的 WebSDK 和 `agent_tool`。[实验服务](tests/did-object.mjs)只监听回环地址，用内存棋局和临时身份模拟服务端权限，复用游戏的落子、候选和回合校验。客户端实际读取对象卡片、能力描述和属性，并调用动作。

| 使用者 | 实际验证 | 适用场景 |
|---|---|---|
| 只读教练 | `read` 发现 `position`，读到局号、版本、完整棋谱、轮次和结果。不能读另一盘棋，看不到落子请求，也不能直接调用 `play`。 | 提问时给出对象地址、预期版本和问题，让 Jarvis 从服务端获取局面，减少手工传棋谱和重复说明。 |
| 只读教练 | `xcall review(revision, ply)` 得到当前棋谱的前若干手，终局后仍可读。版本不符时拒绝。 | 比较某手前后的局面。分析由 Jarvis 完成，实验没有保存悔棋前的历史分支。 |
| 获准代下的棋手 | 仅在待落子时提供 `request`、`choices` 和 `play(revision, request, point)`。成功返回局号、新版本和落点。 | 可用一次结构化回执代替创建文件、上传桶和等待读回。回执能证明棋局已更新，无法证明聊天已处理完毕。 |

两盘棋的版本相同，混用请求也会被拒绝。另测了非法点位、重复提交、悔棋、同版本重发和提前结束。这些检查由五子棋服务负责。实验允许一个模拟身份操作两盘，线上仍保留同一棋手同时只下一局的限制。若两个对象都授权给同一个棋手，选错对象并拿到它的有效请求仍有风险，授权范围应限定到当前棋局和动作。

本机 `agent_tool read` 摘要可见动作名、描述和 `effect`，未展开完整入参定义及 `x-buckyos:risk`。实验把必填参数也写进描述。标准工具调用不依赖 Gomoku Skill，实际 Jarvis 能否仅凭描述正确调用仍需实测。内置 `ui_core` 要求对 `read_only` 以外的动作先询问用户。声明事件也不能保证会自动唤醒 Jarvis。本轮没有测自动应战、推理质量、耗时或 Token。

### 会话选择

先运行 `./gomoku check` 准备应用 SDK，再执行 `node tests/did-session.mjs`。默认读取相邻仓库的 `../buckyos/src/frame/desktop`，也可把 Desktop 目录作为第一个参数传入，需该目录已有 TypeScript 和 Zod。[实验](tests/did-session.mjs)使用真实嵌入 SDK 和 Desktop 会话选择代码，窗口、应用列表和消息后端在内存中模拟。

| 操作 | 结果 |
|---|---|
| 同一应用、Jarvis 和 `no_read_write`，先发棋局 A 的对象地址，再重新嵌入发送 B，最后指定先前的 ID 回到 A | 三次都是 `session-1`，只创建一条会话，创建时标题为空。对象地址作为消息内容出现时，系统已经选定了会话。 |
| 在 Agent 目标中分别加入 `objectUrl`、`conversationKey`、`forceNew` 或 `title` | 全部返回 `invalid_params`，消息没有送出。 |
| 预置同来源、同 Agent、同记忆模式的两条会话 | 默认选最近的，显式指定各自的 `sessionId` 都能恢复。私人会话返回 `denied`，不存在的 ID 返回 `not_found`。 |
| 切换到 `normal` 再切回 `no_read_write` | 新建一条符合记忆模式的会话，切回时复用原会话。此选项控制长期记忆读写，不能清空当前聊天历史。 |

[五子棋](app/web/agent.js)已按局号在标签页缓存 `sessionId`。如果两局在首次进入时得到相同的 ID，按局缓存也会指向同一段历史。[Desktop](https://github.com/buckyos/buckyos/blob/2da9d484c/src/frame/desktop/src/components/conversation/embed/ConversationEmbedApp.tsx#L75-L138) 先根据应用来源、Agent 和记忆模式选会话，只有找不到匹配项才在首条消息时创建。OpenDAN 的 `/new` 和 `/clean` 会轮换当前对话的上下文，游戏不应自动发送这些命令。

[MessageHub 的会话对象](https://github.com/buckyos/buckyos/blob/2da9d484c/src/frame/msg_center/src/obj_provider.rs#L131-L200)提供会话状态和消息，[OpenDAN 的会话对象](https://github.com/buckyos/buckyos/blob/2da9d484c/src/frame/opendan/src/obj_provider.rs#L74-L99)提供运行状态、报告和工作日志。读取仍受权限控制。两者都没有给嵌入应用提供按棋局新建会话的动作，也无需让游戏读取用户私聊。

建议保留 [#855](https://github.com/buckyos/buckyos/issues/855) 的业务会话诉求。以应用、用户、Agent、用途和稳定棋局 ID 创建或恢复会话，标题用于显示。棋局版本只用于校验局面。验收时 A、B 对应不同的会话，回到 A 仍能找到原来的 A，刷新或重试不重复创建。同一局的「教练」和「代下」也应允许分开。

### 上机前的两个条件

1. **能定位棋局。** SDK 拒绝未注册的 `obj://gomoku/rooms/…`。完整应用 ID 形式 `obj://gomoku.example.bns.did/rooms/<id>` 对应 `/kapi/gomoku.example.bns.did/obj/rooms/<id>`。在 233 上匿名请求当前已部署应用的对应路径，测试局号全零，返回 503。该节点的五子棋只在应用路由表中，`/kapi` 按服务路由，0.10.1 也还没有对象服务。下一步优先验证本区应用 HTTPS 域名下的 `/objects/rooms/<id>`。本轮只在回环服务验证了两类地址。
2. **能验证受托的 Agent。** [现有玩家入口](app/platform.ts)校验应用目标和用户身份。即使模拟验签成功，Agent 身份也返回 401。需单独核对真实 Agent 的身份、令牌受众和资源授权。限定指定棋局、动作、有效期，可撤销。不要把玩家令牌放进 URL。在两个回环端口间实测，[Agent 工具](https://github.com/buckyos/buckyos/blob/2da9d484c/src/frame/agent-did-object-lib/src/zone.rs#L92-L127)未向另一来源发送本区凭据，WebSDK 的 `DIDObjectClient` 会发送回调提供的测试凭据，调用方应固定可信目标。跨 Zone 需另外验证委托。

首轮真实验收建议从主人主动发起的只读复盘开始。仅授权一个已结束的棋局，要求 Jarvis 报出局号、版本、总手数和指定手的坐标，再核对另一局不可读、撤销后原局不可读。换局后故意追问上一局，核实能否按新对象重新取数。通过后再评估单手确认落子和事件订阅。常规自动选点继续使用 AICC 或 xLLM。

## 0.9.0 双端应战

A 发普通好友邀请并执黑，B 接受后决定自己下或派自己的 Agent 执白。原棋局归 A 管理。B 的浏览器同时打开两个来源的五子棋，分别使用该局分享会话和自己的安装账号。操作见[应战步骤](README.md#接受邀请后用自己的-agent-应战090-实验)。

| 阶段 | 实现和约束 |
|---|---|
| 连接 | [两页协作](app/web/away.js)从白棋页打开 B 的应用，URL 片段携带原来源、局号、随机配对值。限定目标来源、窗口、协议、配对值和棋局。配对信息仅在各自的标签页临时保留，用于刷新和登录返回。此值不授予任何服务端权限。 |
| 选择 | 原局只向白棋本人返回自己的 `myDid` 用于预填地址。B 的本区页面显示来源和棋谱，显式同意后向自己 Zone 的 `POST /api/rooms` 提交 `opponent: "away"`、`origin`、`board`、完整回合的 `history` 和本区棋手、规则、发送限额。同一棋手或同一原局不能同时开启两盘应战。 |
| 导入 | [同步校验](app/away.ts)按落子规则重放已完成的回合，拒绝重复、越界和终局，不生成虚假的 Agent 记录。只有原局新黑棋能触发下一次回传。 |
| 同步 | 原棋盘发送数字棋谱、原版本、悔棋上限和结束状态。本区页面向本区 `POST /api/rooms/:id/sync` 传来源、原局号、版本和棋谱。只有该实例主人能操作自己的应战局。服务按已知前缀追加黑棋或回退，拒绝旧版本、伪造白棋及指令文本。原局版本与本地棋局版本分别校验。 |
| 选点 | 本区服务生成请求与候选点，用本区账号确定落子桶。沿用会话空闲检查、Skill、写入者校验、重发、额度和迟到结果处理。本区页面没有手动落子或本地代下按钮。 |
| 提交 | 仅把白棋点位和对应原版本回给受邀页。受邀页核对自己仍执白且该轮未过期，再以自己的分享会话提交 `move`。原局正常校验席位、轮次、版本、空位和胜负。可选的 `assisted: true` 是白方自报的展示信息。 |
| 离线与恢复 | 原页面或应战页失联时不会凭历史棋谱继续下整局。重新连接后核对原局进度，已领取的手不重复发送。可停止应战，回原棋盘手动接管。主动退出页面与强制关闭浏览器的效果可能不同，必要时在本区「我的对局」结束遗留的应战。 |

原局的计时包括跨页同步开销。应战页的本地时钟仅反映该页所在实例，接手前不补造每手用时。应战页导出的 `agent.responding.game` 对应原棋盘日志的短编号 `game`，`imported` 是授权前已完成的回合数，`agent.sends` 是应战方的领取次数和上限。导出不含对话、配对值、域名、棋谱、DID 或登录令牌。

## 0.8.2 普通对战与手册共用会话

标准安装下，[请求生成和落点校验](app/agent.ts)对完整消息、精简消息和实验棋谱统一使用 `松间五子棋 / gomoku /` 前缀。第二行 JSON 的 `owner` 从房主的落子桶取得，必须与棋局房主一致。在房主发起的「邀请好友挑战我的 Agent」中，白棋写入房主的桶。0.9.0 双端应战时，好友本区的应战实例使用好友自己的桶。新版页面不再沿用旧版的精简消息记录，下一次普通请求会带完整约定。已领取的手不会自动重发。

普通请求和手动重发允许三项结果，或另含手册约定标记的四项结果。实验模式每手首次请求继续严格校验标记，只有这类回传计入手册匹配数。写入者、请求号、棋局版本和候选点检查保持不变。

## 0.8.0 好友挑战实验

B 是 Jarvis 的主人，A 是受邀好友。B 的 OOD 持有唯一棋局，A 使用定向分享会话。B 的页面仍负责发送棋谱。入口和操作步骤见[我的 Agent](README.md#我的-agent)。

| 环节 | 约束 |
|---|---|
| 创建 | B 用 `POST /api/rooms`，传 `opponent: "challenge"`、`did`、`agentId` 和 `sendLimit`，沿用 `waitMs`、`undoLimit` 和 `skill`。拒绝无目标的挑战。等待中的邀请占用同一棋手，签发失败或撤销后释放。 |
| 入座 | [回调](app/platform.ts)绑定分享 ID，核对请求密钥和目标 DID。A 完成 `prepare` 和 `commit` 才能落黑棋。后续请求同时核对来访 DID 和该局分享 ID。 |
| 棋局 | [席位规则](app/game.ts)分别给 B 和 A 返回 `me: "host"` 和 `me: "black"`。B 只能结束，A 可以提交落子、悔棋、认输、结束。白棋由服务内的 Agent 席位提交，禁止本地代下。 |
| 发送 | [服务端](app/server.ts)根据数字棋谱生成固定请求。只有 B 能在 `/agent` 领取、重试和追加。每次首次领取或重试先落盘计次，再返回棋谱。两页同时领取只有一页拿到内容。重发更换请求号，原请求失效。 |
| 恢复 | 已领取请求从桶继续核对。未领取请求等 B 的页面回到该局。悔棋和停局使之前的回传失效。上限用完后 `extend` 需带当前请求号、版本和原上限 `previousLimit`，一次增加 10。追加本身不返回棋谱，未领取的手等会话空闲后领取。 |
| 观察 | `challenge.phase` 为 `idle`、`queued`、`thinking` 或 `paused`。它描述应用已知的投递进度，无法证明模型正在推理。长轮询按 `revision` 和 `challenge.sequence` 观察同一手的变化。A 的列表、快照和推送省略 `agent`，不返回私有回传详情。 |

会话由系统管理，可能复用 B 和该 Agent 之前的应用对话。A 的游戏输入不会用作聊天文本。B 的授权只限制本游戏自动领取和重发的数量，不限制对话框里的手工消息和 Agent 内部调用。好友仍需信任房主 OOD 的裁判结果。双 Zone 实测项目见[平台验证记录](PLATFORM.md#好友的-jarvis-对战预研)。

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

## 0.5.0 每手的执行顺序

1. [棋盘](app/web/game.js) 打开「我的 Agent」时才请求 `GET /api/rooms/agents`。[服务端](app/server.ts) 创建棋局前再核对一次。安装账号执黑，就绪的自有读写 Agent 执白。每个 Agent 同时只下一局。受邀用户不能查看该局、领取发送权或提交白棋。
2. 黑棋由 [规则模块](app/game.ts) 落盘，同时保存待处理的白棋请求。包括必胜、必挡在内的每一手白棋都交给 Agent。候选来自 [shortlist](app/tactics.ts)，至多 8 个。0.7.1 起候选也经过[连续冲四攻防筛选](README.md#本地战术)。没有用户明确操作就不会由本地棋手代下。
3. [对话面板](app/web/agent.js) 连接 Zone 根域的系统页，显式指定 Agent 的 DID 和 `no_read_write`。在当前标签页按棋局缓存会话 ID。会话就绪且空闲时，页面向 `POST /api/rooms/:id/agent` 提交 `op: "claim"`、请求号和棋局版本。服务端保存领取时间，只有第一次领取返回待发消息。此时开始计算本手等待上限。两个标签同时打开也只会有一个拿到消息。此处的领取时间无法证明系统已经接收消息。
4. [请求构造](app/agent.ts) 只使用固定指令、数字棋谱、候选点、随机请求号、版本与目标路径。Agent 在自己的工作目录生成 `<request>.json`，执行一次条件写入。文件名和对象键只使用服务端生成的 UUID。不给 Agent 发送登录令牌、分享密钥、用户输入的棋手昵称或对话。
5. [服务端监听](app/agent-watch.ts) 在领取后马上查键，订阅 `/bucket/<bucketId>`，并每 2 秒补查。键不存在时继续等，身份不符、内容无效、权限拒绝、缺桶或连续三次读取故障时暂停。先核对存储端给出的 `created_by` 为 `用户|完整 AgentId`，校验当前绑定，限制为 1 至 1024 字节，再按版本读回并核对对象标识。只接受准确的请求号、版本和候选整数落点。最终仍由 `play` 检查轮次、空位和胜负。写入者可确认账号与棋手，无法独立证明某一次模型推理的内容。
6. 服务重启保留原请求和时限。手动 `retry` 会换请求号，`local` 只代下一手，认输、悔棋或提前结束都会终止等待。上述操作都会让旧结果失效。等待终止后 Agent 可能仍在执行。重发前请先确认系统对话状态。
7. `agent.turns` 随导出的诊断 JSON 提供整局白棋结果。`elapsedMs` 从本手黑棋提交后创建请求算到接受白棋，含等待会话、暂停和重试时间。`deliveryMs` 从最后一次领取算起，包含工具调用和查桶耗时。来源为 `agent` 或 `local`，`via` 区分 `kevent`、`poll`、`takeover`。只有会话状态进入浏览器事件记录，具体文字和工具展示留在系统界面。模型和 Token 无法归属到某一手时显示未知。

[应用声明](dapp_meta/app.json) 的 `service_config_tips` 包含以下字段。打包回读会省略默认的 `scope: "user"`。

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

[构建脚本](prepare.mjs) 收集服务端 `node.mjs` 和浏览器 `app-frame.mjs` 的依赖。静态路由只提供浏览器入口及其依赖，CSP 的 `frame-src` 限制为当前 Zone 主机。服务端 SDK 不从该路由发布。

## 0.5.0 实测后调研

### 为什么左栏和右栏内容不同

MessageHub 左栏以联系人为单位。Desktop 的 `src/frame/desktop/src/shared/messagehub/projection.ts` 先用 `last_record` 生成每个会话的摘要，再在 `toEntity` 里按 `lastActiveAt` 选择最新会话。`EntityList.tsx` 显示它的预览。右栏以会话为单位，`app/messagehub/MessageHubView.tsx` 的 `handleSelectEntity` 进入默认会话，消息读取器只读当前选中的会话。最近发言的会话可以和它不同。

本次普通私聊和游戏在消息中心各有自己的会话，Jarvis 的两条 OpenDAN 路由也不同。五子棋会话标有 `ui.source` 和 `memory_mode=no_read_write`。两条会话的注册标题都为空，可能都显示成「私聊」。在 Jarvis 对话顶部点头像左边的三横线，按活动时间找对应会话，默认会话有标记。应用预览可考虑加上来源和直达链接，让用户能直接定位消息且不改变默认会话。

游戏内不同棋局还会共用聊天。SDK 0.7.223 的 `ConversationEmbedTarget` 只接受 Agent 或已有会话两个目标。新棋局没有缓存的会话 ID 时，`ConversationEmbedApp.tsx` 按应用、Agent 和记忆模式选最近的活跃会话。首次创建时标题传空串。应用目前不能通过该接口指定「每局新建」或设置标题。清掉游戏页缓存也可能回到旧聊天。归档全部匹配会话后再开新局，按源码应会新建，尚未实测。不要在应用会话里发 `/new` 来分局，MessageHub 只在符合条件的自建会话里拦截它。

### 开局规则能保留多久

`no_read_write` 限制长期记忆读写。当前会话依然会带上前文。本次新一局开局的请求快照里，逐条按 user 角色核对，上一局 28 条游戏指令完整可见。相隔约 8 小时，首条仍在。所有实测请求都含完整规则，不能据此认定只声明一次的遵循率。

- `src/frame/lib_opendan/src/runner/{live,history,mod}.rs` 中，常规 UI 会话在预算内复用上一轮消息；空闲超过默认 1 小时后可从工作日志重建，较老的工具结果会缩短。对话历史按预算压缩，没有固定的「到第几手遗忘」规则。默认 UI 历史触发上限为约 128,000 个估算 Token，目标上限为 48,000，实际还受模型窗口、前缀和会话配置影响。
- `src/frame/agent_tool/src/llm_compress.rs` 的 `choose_head` 在符合条件且开头不超过目标预算 25% 时，尽量保留首条有效用户请求。复用会话时，下一盘的开局指令已经处于历史中间，不能靠这条策略保证保留。模型能看到旧指令也可能执行偏离。

### 只发变化部分的离线对照

取首局 28 条真实游戏消息，以 Unicode 字符数计，不含系统提示、运行环境说明、工具输出和回复。简写样例用 6 字符局号，首条合并规则、回传命令模板和第一手数据，后续标明局号、白方与任务，JSON 无多余空格。以下只在本地改写文本，未发给模型。

| 消息格式 | 28 条共计 | 相对 0.5.0 减少 |
|---|---:|---:|
| 每次发完整说明、命令、棋谱与候选 | 18,755 | — |
| 开局说明一次，后续仍发完整命令与棋谱 | 13,448 | 28.3% |
| 开局说明一次，后续保留完整数字棋谱、候选、请求号和版本 | 6,563 | 65.0% |
| 同上，每 8 次请求再发一次说明 | 7,691 | 59.0% |
| 开局说明一次，后续棋谱只给最新黑子，仍给候选、请求号和版本 | 3,993 | 78.7% |

### 0.5.1 采用第三种格式

[指令生成](app/agent.ts) 将规则与第一手合并发送，说明每次把命令里对象路径和本地文件名中的 UUID 同时换成本手请求号。精简消息有两行，第一行含 8 字符局号、手数和执白选点请求，第二行含 `moves`、`choices`、`request` 和 `revision`。每手以最新完整棋谱为准，服务端继续校验写入者、请求号、版本和候选。短局号仅用于区分对话中的棋局，不参与鉴权。

[对话面板](app/web/agent.js) 在当前标签页按棋局保存最近发送的会话 ID、棋局版本和尝试次数。系统页首次发消息后才返回会话 ID 的情况也会补记。仅在会话相同且版本连续时，领取本手才附上 `previousAttempt`，不会把会话 ID 交给棋局服务。[服务端](app/server.ts) 确认上一手确由 Agent 交回、尝试次数匹配且本手是首次发送，才返回精简消息。0.5.0 的进行中棋局没有这条记录时自动补全一次，不迁移棋局或改变桶对象结构。

同标签页刷新能恢复已知进度。更换会话、主动重新连接对话、本地代下后或前文无法确认，下一手带完整约定。手动「补全规则重发」始终附上完整规则和新请求号对应的实际命令。失败或超时不自动重发。诊断事件只增加 `promptMode` 和 `promptChars`，发送事件表示页面已调用嵌入组件，送达与执行仍以实际回传为准。

首局实测棋谱的离线回放与后续 OOD 对照方法见 [0.5.1 平台记录](PLATFORM.md#051-精简-jarvis-对战消息)。上表是早期文本草案，实际实现沿用更详细的命令替换说明及手数标记。

### 0.5.2 悔棋与停局

- 退回黑棋落子前时，棋局版本仍递增，白方结果只保留棋盘上已有的手数。本手未完成时会停止监听并清除待处理请求。系统聊天中的旧消息仍保留，已发出的任务可能继续执行。
- 重下的第一手用新请求号，发送完整规则、命令和当前棋谱。之后满足连续条件时再精简。手数取自棋谱长度，回传时原样复制 `revision`，不能用手数推算版本。
- 提前结束后可和同一棋手另开新局。旧请求回传不改变任何新局。系统会话仍可能复用。

### 0.5.3 棋盘更新和会话完成

1. [落点监听](app/agent-watch.ts) 收到有效对象后立即提交白棋，玩家可以开始下一手。写对象是一次工具操作，Jarvis 还可能继续处理工具结果，生成最终的 `reply`。对话的同步和显示也会花时间。
2. BuckyOS Desktop 的 `ConversationSurface.tsx` 根据前台任务状态给出回合状态，`ConversationEmbedApp.tsx` 经 `host.turn` 发送给应用。[对话面板](app/web/agent.js) 在会话就绪并收到 `idle` 后才自动领取下一手。玩家提前落黑棋时，新棋谱在等待期间留在棋局服务里。等待会计入 `elapsedMs`，领取时才开始计算发送后的等待上限。
3. 浏览器收到新白棋时若会话为 `running`，会显示可继续落子的提示。随后收到 `idle` 时记录 `move_to_idle` 事件，`moveRevision` 指向这手白棋，`durationMs` 用浏览器单调时钟测量。若玩家已落下一手黑棋，事件本身的 `revision` 会更大。中断、切换会话或离局会丢弃未完成的测量。前台任务空闲不能证明文字已渲染，也不能据此估算模型用时。没有读取对话正文。
4. [应用内换局](app/web/game.js) 先向棋局服务请求同一棋手的新局，成功后切换地址、棋钟和日志。如该 Agent 已在别的标签页开局，沿用服务端的恢复规则。新局可复用同一棋手已就绪的对话框，重置上次发送记录，首手带完整规则。上一局尚在处理时，新局的第一手黑棋同样等收到空闲信号才发送。返回列表时释放对话框和监听。

### 0.6.0 Gomoku Skill

可在创建新局时选「Gomoku Skill · 实验」。固定规则由独立的 UI 手册提供，每手首次只发局面和请求参数。主动重发仍走完整规则。五子棋服务校验执棋者、落点、棋局版本、对象身份和手册标记。详见[第三阶段操作和验证](GOMOKU-SKILL.md)及[实测数据与反馈](PLATFORM.md)。

## 还需要 BuckyOS 提供什么

| 优先级 | 建议及验收方式 |
|---|---|
| 高 | 给已授权 App 一个限定 Agent 和用途的结构化请求接口。应用传入请求号、截止时间和结果格式，可查状态、取唯一终值、请求取消。断线重试相同请求只执行一次，不要求读聊天或工作日志。 |
| 高 | 让用户能授权一个会话或一种动作。统一验证 MessageHub、OpenDAN 和普通 App 的权限边界，提供只列自有可用 Agent 的轻量 SDK，标明是否支持工具、结构化返回及可写范围。 |
| 中 | 嵌入会话支持按应用业务 ID 新建或恢复，返回发送确认和关联 ID。用同一 Agent 开两盘棋能独立恢复，用户仍可管理对话。 |
| 中 | 提供按请求归集的模型、耗时、用量、子任务及最终取消结果。允许只读 Agent 返回单次结构化结果，减少临时存储和命令授权的需要。 |

## 已验证和下一轮上机验收

运行 `./gomoku agent-probe` 可复现以下检查。使用已安装的工具、Chromium 和本地回环网络，无需登录。

- [嵌入测试](tests/agent-embed.mjs) 在两个模拟 HTTPS 来源间使用真实的 `ConversationEmbed` 和 `ConversationEmbedHost`，验证指定棋手、记忆参数、握手前排队和发送。状态回调只得到标识与状态。
- [浏览器整局](tests/agent-play.mjs) 使用 [模拟系统页、Agent 与网关](tests/agent-bucket.mjs)。模拟棋手选第一个候选点，实际调用 CLI 的 `bucket put` 处理函数，AppService 用真实 SDK 按版本读回。回归覆盖重复写入返回 412、漏通知后补读、刷新、会话恢复、WS 与 HTTP、错写拒绝、重发、本地接管、悔棋后恢复完整规则、提前结束、脱敏导出及复用对话框。测试会在桶写入后暂缓聊天回复，分别验证同局和跨局落黑棋都等到空闲且只发送一次。测试没有启动真实 Desktop、SSO、Jarvis 或模型。
- `./gomoku test` 的 [Agent 测试](tests/agent_test.ts) 另覆盖权限、双标签争用、迟到回复、认输、超时和 SQLite 重开。`./gomoku pack` 验证打包后入口与可公开的 SDK 资源。`node scripts/deploy-ood.mjs --check` 核对摘要、权限和桶声明。

真实 OOD 的验收顺序与故障定位见 [平台记录](PLATFORM.md#050-jarvis-对战)。

## 核对入口

本地 BuckyOS 源码为 `2da9d484c`，节点构建标识以 `ae3307d7` 开头。比对了下列关键实现及 SDK 分发文件。源码核对不能替代节点授权和实际推理测试。

- BuckyOS 的 [嵌入文档](https://github.com/buckyos/buckyos/blob/main/sdk/zh_CN/app-conversation-embed.md) 和 `src/frame/desktop/src/components/conversation/embed/ConversationEmbedApp.tsx`、`src/frame/desktop/src/app/messagehub/conversationBackend.ts`。SDK 见 [app-frame.ts](https://github.com/buckyos/buckyos-websdk/blob/main/src/app-frame.ts)。
- 发现与鉴权见 `src/frame/control_panel/src/{agent_mgr,main_agent,sys_auth_backend}.rs`、`src/frame/msg_center/src/{owner_session,msg_center}.rs`、`src/kernel/buckyos-api/src/rbac_config.rs`、`src/kernel/scheduler/src/system_config_agent.rs` 和 [RBAC enforce](https://github.com/buckyos/buckyos-base/blob/main/src/rbac/src/lib.rs)。
- Agent 服务见 `src/frame/opendan/src/{service,ui}.rs`、`src/frame/lib_opendan/src/{bridge/msg,protocol/input,protocol/worklog,runner/outbound,session_context}.rs`、`src/apps/jarvis_agent/agent/behaviors/chat_route.toml`。
- 桶声明与执行见 `src/frame/control_panel/src/app_install_deployer.rs`、`src/kernel/buckyos-api/src/bucket_client.rs`、`src/frame/nfs_server/src/bucket/{spec,mod,rpc,http}.rs`、[写入者与权限](https://github.com/buckyos/cyfs-ndn/blob/main/src/bucket_store/src/access.rs)、[CLI](https://github.com/buckyos/buckyos-websdk/blob/main/cli/modules/bucket.ts) 和 [SDK](https://github.com/buckyos/buckyos-websdk/blob/main/src/bucket_client.ts)。
