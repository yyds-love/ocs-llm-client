# OCS LLM Client

桌面端大模型适配器，用本地 HTTP 接口把外接大模型包装成 OCS 可识别的题库接口。

## 使用方式

```bash
cd llm-client
npm install
npm start
```

如果只想启动接口服务，不打开桌面窗口：

```bash
npm run server
```

打包 Windows 安装包和免安装版：

```bash
npm run build:win
```

输出目录为 `llm-client/release/`。

默认服务地址：

```text
http://127.0.0.1:32145
```

## 接口

- `GET /health`：健康检查
- `POST /search`：OCS 查题接口
- `GET /providers`：服务商模板列表
- `GET /stats`：运行统计
- `POST /test-connection`：测试大模型连接
- `POST /test-question`：手动试题测试
- `GET /ocs-config`：生成 OCS 题库配置
- `GET /logs`：查看最近请求日志
- `POST /logs/clear`：清空运行日志
- `POST /cache/clear`：清空本地题目缓存

`POST /search` 请求示例：

```json
{
	"question": "题目内容",
	"options": ["选项A", "选项B"],
	"type": "single"
}
```

响应示例：

```json
{
	"question": "题目内容",
	"answer": "选项A"
}
```

## OCS 配置

启动客户端后，复制界面里的“OCS 题库配置”，粘贴到 OCS 的“通用-全局设置-题库配置”中。

注意：API Key 只保存在桌面客户端本地，不要写入 OCS 用户脚本。

开发模式下，配置和缓存默认保存在 `llm-client/data/`。打包后的桌面客户端会保存到系统用户数据目录，例如 Windows 的 `%APPDATA%/OCS LLM Client/`。

## 稳定性配置

- `失败重试次数`：模型接口限流或临时失败时自动重试，建议 0-1。
- `缓存题目上限`：限制本地缓存体积，默认最多 500 题。
- `强制 JSON 响应`：优先让兼容接口返回 JSON；如果你的服务商报 `response_format` 不支持，可以关闭。
- `超时时间`：模型响应慢时调大；同时建议降低 OCS 的搜题线程数。
- `图片题识别`：开启后，图片题会自动调用视觉模型；如果文本模型连接失败且已配置视觉模型，也会自动回退到视觉模型并在日志中提示。

## 建议测试顺序

1. 在“模型配置”选择服务商模板，填写 API Key，保存。
2. 到“调试测试”点击“开始测试”，确认连接可用。
3. 在“手动试题测试”输入一道题，确认答案格式正确。
4. 到“OCS 接入”复制题库配置，粘贴到 OCS 全局设置。
5. 保持客户端运行，进入练习页观察“请求日志”。
