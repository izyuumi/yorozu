import { useEffect, useRef, useState } from "react";
import { command, type PairingView } from "../api";
import { useI18n } from "../i18n";
import { LocalizedShared } from "../components/LocalizedShared";
import { FingerprintConfirmation, PairLinkForm } from "../components/shared/ClientUI";
import { PairingMethods, type PairMethod, type ReceiverCode } from "../components/shared/PairingQr";

export function Pairing({ pairing, deviceCode, canImportMacPairing, canPairWithThisMac, findingLocalHost, act }: { pairing: PairingView; deviceCode?: ReceiverCode | null; canImportMacPairing?: boolean; canPairWithThisMac?: boolean; findingLocalHost?: boolean; act: (task: Promise<void>) => void }) {
  const { t } = useI18n();
  const previousState = useRef<PairingView["state"]>(pairing.state);
  useEffect(() => {
    if (pairing.state === "confirming") document.getElementById("win-confirm-heading")?.focus();
    if (pairing.state === "importOffer" || pairing.state === "importing") {
      document.getElementById("mac-import-heading")?.focus();
    }
    if (pairing.state === "unpaired" && ["confirming", "pairing", "importOffer", "importing"].includes(previousState.current)) {
      document.getElementById("pairing-link")?.focus();
    }
    previousState.current = pairing.state;
  }, [pairing.state]);
  if (pairing.state === "importOffer") return (
    <section className="pairing pair-card">
      <div className="fingerprint-step">
        <h1 id="mac-import-heading" tabIndex={-1}>{t("Use your Mac app's pairing?")}</h1>
        <p>{t("macOS will ask you to allow it.")}</p>
        <p className="note">{t('Choosing "Allow" once is enough — Yorozu copies it into its own store and will not ask for that Keychain item again. Only one Yorozu Mac app can stay connected at a time.')}</p>
        <div className="pair-actions">
          <button type="button" onClick={() => act(command("skip_import"))}>{t("Pair as a new device instead")}</button>
          <button className="primary-button" type="button" onClick={() => act(command("import_pairing"))}>{t("Continue")}</button>
        </div>
      </div>
    </section>
  );
  if (pairing.state === "importing") return (
    <section className="pairing pair-card">
      <div className="fingerprint-step">
        <h1 id="mac-import-heading" tabIndex={-1}>{t("Waiting for Keychain access…")}</h1>
        <p>{t(`Approve the macOS Keychain prompt to use your Mac app's pairing. Choosing "Allow" once is enough.`)}</p>
        <div className="pair-actions">
          <button type="button" onClick={() => act(command("skip_import"))}>{t("Pair as a new device instead")}</button>
        </div>
      </div>
    </section>
  );
  if (pairing.state === "confirming") return (
    <section className="pairing pair-card"><LocalizedShared>
      <FingerprintConfirmation headingId="win-confirm-heading" fingerprint={pairing.fingerprint}
        details={<p>{t("Compare this code with the fingerprint shown on your Mac. Only pair if they match.")}</p>}
        footer={<><p className="note">{t("Relay")}: {pairing.relayHost}</p><p className="note">{t("Pair with this host? It keeps up to 16 devices; if it has 16, the one paired longest ago is removed.")}</p></>}
        confirmLabel={t("Pair")} onPair={() => act(command("confirm_pairing"))}
        onCancel={() => act(command("cancel_pairing"))} />
    </LocalizedShared></section>
  );
  if (pairing.state === "pairing") return <section className="pairing pair-card"><h1>{t("Pairing…")}</h1><button onClick={() => act(command("cancel_pairing"))}>{t("Cancel")}</button></section>;
  return <PairingInput deviceCode={deviceCode} canImportMacPairing={!!canImportMacPairing} canPairWithThisMac={!!canPairWithThisMac} findingLocalHost={!!findingLocalHost} act={act} />;
}

