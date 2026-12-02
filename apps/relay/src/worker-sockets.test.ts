import { runInDurableObject } from "cloudflare:test";
import { expect, vi } from "vitest";

type Tails = {
  tail?: Promise<unknown>;
  activityTail?: Promise<unknown>;
};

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
  await Promise.all(names.map((name) => waitForClose(name)));
  if (finish) await Promise.all(names.map((name) => finish(name)));
  if (typeof scheduler !== "undefined") await scheduler.wait(10);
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
