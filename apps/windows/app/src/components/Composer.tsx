import { useState, useSyncExternalStore } from "react";
import { command } from "../api";
import { strings } from "../strings";
import type { ConversationMemory } from "../screens/Conversation";
import { AutomationChip, automationMessage } from "../screens/Crons";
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
  const tooLong = text.length > 60_000;
  const empty = !text.trim() && !automation;
  return <>
    {automation && <AutomationChip job={automation} remove={() => attach(undefined)} />}
    <ComposerFields rows={1} label={strings.message} sendLabel={strings.send} value={text}
      disabled={tooLong || empty || sending} limit={tooLong ? strings.tooLong : undefined}
      onChange={e => update(e.target.value)} onSubmit={e => {
        e.preventDefault();
        if (empty || tooLong || sending) return;
        setSending(true);
        const job = automation;
        act(command("send_message", { convId, text: automationMessage(text, job) }).then(() => {
          if (memory.draft === text) update("");
          if (memory.automation === job) attach(undefined);
        }).finally(() => setSending(false)));
      }} />
  </>;
}
