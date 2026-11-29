# quest-world-restyle

> 用 AI 给真实世界「换皮」—— Meta Quest 上的混合现实风格化渲染。
>
> AI-powered reality restyling for Meta Quest mixed reality.

戴上头显，房间的墙、地板、天花板、家具被套上一层 AI 生成的「皮」：赛博朋克、木屋、冰洞、像素风……
现实的几何不变，皮肤随便换；门窗可以保留真实画面。

![仿真演示](docs/demo.gif)

> 上面是**仿真录制**，不是真机画面：用 Meta 的 WebXR 模拟器（IWER，Quest 2 配置）加一个合成房间，由脚本操纵虚拟头显和手柄跑完整个流程（2 倍速）。灰色部分代表透视看到的真实房间，贴图是无 AI 后端时的程序化占位贴图。原速高清版：[docs/demo.mp4](docs/demo.mp4)。

## 工作原理

```
Quest 浏览器 (WebXR)                         电脑 (Node 服务器)                本地 SD 或云端 API   
┌───────────────────────────┐   HTTPS    ┌──────────────────────────┐  HTTP  ┌──────────────────┐
│ 透视画面                    │◄─────────►│ 静态页面                   │◄──────►│ A1111 / Forge     │
│ + 系统房间数据 (墙/地/家具)  │  贴图 PNG  │ /api/texture  生成 + 缓存   │ 文生图  │ 或 ComfyUI        │
│ + 贴了 AI 贴图的虚拟外壳     │  状态同步   │ /api/state    多端同步风格  │        └──────────────────┘
└───────────────────────────┘           └──────────────────────────┘
```

1. **几何**：WebXR `plane-detection` / `mesh-detection` 读取头显「空间设置」里的房间（墙、地板、天花板、桌子、沙发、门、窗），生成与现实对齐的网格。
2. **皮肤**：每种表面（墙 / 地 / 顶 / 家具）一张可平铺贴图，UV 以米为单位，贴图在现实中的尺寸固定。只拿到顶面的家具（如桌面）会向下拉伸到地板，整件包裹。
3. **AI**：服务器把「风格提示词 + 表面类型」发给本地 Stable Diffusion 或云端图像 API 生成贴图并缓存到 `.cache/`。生成期间先显示程序化占位贴图，生成好后逐张替换。
4. **门窗**：门窗区域渲染成透明洞，露出真实画面（可关）。

> Quest 2 不向应用开放相机画面，所以这里做的是「给真实表面套 AI 皮」，不是逐像素重绘视频。
> Quest 3 / 3S 也能直接运行本项目（彩色透视 + 自动房间扫描）。

## 快速开始

```bash
npm install
npm start
```

- 电脑浏览器打开 `http://localhost:8080`：**桌面预览**（模拟房间），也是头显的**遥控器**。
- Quest 浏览器打开终端里打印的地址（头显和电脑连同一 Wi-Fi），有两种：
  - `https://<电脑IP>:8443` —— 一定能用，但 IP 变了要重新接受一次证书警告。
  - `https://<电脑名>.local:8443` —— 地址固定不变，证书警告只需接受一次；前提是头显能解析 `.local` 名称，打不开就用 IP。
- 首次会提示证书不受信任（自签名证书，WebXR 必须 HTTPS）：点「高级 → 继续前往」。
- 点 **进入 AR 换皮**，允许空间数据权限。

<details>
<summary>完全不要证书警告：用 USB 走 localhost（需要 adb 和头显开发者模式）</summary>

```bash
brew install android-platform-tools
adb reverse tcp:8080 tcp:8080
```

然后在 Quest 浏览器打开 `http://localhost:8080`。`localhost` 本身就是安全上下文，不需要 HTTPS。
</details>

### 头显准备（一次性）

Quest 2 没有自动房间扫描，需要先手动录入房间：
**设置 → 物理空间 → 空间设置**，描出墙面，添加桌子、沙发、门、窗等。
没录入时应用只会给地板换皮，面板上会出现「扫描房间」按钮来启动系统的录入流程。

**或者直接在应用里标定**（不依赖系统的空间设置，系统数据缺失或对不齐时用）：

1. 面板点「手动标定」，换皮会暂时隐藏，露出真实房间。
2. 用手柄射线指向**墙角处的地面**，按扳机标一个点；沿着墙绕房间一圈，每个墙角标一个。
3. 指回第一个点（准星变绿）按扳机，闭合轮廓。
4. 抬手指向**墙和天花板的交线**，青色线框会跟着升降，对齐后按扳机确定高度。

