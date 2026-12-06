# dsh-subagent-agy-slots

给 DeepSeek Harness 加一个 **Antigravity（agy）子代理**，支持**调用时**选择账号槽位、模型和推理强度。

## 安装

```bash
dsh plugin --profile web add dsh-subagent-agy-slots
```

装完在 **Plugins** 页面确认 `dsh-subagent-agy-slots` 已启用 —— `dsh plugin` 只负责 pnpm 安装，
选中组合包这一步由 Plugins 页或 `plugin_manager` 的 `install_bundle` 完成。

要求 Node 22+；`agy` 本身从官方装：

```bash
curl -fsSL https://antigravity.google/cli/install.sh | bash
```

然后按下节把 `command` 指向 `agy`（单账号）或 gacc 的 `bin/agy-acc`（多槽位 + 每账号独立出口）。

## 为什么不用官方 `dsh-tool-subagent`

官方工具把一个 provider 绑死一个模型：`model` 是实例配置，调用时不能改（`dsh-subagent-codex` 的 README 明确写了 *"calls cannot choose or change either a provider or model dynamically"*）。它开启 `modelSelection` 时又会把 `provider`/`model` 当成 **LLM 路由**去做 `resolveCallConfig` 预检，外部 CLI 后端没有对应路由，直接报错。

本插件改为：

- 每个槽位注册一个 provider（`agy-2`、`agy-4`…），provider 声明 `capabilities.agentOptions = true`；
- 注册**一个**工具 `antigravity`，参数里带 `slot` / `model` / `effort` / `mode`；
- 工具直接调 `ctx.subagents.startActivation()`（不经过 LLM 预检），把 `agentOptions` 透传给 provider。

子代理语义全部保留：activation、完成通知、`job_kill`、`list_agents`。续聊不支持（agy 本身是 one-shot，与 codex 后端一致）。

## 配置

```yaml
- id: subagent-agy
  name: 'dsh-subagent-agy-slots'
  config:
    command: /path/to/agy-acc          # 包装器：按 AGY_SLOT 切 HOME 与出口代理
    defaultSlot: "2"
    slots:
      "2":
        model: gemini-4-hydrogen
        effort: medium
      "4": {}                        # 用全局默认
```

`command` 收到 `AGY_SLOT=<槽位>` 环境变量；`agy-acc` 会据此切到该槽位的 `HOME` 与 gacc 的独立出口。

## 工具

```json
{
  "name": "antigravity",
  "arguments": {
    "description": "审查迁移脚本",
    "prompt": "读 docs/antigravity.md，总结 agy 为什么不复用 GUI 登录态。不要改文件。",
    "slot": "2",
    "model": "gemini-4-hydrogen",
    "effort": "high",
    "mode": "plan"
  }
}
```

- `slot` 省略用 `defaultSlot`
- `model` / `effort` 省略用槽位默认值
- `mode: plan` 自动**不传** `--dangerously-skip-permissions`（只读）

## 兼容性

- DSH `0.2.2-rc.5` 验证
- 无第三方依赖（不依赖 `@deepseek-ai/dsh-tools`，工具定义直接按 `ToolDefinition` 契约手写）
- LICENSE: MIT（`lib/run.js`、`lib/resolve.js` 源自 `dsh-subagent-antigravity`，MIT）
