import type { HostState } from "./envelope.js";
import type { RemoteControl } from "./remote-control.js";
import { busyConversations, watchTurns } from "./turns.js";

export function hostStateFeed(send: (state: HostState) => void, remoteControl: (changed: () => void) => RemoteControl | undefined) {
  let published: string | undefined;
  const publish = () => {
    if (published === undefined) return;
    const data = state();
    const key = JSON.stringify(data);
    if (key === published) return;
    published = key;
    send(data);
  };
  const remote = remoteControl(publish);
  const state = (): HostState => {
    const status = remote?.status;
    return { turns: busyConversations(), ...(status && { remote: status }) };
  };
  published = JSON.stringify(state());
  return { remote, state, stop: watchTurns(publish) };
}
