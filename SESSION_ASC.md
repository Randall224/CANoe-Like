# 把当前实时会话的接收数据录成一个 ASC

试用范围为本机解压包、独立终端授权和软件 Demo。请使用可信本机目录及已有 Python 3.10+、websockets 12+。Windows 入口仍需原生验收。普通启动保持关闭。打开该模式后仅接受本机 manager 页面的 HTTP 和 WebSocket 来源，不能从线上页面使用。录制不需要网页按钮、路径、上传、云账号或额外端口。

1. 在解压目录双击 record_session_demo.bat。也可用已有 Python 执行下列命令。启动器限定 Demo，禁用设备枚举。未安装依赖会退出，不会自动安装。

       python -I -B bridge/manager.py --record-console --demo-only --open-browser

2. 在本机页面点「总线」，勾选 demo1、demo2 并连接，查看 Receive。终端显示 OFF，此时不录制。在终端输入其提示的 START 和本次六位确认码，中间一个空格，按回车。看到 RECORDING 才开始，后面是起始累计接收数及本次目录。此后每秒显示 RX 接纳数和 queue 积压。所有帧取自这个页面所连接的同一桥接子进程，不另建 Demo 源。
3. 在终端输入 STOP 回车。此操作只停录，网页仍在实时接收。看到 FINALIZING 后保持连接，直到 VERIFIED 显示逐路写入数和 Receive.asc 路径。一条录制对应一个新目录。再次录制需要新确认码。先断开、进程中断或未见 VERIFIED 的区间按未完成处理，重连不续录。
4. 断开页面实时会话后，点「导入数据」，只选 Receive.asc。默认分析第一路，选「日志通道 → 全部」可从头回放所有通道，信号取第一路。可切换到具体通道并导入匹配的 DBC 或 SYM。普通 ASC 整体加载，内存需求随文件增长。
5. Windows 在本次输出目录用 PowerShell 执行下列检查。只读本人这次创建的合成文件。对照终端计数、每路 end_rx 减 start_rx、页面导入总数和 1× 自然末帧。另验收重连、停录时保持接收、录制中断开后没有成品。检查新目录的所有者和受保护的 ACL，仅应向当前账户和 SYSTEM 授权。结果不符请停止使用并保留现场。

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
- 源码中的 --record-console 可复用正常 manager 的接收链路。已验证的入口始终配合 --demo-only。未验收 Windows、实体接口、商业工具或长期墙钟运行。单独的常规 bridge.zip 不含完整页面，离线验收请用带页面的验收包或项目源目录。
