import { createContext, useContext } from "react";

export const defaultSharedLabels = {
  stepOne: "Step 1 of 2",
  stepTwo: "Step 2 of 2",
  confirmFingerprint: "Confirm host fingerprint",
  cancel: "Cancel",
  messagePlaceholder: "Write a message…",
  you: "You",
  agent: "Yorozu",
  openingCamera: "Opening your camera…",
  cameraPaused: "Camera paused. Reopen the scanner to use it, or choose a QR image.",
  cameraScanningUnavailable: "Camera scanning is unavailable. Choose a QR image or paste an invitation.",
  cameraAccessUnavailable: "Camera access is unavailable. Choose a QR image or paste an invitation.",
  pointCamera: "Point the camera at an invite QR code.",
  invalidInvitation: "This QR code is not a valid invitation for this device.",
  unreadableCode: "This QR code couldn’t be read. Use a new code or paste the invitation.",
  cameraPreview: "Camera preview",
  chooseImage: "Choose QR image",
  imageRequirements: "Choose a PNG, JPEG, or WebP image below 8 MB.",
  imageUnopened: "This image couldn’t be opened.",
  noCodeInImage: "No QR code was found in this image.",
  pairingRequest: "One-time QR pairing request",
  codeUndrawn: "This QR code couldn’t be drawn. Try a new code or paste an invitation.",
  reduceCode: "Reduce QR code size",
  enlargeCode: "Enlarge QR code",
  qrPairing: "QR pairing",
  scanCode: "Scan QR code",
  showCode: "Show QR code",
  scanInvitation: "Scan an invitation",
  showRequest: "Show a pairing request",
  expiresIn: (minutes: number): string => `Treat the code as private. It expires in ${minutes} min.`,
  waitingForInvitation: "Waiting for an invitation…",
  codeExpired: "This code expired.",
  preparingCode: "Preparing a one-time code…",
  newCode: "Get a new QR code",
  pasteInstead: "Paste invite link instead",
};

export type SharedLabels = typeof defaultSharedLabels;

export type CameraHint =
  | "openingCamera"
  | "cameraPaused"
  | "cameraScanningUnavailable"
  | "cameraAccessUnavailable"
  | "pointCamera";

const SharedLabelsContext = createContext<SharedLabels>(defaultSharedLabels);

export const SharedLabelsProvider = SharedLabelsContext.Provider;

export const useSharedLabels = (): SharedLabels => useContext(SharedLabelsContext);
