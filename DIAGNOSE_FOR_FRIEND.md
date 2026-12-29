# ShareMovie 观众端 WebRTC P2P 无法出画面 / 极卡 — AI 联合诊断手册

> **给朋友的 AI 助手的说明**：
> 你正在帮一位用户排查 **ShareMovie**（一个基于浏览器 WebRTC P2P 的在线一起看视频网页应用）观众端连接失败/卡顿的问题。
> 请按下方步骤帮用户检查本机网络、代理、防火墙和浏览器 WebRTC 状态，并最后给出一份简短的**诊断结论**，方便用户发回给房主。

---

## 一、已知事实与当前症状

1. **服务端与房主端已确认正常**：
   - 同一房间内，**另一位公网观众已经正常连接并流畅观看**（实测 `视频延迟 16 ms · 1920x1040@28fps · 8.1 Mbps · P2P 直连`）。
   - 信令服务器（HTTPS/WSS）工作正常，本用户也能进房间、收发文字聊天。
2. **本用户的异常症状**：
   - 顶部状态栏只显示 **`信令 477 ms · P2P 直连`**（或类似毫秒数），**始终没有显示「视频延迟 xx ms」、分辨率、帧率或码率**，画面黑屏/一直等待或极卡。
   - **技术含义**：前端在尚未打通 WebRTC 媒体通道时会回退显示 WebSocket 信令延迟；没有出现 `视频延迟` 和分辨率，说明 **WebRTC 的 ICE（UDP 媒体直连）卡在 `checking` / `connecting` 或已经 `failed`**，视频 UDP 数据包没有真正送到本机。
3. **项目使用的 ICE 配置**：
   - 当前仅配置了 STUN 服务器（无 TURN 中转兜底）：
     - `stun:stun.qq.com:3478`
     - `stun:stun.miwifi.com:3478`
     - `stun:stun.chat.bilibili.com:3478`
     - `stun:stun.cloudflare.com:3478`
     - `stun:stun.l.google.com:19302`
   - 使用的公网访问地址为 Serveo HTTPS 隧道（房主端可提供当前最新地址）。

---

## 二、请 AI 按顺序执行以下 5 项排查

### 排查 1（命中率最高）：代理软件 / VPN / 虚拟网卡（TUN 模式）干扰 WebRTC UDP
在国内，Clash / Clash Verge / Mihomo / v2rayN / Shadowrocket / 游戏加速器开启 **TUN 模式** 或 **全局代理** 时，极易把 WebRTC 的 UDP 流量劫持到不支持 UDP 转发的节点，或者把本机候选 IP 变成 `198.18.x.x` 假地址，导致 P2P 永远打不通。

**请帮用户在 Windows PowerShell 中检查（只读命令）**：
```powershell
# 1. 检查是否存在 Clash/VPN/TUN 虚拟网卡（特别关注 198.18.x.x、10.0.x.x、Meta/Clash/Wintun/WireGuard）
Get-NetIPAddress -AddressFamily IPv4 | Where-Object { $_.IPAddress -notlike '127.*' -and $_.IPAddress -notlike '169.254.*' } | Select-Object InterfaceAlias, IPAddress

# 2. 检查常见代理进程是否在运行
Get-Process | Where-Object { $_.ProcessName -match 'clash|mihomo|v2ray|xray|sing-box|nekoray|shadow|surge|tailscale|zerotier|uu|leigod' } | Select-Object ProcessName, Id
```
- **如果发现 TUN 模式或代理开启**：请先让用户**临时完全关闭代理软件的 TUN 模式和系统代理**（或把浏览器直连），然后按 `Ctrl + F5` 刷新房间页面重试！

---

### 排查 2：测试本机 UDP 连通性与 NAT 类型（判断是否 Symmetric NAT / 校园网 / 移动宽带阻断）
如果本机处于 **对称型 NAT（Symmetric NAT）**（常见于中国移动宽带、校园网、公司内网、4G/5G 手机热点、双层路由器），或者运营商/路由器直接封禁了外部 UDP，那么**纯 STUN 在物理上无法 P2P 打通**，必须由房主配置 TURN 中转服务器。

