# 本地题库服务

这是移动题库产品的本地优先工作台。它负责软件内模型配置、批量接收题库图片、保存导入任务、通过视觉模型提取并回答多道题、持久化题目，以及在调用 AI 前优先执行快速数据库检索。

## 当前能力

- SQLite 本地数据库，启动时自动建表和创建全文索引
- 题目规范化、SHA-256 去重、中文三元组模糊检索
- 单题和批量题目录入
- 数据库优先答题，未命中时调用 OpenAI 兼容模型
- 多图片上传、真实进度显示与持久化导入任务
- JPG/JPEG/JPE/JFIF、PNG、WebP、GIF、TIFF/TIF 和 AVIF 图片内容识别，不依赖浏览器上报的文件类型
- 图片自动旋转、低分辨率放大、对比度增强、锐化和长图重叠切片
- 视觉模型按图片区域串行识别题干、题型、选项和答案
- 表格识别按可见行号锁定题干、选项和答案，单选题出现多答案字母时按相邻行串位风险拦截
- 视觉答案规范化、低置信度拦截和人工复核状态
- 导入结果按待确认、重复跳过和已入库分类；待确认题核对后再写入题库
- 重复题不会覆盖数据库原答案，并展示命中的已有题目供再次查询
- 导入结果每类 10 条分页，服务器题库按总数每页 20 条从服务端加载
- 左侧和移动端底部提供独立“待确认”菜单，汇总所有导入任务中的待确认题目并支持分页确认
- 题库支持单题删除、输入确认文字后整库清空，并可选择每页 5、10、20、50、100 或 200 条
- 后台视觉识别默认不限思考时间，区域结果即时入库，服务重启只恢复未完成区域
- 中转故障使用幂等键、`Retry-After` 和指数退避串行重试，任务可主动取消后继续
- 未配置视觉模型时保留任务并等待重试
- 移动优先的搜题、图片导入、任务状态和模型配置界面
- Android 悬浮搜题支持打开即检查服务器、显示目标主机、逐条浏览多个匹配结果并返回主应用
- API Key 加密保存、掩码显示、模型列表和连接测试

## 运行环境

需要 Node.js 24 或更高版本。图片预处理使用 `sharp`，由 `npm install` 自动安装。

```powershell
npm install
Copy-Item .env.example .env
npm start
```

默认工作台地址为 `http://127.0.0.1:32145`。数据库位于 `data/question-bank.sqlite`，上传图片保存在 `data/uploads/`。

模型 URL、API Key 和模型名称可以直接在工作台的“模型”页面配置。密钥使用 AES-256-GCM 加密保存，界面和 API 只返回掩码；`.env` 仍可用于首次启动默认值。

服务默认只监听本机。以后设置 `HOST=0.0.0.0` 供手机通过局域网访问时，必须同时配置 `API_TOKEN`，移动端使用 `Authorization: Bearer <token>` 调用 API。

## 核心接口

- `GET /health`：服务和题库数量
- `POST /api/questions`：保存一道题
- `POST /api/questions/bulk`：批量保存题目
- `GET /api/questions/search?q=关键词`：模糊检索
- `POST /api/answer`：先查数据库，未命中再调用 AI
- `POST /api/imports`：使用 `images` 字段批量上传图片
- `GET /api/imports/:id`：查询识别状态
- `GET /api/imports/:id/results`：查看已入库、待确认和重复跳过的逐题结果
- `POST /api/imports/:id/review`：确认或修正一道待确认题并直接入库
- `POST /api/imports/:id/process`：重新处理导入任务
- `POST /api/imports/:id/cancel`：取消正在运行的任务并保留已完成区域
- `POST /api/imports/:id/questions`：保存人工修正后的识别结果

导入任务的 `progress` 字段包含当前阶段、已完成区域数、总区域数和提示文字。视觉导入默认不设置应用侧总思考超时；`VISION_CONNECT_TIMEOUT_MS` 只限制 DNS/TCP/TLS 建连阶段。任务可通过取消接口或工作台按钮主动终止。中转错误只对未完成区域串行重试，并使用区域幂等键降低重复计费风险。

上传接口支持 `multipart/form-data`，字段名为 `images`；也支持包含 `name`、`mimeType` 和 `dataBase64` 的 JSON 数组，便于移动端早期联调。服务端会以图片内容特征为准规范化格式，因此空 MIME 或错误 MIME 不会阻止有效图片上传。当前 Sharp 构建不具备 BMP 和 HEIC/HEIF 解码能力，这些格式会在上传阶段返回明确错误，不会等到识别中途才失败。

## 开发验证

```powershell
npm run check
npm test
npm run test:ui
```

测试覆盖 SQLite 去重、中文模糊搜索、数据库优先答题、多图片导入、断点恢复、导入确认、桌面与手机分页布局，以及缺少视觉配置时的安全等待行为。

## 远程迁移

题目和导入业务通过 `src/db/` 仓储层访问 SQLite。迁移远程服务器时，可将该层替换为 PostgreSQL 或 MySQL 实现，HTTP API 和移动端调用契约无需随数据库变化。
