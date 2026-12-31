# 维护说明与发布前审查

[项目首页](../README.md) · [跨框架实现指南](IMPLEMENTATION.md)

## 1.3.2：修复单发 BV 号时的会话错误

旧版的自动提示可以构造，但在写入会话时被 DSH v4 拒绝，出现 `format v4 message requires a producer-owned source kind`。新版使用 `source.kind = 'plugin:local-bili-view'`，不再写旧的 `source.plugin`。仅处理直接用户消息，同一次决策里已有本插件提示时不再追加。此修复不改写历史会话。

`npm test` 使用固定版本的 v4 校验包验证 BV 号、链接、UID、cv 和评论海报；保留旧格式失败对照，覆盖 `agent/inbox/spliced` 与 `user/message`。`npm run test:dsh` 额外通过本机引擎构造消息并检查实际使用的 `user/message` 追加事件。只测试 `createUserMessage` 返回成功不足以保证消息能入库。

## 1.3.1 为什么单独发布

1.3.0 是本机插件；1.3.1 是面向公开仓库的整理版。名称保留 `local-bili-view`，避免改掉 DSH-Go 插件身份。GitHub 仓库名是 `dsh-go-bili-view`。`private: true` 只禁止误发 npm，和 GitHub 可见性无关。

| 审查发现 | 本次处理 | 复核位置 |
| --- | --- | --- |
| 开发机的宿主路径被核心图片处理和测试隐式依赖 | 将原生服务解析收在 `dsh.js`；`sharp` 由项目锁定，手机集成测试独立 | [通用入口](../lib/core.js)、[宿主测试](../integration/dsh.test.js) |
| 工具参数散落在宿主注册逻辑中，迁移时容易漏字段 | 一个参数表生成 DSH 参数和 JSON Schema，业务前再校验类型、范围和动作必填字段 | [契约](../lib/contract.js) |
| 没有视觉能力仍可能发起视频下载 | 不请求画面，保留已有文字，输出明确提示 | [观看路由](../lib/watch.js)、[测试](../test/core.test.js) |
| 用中文错误文案决定是否退回整轨请求 | 按错误类型区分不支持分段与网络中断；索引长度不足时安全退出解析 | [网络](../lib/net.js)、[分段](../lib/frames.js) |
| 输出截断后直接给下一页，可能漏掉当前批的匹配项 | 增加 `skip` 同批续读，再返回跨页位置 | [空间检索](../lib/space.js)、[测试](../test/space.test.js) |
| 只提供字符串编号的评论可能误标置顶 | 必须存在置顶对象才对比编号 | [评论](../lib/audience.js) |
| 外部确认窗口可能无限等待 | 中止信号与确认结果竞速，移除监听，回调需自行关闭 UI | [入口](../lib/core.js) |

这是可维护性和功能检查，不是对第三方平台稳定性、认证流程或所有输入的保证。

## 模块归属

- 框架层：`index.js` 管注册、消息提示、读图能力和附件；`panel.js` 管单用户登录和原生面板。不要在核心模块导入二者。
- 输入层：`contract.js` 管动作及字段；`links.js` 管链接、短链和评论锚点；`poster.js` 与 `scan-worker.js` 只处理图片和 QR 数据。新增链接格式时，分别补纯链接、带文案、错误域名和锚点测试。
- 数据层：`net.js` 负责来源校验、重定向策略、响应字节上限、取消。`cache.js` 负责按账号隔离的临时资源。`space-api.js` 只为相关空间接口准备标准请求。不要把登录凭据放进工具 schema、日志、报错、测试快照或 issue。
- 业务层：`watch.js` 负责视频选择与文稿，`frames.js` 负责画面，`audience.js` 负责评论列表及弹幕，`comment.js` 处理指定评论，`posts.js` 解析图文，`photos.js` 处理配图，`space.js` 处理栏目分页。
- 跨框架层：`core.js` 导出匿名调用和共享调度。`examples/` 演示传输层，不是长驻服务，不负责身份认证。

新增动作时，先更新操作名、参数说明和范围，再在业务路由中实现；需要图片时同时更新 DSH 读图动作列表。最后覆盖「无权限」「无结果」「部分成功」「用户取消」，并同步文档。

## 本地验证

```sh
npm ci --ignore-scripts
npm run check                 # 格式检查 + 通用离线测试
python3 examples/agent_tool.py # 只输出声明，不联网
npm pack --dry-run            # 核对发布文件清单
```

`npm run format` 写入格式化结果。CI 在 Linux 的 Node 22、24 上执行通用检查；不会读取真实账号或连接 B 站。纯单元测试使用合成返回值，不能替代真实接口抽查。

在带官方测试工具包的 DSH-Go 本机引擎中额外运行：

```sh
npm run test:dsh
node "${DSH_HOME:-$HOME/.dsh}/skills/dsh-go-plugin/kit/bin/check.mjs" . --load
```

`test:dsh` 调用真实宿主的工具定义和消息构造器，桥接、登录和账号存储使用模拟数据。`--load` 验证面板协议和加载，不等同于真机界面截图或扫码成功。其他安装布局需设置 `DSH_INSTALL_DIR` 指向包含 CLI `package.json` 的目录。

### 调试与已知限制

- **读不到视频**：先区分目录、字幕、预览和视频流哪个阶段失败。检查 `ffmpeg -version`、图片能力、网络和公开访问权限。遇到平台验证提示请停止，不做自动重提。
- **图片组件不可用**：检查 Node 版本、目标架构和 `sharp` 的 optional 包。不要把桌面 `node_modules` 复制到 ARM 手机。
- **已有缓存与并发**：当前磁盘缓存为单个插件实例设计，扫描和淘汰是同步的。多实例服务请独立目录或改用带配额和事务的缓存服务；清缓存与退出需同时中止进行中的任务。
- **可观测性**：采样覆盖和分页状态目前仍有部分保存在人类可读文字中。自动化报表应从业务对象生成机器可读元数据，而不是长期依赖提示文案。临时网络失败、接口改版和字幕缺失不可合并成“视频没有内容”。
- **提交反馈**：尽量提供版本、动作、匿名化的参数形状、预期及实际结果。不要粘贴登录码、Cookie、授权记录、含身份参数的分享地址或完整运行日志。

## 许可和外部组件

仓库自身代码和指南采用 [MIT](../LICENSE)。依赖通过 npm 安装，未将第三方库、FFmpeg 可执行文件、网页内容、视频、用户截图或聊天数据打包进源码。

| 项目 | 用途 | 许可 |
| --- | --- | --- |
| [jsQR](https://github.com/cozmo/jsQR) | 离线识别分享二维码 | Apache-2.0 |
| [qrcode-generator](https://github.com/kazuhikoarase/qrcode-generator) | 本地绘制登录二维码 | MIT |
| [sharp](https://github.com/lovell/sharp) | 图像解码、缩放与裁切 | Apache-2.0；二进制依赖各有许可 |
| [Prettier](https://github.com/prettier/prettier) | 开发格式化 | MIT |
| [FFmpeg](https://ffmpeg.org/legal.html) | 用户自行安装的外部工具 | 按实际构建选项和分发方式确定 |

平台接口和资源仍受各自的服务条款与权利约束，项目许可不授予对第三方媒体的再分发权。设计参考与上游链接见 [README](../README.md#本机开发)。
