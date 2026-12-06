import type { HostView, SignInProvider } from "../api";
import type { Route } from "./localNetworkLogic";

export const statusLabel = (host: HostView, status: string | null) => host.connected ? "Connected" : status ?? "Offline";

export const routeLabels: Record<Route, string> = {
  wifi: "Direct (Wi-Fi)",
  localNetwork: "Direct (local network)",
  tailscale: "Direct (Tailscale)",
  thisMac: "Direct (this Mac)",
  relay: "Relay",
};

export const routeLabel = (host: HostView, route: Route = "relay") => host.connected ? routeLabels[route] : null;

export const bannerProviders = (host: HostView | undefined, now: number): SignInProvider[] =>
  host?.signIn?.length && !(host.signInHiddenUntil !== undefined && host.signInHiddenUntil > now) ? host.signIn : [];

export const command = (p: SignInProvider) => `openclaw models auth login --provider ${p.id}`;

export async function copy(text: string, write: (text: string) => Promise<void>): Promise<boolean> {
  try {
    await write(text);
    return true;
  } catch {
    return false;
  }
}
