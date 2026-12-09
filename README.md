<a id="top"></a>

<p align="center">
  <img src="assets/poster.jpg" alt="FluxVideoDL 宣传海报：网页能播的视频，原样存成 MP4" width="100%">
</p>

# FluxVideoDL

**把网页里正在播的视频，原样存成一个能离线播放的 MP4。**

一句话解释：网页上能播的视频，FluxVideoDL 就能把它收下来变成文件。

中文 | [English](#english)

---

## 一、这东西能干嘛

你在浏览器里看一节课、一场直播回放、一个公开视频，看得挺顺手，但你想：

- 存到自己电脑里，**断网也能看**；
- 反复回看某一段；
- 给自己留一份离线笔记的素材。

FluxVideoDL 就是干这件事的：它不重新下载一遍，而是**在浏览器已经在播放的时候，顺手把流下来的视频碎片收好**，最后帮你拼成一个正常的 MP4 文件。

一句话对照表：

| 你想要的 | FluxVideoDL 做的 |
|---|---|
| 存成文件 | 把视频流拼成一个双轨 MP4，丢进下载目录 |
| 画质不打折 | **不重新编码**，视频流和音频流原样搬运 |
| 知道抓全了没 | 实时显示"覆盖到第几秒 / 有几处缺口" |
| 少的那段补上 | 一键"补抓缺口"，只补没抓到的部分 |

---

## 二、它是怎么做到的（原理，说人话）

浏览器播网络视频，一般不是一次性把整个文件下完，而是**切成很多小碎片，一块一块喂给播放器**。这条流水线在浏览器里叫 **MSE**（Media Source Extensions）。

FluxVideoDL 就站在这条流水线旁边：

1. 在视频刚要播的时候，钩住"往播放器里送碎片"那个接口；
2. 把送出来的碎片**原样收下来**（存进内存/IndexedDB）；
3. 收够了以后，在本地把这些碎片按轨道拼起来，重新写一个 MP4 的"目录"（moov），得到成品文件；
4. 交给你下载。

两个关键点：

- **不重新编码**。视频和音频的编码原样保留（常见 H.264 + AAC），字节级搬运，所以不花时间、不掉画质。
- **只收浏览器自己已经解出来的明文**。它不碰加密算法、不伪造授权请求、不解密 DRM 内容。浏览器能播，插件才收得到；浏览器拿的是密文，插件也不会去破。

---

## 三、四个实在的优势

**1. 不重编码，画质和音质不打折**
不是"下载后再转码"，是把流拼起来就完事。1080p 的源，出来的还是 1080p。

**2. 不绑定某一个网站**
它抓的是**浏览器的播放机制**，不是某个站点的私有接口。判断能不能用，只看三条跟网站无关的条件：

- 视频走的是 MSE（控制台里 `video.currentSrc` 以 `blob:` 开头）；
- 分片是碎片化 MP4（里面有 `moov`/`moof`/`mdat` 这些盒子）；
- 送到播放器的数据是明文（`video.mediaKeys` 是 `false` 或空）。

三条都满足，基本就能抓。

**v1.5.3 起又多支持一类**：有的网站不把视频切片，而是把**一个完整的 MP4 文件**直接交给播放器（例如益企慧的课程视频）。这类不用收碎片——扩展用浏览器自己的下载功能，把**整个文件原样另存**：画面声音和原视频一模一样，不用等播放完，也不存在「缺口」问题。

**3. 老实告诉你抓全了没**
以前不少工具只会在那儿喊"下载完成"，结果打开一看缺了三分钟。FluxVideoDL 的面板上有一行 **"覆盖 / 缺口"**：视频轨和音频轨各覆盖到第几秒、发现几处断档，实时更新。覆盖到片尾且一处缺口都没有，才会提示抓完整。**不完整就如实说不完整**，还能一键"补抓缺口"只补那一段。

**4. 全程在你电脑上**
碎片在你浏览器的本地环境里收、在本地拼、落地成本地文件。不上传、不经过任何第三方服务器。

---

## 四、五分钟学会用

### 第 1 步：装上

1. 打开 [Releases 页面](https://github.com/kizemo/FluxVideoDL/releases)，下载列表里最上面那个 `fluxvideodl-v*.zip`；
2. 解压，得到一个 `FluxVideoDL-v*` 文件夹（`*` 是版本号，以页面显示为准）；
3. 打开 `edge://extensions`（Chrome 是 `chrome://extensions`）；
4. 右上角打开「**开发人员模式**」；
5. 点「**加载解压缩的扩展**」，选中刚才解压出来的 `FluxVideoDL-v*` 文件夹；
6. 建议把它的图标拖到工具栏上固定住。

> 需要 Edge / Chrome **111 及以上**（扩展用了 `world: "MAIN"` 的内容脚本）。本机验证环境：Edge 156。

### 第 2 步：抓

1. 打开你要保存的视频页面，**点一下让它开始播**（不播是抓不到的）；
2. 点工具栏上的「FluxVideoDL」图标，面板会显示：
   - 视频轨 / 音频轨：已经收到多少字节、几段碎片、**容器格式（fMP4 / WebM / 未知封装）**
   - 时长、分辨率、当前播到哪、缓冲到哪
   - **覆盖 / 缺口**：够不够全
   - **已拦自动连播 N 次**：抓取期间插件替你挡下的自动连播次数
3. 想抓**完整**的一集，点「**加速抓全片（16×）**」。
   - 页面会以 16 倍速往前走，这是正常的；
   - 它只在**真的卡住**（播放头 1.5 秒不动）时，才把播放头往回挪一点，避免打断播放器正在下的碎片；
   - 如果该站分片不是纯 fMP4（例如音频轨是 WebM），加速会被闸门直接拦下并说明原因，不会空转。
4. 面板提示"缺 N 处"→ 点「**补抓缺口**」，专门补那一段，补完再存；
5. 点「**保存为 MP4**」，文件直接落在浏览器的下载目录。
   - 想自己选位置，就勾上弹窗底部的「保存时弹出『另存为』对话框」。
   - 面板红字提示「该站分片不是纯 MP4(fMP4)，无法合轨」时保存按钮会禁用：**视频轨**必须是 fMP4。音频轨即使是 WebM/Opus 也能存——保存时自动重封装成 MP4/Opus（YouTube 就是这一类），详见第六节。

> 抓取期间（有分片且未保存）插件会**拦住自动连播**：播到片尾不会自动跳到列表里的下一个视频。保存完成后放行。手动翻页/跳转不受影响。

### 第 3 步：看结果

成品是**一个 MP4 文件**，视频 + 音频两条轨都在（常见 H.264 + AAC，编码原样保留），普通播放器直接能播。YouTube 这类站点成品里的音频是 **MP4 里的 Opus**：VLC / PotPlayer / mpv / ffmpeg / 浏览器都正常；个别播放器（如 QuickTime）对 MP4-Opus 支持不全可能没声音，换播放器即可，文件没坏。

文件名长这样：`发刊词｜从零开始…_1920x1080_912s_366seg_1730000000000.mp4`
（标题 _ 分辨率 _ 时长 _ 段数 _ 时间戳）

> 小提示：面板提示"已保存"指的是**下载已经发起**，文件真正落盘可能还要几十秒。没看到文件时，先看看下载目录里是不是有个 `.crdownload` 的临时文件，别急着重存一次。

---

## 五、3 秒判断"这个视频能不能抓"

在视频所在页面按 `F12` 打开控制台，粘这一行回车：

```js
const v = document.querySelector('video'); [v.currentSrc.startsWith('blob:'), v.mediaKeys]
```

- 第一个是 `true` → 走 MSE，机制上能抓；
- 第二个是 `false`（或 `undefined`）→ 没有真 DRM，抓到的是明文。

两个都对，基本就能用 FluxVideoDL。再看面板上的容器标签：**视频轨是 fMP4** 就能合轨；音频轨是 WebM/Opus 的会在保存时重封装成 MP4/Opus，不影响保存。

注意：这条命令只测「切片播放」那一类。第一个是 `false` 也别急着判不支持——**v1.5.3 起，直接播完整 MP4 文件的网站同样能整文件另存**。最省事的判断是直接点扩展图标看面板：显示「直链 MP4（整文件另存）」→ 整文件另存；显示视频/音频轨碎片信息 → 走碎片抓取；显示「未检测到视频轨和音频轨」→ 该站暂不支持。

---

## 六、适用平台举例（实测）

不维护"支持站点名单"——能不能存只看播放方式（第五节）：「切片播放」收碎片合轨，「完整 MP4 文件直接播」整文件原样另存。下面是几个有实测证据的例子：

| 平台 | 实测结果 | 说明 |
|---|---|---|
| **得到**（aiquan.dedao.cn 课程） | ✅ 完整捕获 + 合轨为可播放 MP4 | 课程走火山引擎 VOD DASH（fMP4），CDN 分发层是**私有加密容器**：传统 m3u8 抓包下载必然花屏。FluxVideoDL 取播放器解密后的明文，成品正常——匿名试看与登录态全片均通过 ffmpeg 完整解码校验（rc=0）。 |
| **小鹅通课程**（登录后的 H5 播放页） | ✅ 完整捕获 + 合轨为可播放 MP4（用户真机实测） | 课程播放器同样把分片喂给浏览器 MSE，属第五节那套机制的正常适用面，不依赖任何站点名单。**证据来源：维护者在自有课程上的真机实测，本仓库未复测**（没有可复现的公开样片）；某门课若只能在 App 内播放、或走真 DRM，仍先用第五节那两行判据自测。机制见下方简述。 |
| **哔哩哔哩**（www.bilibili.com） | ✅ 完整捕获 + 合轨（自动化 e2e 验收） | DASH fMP4，常见 H.264 + AAC。多 P 视频有换片检测与时长冻结，进入下一 P 的分片不会混进成品。 |
| **YouTube**（www.youtube.com） | ✅ 完整捕获 + 合轨为可播放 MP4（v1.5.1 起） | 实测普通视频无 DRM（`mediaKeys=false`），明文分片能收到。YouTube 是**混合封装**：视频轨 fMP4（AV1 / H.264），音频轨 WebM/Opus——音频轨没有 `moov`。v1.5.0 起把 Opus 包原样重封装进 MP4（Opus-in-MP4，**不重编码**），再与视频轨合成一个文件。通俗原理见下方。 |
| **益企慧**（www.iyiqihui.com 课程） | ✅ 整文件另存 MP4（v1.5.3 起，自动化验收 + 用户真机实测） | 该站不把视频切片，直接把完整 MP4 文件交给播放器。扩展用浏览器下载把整个文件原样另存：不重编码、不掉画质、不用等播放完。实测样片约 75 分钟 / 1080p / 约 378MB。 |
| 其他站点 | 按播放方式自行判断 | 切片播放：MSE + fMP4 + 明文三条都满足即可抓；完整 MP4 文件直接播：面板显示「直链 MP4（整文件另存）」即可整文件另存。 |

### YouTube 是怎么抓下来的（通俗版）

1. **守在喂数据的门口。** 播放器不会一次性下载整片，而是把片子切成几秒一小块，一块块交给浏览器的播放接口（`SourceBuffer.appendBuffer`）。插件就装在这个接口上，来一块收一块——收到的是浏览器马上要拿去播的**明文**（这一步在站点解密之后，不是破解）。
2. **两条轨封装不一样，多做一道搬运。** 视频轨是 MP4（AV1 或 H.264），音频轨却是 WebM（Opus）；WebM 里没有 MP4 那种目录结构，直接拼会失败。所以保存时插件把音频那一包包 Opus **原样搬进 MP4 的壳**（Opus-in-MP4，一个采样都没重编码），再跟视频轨合成一个文件。
3. **要全片就 16 倍速跑一遍。** 点「加速抓全片」，插件把播放速度提到 16×，播放器为了跟上就得连续取分片，插件顺势收全。只有播放头**真的**卡住 1.5 秒不动时，才把播放头往回挪一点，避免打断播放器手里正在处理的碎片。
4. **收齐了没有，如实说。** 面板按「已覆盖到第几秒 + 有几处断档」算账，不完整就明说，还能一键补抓缺口。音频轨的起点按整块 Cluster 记（YouTube 实测约 10 秒一块），所以音频的覆盖数字比视频粗一些，这是估算粒度，不是缺了一段。

### 小鹅通课程为什么也能抓（一句话版）

小鹅通的网页播放器走的是和得到、B 站同一条路：片子被切片，由播放器自己解密，再一块块喂给浏览器的 MSE。插件守的就是最后这道门，收的是**马上要上屏的明文**——不需要先拿到播放列表，不用管分片地址有没有签名或时效，也就不会踩上「下回来的其实是密文」那个坑。

前提没变：浏览器里能正常播放，并且没有真 DRM（`video.mediaKeys` 为空）。只能在 App 内播放的课、以及走 Widevine 的课，插件抓不到，也不去破。

---

## 七、为什么传统 m3u8 下载会花屏，而这里不会

### 花屏是怎么来的

不少站点（例如得到课程）在 CDN 分发层对视频分片做了**私有加密**：直接抓 m3u8 播放列表、把分片下下来，拿到的是**密文**。传统 m3u8 下载插件（猫抓类嗅探工具）把这些密文分片原样拼接成文件，播放器解不出来 → **花屏、绿屏、马赛克**。有的站点还对播放列表地址做签名校验，换个格式参数直接 401。

### FluxVideoDL 为什么不花屏

浏览器要正常播放，就**必须先把这些分片解密**——站点自己的播放器 JS 完成解密，再把**明文**喂给 MSE。FluxVideoDL 钩住的正是「喂给播放器」这个接口（`SourceBuffer.appendBuffer`），收下来的是**解密之后的明文**。所以成品天然能正常播放。

**这不是破解加密**：插件不碰加密算法、不伪造授权、不解密任何内容，只是站在解密环节的下游收明文。浏览器能播，插件才收得到；浏览器拿到的是密文，插件也收不到可用的东西。

### 边界：真 DRM 不支持

如果站点走的是浏览器 EME 真 DRM（Widevine / FairPlay / CENC），解密在闭源 CDM 内部完成，喂给 MSE 的仍是密文——这种页面 `video.mediaKeys` 非空，FluxVideoDL 抓不到可播放内容，也**不尝试**破解。得到课程不属于这一类（实测 `mediaKeys=false`，解密在播放器侧完成），所以能抓。

---

## 八、与常见下载工具的对比

| 工具类型 | 代表 | 原理 | 在加密站点上的表现 | FluxVideoDL 的差异 |
|---|---|---|---|---|
| m3u8 嗅探下载 | 猫抓 / FetchV / N_m3u8DL-RE 等 | 嗅探播放列表地址，直接从 CDN 拉分片 | 拉到密文 → 花屏；签名地址改参数 → 401 | 取播放器解密后的明文，不花屏 |
| 服务端直拉 | yt-dlp / you-get | 模拟客户端请求站点接口 | 依赖接口逆向，站点改版即失效；私有加密容器拿不到明文 | 不逆向接口，浏览器能播就能收；登录态天然可用 |
| 录屏 | OBS / EV 录屏等 | 实时录屏 + 重编码 | 不受加密影响，但耗时等于片长、画质有损 | 16× 加速抓取、不重编码、原画质 |
| DRM 去除类 | 各类「解密下载」工具 | 逆向 CDM / 提取密钥 | 法律与稳定性风险 | 明确不做 DRM，只收明文 |

诚实说明：

- 对比基于各类工具的**公开实现路线**，不是逐项实测。
- **YouTube 上 yt-dlp 依然更全面**（服务端直拉、分辨率/格式/字幕任选、可续传）。FluxVideoDL 从 v1.5.1 起也能把 YouTube 存成可播放 MP4，但它是「跟着播放器收」：站点推多高就收多高，不提供分辨率/字幕挑选。FluxVideoDL 的主场仍是「浏览器能播、但服务端拉不到或拉到的是密文」的站点（例如得到课程的私有加密容器）。
- FluxVideoDL 独有的实在优势：覆盖/缺口如实报告 + 一键补抓、不重编码、全程本地、抓取期间拦自动连播、音频轨 WebM/Opus 自动重封装（v1.5.0）、不支持的封装格式明确报错不空转（v1.4.0）。

---

## 九、已知限制（说在前面，不让你白折腾）

- **不再只限「切片播放」**。v1.5.3 起也支持把**完整 MP4 文件**直接交给播放器的网站（例如益企慧）：用浏览器下载整文件原样另存，不用收碎片。切片播放（MSE）的视频仍走碎片抓取 + 合轨。抓不到的：真 DRM 内容（见下条），以及播放器既不走 MSE、也不暴露完整视频文件地址的页面。
- **视频轨必须是碎片化 MP4（fMP4）**（分片里有 `moov`/`moof`/`mdat`）。HLS 的 `.ts` 分片、WebM/Matroska **视频**轨合不了轨；**音频**轨是 WebM/Opus 时自 v1.5.0 起会自动重封装进 MP4（YouTube 就靠这条）。v1.4.0 起：面板直接标明每轨容器（fMP4 / WebM / 未知封装）；视频轨确认为 WebM 时**禁用保存按钮**并给出明确原因，加速也会被同一闸门拦下（不再空转），报错不再是误导性的「找不到 moov」。
- **MP4 里的 Opus 不是所有播放器都认**：YouTube 成品音频是 Opus（不重编码，音质无损），VLC / PotPlayer / mpv / ffmpeg / 浏览器都正常；QuickTime 等可能没声音，换播放器即可，文件没坏。
- **抓取期间禁止自动连播**（v1.4.0）：有分片且未保存时，插件拦截 `ended` 事件并在片尾前 0.35 秒主动暂停，防止自动跳到列表下一个视频把分片混进成品；保存完成后放行连播。手动翻页/跳转不拦。
- **真 DRM（Widevine / FairPlay / CENC）不解**。那种页面送到插件手里的是密文，本工具不碰，也不出可播放文件。
- **站点放多少，才能存多少**。未登录或试看时站点只推预览片段，成品就只有预览那一段——这不是插件能绕过的。
- **未登录时的完整时长上限未知**（插件不绕站点限制）。
- 如果播放器把 `<video>` 藏在**跨域 iframe** 里，数据照样能抓到（插件对所有 frame 生效），但"加速"可能不生效。
- 抓取速度受**站点带宽和播放器缓冲策略**影响，网络慢就得等。

---

## 十、给谁用

✅ 适合：自己买了课 / 自己有权限看的内容，想离线复习；公开课、公开视频；需要留存一份自己有权观看的素材。

❌ 不适合：想拿来看没付费的片子；想二次传播；需要破解加密才能看的内容。

---

## 十一、合规提示

- 本工具只捕获**你当前账号有权观看**的内容，仅用于个人离线学习 / 离线复习。
- 不用于绕过付费墙、不伪造授权请求、不做 DRM 逆向、不传播受版权保护的内容、不用于任何商业用途。
- 使用前请自行确认目标内容的版权归属与站点条款。**责任在你。**

---

## 十二、开发者：目录结构

```
extension/            扩展本体（MV3，Edge / Chrome 111+）
  manifest.json         清单
  capture-main.js       MAIN world：钩 MediaSource / appendBuffer，转发明文碎片
  content.js            ISOLATED world：累积碎片、探测 video、加速、合轨、发起下载
  merge.js              纯 JS 合轨器：重写 moov（双 trak + 双 trex），按轨拼分片
  xg-timeline.js        纯 JS 时间轴模块：分代判定 / 重定基 / 覆盖核算
  bridge.html bridge.js 扩展域隐藏 iframe：把合并后的字节落地成文件
  background.js         Service Worker：汇总各 frame 状态、转发动作
  popup.*               弹窗界面
scripts/             离线自检夹具（自己造样本，好/坏样本各跑一遍）
docs/                技术说明与验证记录
evidence/fixture/    夹具跑出来的报告（JSON）
```

### 自己跑一遍验证

仓库带了一套**离线自检夹具**，用自己造的 MP4 样本验证核心逻辑，不需要真网站、不需要登录：

```powershell
node scripts/33-timeline-fixture.js   # 时间轴分代/重定基：11 条路径，含坏样本
node scripts/39-guard-fixture.js       # 合轨期时间轴守卫：好样本 / 坏样本 / 关守卫负控
node scripts/42-switch-fixture.js      # 换片判定：12 条，含负控
node scripts/46-container-fixture.js   # 容器判别 + 合轨闸门：21 条，含负控
node scripts/36-analyze-mp4.js <某个.mp4>   # 看一个 MP4 的轨道/时间轴
```

每条夹具都是"好样本该绿、坏样本必须红"成对跑，报告写在 `evidence/fixture/`。
细节和当前验证状态见 [`docs/验证记录.md`](docs/验证记录.md)。

---

## 许可

MIT，见 [LICENSE](LICENSE)。

---

<a id="english"></a>

# English

[中文](#top) | English

**Save the video playing in your web page as an offline-playable MP4, byte-for-byte.**

In one line: if a video plays in your browser, FluxVideoDL can collect it into a file.

---

## 1. What it does

You're watching a course, a livestream replay, or a public video in your browser, and you want to:

- keep it on your computer so you can **watch offline**;
- replay a particular section over and over;
- archive material you're entitled to watch for offline notes.

FluxVideoDL does exactly that: instead of re-downloading the video, it **collects the fragments the browser is already streaming while playback happens**, then assembles them into a normal MP4 file.

| You want | FluxVideoDL does |
|---|---|
| A file | Assembles the streams into a dual-track MP4 in your download folder |
| No quality loss | **No re-encoding** — video and audio bytes are carried over as-is |
| To know if it's complete | Live "covered up to second N / how many gaps" readout |
| To fill missing parts | One-click "re-capture gaps" for only the missing sections |

---

## 2. How it works (in plain language)

Browsers usually don't download a whole video file at once. They **cut it into small fragments and feed them to the player piece by piece**. This pipeline is called **MSE** (Media Source Extensions).

FluxVideoDL stands beside that pipeline:

1. When the video is about to play, it hooks the "feed fragments to the player" interface;
2. It **collects the fragments as-is** (in memory / IndexedDB);
3. Once enough is collected, it assembles them per track locally and rewrites the MP4 "index" (moov) to produce the final file;
4. Hands it to you as a download.

Two key points:

- **No re-encoding.** Video and audio codecs are preserved as-is (commonly H.264 + AAC), byte-level carry-over — so it's fast and lossless.
- **It only collects the plaintext the browser itself has already decoded.** It does not touch encryption algorithms, forge license requests, or decrypt DRM content. If the browser can play it, the extension can collect it; if the browser receives ciphertext, the extension won't try to break it.

---

## 3. Four real advantages

**1. No re-encoding — no quality loss**
Not "download then transcode"; just assemble the streams. A 1080p source stays 1080p.

**2. Not tied to any specific website**
It captures the **browser's playback mechanism**, not a site's private API. Whether it works depends on three site-agnostic conditions:

- The video uses MSE (`video.currentSrc` starts with `blob:` in the console);
- Fragments are fragmented MP4 (containing `moov`/`moof`/`mdat` boxes);
- Data fed to the player is plaintext (`video.mediaKeys` is `false` or empty).

All three met → it generally works.

**Since v1.5.3 one more category works**: some sites don't slice the video at all — they hand a **complete MP4 file** straight to the player (e.g. Yiqihui course videos). For those, no fragment collection is needed: the extension **saves the whole file as-is** through the browser's own download. Same picture and sound as the original, no need to wait for playback to finish, and no gaps to worry about.

**3. Honestly tells you whether it's complete**
Many tools just shout "download complete" while the file is missing three minutes. FluxVideoDL's panel has a **"coverage / gaps"** line: per-track covered seconds and gap count, updated live. Only when coverage reaches the end with zero gaps does it report complete. **Incomplete is reported as incomplete**, and one-click "re-capture gaps" fills only the missing part.

**4. Everything stays on your computer**
Fragments are collected in your browser's local environment, assembled locally, and saved as a local file. Nothing is uploaded; no third-party server is involved.

---

## 4. Learn it in five minutes

### Step 1: Install

1. Open the [Releases page](https://github.com/kizemo/FluxVideoDL/releases) and download the topmost `fluxvideodl-v*.zip`;
2. Unzip to get a `FluxVideoDL-v*` folder (`*` is the version shown on that page);
3. Open `edge://extensions` (or `chrome://extensions` in Chrome);
4. Turn on **Developer mode** (top right);
5. Click **Load unpacked** and select the extracted `FluxVideoDL-v*` folder;
6. Pin the icon to the toolbar.

> Requires Edge / Chrome **111+** (the extension uses `world: "MAIN"` content scripts). Verified locally on Edge 156.

### Step 2: Capture

1. Open the video page and **press play** (no playback → no capture);
2. Click the FluxVideoDL toolbar icon. The panel shows:
   - Video / audio track: bytes and fragment counts received, **container format (fMP4 / WebM / unknown)**
   - Duration, resolution, current position, buffered position
   - **Coverage / gaps**: whether it's complete
   - **Auto-play blocked N times**: how many auto-advances the extension intercepted during capture
3. For a **complete** episode, click **Turbo capture (16×)**.
   - The page plays at 16× — that's normal;
   - It only nudges the playhead back when **truly stuck** (playhead frozen for 1.5 s), to avoid interrupting fragments the player is downloading;
   - If the site's fragments aren't pure fMP4 (e.g. audio track is WebM), the gate blocks turbo immediately with a clear reason — no idle spinning.
4. Panel says "N gaps" → click **Re-capture gaps**, then save;
5. Click **Save as MP4** — the file lands in your browser's download folder.
   - To choose the location, tick "Show 'Save As' dialog" at the bottom of the popup.
   - A red "fragments are not pure MP4 (fMP4), cannot merge" warning disables saving: the **video track** must be fMP4. A WebM/Opus audio track is fine — it is re-wrapped into MP4/Opus at save time (YouTube), see Section 6.

> During capture (fragments present and not yet saved), the extension **blocks auto-play**: reaching the end won't auto-advance to the next video in the list. After saving, auto-play is allowed again. Manual navigation is unaffected.

### Step 3: Check the result

The output is **one MP4 file** with both video and audio tracks (commonly H.264 + AAC, codecs preserved), playable in any normal player. On sites like YouTube the audio inside is **Opus in MP4**: VLC / PotPlayer / mpv / ffmpeg / browsers handle it; a few players (QuickTime) do not support MP4-Opus and may stay silent — switch player, the file is fine.

Filename looks like: `Title_1920x1080_912s_366seg_1730000000000.mp4`
(title _ resolution _ duration _ segment count _ timestamp)

> Tip: "Saved" in the panel means **the download has started**; the file may take tens of seconds to land on disk. If you don't see it, check for a `.crdownload` temp file in the download folder before re-saving.

---

## 5. Decide in 3 seconds whether a video is capturable

On the video page press `F12`, paste this line into the console and hit Enter:

```js
const v = document.querySelector('video'); [v.currentSrc.startsWith('blob:'), v.mediaKeys]
```

- First is `true` → MSE, mechanically capturable;
- Second is `false` (or `undefined`) → no real DRM, what you capture is plaintext.

Both correct → FluxVideoDL generally works. Then check the panel container labels: a **fMP4 video track** is what merging needs; a WebM/Opus audio track is re-wrapped to MP4/Opus at save time and does not block saving.

Note: this command only tests the "sliced playback" category. A `false` first value does not mean unsupported — **since v1.5.3, sites that play a complete MP4 file directly can also be saved whole**. The easiest check is the extension panel itself: a direct-link MP4 (whole-file save) notice → whole-file save; track/fragment info → fragment capture; "video/audio tracks not detected" → the site is not supported yet.

---

## 6. Platform examples (tested)

No "supported sites list" is maintained — whether a video can be saved depends only on how the site plays it (Section 5): sliced playback is collected and merged; a complete MP4 file played directly is saved whole. Examples with first-hand evidence:

| Platform | Tested result | Notes |
|---|---|---|
| **Dedao** (aiquan.dedao.cn courses) | ✅ Full capture + merged into playable MP4 | Courses use Volcano Engine VOD DASH (fMP4) with a **private encrypted container at the CDN layer**: traditional m3u8 sniffing downloads produce garbled video. FluxVideoDL takes the player-decrypted plaintext; output plays normally — both anonymous preview and logged-in full video passed complete ffmpeg decode verification (rc=0). |
| **Xiaoe-Tech courses** (小鹅通, H5 player after sign-in) | ✅ Full capture + merged into playable MP4 (maintainer's real-course test) | The course player also feeds fragments into the browser's MSE — the ordinary reach of the Section 5 mechanism, independent of any site list. **Evidence: the maintainer's own test on a real course; not re-tested in this repository** (no reproducible public sample). A course that only plays inside its app, or uses real DRM, still needs the two-line check in Section 5 first. Mechanism note below. |
| **Bilibili** (www.bilibili.com) | ✅ Full capture + merge (automated e2e acceptance) | DASH fMP4, commonly H.264 + AAC. Multi-part videos have part-switch detection and duration freezing; next-part fragments don't contaminate the output. |
| **YouTube** (www.youtube.com) | ✅ Full capture + merged into playable MP4 (since v1.5.1) | Tested ordinary videos have no DRM (`mediaKeys=false`) and plaintext fragments are collected. YouTube uses **mixed containers**: video fMP4 (AV1 / H.264), audio WebM/Opus — the audio track has no `moov`. Since v1.5.0 the Opus packets are re-wrapped into MP4 as-is (Opus-in-MP4, **no re-encoding**), then muxed with the video track. Plain-language walkthrough below. |
| **Yiqihui** (www.iyiqihui.com courses) | ✅ Whole-file save as MP4 (since v1.5.3, automated acceptance + maintainer's real-device test) | The site hands a complete MP4 file straight to the player (no slicing). The extension saves the whole file as-is via the browser download: no re-encoding, no quality loss, no need to wait for playback to finish. Test sample: ~75 min, 1080p, ~378 MB. |
| Other sites | Judge by the playback style | Sliced playback: MSE + fMP4 + plaintext → capturable. Complete MP4 file played directly: the panel's direct-link notice → whole-file save. |

### How YouTube capture works (plain language)

1. **Stand at the doorway where data is fed.** The player does not download the whole file at once; it slices the video into a few-seconds chunks and hands them one by one to the browser playback interface (`SourceBuffer.appendBuffer`). FluxVideoDL hooks exactly that interface and collects each chunk — the **plaintext** the browser is about to play (downstream of the site decryption, not breaking it).
2. **Two tracks, two containers, one extra move.** The video track is MP4 (AV1 or H.264) while the audio track is WebM (Opus); WebM lacks the MP4 directory structure, so plain concatenation fails. At save time the extension moves each Opus packet **into an MP4 shell unchanged** (Opus-in-MP4, not a single sample re-encoded), then muxes it with the video track into one file.
3. **For the whole thing, run at 16x.** Turbo capture sets playback to 16x so the player keeps requesting fragments and the extension collects them all. Only when the playhead is **truly** stuck for 1.5 s does it nudge back slightly, to avoid interrupting the fragment the player is handling.
4. **Report completeness honestly.** The panel tracks "covered up to second N, with M gaps" and says so when incomplete, with one-click gap re-capture. Audio start points are recorded per Cluster (about 10 s each on YouTube), so the audio coverage figure is coarser than video — that is estimate granularity, not a missing section.

### Why Xiaoe-Tech courses work too (short version)

Xiaoe-Tech's web player takes the same route as Dedao and Bilibili: the video is sliced, decrypted by the player itself, then handed chunk by chunk to the browser's MSE. FluxVideoDL hooks that last doorway and collects the **plaintext about to be displayed** — it never needs the playlist, never deals with signed or time-limited segment URLs, and therefore never hits the "what I downloaded is ciphertext" trap.

The preconditions are unchanged: it must play in the browser, and there must be no real DRM (`video.mediaKeys` empty). Courses that only play inside their app, or that use Widevine, are out of reach — and are not attempted.

---

## 7. Why traditional m3u8 downloads produce garbled video — and this doesn't

### Where the garbling comes from

Many sites (e.g. Dedao courses) apply **private encryption to video fragments at the CDN layer**: grabbing the m3u8 playlist and downloading the fragments yields **ciphertext**. Traditional m3u8 download plugins (cat-catch-style sniffers) concatenate that ciphertext as-is; players can't decode it → **garbled screen, green screen, mosaic**. Some sites also sign the playlist URL — changing a format parameter returns 401.

### Why FluxVideoDL doesn't garble

To play normally, the browser **must decrypt those fragments first** — the site's own player JS completes decryption, then feeds **plaintext** to MSE. FluxVideoDL hooks exactly that "feed the player" interface (`SourceBuffer.appendBuffer`), collecting **post-decryption plaintext**. So the output naturally plays normally.

**This is not cracking encryption**: the extension doesn't touch encryption algorithms, forge licenses, or decrypt anything. It simply stands downstream of the decryption step and collects plaintext. If the browser can play it, the extension can collect it; if the browser receives ciphertext, the extension gets nothing usable.

### Boundary: real DRM is unsupported

If a site uses browser EME real DRM (Widevine / FairPlay / CENC), decryption happens inside a closed-source CDM and what's fed to MSE is still ciphertext — on such pages `video.mediaKeys` is non-empty, FluxVideoDL can't collect playable content, and **does not attempt** to break it. Dedao courses are not in this category (tested `mediaKeys=false`, decryption is player-side), so they work.

---

## 8. Comparison with common download tools

| Tool type | Examples | Mechanism | On encrypted sites | FluxVideoDL's difference |
|---|---|---|---|---|
| m3u8 sniff download | Cat-catch / FetchV / N_m3u8DL-RE etc. | Sniff playlist URL, pull fragments from CDN | Pulls ciphertext → garbled; signed URL parameter change → 401 | Takes player-decrypted plaintext, no garbling |
| Server-side direct pull | yt-dlp / you-get | Simulate client requests to site APIs | Depends on API reverse-engineering, breaks on site changes; can't get plaintext from private encrypted containers | No API reversing; if the browser plays it, it collects; login session naturally available |
| Screen recording | OBS / EV recorder etc. | Real-time screen capture + re-encoding | Unaffected by encryption, but takes real time and loses quality | 16× turbo capture, no re-encoding, original quality |
| DRM removal | Various "decrypt download" tools | Reverse CDM / extract keys | Legal and stability risks | Explicitly no DRM; plaintext only |

Honest notes:

- Comparison is based on each tool's **public implementation approach**, not item-by-item testing.
- **yt-dlp is still more complete on YouTube** (server-side pulling, any resolution/format/subtitle, resumable). Since v1.5.1 FluxVideoDL also saves YouTube as a playable MP4, but it captures through the player: whatever the site serves is what you get, with no resolution or subtitle picker. The home ground remains sites where the browser can play it but server-side pulling fails or yields ciphertext (e.g. the Dedao private encrypted container).
- FluxVideoDL practical advantages: honest coverage/gap reporting + one-click gap re-capture, no re-encoding, fully local, auto-play blocking during capture, automatic WebM/Opus audio re-wrapping (v1.5.0), and clear errors instead of idle spinning for unsupported containers (v1.4.0).

---

## 9. Known limitations (stated upfront so you don't waste time)

- **No longer MSE-only.** Since v1.5.3, sites that hand a **complete MP4 file** straight to the player (e.g. Yiqihui) are saved whole via the browser download — no fragment collection needed. Sliced (MSE) playback still uses fragment capture + merging. Still out of reach: real DRM content (below), and pages whose player neither uses MSE nor exposes a complete video file URL.
- **The video track must be fragmented MP4 (fMP4)** (fragments contain `moov`/`moof`/`mdat`). HLS `.ts` fragments and WebM/Matroska **video** tracks cannot be merged; a WebM/Opus **audio** track is automatically re-wrapped into MP4 since v1.5.0 (that is what makes YouTube work). Since v1.4.0: the panel labels each track container (fMP4 / WebM / unknown); a confirmed WebM video track **disables saving** with a clear reason, the same gate blocks turbo (no idle spinning), and the error is no longer the misleading "moov not found".
- **Opus in MP4 is not universal**: YouTube output audio is Opus (no re-encoding, no quality loss); VLC / PotPlayer / mpv / ffmpeg / browsers are fine, while QuickTime and a few others may stay silent — switch player, the file is not broken.
- **Auto-play blocked during capture** (v1.4.0): while fragments exist and aren't saved, the extension intercepts the `ended` event and proactively pauses 0.35 s before the end, preventing auto-advance to the next list video from contaminating the output; after saving, auto-play is allowed. Manual navigation isn't blocked.
- **Real DRM (Widevine / FairPlay / CENC) is not decrypted.** Such pages feed ciphertext to the extension; this tool doesn't touch it and produces no playable file.
- **You can only save what the site serves.** Logged-out or preview modes may only push preview fragments — the output is just that preview; the extension can't bypass this.
- **Full-duration cap when logged out is unknown** (the extension doesn't bypass site limits).
- If the player hides `<video>` in a **cross-origin iframe**, data is still captured (the extension runs in all frames), but turbo may not work.
- Capture speed depends on **site bandwidth and player buffering strategy**; slow network means waiting.

---

## 10. Who it's for

✅ For: content you bought / are entitled to watch, for offline review; open courses and public videos; archiving material you have the right to watch.

❌ Not for: watching unpaid content; redistribution; content that requires breaking encryption to watch.

---

## 11. Compliance notice

- This tool only captures content **your current account is entitled to watch**, for personal offline learning / review only.
- Not for bypassing paywalls, forging license requests, DRM reverse-engineering, distributing copyrighted content, or any commercial use.
- Verify copyright ownership and site terms before use. **Responsibility is yours.**

---

## 12. Developers: directory layout

```
extension/            The extension (MV3, Edge / Chrome 111+)
  manifest.json         Manifest
  capture-main.js       MAIN world: hooks MediaSource / appendBuffer, forwards plaintext fragments
  content.js            ISOLATED world: accumulates fragments, probes video, turbo, merge, download
  merge.js              Pure-JS merger: rewrites moov (dual trak + dual trex), concatenates per track
  xg-timeline.js        Pure-JS timeline module: generation detection / rebasing / coverage accounting
  bridge.html bridge.js Extension-origin hidden iframe: lands merged bytes as a file
  background.js         Service Worker: aggregates per-frame state, forwards actions
  popup.*               Popup UI
scripts/             Offline self-check fixtures (self-made samples, good/bad pairs)
docs/                Technical notes and verification records
evidence/fixture/    Fixture reports (JSON)
```

### Run the verification yourself

The repo ships **offline self-check fixtures** that verify core logic with self-made MP4 samples — no real websites, no login:

```powershell
node scripts/33-timeline-fixture.js   # Timeline generation/rebasing: 11 paths incl. bad samples
node scripts/39-guard-fixture.js       # Merge-time timeline guard: good / bad / guard-off negative control
node scripts/42-switch-fixture.js      # Part-switch detection: 12 cases incl. negative controls
node scripts/46-container-fixture.js   # Container detection + merge gate: 21 cases incl. negative controls
node scripts/36-analyze-mp4.js <some.mp4>   # Inspect an MP4's tracks/timeline
```

Every fixture runs "good sample must be green, bad sample must be red" in pairs; reports land in `evidence/fixture/`.
Details and current verification status: [`docs/验证记录.md`](docs/验证记录.md).

---

## License

MIT, see [LICENSE](LICENSE).
