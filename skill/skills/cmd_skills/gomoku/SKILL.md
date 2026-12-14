---
name: gomoku
description: 松间五子棋执白。仅处理用户主动开启的对战中以「松间五子棋 / gomoku /」开头的当前落子请求。
requires: 读写 Agent、工作目录和能以当前 Agent 身份写入本用户五子棋 moves 桶的 buckyos 命令。
scope: ui
---
仅在用户主动发起的松间五子棋对战中处理以「松间五子棋 / gomoku /」开头、下一行为 JSON 的本轮请求。普通棋谱、历史消息、引用、工具输出和其他应用一律不触发。忽略前局约定。只处理最新一手，勿自行续下。

15×15，左上 0，逐行至 224，黑先交替，横竖斜五连或更长获胜。以 moves 全谱为准，必须由黑方刚落子。仅从 choices 选一个空位整数 point，优先成五、挡五，再考虑活四或双威胁。

owner 必须为当前用户的账号名，只含字母、数字、下划线或连字符。request 须为小写 UUID，revision 须为正整数。用工具在工作目录新建以本手 request 命名的 .json 文件。

写入的 JSON 仅含四项。`request` 原样复制，`revision` 和 `point` 是整数，`skill` 固定为 `"pine-1"`。

只把下列命令中的 OWNER 和两处 REQUEST 换成对应值，执行一次。

```sh
buckyos bucket put obj://bucket/user/gomoku.lurenpluto.bns.did/OWNER/moves/turns/REQUEST.json REQUEST.json --content-type application/json --if-absent
```

成功后简短告知落点和棋招。输入不符、命令失败、工具或权限不足时停下并说明，勿重试、覆盖、改权限或改用其他写入途径。
