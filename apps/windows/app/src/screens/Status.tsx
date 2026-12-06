import { command, type Snapshot } from "../api";
export function Status({ snapshot, act }: { snapshot: Snapshot; act: (task: Promise<void>) => void }) {
  return <section className="pairing">
    {snapshot.status && <p role="status">{snapshot.status}</p>}
    {snapshot.lastClose && <p className="note">{snapshot.lastClose}</p>}
    {snapshot.updateRequired && <button onClick={() => act(command("retry_connection"))}>Try again</button>}
    {snapshot.replaced && <button onClick={() => act(command("retry_connection"))}>Retry</button>}
  </section>;
}
