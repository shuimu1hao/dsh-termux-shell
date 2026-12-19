# dsh-termux-shell

DeepSeek Harness（dsh）在 **Android / Termux** 上的兼容插件：注册一个 `termux_bash` 工具，通过 `ctx.subprocess` 直接运行 `bash -c`；同时补上 Android 缺少的四处平台支持——会话日志的原子发布（硬链接被拒时改用 rename）、**侧边栏终端所需的进程检查器**、**图片解码所需的 sharp WebAssembly 回退**（0.5.0 起），以及**附件上传所需的 Android 安全发布路径**（0.6.0 起）。

## 适用范围（Environment / Compatibility）

本插件的兼容性是**逐机型、逐系统版本**验证的，结论不能外推。各版本的实测环境如下：

| 版本 | 验证环境 | 说明 |
|---|---|---|
| ≤ 0.1.x | 小米 10 + MIUI + Termux | 仅在该机型/系统上验证。**不适用于 vivo X200 等其他机型**：这些机器上会话首条消息必然报 `EACCES ... link ...session.v4.jsonl.zstd`，需要 0.2.0+ |
| 0.2.0 | vivo X200（V2415A）+ Android 16（API 36）+ OriginOS + Termux | 已在该环境实测（`node --test` 19 项 + `dsh web` 端到端） |
| 0.3.0 | 同上（vivo X200 / Android 16 / OriginOS + Termux） | 只改模型可见文案与文档，未新增平台相关代码，`node --test` 21 项通过 |
| 0.4.0 | 同上（vivo X200 / Android 16 / OriginOS + Termux） | 新增侧边栏终端的 Android 进程检查器（见下文），`node --test` 27 项通过 |
| 0.5.0 | 同上（vivo X200 / Android 16 / OriginOS + Termux，dsh 0.3.0-rc.3） | 新增 sharp WebAssembly 回退，修复图片解码（见下文），`node --test` 39 项通过 |
| 0.6.0 | 同上（vivo X200 / Android 16 / OriginOS + Termux，dsh 0.3.0-rc.3） | 当前版本；新增附件上传的 Android 安全发布路径，修复所有类型文件上传（见下文），`node --test` 48 项通过 |

**0.2.0 也不保证适用于其他手机/系统。** 原因：

- 不同厂商 ROM 对 `link(2)`、应用私有存储、FUSE 挂载（`/storage/emulated/0`）的策略不同，硬链接被拒只是本机观察到的行为；
- 插件依赖 dsh 内部服务（`sessionPersistence`、`ctx.subprocess`）与 Termux 的路径约定。dsh 升级或 ROM 改动都可能让兼容层失效——`lib/compat.js` 会 feature-detect 并静默跳过，此时插件仍可加载，但会话日志问题会回归；
- 只用过本机一种 Termux 构建与一种 dsh 版本（`0.2.2-rc.5`）验证，未覆盖多版本矩阵。

因此：部署失败时先怀疑本机机型/系统差异，不要假设本项目已验证过你的环境。排查可让 AI Agent 查阅 **Android 官方文档**、**Termux 官方文档** 与 **你所用系统的官方文档**，或对照 [docs/INSTALL-Termux.md](docs/INSTALL-Termux.md) 的常见问题表。

## 为什么需要它

dsh 自带的 bash 工具走 `@deepseek-ai/dsh-sandbox-local`，其 runner 链（bwrap、Landlock）在 Android 上没有可用后端，因此在 `read-only` / `workspace-write` 策略下每条命令都会 fail-closed 报 `SANDBOX_UNAVAILABLE`。`danger-full-access` 不走 runner 链（直接以进程权限执行），此时内置 `bash` 可用。本插件不改动沙箱层，只额外提供一个**无文件隔离**的 shell 工具；它在任何预设下都不受文件沙箱约束。

插件还会通过 system prompt 章节提示模型：沙箱预设下内置 `bash` 不可用，请改用 `termux_bash`；`danger-full-access` 下两者都可用。

第三个问题是 Web 侧边栏终端。`subprocess-local` 在分配 PTY 前构造“终端进程检查器”，该工厂只认识 `linux` / `darwin` / `win32`，在 Termux（`process.platform === 'android'`）上直接抛错，于是 **新建终端** 每次都失败：

