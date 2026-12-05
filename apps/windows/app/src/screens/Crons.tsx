import { useEffect, useRef, useState, type ReactNode } from "react";
import { command, type CronJob, type CronSchedule, type Crons as CronsView } from "../api";
import { ChatHeader } from "../components/shared/ClientUI";
import "./crons.css";

type IconName = "clock" | "check" | "skip" | "failed" | "warning" | "bubble" | "edit" | "refresh";
export function CronIcon({ name }: { name: IconName }) {
  return <svg aria-hidden="true" width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor"
    strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
    {name === "clock" && <><circle cx="12" cy="12" r="9" /><path d="M12 7v5l3 2" /></>}
    {name === "check" && <><circle cx="12" cy="12" r="9" /><path d="m8 12.5 2.7 2.7L16 9.8" /></>}
    {name === "skip" && <><circle cx="12" cy="12" r="9" /><path d="m8 8.5 4 3.5-4 3.5M12.5 8.5l4 3.5-4 3.5" /></>}
    {name === "failed" && <><circle cx="12" cy="12" r="9" fill="currentColor" stroke="none" /><path className="cron-x" d="m9 9 6 6m0-6-6 6" /></>}
    {name === "warning" && <><path d="M12 3.5 2.5 20h19L12 3.5Z" /><path d="M12 10v4.5M12 17.2v.1" /></>}
    {name === "bubble" && <path d="M5 5h14v10H10l-4 3.5V15H5V5Z" />}
    {name === "edit" && <><path d="M11 4H5v15h15v-6" /><path d="m17.5 3.5 3 3L12 15H9v-3l8.5-8.5Z" /></>}
    {name === "refresh" && <><path d="M20 11a8 8 0 1 0-2.3 5.7" /><path d="M20 4v7h-7" /></>}
  </svg>;
}

const time = (hour: number, minute: number) =>
  new Intl.DateTimeFormat(undefined, { hour: "numeric", minute: "2-digit", timeZone: "UTC" }).format(Date.UTC(1970, 0, 1, hour, minute));
const days = ["Sundays", "Mondays", "Tuesdays", "Wednesdays", "Thursdays", "Fridays", "Saturdays"];

function scheduleWords(s: CronSchedule): string {
  switch (s.kind) {
    case "once": return "Once";
    case "every": return s.n === 1 ? `Every ${s.unit}` : `Every ${s.n} ${s.unit}s`;
    case "hourly": return `Hourly at :${String(s.minute).padStart(2, "0")}`;
    case "daily": return `Daily at ${time(s.hour, s.minute)}`;
    case "weekdays": return `Weekdays at ${time(s.hour, s.minute)}`;
    case "weekly": return `${days[s.weekday] ?? days[0]} at ${time(s.hour, s.minute)}`;
    case "monthly": return `Monthly on day ${s.day} at ${time(s.hour, s.minute)}`;
    case "onExit": return "When a command exits";
    case "stream": return "On command output";
  }
}

export function scheduleText(job: CronJob): string {
  if (!job.schedule) return job.scheduleText;
  const words = scheduleWords(job.schedule);
  return job.schedule.timeZone ? `${words} (${job.schedule.timeZone})` : words;
}

const steps: [Intl.RelativeTimeFormatUnit, number][] = [["year", 31_536_000_000], ["month", 2_592_000_000], ["week", 604_800_000], ["day", 86_400_000], ["hour", 3_600_000], ["minute", 60_000], ["second", 1000]];
export function relative(ms: number, now = Date.now()): string {
  const delta = ms - now;
  const [unit, size] = steps.find(([, size]) => Math.abs(delta) >= size) ?? steps[steps.length - 1];
  return new Intl.RelativeTimeFormat(undefined, { numeric: "auto" }).format(Math.round(delta / size), unit);
}

