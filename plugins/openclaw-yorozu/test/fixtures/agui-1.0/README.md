# AG-UI 1.0 fixtures

`test/agui-events.test.ts` reduces every `*.sse` file here and checks the effects. `test/agui-client.test.ts` and `test/agui-server.ts` also serve some of them over HTTP.

## Hand-written

Each `*.sse` file is a hand-written stream for thread `t1`. The requested run is `r1`, or `r2` for `interrupt-resolved.sse`. The test file maps every row of the event mapping table to at least one of them (`mappingRows`).

`RunFinishedCancelledOutcome.json` is the `RunFinishedCancelledOutcome` definition, copied unchanged from the published 1.0 schema (https://docs.ag-ui.com/spec/1.0/schema.json#RunFinishedCancelledOutcome). A test checks that its `const` is `"cancelled"`, that the reducer uses that literal, and that `run-finished-cancelled.sse` carries it.

## Recorded: missing

The two sanitized recordings from pinned integrations are not here yet:

- LangGraph with `emitInterruptOutcome` enabled;
- one other AG-UI 1.0 integration.

No live LangGraph or other AG-UI server was available when this PR was written, and a hand-made stream presented as a recording would be misleading. PR 3 is blocked until both recordings are added here. Each one needs its server name and version, the integration package version and the date, plus a note of what was sanitized (ids, text, tokens).
