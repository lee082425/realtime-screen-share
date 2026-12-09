# 跨网实时屏幕共享与双向语音

基于浏览器媒体采集、WebRTC、WebSocket 信令和 STUN/TURN 的 1 对 1 屏幕共享项目。电脑端通过浏览器采集屏幕与声音，手机端使用浏览器接收画面并控制麦克风、扬声器和全屏。

![电脑端大厅](docs/screenshots/lobby.png)

![电脑端房间](docs/screenshots/room.png)

## 功能

- 浏览器 `getDisplayMedia` 屏幕采集
- WebRTC H.264 音视频传输
- 720p、1080p、2K 与 30/60fps 配置
- 电脑麦克风、系统声音、手机麦克风和扬声器独立控制
- 固定房间自动配对、心跳探活与断线重连
- 多标签页主机权属约束，避免多个推流端争抢
- STUN/TURN 与 ICE 候选诊断
- HTTPS 本地 CA、服务器证书链与 SAN 自动覆盖本机地址
- HTTP 反向代理、服务自动守护和连接诊断接口
- Puppeteer 端到端测试与自动化媒体验证

## 技术结构

```text
Browser A (computer)
  └─ getDisplayMedia + Web Audio
       └─ WebRTC media ──────────────┐
                                      │
Node.js server                        │
  ├─ WebSocket / polling signaling    │
  ├─ room lifecycle + diagnostics     │
  ├─ STUN / TURN                      │
  └─ HTTPS + reverse proxy            │
                                      │
Browser B (phone)                     │
  └─ WebRTC receive ──────────────────┘
```

## 运行

要求 Node.js 18 或更高版本。

```bash
npm install
npm run cert
npm start
```

电脑打开：

```text
https://localhost:8443
```

默认使用 1920×1080、60fps、H.264。服务端屏幕编码模式还需要本机安装 FFmpeg，可通过 `FFMPEG_PATH` 指定可执行文件。

## 测试

```bash
npm run test:smoke
npm run test:stun
npm run test:e2e
```

端到端测试使用 Puppeteer 验证媒体轨道、连接状态和接收端画面。自动化环境曾验证 1920×1080、H.264、8Mbps、约 55–60fps 的接收表现。

## 网络说明

- 同一局域网下可直接连接。
- 不同网络之间需要 STUN/TURN；对称 NAT 或受限移动网络通常必须依赖 TURN。
- 免费 VPN 的 DERP/中继吞吐可能不足以承载 1080p60。
- 公网长期使用需要真实公网 IPv4 和端口转发，或租用带足够带宽的 VPS。

## 部署前注意

当前仓库是可运行的工程原型。公网部署前必须补充访问令牌、房间鉴权、TURN 配额限制和请求频率限制。不要直接使用 DMZ 暴露整台电脑。

## 目录

```text
public/   浏览器端页面、采集、信令与播放器
server/   HTTPS 服务、房间、音视频与网络组件
tools/    反向代理、进程守护和网络诊断
test/     冒烟、STUN 与端到端测试
deploy/   网络检查与 TURN 部署参考
docs/     截图和项目资料
```