function CronRow({ job }: { job: CronJob }) {
  return <span className="cron-row-copy">
    <span className="cron-name"><strong>{job.name}</strong>
      {job.lastStatus === "ok" && <span className="cron-ok" role="img" aria-label="Last run succeeded" title="Last run succeeded"><CronIcon name="check" /></span>}
      {job.lastStatus === "skipped" && <span className="cron-skipped" role="img" aria-label="Last run skipped" title="Last run skipped"><CronIcon name="skip" /></span>}
    </span>
    <span className="cron-schedule">{scheduleText(job)}</span>
    {!job.enabled ? <span className="cron-caption">Disabled</span> :
      job.nextRunAt !== null && <span className="cron-caption">Next run {relative(job.nextRunAt)}</span>}
    {job.convId && <span className="cron-caption cron-delivers"><CronIcon name="bubble" />Delivers to a conversation</span>}
  </span>;
}

export function automationMessage(text: string, job?: CronJob): string {
  if (!job) return text;
  const reference = `Cron job "${job.name}" (id ${job.id})`;
  const typed = text.trim();
  return typed ? `${reference}: ${typed}` : reference;
}

export function AutomationChip({ job, remove }: { job: CronJob; remove: () => void }) {
  return <div className="cron-chip">
    <CronIcon name="clock" />
    <span className="cron-chip-copy"><strong>{job.name}</strong><span>{scheduleText(job)}</span></span>
    <button type="button" className="icon-button" aria-label={`Remove ${job.name}`} title={`Remove ${job.name}`} onClick={remove}>×</button>
  </div>;
}

export function Crons({ crons, ready, offline, open, edit, act, header }: {
  crons: CronsView; ready: boolean; offline: string; open: (convId: string) => void; edit: (job: CronJob) => void;
  act: (task: Promise<void>) => void; header: { navigation: ReactNode; actions: ReactNode };
}) {
  const [failure, setFailure] = useState<CronJob | null>(null);
  const dialog = useRef<HTMLDialogElement>(null);
  const refresh = () => act(command("refresh_crons"));
  useEffect(() => { if (ready) refresh(); }, [ready]);
  useEffect(() => { if (failure) dialog.current?.showModal(); }, [failure]);
  const jobs = crons.jobs ?? [];
  const actions = <>{ready && <button className="icon-button" aria-label="Refresh" title="Refresh" onClick={refresh}><CronIcon name="refresh" /></button>}{header.actions}</>;
  return <section className="conversation crons" aria-labelledby="crons-title">
    <ChatHeader title="Automations" titleId="crons-title" navigation={header.navigation} actions={actions}
      status={ready ? undefined : <p role="status">{offline}</p>} />
    <div className="transcript"><div className="reading-column">
      {crons.error && <p className="cron-error" role="alert"><CronIcon name="warning" />Couldn’t read the automations: {crons.error}</p>}
      {jobs.length > 0 ? <>
        <ul className="cron-list">{jobs.map(job => <li key={job.id} className={job.enabled ? undefined : "cron-disabled"}>
          {job.convId ? <button className="cron-open" onClick={() => open(job.convId!)}><CronRow job={job} /></button> : <div className="cron-open"><CronRow job={job} /></div>}
          {job.lastStatus === "error" && <button className="icon-button cron-failed" aria-label="Last run failed. Show the error"
            title="Last run failed. Show the error" onClick={() => setFailure(job)}><CronIcon name="failed" /></button>}
          <button className="icon-button" aria-label="Edit in Chat" title="Edit in Chat" onClick={() => edit(job)}><CronIcon name="edit" /></button>
        </li>)}</ul>
        <p className="cron-footer">To add or change an automation, use Edit in Chat: the agent makes the change.</p>
      </> : crons.jobs ? <div className="empty-chat"><h2><CronIcon name="clock" /> No automations</h2><p>Ask the agent in a chat to schedule something.</p></div> :
        !crons.error && ready && <p className="empty-chat" role="status">Loading automations…</p>}
    </div></div>
    <dialog ref={dialog} className="settings-dialog" aria-labelledby="cron-failure-title" onClose={() => setFailure(null)}>
      <header><h2 id="cron-failure-title">Last run failed</h2></header>
      <p className="cron-failure-text">{failure?.lastError || "No error message."}</p>
      <form method="dialog" className="cron-failure-actions"><button className="primary-button" autoFocus>OK</button></form>
    </dialog>
  </section>;
}
