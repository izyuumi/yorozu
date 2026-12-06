import type { HostView, SignInProvider } from "../api";

export const statusLabel = (host: HostView, status: string | null) => host.connected ? "Connected" : status ?? "Offline";

export const routeLabel = (host: HostView) => host.connected ? "Relay" : null;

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
