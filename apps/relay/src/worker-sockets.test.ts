import { runInDurableObject } from "cloudflare:test";
import { beforeEach, expect, vi, type WorkerGlobalState } from "vitest";
// @ts-expect-error Vitest exposes this at runtime but omits it from the public types.
import { __INTERNAL } from "vitest/runtime";

type Tails = {
  tail?: Promise<unknown>;
  activityTail?: Promise<unknown>;
};

const getWorkerState: () => WorkerGlobalState = __INTERNAL.getWorkerState;
const pendingRpc = new Set<Promise<unknown>>();

beforeEach(() => {
  const worker = getWorkerState();
  const rpc = worker.rpc;
  worker.rpc = new Proxy(rpc, {
    get(target, method, receiver) {
      const call = Reflect.get(target, method, receiver);
      if (method !== "onUserConsoleLog" && method !== "resolve") return call;

      return Object.assign((...args: unknown[]) => {
        const reply = (call(...args) as Promise<unknown>).finally(() => pendingRpc.delete(reply));
        pendingRpc.add(reply);
        return reply;
      }, { asEvent: call.asEvent });
    },
  });
  return () => { worker.rpc = rpc; };
});

async function flushWorkerRpc() {
  for (let i = 0; i < 16; i++) {
    await vi.dynamicImportSettled();
    const replies = [...pendingRpc];
    if (!replies.length) return;
    await Promise.all([getWorkerState().rpc.getCountOfFailedTests(), ...replies]);
  }
}

export async function closeSockets(
  sockets: Map<WebSocket, string>,
  waitForClose: (name: string) => Promise<void>,
  finish?: (name: string) => Promise<void>,
) {
  const names = [...new Set(sockets.values())];
  for (const ws of sockets.keys()) {
    try {
      ws.close(1000);
    } catch {
    }
  }
  sockets.clear();
  try {
    await Promise.all(names.map((name) => waitForClose(name)));
    if (finish) await Promise.all(names.map((name) => finish(name)));
  } finally {
    await flushWorkerRpc();
  }
}

export const waitForRoomSockets = (stub: DurableObjectStub, open = 0) =>
  vi.waitFor(() => runInDurableObject(stub, async (instance, state) => {
    expect(state.getWebSockets()).toHaveLength(open);
    const tails = instance as Tails;
    if (tails.tail) await tails.tail;
    if (tails.activityTail) await tails.activityTail;
  }));

export const cancelAlarms = (stub: DurableObjectStub) =>
  runInDurableObject(stub, (_instance, state) => state.storage.deleteAlarm());
