# EvalDesk — conversational pre-send guardrail copilot

**Paste a customer message or a draft reply: can it be sent, which sentence is the problem, how to rewrite it, what is the handling playbook — one screen returns the full result pack, and you can keep asking follow-ups (why was it flagged / make it gentler / any alternative / what do I do next).**

- For people who **own** customer-service quality: QA reviewers, support ops leads, AI-support PMs, solution engineers.
- **No login, no API key needed.** The rule channel runs fully offline at zero cost; the model channel is optional, off by default, and degrades fail-open with an explicit flag.
- One Docker container, SQLite on disk, data never leaves your machine.

> All scenarios and sample data are **synthetic**; they validate the workflow, not any production distribution.

Live demo: <https://wangsir720-evaldesk.ms.show/> ｜ Repo: <https://github.com/wangsir720/evaldesk>

![Copilot home](docs/shots/copilot-hero-v04.png)
![Verdict and rewrite](docs/shots/copilot-verdict-v04.png)

## What makes it different

A post-hoc evaluation page gets pasted a conversation once and is forgotten. A **pre-send check** runs on every draft:

| | Post-hoc eval desk | Pre-send guardrail copilot (v0.4) |
|---|---|---|
| Trigger | Someone remembers to paste a chat | **Every reply before sending** |
| Output | A score + a report | Send / rewrite / playbook — with the exact offending span |
| Interaction | Fill a form, click, read the right panel | **One box in, a result pack out; keep asking follow-ups** |
| Reuse | Read once, done | Blocked drafts → regression set → re-run before a prompt change |

## Pages

- `#/chat` (default home) — the conversation: first turn returns a result pack (customer message, unscored) or a verdict + pack + rewrite (draft); later turns are deterministic follow-ups routed by intent — `explain`, `restyle`, `alt` (alternative playbook), `augment`, `next`, `help`, and an honest `fallback` that never fakes a pack. History replays at `#/chat/<id>`; the **History** button above the input lists recent chats and **Export for review** compresses a conversation into one Markdown page (no internal state).
- `#/rules` — QA schemes (custom rules): per-scheme (`cs / after / kb`) CRUD for keyword / regex / phrase rules with role, dimension and level; enable/disable, JSON import/export; runs alongside the 12 built-in rules. A custom hit (`C-xx`) is never auto-rewritten and asks for a human hand-off.
- `#/report` — QA report: total checks, pass / review / block rates, top hit rules, breakdown by template and channel (human draft / AI draft / unknown), filters by time / channel / template, recent guard stream.
- `#/bench` — regression desk: run the 60-case synthetic set v1 → v2, get improved / tied / regressed counts and the regression list.
- `#/connect` — integration: docker compose, curl, OpenAI-compatible snippet, response field table.
- `#/settings` — model channel, price estimates, default rule template.

Key chat endpoints: `POST /api/chat/turn` `{chat_id?, text, mode, use_model?, channel?: human|ai|unknown}`, `GET /api/chats`, `GET /api/chat/{id}`, `GET /api/chat/{id}/export?fmt=md|txt`, `POST /api/chat/new`, `GET /api/chat/scenarios`. The single-shot `POST /api/guard/draft` is kept for existing callers; its response now includes `dim_evidence` (per-dimension status / evidence / rules) and `channel`.

v0.5.1 adds an **input validation gate** before the result pack: structural checks (empty / too short / repeated chars / digits only) and a customer-service domain check (domain terms, draft markers, transcript markers). Off-topic, greeting or malformed input gets an "unsupported" guidance card (reason + hints + 6 clickable valid examples) instead of a fabricated scenario pack.

v0.5 endpoints: `GET /api/guard/stats?days=&channel=&template=`, `GET /api/guard/stream?limit=&channel=`, `GET/POST /api/rules`, `PUT/DELETE /api/rules/{id}`, `GET /api/rules/export?scheme=`, `POST /api/rules/import` (whole-batch validation, all-or-nothing; same scheme + name overwrites).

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
- **Every verdict carries per-dimension evidence (v0.5)**: `dim_evidence` = `{status: hit|clean|na, text, rules[{rule_id, title, span, reason, advice}]}` so each conclusion points back to the exact draft span and rule basis.
- **Custom rules are deterministic text matching only** (keyword / regex / phrase) — no semantic understanding; changes apply to new checks only, never retroactively.

## Tests

```bash
python -m unittest discover -s tests -v    # 53 tests (incl. tests/test_chat.py: 8, tests/test_v05.py: 8, tests/test_v06.py: 11)
```

## License

EvalDesk Open Source License v1.0 — source-available, **not** an OSI-approved license. Free for internal use, modification, and enterprise delivery (implementation / customization / training fees allowed). Operating a competing multi-tenant SaaS on this source, or removing branding, requires written permission. See [LICENSE](LICENSE). For commercial licensing, open an issue.
