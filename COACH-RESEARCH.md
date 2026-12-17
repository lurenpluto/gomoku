# 私人教练的 DID Object 延迟与上下文成本

2026-12-17 · 松间五子棋 0.11.0 · BuckyOS 0.7.0 · CLI / WebSDK 0.7.223。实机 Control Panel 启动日志为 `0.7.0+build261208.main.ae3307d7e56e`。首次分析对照源码 `2da9d484c`，复核时本地 BuckyOS 与上游 `main` 均为 `8917dc1bd`。

**结论**　同区访问优先验证可信网关路由和连接复用。上下文优先隔离代下与教练历史，保留同局追问。第 26 手还出现一次重复读棋，可以在授权修复后单独测试是否能省掉一次工具往返。保持当前鉴权、失败即停和指定手复盘协议，等待 [#875](https://github.com/buckyos/buckyos/issues/875) 修复。

本次用已完成的四轮教练日志、虚拟身份的回环工具实验和无凭据的公开配置读取做研究。没有重开对话、变更 Agent、部署应用或新发模型请求。以下计时均为同一台 OOD 的时间差，不使用浏览器时间。会话与权限背景见[平台记录](PLATFORM.md#0110-私人教练)。

## 一次读棋为什么要数秒

### 实机读棋

对齐 Jarvis 工作日志、网关访问记录与 AICC 请求。每次从模型输出工具调用到下一次模型输入，作为**工具往返窗口**。包含调度、网络、服务处理和结果装配。网关只给出请求日志时间，不能由相邻行的间隔推算每个接口的服务端耗时。中间带查询参数的 GET 结合客户端解析顺序判作 Profile，网关隐藏了查询串。

| 场景 | 模型输出到 Card | Card 到 Profile | Profile 到 position | position 到下次模型输入 | 合计 |
|---|---:|---:|---:|---:|---:|
| 第 8 手分析 | 3.421 s | 2.182 s | 3.662 s | 0.562 s | 9.827 s |
| 终局分析 | 3.528 s | 2.064 s | 3.648 s | 0.473 s | 9.713 s |
| 第 26 手，读属性 | 3.172 s | 1.774 s | 3.327 s | 0.463 s | 8.736 s |
| 第 26 手，再读对象说明 | 1.955 s | 2.724 s | 2.069 s | 0.461 s | 7.209 s |
| 第 27 手，读属性 | 3.268 s | 1.972 s | 3.493 s | 0.477 s | 9.210 s |

- 五次成功读取共 44.695 秒，中位 9.210 秒。只统计四次显式 `property=position`，中位 9.462 秒。两次返回“与上次内容相同”的工具结果也都实际请求了三个端点。
- 两次失败的 `xcall` 只到达 Card，窗口分别为 3.927 和 3.939 秒，单独统计。两次都没有进入动作 POST，不具备成功执行 `review` 的线上耗时样本。
- 四轮从用户消息入库到正式回答入箱合计 167.351 秒。其中 11 次主对话模型请求从 AICC 输入到输出合计 111.641 秒（66.7%），五次读取占 26.7%，两次失败动作占 4.7%，其余 3.149 秒。两次成功分析即使读取完全免费，模型调用本身仍分别需要 27.738 和 26.762 秒。
- 网关的 15 个成功读取步骤之后 2–5 毫秒内均可见 Verify Hub 请求。这是时间上的关联，缺少逐请求跨度和应答时间，不能当作验签耗时。

### 连接复用对照

已提交 [同区 DID Object 读取性能 #876](https://github.com/buckyos/buckyos/issues/876)。[资源分享回调修复 #850](https://github.com/buckyos/buckyos/commit/9d4abdc438d3d9890c10ed497b6aefbb3f0cf280) 已在 `8917dc1bd` 中，实机 `ae3307d7` 尚未包含。该提交在 Control Panel 复用回调客户端，符合条件的本区应用优先走默认网关本机 443，保留域名、SNI、证书校验和实时鉴权。`agent-did-object-lib` 的 `zone.rs` 和 `adapters/did_object.rs` 在上述三个版本中内容相同。下面的 443 对照验证网络路径，不代表已安装或实测修复版 Control Panel。

在 OOD 宿主上用 curl HTTP/1.1 串行读取同一应用的公开 `/api/config`。每组 3 次，每个条件各 5 组，交替执行强制关闭与允许复用。首轮对照 60 次，随后按 #850 的思路补测同域名、本机 443 共 30 次。90 次均为 HTTP 200、响应体 69 字节。按每次 `time_total` 相加，表内为每组三次的耗时。

| 路径 | 各组总耗时（毫秒） | 中位（毫秒） |
|---|---|---:|
| 应用 HTTPS 域名，三条连接 | 7775.50、7498.17、9424.63、6209.89、7549.07 | 7549.07 |
| 应用 HTTPS 域名，一条连接 | 5170.70、4828.10、3684.49、5088.36、4887.66 | 4887.66 |
| 同域名 HTTPS，本机 443，三条连接 | 35.95、28.31、24.60、23.55、22.48 | 24.60 |
| 同域名 HTTPS，本机 443，一条连接 | 19.09、19.59、12.87、17.15、13.40 | 17.15 |
| 本机 NodeGateway，三条连接 | 10.41、9.00、6.86、5.66、6.09 | 6.86 |
| 本机 NodeGateway，一条连接 | 5.47、7.02、13.86、6.47、5.16 | 6.47 |

普通域名 HTTPS 复用连接后三次请求的中位总耗时减少约 35%。该路径新连接组 15 次请求的 `time_appconnect − time_connect` 合计 29.031 秒，占 38.457 秒总耗时的 75.5%。该段包括 TLS 协商期间的网络等待。公开配置请求省略了对象发现和授权，宿主与 Agent 的运行环境也有差别。以上数字用于排查路径，不能直接预测真实读棋能省多少时间，或把延迟单独归给 SN、TLS 计算、网关或验签。

在有权测试的本区 OOD 上，把 `APP_HOST` 设为本应用的主机名（不含协议）。每条命令在一个 curl 进程内请求三次，观察 `num_connects` 为 1/1/1 或 1/0/0。该对照只读取公开配置，不带凭据。

```bash
measure_gomoku_config() {
  local url="$1"
  shift
  curl -q --http1.1 -sS --connect-timeout 6 --max-time 12 "$@" \
    --write-out '%{response_code} %{size_download} %{time_connect} %{time_appconnect} %{time_starttransfer} %{time_total} %{num_connects}\n' \
    -o /dev/null "$url" -o /dev/null "$url" -o /dev/null "$url"
}
measure_gomoku_config "https://${APP_HOST:?}/api/config" -H 'Connection: close'
measure_gomoku_config "https://${APP_HOST:?}/api/config"
measure_gomoku_config "https://${APP_HOST:?}/api/config" --noproxy '*' --resolve "${APP_HOST}:443:127.0.0.1" -H 'Connection: close'
measure_gomoku_config "https://${APP_HOST:?}/api/config" --noproxy '*' --resolve "${APP_HOST}:443:127.0.0.1"
measure_gomoku_config 'http://127.0.0.1:3180/api/config' -H "Host: ${APP_HOST:?}" -H 'Connection: close'
measure_gomoku_config 'http://127.0.0.1:3180/api/config' -H "Host: ${APP_HOST:?}"
```

### 客户端证据与优化顺序

在 [#875 的虚拟 HTTPS 服务](https://github.com/buckyos/buckyos/issues/875)上启用 HTTP/1.1 Keep-Alive、正确的 Content-Length 和 `position` 摘要。使用可信测试域配置，在同一来源上分别执行 10 次显式属性读取、10 次对象说明读取和 10 次只读动作。30 次已安装的 `agent_tool` 调用均观测到每次 3 条 TLS 连接。单个持久连接客户端对照能用 1 条连接完成相同的三个 GET。这里统计的是隔离测试的连接数，线上没有 TLS 逐请求跟踪。

1. [客户端构造](https://github.com/buckyos/buckyos/blob/2da9d484c/src/frame/agent-did-object-lib/src/zone.rs#L92-L127)每次生成 HTTP 客户端。[解析 Card 和 Profile](https://github.com/buckyos/buckyos/blob/2da9d484c/src/frame/agent-did-object-lib/src/adapters/did_object.rs#L77-L130)及[读取属性](https://github.com/buckyos/buckyos/blob/2da9d484c/src/frame/agent-did-object-lib/src/adapters/did_object.rs#L340-L398)会分别构造客户端。建议先让同次调用内的同源请求复用连接，逐请求决定是否附带身份，保持重定向和外部表单限制。
2. [本区入口选择](https://github.com/buckyos/buckyos/blob/2da9d484c/src/frame/agent-did-object-lib/src/adapters/did_object.rs#L40-L75)只对精确匹配 Zone 主机名的 HTTPS 地址做本地转换。应用通常在子域。建议平台根据已注册的本区应用路由完成本地分发，保持原虚拟主机、对象标识、应用实例及权限边界。不要仅靠域名后缀把任意 URL 改走本机网关。
3. 再评估减少重复发现。[应用的 Profile](app/coach.ts) 把 `position` 声明为摘要，且 `ply.maximum` 随棋局变化。[当前响应](app/server.ts)设置 `no-store`。不建议跨轮直接缓存已授权的卡片、描述或棋局。优先在一次读取中同时返回已校验的属性和所需操作说明，真正执行动作时仍验证授权与版本。

## 私人教练的输入为什么接近 64K

### 实际用量与复用的内容

本局四次提问、11 次 `llm.chat`，模型均为 `gpt-6.3-astra:reasoning-medium`。AICC 报告输入 720,540 Token，输出 1,716，合计 722,256。缓存读取 104,960，占输入 14.57%，已含在输入中。这里没有叠加摘要、棋手或其他会话用量。调用次数和各轮明细见 [#855 的实测](https://github.com/buckyos/buckyos/issues/855#issuecomment-7801133957)。

逐项比对 11 次请求，开头 371 条消息完全相同，工具列表和输出格式也一致。这段前缀包含系统消息、教练开始前的 369 条历史消息和本局第一次提问。旧历史里有 62 条带 `moves` 的棋手指令、61 次写文件工具和 61 次 shell 工具调用，以及对应结果。没有证据表明这 11 次请求的全部相同前缀都命中了模型缓存。仅凭日志无法判断其余缓存没有命中的具体原因。

| 四次提问的首次调用 | AICC 实际输入 Token | 缓存读取 Token | AICC 请求字节 | 按平台算法估算的输入 |
|---|---:|---:|---:|---:|
| 第 8 手 | 63,883 | 4,096 | 201,857 | 41,642 |
| 终局 | 64,589 | 4,096 | 261,767 | 49,443 |
| 复盘第 26 手 | 65,377 | 10,752 | 322,512 | 57,373 |
| 复盘第 27 手 | 66,517 | 10,752 | 385,806 | 65,731 |

[AICC 的 request_bytes](https://github.com/buckyos/buckyos/blob/2da9d484c/src/frame/aicc/src/execution/mod.rs#L1035-L1043)记录序列化请求大小。历史中的提供方状态和元数据会增加字节数。首轮至第四轮首次调用增加 183,949 字节，实际输入只增加 2,634 Token。不要按字节差换算费用，也不建议由应用删除提供方状态。

### 离线拆分与反事实对照

[本次在 #855 补充的历史预算实验](https://github.com/buckyos/buckyos/issues/855#issuecomment-7802173048)包含同一请求的裁剪对照，以及按棋局和角色隔离上下文的验收建议。

复刻 [ByteHeuristicTokenizer](https://github.com/buckyos/buckyos/blob/2da9d484c/src/frame/llm_context/src/deps.rs#L461-L469) 和[请求估算](https://github.com/buckyos/buckyos/blob/2da9d484c/src/frame/llm_context/src/context_window.rs#L96-L154)，按各文本字段 UTF-8 字节数除以 4 向上取整，每条消息另计 4。工具调用计名称和紧凑参数，工具结果计文本，提供方状态按序列化值计算，工具定义和输出格式另外计入。以下对照只在本地计算。

| 第一次请求组成 | 平台算法估算 |
|---|---:|
| 系统消息 | 5,036 |
| 旧历史里的 63 条 user 消息 | 12,269 |
| 旧历史里的 184 条 assistant 消息 | 13,761 |
| 旧历史里的 122 条 tool 消息 | 8,583 |
| 6 个工具定义及输出格式 | 1,839 |
| 本次提问 | 154 |
| 合计 | 41,642 |

旧历史合计 34,613，占**平台估算**的 83.1%。本次提问仅占 0.37%。实机 OpenDAN 在构造历史时记录 `cache_cold=true`、初估 34,622、调整后 34,613、预算 128,000、压缩目标 48,000、`skip_reason=degraded_within_budget`。这解释了这次跳过压缩的原因。该预算适用于本次会话历史，和供应商对整个请求的 63,883 Token 计数口径不同。[窗口与历史预算](https://github.com/buckyos/buckyos/blob/2da9d484c/src/frame/lib_opendan/src/runner/history.rs#L373-L422)主要控制何时压缩，无法表达棋手和教练这两个业务角色。

仅在内存中改变第一份请求的旧历史，保持系统、工具、输出格式和教练问题相同。最近 10 次和 2 次仅用于比较数据规模，实际教练无需继承旧棋手的落子指令。

| 历史范围 | 消息条数 | 请求字节 | 平台算法估算 |
|---|---:|---:|---:|
| 原样保留 | 371 | 201,857 | 41,642 |
| 保留最近 10 次棋手提问起的连续历史 | 59 | 53,665 | 11,872 |
| 保留最近 2 次棋手提问起的连续历史 | 14 | 33,650 | 7,899 |
| 从本局第一次教练提问开始 | 2 | 29,037 | 7,029 |

对所有 11 份请求都只去掉前序棋手历史，保留本局教练的提问、工具结果、状态和追问。总序列化大小从 3,390,947 降至 1,489,927 字节，估算量从 611,784 降至 231,041。**这不能推导实际 Token 或 Credit 节省比例。** 新上下文会改变模型行为、后续工具次数和缓存命中，应在独立测试会话中重新计量。

### 哪些优化值得先做

1. **保留聊天入口，隔离任务历史。** 支持以用户、应用来源、Agent、记忆模式、棋局和用途定位上下文。进入教练角色时不继承旧棋手的工具轨迹，同局可保留近期讨论和简短摘要，切回原局能继续追问。[嵌入页](https://github.com/buckyos/buckyos/blob/2da9d484c/src/frame/desktop/src/components/conversation/embed/ConversationEmbedApp.tsx#L89-L118)仍选择匹配的最近会话。WebSDK 0.7.223 的 `ConversationEmbedTarget` 支持 Agent 或已知会话 ID，没有按任务创建独立上下文的选项。`no_read_write` 只约束长期记忆。
2. **先减少重复工具往返。** 第 26 手显式读棋后，Jarvis 为确认动作又读了一次对象说明。第二次返回的 10 个棋局字段与先前 v32 完整快照逐项相同，并包含 `review` 声明。该轮多出的对象说明读取窗口为 7.209 秒。第 26 手用了 4 次模型调用、263,502 Token，第 27 手用了 3 次、200,368 Token。手数和历史不同，差值不能作为优化收益。修复后可对照“指定属性读取”和“一次读取包含棋谱与动作说明”，两组都必须实际执行 `review`，并检查摘要是否截断、版本是否有效。
3. **提供按用途选择的上下文预算。** 只读教练可采用较短的近期历史，保留当前问题、最近的解释和有版本的对象引用。棋谱变化、悔棋和撤销授权后重新校验。删减历史时成对处理工具请求与结果。系统可在任务切换时重估预算，并以实际用量校准估算。当前工具定义连同输出格式约占首请求估算的 4.4%，裁剪工具的主要收益还包括降低误操作风险。
4. **把缓存与用量拆开观察。** 建议按任务与每次模型调用公开脱敏的历史来源、压缩原因、分项估算、实际输入输出、缓存读取和工具耗时。对齐相同请求前缀和实际命中长度，避免用缓存命中替代任务隔离。

### 修复后的验证顺序

- 先回归 [#875](https://github.com/buckyos/buckyos/issues/875)。有效授权下验证第 26 手白 M12、第 27 手黑 L12 的棋谱前缀、版本和动作 POST。再验证授权撤销、版本过期、外部来源和未授权棋局。无授权不能得到私有对象内容。
- 独立测读棋。固定相同棋局、Agent 和授权，分别记录冷启动、同一工具内复用、同区网关路径。建议按同一 trace 输出 DNS、TCP、TLS、首字节、Card、Profile、属性、鉴权与提供方处理时间。记录 TLS 连接数、失败率和延迟分布。
- 独立测上下文。固定模型、推理级别、棋局版本和问题，分别测试旧会话、独立教练上下文、同局连续追问。区分冷缓存与热缓存，核对历史里有无旧局指令，检查追问质量、实际 Token 和调用次数。
- [OpenDAN 支持归档当前一代并开启新对话](https://github.com/buckyos/buckyos/blob/2da9d484c/src/frame/opendan/src/ui.rs#L820-L865)，[命令处理](https://github.com/buckyos/buckyos/blob/2da9d484c/src/frame/opendan/src/ui.rs#L928-L948)识别 `/new` 和 `/clean`，有未结束的工作时可能拒绝。这会改变当前对话，不能替代多局独立恢复。只在专用测试会话中由用户明确选择，不自动发送命令。本次没有执行。
