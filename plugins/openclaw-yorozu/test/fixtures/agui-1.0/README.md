# AG-UI 1.0 fixtures

`test/agui-events.test.ts` reduces every `*.sse` file here and checks the effects. `test/agui-client.test.ts` and `test/agui-server.ts` also serve some of them over HTTP.

## Hand-written

Each `*.sse` file is a hand-written stream for thread `t1`. The requested run is `r1`, or `r2` for `interrupt-resolved.sse`. The test file maps every row of the event mapping table to at least one of them (`mappingRows`).

`RunFinishedCancelledOutcome.json` is the `RunFinishedCancelledOutcome` definition, copied unchanged from the published 1.0 schema (https://docs.ag-ui.com/spec/1.0/schema.json#RunFinishedCancelledOutcome). A test checks that its `const` is `"cancelled"`, that the reducer uses that literal, and that `run-finished-cancelled.sse` carries it.

## Recorded

`recorded/` holds streams recorded on 2026-12-06 from real AG-UI 1.0 integrations, running locally on macOS arm64 under Python 3.12.12 and bound to 127.0.0.1. `test/agui-recorded.test.ts` reduces them and serves one pair over HTTP. `recorded/provenance.txt` lists the versions, and `recorded/HOW-RECORDED.md` says how they were made. The recording scripts are not kept in the repo.

- `langgraph-interrupt-run1.sse` and `langgraph-interrupt-run2.sse`: a FastAPI 0.165.2 server on uvicorn 0.55.0 with ag-ui-langgraph 0.1.0 (ag-ui-protocol 1.0.0, langgraph 1.2.25, langchain-core 1.9.1), `LangGraphAgent` with `emit_interrupt_outcome=True` and `emit_raw_events=False`. Run 1 replies and ends with an interrupt outcome. Run 2 resumes it (`resume[]` with status `resolved`, payload `yes`), replies, and repeats run 1's reply in its `MESSAGES_SNAPSHOT`.
- `pydantic-ai-tool-call.sse`: a Starlette 1.10.0 server on uvicorn 0.55.0 with the pydantic-ai-slim 2.79.0 `AGUIAdapter` (ag-ui-protocol 1.0.0): text, one tool call with split arguments, its result, more text, and a success outcome. Its timestamps are as recorded.

Sanitized: only the random message, tool-call and interrupt ids, replaced by stable ones (`msg-N`, `call-N`, `interrupt-N`), the same across both LangGraph runs. Both servers answer with a scripted fake model (no LLM, network or credentials), so the prompts and replies are scripted text, not real model output; the AG-UI events around them are the integrations' real output.

Both recordings come from Python integrations. The TypeScript LangGraph integration was not recorded.
