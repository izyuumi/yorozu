import type { HostView, SignInProvider } from "../api";
import type { Translator } from "../i18n/core";

export const statusLabel = (host: HostView, status: string | null, t?: Translator) =>
  host.connected ? (t ? t("Connected") : "Connected") : status ?? (t ? t("Offline") : "Offline");

export const routeLabel = (host: HostView, t?: Translator) =>
  host.connected ? (t ? t("Relay") : "Relay") : null;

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
