# quest-world-restyle

> 用 AI 给真实世界「换皮」—— Meta Quest 上的混合现实风格化渲染实验。
>
> AI-powered reality restyling for Meta Quest mixed reality.

## 💡 想法

戴上头显，看到的不再是原始的透视画面：让 AI 把你的房间渲染成赛博朋克、吉卜力、像素风……
现实的几何不变，「皮肤」随便换。

## ⚠️ 硬件现实（先读这个）

| 能力 | Quest 2 | Quest 3 / 3S |
| --- | --- | --- |
| 透视（Passthrough） | 灰度、低分辨率 | 彩色、高分辨率 |
| 应用读取相机画面 | ❌ 不开放 | ✅ Passthrough Camera API（Horizon OS v74+） |
| 场景理解（Scene API） | ❌ | ✅ 自动房间扫描 |
| 逐像素 AI 视频风格化 | ❌ 不可行 | ✅ 可行（有延迟/算力挑战） |

**结论：在 Quest 2 上不能直接对真实相机视频流做 AI 重绘。**
本项目在 Quest 2 上走「几何换皮」路线，视频换皮路线留给 Quest 3/3S。

## 🛣️ 两条路线

### 路线 A：几何换皮（Quest 2 可用，当前主线）

1. 以 Passthrough 为底层画面。
2. 把房间重建成与真实环境对齐的虚拟几何（Quest 2 无自动场景扫描，先手动/半自动建模，空间锚点固定）。
3. AI 生成风格化材质（文本 → 贴图），贴到墙面、桌面、家具上。
4. 叠加渲染在真实环境之上：真实房间 + 风格化外壳。

效果是「给现实物体套一层 AI 生成的皮」，而不是逐像素视频重绘。

### 路线 B：视频换皮（Quest 3 / 3S，未来升级）

1. Passthrough Camera API 取帧。
2. 轻量风格迁移模型端上推理（Unity Sentis）。
3. 双目一致地渲染回透视层。

挑战：运动到光子延迟、左右眼一致性、相机畸变校正、端上算力。

## 🧰 技术栈（暂定）

- **Unity 6 LTS** + **Meta XR All-in-One SDK**（Passthrough / 空间锚点 / MR 合成）
- **Unity Sentis**：端上神经网络推理
- 风格生成：轻量 style transfer 起步，后续探索蒸馏 diffusion / 云端生成贴图

## 🗺️ 路线图

- [ ] 路线 A 最小 demo：一个房间 + 一种风格的几何换皮
- [ ] Quest 2 真机跑通 Passthrough + 虚拟几何对齐（空间锚点）
- [ ] AI 材质生成管线：文本描述 → 风格化贴图
- [ ] 多种风格预设切换（赛博朋克 / 水彩 / 像素 / 木质…）
- [ ] （升级 Quest 3 后）Passthrough Camera API 取帧 demo
- [ ] 端上实时视频风格迁移

## 🚧 状态

早期概念阶段，目前只有这份 README。欢迎讨论想法（Issues）。

## 📄 License

TBD
