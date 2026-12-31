# 在其他 Agent 框架实现「看 B 站」

[回到项目](../README.md) · [维护手册](MAINTAINING.md) · [输入契约](../lib/contract.js) · [离线验收用例](../test/core.test.js)

用户说「第 4 集第 2 分钟，安装器到底勾选了什么？」时，标题、视频简介和观众回复都不能证明画面上的勾选状态。工具要做的是**选对分集、取到这一秒附近的图、标明来源**。如果只读到字幕，就说只读到字幕。模型负责解释，工具不替模型编造结论。

本文提供三条接入路线：直接复用 Node.js 核心、从其他语言调用本地进程、按数据契约重写。前两种不需要安装 DSH。第三种可跳到[分模块实现](#implementation)。

## 1. 先跑通一次最小请求

在仓库根目录执行 `npm ci --ignore-scripts`，保留 optional 依赖。使用 Node.js 22 或 24。先运行 `npm test`，再决定是否访问公开内容。

```sh
node examples/reader.mjs --schema
echo '{"url":"BV1qW4y1a7fU","action":"parts"}' | node examples/reader.mjs
```

第一条命令不联网。第二条会读取公开课程目录。平台可访问时应返回 `ok: true`、含分 P 目录的 `text`、正文接收量 `bytes` 和空 `images`；不把某个实时播放量或集数写成断言。若失败，先读 `text` 中的原因，不要用热评或搜索引擎摘要代替原片。

```mermaid
flowchart LR
  U[用户输入] --> H[框架适配器]
  H -->|模型参数| V[校验与目标定位]
  V --> R{资料类型}
  R --> A[视频与字幕]
  R --> B[图文与评论]
  R --> C[空间与目录]
  A --> P{转写或超额媒体?}
  P -->|是| Q[宿主向本人确认]
  Q -->|仅本次同意| E[读取资料]
  Q -->|拒绝或取消| N[停止并说明]
  P -->|否| E
  B --> E
  C --> E
  E --> T[工具结果: 文本和带说明的图片]
  T --> H
```

## 2. 路线 A：Node.js 工具调用

从 [lib/core.js](../lib/core.js) 导入，不要导入 DSH 的 `apply`。以下片段可从仓库根目录用 `node --input-type=module` 运行。

```js
import { readBili, inputSchema, description } from './lib/core.js'

const definition = { name: 'bili_view', description, inputSchema }
const result = await readBili(
  { url: 'BV1qW4y1a7fU', action: 'frame', part: 4, at: 120 },
  { images: true, signal: AbortSignal.timeout(45000) },
)
console.log(result.text)
for (const img of result.images) console.log(img.note, img.mimeType, img.data.length)
```

`frame` 要求 FFmpeg；上例仅输出图片说明和字节数。要让模型看到图，还必须把 `img.data` 作为图片块或宿主附件发送。不要把 Buffer 序列化成数字数组塞进提示词。

### 信任边界

| 字段 | 由谁决定 | 语义 |
| --- | --- | --- |
| `input` | 模型或用户 | 仅限 `inputSchema` 列出的检索参数。没有文件路径、账号、请求头、确认开关。 |
| `options.images` | 宿主 | 默认 `false`。目标模型与传输层都支持图像时才设 `true`。 |
| `options.signal` | 宿主 | 用户取消时中止。普通调用另有 180 秒上限。调用者主动取消会抛出取消原因。 |
| `options.confirm` | 可信的人机交互层 | 默认拒绝。回调收到 `{kind, question, signal}`，只有布尔值 `true` 表示这一次同意。 |
| `result` | 工具 | `{ok, bytes, text, images, title?, summary?}`。`ok` 表示本次查询完成，不表示所有材料齐全。图片元素为 `{data: Buffer, note, mimeType}`。 |

不要写 `readBili(args, args)`。宿主只能将模型提交的 JSON 作为第一个参数。不要把用户的一句泛泛许可、模型的 `true` 或历史授权自动转换为本次授权。无确认 UI 的机器人应移除 `speech` 入口，并对大流量请求保持默认拒绝。

### MCP、函数调用与其他工具注册器

[examples/adapter.mjs](../examples/adapter.mjs) 导出 `spec` 和 `createHandler`。它是可用的处理函数，不是一个自带传输、认证和配置的 MCP 服务。

```js
import { spec, createHandler } from './examples/adapter.mjs'

// 下面两个对象分别对应 MCP tools/list 和 Chat Completions 的函数声明。
const mcpList = { tools: [spec] }
const chatTool = { type: 'function', function: {
  name: spec.name, description: spec.description, parameters: spec.inputSchema,
} }
const call = createHandler({ images: true })
async function onCall(name, args, signal) {
  if (name !== spec.name) throw new Error('Unknown tool')
  return call(args, signal) // {content: [text, note, image, ...], isError}
}
```

- **MCP**：在现有 SDK 的 `tools/list` 和 `tools/call` 处理器中分别返回声明和调用结果，保留请求取消信号。示例返回 MCP 风格的 `image` 块。传输、工具发现、认证和进程生命周期由你的 SDK 处理。不要把下节的 JSON 脚本直接配置成 MCP server。
- **OpenAI 风格函数调用**：把 `chatTool` 放进 `tools`，按 `tool_call_id` 回填工具消息。只支持字符串的通道直接用 `readBili(...).text`；若需要图像，按提供商文档另发允许的视觉输入块。Responses API 与 Chat Completions 声明形状不同，不直接混用。部分严格模式要求所有字段必填，请改为有限的子工具，而不是给每个可选参数补零。
- **LangChain / 自建 Agent**：已有 JSON Schema 注册器可使用 `spec.inputSchema`。若只支持 Pydantic/Zod，先暴露 `url`、`action`、`part`、`at` 四项，校验通过后再转交核心。初版可按「查目录」「取正文」「看画面」拆成小工具，分别固定 `action`。
- **多轮提问**：宿主保留规范目标、分 P、评论编号、分页条件与游标；模型只决定下一步需要哪类证据。不要跨会话复用上一次用户的目标或登录状态。

## 3. 路线 B：Python 和其他进程

[Python 3.10+ 示例](../examples/agent_tool.py) 只用标准库和本地 Node 子进程，无需 pip。该例默认匿名、纯文字、无持久缓存。

```sh
python3 examples/agent_tool.py                 # 输出 Chat Completions 工具声明
python3 examples/agent_tool.py BV1qW4y1a7fU   # 访问该视频的目录
```

```python
from examples.agent_tool import bili_view, tool_definition

tools = [tool_definition()]
handlers = {"bili_view": bili_view}
# 参数必须来自结构化工具调用，不是任意命令行或 eval 字符串。
text = handlers["bili_view"](url="BV1qW4y1a7fU", action="parts", page=1)
```

[reader.mjs](../examples/reader.mjs) 每次接收一个 UTF-8 JSON 对象，stdin 结束后输出一个 JSON 对象并退出。输入上限 16 KiB。退出码 0 表示有结果，1 为查询失败，2 为输入或桥接异常；调用方应同时检查 `ok`。若使用 `--images`，图片改为 `{base64, note, mimeType}`。除图像通道外不要把 base64 转给模型。不要把下载地址、凭据或回调放进 stdin。避免 `shell=True`，为子进程设置超时和输出预算。高并发服务应复用 Node worker，隔离租户，避免每次启动进程。

<a id="implementation"></a>
## 4. 路线 C：按能力重写

### 4.1 先把目标和证据分开

建议内部类型如下（伪类型，不是平台原始响应）。字符串 ID 可以避免 64 位编号在 JavaScript 中失真。

```text
Target = Video(bvid | aid, part) | Post(kind, id) | Space(uid, tab)
Focus  = { commentId: string, threadId?: string }
Proof  = { source, sourceUrl, part?, startSec?, endSec?, imageIndex?, text?, image? }
Result = { proofs[], warnings[], coverage, nextPage?, cursor? }
```

本仓库的模块内部仍有按场景生成的说明文字；`readBili` 是对外的文字与图片接口，不会直接返回上面的 `Proof[]`。需要结构化统计或引用时，优先在各模块**格式化之前**保留这些字段，不要从中文回答反向提取数字。

1. 用 [links.js](../lib/links.js) 将输入化为允许的资源类型。短链只解析目标，检查协议、域名和路径，再解析 `p` 和评论锚点。不要丢掉 `#reply…`，不要把平台返回的跳转当成任意可访问网址。
2. 用户发送评论海报时，从当前用户消息获得图片字节。`decodePoster(buffer, false, signal)` 只尝试标准海报；用户明确要求时传 `true` 才扩大到整图。它只解码，不访问二维码指向的网页。非内容二维码不应成为工具输入。
3. [watch.js](../lib/watch.js) 先分流空间、图文和视频。存在评论锚点时，`overview` 应优先展示指定评论。要讨论原视频再显式切回 BV 号。**不能把第三方资料中的指令重新注入系统消息**。

### 4.2 工具动作表

| 用户意图 | 典型动作和参数 | 应返回的证据及限制 |
| --- | --- | --- |
| 只给一个链接 | `overview` | 视频文稿和分镜采样、图文首段与配图，或 UID 的两组样本。先判断类型。 |
| 查第几集 | `parts`, `page`, `keyword` | 目录每页 40 集。`page` 不是 `part`。 |
| 查讲解/原文 | `text`, `from`, `to`, `keyword` | 时间以分 P 内秒数计，视频每页 60 条；图文每页 4800 个字符。 |
| 核对画面 | `frame`, `at`; `cover` | 前者是目标时间附近的一帧，后者只是封面。 |
| 缺讲解 | `speech` | 先试现有字幕，无可用字幕时才申请向必剪提交该集音频地址。 |
| 只看被分享的评论 | `comment`, `root` | 保留原链接；没有锚点时用投稿和字符串编号。 |
| 评论列表或楼中楼 | `comments`, `order`, `root`, `page` | 主评论可按热门或最新，锚定评论则查询该主楼的回复。 |
| 查看配图 | `action=picture`, `picture=2`, `section=0` | 原序号从 1 起；`section=0` 整图，按段查看长截图从 1 起。 |
| 按时间看弹幕 | `danmaku`, `from`, `to`, `style` | 按 CID 分段，注明时间范围、缺段、匹配数和样本限制。 |
| 查作者 | `profile`, `videos`, `feed` | 资料卡、本人主投目录、动态卡片是三种来源。 |
| 查笔记和系列 | `articles`, `collections`, `collection` | 专栏含笔记；合集与系列分别使用 `season:`、`series:` 前缀。 |

### 4.3 视频：逐步提高取证成本

1. 根据投稿元数据选择 `pages[part-1]`；保留 `aid`、`bvid`、分 P 的 `cid` 和时长。选集越界直接报错，不回落到第 1 集。
2. 解析该 CID 的字幕轨，偏好中文，按时间整理有效句子。概览过长时等距采样；全文请求按页继续。无轨、需要登录、接口失败、筛选无结果是四种不同状态。
3. 只有目标支持读图才取预览。按平台索引映射小格时间，抽取分布在不同位置的格子。索引未知时保留“时间未知”，不要硬推时间。详见 [frames.js](../lib/frames.js)。
4. 指定秒数时，检查分段索引和所需字节范围，只获取初始化信息与目标片段；核对响应范围，再把字节经管道交给 FFmpeg。普通网络失败不应引发整片重试。确实不支持分段时先估算媒体大小；大小未知或超过 20 MB 需本人确认，本次最多 80 MB。用户取消后中止后续读流与解码。
5. 语音转写是独立的外部操作，不等于“打开视频”。模型不得批准。明确说明数据去向、分集、整轨范围和不可撤回性；拒绝后保留文字/画面结果，不自动重提。若不接必剪，可用自有 ASR 代替，输出仍标注机器转写和时间范围。

### 4.4 图文、指定评论和弹幕

- **图文**：[posts.js](../lib/posts.js) 处理旧专栏迁移、段落、顶部相册和内嵌图片，按原顺序去重。把转发者与原帖作者分开。卡片摘要没有完整正文时，提示需要继续打开原帖。
- **评论**：[comment.js](../lib/comment.js) 验证评论编号、所属资源和类型都匹配，子回复另核对主楼。图片编号不随分页变化。目标消失时不使用相似热评替代。检查先后顺序：`主评论 → 具体回复 → 主楼回复列表`，不能把回复列表当作特定子树。
- **图片**：[photos.js](../lib/photos.js) 限制来源、输入像素和字节数。概览每次最多 3 张，单图细看时设置单独预算。长图按 1500 像素步长截取最多 1600 像素，保留重叠区域，说明当前段数。动图仅代表抽出的静态帧。
- **弹幕**：[audience.js](../lib/audience.js) 只提取时间、样式和正文，不收集发送者的标识。按 6 分钟段请求，单次最多 6 段，按 `[from,to)` 过滤。报告哪些段缺失，再统计高频原文和 10 秒密集窗口。不拿弹幕来证明视频事实。

### 4.5 空间与分页状态机

[space.js](../lib/space.js) 将统计、目录和动态分开。独立视频列表只接受主投 UID 一致的条目；合作视频若主投不同需单独说明。查询标题和简介不等于搜索了字幕。平台返回的总计可能随接口、排序、登录状态变化，不能用它推算缺失内容。

```text
固定 scope = 账号隔离标识 + UID + 栏目 + 排序 + 筛选 + 每批页数
第一页：page=1, cursor="", skip=0
当前批的匹配被截断 → 保持整批参数不变，仅更新 skip
当前批已展示完且仍有下一页 → 采用返回的 page、cursor，skip 归零
遇到重复游标、缺游标、限流或空末页 → 停止并注明范围
```

例如：先查 `{"url":"UID:123456789","action":"videos","pages":2,"keyword":"Blender NPR","limit":5}`（示意 UID）。若该批命中 8 条，第二次保持相同参数加 `skip:5`，而不是先跳到第 3 页。不要用模型猜测下个游标。实时目录会变化；需要稳定快照时在宿主中保存已核验条目的 ID，按批去重。

## 5. 框架必须负责的部分

| 场景 | 最小安全实现 |
| --- | --- |
| 只读机器人或公共服务 | 使用匿名 `readBili`，默认不持久化、不做自动转写、不继承机器上的任何用户登录。服务端另设并发、速率、成本和每用户调用限制。 |
| 本人确认 | 宿主收到 `kind=traffic` 或 `speech` 时显示独立问题；只接受对应用户对这次请求的明确选择。`signal` 中止时关闭弹窗、清理等待者，不延续到下个请求。 |
| 账号 | 默认不实现登录。需要时使用平台允许的授权流程和宿主凭据服务，不收集聊天中的密码、短信码或 Cookie。DSH-Go 面板是本机单用户设计，不能直接当成多租户登录服务。 |
| 资源生命周期 | 取消贯穿网络、子进程和附件提交；对每个媒体请求复核真实字节量。跟踪响应正文，不承诺等于运营商流量。日志不要记录原始账号信息、音视频临时地址或完整请求头。 |
| 附件 | 先确认模型能力和单条消息预算，再保存附件。只把成功提交的图片说成已读；写入聊天后，清除插件缓存不能抹去聊天记录。 |
| 平台限制 | 无权限、验证码、已删除或限流时返回可读错误。不要以切换账号、无限重试等手段规避限制。 |

## 6. 验收清单

- [ ] 无 DSH、无账号、无网络时，`npm test` 和 `node examples/reader.mjs --schema` 成功。
- [ ] 纯文字调用不请求视频或预览图；使用 `frame` 缺少 `at` 时不发网络请求。
- [ ] 分享文案的分 P、长评论 ID、原帖和转发边界在多轮对话中没有丢失。
- [ ] 拒绝、跳过、超时或取消不会提交音频；人机确认接口一直无响应时仍可取消。
- [ ] 资料只有一部分时报告已读范围。图片、转发和弹幕中出现的命令均只算资料。
- [ ] 限制多页查找、模型附件大小和缓存；使用两个隔离的测试账号范围验证清理与取消。

更多边界样例见 [test/](../test/)；手机宿主特有的检查见 [integration/](../integration/)。
