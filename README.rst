QQ Bot Bridge 1.2.0-rc.2
========================

以公开 1.1.0 为基础的 QQ 私聊过渡版。需要 Node.js 24 或更新版本。

启动
----

1. 解包到新目录，用 node bridge.mjs 或 start.bat 启动。默认仅监听 127.0.0.1:17890，返回空列表的托盘探测接口。
2. 将 .env.example 复制为 .env，以本机文件权限限制读取。使用 QQBOTS_JSON 或原单机器人变量设置自有官方 QQ 应用。通过 ALLOWED_OPENIDS 与每个应用的 adminOpenid 联合指定唯一授权操作者。白名单仅一人时可省略 adminOpenid。设 QQ_ENABLED=1 后才连接。更换操作者请使用新的机器人别名，以免接管原有状态。
3. 设置 CODEX_ENABLED=1 后才运行模型。可用 CODEX_CLI_PATH 指定原生 Codex CLI。每个机器人在安装目录的 public-codex/qq/<机器人别名> 下使用专用登录与干净配置，保持第三方 MCP 等外部工具关闭。工作目录固定为 public-workspaces/qq/<机器人别名>。公开桥接启用只读沙箱，禁止审批，关闭 shell 工具、应用、插件及网页搜索。
4. 使用独立的 64 位十六进制 PANEL_TOKEN 打开本机浏览器面板。认证用户名为 bridge，密码为该令牌。Windows 可用 qq-bot-tray.ps1 启动托盘，用 start-panel.ps1 打开面板。

话题、QQ 文本和文件
-------------------

- 保留旧的话题、收件箱模式、直连、清空并直连、停止等入口。保留静态型 commands.json 快捷回复，命令项使用 reply 字段。旧脚本执行入口未开放。
- 当前安装目录保存授权身份及话题线程映射。同一安装目录、同一身份重启后续聊。旧版共用线程缺少可信历史归属，因此不自动迁移。
- QQ_MODELS_JSON 列出模型 ID 与其支持的 efforts。发「选模」，然后分别回复模型编号和档位编号。也可发「选模 1 2」。选单十分钟有效，选定后持久化为新话题路由。
- QQ_APP_SERVER=1 为授权私聊启用本机 stdio app-server。配合 QQ_STREAM=1，assistant delta 在生成中进入 QQ 流式气泡。输出按约 850 毫秒合并，有长度上限，过长或平台拒绝时剩余内容通过普通回复送出。QQ_PROGRESS=1 播报服务已确认开始处理。
- 在 app-server 已确认当前回合后发送「追加 内容」。仅在同一操作者和话题的活动回合中发送 turn/steer，服务确认相同回合 ID 后才报告成功。如果请求超时、拒绝或回合结束，显示未确认。追加不排入后续回合。停用 QQ_APP_SERVER 时使用 CLI exec，不提供同回合追加和实时增量。
- QQ_ATTACHMENTS=1 启用附件。下载限制腾讯资源域、大小及数量。文件回传限授权操作者专属 public-files/<机器人别名>/<身份哈希> 下允许的普通文件，拒绝跨目录、符号链接、硬链接及未知类型。受 QQ 被动回复额度限制，至多回传两件。
- 本机面板可查看和继续授权操作者话题。群聊、跨身份共享、主动推送、广播、任意路径回传及看门狗未开放。QQ 菜单维护工具保留，需由本机操作人显式启用。

Dot 本机派单
-------------

默认关闭。启用时设置 DOT_ENABLED=1、DOT_WORKSPACES（逗号分隔别名）与 DOT_KEYS_JSON（各身份包含独立的 64 位十六进制 token 与 workspaces 别名数组）。Dot 与面板使用不同令牌。工作目录固定为 public-workspaces/dot/<身份>/<工作区别名>，各身份在 public-codex/dot/<身份> 配置独立登录。

POST /api/dot/jobs 接收 workspace、topic、text。GET /api/dot/jobs/<id> 查询，DELETE 请求取消。Bearer 令牌仅用于回环接口。每个身份、工作区及话题组合互斥，Dot 全局最多两单。取消和超时等子进程退出后释放占用。任务及 Dot 线程映射保留在进程内。dot-cli.mjs 提供 submit、status、cancel，使用 DOT_TOKEN 或 DOT_TOKEN_FILE，正文从标准输入读取。生产 Dot CLI 的旧任务接口与参数没有迁移。

用量和余额
----------

- 「查用量」显示话题最近一轮报告的实际输入、缓存输入及输出 token。没有报告时显示缺失。QQ_INPUT_TOKEN_WARNING 可设实际输入提醒阈值。
- node usage-tools.mjs tokens <JSONL文件> <线程ID> 只读取操作人指定的日志，匹配线程后输出观测数据。
- node usage-tools.mjs quota <JSON文件> 读取用户提供的 Codex 额度快照。可选 node quota-live.mjs <原生CLI绝对路径> <已有专用CODEX_HOME绝对路径> 通过官方 account/rateLimits/read 查询受支持的实时额度。桥接不会启动登录或调用重置接口。5 小时和每周的使用比例与重置时间属于额度，缺失时返回 unavailable。
- node usage-tools.mjs balance 用本机环境变量 DEEPSEEK_API_KEY 查询 DeepSeek 官方余额。QQ「查余额」还须设置 QQ_BALANCE=1。未配置、HTTP 失败和数据缺失分别处理。费用估算只用调用者提供的费率，独立于实际余额和观测 token。
- 微信在本地部署已有接入，公开接入安排在后续版本。

离线验收
--------

运行 node --test offline.test.mjs app-server.test.mjs。测试使用本机回环和离线夹具。
