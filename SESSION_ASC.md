# 把当前实时会话的接收数据录成一个 ASC

1. 将新版 bridge.zip 解压到新目录，双击 start_recording.bat（等同 start_realtime.bat --local）。在线页面不能启动本机写盘。已有依赖的 Linux 软件测试可运行 python3 bridge/manager.py --demo-only --open-browser，主目录须为本机私有 0700。
2. 本机页面点「总线」连接，在顶栏「录制」区点「开始录制」。默认关闭，独立后台记录当前会话全部通道的 Classic Rx，列表过滤、清空、30 万帧窗口淘汰均不影响文件。
3. 「暂停」只暂停录制，接收仍继续。「继续录制」追加到同一份，原时间轴保留暂停空档。「停止录制」结束本次，后台排空并封存。停止不生成 ASC，也不能继续追加。
4. 保持连接，点「导出 ASC」生成独占的 Receive.asc。显示「已保存」后点「复制路径」。此时才能开始新录制，每次使用新目录。断开后点「文件 → 导入数据」粘贴路径，选「日志通道 → 全部」回放。普通日志整份加载，内存随文件增大。

**不要在导出完成前断开、刷新或退出。** 未导出的临时段只在当前连接内有效，中断或校验失败视为未完成。网页不能指定目录。旧版源码入口 record_session_demo.bat 仍只用终端 START 加确认码和 STOP，终端 STOP 自动导出，不与按钮并用。

5. Windows 在本次输出目录用 PowerShell 执行下列检查。只读本人这次创建的合成文件。对照界面计数、各 intervals 区间每路 end_rx 减 start_rx 的总和、页面导入总数和 1× 自然末帧。另验收重连、停录时保持接收、录制中断开后没有成品。检查新目录的所有者和受保护的 ACL，仅应向当前账户和 SYSTEM 授权。结果不符请停止使用并保留现场。

       $v = Get-Content -Raw -LiteralPath .\verify.json -ErrorAction Stop | ConvertFrom-Json
       $h = (Get-FileHash -LiteralPath .\Receive.asc -Algorithm SHA256 -ErrorAction Stop).Hash
       if (!$h -or $h -ne $v.sha256) { throw "ASC mismatch" }
       Get-Acl -LiteralPath . | Format-List Owner,AreAccessRulesProtected,Access
       $v

## 录到什么

- 单个已授权区间内，按桥接接收计数进入的 Classic CAN Rx 数据帧，通道按连接顺序从 1 编号。时间是桥接会话内秒数，微秒精度，同刻按接纳顺序。保留标准与低值扩展 ID、DLC 0–8 和字节。无日历日期、原始物理接口名、Tx、驱动回显或上游丢失证明。录制期间遇到 RTR、FD、不合法帧、通道故障、接收错误或错误帧增量均拒绝完整发布。支持静默通道，合计无数据则拒绝空导出。
- 接收交接锁内定义开始和结束，快照后直接非阻塞入录制队列，显示淘汰不影响录制。磁盘和校验在后台处理。录制队列 16,384 帧，满时拒绝本次发布，不等磁盘。每批 65,536 帧排序，归并每页 512 帧，上限 4,194,304。临时空间每帧 28 字节，ASC 预算每帧 64 字节，另留 256 MiB 和 1 MiB 余量。其他进程仍可抢占空间，写入或校验失败不产生正常完成提示。
- Windows 固定使用系统 LocalAppData 下的随机 CANoe-Rx- 目录，要求本地固定 NTFS、持久权限、无重解析点，创建时设受保护 ACL 并锁定目录，不接管已有目录。Linux 默认个人主目录须本人所有且 0700。仅 Linux 可通过终端 --private-parent 指定主目录或隔离容器 /workspace 下直接子目录，须本人所有、0700、无链接、不在仓库或静态站目录内、无可被他人写入的祖先。录制目录不要放到其他服务的共享区。
- STATUS.txt 写在接纳帧之前。缺 Receive.asc、缺 verify.json 或摘要不符都不算完成。不要导入 .part。最后发布独占目标，发布瞬间的进程中断或目录同步失败可能已留下文件，需先核对当前内容。摘要仅用于发现意外损坏，不是身份认证或断电持久性证明。不提供异常后的分段恢复，不清理历史。信任当前操作系统及本机账户。
- 按钮已用 Linux 本机软件 Demo 验证。Windows、实体接口及商用工具尚未验收。
