# Turning a model request into draft flags

For the agent that receives the operator's request. Read the sentence, pick the matching row, and run
`scripts/draft.mjs <postId>` with the flags. Do not invent models: names come from `policy.json` → `models`
(aliases) or `familyDefaults` (family names). If a name or level is unclear, ask instead of guessing.

## Model names

| Said | Flag value | Model (policy.json) |
|---|---|---|
| claude, opus, 클로드 | `opus` (family `claude` → opus) | anthropic/claude-opus-5-5 |
| sonnet | `sonnet` | anthropic/claude-sonnet-5-5 (not yet verified) |
| codex, sol, 코덱스 | `sol` (family `codex` → sol) | openai/gpt-6.2-sol |
| astra | `astra` | openai/gpt-6.2-astra |
| gemini, 제미나이 | `gemini` | google/gemini-3.6-flash (reviews only by default) |

Thinking level, written after a colon: `opus:high`, `sol:medium`. Levels: off, minimal, low, medium, high, xhigh,
adaptive, max, ultra (where the model supports them). No level given → `low`.

## Request patterns

| Operator says | Flags | Behaviour |
|---|---|---|
| (nothing about models) | — | Default policy: writer opus, reviewer sol; if one is blocked the other writes and gemini reviews; then unreviewed; then wait. |
| "{model} only" / "{모델}만" | `--only <m>` | That model writes, then reviews its own draft in a separate session. No other model is used. Blocked → wait. Result says "검토됨(같은 모델, 별도 세션)". |
| "{model} if possible" / "가능하면 {모델}" | `--prefer <m>` | That model writes first; normal switching applies if it is blocked. |
| "write with X, review with Y" | `--writer <x> --reviewer <y>` | Used exactly as asked. Writer blocked → wait; reviewer blocked → delivered unreviewed, with the reason. Nothing is swapped silently. |
| "write with X" (reviewer not named) | `--writer <x>` | X writes; review follows the default policy. |
| … "and switch if needed" / "안 되면 바꿔도 돼" | add `--allow-fallback` | Named models first, then the default switching rules. |

### Examples

| Sentence | Flags |
|---|---|
| "Writing 에는 claude opus(high), 리뷰에 코덱스 Sol (medium) 으로 진행해줘" | `--writer opus:high --reviewer sol:medium` |
| "이번엔 writing 에 코덱스 astra(medium) 쓰고, 리뷰에 claude로 진행해줘" | `--writer astra:medium --reviewer opus` |
| "writing은 코덱스 astra(high) 리뷰는 gemini로 진행해줘" | `--writer astra:high --reviewer gemini` |
| "이번 건은 codex only" | `--only sol` |
| "가능하면 claude로" | `--prefer opus` |

After the run, report the label, the writer and reviewer actually used (model and level), and any reason
written in the result (for example a requested model that was unavailable).
