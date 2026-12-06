import { command } from "../api";
import { useI18n } from "../i18n";
import { strings } from "../strings";
export function Removed({ reason, act }: { reason: "revoked" | "unreadable"; act: (task: Promise<void>) => void }) {
  const { t } = useI18n();
  return <section className="pairing"><p>{reason === "revoked" ? strings.S8 : strings.S12}</p><button onClick={() => act(command("pair_again"))}>{t("Pair Again")}</button></section>;
}
