import type { ReactNode } from "react";
import { useI18n, type Translator } from "../i18n";
import { SharedLabelsProvider, type SharedLabels } from "./shared/labels";

const cache = new WeakMap<Translator, SharedLabels>();

export function sharedLabels(t: Translator): SharedLabels {
  let labels = cache.get(t);
  if (!labels) {
    labels = {
      stepOne: t("Step 1 of 2"),
      stepTwo: t("Step 2 of 2"),
      confirmFingerprint: t("Confirm host fingerprint"),
      cancel: t("Cancel"),
      messagePlaceholder: t("Write a message…"),
      you: t("You"),
      agent: t("Yorozu"),
      openingCamera: t("Opening your camera…"),
      cameraPaused: t("Camera paused. Reopen the scanner to use it, or choose a QR image."),
      cameraScanningUnavailable: t("Camera scanning is unavailable. Choose a QR image or paste an invitation."),
      cameraAccessUnavailable: t("Camera access is unavailable. Choose a QR image or paste an invitation."),
      pointCamera: t("Point the camera at an invite QR code."),
      invalidInvitation: t("This QR code is not a valid invitation for this device."),
      unreadableCode: t("This QR code couldn’t be read. Use a new code or paste the invitation."),
      cameraPreview: t("Camera preview"),
      chooseImage: t("Choose QR image"),
      imageRequirements: t("Choose a PNG, JPEG, or WebP image below 8 MB."),
      imageUnopened: t("This image couldn’t be opened."),
      noCodeInImage: t("No QR code was found in this image."),
      pairingRequest: t("One-time QR pairing request"),
      codeUndrawn: t("This QR code couldn’t be drawn. Try a new code or paste an invitation."),
      reduceCode: t("Reduce QR code size"),
      enlargeCode: t("Enlarge QR code"),
      qrPairing: t("QR pairing"),
      scanCode: t("Scan QR Code"),
      showCode: t("Show QR Code"),
      scanInvitation: t("Scan an invitation"),
      showRequest: t("Show a pairing request"),
      expiresIn: minutes => t("Treat the code as private. It expires in %lld min.", minutes),
      waitingForInvitation: t("Waiting for an invitation…"),
      codeExpired: t("This code has expired."),
      preparingCode: t("Preparing a one-time code…"),
      newCode: t("Get a new QR code"),
      pasteInstead: t("Paste invite link instead"),
    };
    cache.set(t, labels);
  }
  return labels;
}

export function LocalizedShared({ children }: { children: ReactNode }) {
  const { t } = useI18n();
  return <SharedLabelsProvider value={sharedLabels(t)}>{children}</SharedLabelsProvider>;
}
