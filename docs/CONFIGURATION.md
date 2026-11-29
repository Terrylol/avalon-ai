# 模型与环境配置

[返回 README](../README.md)

## 模型配置

在页面右上角“模型配置”填写：

| 配置      | 说明                                                                                                                |
| --------- | ------------------------------------------------------------------------------------------------------------------- |
| 接口地址  | OpenAI 兼容 Chat Completions 基础地址，例如 `https://your-provider.example/v1`，也接受完整 `/chat/completions` 地址 |
| API Key   | 对应服务商的模型凭据                                                                                                |
| 模型名    | 服务商实际提供的模型 ID                                                                                             |
| 座位覆盖  | 可为 1–7 号座位指定不同模型、地址和 Key；每个字段留空时沿用全局值                                                   |
| JSON 模式 | 发送 `response_format: {"type":"json_object"}`；接口不支持时关闭                                                    |
| 保存配置  | 默认关闭，Key 仅在当前页面内存；开启后以明文保存到该浏览器 localStorage                                             |

“测试全局连接”会真实调用一次模型。未单独配置座位时，各玩家共用同一个模型配置，但仍拥有独立上下文。

游戏和角色复盘使用对应座位的当前配置；经验压缩统一使用全局配置。修改配置后，下一次请求（包括重试）会使用新配置。已开局的身份和冻结经验不会随之变化。

## 当前请求参数

参数由 `server/model.js` 定义：

- `temperature: 0.7`
- `max_tokens: 8192`
- `stream: false`
- 单次请求超时 180 秒
- JSON 模式开启时附带 `response_format`

这些参数目前没有页面输入项，也不通过 `.env` 调整。如服务商有不同约束，需要修改该模块。返回 `finish_reason: "length"`、无正文、非法 JSON 或非法行动时，本步不提交，按普通或全自动模式重试。

浏览器通过本机 `/api/chat` 转发，模型接口不需要向浏览器开放 CORS；需要本机 Node 服务能够访问服务商。

## 环境变量

在仓库根目录执行 `cp .env.example .env`。`npm start` 读取当前工作目录的 `.env`；修改后重启服务。相对路径也基于当前工作目录，因此始终先 `cd` 到仓库根目录。

| 环境变量                    | 默认值         | 用途                                              |
| --------------------------- | -------------- | ------------------------------------------------- |
| `PORT`                      | `3210`         | 本机监听端口                                      |
| `MEMORY_STORAGE`            | `json`         | 正式经验存储，只能是 `json` 或 `supabase`         |
| `MEMORY_DATA_DIR`           | 项目内 `data/` | 本机数据目录。`.env.example` 显式设置为 `./data`  |
| `SUPABASE_URL`              | 无             | 选用 Supabase 时的项目 URL                        |
| `SUPABASE_SECRET_KEY`       | 无             | Supabase 服务端 Secret Key                        |
| `SUPABASE_SERVICE_ROLE_KEY` | 无             | 兼容旧版服务端 JWT Key，优先使用上面的 Secret Key |

模型 Key 在页面设置，不要把它误填成 Supabase Key。

## 默认 JSON

```env
PORT=3210
MEMORY_STORAGE=json
MEMORY_DATA_DIR=./data
```

无需安装数据库。使用一个 Node 进程管理同一数据目录；不要让多个进程同时写同一 JSON 文件。

## 可选 Supabase

1. 在自己的 Supabase 项目 SQL Editor 执行仓库中的 [schema.sql](../supabase/schema.sql)。从旧版升级时也需执行新版 SQL。
2. 设置环境变量并重启：

```env
MEMORY_STORAGE=supabase
MEMORY_DATA_DIR=./data
SUPABASE_URL=https://your-project.supabase.co
SUPABASE_SECRET_KEY=your-server-secret-key
```

SQL 建立正式经验表、事务导入和压缩替换函数，并启用 RLS；仅服务端角色可读写。不要使用 publishable / anon Key。

只有正式经验进入 Supabase；档案、自动复盘总结和统计来源仍保存在 Node 服务所在机器。Supabase 不可用时不会悄悄切回 JSON 创建第二份经验库，本机档案仍可独立保存。

不同设备连接同一 Supabase 项目时共用经验池，包括编辑、删除和自动压缩结果；各自的本机档案和浏览器进度不共享。

## 常见问题

- **HTTP 401 / 403**：检查对应服务商的 Key、模型权限和接口地址。
- **非 JSON 响应**：检查地址是否指向 API，而非网页或登录页；尝试关闭不受支持的 JSON 模式参数。
- **JSON 被截断**：当前输出上限为 8192 tokens；部分推理模型可能先消耗大量输出额度，需要使用能在此额度内完成简短决策的模型。
- **刷新后模型无法调用**：若未勾选保存，Key 在刷新后丢弃，需重新填写。
- **Supabase 缺表或函数**：执行最新版 `supabase/schema.sql`，并确认使用服务端密钥。
- **本地数据无法写入**：检查磁盘空间、目录权限和是否使用持久磁盘；损坏文件会保留并报错。