```
终端错误：subprocess-local: terminal inspection is unsupported on platform android
```

Android 的 `/proc` 就是 Linux 的那一套，`LinuxProcessInspector` 在同 UID 下可原样工作；插件因此通过 `subprocess.terminalInspector` 这个注入点装上 Linux 检查器，见下文。

## 功能

- `termux_bash` 工具参数：`command`（必填）、`description`（必填）、`workdir`、`timeoutMs`
- **工作区/临时文件约定**（0.3.0 起）：工具描述与 system prompt 章节都会写入草稿归 `<workspace>/.tmp/`、一次性文件走 `$TMPDIR`、不往 `$HOME` 根写脚本等规则，见下节
- Termux 环境：`$PREFIX/bin` 置于 `PATH` 首位、`TMPDIR=$PREFIX/tmp`、UTF-8 locale、`TERM=dumb`/`NO_COLOR=1`/`PAGER=cat`
- 输出与内置 bash 工具一致的形态：stdout、`[stderr]`、`[exit code: N]` / `[killed by signal: X]` / `[timed out after Nms]`
- 输出上限 64 KiB（尾部截断），超出部分写 spill 文件
- 复用 `@deepseek-ai/dsh-subprocess` 的进程管理：超时 `SIGTERM` → `SIGKILL`、调用取消、组合卸载时回收进程
- **Web 侧边栏终端**（0.4.0 起）：安装 Android 上缺失的进程检查器，使右侧边栏的 **新建终端** 能正常分配 PTY、显示输出、响应 Ctrl-C 并干净退出
- **会话日志原子发布**（0.2.0 起）：硬链接被 Android 拒绝时改用 rename，会话首条消息不再报 `EACCES ... link`
- **图片读写**（0.5.0 起）：为宿主的 sharp 提供 WebAssembly 绑定，`read_image` 工具和 Web 界面上传/预览图片不再报 `Could not load the "sharp" module using the android-arm64 runtime`
- **附件上传**（0.6.0 起）：图片、音频、Word 等所有文件的上传/入库不再报 `EACCES: permission denied, open '/data/data'` 或硬链接 `EACCES`；发布改用 rename/符号链接，目录 fsync 只到 `DSH_HOME` 为止

## 工作区与临时文件约定（0.3.0）

Android 上把临时文件和脚本写进 `$HOME` 是一个反复出现的漂移问题，原因在本机是实测过的：

- 工作区通常在 `/storage/emulated/0`（FUSE）：`chmod +x` 报 `Permission denied`、`ln -s` 直接失败，`.bin/*`、venv、编译产物都落不了地；一旦需要可执行位或符号链接，"挪到能跑的地方" 默认就是 `$HOME`。
- 不少工具硬编码 `$HOME`：`~/.npm`、`~/.cache`、`~/.config`、`~/.shortcuts`（Termux:Widget 强制位置）。
- 没有成文规则时，第一条 `write` 一旦把路径定成 `~/xxx.sh`，后续所有 `edit` 都会顺着绝对路径继续走，越走越远，最后工作区里只剩文档。

本插件现在把规则直接写进**模型可见的两处文本**（`lib/termux.js` 的 `TERMUX_WORKSPACE_RULES`，同时拼进工具描述和 system prompt 章节），每个新会话的第一轮就能读到：

| 规则 | 要求 |
|---|---|
| 草稿/生成物 | 放 `<workspace>/.tmp/`，任务收尾删除 |
| 一次性中间文件 | 用 `$TMPDIR`（Termux 的 `$PREFIX/tmp`，本来就不在 `$HOME`） |
| 脚本 | 不写进 `$HOME` 根，写在工作区里用 `bash <script>` 跑（FUSE 没有可执行位，本来也只能这么跑） |
| 例外 | 只有真正属于家目录的路径（`~/.config`、Termux:Widget 要求的 `~/.shortcuts`、npm/pip 缓存）才写 `$HOME`，且动手前说明理由、收尾报告留下的东西 |
| 已漂移的文件 | 已经在 `$HOME` 且被反复编辑的文件，迁回工作区，而不是接着在原地改 |

