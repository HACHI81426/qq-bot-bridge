QQ Bot Bridge 1.2.0-rc.6
========================

以公开 1.1.0 为基础的 QQ 桥接过渡版，支持独立部署的微信 iLink 适配器。需要 Node.js 24 或更新版本。

启动
----

1. 解包到新目录，用 node bridge.mjs 或 start.bat 启动。默认仅监听 127.0.0.1:17890，返回空列表的托盘探测接口。
2. 将 .env.example 复制为 .env，以本机文件权限限制读取。使用 QQBOTS_JSON 或原单机器人变量设置自有官方 QQ 应用。通过 ALLOWED_OPENIDS 与每个应用的 adminOpenid 联合指定唯一授权操作者。白名单仅一人时可省略 adminOpenid。设 QQ_ENABLED=1 后才连接。多账号的显示名由各项 name 指定，单账号用 QQBOT_NAME。更换操作者请使用新的机器人别名，以免接管原有状态。
3. 设置 CODEX_ENABLED=1 后才运行模型。可用 CODEX_CLI_PATH 指定原生 Codex CLI。每个机器人在安装目录的 public-codex/qq/<机器人别名> 下使用专用登录与干净配置，保持第三方 MCP 等外部工具关闭。工作目录固定为 public-workspaces/qq/<机器人别名>。公开桥接启用只读沙箱，禁止审批，关闭 shell 工具、应用、插件及网页搜索。
4. 使用独立的 64 位十六进制 PANEL_TOKEN 打开本机浏览器面板。认证用户名为 bridge，密码为该令牌。Windows 可用 qq-bot-tray.ps1 启动托盘，用 start-panel.ps1 打开面板。

话题、QQ 文本和文件
-------------------

- 保留旧的话题、收件箱模式、直连、清空并直连、停止等入口。保留静态型 commands.json 快捷回复，命令项使用 reply 字段。旧脚本执行入口未开放。
- 当前安装目录保存授权身份及话题线程映射。同一安装目录、同一身份重启后续聊。旧版共用线程缺少可信历史归属，因此不自动迁移。
- QQ_MODELS_JSON 列出模型 ID 与其支持的 efforts。发「选模」，然后分别回复模型编号和档位编号。也可发「选模 1 2」。选单十分钟有效，选定后持久化为新话题路由。
- QQ_APP_SERVER=1 为授权 QQ 私聊启用本机 stdio app-server。QQ_NARRATION=1 为所有机器人启用精简进度。可在 QQBOTS_JSON 的单项中设 "qqNarration":true 或 false 覆盖全局值。精简档优先于 QQ_STREAM 和 QQ_PROGRESS，在关联原消息的进度泡中展示固定开场和完成的 commentary，最后发普通正文。与 app-server 一起启用时，确认同回合追问后关闭旧泡并以追问消息 ID 开新泡。停用精简档时可用 QQ_STREAM=1 打开实时正文分片，QQ_PROGRESS=1 打开开始提示。默认均关闭。配置修改后重启生效。
- 同一私聊、同一话题执行期间，直接发送普通后续文本即可追加。仍接收上一候选的「追加 内容」写法。服务明确确认原回合后，封闭原流并用追问的消息 ID 开新泡，继续未送达内容。引用字段不用于授权或选择回合。旧流失效会释放，成功追加时可按新引用开流，实时正文档最终用普通消息补已确认前缀之后的内容。
- 回合未就绪或服务器明确拒绝时，普通后续文本会排队在同话题继续。超时或确认 ID 不一致时显示未确认，避免自动重复执行。QQ 网关与发送 API 独立，断开重连会重新 IDENTIFY，进程仍在时保留原模型回合和流进度。没有手机端恢复命令或跨进程续接旧流。停用 QQ_APP_SERVER 时使用 CLI exec。
- QQ_ATTACHMENTS=1 启用附件。下载限制腾讯资源域、大小及数量。文件回传限授权操作者专属 public-files/<机器人别名>/<身份哈希> 下允许的普通文件，拒绝跨目录、符号链接、硬链接及未知类型。受 QQ 被动回复额度限制，至多回传两件。
- 本机面板可查看和继续授权操作者话题。跨身份共享、主动推送、广播、任意路径回传及看门狗未开放。QQ 菜单维护工具保留，需由本机操作人显式启用。

群内 @ 纯文本（默认关闭）
------------------------

1.1.0 在相同的群与私聊网关意图位下接收 GROUP_AT_MESSAGE_CREATE，按发送者名单限制入口，并向 /v2/groups/{group_openid}/messages 被动回复。旧版群聊沿用机器人话题。rc.5 起，群入口独立，只接受该事件的 group_openid、author.member_openid、id 和纯文本 content。两级名单以同一条配置绑定群和成员，接受后用原消息 id 与 msg_seq=1 发纯文本。

启用需要 QQ_ENABLED=1、CODEX_ENABLED=1、QQ_GROUPS_ENABLED=1、QQ_GROUP_SSH（OpenSSH 客户端绝对路径）及 QQ_GROUPS_JSON。示例值::

   [{"bot":"demo","group":"TEST_GROUP","member":"TEST_MEMBER","worker":"group-worker-1","host":"192.0.2.1","port":22}]

每个条目需要独立 worker 别名与独占 IPv4。每个 worker 对应一个独立虚拟机，只能存取这个机器人、群和成员组合的数据。部署者应使用专用系统身份、独立模型登录、受限网络、无宿主共享挂载、无其他 worker 登录能力，关闭 MCP、联网工具和跨账户记忆。可使用有权限控制的专用模型账户。桥接不运行本地群模型，也不以私聊执行器做回退。由管理员认证虚拟机边界，IP 和路径配置本身无法验证虚拟机的实际隔离。

