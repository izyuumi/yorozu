import { command } from "../api";
import { useI18n } from "../i18n";
export function Removed({ reason, act }: { reason: "revoked" | "unreadable"; act: (task: Promise<void>) => void }) {
  const { t } = useI18n();
  const message = reason === "revoked"
    ? t("This PC was removed from your host.")
    : t("This PC's pairing can't be read (for example after a Windows password reset).");
  return <section className="pairing"><p>{message}</p><button onClick={() => act(command("pair_again"))}>{t("Pair Again")}</button></section>;
}