这是**提示层约束**，不是沙箱：`termux_bash` 依旧以进程权限执行任意命令，插件不会拦截对 `$HOME` 的写入。规则的可执行性靠 `test/termux.test.mjs` 里的文案断言保证（关键词缺失会测试失败）。

## 会话日志兼容（Android 硬链接）

Android 在应用私有存储和共享存储上都拒绝硬链接（`link(2)` 返回 `EACCES`）。dsh 的会话日志（JSONL）首次落盘时用「临时文件 + 硬链接」发布，因此每个会话的第一条消息都会失败：

```
dsh: EACCES: permission denied, link '.../session.v4.jsonl.zstd.<hex>.tmp' -> '.../session.v4.jsonl.zstd'
```

本插件注入 `sessionPersistence` 服务，只包住它的 `materialize`（首次落盘）：硬链接被拒时，用同样的编码内容改为 `rename` 原子发布。后续追加是普通写入，不经过硬链接。dsh 本体不做任何修改；如果服务内部结构与预期不符（例如 dsh 升级后改名），包装会自动跳过，不影响其他功能。

## 侧边栏终端兼容（Android 进程检查器）

右侧边栏的 **新建终端** 走 `subprocess-local.spawnTerminal`。`spawnTerminal` 在做任何其他事之前先调用 `createProcessInspector()` 构造进程检查器（用于前台进程组、活动状态和退出清理），而这个工厂只实现了 `linux` / `darwin` / `win32`：

```js
if (platform === 'linux') return new LinuxProcessInspector(arch, internals)
if (platform === 'darwin') return new MacProcessInspector(internals)
if (platform === 'win32') return createWindowsProcessInspector()
throw new Error(`subprocess-local: terminal inspection is unsupported on platform ${platform}`)
```

Termux 里 Node 的 `process.platform` 是 `android`，所以这一行直接抛错，PTY 根本没被创建，浏览器只收到：

```
终端错误：subprocess-local: terminal inspection is unsupported on platform android
```

Android 的 `/proc` 与 Linux 相同（`/proc/<pid>/stat`、`/proc/<pid>/fd/0`，同 UID 进程可读），`kill(-pgid)` 也可用，因此 `LinuxProcessInspector` 在 Termux 上原样可用。`LocalSubprocessRuntime` 为此保留了公开注入点 `terminalInspector`（源码注释为 “Test hook for platform process inspection; production resolves lazily on terminal spawn”）。本插件在 `apply` 时：

1. 只在 `process.platform === 'android'` 时动作；
2. 只在服务确实声明了 `terminalInspector`、且当前为空时注入，不碰远程 provider，也不覆盖别人已装的检查器；
3. 从已安装的 dsh 树里取 `createProcessInspector`：`lib/runner-launch-*.js` 是带哈希的打包 chunk、导出名被压缩（`createProcessInspector as D`），所以按函数名/错误文案匹配，而不是按导出键取；
4. 用 `createProcessInspector('linux', process.arch)` 构造并写回；卸载时只在值仍是自己装的那个时复原。

dsh 本体不做任何修改。任何一步不成立（chunk 找不到、注入点缺失、dsh 升级改结构）都只打一条 warning 并保持原状，插件其余功能不受影响。定位顺序：`$DSH_SUBPROCESS_LOCAL_DIR` → 运行入口（`process.argv[1]`）的 Node 解析 → 入口路径里的 `node_modules/@deepseek-ai/` → 入口/cwd 祖先目录与 `$HOME` 下的安装目录。

验证过的行为（vivo X200 / Android 16 / Termux）：PTY 分配成功、`printf` 输出可见、`sleep 30` 期间 `foregroundPgid` 切到子进程、Ctrl-C 回到提示符、`terminate()` 干净退出。

## 图片兼容（sharp WebAssembly 回退，0.5.0）

dsh 的整条图片链路——`read_image` 工具、Web 界面上传图片、入库时的归一化/缩放、发给模型前的图片变体——都通过 `sharp` 解码（`@deepseek-ai/dsh-attachment-local` 懒加载它）。sharp 只为 linux/darwin/win32 提供原生绑定；Termux 里 `process.platform === 'android'`（bionic libc），没有 `@img/sharp-android-arm64`，于是**每一次读图/传图**都失败：

