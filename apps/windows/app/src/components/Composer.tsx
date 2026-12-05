import { useState, useSyncExternalStore } from "react";
import { command } from "../api";
import { strings } from "../strings";
import type { ConversationMemory } from "../screens/Conversation";
import { AutomationChip } from "../screens/Crons";
import { outgoing, submitDraft } from "../screens/automation";
import { ComposerFields } from "./shared/ClientUI";

export function Composer({ convId, memory, act }: { convId: string; memory: ConversationMemory; act: (task: Promise<void>) => void }) {
  const text = useSyncExternalStore(listener => {
    const listeners = memory.draftListeners ??= new Set();
    listeners.add(listener);
    return () => { listeners.delete(listener); };
  }, () => memory.draft);
  const update = (value: string) => {
    memory.draft = value;
    memory.draftListeners?.forEach(listener => listener());
  };
  const [automation, setAutomation] = useState(memory.automation);
  const attach = (job: typeof automation) => { memory.automation = job; setAutomation(job); };
  const [sending, setSending] = useState(false);
  const { tooLong, empty } = outgoing(text, automation);
  return <>
    {automation && <AutomationChip job={automation} remove={() => attach(undefined)} />}
    <ComposerFields rows={1} label={strings.message} sendLabel={strings.send} value={text}
      disabled={tooLong || empty || sending} limit={tooLong ? strings.tooLong : undefined}
      onChange={e => update(e.target.value)} onSubmit={e => {
        e.preventDefault();
        if (sending) return;
        const task = submitDraft(memory, message => command("send_message", { convId, text: message }), sent => {
          if (memory.draft === sent.draft) update("");
          if (memory.automation === sent.automation) attach(undefined);
        });
        if (!task) return;
        setSending(true);
        act(task.finally(() => setSending(false)));
      }} />
  </>;
}
