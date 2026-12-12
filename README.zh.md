# 把 Google Antigravity CLI 接成 DeepSeek Harness 子代理

`dsh-subagent-agy-slots` · [English](README.md) · MIT · [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) 组合包

把官方 Google Antigravity CLI（`agy`）跑成 DeepSeek Harness 的子代理，**每次调用**自己选账号槽位、
模型、推理强度和模式。单账号开箱可用；想要真正的多账号槽位（每个槽位独立 `$HOME`、独立出口）
就配合 [gacc](https://github.com/xyonium/gacc)。

- **逐次路由** —— 官方 `dsh-tool-subagent` 把一个 provider 绑死一个模型；这里注册两个工具：
  `antigravity` 负责委派，`list_antigravity_models` 负责按槽位查真实模型；账号、模型、强度、
  模式都在调用时决定。
- **槽位是真隔离** —— 一个槽位 = 一套 `$HOME` = 一个 `agy` 登录态（配合 gacc 还有独立出口 IP），
  不用 `--profile` 之类的 hack，也不共享凭据文件。
- **原生生命周期 + 只读保护** —— 子代理卡片、完成通知、`list_agents`、`job_kill` 都是官方的；
  `mode: plan` 永远不会收到 `--dangerously-skip-permissions`。

---

## 从零开始

需要 Linux/macOS、Node 22+，以及有 Antigravity 权限的 Google 账号。

### 1. 装 Antigravity CLI

```bash
curl -fsSL https://antigravity.google/cli/install.sh | bash
agy --version
```

`agy` 的凭据在系统钥匙串里；没有钥匙串时落在 `$HOME/.gemini/antigravity-cli/antigravity-oauth-token`。

### 2. 建账号槽位（可选，但推荐）

一个槽位 = 一套 `$HOME` = 一个 `agy` 登录态。这是 `agy` 唯一的隔离方式：官方
[#155](https://github.com/google-antigravity/antigravity-cli/issues/155)、
[#381](https://github.com/google-antigravity/antigravity-cli/issues/381) 仍开着，也没有 `--profile`。

[gacc](https://github.com/xyonium/gacc) 帮你管槽位、每账号浏览器 profile 和每账号出口：

```bash
git clone https://github.com/xyonium/gacc && cd gacc
bash deploy-gacc.sh            # 便携 Firefox + 3 个账户，不需要 root
cd gacc-install

./bin/gacc 1                   # 在 1 号账户的浏览器 profile 里登录 Google
./bin/agsw login 2             # 建槽位 2，登录弹窗指向 gacc 2 号
./bin/agsw list                # 槽位 + 运行状态
```

> 下文都假设你在 gacc 的安装目录里。用 deploy 脚本装就是 `gacc-install/`；原地安装就是仓库根目录。

只有一个账号的话可以跳过这步——第 5 步把 `command` 写成 `agy` 即可。

### 3. 给每个槽位登录

`agy` **不会**复用 GUI 的 `~/.gemini/oauth_creds.json`，CLI 有自己的凭据文件。每个槽位登一次：

```bash
./bin/agy-acc 2 login          # 交互式：打开打印出来的 URL，把 code 粘回来
./bin/agy-acc 2 usage          # 打印周额度 / 5 小时额度 → 登录成功
./bin/agy-acc 2 --check        # HOME、出口端口、登录态、MCP 配置，一屏看完
```

> 这些命令在普通 shell 里跑，不要从正在运行的槽位内部跑：`usage`/`models` 也会拿槽位锁，
> 槽位被占用时 5 秒后直接报 busy（`AGY_SLOT_LOCK_WAIT_META`）。

`usage` 报 `Please sign in` 就是缺 CLI 凭据（只登 Antigravity GUI 不算）。

### 4. 装这个组合包

```bash
dsh plugin --profile web add dsh-subagent-agy-slots
```

然后打开 DSH Web UI 的 **Plugins** 页面，启用 `dsh-subagent-agy-slots`。`dsh plugin` 只是 pnpm 的门面，
选中组合包是另一回事（Plugins 页，或 `plugin_manager` 的 `install_bundle`）。

### 5. 让插件指向你的启动器

写进 profile patch（`~/.dsh/profiles/<profile>/cordis.patch.yml`，或 Plugins 页的 **Add plugin**）：

```yaml
- id: subagent-agy
  name: 'dsh-subagent-agy-slots'
  config:
    command: /home/you/gacc-install/bin/agy-acc   # 单账号就写 agy
    defaultSlot: "2"
    slots:
      "2": { model: gemini-4-hydrogen, effort: medium }
      "4": { model: gemini-4-hydrogen, effort: high }
```

`slots` 下每个 key 会注册成一个 provider（`agy-2`、`agy-4`…），并且必须在 `agy-acc` 里存在对应槽位
（即 `$AGSW_HOME/slots/<key>`）。`command: agy` 时这些 key 只是 provider 名字，所有调用都落到同一个账号。

`models` 是可选的：它把 id 写进 `model` 参数说明，并在实时探测失败时兜底。不写它，直接调
`list_antigravity_models`（见「模型发现」）向账号查真实列表即可。

**只有一个账号？`slots` 整个省掉。** 插件会注册一个隐式 provider（`agy-default`），并且**不注入**
`AGY_SLOT`，工具不带 `slot` 参数也能用：

```yaml
- id: subagent-agy
  name: 'dsh-subagent-agy-slots'
  config:
    command: agy
```

> `agy-acc` 需要 `AGY_SLOT`，所以「`slots` 为空 + `command: agy-acc`」是配置错误：插件会告警，
> 而不是等到第一次委派才静默失败。

### 6. 派活

模型会多出两个工具：`antigravity` 负责委派，`list_antigravity_models` 负责按槽位查模型。先看委派：

```json
{
  "name": "antigravity",
  "arguments": {
    "description": "审查迁移脚本",
    "prompt": "读 docs/migration.md，列出所有可能丢数据的步骤。不要改文件。",
    "slot": "2",
    "model": "gemini-4-hydrogen",
    "effort": "high",
    "mode": "plan"
  }
}
```

工具立刻返回一个 activation 名字，最终答案以子代理完成通知的形式回来，和 `subagent_codex` /
`subagent_claude_code` 完全一致。

---

## 配置项

| 字段 | 默认 | 含义 |
|---|---|---|
| `command` | — | 启动 `agy` 的可执行文件。要槽位/每账号出口/MCP 同步就用 `agy-acc`；单账号用 `agy`。 |
| `defaultSlot` | 第一个槽位 | 调用没给 `slot` 时用它。 |
| `slots` | `{}` | `{ "<槽位>": { model?, effort?, mode?, models?, env? } }`，每个 key 注册一个 provider。留空 = 单账号：一个隐式 `agy-default`，不注入 `AGY_SLOT`。 |
| `slots.<槽位>.models` / `models` | `[]` | 可选：该槽位有哪些模型 id。只用于展示（写进工具描述），不是白名单；槽位内的值优先。 |
| `modelsTimeoutMs` | `60000` | 单次 `agy models` 探测的超时。 |
| `modelsTtlMs` | `600000` | 探测结果的缓存时间（10 分钟）。 |
| `model` / `effort` / `mode` | — | 插件级兜底，调用和槽位都没给时生效。 |
| `skipPermissions` | `true` | 加 `--dangerously-skip-permissions`；`plan` 模式除外。 |
| `timeoutMs` | `1800000` | 单次委派的硬上限（30 分钟）。跑构建/测试的长任务可以调大。 |
| `sandbox` | `false` | 给 `agy` 传 `--sandbox`。 |
| `extraArgs` | `[]` | 追加到 `agy` 的 argv。 |
| `providerPrefix` | `agy` | provider 名字是 `${prefix}-${slot}`。 |

`agy-acc` 由 `AGY_SLOT` 驱动，插件按 provider 设置。槽位 `N` 对应 `$AGSW_HOME/slots/N/home`，
gacc 的 relay 在跑时还会绑定该账号的出口端口。

## 工具参数

| 参数 | 必填 | 说明 |
|---|---|---|
| `description` | ✅ | 3–5 个词，显示在子代理卡片上。 |
| `prompt` | ✅ | 子代理看不到父对话，把所有信息写进去。 |
| `slot` | — | 必须是已配置的槽位；没有配置槽位时直接省略。 |
| `model` | — | 作为 `--model` 传给 agy（如 `gemini-4-hydrogen`；Pro/Ultra 账号还有 `claude-opus-5-5`、`neon`、`carbon`）。想知道某个槽位到底能跑哪些 id，调 `list_antigravity_models`。 |
| `effort` | — | `low` / `medium` / `high` / `xhigh` / `max`，作为 `--effort`。 |
| `mode` | — | `accept-edits` / `auto` / `plan`。`plan` 只读。 |
| `cwd` | — | 子进程工作目录，相对路径基于父目录。 |

## 模型发现

DSH 的子代理 provider 只有四个能力开关（`agentOptions` / `agentPreset` / `outputSchema` /
`depthLimit`），**seam 上没有模型清单**，所以调用方无从知道某个账号实际能跑什么。
本插件因此额外注册一个工具 `list_antigravity_models`：

| 调用 | 返回 |
|---|---|
| `{}` | 配了多个槽位时：每个槽位一行（实际生效的 `model`/`effort`/`mode` 默认值 + 是否已有缓存）。零个或一个槽位时没有可汇总的内容，直接查那个账号。 |
| `{ "slot": "9" }` | 在该槽位环境里跑 `agy models`（缓存 10 分钟），把结果折叠成「基础模型 → 可选 effort」。 |
| `{ "slot": "9", "refresh": true }` | 绕过缓存重新查询。 |

`agy models` 列的是带 effort 后缀的具体 id（如 `gemini-4-hydrogen-xhigh`），工具会折回
`gemini-4-hydrogen — effort: low | medium | high | xhigh`，因为委派时用的是「基础 id + effort」。
不是 effort 的家族变体（`Orchestrator (Neon)`）单独成行。两种写法都能直接委派：

```jsonc
{ "model": "gemini-4-hydrogen", "effort": "xhigh" }
{ "model": "gemini-4-hydrogen-xhigh" }
```

这和 DSH 给自带子代理工具注册的 `list_subagent_models`（`modelDiscovery: true`）是同一套做法。

某个槽位的列表进缓存后，`antigravity` 会直接拒绝该槽位没有的 `model`，并点名哪个槽位有：

```
antigravity: slot "7" does not offer model "gemini-4-neon" (it lists: gemini-4-hydrogen-low, …).
Slot "9" lists it — retry with that slot.
```

CLI 自己拒绝时也会把它的原话带出来（`invalid model selection … Available models: …`），
而不是只给一个分类，失败信息能直接指向要改什么。

## 工作原理

```
antigravity 工具
  └─ ctx.subagents.startActivation({ provider: "agy-<slot>", agentOptions: { model, reasoningEffort } })
       └─ provider（capabilities.agentOptions = true）
            └─ spawn: <command> --print=<prompt> --output-format stream-json --model … --effort … --mode …
                 └─ agy 跑自己的 agent loop、工具、MCP 与 skills
```

不用官方委派工具是刻意的：它把 `provider`/`model` 当成 **LLM 路由**，委派前要跑
`preflightChildLlmRoute`，外部 CLI 后端过不了这个预检。直接调 `startActivation` 跳过预检，
同时保留全部子代理能力。

## 为什么不直接用官方工具

- 官方 CLI 类 provider 拒绝 `agentOptions`，等于一个实例一个模型，永久如此。
- 打开 `modelSelection` 后，官方工具会拿 `provider`/`model` 去 LLM 路由的白名单里校验；
  `antigravity` 不是 LLM provider，调用在开始前就失败。
- 为了过这个校验去注册假 LLM provider，会污染模型选择器和路由白名单，为了一个参数不值得。

一个 `antigravity` 工具加三个参数，是保住接入机制的最小改动。

## 条款、安全与并发

现行 Antigravity 条款 §6 允许 *"calling it as a tool or subagent from another harness"* 和
*"using the Antigravity CLI in headless mode"*；禁止把 OAuth 凭据用在官方 runtime 之外、把 harness 当
**裸模型代理**、以及在多用户之间共享/池化额度。[FAQ](https://antigravity.google/docs/faq/) 对 `agy -p` 的说法一致。

实践含义：

- **一个人、一个槽位一个账号。** 不要在一个端点后面轮换账号池。
- **让它就是一次真实的 agent 运行。** 不改提示词特征、不伪装 UA、不假装自己是 IDE。
- **并发是配额问题，不是权限问题。** 官方没有写并发上限；多个 `agy` 并行只会更快耗尽 5 小时/周额度，
  并且更像自动化流量。`agy-acc` 用 `flock` 把同一槽位串行化（`AGY_SLOT_LOCK_WAIT`，默认 300 秒）。
- **无担保。** 账号怎么用，责任在你。

## 排错

| 现象 | 处理 |
|---|---|
| `agy` 报 `Please sign in` | GUI 登录态不复用，跑 `agy-acc <槽位> login`。 |
| 工具不出现 | 组合包装了但没选中——在 **Plugins** 页启用，然后开新会话。 |
| 工具报 `unknown slot` | `slot` 不是 `slots` 里的 key。 |
| `agy-acc` 报缺槽位/直接退出 | `command` 是 `agy-acc` 但 `slots` 为空——加槽位，或把 `command` 改成 `agy`。 |
| 子代理里没有 MCP 工具 | gacc 里 MCP 是显式启用的：`agy-acc mcp init`、填 `etc/agy-mcp.env`，再 `agy-acc mcp sync all`；内网域名要用 `NO_PROXY` 绕过 relay。 |
| `agy` 在代理后卡住 | `agy` 是 Go 程序：认 `socks5://`，不认 `socks5h://`。 |
| 槽位显示忙 | 默认一槽位一个 `agy`：设 `AGY_SLOT_LOCK_PER_SLOT=2..N`（gacc）可让同一账号并发，或加槽位；失败现在会以 `category: slot-busy` 报出来，不再是裸的进程退出。 |
| `agy-acc N usage` 直接退 1 说 busy | 该槽位正在跑任务；只读查询最多等 `AGY_SLOT_LOCK_WAIT_META`（5 秒）。 |

## 相关

- [gacc](https://github.com/xyonium/gacc) —— 每账号浏览器 profile、槽位与出口 relay。
- [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) —— 宿主。
- [Antigravity CLI 文档](https://antigravity.google/docs/cli/) —— headless 模式、MCP、skills。

## 许可

MIT。`lib/run.js`、`lib/resolve.js` 改编自 `dsh-subagent-antigravity`（MIT）。