```
Could not load the "sharp" module using the android-arm64 runtime
```

sharp 自己的加载器有一个文档化的最后回退：`require('@img/sharp-wasm32/sharp.node')`，纯 WebAssembly 构建，任何 Node 支持的平台都能跑。dsh 安装树里没有装它。

本插件的做法（dsh 本体不做任何修改）：

1. 插件自己的 `node_modules` 里带上 `@img/sharp-wasm32`（`dependencies` 声明，安装见下）；
2. `apply` 时只在 Android 上动作：先定位宿主的 sharp 并试加载，**已经能加载就什么都不做**；
3. 加载失败时安装一个窄范围的 `Module._resolveFilename` 重定向：只有 `@img/sharp-wasm32/*`（及旧版 sharp 用的 `@img/sharp-libvips-wasm32/*`）这类请求、且只在宿主树解析失败（`MODULE_NOT_FOUND`）时，才改由插件目录里的副本应答。宿主自己的 sharp JS 保持权威；将来宿主树自己装了 wasm 包，原生解析优先，重定向自动让位；
4. 装好后再次试加载 sharp 验证；仍失败则撤掉重定向并打一条 warning。卸载插件时恢复原解析器。

**安装/升级后必须在插件目录执行一次依赖安装**（wasm 包约 10 MB，来自 npm registry，不需要编译）：

```bash
cd ~/dsh-plugins/dsh-termux-shell
npm install --omit=dev --legacy-peer-deps
```

`--legacy-peer-deps` 是必需的：插件对 `@deepseek-ai/dsh-*` 的 peerDependencies 在插件目录里解析不到，npm 的默认 peer 解析会崩（`Cannot read properties of null (reading 'children')`）。缺了这一步插件仍正常加载，但图片问题依旧，启动日志会出现 `dsh-termux-shell: image reads/uploads stay unavailable because @img/sharp-wasm32 is not installed...`。

版本匹配：wasm 包与宿主 sharp 的 `major.minor` 一致即可（当前 dsh 0.3.0-rc.3 带 sharp 0.35.5，插件依赖 `~0.35.5`）。不一致时插件打 warning 但仍尝试安装，sharp 自己的 libvips 版本检查是最终权威。dsh 升级换了 sharp 大版本后，把插件的 `@img/sharp-wasm32` 依赖同步到对应版本再 `npm install`。

已验证（vivo X200 / Android 16 / Termux，dsh 0.3.0-rc.3）：PNG/JPEG/WebP/GIF 解码与编码、4000×3000 缩放到 800px、EXIF `.rotate()`、真实工作区 PNG 读取全部通过。

限制：

- WebAssembly 解码比原生慢（大图首次解码秒级），属预期；
- HEIC/HEIF（部分安卓相机默认格式）仍不受支持——这是 dsh 部署层只接受 PNG/JPEG/WebP/GIF 的限制，与本平台无关，先转成 JPEG 再读；
- 读取共享存储（`/storage/emulated/0`）里的图片仍需 Termux 已执行过 `termux-setup-storage` 并授予存储权限，这是 Android 权限问题，不在本插件范围内。

## 附件上传兼容（Android 发布路径，0.6.0）

sharp 修好之后，上传仍然失败——而且**不止图片，音频、Word 等一切文件都失败**。原因是 `LocalAttachmentStore` 的发布路径还有两处 Android 致命步骤（与解码无关）：

1. **系统目录 fsync**：`ensureDurableHome` 为了崩溃持久性，把 `DSH_HOME` 的每一级祖先目录都 `open(O_RDONLY)` + `fsync` 一路到文件系统根。Android 上 `/data/data`、`/data`、`/` 对 Termux uid 不可读，于是**任何文件的第一次入库**都报：

   ```
   EACCES: permission denied, open '/data/data'
   ```

2. **硬链接发布**：对象与显示名别名都用 `link(2)` 发布，Android 在应用私有存储上拒绝硬链接（`EACCES`）——与会话日志那个问题同源。

