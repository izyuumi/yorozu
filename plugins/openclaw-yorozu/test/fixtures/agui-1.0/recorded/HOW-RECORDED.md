# How these were recorded

The recording scripts are not kept in this repo (it holds Swift, Rust and TypeScript, not Python). This is what was run, so the recordings can be redone.

Both servers bound 127.0.0.1 and used a scripted fake model, so no LLM, network or credentials were involved. Python 3.12, one virtual environment per integration, with the versions in `provenance.txt`.

**LangGraph** (`ag-ui-langgraph` 0.1.0): a three-node graph (`draft`, `approve`, `finish`) with a memory checkpointer, served with `add_langgraph_fastapi_endpoint`. `draft` and `finish` each answer from a fake chat model that streams one scripted reply. `approve` calls `interrupt({"question": "Send the report to the team?", "options": ["yes", "no"]})`. The agent was `LangGraphAgent(emit_interrupt_outcome=True, emit_raw_events=False)`. Run 1 posted one user message ("Send the weekly report."). Run 2 posted the same message plus `resume: [{"interruptId": <id from run 1>, "status": "resolved", "payload": "yes"}]`.

**Pydantic AI** (`pydantic-ai-slim` 2.79.0): an `Agent` over a streaming `FunctionModel` with one plain tool, `get_weather(city)`, served by `AGUIAdapter.dispatch_request` in a Starlette app. The model streams a sentence, calls the tool with arguments split in two deltas, then streams the final sentence once the tool result is back. One user message ("What is the weather in Tokyo?").

**Sanitizing:** random message, tool-call and interrupt ids were replaced with `msg-N`, `call-N` and `interrupt-N`. Nothing else was changed. The two LangGraph runs were sanitized as one text so run 2 keeps run 1's ids.
