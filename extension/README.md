<a id="top"></a>

# FluxVideoDL（Edge / Chrome MV3 扩展）

[English](#english) | 中文

一键把**网页里正在播放的视频**另存为 MP4。

- **原理**：在浏览器**已经把视频送到解码器之前**的环节取数据 —— 钩住 `SourceBuffer.appendBuffer`，拿到明文分片，在本地重封装成双轨 MP4
- **不**做 DRM 逆向、**不**伪造许可证请求、**不**重编码（画质与音质与源流一致）
- **不绑定站点**：适用判据与站点无关，三个条件同时满足即可抓 —— ① 走 MSE（`<video>.currentSrc` 是 `blob:`）② 分片是 **fragmented MP4**（含 `moov`/`moof`/`mdat`）③ 送到 `appendBuffer` 的数据是明文

> 面向使用者的完整说明（适用平台举例 / 加密花屏问题 / 与同类工具对比）见仓库根目录 [`README.md`](../README.md)（中英双语）。
> 机制与坑的详细说明见 [`../docs/技术说明.md`](../docs/技术说明.md)。

---

## 安装

1. 打开 `edge://extensions`（Chrome 是 `chrome://extensions`）
2. 右上角打开「开发人员模式」
3. 点「加载解压缩的扩展」，选择本目录 `extension/`
   - 或者从 [Releases 页面](https://github.com/kizemo/FluxVideoDL/releases) 下载 `fluxvideodl-v1.4.0.zip`，解压后选其中的 `FluxVideoDL-v1.4.0` 文件夹
4. 建议把扩展图标固定到工具栏

> 要求 Edge / Chrome **111 及以上**（`world: "MAIN"` 的内容脚本需要）。
> 本机验证环境：Edge 156.0.4314.58。

## 使用

1. 打开要保存的视频页，**开始播放**（插件靠 MSE 追加数据采集，没播放就抓不到）
2. 点工具栏的插件图标，弹窗会显示：
   - 视频轨 / 音频轨已捕获的字节数与分片数，以及每轨的**容器标签**（fMP4 / WebM / 未知封装）
   - 视频时长、分辨率、当前播放位置、已缓冲到哪里
   - **覆盖 / 缺口**：视频/音频各覆盖了多少秒、有几处缺口
   - 抓取期间若拦下了播放器的自动连播，会显示「**已拦自动连播 N 次**」
3. 想要**完整**的一集 → 点「**加速抓全片（16×）**」
   - 插件把播放速度调到 16 倍；**只有真的卡住**（播放头 1.5 秒不动）才把播放头挪到**已缓冲前沿内侧 1.5 秒**，避免打断播放器正在下载的分片
   - 如果中途发现某段时间没抓到（**缺口**），优先把播放头挪到缺口起点让播放器补发
   - 覆盖到片尾且没有缺口后，状态栏才会提示「全片已覆盖完整」
   - 若**视频轨**被确认为 **WebM（非 fMP4）**，加速会**立即中止并明确报错**——这类分片无法合轨，继续加速只会空转（v1.4.0）；音频轨是 WebM/Opus 不阻断（YouTube 属于这一类，v1.5.1）
4. 如果状态栏提示「抓取不完整：缺 N 处」→ 点「**补抓缺口**」补那一段，补完再保存
5. 点「**保存为 MP4**」→ 文件直接落到浏览器的下载目录
   - 视频轨不是纯 fMP4 时保存按钮会被**禁用**并说明原因（v1.4.0）；音频轨是 WebM/Opus（YouTube 就是）不影响保存，保存时自动重封装成 MP4/Opus（v1.5.0）
   - 想自己选位置：勾选弹窗底部的「保存时弹出『另存为』对话框」
   - 文件名形如 `标题_1920x1080_912s_366seg_1730000000000.mp4`
6. 弹出面板里还能「清空缓冲」，重新抓

## 产物

- 单个 **双轨 MP4**，不重编码，编码原样保留（常见为 H.264 视频 + AAC 音频）
- 文件名形如 `标题_1920x1080_912s_320seg_1730000000000.mp4`

## 目录结构

| 文件 | 作用 |
|---|---|
| `manifest.json` | MV3 清单 |
| `capture-main.js` | **MAIN world**：钩 `MediaSource.addSourceBuffer` / `SourceBuffer.appendBuffer`，转发明文分片 |
| `content.js` | **ISOLATED world**：累积分片、探测 `<video>`、加速抓取、容器闸门、拦自动连播、合轨、发起下载 |
| `merge.js` | 纯 JS 合轨器：重写 `moov`（双 trak + 双 trex），媒体分片按轨拼接；容器判别（`detectContainer` / `badContainerTracks`） |
| `xg-timeline.js` | 纯 JS 时间轴模块（浏览器/Node 通用）：**分代判定 + 重定基 + 覆盖核算**，核心修复逻辑单独成文件，可离线用自造夹具验证 |
| `bridge.html` / `bridge.js` | 扩展域隐藏 iframe：把合并后的字节落地为文件（blob URL 必须建在扩展域才能被 downloads 拉取） |
| `background.js` | Service Worker：汇总各 frame 状态、转发动作 |
| `popup.html` / `popup.css` / `popup.js` | 弹窗界面 |

> 「另存为」对话框默认**关闭**：`saveAs: true` 在无头/自动化环境里会永远悬着（下载停在 100% 不落盘），
> 所以默认直接落下载目录，需要时在弹窗里勾选。

## 合轨是怎么做的（要点）

两条轨各自是「`ftyp` + `moov`(1 个 trak + `mvex/trex`) + 一串 `moof`/`mdat`」。
合并 = 造一个含两个 `trak` 的 `moov`，后面把视频分片接在前、音频分片接在后。

坑（都已处理，详见 [`../docs/技术说明.md`](../docs/技术说明.md)）：

1. 源 init 段的 `moov` 里**往往同时带 `trex(1)` 和 `trex(2)`**，但只含本轨的 `trak`。
   所以要**按 `trak` 的原始 track_ID 去挑对应的 `trex`**，不能 blind 取第一个，否则播放器和 ffmpeg 都会报 `trun track id unknown`。
2. 每段 `moof` 里的 `tfhd` 已经写明自己的 `track_ID`，`tfdt` 携带各轨自己的绝对解码时间 → 两轨分片天然可拼接，不用改分片。
3. 播放器回看/重拉时会把同一段**再 append 一次** → 合并前按 `(tfdt, mdat 长度)` 判重，否则输出会错乱。

## v1.5.2：修「保存为 MP4 时信息栏闪一下红」

真机报告：点「保存为 MP4」时信息栏先闪一下浅红底的报错，随即变成绿色的「已保存」，文件本身正常。

根因：`doSave()` 保存成功后把「抓取并不完整」写进了 `state.lastError`；弹窗里 `lastError` 的判定优先于 `saved`，于是先按报错渲染成红底，紧接着下载桥回执 `XG_SAVED` 把 `lastError` 清空，界面才转绿。YouTube 的音频轨按 Cluster 记覆盖，`coverageComplete` 常为 false，所以每次保存都会闪。

修法：把「已保存但不完整」拆到独立字段 `saveWarning`，弹窗用「绿色已保存 + 中性附注」呈现，真实错误仍优先；保存成功那次上报不再覆盖附注。契约夹具 `scripts/67-save-note-fixture.js`（正样本 6/6，负控 3 条必须 FAIL）。

## v1.5.1：加速抓全片在混合封装下可用

- 闸门不再「任一轨 WebM 就拦」，改为判断该轨是否真的挡住加速（`xg-timeline.js` 的 `accelerateGate`）。
- WebM 音频轨的覆盖此前恒为 0（WebM 分片没有 `moof`/`tfdt`，算不出起点）。新增 `webm.js` 的 `probeTimeline`，直接读 EBML Cluster 时间码得到起点，并给出精确流尾。

## v1.5.0：WebM 音频轨重封装成 MP4/Opus

YouTube 是混合封装：视频 `video/mp4; av01`，音频 `audio/webm; opus`。旧版「任一轨 WebM 就拦」把 YouTube 一并挡死。v1.5.0 起 `webm.js` 把 Opus 包原样搬进 MP4（不重编码），再与视频轨合轨。

## v1.4.0：拦自动连播 + 混合封装明确报错

用户真机报告（YouTube）：加速抓完全片后播放器**自动跳转了下一个视频**；点保存报
「保存失败：MP4 流里找不到 moov（init 段缺失？）」——界面明明显示「已缓存」。

**根因**（真页面取证 + 离线复现互相印证，证据见 [`../docs/handoff-xg-video-saver.md`](../docs/handoff-xg-video-saver.md) §14）：

- YouTube 是**混合封装**：视频轨 `video/mp4; codecs="av01…"`（fMP4），音频轨 `audio/webm; codecs="opus"`（EBML）。
  `mediaKeys=false`，**没有 DRM**，明文分片能正常捕获——「已缓存」是真的。
- 但 WebM 分片**没有 `moov`**：旧合轨器在音频流里找 `moov` 失败，抛出误导性的「init 段缺失」。
  刷新重抓无法解决，这是封装格式不支持，不是抓取不完整。
- WebM 分片也没有 `tfdt`，覆盖核算恒为 0 ⇒ 加速会**无限空转**等「覆盖完整」。
- 原片播完后播放器自动连播（实测 45 秒内 SPA 跳到下一支），把抓取现场带偏。

**v1.4.0 做了什么**：

1. **逐块容器判别**（`merge.js` 的 `detectContainer`，纯函数）：mime 优先、字节魔数兜底
   （EBML 头 ⇒ webm；`ftyp/styp/moov/moof` ⇒ mp4），每轨 sticky 记录到 `state.containers`。
2. **容器闸门三处共用同一谓词**（`badContainerTracks`：只把**确认的 webm** 算不可合轨，
   `unknown` 不拦，避免误伤正常 fMP4 站点）：`doSave` 保存前、`startTurbo` 启动前、`turboTick` 每 tick。
   命中 ⇒ 明确报错「无法合轨保存：音频轨为 WebM/Matroska…」+ 中止加速，不再空转。
3. **合轨器兜底文案**：流开头是 EBML 魔数时报「该轨是 WebM/Matroska（EBML）封装，不是 fMP4…」，
   替代误导性的「找不到 moov（init 段缺失？）」。
4. **抓取进行中禁止自动连播**（双层拦截）：① document 级 capture 阶段拦 `ended`
   （`stopImmediatePropagation`，跨 world 生效）；② 非加速时片尾前 0.35 秒主动暂停，让 `ended` 根本不触发。
   「抓取进行中」= 已捕获分片 && 尚未保存 && 尚未进入下一 P；**保存之后放行连播**，手动导航不拦。
   弹窗显示「已拦自动连播 N 次」。
5. **弹窗如实呈现**：每轨容器标签（fMP4 / WebM / 未知封装）；确认不可合轨时禁用保存按钮并说明原因。

**验收**：离线夹具 `scripts/46-container-fixture.js`（21 条，含 `badContainerTracks` 好/坏样本与负控）；
`scripts/45-yt-merge-repro.js` 用真实捕获字节离线复现（双轨合轨抛新文案 / 仅视频轨单轨合轨成功）；
真页面 `scripts/47-yt-e2e.py`（判据 A：抓完后 href 不跳走；判据 B：保存被闸门拦下、文案明确、无新下载）。
运行记录与证据分级见 handoff §14。

## v1.2.0：修「画面静止 + 缺几分钟，却提示已完成」

用户报告的两个故障（某站一个单 P 视频，约 12 分钟）：

1. 播到 **7 分多钟**后变成「有声音、图像静止」
2. **没下完整，缺了几分钟**，插件界面却提示「已完成缓存，可以另存为」

**根因**（真页面取证 + 离线夹具复现，两者互相印证）：

- 播放器中途会**重建 SourceBuffer 或重新 append 一段初始化段**，新一批分片的 `tfdt`（解码时间）**从 0 重新开始**。
  旧实现把两批直接拼在一起 ⇒ 成品 MP4 的时间轴**倒退**；播放器播到时间轴倒退处画面就冻住（声音还在走），
  倒退之后的内容等于被吞掉 ⇒ 表现为「缺几分钟」。
- 旧的完成判定只看 `video.buffered` 的末端 ⇒ 播放器说自己缓冲到了片尾，插件就报「已完成」，**实际没抓到**。

**v1.2.0 做了什么**：

1. **分代 + 重定基**（`xg-timeline.js`）：换代键 = `MediaSource 序号 : SourceBuffer 序号`；
   同一缓冲区里 `tfdt` 突然回退同样算换代。新一代分片按「播放头 / 已覆盖位置」平移回原时间轴 ——
   只改 `tfdt` 的数值，**盒子大小不变** ⇒ 不重编码、不重写 `moof`。
2. **完成判定改为「真实覆盖」**：逐轨按分片起点算连续覆盖与缺口，覆盖到片尾且无缺口才算完成。
   弹窗新增「覆盖 / 缺口」一行与「补抓缺口」按钮；**不完整就如实说不完整**，不再谎报「已完成」。
3. **加速策略改成「卡住才跳」**：只在播放头 1.5 秒不动时跳到缓冲前沿**内侧** 1.5 秒，并优先补缺口，
   减少打断播放器正在下载的分片（v1.1.0 每 400ms 就跳一次，是把播放器逼到中途重建缓冲区的主因）。
4. **进入下一 P 自动丢弃**：本 P 抓完后播放器若自动连播下一 P（新分片时间轴同样从 0 开始），
   这些分片会被丢弃，不再混进成品末尾。
   判据有三条独立信号（任一命中即判定换片）：URL 的 `?p=` 参数变了、`<video>.duration` 变了
   （实测 744s → 773s）、播放头被重置回片头而我们已抓到片尾附近。
   同一支视频中途重建 `MediaSource` 时这三条都不成立，所以不会被误杀。
   本 P 的时长一旦确定就**冻结**（只允许 ≤max(1 秒, 1%) 的同片微调），
   不会被下一 P 的时长覆盖 —— 否则「已抓完整」判定和文件名都会被带偏。
5. **时间轴守卫（合轨期兜底）**：合轨完成后逐轨检查分片 `tfdt` 是否单调。若出现倒退：
   - 该轨**已经覆盖到片尾** ⇒ 这块是重复段 / 下一 P 开头，**丢弃**；
   - 该轨**还没覆盖到片尾** ⇒ **重定基**接回链尾（只改 `tfdt` 数值，盒子大小不变）。
   守卫结果记在合轨统计的 `guard` 字段（`dropped` / `rebased` / `notes`），可在合轨报告里查到。
6. **下载落地的两个坑**：
   - 下载桥 iframe 不用 `visibility:hidden` / 屏幕外定位 —— Chrome 会把「被遮挡」的 frame 降级节流，
     而下载收尾（blob 读到 EOF 后把 `.crdownload` 改名成 `.mp4`）依赖该 frame 的回调，
     被节流后会拖到数分钟才落地。改成 1px + `opacity:0`，视觉不可见但不被节流。
   - 弹窗提示「已保存」指的是**下载已发起**，文件落盘可能还差几十秒到几分钟；
     未见文件时先看下载目录里的 `.crdownload`，别急着重复保存。

顺带修掉三个盒子解析缺陷：`mdhd` 的 timescale 读错 4 字节、`tfdt` 版本位读错导致 64 位时间戳被截断、
合轨后 `moof` 的 `tfhd` track_ID 没跟着 `trak` 改（音频分片会被当视频解）。

## 验收

离线自检夹具（自己造样本，好/坏样本各跑一遍，不访问任何站点）：

- `scripts/33-timeline-fixture.js` —— 时间轴分代/重定基：11 条路径，含坏样本
- `scripts/39-guard-fixture.js` —— 合轨期时间轴守卫：好样本 / 坏样本 / 关守卫负控
- `scripts/42-switch-fixture.js` —— 换片判定：12 条，含负控
- `scripts/40-merge-repro.js` —— 用真实成品字节离线复验守卫：回退点 2 → 0
- `scripts/46-container-fixture.js` —— 容器判别 + 容器闸门谓词：21 条，含好/坏样本与负控（v1.4.0）

真页面取证与 e2e（需要真实浏览器环境，运行记录见 handoff）：

- `scripts/24-site-capture-export.py` —— 真页面捕获导出（得到 / 哔哩哔哩 / YouTube）
- `scripts/35-bili-e2e.py` —— 哔哩哔哩真页面 e2e：加速抓全片 + 保存 + ffmpeg 校验
- `scripts/45-yt-merge-repro.js` —— 用 24 号的真实 YouTube 字节离线复现混合封装问题
- `scripts/47-yt-e2e.py` —— YouTube 真页面 e2e：判据 A 不自动连播、判据 B 容器闸门明确报错（v1.4.0）

详细状态（已验证 / 推断 / 未验证）见 [`../docs/验证记录.md`](../docs/验证记录.md)
与 [`../docs/handoff-xg-video-saver.md`](../docs/handoff-xg-video-saver.md)。

## 已知限制

- 只支持 **MSE**（`MediaSource`）播放的视频；纯 `<video src="xxx.mp4">` 的直链源抓不到
  （实测：本地直链页面播放，`appends=0`，扩展不产生任何分片）
- 只支持 **fragmented MP4** 分片：`merge.js` 只认 `moov/moof/mdat/styp/sidx/free/emsg`。
  **WebM/Matroska（EBML）分片**：v1.4.0 起在抓取时逐块识别，确认为 WebM 轨时弹窗禁用保存、
  加速立即中止，并给出明确的「无法合轨」报错（不再报误导性的「找不到 moov」）。
  YouTube 实测的混合封装（视频 MP4/AV1 + 音频 WebM/Opus）自 v1.5.0 起已支持：音频的 Opus 包原样重封装进 MP4（Opus-in-MP4）再合轨；v1.5.1 起这类轨不再拦加速。
  残留局限：未被识别为 webm 的其他非 fMP4 容器（如 MPEG-TS）没有 `tfdt`，覆盖核算同样为 0，
  加速仍可能空转——闸门只拦**确认的** webm，保存时由合轨器兜底报错
- 真 DRM（Widevine/FairPlay，CENC）页面：`appendBuffer` 收到的是**密文**，本扩展不解密、不合出可播放文件
- 站点下发多少，才能抓多少：未登录/试看时若站点只推预览片段，成品就只有预览那一段
- 依赖页面的 `<video>` 元素做加速；若播放器把 `<video>` 藏在跨域 iframe 里，插件依然能抓数据（`all_frames`），但加速可能失效
- 加速抓取期间页面会持续高速播放，属正常现象；**抓取进行中会拦截自动连播**（v1.4.0，保存后放行）；
  保存后插件只恢复播放速度，不回跳播放位置
- 抓取需要页面真实加载完数据（受站点带宽与播放器缓冲策略影响）

## 合规提示

- 本工具只捕获**你当前账号有权观看的**内容，用于个人离线学习/离线复习
- 请勿用于绕过付费墙、传播受版权保护的内容或任何商业用途
- 使用前请自行确认目标内容的版权归属与站点条款

---

<a id="english"></a>

# FluxVideoDL (Edge / Chrome MV3 extension)

English | [中文](#top)

Save the video **currently playing in a web page** as an MP4, in one click.

- **How it works**: it taps the pipeline **before the browser hands video to the decoder** — hooking `SourceBuffer.appendBuffer`, collecting the plaintext segments, and remuxing them locally into a dual-track MP4.
- **No** DRM reverse engineering, **no** forged license requests, **no** re-encoding (picture and sound quality identical to the source stream).
- **Not site-specific**: the applicability test has nothing to do with the site. Three conditions must hold at once — ① playback goes through MSE (`<video>.currentSrc` is a `blob:` URL) ② segments are **fragmented MP4** (containing `moov`/`moof`/`mdat`) ③ the data passed to `appendBuffer` is plaintext.

> Full user-facing documentation (supported-platform examples, the "encrypted stream ⇒ garbled m3u8 download" problem, comparison with other download tools) is in the repository root [`README.md`](../README.md) (bilingual).
> Mechanism details and pitfalls: [`../docs/技术说明.md`](../docs/技术说明.md) (Chinese).

---

## Installation

1. Open `edge://extensions` (or `chrome://extensions` in Chrome)
2. Turn on "Developer mode" (top right)
3. Click "Load unpacked" and select this `extension/` directory
   - Or download `fluxvideodl-v1.4.0.zip` from the [Releases page](https://github.com/kizemo/FluxVideoDL/releases), unzip it, and select the `FluxVideoDL-v1.4.0` folder inside
4. Pinning the extension icon to the toolbar is recommended

> Requires Edge / Chrome **111 or later** (needed for `world: "MAIN"` content scripts).
> Verified locally on Edge 156.0.4314.58.

## Usage

1. Open the video page and **start playback** (the extension collects data from MSE appends; nothing is captured if nothing plays)
2. Click the toolbar icon. The popup shows:
   - Captured bytes and segment counts for the video / audio tracks, plus each track's **container label** (fMP4 / WebM / unknown)
   - Duration, resolution, current playback position, buffered range
   - **Coverage / gaps**: how many seconds each track covers and how many gaps remain
   - If the player's autoplay-next was blocked during capture: "**Blocked autoplay N time(s)**"
3. Want the **whole** episode → click "**Turbo-capture full video (16×)**"
   - Playback speed is set to 16×; the playhead is moved to **1.5 s inside the buffered frontier** only when it is **truly stuck** (no movement for 1.5 s), so segments the player is actively downloading are not interrupted
   - If a time range was missed (**gap**), the playhead is moved to the gap start first so the player re-fetches it
   - Only when coverage reaches the end with no gaps does the status bar say "full video covered"
   - If the **video track** is confirmed **WebM (non-fMP4)**, turbo **aborts immediately with a clear error** — such segments cannot be muxed (v1.4.0); a WebM/Opus audio track no longer blocks anything (YouTube, v1.5.1)
4. If the status says "incomplete: N gap(s)" → click "**Fill gaps**", then save
5. Click "**Save as MP4**" → the file lands directly in the browser's download directory
   - If the video track is not pure fMP4 the save button is **disabled** with an explanation (v1.4.0); a WebM/Opus audio track (YouTube) does not block saving — it is re-wrapped to MP4/Opus at save time (v1.5.0)
   - To choose the location yourself: tick "Show 'Save as' dialog when saving" at the bottom of the popup
   - File names look like `Title_1920x1080_912s_366seg_1730000000000.mp4`
6. The popup also offers "Clear buffer" to start over

## Output

- A single **dual-track MP4**, no re-encoding, codecs preserved as-is (commonly H.264 video + AAC audio)
- File names look like `Title_1920x1080_912s_320seg_1730000000000.mp4`

## Directory layout

| File | Role |
|---|---|
| `manifest.json` | MV3 manifest |
| `capture-main.js` | **MAIN world**: hooks `MediaSource.addSourceBuffer` / `SourceBuffer.appendBuffer`, forwards plaintext segments |
| `content.js` | **ISOLATED world**: accumulates segments, probes `<video>`, turbo capture, container gate, autoplay blocking, muxing, initiates download |
| `merge.js` | Pure-JS muxer: rewrites `moov` (two `trak` + two `trex`), concatenates media segments per track; container detection (`detectContainer` / `badContainerTracks`) |
| `xg-timeline.js` | Pure-JS timeline module (browser/Node): **generation detection + rebasing + coverage accounting**; core fix logic lives in its own file so it can be verified offline with self-made fixtures |
| `bridge.html` / `bridge.js` | Hidden iframe on the extension origin: lands the merged bytes as a file (the blob URL must be created on the extension origin for `downloads` to fetch it) |
| `background.js` | Service Worker: aggregates per-frame state, forwards actions |
| `popup.html` / `popup.css` / `popup.js` | Popup UI |

> The "Save as" dialog is **off by default**: `saveAs: true` hangs forever in headless/automated environments (the download stalls at 100% without landing), so files go straight to the download directory; tick the option when needed.

## How muxing works (key points)

Each track is "`ftyp` + `moov` (one `trak` + `mvex/trex`) + a series of `moof`/`mdat`".
Merging = build one `moov` containing two `trak`s, then append video segments first and audio segments after.

Pitfalls (all handled; details in [`../docs/技术说明.md`](../docs/技术说明.md)):

1. The source init segment's `moov` **often carries both `trex(1)` and `trex(2)`** but only this track's `trak`.
   So the matching `trex` must be **picked by the `trak`'s original track_ID** — never blindly take the first one, or both players and ffmpeg report `trun track id unknown`.
2. Each `moof`'s `tfhd` already states its own `track_ID`, and `tfdt` carries each track's own absolute decode time → segments of the two tracks concatenate naturally; no segment rewriting needed.
3. On seek-back / re-fetch the player **appends the same segment again** → dedupe by `(tfdt, mdat length)` before merging, or the output gets scrambled.

## v1.5.2: fix the red flash on "Save as MP4"

Real-device report: clicking Save as MP4 flashes a light-red error line in the panel, then turns green "saved"; the file itself is fine.

Root cause: after a successful save `doSave()` wrote "capture incomplete" into `state.lastError`; the popup checks `lastError` before `saved`, so it rendered as an error first, and the bridge reply (`XG_SAVED`) then cleared `lastError`, turning the panel green. YouTube audio coverage is counted per Cluster, so `coverageComplete` is often false and every save flashed.

Fix: "saved but incomplete" moved to its own field `saveWarning`; the popup renders green success plus a neutral note, real errors still win, and the success report no longer overwrites the note. Contract fixture `scripts/67-save-note-fixture.js` (positive 6/6, negative controls must FAIL).

## v1.5.1: turbo capture works with mixed containers

- The gate no longer blocks on any WebM track; it decides whether that track really blocks turbo (`accelerateGate` in `xg-timeline.js`).
- WebM audio coverage was always 0 (WebM segments have no `moof`/`tfdt`, so no start times). `probeTimeline` in `webm.js` now reads EBML Cluster timecodes for starts and reports an exact stream end.

## v1.5.0: WebM audio re-wrapped into MP4/Opus

YouTube uses mixed containers: video `video/mp4; av01`, audio `audio/webm; opus`. The old block-on-any-WebM rule blocked YouTube entirely. Since v1.5.0 `webm.js` moves Opus packets into MP4 unchanged (no re-encoding) and muxes with the video track.

## v1.4.0: block autoplay-next + clear errors for mixed containers

Real-device report (YouTube): after turbo-capturing the whole video the player **auto-advanced to the next video**; clicking save produced
"Save failed: no moov found in the MP4 stream (init segment missing?)" — even though the UI said "cached".

**Root cause** (real-page capture and offline reproduction corroborate each other; evidence in [`../docs/handoff-xg-video-saver.md`](../docs/handoff-xg-video-saver.md) §14):

- YouTube uses **mixed containers**: video track `video/mp4; codecs="av01…"` (fMP4), audio track `audio/webm; codecs="opus"` (EBML).
  `mediaKeys=false` — **no DRM**; plaintext segments are captured normally, so "cached" was truthful.
- But WebM segments **have no `moov`**: the old muxer failed to find `moov` in the audio stream and threw the misleading "init segment missing".
  Refreshing and re-capturing cannot fix this — it is an unsupported container format, not incomplete capture.
- WebM segments also lack `tfdt`, so coverage accounting stays at 0 ⇒ turbo would **spin forever** waiting for "coverage complete".
- After the video ends the player auto-advances (observed: SPA navigation to the next video within 45 s), derailing the capture session.

**What v1.4.0 does**:

1. **Per-chunk container detection** (`detectContainer` in `merge.js`, a pure function): mime first, byte magic as fallback
   (EBML header ⇒ webm; `ftyp/styp/moov/moof` ⇒ mp4), recorded stickily per track in `state.containers`.
2. **One shared gate predicate in three places** (`badContainerTracks`: only **confirmed webm** counts as un-muxable;
   `unknown` is not blocked, to avoid false positives on normal fMP4 sites): before `doSave`, before `startTurbo`, and on every `turboTick`.
   On a hit ⇒ clear error "Cannot mux: the audio track is WebM/Matroska…" + turbo aborts instead of spinning.
3. **Muxer fallback message**: when a stream starts with the EBML magic, the error is "this track is WebM/Matroska (EBML), not fMP4…"
   instead of the misleading "no moov found (init segment missing?)".
4. **No autoplay-next while capture is active** (two layers): ① intercept `ended` at document level in the capture phase
   (`stopImmediatePropagation`, effective across worlds); ② outside turbo, pause 0.35 s before the end so `ended` never fires.
   "Capture active" = segments captured && not yet saved && not yet advanced to the next part; **autoplay is allowed again after saving**, and manual navigation is never blocked.
   The popup shows "Blocked autoplay N time(s)".
5. **Honest popup**: per-track container labels (fMP4 / WebM / unknown); when muxing is confirmed impossible, the save button is disabled with the reason.

**Acceptance**: offline fixture `scripts/46-container-fixture.js` (21 cases, including good/bad samples and negative controls for `badContainerTracks`);
`scripts/45-yt-merge-repro.js` reproduces the issue offline from real captured bytes (dual-track mux throws the new message / video-only single-track mux succeeds);
real-page `scripts/47-yt-e2e.py` (criterion A: href stays on the original video after capture; criterion B: save is blocked by the gate with a clear message and no new download).
Run records and evidence grading: handoff §14.

## v1.2.0: fix "frozen picture + missing minutes, yet reported complete"

Two user-reported failures (a single-part video on a certain site, ~12 minutes):

1. After **7-something minutes**: "sound continues, picture frozen"
2. **Several minutes missing**, yet the UI said "cached, ready to save"

**Root cause** (real-page capture + offline fixture reproduction, corroborating each other):

- Mid-playback the player **rebuilds the SourceBuffer or re-appends an init segment**, and the new batch's `tfdt` (decode time) **restarts from 0**.
  The old implementation concatenated the two batches directly ⇒ the output MP4's timeline **goes backwards**; players freeze the picture at the regression point (audio keeps going),
  and everything after the regression is effectively swallowed ⇒ "missing minutes".
- The old completion check only looked at the end of `video.buffered` ⇒ if the player claimed it had buffered to the end, the extension reported "complete" — **without actually having captured it**.

**What v1.2.0 did**:

1. **Generations + rebasing** (`xg-timeline.js`): generation key = `MediaSource index : SourceBuffer index`;
   a sudden `tfdt` regression within the same buffer also counts as a new generation. New-generation segments are shifted back onto the original timeline by "playhead / covered position" —
   only the `tfdt` value changes, **box sizes stay the same** ⇒ no re-encoding, no `moof` rewriting.
2. **Completion = real coverage**: per-track continuous coverage and gaps computed from segment starts; complete only when coverage reaches the end with no gaps.
   New "coverage / gaps" line and "Fill gaps" button in the popup; **incomplete is reported as incomplete**, no more false "complete".
3. **Turbo strategy: jump only when stuck**: jump to 1.5 s **inside** the buffered frontier only after the playhead has been still for 1.5 s, preferring gap fills,
   reducing interruptions of segments the player is downloading (v1.1.0 jumped every 400 ms — the main cause of players rebuilding buffers mid-stream).
4. **Auto-drop the next part**: if the player auto-advances to the next part after this one is captured (new segments' timeline also restarts from 0),
   those segments are dropped instead of polluting the end of the output.
   Three independent signals (any one suffices): the URL's `?p=` parameter changed, `<video>.duration` changed
   (observed 744 s → 773 s), or the playhead was reset to the start while we had already captured near the end.
   None of the three holds when the same video rebuilds its `MediaSource` mid-stream, so legitimate rebuilds are not killed.
   Once determined, this part's duration is **frozen** (only same-video micro-adjustments ≤ max(1 s, 1%) allowed),
   so the next part's duration cannot skew the "fully captured" verdict or the file name.
5. **Timeline guard (mux-time safety net)**: after muxing, each track's segment `tfdt` monotonicity is checked. On a regression:
   - track **already covered to the end** ⇒ this is a duplicate / next-part opening, **drop** it;
   - track **not yet covered to the end** ⇒ **rebase** onto the chain tail (only the `tfdt` value changes, box sizes unchanged).
   Guard results are recorded in the mux stats' `guard` field (`dropped` / `rebased` / `notes`).
6. **Two download-landing pitfalls**:
   - The download-bridge iframe must not use `visibility:hidden` / off-screen positioning — Chrome throttles "occluded" frames,
     and download finalization (renaming `.crdownload` to `.mp4` after the blob reaches EOF) depends on that frame's callbacks;
     throttling delayed landing by minutes. Changed to 1px + `opacity:0`: visually invisible, not throttled.
   - "Saved" in the popup means **the download was initiated**; the file may land tens of seconds to minutes later.
     If you don't see the file, check for a `.crdownload` in the download directory before re-saving.

Also fixed three box-parsing defects: `mdhd` timescale read 4 bytes off; `tfdt` version flag misread, truncating 64-bit timestamps;
post-mux `moof` `tfhd` track_ID not updated along with `trak` (audio segments decoded as video).

## Acceptance

Offline self-check fixtures (self-made samples, good and bad samples each run once, no site access):

- `scripts/33-timeline-fixture.js` — timeline generations/rebasing: 11 paths, including bad samples
- `scripts/39-guard-fixture.js` — mux-time timeline guard: good / bad / guard-off negative control
- `scripts/42-switch-fixture.js` — part-switch detection: 12 cases, including negative controls
- `scripts/40-merge-repro.js` — offline guard re-verification on real output bytes: regression points 2 → 0
- `scripts/46-container-fixture.js` — container detection + gate predicate: 21 cases, good/bad samples and negative controls (v1.4.0)

Real-page capture and e2e (require a real browser environment; run records in the handoff):

- `scripts/24-site-capture-export.py` — real-page capture export (Dedao / Bilibili / YouTube)
- `scripts/35-bili-e2e.py` — Bilibili real-page e2e: turbo full capture + save + ffmpeg verification
- `scripts/45-yt-merge-repro.js` — offline reproduction of the mixed-container issue from #24's real YouTube bytes
- `scripts/47-yt-e2e.py` — YouTube real-page e2e: criterion A no autoplay-next, criterion B clear container-gate error (v1.4.0)

Detailed status (verified / inferred / unverified): [`../docs/验证记录.md`](../docs/验证记录.md)
and [`../docs/handoff-xg-video-saver.md`](../docs/handoff-xg-video-saver.md).

## Known limitations

- Only **MSE** (`MediaSource`) playback is supported; plain `<video src="xxx.mp4">` direct sources cannot be captured
  (observed: local direct-link page playing, `appends=0`, the extension produces no segments)
- Only **fragmented MP4** segments: `merge.js` recognizes `moov/moof/mdat/styp/sidx/free/emsg` only.
  **WebM/Matroska (EBML) segments**: since v1.4.0 they are detected per chunk during capture; when a track is confirmed WebM the popup disables saving,
  turbo aborts immediately, and a clear "cannot mux" error is shown (no more misleading "no moov found").
  YouTube mixed containers (video MP4/AV1 + audio WebM/Opus) are supported since v1.5.0: Opus packets are re-wrapped into MP4 (Opus-in-MP4) before muxing; since v1.5.1 such tracks no longer block turbo.
  Residual limitation: other non-fMP4 containers not identified as webm (e.g. MPEG-TS) also lack `tfdt`, so coverage stays 0
  and turbo may still spin — the gate blocks only **confirmed** webm; the muxer provides the fallback error at save time
- True DRM (Widevine/FairPlay, CENC) pages: `appendBuffer` receives **ciphertext**; this extension does not decrypt and cannot produce a playable file
- You can only capture what the site delivers: logged out / preview-only sessions yield only the preview portion
- Turbo relies on the page's `<video>` element; if the player hides `<video>` in a cross-origin iframe, data capture still works (`all_frames`) but turbo may not
- During turbo the page keeps playing at high speed — normal; **autoplay-next is blocked while capture is active** (v1.4.0, allowed again after saving);
  after saving, only the playback speed is restored, the playhead is not rewound
- Capture requires the page to actually load the data (subject to site bandwidth and player buffering strategy)

## Compliance

- This tool only captures content **your current account is entitled to watch**, for personal offline study / review
- Do not use it to bypass paywalls, redistribute copyrighted content, or for any commercial purpose
- Verify the copyright ownership and the site's terms for your target content before use
