# ShareMovie · 极简超低延迟一起看

零外部依赖、开箱即用的在线一起看视频软件。基于 **WebRTC P2P + Python 零依赖信令服务器**，端到端延迟 **150ms ~ 500ms（< 1 秒）**，观众无需安装任何客户端、无需注册登录，打开分享链接即可观看。

## 核心功能

- **📁 本地视频直推**：直接选择或拖入本地 `.mp4` / `.webm` 视频，免上传直接推流，房主暂停/拖动进度条，观众毫秒级同步。
- **🌐 共享网页 / 播放器**：一键共享任意浏览器标签页（B站、YouTube、腾讯视频、爱奇艺等）或本地播放器窗口（PotPlayer / VLC / MPV 播放 MKV、4K、外挂字幕），高保真立体声音频传输。
- **🔗 视频直链同步**：支持 `.mp4` / `.webm` / `.m3u8` 直链，双方各自拉流、毫秒级进度同步，省房主上传带宽。
- **⚡ 实时延迟监控 & 码率档位**：实时显示连接延迟（ms）、分辨率、帧率、码率和 `P2P 直连 / TURN 中转` 状态；支持 720p 省流 / 1080p 电影 / 1080p 60fps 三档切换。
- **💬 极简聊天 & 飘屏弹幕**：支持实时文字互动与可开关弹幕，支持画中画与影院全屏。

---

## 快速启动（本地）

环境要求：**Python 3.10+**（零第三方依赖，无需 `pip install`）。

```bash
python server.py
```

Windows 用户也可以直接双击 [start.bat](start.bat)。启动后在浏览器打开 `http://localhost:3000`。

运行自动化测试：

```bash
python -m unittest discover -s test -v
```

---

## 如何分享给互联网上的朋友？（3 种最简方式）

> 注意：浏览器规定公网环境下共享网页/屏幕（`getDisplayMedia`）必须使用 **HTTPS**。以下 3 种方式均自动提供 HTTPS。

### 方式一：零成本 10 秒临时公网分享（推荐先试用）

本地运行 `python server.py` 后，用免费的 [Cloudflare Tunnel](https://developers.cloudflare.com/cloudflare-one/connections/connect-networks/downloads/) 一条命令获得临时 HTTPS 公网链接：

```bash
cloudflared tunnel --url http://localhost:3000
```

终端会输出一个 `https://xxxx.trycloudflare.com` 地址，打开它创建房间，点击「复制分享链接」发给朋友即可直接一起看！

### 方式二：从 GitHub 一键免费部署到 Render

本仓库已内置 `render.yaml` 和 `Dockerfile`：
1. 登录 [Render](https://render.com/) -> **New +** -> **Blueprint**（或 Web Service）。
2. 选择本 GitHub 仓库，启动命令填 `python server.py`（无需安装依赖）。
3. 部署完成后获得永久 `https://xxx.onrender.com` 域名，随时打开分享给朋友。

### 方式三：国内轻量服务器自建（最稳定，约 ¥25~50/月）

在云服务器拉取代码后：
1. 使用 Docker 启动或直接运行 `python3 server.py`。
2. 使用 Caddy 自动申请 HTTPS 证书并反向代理到 `127.0.0.1:3000`。
3. 如遇对称型 NAT / 校园网 P2P 连不上，可在服务器部署 `coturn`，复制 `.env.example` 为 `.env` 并填入 `TURN_URL`、`TURN_USERNAME`、`TURN_CREDENTIAL` 即可自动启用中转兜底。

---

## 常见问题

1. **共享网页视频没声音？**
   在 Chrome / Edge 弹出选择窗口时，选择「标签页」并务必勾选底部的 **「同时共享标签页音频」**。
2. **共享 Netflix / Disney+ 黑屏？**
   这是浏览器的 DRM 硬件加速保护导致的，在 Chrome/Edge 设置中关闭「图形加速/硬件加速」并重启浏览器即可正常共享。
3. **手机端能否当房主？**
   手机浏览器系统级不支持共享标签页，建议 **电脑当房主，电脑/手机当观众**。
