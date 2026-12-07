# 对话优先的终端 Claude

部署工具增加可选 `--claude-path <已核实的可执行文件绝对路径>`。提供此参数才启用 managedEnabled 和 hiddenTerminal；无默认猜测路径。默认运行时按 Authenticode 签名者（`CN="Anthropic, PBC"`）和实际执行文件的 FileVersion（不低于 `claudeMinVersion`）校验，Claude 自动更新换哈希不会拒绝启动；额外提供 `--claude-sha256 <64 位小写十六进制>` 时保持严格哈希模式。部署还可用 `--paseo-root` 指定可信 Paseo 安装根，默认 `C:\Program Files\Paseo`，写入 runtime 的 `paseoInstallRoot`。部署仍默认 dry-run，沿用原有备份、回退和 reload 规则。

当前安装基线为 M5-3g（B3g），匹配 Paseo 0.15.2。runtime 的 `claudePath` / `claudeMinVersion` / `claudeArgs` / `paseoInstallRoot` 通过 argv、shell:false 启动；旧 runtime 的 `claudeSha256` 仍按严格哈希兼容。模型缓存清单只从 `paseoInstallRoot` 内的 `resources/app.asar` 读取，在独立子进程求值；读取或结构校验失败回退 vendor。假程序测试可配置 Node 路径与 fake 脚本参数；真实路径由部署方明确提供。provider env 必须指向同一个 runtime、registry、daemon URL 和 Paseo config。隔离 runner 用于独立验收，测试工具不随安装包分发，不用于线上配置。

真实终端在 background 工作区，cwd 保持项目目录。`/show-terminal` 为本对话命令，不送入 Claude；它在项目工作区创建快照刷新式只读查看终端。输入、回车、Esc 均不转发；关闭查看终端不影响真实终端。查看器会用终端输出设置自己的标题，以保持与正式 renameTerminal 设置的名称一致。

effectiveOptions 表示当前进程的 argv；pendingOptions 表示下次启动选项。运行中修改只保存后者，并提示“下次启动生效”。load 重新应用当前 effective 值不会抹掉已有 pending 值。

关闭 Agent 标签会归档：未写入条目取消，已开始的粘贴事务完成回车，忙时一次 Esc，再正常投递 /exit。只有确认子程序退出才关闭终端；10 秒超时保留终端并持久化说明。重新打开先显示说明，人工消息触发重试。

恢复使用当前已确认 Claude UUID 的 --resume。daemon 异常重启若终端仍在则只接管；丢失终端时保持 stopped，下一条人工消息才恢复。自动续做按既有保留字、当前进程 load 后第一条、120 秒三个条件过滤，每会话每进程最多一次，重发放行；传统 terminal-first 也使用同一规则。

Windows 的 --claude-path 接受 .exe；也接受 npm 的 claude.cmd、claude.bat、claude.ps1 或无扩展名 shim，并仅在同包 bin/claude.exe 或 shim 目录的 node_modules/@anthropic-ai/claude-code/bin/claude.exe 查找；找不到即报错，不通过 shell 执行。启动时再解析 realpath，签名校验和 spawn 使用同一 realpath。dry-run 显示最终 claudePath。

要关闭受管模式，使用 deploy.mjs 原有的显式 --settings、--config、--state、--url 参数，加 --managed off；先预览，再 --apply。它关闭 managedEnabled/hiddenTerminal，provider 回到传统路径；不终止正在运行的终端。受管启用时 provider.env 明确配置 TERMINAL_CHAT_LOG_DIR。

启动失败会说明原因；人工消息或 /restart-terminal 核验终端已不存在后重试，有 Claude sessionId 时使用 --resume（只接受 UUID），否则新启。仍有活终端时拒绝重复启动。旧 M4 无绑定对话 load 不新起 Claude；找不到恢复记录时说明原因，用户明确输入 /restart-terminal 才新开无上下文的 Claude。

每对话复用一个只读查看器，画面不变不重绘。归档收尾在独立任务运行；每 tick 至多处理 32 个活跃 intent，归档移出活跃集合；状态不变不写盘。未归档的恢复记录不按天数清理（包括 stopped、start-failed）；已归档记录保留 90 天或最新 500 条，先到为准。launch/archive 回执、intents-done 明细和旧 binding 仍按 7 天清理。bridge 打开及每 10 秒续期的访问记录与清理共用会话锁，30 秒内访问的记录受保护。恢复记录缺失时给出明确说明，只有用户输入 /restart-terminal 才允许新开无上下文的 Claude。

成功查询连续两次找不到 agent、且间隔至少 10 秒时，按归档退出后台终端，完成后才移走 intent；查询异常会清除本次缺失确认。10 秒退出超时保留终端和 intent，沿用可见错误及人工处理流程。

## M5-3f 接管终端