本插件在 `apply` 时通过 `ctx.inject(['attachments'], …)` 拿到挂载的 store 实例，只包住四个保存方法（`saveImage` / `saveImages` / `saveFile` / `saveFileStream`），用 Android 安全原语发布**完全相同的内容寻址布局**：

- 暂存写入 + 文件 fsync 照旧；发布优先硬链接，被拒时改用**原子 rename**；
- 显示名别名：硬链接 → 符号链接 → 复制，逐级回退；
- 目录 fsync 只走到 `DSH_HOME` 为止，绝不进入不可读的系统祖先（持久性保证在 Android 上放宽为尽力而为，文档在此明示）；
- EEXIST 去重仍按 sha256 校验，损坏对象报 `ATTACHMENT_CORRUPT`，与原实现一致。

**读取路径一行不改**：原 `readImage` / `readFileStream` / `readImageRequest` 按摘要校验同一路径，直接可用。**图片归一化策略保持权威**：包装调用宿主包自己导出的 `prepareImageFile`，准入限制、缩放、编码与 shipped 策略完全一致。dsh 本体不做任何修改；卸载时恢复原方法。

已验证（vivo X200 / Android 16 / Termux，dsh 0.3.0-rc.3，真实宿主包往返）：3000×2000 PNG 经真实 sharp 归一化入库（2508×1672）、`readImageFile` 读回、模型请求变体生成、中文名 `.docx` 上传读回、512 KiB 分块音频流上传读回、多图批量入库，全部通过。

## 安装

```bash
dsh plugin --profile <profile> add ~/dsh-plugins/dsh-termux-shell
```

Termux 上的完整步骤见 **[docs/INSTALL-Termux.md](docs/INSTALL-Termux.md)**：包含 `github.com` 被阻断时的 zip 安装方式、为什么不能从 npm 装、以及升级/卸载/排障。要点：源码和 profile 放在 `$HOME`（不要放 `/storage/emulated/0`），Node ≥ 24.9，pnpm 在 PATH。

0.5.0 起安装/升级后还要在插件目录执行 `npm install --omit=dev --legacy-peer-deps` 拉取 sharp 的 WebAssembly 绑定（见上文「图片兼容」），否则图片读写仍不可用。

本包声明了 `dsh.bundle`，所以安装后会自动加入该 profile 的 `dsh.profile.bundles`（即默认启用）。插件行由包内的 `cordis.patch.yml` 插入（`id: termux-bash`），**不需要**手改 profile 的 patch 层。

安装后可在 Web 侧边栏 **Plugins** 页面查看并开关：

- bundle 级开关：选中/取消 `dsh-termux-shell` 这个 layer
- 行级开关：`termux-bash`（精确标识是 `include:termux-bash`，`plugin_manager` 工具要传这个 entryId）

没有 HMR 时改动需重启 dsh 生效；profile 的 `dsh.profile.bundles` 与 `cordis.patch.yml` 会记录开关状态。

## 配置

下面所有字段都可以在 Web 的 **Plugins** 页面里直接修改（见下一节），也可以写进 profile 的 `cordis.patch.yml`。

| 字段 | 默认 | 说明 |
|---|---|---|
| `acknowledgeUnconfined` | `false` | **必须显式设为 `true`**，否则工具在启动进程前直接报错。Android 没有可用文件沙箱，开启即表示接受无隔离执行 |
| `shellPath` | `$PREFIX/bin/bash` | shell 可执行文件 |
| `cwd` | 会话工作目录 | 未传 `workdir` 时的默认目录 |
| `timeoutMs` / `maxTimeoutMs` | `120000` / `600000` | 默认超时与上限 |
| `maxOutputBytes` | `64000` | 单流内存上限 |
| `maxSpillBytes` | `67108864` | spill 文件上限 |
| `graceMs` | `3000` | 终止宽限期 |

## 在 Plugins 页面自定义参数