function PairingInput({ deviceCode, canImportMacPairing, canPairWithThisMac, findingLocalHost, act }: { deviceCode?: ReceiverCode | null; canImportMacPairing: boolean; canPairWithThisMac: boolean; findingLocalHost: boolean; act: (task: Promise<void>) => void }) {
  const { t } = useI18n();
  const [link, setLink] = useState("");
  const [pending, setPending] = useState(false);
  const [mode, setMode] = useState<PairMethod>(null);
  const [receiverError, setReceiverError] = useState("");
  const [hadReceiver, setHadReceiver] = useState(false);
  useEffect(() => {
    if (mode === "show" && deviceCode) setHadReceiver(true);
  }, [mode, deviceCode]);
  const startReceiver = () => {
    setReceiverError("");
    setHadReceiver(false);
    return command("start_device_code").catch(error => {
      setReceiverError(t("Couldn’t open the pairing relay. Try a new QR code."));
      throw error;
    });
  };
  const chooseMethod = (next: PairMethod) => {
    if (mode === "show" && next !== "show") act(command("stop_device_code"));
    setMode(next);
    if (next === "show") act(startReceiver());
  };
  const submit = (raw: string) => command("submit_link", { link: raw.trim() });
  const scan = async (text: string) => {
    try {
      const url = new URL(text.trim());
      const payload = url.protocol === "yorozu:" && url.hostname === "pair" ? url.search :
        url.origin === "https://yorozu.yumi.to" && url.pathname === "/pair" && !url.search ? url.hash.slice(1) : "";
      if (!payload || url.username || url.password || url.port) return false;
      const params = new URLSearchParams(payload);
      if (params.has("v") && params.get("v") !== "3") return false;
      const expiry = Number(params.get("exp"));
      if (Number.isSafeInteger(expiry) && expiry > 0 && expiry <= Date.now()) return t("This invite expired. Scan a new code or paste a fresh link.");
      await submit(text);
      return true;
    } catch { return false; }
  };
  return <section className="pairing pair-card"><LocalizedShared>
    <PairingMethods mode={mode} onMode={chooseMethod} onScan={scan} receiver={deviceCode}
      focusPaste={() => document.getElementById("pairing-link")?.focus()}
      receiverError={receiverError || (hadReceiver && !deviceCode ? t("This QR code is no longer active.") : "")}
      restart={() => act(command("stop_device_code").then(startReceiver))}
      scanHint={t("Scan a Yorozu client invitation from your Mac or an already-paired device.")}
      showHint={t("In Yorozu on a paired iPhone or iPad, open Settings › Devices › Add a Device and scan this code.")} />
    {!mode && <PairLinkForm inputId="pairing-link" rows={1} value={link} continueLabel={t("Continue")}
      label={t("Pairing link")} heading={t("Connect to your Mac")} description={t("Paste the invitation link from your Mac.")}
      placeholder={t("Paste an invitation link")}
      help={<details className="pair-help"><summary>{t("Need a pairing link?")}</summary><p>{t("On your Mac, run:")}</p><code>openclaw yorozu pair</code></details>}
      disabled={pending || !link.trim()} onChange={e => setLink(e.target.value)}
      onContinue={event => {
        event.preventDefault();
        if (pending || !link.trim()) return;
        setPending(true);
        act(submit(link).finally(() => setPending(false)));
      }} />}
    {!mode && canPairWithThisMac && (
      <div className="import-retry">
        <button type="button" disabled={findingLocalHost} onClick={() => act(command("pair_with_this_mac"))}>{findingLocalHost ? t("Finding the Gateway…") : t("Pair with the Gateway on this Mac")}</button>
      </div>
    )}
    {!mode && canImportMacPairing && (
      <div className="import-retry">
        <button type="button" onClick={() => act(command("import_pairing"))}>{t("Use Mac app's pairing")}</button>
      </div>
    )}
  </LocalizedShared></section>;
}