完成后生成地板、墙面和天花板，并覆盖系统的房间数据；点「清除标定」恢复。标定过程中按手柄侧握键取消。
标定结果只在本次会话有效，退出 AR 后需要重新标（约半分钟）。手动标定不含家具和门窗。

### 头显内操作

| 操作 | 作用 |
| --- | --- |
| 手柄射线 + 扳机，或徒手捏合 | 在悬浮面板上选风格、调覆盖强度和亮度、切换门窗保留、换一版贴图 |
| 面板收起后再按一次扳机 / 捏合 | 在正前方重新呼出面板（手柄侧握键也可呼出 / 收起） |
| 面板上的「输入提示词…」 | 调出系统键盘输入自定义风格（浏览器支持时才显示） |
| 电脑网页 | 输入自定义提示词（如 `underwater coral reef`），头显内实时同步 |

### 亮度匹配

Quest 2 的 WebXR 不提供环境光估计，应用也读不到相机画面，所以虚拟外壳的光照无法自动跟随房间。
用面板或网页上的「亮度」手动调到和真实环境接近：暗房间调低，亮房间调高。

### 真机排错

头显里没有可见的控制台，所以头显端的报错和 WebXR 上报的信息会传回电脑，打印在 `npm start` 的终端里，以 `[client <IP>]` 开头：

```
[client 192.168.1.23] session started | features: local-floor, plane-detection | system keyboard: true | ...
[client 192.168.1.23] input sources: left controller, right controller
[client 192.168.1.23] surfaces: 平面 6 · 网格 0 (wall×4 floor×1 table×1)
```

检测到的表面数量也显示在面板右下角。出问题时把这几行发出来就能定位。

## 接入 AI 贴图后端

本地 Stable Diffusion 和云端 API 都支持。每次生成前自动探测，无需重启：
**本地 SD 在运行就用本地；否则若配置了 API 密钥就用云端 API；都没有则退回程序化贴图。**

| 后端 | 默认地址 | 说明 |
| --- | --- | --- |
| AUTOMATIC1111 / Forge / SD.Next | `http://127.0.0.1:7860` | 启动时需加 `--api`。使用原生 `tiling` 生成无缝贴图 |
| ComfyUI | `http://127.0.0.1:8188` | 用内置的基础文生图工作流；客户端做边缘交叉融合使其无缝 |
| 云端 API (`api`) | `https://api.openai.com/v1` | 任何 OpenAI 兼容的 `POST /images/generations` 接口；客户端做边缘交叉融合使其无缝 |

### 用云端 API

```bash
cp .env.example .env   # 填入 IMAGE_API_KEY，npm start 会自动读取
```

换成其他兼容服务时改 `IMAGE_API_URL` 和 `IMAGE_API_MODEL`。
发给云端的只有文字提示词，不含任何相机画面或房间数据。每个风格生成 4 张图（墙 / 地 / 顶 / 家具），结果会缓存，重复切换不再计费。

### 访问控制与费用保护

服务器监听整个局域网（头显要能连上），所以做了两层保护：

- **只接受自家页面的请求**：其他网站发起的跨站请求、以及 Host 不是本机地址的请求（DNS 重绑定）一律返回 403。这样你在电脑上浏览的网页无法偷偷改风格或触发生成。
- **云端生成有每小时上限**：默认 80 张（约 20 次换风格），超出返回 429 并退回程序化贴图。用 `IMAGE_API_MAX_PER_HOUR` 调整。

注意：**同一局域网内的其他设备仍然可以打开这个应用并使用它**，包括在上限内触发云端生成。不要在不信任的网络（公共 Wi-Fi）上运行。

### 环境变量

| 变量 | 默认 | 说明 |
| --- | --- | --- |
| `IMAGE_API_KEY` | 无（也读 `OPENAI_API_KEY`） | 云端 API 密钥 |
| `IMAGE_API_URL` | `https://api.openai.com/v1` | 云端 API 基地址 |
| `IMAGE_API_MODEL` / `IMAGE_API_SIZE` | `gpt-image-1` / `1024x1024` | 云端模型与尺寸 |
| `IMAGE_API_MAX_PER_HOUR` | `80` | 每小时最多付费生成的图片数（缓存命中不计） |
| `SD_BACKEND` | 自动探测 | 强制指定：`a1111`、`comfyui` 或 `api` |
| `SD_URL` | 见上表 | 本地 SD 服务地址 |
| `SD_MODEL` | 后端当前 / 第一个模型 | 本地检查点名称 |
| `SD_SIZE` / `SD_STEPS` / `SD_CFG` | `512` / `20` / `7` | 本地生成参数（SDXL 建议 `SD_SIZE=1024`） |
| `PORT` / `HTTPS_PORT` | `8080` / `8443` | 服务端口 |