1. 打开侧边栏 **Plugins**，进入 `dsh-termux-shell` 包，再进入 `termux-bash` 行，页面底部会出现参数表单（本插件通过 `plugins.row.config` 注册）。
2. 可修改：允许无隔离执行、Shell 路径、默认工作目录、默认超时、超时上限、单流输出上限、spill 上限、终止宽限期。
3. 点 **保存** 后，改动写入当前 profile 的配置层，插件在下一次 `termux_bash` 调用时读取，不需要重启。
4. 清空某个文本/数字字段表示清除该项覆盖、恢复默认；**恢复默认** 会一次清掉本行所有覆盖。被覆盖的字段带“已覆盖”标记。
5. 当前 profile 不接受配置修改时，输入框和按钮会被禁用并给出提示。

## 版本要求

| 字段 | 要求 |
|---|---|
| `engines.dsh` | `>=0.2.2-rc.3 <0.4.0` |

dsh 在加载 profile 时会先读 `engines.dsh`（优先于 `@deepseek-ai/dsh-*` peerDependencies）做兼容性判定；不满足时该插件行会被禁用并在 stderr 打印未满足的要求，而不是等到运行时才报错。升级 dsh 到 0.3 之前需要先在本插件里放宽/更新这个范围。

## 目录结构

```
dsh-termux-shell/
├── package.json        # 插件清单：dsh.bundle、dsh.client、engines.dsh、exports
├── cordis.patch.yml    # bundle 层：插入 termux-bash 行
├── client.js           # Web 端：Plugins 页面的参数表单
├── lib/
│   ├── index.js        # 插件定义：Config、termux_bash 工具、system prompt 章节
│   ├── compat.js       # Android 兼容：会话日志硬链接失败时改用 rename 发布
│   ├── terminal-compat.js # Android 兼容：给 subprocess-local 注入 Linux 进程检查器（侧边栏终端）
│   ├── image-compat.js # Android 兼容：sharp WebAssembly 回退（read_image / 图片上传）
│   ├── attachment-compat.js # Android 兼容：附件发布改 rename/符号链接，目录 fsync 不进系统祖先
│   └── termux.js       # 纯函数：shell 解析、环境构造、结果渲染、模型可见文案
├── locale/             # en/zh 显示元数据
├── icon.svg
├── docs/
│   └── INSTALL-Termux.md  # Termux 安装教程
├── test/
│   ├── compat.test.mjs # 会话日志 rename 兜底（假服务 + 真实临时目录）
│   ├── terminal-compat.test.mjs # 进程检查器注入：平台判定、既有值、注入点、加载失败
│   ├── image-compat.test.mjs # sharp 回退：重定向 mechanics、平台判定、依赖缺失、版本告警
│   ├── attachment-compat.test.mjs # 附件发布：对象/别名/去重/损坏/流式/批量/中止/还原
│   └── termux.test.mjs # node --test 单元测试
├── README.md
├── LICENSE
└── .gitignore
```

## 测试

```bash
cd ~/dsh-plugins/dsh-termux-shell
node --test
```

单元测试覆盖环境构造、shell 解析、结果渲染、模型可见文案（含工作区/临时文件约定的关键词与两处文本的一致性）、进程检查器注入、sharp 回退以及附件发布（48 项）；端到端验证通过 `dsh <profile> '用 termux_bash 执行 …'`、重启后的 Web 侧边栏 **新建终端**、`read_image` 读取真实 PNG，以及真实宿主包的上传/读回往返完成。

## 安全说明

`termux_bash` 以 harness 进程自身权限执行命令，**没有**文件隔离。`acknowledgeUnconfined` 只是防误配的显式开关，不是安全边界。

## 协议

MIT License，见 [LICENSE](LICENSE)。

## 变更记录

- **0.6.0**
  - 修复所有类型文件上传必然失败的问题：`LocalAttachmentStore` 发布时把目录 fsync 走到文件系统根（Android 上 `EACCES: permission denied, open '/data/data'`），且用硬链接发布对象/别名（Android 拒绝 `link(2)`）。新增 `lib/attachment-compat.js`，包住挂载 store 的四个保存方法，用暂存+fsync+rename/符号链接发布相同的内容寻址布局，目录 fsync 只到 `DSH_HOME`；读取路径与归一化策略不变，dsh 本体零改动。
  - 新增 `test/attachment-compat.test.mjs`（9 项）与 `./attachment-compat` 导出，`node --test` 48 项通过；真实宿主包往返（图片归一化入库/读回、请求变体、docx、分块音频流、批量）全部通过。
