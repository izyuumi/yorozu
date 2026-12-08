import { CARD_INDEX, CARDS, cardStore, type StoredCard } from "./cards.js";
import { yorozuRuntime } from "./runtime.js";

const state = () => yorozuRuntime.getRuntime().state;
const store = cardStore(
  () => state().openKeyedStore<StoredCard>(CARDS),
  () => state().openKeyedStore<string[]>(CARD_INDEX),
);

const fallbacks = cardStore(
  () => state().openKeyedStore<StoredCard>({ ...CARDS, namespace: "presentation-text" }),
  () => state().openKeyedStore<string[]>({ ...CARD_INDEX, namespace: "presentation-text-index" }),
);

export const storeCardText = (convId: string, key: string, reply: NonNullable<StoredCard["reply"]>): Promise<void> =>
  fallbacks.put(convId, key, { reply });
export const cardTextKeys = (convId: string): Promise<string[]> => fallbacks.keys(convId);
export const storedCardText = (key: string): Promise<StoredCard | undefined> => fallbacks.get(key);

export const storeCard = (convId: string, key: string, card: StoredCard): Promise<void> => store.put(convId, key, card);
export const cardKeys = (convId: string): Promise<string[]> => store.keys(convId);
export const storedCard = (key: string): Promise<StoredCard | undefined> => store.get(key);
export async function forgetCards(convId: string, sessionId?: string): Promise<void> {
  await Promise.all([store.forget(convId, sessionId), fallbacks.forget(convId, sessionId)]);
}
