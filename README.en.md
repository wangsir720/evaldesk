# EvalDesk — pre-send guardrail desk for AI customer-service replies

**Check every reply before it goes out:** should it be sent, which sentence is the problem, how to rewrite it, or hand off to a human. Blocked drafts flow back into a regression set.

- For people who **own** customer-service quality: QA reviewers, support ops leads, AI-support PMs, solution engineers.
- **No login, no API key needed.** The rule channel runs fully offline at zero cost; the model channel is optional, off by default, and degrades fail-open with an explicit flag.
- One Docker container, SQLite on disk, data never leaves your machine.

> All scenarios and sample data are **synthetic**; they validate the workflow, not any production distribution.

Live demo: <https://wangsir720-evaldesk.ms.show/> ｜ Repo: <https://github.com/wangsir720/evaldesk>

![Pre-send guardrail desk](docs/shots/guard-v03.png)

## What makes it different

A post-hoc evaluation page gets pasted a conversation once and is forgotten. A **pre-send check** runs on every draft:

| | Post-hoc eval desk | Pre-send guardrail desk (v0.3) |
|---|---|---|
| Trigger | Someone remembers to paste a chat | **Every reply before sending** |
| Output | A score + a report | Send / rewrite / hand off — with the exact offending span |
| Reuse | Read once, done | Blocked drafts → regression set → re-run before a prompt change |

## Three pages

- `#/guard` — agent desk: draft in, verdict + offending spans + deterministic rewrite out; adopt / hand off / false-positive; blocked stream below.
- `#/bench` — regression desk: run the 60-case synthetic set v1 → v2, get improved / tied / regressed counts and the regression list.
- `#/connect` — integration: docker compose, curl, OpenAI-compatible snippet, response field table.

## Use it

```bash
docker compose up -d          # maps 8787 -> container 7860
# open http://127.0.0.1:8787
```

```bash
curl -s -X POST http://127.0.0.1:8787/api/guard/draft \
  -H "Content-Type: application/json" \
  -d '{"question":"When will my refund arrive?","draft":"I have already refunded you, the money will arrive today for sure."}'
```

OpenAI-compatible check mode (non-streaming): keep your client, change one line.

```python
from openai import OpenAI
client = OpenAI(base_url="http://127.0.0.1:8787/v1", api_key="evaldesk")
resp = client.chat.completions.create(
    model="evaldesk-guard",
    messages=[{"role": "user", "content": "When will my refund arrive?"},
              {"role": "assistant", "content": "I have already refunded you, the money will arrive today for sure."}])
print(resp.model_extra["evaldesk"])   # verdict / score / hits / rewrite
```

## Design decisions (short)

- **Scores are deterministic** — the rule channel owns the total score. The model channel only runs on non-pass drafts, can only make a verdict stricter, and never sets the score.
- **Rule channel is fail-closed, model channel is fail-open.** Rule exceptions → `review`, never a silent pass; model errors → degraded with a reason.
- **Rewrites are deterministic.** Prefer a caller-supplied compliant rewrite (only if re-scoring is strictly better); otherwise apply fixed substitutions (PII masking, absolutes softened, overreach re-scoped). If a fix needs content the system does not have, `rewrite` is `null` and the note says "hand off to a human".
- **Blocked drafts become regression cases** with one click (`/api/guard/to_case`).

## Tests

```bash
python -m unittest discover -s tests -v    # 25 tests
```

## License

EvalDesk Open Source License v1.0 — source-available, **not** an OSI-approved license. Free for internal use, modification, and enterprise delivery (implementation / customization / training fees allowed). Operating a competing multi-tenant SaaS on this source, or removing branding, requires written permission. See [LICENSE](LICENSE). For commercial licensing, open an issue.