**请帮用户运行下面这段零依赖 Python 脚本（仅需 Python 3，3 秒测出 STUN UDP 连通性与公网端口映射行为）**：
```python
import socket, struct, os

STUN_SERVERS = [
    ("stun.qq.com", 3478),
    ("stun.miwifi.com", 3478),
    ("stun.chat.bilibili.com", 3478),
    ("stun.cloudflare.com", 3478),
]

def stun_query(sock, host, port):
    tid = os.urandom(12)
    req = struct.pack("!HHI", 0x0001, 0, 0x2112A442) + tid
    sock.sendto(req, (host, port))
    data, _ = sock.recvfrom(2048)
    idx = 20
    while idx + 4 <= len(data):
        atype, alen = struct.unpack("!HH", data[idx:idx+4])
        val = data[idx+4:idx+4+alen]
        idx += 4 + ((alen + 3) & ~3)
        if atype == 0x0020 and alen >= 8:  # XOR-MAPPED-ADDRESS
            family = val[1]
            if family == 1:
                xport = struct.unpack("!H", val[2:4])[0] ^ 0x2112
                xip = struct.unpack("!I", val[4:8])[0] ^ 0x2112A442
                ip = socket.inet_ntoa(struct.pack("!I", xip))
                return f"{ip}:{xport}"
        elif atype == 0x0001 and alen >= 8:  # MAPPED-ADDRESS
            if val[1] == 1:
                p = struct.unpack("!H", val[2:4])[0]
                ip = socket.inet_ntoa(val[4:8])
                return f"{ip}:{p}"
    return "UNKNOWN"

sock = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
sock.settimeout(3.0)
sock.bind(("0.0.0.0", 0))
print("Local UDP port:", sock.getsockname()[1])

mapped = []
for host, port in STUN_SERVERS:
    try:
        res = stun_query(sock, host, port)
        print(f"OK   {host}:{port} -> {res}")
        mapped.append(res)
    except Exception as e:
        print(f"FAIL {host}:{port} -> {e}")

unique_ports = {m.split(":")[1] for m in mapped if ":" in m}
unique_ips = {m.split(":")[0] for m in mapped if ":" in m}
if not mapped:
    print("\n结论: UDP 被完全阻断或无法访问 STUN，必须走 TURN(TCP/TLS) 中转！")
elif len(unique_ports) > 1 or len(unique_ips) > 1:
    print("\n结论: 检测到对称型 NAT (Symmetric NAT) 或多出口 IP！纯 STUN P2P 极难打通，需要房主配置 TURN 中转。")
else:
    print("\n结论: 锥型 NAT (Cone NAT)，映射端口一致，理论上支持 P2P 直连（请重点查代理/浏览器插件/防火墙）。")
```

---

### 排查 3：检查浏览器 WebRTC 真实连接状态（最直接证据）
请让用户在打开 ShareMovie 房间页面的**同一个浏览器**中，新开一个标签页访问：
- Chrome：`chrome://webrtc-internals/`
- Edge：`edge://webrtc-internals/`

点击进入对应的 `RTCPeerConnection` 标签，查看以下 4 项并告诉 AI：
1. **`iceConnectionState`**：是 `connected` / `completed`，还是卡在 `checking` / `failed` / `disconnected`？
2. **`onicecandidate`（本机候选地址）**：
   - 有没有出现 `typ srflx`（公网反射 IP）？如果没有，说明 STUN 没通或被浏览器屏蔽。
   - IP 是不是 `198.18.x.x`（代理 TUN 假地址）或全是 `.local`（mDNS）？
3. **有没有安装隐私/广告拦截插件**（如 *WebRTC Leak Prevent*、*uBlock Origin 开启阻止本地 IP*、*Brave Shields*）：请尝试用 **无痕模式（关闭所有扩展）** 重新打开链接测试。
4. **硬件解码异常**：如果是 `iceConnectionState = connected` 但画面黑屏或极卡，看 `inbound-rtp (video)` 的 `framesReceived`、`framesDecoded`、`bytesReceived` 是否在增长；如果 `bytesReceived` 在涨但 `framesDecoded = 0`，说明是浏览器 H.264 硬件解码兼容性问题（可尝试关闭/开启浏览器硬件加速或换 Chrome/Edge 测试）。

---

### 排查 4：检查 Windows 防火墙与路由器双层 NAT
```powershell
# 检查 Chrome / Edge 是否存在拦截规则（Block）
Get-NetFirewallApplicationFilter | Where-Object { $_.Program -match 'chrome|msedge' } | Get-NetFirewallRule | Where-Object { $_.Enabled -eq 'True' } | Select-Object DisplayName, Direction, Action
```
- 如果存在 `Action = Block` 的入站/出站规则，请放行对应浏览器的 UDP 流量。
- 另外确认用户是否处于：**校园网 / 公司内网 / 中国移动宽带 / 手机热点 / 光猫+路由器双层 NAT**。

---

### 排查 5：如果是本机下行带宽或 H.264 解码问题
- 确认用户当前的真实测速下载带宽（至少需要 ≥ 8 Mbps 才能流畅看 1080p；若房主开了 `原画拉满 (20M)`，观众下行需 ≥ 25 Mbps，否则让房主切到 `电影 1080p (6M)` 或 `省流 720p (2.5M)`）。

---

## 三、请 AI 最后输出这份诊断报告（发回给房主）

请用以下模板总结排查结果，方便房主立刻对症处理：

```markdown
### 观众端 WebRTC 诊断报告
- 网络环境：（如：电信/联通/移动家庭宽带 / 校园网 / 公司网 / 手机热点）
- 代理/VPN/TUN 状态：（开/关，软件名）
- Python STUN 测试结果：（锥型 NAT / 对称型 NAT / UDP 被阻断）
- webrtc-internals 的 iceConnectionState：（checking / failed / connected）
- 是否有 typ srflx 候选地址：（有/无）
- 如果已 connected：inbound-rtp 的 bytesReceived 与 framesDecoded 是否增长
- 初步判断与建议：（例如：关闭 Clash TUN 后解决 / 确认是对称型 NAT，需要房主在 .env 配置 TURN 中转）
```

> **给房主的快速兜底提示**：如果朋友的 AI 诊断结果是 **「对称型 NAT」或「UDP 被阻断」**，无需折腾朋友电脑，房主只需申请一个免费额度的 TURN 服务（如 Cloudflare Realtime TURN 或 Metered 免费层）或自建 `coturn`，将 `TURN_URL`、`TURN_USERNAME`、`TURN_CREDENTIAL` 填入项目根目录的 `.env` 文件并重启 `server.py`，即可 100% 穿透连上！
