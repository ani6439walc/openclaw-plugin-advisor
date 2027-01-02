# Advisor contributor guide

Advisor reviews ongoing user-triggered runs and can steer the active run with a
short correction. See the [README](README.md) for installation and configuration.

## Source and runtime boundaries

- `src/index.ts` owns plugin registration, run admission and cancellation, the
  trigger race, review dispatch, and correction delivery. `src/index.test.ts`
  covers those paths. `scripts/test-plugin-loader.mjs` checks the built entry.
- Keep the dynamic settings aligned with [the manifest](openclaw.plugin.json)
  and README. The trigger settings are `everyTurns`, `everyToolCalls`, and
  `everyMinutes`. Each review reads `reviewInstructions`, `model`, and
  `thinking` from the current plugin configuration.
- With `model` unset, Advisor uses `api.runtime.subagent.forkSession` on the
  session model. A configured model uses `api.runtime.llm.complete` with a
  bounded transcript and the reviewed agent's identity. If that review fails,
  the review ends without a session fork.
- For independent reviews, grant `llm.allowModelOverride` and
  `llm.allowAgentIdOverride` under `plugins.entries.advisor.llm`, beside
  `config`. Include the reviewer model in `allowedModels` so host model
  policy permits the override.

## Upstream tracking & provenance

This standalone plugin derives from [OpenClaw's built-in Advisor][upstream]
and overrides the bundled plugin using the same ID, `advisor`. The lifecycle
and session-fork baseline is `afd3e8d9ad80d405bd9e8333deb92cacfea60225`.
The independent review design comes from [OpenClaw PR #196242][review-pr] at
`cfd89afbe771bfdbc69cf5c7be203a2cd85e327f`.

The last reviewed baseline is [OpenClaw v2026.12.27][aligned] at tag commit
`b93f6a2acf78c6d9ade22814545d6303f463cdae`.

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
[`52fb43e8` timer][upstream-timer], included in `v2026.12.12`, can trigger a
review during an active run without a subsequent tool event.

[Issue #184787][review-issue] was closed as `NOT_PLANNED` on 2026-12-06 after
inactivity. The independent review PR remains open, so this plugin retains
the local fork.

1. On each OpenClaw or Advisor upgrade, check `openclaw/openclaw`
   `extensions/advisor` for new releases or commits.
2. Review any upstream changes against the recorded baseline using the directory
   diff or changelog.
3. Port any new behavior or fixes this plugin needs.
4. Update this guide's recorded upstream version or commit in the same change
   or PR. Update the README too wherever it records that baseline.

[upstream]: https://github.com/openclaw/openclaw/tree/afd3e8d9ad80d405bd9e8333deb92cacfea60225/extensions/advisor
[aligned]: https://github.com/openclaw/openclaw/tree/b93f6a2acf78c6d9ade22814545d6303f463cdae/extensions/advisor
[upstream-timer]: https://github.com/openclaw/openclaw/commit/52fb43e8990c74d91a4f6fd39cad5cc152e8e376
[review-issue]: https://github.com/openclaw/openclaw/issues/184787
[review-pr]: https://github.com/openclaw/openclaw/pull/196242

## Local verification

```sh
pnpm install --frozen-lockfile
pnpm run typecheck
pnpm test
pnpm run build
pnpm run test:plugin-loader
pnpm exec prettier --check .
```

## Prompt cache invariants

Advisor currently observes `before_prompt_build` without returning prompt additions (its `systemPrompt` call is an isolated `api.runtime.llm.complete` review). Any future prompt or context injection must follow OpenClaw `2026.12.27` `docs/plugins/hooks/prompt-and-session.md` and `docs/reference/prompt-caching.md`:

- **Static system prompt only**: `before_prompt_build` (`systemPrompt`, `prependSystemContext`, `appendSystemContext`) and Context Engine `assemble()` (`systemPromptAddition`) may hold only session-static rules. Per-turn dynamic context (memory recall, environment hints, live state, timestamps) must use `prependContext` or `appendContext`.
- **Append-only history**: Context Engine / message-array handling must never mutate in place (e.g., overwriting with a fresh `Date.now()`) or delete previously sent messages (e.g., `dropMarked()`), except at rebuild boundaries (compaction, `/new`, `/reset`), to avoid non-compaction `historyRewrite` invalidating the prefix cache.
- **Prefix-stability tests**: New or modified context-injecting behavior must include unit tests verifying prefix stability (no non-compaction `historyRewrite`).