隐藏受管对话可用 /take-over：coordinator 冻结入站与写 worker，结算/作废待处理卡片，安全退出旧 Claude，再经 managed-launcher 在原项目工作区用当前已确认 UUID 和有效参数 --resume 启动可操作终端。bridge 只提交意图；登记与映射双重核验后迁移队列、保留 transcript reader 和去重映射。原文件和 tombstone 保留用于恢复，不把 writing/verifying/unverified 变回 queued。

接管后 /show-terminal 只定位该可操作终端；审批到期返回空响应，菜单命令及 /resume 参数按传统路径转发。可见 Claude 退出后停止投递，只有明确 /restart-terminal 才恢复隐藏；隐藏恢复取消旧隐藏、可见两份队列中尚未写入的消息并提示重发。接管尚未发送 /exit 的失败可以就地恢复；已经发送或结果未知的失败保持冻结并提示重试。未知按键结果不会自动重发。

接管状态文件使用 registry/takeover/ 专用目录，外部副作用回执另存 takeover-effects/。CAS、适配器提交和普通 owner 更新共用 session 管理租约，按键额外持 terminal 写租约。损坏记录和查询失败直接报错，不当作终端不存在。默认卡片/退出/登记期限分别为 10000/10000/30000 毫秒；没有新用户配置项。

隐藏受管路径的 /resume <id> 会提示新建对话或 /take-over，裸 /resume 等交互菜单继续拦截；裸 /review 放行。全局设置命令的保护继续生效。图片拒收按图片数量编号；单个附件清单损坏时跳过该对话并记录原因，继续清理其他对话。归档附件仍随恢复记录保留 90 天或最新 500 条。

M5-3f 追加：四条启动路径共用 launch-spec.mjs，包含 --add-dir 和新 run 的私有 settings。接管改绑使用独立 rebindProjection，沿原 reader 游标补齐可见终端提前输入的内容。effect 回执缺失返回 unknown，明确未 dispatch 的已存回执才可作为 absent。坏审批 JSON 保留原文并提示所属 run 暂停投递；其他 run 继续，显式重启清理前将损坏字节保存在 interaction-corrupt/<run>/。session/cancel 与权限回复走快速通道，可中止待选项等待；已经开始的粘贴仍完成一次 Enter。

## M5-3g 当前会话与目录

可见接管进程内换会话不重启 Claude。新的 SessionStart 必须通过同 terminal/run/agent/ACP/workspace 校验，才更新当前候选；原 takeover.source 留作审计。回选旧 UUID 需要 source=resume，并有同文件增长或候选后的同 run/UUID SessionEnd 佐证。确认后隐藏恢复使用该 UUID；未确认时保留此前会话并持久化一次说明。旧 hook 不能夺回绑定。clear/resume 的 SessionEnd 与进程退出分开判断。

`cwd` 是 run 的启动目录，`hookCwd` 记录最新有效 hook 目录。Bash cd 后仍在启动目录创建查看器、发现项目命令和恢复进程；hookCwd 不作为身份等值条件。旧登记缺 hookCwd 时允许登记 cwd 与权威启动来源不同，其他身份与绝对路径检查保留；极端旧数据无启动来源则保守失败。

显式 `/restart-terminal` 的隐藏恢复在正常退出失败时可以强关源终端，只承诺保留已保存记录，并向对话说明；可见终端退出超时不强关。接管终端可操作，隐藏模式的 `/show-terminal` 查看器只读。取消、断线或 load 后的必要提示按事件 ID 去重，先显示后 ack，不承诺 stdout 与原生历史的跨进程事务。

升级须先运行预览并审阅，再 apply、部署并核对 reload 后版本。当前部署、coordinator 换代、bridge 刷新、SessionEnd 原始 reason 采样和回退的操作说明单独交付，不随安装包分发。M5-3h 需要更换 coordinator，并刷新所有已有受管对话的 bridge；新增字段为可选状态字段，旧 bridge 的 restart 意图可能残留旧关联字段，禁止混用版本。

## M5-3h 恢复启动与重启

归档对话在 load 或普通 refresh 时立即恢复。恢复终端尚未确认就绪时，只有目标 agent、session、run、epoch、provider、恢复来源及 UUID、启动参数全部吻合，而且尚未处理用户 turn 的 restart，才可以复用这次正在进行的启动。请求先保持待完成，真正确认就绪后才显示重启已就绪；失败或不确定时明确报错。恢复启动的 marker 在就绪、失败、不确定、退出或吸收后作废，不等后续普通消息。

已经确认就绪的终端收到 restart 时，始终正常退出再启动。Paseo 的 load 不提供用户操作标识：如果恢复特别快，在同一上层操作的 restart 到达前已就绪，仍会先启动 R2、再退出 R2 并启动 R3。这是已接受的限制；产品不通过等待或延迟就绪来规避它。终端查询失败仅跳过该会话本轮，下轮重试。
