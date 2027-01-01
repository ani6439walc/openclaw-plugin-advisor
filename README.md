# Advisor for OpenClaw 2026.12.27

Advisor watches user-triggered agent work, including subagent runs. When a review
is due, it waits for outstanding tools to finish. A reviewer can reply
`NO_CHANGE` or offer one short `CORRECTION` to the active run. Later reviews in
the same run see the last delivered correction. A new user turn, the end of a
run, a session reset, or plugin shutdown cancels the corresponding review.

This standalone plugin uses the bundled plugin ID, `advisor`. With the default
settings, it forks the session on its own model. Set `config.model` to review
through `api.runtime.llm.complete` with the reviewed agent's identity. This lets
a session use a separate reviewer when its model cannot handle a review fork.

## Configuration

Build the plugin with `pnpm install` and `pnpm run build`. Add its absolute
directory to `plugins.load.paths` to select it ahead of the bundled copy, keeping
any existing paths. Advisor is disabled by default. This example enables it and
allows a single independent review model. Replace the path and both model
references with values from your installation.

```json
{
  "plugins": {
    "load": { "paths": ["/absolute/path/to/extensions/advisor"] },
    "entries": {
      "advisor": {
        "enabled": true,
        "hooks": {
          "allowConversationAccess": true,
          "allowPromptModification": true
        },
        "llm": {
          "allowModelOverride": true,
          "allowAgentIdOverride": true,
          "allowedModels": ["bifrost/gpt-6.2-sol"]
        },
        "config": {
          "everyTurns": 12,
          "everyToolCalls": 16,
          "everyMinutes": 5,
          "model": "bifrost/gpt-6.2-sol",
          "thinking": "low"
        }
      }
    }
  }
}
```

The `llm` permissions belong beside `config`. They let Advisor select the model
and retain the reviewed agent as the credential owner. Include the configured
model in `allowedModels`. An independent review failure is logged and ends that
review without a session fork.

| Setting              | Behavior                                                                                                                                                               |
| -------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `everyTurns`         | Review after this many completed top-level tool rounds in a run (0–1,000, default 0/off). Races with `everyToolCalls` and `everyMinutes`; triggering resets all three. |
| `everyToolCalls`     | Review after this many top-level tool calls in a run, excluding nested Code Mode calls (0–1,000, default 0/off). Races with `everyTurns` and `everyMinutes`.           |
| `everyMinutes`       | Review after this many minutes of active work in a run, checked as tools settle (0–1,440, default 20; 0 disables). Races with `everyTurns` and `everyToolCalls`.       |
| `reviewInstructions` | Guidance for recognizing work that has gone off course, up to 4,000 characters. Blank uses the built-in guidance.                                                      |
| `model`              | Optional `provider/model` for independent reviews. Omit for the bundled session-fork behavior.                                                                         |
| `thinking`           | Optional reasoning level for the independent model, from `off` through `ultra`, including `adaptive`. The session fork ignores this setting.                           |

Changes to `everyTurns`, `everyToolCalls`, `everyMinutes`, `model`, `thinking`,
and `reviewInstructions` apply dynamically without restarting. Counters reset at
each new user turn and are freed when a run ends. Independent reviews short-circuit
turns routed via `sessions_send` before reading session history, deduplicate the
current request inside the transcript, and send the current request (up to 6,000
characters), the first available user entry from the latest 300 messages, and
recent text and tool activity, all within 60,000 characters. Earlier instructions
and long tool results may be absent. Logs include token usage, cancellation
reasons, single-line failure details, and whether a correction reached the run.

The independent review design is adapted from
[OpenClaw PR #196242](https://github.com/openclaw/openclaw/pull/196242) at
`cfd89afbe771bfdbc69cf5c7be203a2cd85e327f`. The lifecycle and fork behavior
follow upstream Advisor at `afd3e8d9ad80d405bd9e8333deb92cacfea60225`.
PR #196242 remains open, so this plugin continues to provide the independent
review fork.

The last reviewed baseline is
[OpenClaw v2026.12.27](https://github.com/openclaw/openclaw/tree/b93f6a2acf78c6d9ade22814545d6303f463cdae/extensions/advisor).

Between `v2026.12.21` and `v2026.12.27`, upstream `extensions/advisor` changed only release version metadata (zero functional code changes). Previously, between `v2026.12.18` and `v2026.12.21`, upstream changed `README.md`,
`index.test.ts`, `index.ts`, and `package.json`. It now handles
`SessionForkContextLimitError` through `contextBlocked` and `contextGeneration`,
clears the block via `onHistoryChanged` after compaction or reset, and recognizes
a `DOMException` named `TimeoutError`. The fork continues to use
`api.runtime.llm.complete` for independent review and defers the upstream
session-fork and timer changes.

The previous tag-to-tag diff of upstream `extensions/advisor` from
`v2026.12.15` (`5a832c27`) to `v2026.12.18` (`1cb84450`) introduces
`RunContext`, whose `skip` flag excludes heartbeat and cron runs. Internal
handoffs and wakes after background commands can resume the task, and `endRun`
keeps its clock running between runs. The plugin-wide `reviewInFlight` lock
allows one review at a time across sessions. The upstream README and plugin
manifest describe `everyMinutes` as elapsed task time, including waits, with
reviews running during active work.

This release retains the fork's run-based behavior. It checks elapsed time at
tool settlement, and the upstream task changes and timer remain deferred. The
[`52fb43e8` timer](https://github.com/openclaw/openclaw/commit/52fb43e8990c74d91a4f6fd39cad5cc152e8e376),
included in `v2026.12.12`, can trigger a review during an active run without a
subsequent tool event.

## Local verification

```sh
pnpm install
pnpm run typecheck
pnpm run build
pnpm test
pnpm run test:plugin-loader
pnpm exec prettier --check .
```