想重新生成某个风格：面板点「换一版」，或删除 `.cache/`。

## 代码结构

| 路径 | 内容 |
| --- | --- |
| [server/index.mjs](server/index.mjs) | HTTP/HTTPS 服务、贴图生成队列与缓存、多端状态同步（SSE） |
| [server/sd.mjs](server/sd.mjs) | 贴图生成适配器（A1111、ComfyUI、云端 API） |
| [server/styles.mjs](server/styles.mjs) | 风格预设与提示词模板 —— 在这里加新风格 |
| [web/src/main.js](web/src/main.js) | 入口：渲染循环、WebXR 会话、页面 UI |
| [web/src/surfaces.js](web/src/surfaces.js) | 房间表面 → 网格（XR 平面 / 网格、桌面模拟房间） |
| [web/src/skin.js](web/src/skin.js) | 皮肤材质、贴图加载与切换、门窗开洞 |
| [web/src/procedural.js](web/src/procedural.js) | 程序化占位贴图 |
| [web/src/seamless.js](web/src/seamless.js) | 把不可平铺的 AI 图处理成无缝贴图 |
| [web/src/manual.js](web/src/manual.js) | 手动标定房间（标墙角 + 定高度） |
| [web/src/panel.js](web/src/panel.js) | 头显内控制面板 |
| [web/src/emulate.js](web/src/emulate.js) | 接入 WebXR 模拟器（`?emulate`） |
| [tools/simulate.mjs](tools/simulate.mjs) | 头显流程的脚本化仿真与录像 |
| [tools/fake-sd.mjs](tools/fake-sd.mjs) | 假 SD 服务，用于测试（`npm run fake-sd`） |

```bash
npm test          # 服务端测试（用假 SD 服务）
```

桌面预览加 `?panel` 可查看头显内面板的样子，加 `?manual` 可查看手动标定出的（L 形）房间。

### 在电脑上仿真头显

不戴头显也能跑完整的 AR 流程。项目接入了 Meta 的 [IWER](https://github.com/meta-quest/immersive-web-emulation-runtime) 模拟器（Quest 2 配置）和它的合成环境模块：一个扫描好的房间被当作透视画面渲染，并通过平面 / 网格检测上报，和头显「空间设置」给出的数据形式一致。

```bash
npm run simulate   # 无头 Chrome 里跑完整场景并逐步断言（需要本机装有 Chrome）
npm run record     # 同上，并录制 docs/demo.mp4 和 docs/demo.gif（需要 ffmpeg）
```

脚本只通过"瞄准射线 + 扣扳机（或徒手捏合）"来操作应用，覆盖：进入 AR、表面换皮、门窗开洞、面板呼出与收起、切换风格、调覆盖强度、手动标定房间、输入提示词、徒手操作、退出。
手动体验：浏览器打开 `http://localhost:8080/?emulate` 再点「进入 AR 换皮」。

仿真验证的是应用逻辑和 WebXR 接口的对接，**不能代替真机**：追踪精度、透视对齐、帧率、真实手柄手感和系统键盘弹出都要在头显上确认。

## 验证状态

- ✅ **仿真通过**（IWER 的 Quest 2 配置，32 项检查）：进入 AR、平面 / 网格检测换皮、门窗开洞、面板定位与手柄射线点选、风格切换、覆盖强度、手动标定、提示词输入流程、徒手捏合操作、退出
- ✅ 服务端测试（对假的 SD / 云端接口）：贴图生成与缓存、三种后端、多端同步、跨站拦截、生成上限
- ✅ 桌面预览：家具整体包裹、无缝处理
- ⚠️ **尚未在 Quest 真机上运行过**：追踪与透视对齐、性能、真实的手势识别、系统键盘、`.local` 地址解析都未验证
- ⚠️ 三个 AI 后端适配器只对照模拟接口测试过，未接真实模型或真实服务

## 路线图

- [x] 几何换皮：房间表面 + AI 可平铺贴图
- [x] 多种风格预设 + 自定义提示词
- [x] 电脑端 WebXR 仿真测试与演示录像
- [ ] Quest 2 真机调试与对齐校准
- [x] 手势捏合操作、头显内键盘输入提示词（待真机验证）
- [ ] 语音输入提示词
- [ ] 按表面单独指定风格；法线贴图
- [x] 手动亮度匹配（Quest 2 的 WebXR 不提供环境光估计，无法自动）
- [x] 真机诊断日志回传
- [x] 应用内手动标定房间（待真机验证）
- [ ] 标定结果跨会话保存（需要空间锚点）
- [ ]（Quest 3）利用相机画面做 img2img，让贴图保留真实物体的纹理结构

## License

TBD
