<p align="center"><a href="README.md">English</a> &nbsp;|&nbsp; <strong>简体中文</strong></p>

<div align="center">

<img src="docs/brand/logo.svg" width="84" alt="AI Interview Coach 标志" />

# AI Interview Coach

**基于你的简历练习。按内容含金量打分。自信走进面试间。**

一款**开源、本地优先的 AI 模拟面试教练**——简历定向出题、面试官语音朗读、本地 Whisper 语音识别、STAR 结构化评分、AI 高分示范改写与真实成长追踪。

[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)
[![CI](https://github.com/CJstate/ai-interview-coach/actions/workflows/ci.yml/badge.svg)](https://github.com/CJstate/ai-interview-coach/actions/workflows/ci.yml)
[![Release](https://img.shields.io/github/v/release/CJstate/ai-interview-coach?color=5b8cff)](https://github.com/CJstate/ai-interview-coach/releases/latest)
[![Python 3.10–3.11](https://img.shields.io/badge/Python-3.10–3.11-3776AB?logo=python&logoColor=white)](backend/requirements.txt)
[![React 18](https://img.shields.io/badge/React-18-61DAFB?logo=react&logoColor=black)](frontend/package.json)
[![Stars](https://img.shields.io/github/stars/CJstate/ai-interview-coach?style=social)](https://github.com/CJstate/ai-interview-coach/stargazers)

**[⬇ 下载最新版本](https://github.com/CJstate/ai-interview-coach/releases/latest)** &nbsp;·&nbsp; **[⚡ 快速开始](#快速开始)** &nbsp;·&nbsp; **[🏗 架构设计](docs/ARCHITECTURE.md)** &nbsp;·&nbsp; **[💬 讨论交流](https://github.com/CJstate/ai-interview-coach/discussions)** &nbsp;·&nbsp; **[🐛 提交反馈](https://github.com/CJstate/ai-interview-coach/issues/new/choose)**

</div>

https://github.com/user-attachments/assets/28691215-c6e7-499d-ac92-17db5fa057c7

<p align="center">
  <sub><strong>▶ 点击播放并打开声音 🔊 即可听到 BGM</strong>——28 秒、1080p，全部展示真实产品界面、本地 Whisper 语音识别与真实 LLM 评分/改写（演示简历为虚构人物）。支持中英文面试。</sub>
</p>

---

## 目录

- [界面预览](#界面预览)
- [架构设计](#架构设计)
- [为什么选择它](#为什么选择它)
- [技术栈](#技术栈)
- [快速开始](#快速开始)
- [测试与校验](#测试与校验)
- [配置 AI 服务商](#配置-ai-服务商)
- [环境变量](#环境变量)
- [安全模型](#安全模型)
- [项目目录结构](#项目目录结构)
- [API 概览](#api-概览)
- [演进路线图](#演进路线图)
- [社区与支持](#社区与支持)
- [许可证](#许可证)

---

## 界面预览

| 基于简历的面试准备与岗位匹配度 | 简历定制专项练习（语音作答，无需摄像头） |
|---|---|
| ![New Interview](docs/screenshots/hero.png) | ![Drill](docs/screenshots/drill-studio.png) |

| AI 高分示范改写（STAR 拆解） | 真实成长数据看板 |
|---|---|
| ![AI Ideal Answer Rewrite](docs/screenshots/report-rewrite.png) | ![Dashboard](docs/screenshots/dashboard.png) |

---

## 架构设计

<p align="center">
  <img src="docs/architecture.svg" alt="AI Interview Coach 本地优先架构与隐私边界图" width="100%" />
</p>

完整的数据流、SQLite WAL 并发调优、流式 TTS 优先级队列及隐私边界说明见 **[docs/ARCHITECTURE.md](docs/ARCHITECTURE.md)**。

| 能力维度 | 闭源付费模拟面试工具 | 简单 ChatGPT 套壳 | AI Interview Coach |
|---|---|---|---|
| 简历定向出题与动态追问 | 多为付费功能 | 需手动粘贴 Prompt | **内置（支持 PDF / DOCX / TXT）** |
| 本地 Whisper 语音识别 + 语速 / 填充词统计 | 上传至云端 | 无 | **本地 CPU（`faster-whisper`）** |
| 468 点面部关键点与视线分析 | 上传云端 / 无 | 无 | **浏览器端 MediaPipe WASM** |
| BYOK / 完全离线模型 | 厂商锁定 | 单一供应商 | **22+ 预设 + Ollama / LM Studio** |
| 成本与协议 | 订阅付费 | 按 Token / 付费 | **完全免费 & MIT 开源** |

---

## 为什么选择它

- **真实面试官体验**——3D 关键点视觉遥测、实时计时胶囊、语音朗读题目、逐题追问与复盘报告。
- **简历感知出题**——上传 PDF / DOCX / TXT 简历，LLM 围绕你真实的实习与项目经历提问（不会把课程当成项目来提问，也不会生硬地套用模板），未上传简历时自动回退到精选题库。
- **专项练习（Drill 模式）**——一题、一答、一评分，两分钟左右完成。无需摄像头；可选行为面或技术面，简历驱动或通用题。
- **多模态综合评分**——STAR 内容质量 + 视觉表现（眼神专注、头部稳定、面部投入度、仪态沉稳）+ 语音节奏（语速词数、填充词、流利度）。
- **给出可用的高分改写，而不只是一个分数**——每题给出亮点与改进建议，并一键生成 95+ 水准的理想答案改写。
- **看板与历史记录绑定真实数据**——所有统计实时反映你的真实面试历史，删除历史记录后统计同步清空。绝不用演示数据冒充你的成绩。
- **接入任意 LLM**——内置 22 家服务商预设（NVIDIA NIM、OpenAI、Claude、Gemini、DeepSeek、通义千问、Kimi、Groq、OpenRouter、Ollama、LM Studio……），并支持无限自定义 OpenAI 兼容接口。
- **中英双语开箱即用**——默认英文界面，可一键切换简体中文；界面语言与面试官朗读语言独立控制互不干扰。
- **100% 免费 & MIT 开源**——无需注册账号、无付费墙、无追踪代码。

---

## 技术栈

| 层级 | 实际使用技术 |
|---|---|
| 前端 | React 18、Vite 7、Tailwind CSS、Three.js / R3F、GSAP、Recharts |
| 浏览器端人脸追踪 | `@mediapipe/tasks-vision` `FaceLandmarker`（468 个关键点，本地 `.task` 模型打包在 `frontend/public/models/`） |
| 后端 | Python 3.10–3.11、FastAPI（`backend_app.main:app`）、SQLAlchemy 2.0、SQLite（WAL 模式） |
| 语音识别（ASR） | 本地 CPU 运行 `faster-whisper`（模型缓存在 `backend/.cache/`），可选 `ffmpeg` 音频归一化 |
| 语音合成（TTS） | **Microsoft Edge 神经语音（`edge-tts`）** 通过 HTTP 流式传输并用 MediaSource Extensions（MSE）播放，后端采用串行优先级队列降低延迟并支持预取 |
| 服务端视觉评分 | MediaPipe + OpenCV 分析上传的视频片段 |
| LLM | 通过 `openai` Python SDK 接入任意 OpenAI 兼容的 `/v1/chat/completions` 接口 |

### 隐私与网络请求——如实说明

本应用是**媒体数据本地优先**，但并非完全断网运行：

- **留在你本机的数据：** 录制的摄像头视频、人脸关键点、Whisper 转写文本以及 SQLite 数据库（`data/interview_coach.db`）。删除对应面试记录或清空历史时，录音录像片段和简历文件也会从磁盘一并删除。
- **会离开本机的数据：**
  1. **题目文本 → Microsoft Edge TTS**（`speech.platform.bing.com`）用于合成面试官声音，需要联网；若 Edge TTS 不可达，会自动回退到浏览器内置语音。
  2. **Prompt（简历摘录、回答转写文本、岗位描述）→ 你在设置中选择的大模型服务商。** 你可以将其指向**本地 Ollama / LM Studio** 服务，使 Prompt 也完全留在本机。
  3. **字体：** `index.html` 会加载 Google Fonts（`Inter`、`JetBrains Mono`、`Noto Sans SC`），离线时自动回退到系统字体。
- **密钥：** 你在设置中粘贴的 API 密钥保存在 `backend/data/llm_config.json`（已被 gitignore，明文存储——本应用定位为单用户本地工具），且**绝不会在任何 API 响应中返回**。请勿将 `8000` 端口暴露到局域网或公网。详见 [SECURITY.md](SECURITY.md)。

---

## 快速开始

前置依赖：**Python 3.10 或 3.11**（推荐 3.11）、**Node.js 18+**，以及 `PATH` 中的 `ffmpeg`（可选；没有 `ffmpeg` 时由 PyAV 负责解码）。如果 `ffmpeg.exe` 在非标准路径，请设置 `FFMPEG_PATH`。

从 [最新 Release](https://github.com/CJstate/ai-interview-coach/releases/latest) 下载源码压缩包，或直接用 Git 克隆：

```bash
git clone https://github.com/CJstate/ai-interview-coach.git
cd ai-interview-coach
```

### 方式 A —— 一键启动（Windows）

1. 双击 **`start.bat`**。首次运行会自动创建 `backend/venv`、安装 Python 与 npm 依赖，并将 `.env.example` 复制为 `.env`。
2. 会自动打开两个终端窗口（后端 `http://127.0.0.1:8000`，前端 `http://localhost:5173`）。
3. 浏览器打开 **<http://localhost:5173>**。

macOS / Linux（先执行 `chmod +x setup.sh start.sh`）：

```bash
./setup.sh     # 创建 backend/venv，安装 requirements.txt 与 npm 包，生成 .env
./start.sh     # 启动后端 backend_app.main:app（127.0.0.1:8000）与前端 Vite（5173）
```

### 方式 B —— Docker Compose 一键启动

容器默认仅绑定本机回环地址（`127.0.0.1:5173` 与 `127.0.0.1:8000`）：

```bash
docker compose up --build
```

中文或中英混合面试可通过环境变量设置 `WHISPER_MODEL=small`；API Key 可启动后直接在 **设置** 页面填写。

### 方式 C —— 手动命令启动

```bash
# 终端 1 —— 后端（在 backend/ 目录下执行）
cd backend
python -m venv venv
source venv/bin/activate          # Windows PowerShell: .\venv\Scripts\Activate.ps1
                                  # Windows CMD:        .\venv\Scripts\activate.bat
pip install -r requirements.txt
python -m uvicorn backend_app.main:app --host 127.0.0.1 --port 8000
```

```bash
# 终端 2 —— 前端（在 frontend/ 目录下执行）
cd frontend
npm install
npm run dev
```

> **重要：** 启动后端时必须使用 **`backend_app.main:app`**。仓库中另有 `backend/app/`，存放的是 `backend_app` 复用的共享 AI 服务模块（`transcription_service`、`content_service`、prompt 配置等），以及一个旧版 `app.main:app` 入口——**旧入口不包含面试、专项练习、TTS 和 LLM 路由**，启动它会导致大量 404。
>
> 验证后端是否正确启动：访问 `curl http://localhost:8000/api/health`，应返回 `"service": "ai-interview-coach"` 和 `"api": "backend_app"`。

首次运行说明：
- SQLite 数据表会自动创建在 `data/interview_coach.db`（仓库根目录下的 `data/`）。
- 服务端人脸关键点模型（`backend/models/face_landmarker.task`）会在首次服务端视觉分析时自动下载一次。
- `faster-whisper` 模型会自动下载到 `backend/.cache/huggingface/`。代码默认模型为 `base.en`（仅英文）；如果进行**中文或中英混合面试**，请在 `backend/.env` 中设置 `WHISPER_MODEL=small`（或 `base`）。

---

## 测试与校验

所有后端测试均在**隔离的临时 SQLite 数据库下完全离线运行**——无需 API Key、无需联网、无需下载模型：

```bash
# 后端 API、安全中间件、URL 校验、配置脱敏与 TTS 回归测试
cd backend
pip install -r requirements-dev.txt
python -m pytest -v tests
# （也支持标准库直接运行：python -m unittest discover -s tests -v）

# 前端 Lint、生产构建与拓扑校验
cd ../frontend
npm run lint
npm run build
npm run verify
node src/utils/achievements.check.mjs
```

---

## 配置 AI 服务商

1. 打开 **Settings（模型与设置）**：<http://localhost:5173/settings>
2. 选择服务商，粘贴 API Key，点击 **Test Connection（测试连接）**，然后将该服务商和模型设为当前激活配置。

密钥读取优先级：**设置页界面（`llm_config.json`）→ 环境变量 → `backend/.env`**。

默认服务商为 `nvidia_nim`（NVIDIA NIM），默认模型为 `nvidia/nemotron-3-super-120b-a12b`（同时也提供 `nvidia/nemotron-3-ultra-550b-a55b` 选项）。模型列表会通过 `GET {base_url}/models` 实时拉取并缓存，网络失败时回退到内置推荐列表。

如需完全本地、零 API 费用的推理，可在设置中选择 **Ollama**（`http://localhost:11434/v1`）或 **LM Studio**，无需 API Key。

<p align="center">
  <img src="docs/screenshots/open-source.png" alt="免费开源 — 支持接入任意大模型" width="860" />
</p>

---

## 环境变量

`backend/.env` 为可选配置——可从 `backend/.env.example` 复制生成。

| 变量名 | 默认值 | 作用 |
|---|---|---|
| `DATABASE_URL` | `sqlite:///./data/interview_coach.db`（仓库根目录） | SQLite 数据库路径（相对路径以仓库根目录解析） |
| `WHISPER_MODEL` | `base.en`（代码默认；中英双语请在 `.env` 设为 `small`） | faster-whisper 模型规格（`base.en` 仅支持英文） |
| `CONTENT_MODEL` | `nvidia/nemotron-3-ultra-550b-a55b`（界面未选模型时的兜底） | `backend_app` LLM 调用的兜底模型（默认服务商 `nvidia_nim`） |
| `CONTENT_MAX_TOKENS` | `1600` | 内容评分最大 token 数 |
| `CV_FRAME_SAMPLE_INTERVAL` | `1`（代码）/ `3`（`.env` 推荐） | 视频抽帧间隔（每 N 帧处理一次） |
| `NVIDIA_API_KEY` / `OPENAI_API_KEY` / … | — | 可选的服务商密钥兜底（推荐在设置页配置） |
| `FFMPEG_PATH` | 自动检测（`tools/ffmpeg`、`PATH`） | 指定 `ffmpeg` 可执行文件路径 |
| `BACKEND_HOST` / `BACKEND_PORT` | `127.0.0.1` / `8000` | 监听地址（`python -m backend_app.main` 会读取 `BACKEND_HOST`） |
| `ALLOWED_HOSTS` | `localhost,127.0.0.1,[::1]`（外加测试主机） | Host 请求头白名单（防 DNS 重绑定） |
| `CORS_ALLOW_ORIGINS` | — | 额外允许的浏览器来源（逗号分隔） |
| `LOG_LEVEL` | `WARNING` / `INFO` | 日志详细程度 |

---

## 安全模型

- **默认仅监听回环地址**（`127.0.0.1`），并通过 `TrustedHostMiddleware` 拦截局域网访问与 DNS 重绑定 Host 请求头。
- **跨源写入保护：** 携带非回环 `Origin` 请求头的状态变更请求（`POST`/`PUT`/`PATCH`/`DELETE`）一律返回 `403` 拒绝，防止外部网页通过 CSRF / `no-cors` 篡改你的本地设置。
- **CORS 限制：** 仅允许回环来源（任意端口的 `localhost`、`127.0.0.1`、`[::1]`）以及 `CORS_ALLOW_ORIGINS` 中声明的来源，且关闭凭证携带。
- **上传限制：** 单份简历最大 10 MB（PDF/DOCX/TXT），单个视频片段最大 500 MB，所有上传均做文件名清洗与路径穿越检查。
- **墓碑式删除：** 删除某场面试（或清空历史）会中止正在写入的后台任务、删除数据库行，并从磁盘移除该面试的视频与简历文件。

发现安全漏洞请通过 [SECURITY.md](SECURITY.md) 中的私密渠道报告，请勿直接公开提交 Issue。

---

## 项目目录结构

```
ai-interview-coach/
├── start.bat / start.sh / setup.sh   # 一键本地启动与初始化脚本
├── README.md / README.zh-CN.md       # 英文 / 简体中文说明文档
├── backend/
│   ├── requirements.txt
│   ├── .env.example                  # 复制为 .env（已被 gitignore）
│   ├── backend_app/                  # 主 FastAPI 应用：入口为 backend_app.main:app
│   │   ├── main.py
│   │   ├── api/routes/               # 面试、专项练习、分析、报告、LLM、TTS、转写、简历洞察
│   │   ├── services/                 # ai_bridge、llm_config、providers、题库、会话分析
│   │   └── database/                 # SQLAlchemy 模型、迁移、数据库引擎
│   ├── app/                          # backend_app 复用的共享 AI 服务模块（视觉、Whisper、prompt、配置）
│   └── scripts/                      # 独立验证脚本（在 backend/ 下运行）
├── frontend/
│   ├── src/pages/                    # Home、Drill、Dashboard、History、Results、ReportView、Settings、Pricing…
│   ├── src/components/Interview/     # 面试主组件、倒计时、视频流、实时转写、控制面板…
│   ├── src/constants/brand.js        # 品牌文案、仓库地址与主题令牌
│   └── public/models/, mediapipe-wasm/ # 本地人脸关键点模型与 MediaPipe WASM 二进制文件
└── data/                             # 本地 SQLite 数据库、videos/、reports/（均已 gitignore）
```

---

## API 概览

交互式 OpenAPI 文档：<http://localhost:8000/docs>

| 接口 | 作用 |
|---|---|
| `GET /api/health` | 健康检查与服务标识（`service: "ai-interview-coach"`） |
| `POST /api/interviews/start` | 创建一场面试会话 |
| `POST /api/interviews/{id}/resume` | 上传并解析某场面试的简历 |
| `POST /api/interviews/{id}/bootstrap` | 生成面试题目（结合简历与岗位） |
| `POST /api/interviews/{id}/upload-video` | 上传回答视频片段 |
| `POST /api/interviews/{id}/answers` | 提交回答转写文本 |
| `DELETE /api/interviews/{id}` / `DELETE /api/interviews/` | 删除单场面试 / 清空全部历史（同时删除磁盘媒体文件） |
| `POST /api/drill/upload-resume` | 为专项练习上传简历（上限 10 MB） |
| `POST /api/drill/next` / `POST /api/drill/score` | 获取下一道专项练习题 / 给专项练习答案评分 |
| `POST /api/analysis/analyze` | 运行视觉 + 语音 + 内容综合分析 |
| `GET /api/reports/{id}` / `POST /api/reports/{id}/coach-rewrite` | 获取评分后的复盘报告 / 生成 AI 理想答案改写 |
| `GET/POST /api/llm/*` | 服务商列表、模型发现、连接测试、当前激活配置 |
| `POST /api/tts/edge` / `/api/tts/edge/stream` | Edge 神经语音合成（缓冲返回 / MSE 流式音频，支持 `prefetch` 预取） |
| `GET /api/tts/diagnose` | Edge TTS 连通性实时探测 |

---

## 演进路线图

- 拆分巨型模块 `backend_app/services/ai_bridge.py` 与 `frontend/src/components/Interview/InterviewSession.jsx` 为职责清晰的独立子模块。
- 在共享服务迁入 `backend_app/core/` 后下线遗留入口 `backend/app/main.py`。
- 增加基于 Mock LLM 的 Playwright 端到端测试，覆盖 Setup → Drill → Report 全链路。
- 支持可导出的自定义岗位评分 Rubric（Markdown / JSON）。

---

## 社区与支持

- **提问与交流：** [GitHub Discussions](https://github.com/CJstate/ai-interview-coach/discussions)
- **问题反馈与功能建议：** [GitHub Issues](https://github.com/CJstate/ai-interview-coach/issues/new/choose)（请使用表单模板，切勿粘贴 API Key）
- **安全漏洞报告：** [私密漏洞报告通道](https://github.com/CJstate/ai-interview-coach/security/advisories/new)，详见 [SECURITY.md](SECURITY.md)
- **参与贡献：** 请阅读 [CONTRIBUTING.md](CONTRIBUTING.md) 与 [行为准则](CODE_OF_CONDUCT.md)，欢迎提交 Pull Request。

---

## Sponsor（请喝杯奶茶）

<details>
<summary><strong>☕ 请作者喝杯奶茶（微信自愿赞助，支持微信支付）</strong></summary>

<br />

AI Interview Coach **永久免费、MIT 开源**，所有功能不付费也能完整使用。
如果这个项目帮你拿到了 offer，或者你想表达一点支持，欢迎微信扫码请我喝杯奶茶（自愿赞赏即可，不附带任何商品、服务或功能解锁）。

<p align="center">
  <img src="docs/sponsor/wechat-sponsor.png" alt="微信收款码 — 自愿赞赏" width="260" />
</p>

<sub>电脑端用微信「扫一扫」直接扫码；手机端长按图片（或保存到相册后在微信里识别）即可付款。微信支付仅限个人自愿赠与，请认准微信官方支付确认页。</sub>

</details>

---

## 许可证

[MIT](LICENSE) © 2026 AI Interview Coach Contributors.
