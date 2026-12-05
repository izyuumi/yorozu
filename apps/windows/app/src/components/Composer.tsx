import { useState, useSyncExternalStore } from "react";
import { command } from "../api";
import { strings } from "../strings";
import type { ConversationMemory } from "../screens/Conversation";
import { AutomationChip } from "../screens/Crons";
import { outgoing, submitDraft, subscribeDraft, updateDraft } from "../screens/automation";
import { ComposerFields } from "./shared/ClientUI";

export function Composer({ convId, memory, act }: { convId: string; memory: ConversationMemory; act: (task: Promise<void>) => void }) {
  const subscribe = (listener: () => void) => subscribeDraft(memory, listener);
  const text = useSyncExternalStore(subscribe, () => memory.draft);
  const automation = useSyncExternalStore(subscribe, () => memory.automation);
  const [sending, setSending] = useState(false);
  const { tooLong, empty } = outgoing(text, automation);
  return <>
    {automation && <AutomationChip job={automation} remove={() => updateDraft(memory, { automation: undefined })} />}
    <ComposerFields rows={1} label={strings.message} sendLabel={strings.send} value={text}
      disabled={tooLong || empty || sending} limit={tooLong ? strings.tooLong : undefined}
      onChange={e => updateDraft(memory, { draft: e.target.value })} onSubmit={e => {
        e.preventDefault();
        if (sending) return;
        const task = submitDraft(memory, message => command("send_message", { convId, text: message }));
        if (!task) return;
        setSending(true);
        act(task.finally(() => setSending(false)));
      }} />
  </>;
}
