export type LocalNetworkView = { allowed: boolean; denied: boolean; explainer: boolean };
export type Route = "wifi" | "localNetwork" | "tailscale" | "thisMac" | "relay";
type Run = (name: "set_local_network" | "explain_local_network", args?: { allowed: boolean }) => Promise<void>;

export const explainerCopy = {
  title: "Connect directly on Wi-Fi?",
  body: "When this device and your host are on the same network, Yorozu can talk to the host directly. It’s faster, and keeps working when the relay is slow. Messages stay end-to-end encrypted either way.",
  prompt: "macOS may ask for Local Network access next.",
  continue: "Continue",
  notNow: "Not Now",
} as const;

export const toggleLabel = "Direct on Local Network";

export const footer = (view: LocalNetworkView): { text: string; open?: string } => view.allowed && view.denied
  ? { text: "Local Network access is off for Yorozu, so it connects through the relay or Tailscale.", open: "Open Privacy › Local Network" }
  : { text: "Connects straight to your host when both are on the same network. Messages stay end-to-end encrypted." };

export const decide = (choice: "continue" | "notNow", run: Run) =>
  choice === "continue" ? run("set_local_network", { allowed: true }) : run("explain_local_network");

export const toggle = (on: boolean, run: Run) => run("set_local_network", { allowed: on });
