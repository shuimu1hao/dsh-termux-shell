# dsh-termux-shell

DeepSeek Harness（dsh）在 **Android / Termux** 上的 shell 工具插件：注册一个 `termux_bash` 工具，通过 `ctx.subprocess` 直接运行 `bash -c`。

## 适用范围（Environment / Compatibility）

本插件的兼容性是**逐机型、逐系统版本**验证的，结论不能外推。各版本的实测环境如下：

| 版本 | 验证环境 | 说明 |
|---|---|---|
| ≤ 0.1.x | 小米 10 + MIUI + Termux | 仅在该机型/系统上验证。**不适用于 vivo X200 等其他机型**：这些机器上会话首条消息必然报 `EACCES ... link ...session.v4.jsonl.zstd`，需要 0.2.0+ |
| 0.2.0 | vivo X200（V2415A）+ Android 16（API 36）+ OriginOS + Termux | 当前版本，已在该环境实测（`node --test` 19 项 + `dsh web` 端到端） |

**0.2.0 也不保证适用于其他手机/系统。** 原因：

- 不同厂商 ROM 对 `link(2)`、应用私有存储、FUSE 挂载（`/storage/emulated/0`）的策略不同，硬链接被拒只是本机观察到的行为；
- 插件依赖 dsh 内部服务（`sessionPersistence`、`ctx.subprocess`）与 Termux 的路径约定。dsh 升级或 ROM 改动都可能让兼容层失效——`lib/compat.js` 会 feature-detect 并静默跳过，此时插件仍可加载，但会话日志问题会回归；
- 只用过本机一种 Termux 构建与一种 dsh 版本（`0.2.2-rc.5`）验证，未覆盖多版本矩阵。

因此：部署失败时先怀疑本机机型/系统差异，不要假设本项目已验证过你的环境。排查可让 AI Agent 查阅 **Android 官方文档**、**Termux 官方文档** 与 **你所用系统的官方文档**，或对照 [docs/INSTALL-Termux.md](docs/INSTALL-Termux.md) 的常见问题表。

## 为什么需要它

dsh 自带的 bash 工具走 `@deepseek-ai/dsh-sandbox-local`，其 runner 链（bwrap、Landlock）在 Android 上没有可用后端，因此在 `read-only` / `workspace-write` 策略下每条命令都会 fail-closed 报 `SANDBOX_UNAVAILABLE`。`danger-full-access` 不走 runner 链（直接以进程权限执行），此时内置 `bash` 可用。本插件不改动沙箱层，只额外提供一个**无文件隔离**的 shell 工具；它在任何预设下都不受文件沙箱约束。

插件还会通过 system prompt 章节提示模型：沙箱预设下内置 `bash` 不可用，请改用 `termux_bash`；`danger-full-access` 下两者都可用。

## 功能

- `termux_bash` 工具参数：`command`（必填）、`description`（必填）、`workdir`、`timeoutMs`
- Termux 环境：`$PREFIX/bin` 置于 `PATH` 首位、`TMPDIR=$PREFIX/tmp`、UTF-8 locale、`TERM=dumb`/`NO_COLOR=1`/`PAGER=cat`
- 输出与内置 bash 工具一致的形态：stdout、`[stderr]`、`[exit code: N]` / `[killed by signal: X]` / `[timed out after Nms]`
- 输出上限 64 KiB（尾部截断），超出部分写 spill 文件
- 复用 `@deepseek-ai/dsh-subprocess` 的进程管理：超时 `SIGTERM` → `SIGKILL`、调用取消、组合卸载时回收进程

## 会话日志兼容（Android 硬链接）

Android 在应用私有存储和共享存储上都拒绝硬链接（`link(2)` 返回 `EACCES`）。dsh 的会话日志（JSONL）首次落盘时用「临时文件 + 硬链接」发布，因此每个会话的第一条消息都会失败：

```
dsh: EACCES: permission denied, link '.../session.v4.jsonl.zstd.<hex>.tmp' -> '.../session.v4.jsonl.zstd'
```

本插件注入 `sessionPersistence` 服务，只包住它的 `materialize`（首次落盘）：硬链接被拒时，用同样的编码内容改为 `rename` 原子发布。后续追加是普通写入，不经过硬链接。dsh 本体不做任何修改；如果服务内部结构与预期不符（例如 dsh 升级后改名），包装会自动跳过，不影响其他功能。

## 安装

```bash
dsh plugin --profile <profile> add ~/dsh-plugins/dsh-termux-shell
```

Termux 上的完整步骤见 **[docs/INSTALL-Termux.md](docs/INSTALL-Termux.md)**：包含 `github.com` 被阻断时的 zip 安装方式、为什么不能从 npm 装、以及升级/卸载/排障。要点：源码和 profile 放在 `$HOME`（不要放 `/storage/emulated/0`），Node ≥ 24.9，pnpm 在 PATH。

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
| `engines.dsh` | `>=0.2.2-rc.3 <0.3.0` |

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
│   └── termux.js       # 纯函数：shell 解析、环境构造、结果渲染、模型可见文案
├── locale/             # en/zh 显示元数据
├── icon.svg
├── docs/
│   └── INSTALL-Termux.md  # Termux 安装教程
├── test/
│   ├── compat.test.mjs # 会话日志 rename 兜底（假服务 + 真实临时目录）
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

单元测试覆盖环境构造、shell 解析、结果渲染与模型可见文案；端到端验证通过 `dsh <profile> '用 termux_bash 执行 …'` 完成。

## 安全说明

`termux_bash` 以 harness 进程自身权限执行命令，**没有**文件隔离。`acknowledgeUnconfined` 只是防误配的显式开关，不是安全边界。

## 协议

MIT License，见 [LICENSE](LICENSE)。

## 变更记录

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