- **0.5.0**
  - 修复 Android 上 `read_image` 与 Web 图片上传必然失败的问题（`Could not load the "sharp" module using the android-arm64 runtime`）：新增 `lib/image-compat.js`，插件自带 `@img/sharp-wasm32`，通过窄范围 `Module._resolveFilename` 重定向让宿主自己的 sharp 走其文档化的 WebAssembly 回退；dsh 安装树零改动，卸载即还原。
  - 新增 `dependencies: { "@img/sharp-wasm32": "~0.35.5" }`；安装/升级后需在插件目录 `npm install --omit=dev --legacy-peer-deps`。
  - 新增 `test/image-compat.test.mjs`（12 项）与 `./image-compat` 导出，`node --test` 39 项通过。
  - 修正 README「版本要求」表与 package.json 不一致的 `engines.dsh` 范围（实际为 `>=0.2.2-rc.3 <0.4.0`）。
- **0.4.0**
  - 修复 Web 侧边栏 **新建终端** 在 Android 上必然失败的问题（`subprocess-local: terminal inspection is unsupported on platform android`）：新增 `lib/terminal-compat.js`，通过 `subprocess.terminalInspector` 注入 `createProcessInspector('linux', …)`。
  - 新增 `test/terminal-compat.test.mjs`（5 项）与 `./terminal-compat` 导出，`node --test` 27 项通过。
- **0.3.0**
  - 新增工作区/临时文件约定：`TERMUX_WORKSPACE_RULES` 同时写入 `termux_bash` 工具描述和 system prompt 章节，约束草稿进 `<workspace>/.tmp/`、一次性文件走 `$TMPDIR`、不往 `$HOME` 根写或被反复 `edit` 脚本，只有家目录专有路径例外。
  - 新增两条文案单元测试（规则关键词、两处文本都带上规则），`node --test` 21 项通过。
  - README：新增「工作区与临时文件约定」一节，说明 FUSE 无执行位、工具硬编码 `$HOME` 与路径漂移的成因。
- **0.2.0**
  - 修复 Android 上会话首条消息必然失败的问题：dsh 用硬链接发布会话日志，而 Android 拒绝 `link(2)`。插件现在注入 `sessionPersistence`，在 `EACCES` 时改用 `rename` 原子发布，dsh 本体保持原版。
  - 新增 `lib/compat.js`、`test/compat.test.mjs` 与 `./compat` 导出。
  - 文档：补充机型/系统适用范围声明——≤ 0.1.x 仅验证于小米 10 / MIUI，0.2.0 仅验证于 vivo X200 / Android 16 / OriginOS，不保证适用于其他机型。
- **0.1.2**
  - 新增 Web 参数表单：在 Plugins 页面进入 `dsh-termux-shell` → `termux-bash` 行，可直接编辑 Shell 路径、默认目录、超时、输出上限、spill 上限、宽限期与无隔离开关，保存进 profile 配置（`plugins.row.config` + `ctx.configForms`）。
  - `Config` 字段全部标记 `volatile`，Host 才会把该行投影成可编辑的表单；保存后下一次 `termux_bash` 调用即生效，无需重启。
  - 新增 `client.js`、`locale/`、`icon.svg` 与 `dsh.client` 清单。
  - 新增 Termux 安装教程 [docs/INSTALL-Termux.md](docs/INSTALL-Termux.md)。
- **0.1.1**
  - 声明 `engines.dsh: ">=0.2.2-rc.3 <0.3.0"`：dsh 的兼容性预检会按此禁用不兼容的插件行，而不是静默放行（此前 peerDependencies 全为 `*`，任何版本都通过）。
  - 修正工具描述与 system prompt 章节中“内置 `bash` 必然失败”的说法：该结论仅在 `read-only` / `workspace-write` 下成立；`danger-full-access` 下 `dsh-bash-sandbox` 直接以进程权限执行，内置 `bash` 同样可用。
  - 在描述中补充：`termux_bash` 在沙箱预设下也不受文件沙箱约束。
- **0.1.0**：首个版本。
