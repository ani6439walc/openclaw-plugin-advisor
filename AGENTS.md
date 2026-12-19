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

The last reviewed baseline is [OpenClaw v2026.12.15][aligned] at tag commit
`5a832c27afe8ceb5d5b6b5c215d6f2199bf7d7a8`. The [stable release preparation][upstream-update]
(`caaeeebb79`) updates Advisor's version metadata. The other Advisor change
since `v2026.12.12`, [`7fa009bad5`][upstream-comments], updates source comments.
The earlier `v2026.12.12` tag includes [`52fb43e8`][upstream-timer],
which schedules a timer that can trigger a review during an active run even if
no further tool event arrives. This fork still checks elapsed time at tool
settlement. Porting the timer is deferred to a separate PR.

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
[aligned]: https://github.com/openclaw/openclaw/tree/5a832c27afe8ceb5d5b6b5c215d6f2199bf7d7a8/extensions/advisor
[upstream-update]: https://github.com/openclaw/openclaw/commit/caaeeebb79
[upstream-comments]: https://github.com/openclaw/openclaw/commit/7fa009bad5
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
