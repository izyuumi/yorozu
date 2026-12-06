import { command, type Snapshot } from "../api";
import { useI18n } from "../i18n";
export function Status({ snapshot, act }: { snapshot: Snapshot; act: (task: Promise<void>) => void }) {
  const { t } = useI18n();
  return <section className="pairing">
    {snapshot.status && <p role="status">{snapshot.status}</p>}
    {snapshot.lastClose && <p className="note">{snapshot.lastClose}</p>}
    {snapshot.updateRequired && <button onClick={() => act(command("retry_connection"))}>{t("Try Again")}</button>}
    {snapshot.replaced && <button onClick={() => act(command("retry_connection"))}>{t("Retry")}</button>}
  </section>;
}