在安装根目录的 group-state/<worker>/ 放专用 SSH 私钥 identity 及从可信渠道核对的 known_hosts。限制目录的本机读取权限，不要复用凭据或 worker。远端账号固定为 qq-group，专用公钥配置 restrict 和强制命令。强制命令应只处理 qq-group-app-server，远端启动示例见操作指南。每个安装目录只启动一个桥接实例。

成员一条持久话题，桥接按 worker 保存会话指针和已受理消息哈希。按群串行处理，单群最多八条在途，其他群独立推进。消息引用字段不选台、不取历史；频道由网关消息自身确定。受理后崩溃或发送失败时不自动重试，超过队列上限的消息忽略。重启同目录可恢复各成员自己的会话和重放记录。worker 的最终回复会公开给该测试群的成员。请使用独立会话输入，群内可见性由 QQ 决定。

群只发送明确标为 final_answer 的文本，限 1400 个 UTF-16 代码单元。命令处理、附件、面板、私聊话题、用量、余额、Dot、流式、steer、主动消息均无群入口。基础部署与真实 QQ 联调须另用独立测试应用进行。本包的验证使用假网关和假 worker，且没有验证真实 SSH 或 worker 隔离部署。

Dot 本机派单
-------------

默认关闭。启用时设置 DOT_ENABLED=1、DOT_WORKSPACES（逗号分隔别名）与 DOT_KEYS_JSON（各身份包含独立的 64 位十六进制 token 与 workspaces 别名数组）。Dot 与面板使用不同令牌。工作目录固定为 public-workspaces/dot/<身份>/<工作区别名>，各身份在 public-codex/dot/<身份> 配置独立登录。

POST /api/dot/jobs 接收 workspace、topic、text 和可选 requestId。GET /api/dot/jobs/<id> 查询，DELETE 请求取消。Bearer 令牌仅用于回环接口。每个身份、工作区及话题组合互斥，Dot 全局最多两单。取消和超时等子进程退出后释放占用。任务、重试键及线程映射在进程内；已完成任务超过保留量时会淘汰，重启后验证旧请求结果需要人工记录。

需要本机候选专用 DOT_TOKEN 或 DOT_TOKEN_FILE。使用以下命令（示例端口 27894，需与候选 PANEL_PORT 一致）::

   node dot-cli.mjs dispatch --port 27894 --project demo --request-id sample-1 --topic demo-topic --message-file task.txt
   node dot-cli.mjs status --port 27894 --id JOB_ID
   node dot-cli.mjs usage --port 27894 --id JOB_ID

省略 --topic 时用 request-id 作为新话题别名。相同身份用同 request-id、工作区、话题及正文重试会返回已保留的任务；改变其中任一任务字段会得到 409。usage 只显示该任务已报告的实际 token，数据未报告时为 unavailable。使用标准输入的 submit 与位置参数 status、usage、cancel 可通过 DOT_BRIDGE_PORT 指定端口。旧 /api/dot/v1 协议、默认生产项目、模型和思考深度覆盖、跨项目访问、线程检索及 steer 仍不可用。

用量和余额
----------

- 「查用量」显示话题最近一轮报告的实际输入、缓存输入及输出 token。没有报告时显示缺失。QQ_INPUT_TOKEN_WARNING 可设实际输入提醒阈值。
- node usage-tools.mjs tokens <JSONL文件> <线程ID> 只读取操作人指定的日志，匹配线程后输出观测数据。
- node usage-tools.mjs quota <JSON文件> 读取用户提供的 Codex 额度快照。可选 node quota-live.mjs <原生CLI绝对路径> <已有专用CODEX_HOME绝对路径> 通过官方 account/rateLimits/read 查询受支持的实时额度。桥接不会启动登录或调用重置接口。5 小时和每周的使用比例与重置时间属于额度，缺失时返回 unavailable。
- node usage-tools.mjs balance 用本机环境变量 DEEPSEEK_API_KEY 查询 DeepSeek 官方余额。QQ「查余额」还须设置 QQ_BALANCE=1。未配置、HTTP 失败和数据缺失分别处理。费用估算只用调用者提供的费率，独立于实际余额和观测 token。

微信 iLink 私聊（默认关闭）
-------------------------

本机 Agent 运行 node weixin.mjs bind <本地别名> "<显示名>"，将生成的二维码只交给此次部署者本人用微信扫码。绑定仅授权扫码者。凭据保存在安装目录的 data/weixin，请用本机权限限制该目录的访问。

本机 Agent 以 public-codex/weixin/<本地别名> 作为专用 CODEX_HOME 完成 Codex 登录，再运行 node weixin.mjs run <本地别名>。可由进程环境变量 CODEX_CLI_PATH 指定原生 CLI。每个小写别名使用独立工作区、模型登录及会话状态，同时只运行一个进程。强制终止后若遗留 active.lock，确认该别名进程退出后再删除锁文件。保持专用配置干净，禁用第三方 MCP。回合使用只读沙箱，关闭审批和 shell 工具。扫码无需 OpenClaw 或 QQ 应用密钥。

支持扫码者私聊文本、入站 PNG/JPEG 和 UTF-8 TXT，按原会话回复文本。无微信群聊、主动推送、附件回传或远端系统命令。保存游标及最近 2048 条已受理消息 ID。已受理消息和发送失败的回复不自动重跑。面板只展示已绑定账号的显示名。真实微信和 Codex 联调由部署者完成。

扫码与消息采用腾讯官方 iLink 协议。二维码在本机使用随包提供的 qrcode-generator 2.0.4（MIT）绘制。

离线验收
--------

运行 node --test offline.test.mjs app-server.test.mjs qq-group.test.mjs weixin.test.mjs。测试使用本机回环和离线夹具。
