import { useEffect, useRef, useState, type ReactNode } from "react";
import { command, type CronJob, type CronSchedule, type Crons as CronsView } from "../api";
import { ChatHeader } from "../components/shared/ClientUI";
import { formatLocale } from "../formatLocale";
import { t as defaultT, useI18n, type Translator } from "../i18n";
import { cronsNotice, runCaption } from "./automation";
import "./crons.css";

type IconName = "clock" | "check" | "skip" | "failed" | "warning" | "bubble" | "edit" | "refresh" | "download";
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
    {name === "download" && <><path d="M12 4v11m-4.5-4.5L12 15l4.5-4.5" /><path d="M5 19h14" /></>}
  </svg>;
}

const time = (hour: number, minute: number, locale?: string) =>
  new Intl.DateTimeFormat(locale, { hour: "numeric", minute: "2-digit", timeZone: "UTC" }).format(Date.UTC(1970, 0, 1, hour, minute));

const weekdayKeys = [
  "Sundays at %@",
  "Mondays at %@",
  "Tuesdays at %@",
  "Wednesdays at %@",
  "Thursdays at %@",
  "Fridays at %@",
  "Saturdays at %@",
] as const;

const everyOneKeys = {
  day: "Every day",
  hour: "Every hour",
  minute: "Every minute",
  second: "Every second",
} as const;

const everyManyKeys = {
  day: "Every %lld days",
  hour: "Every %lld hours",
  minute: "Every %lld minutes",
  second: "Every %lld seconds",
} as const;

function scheduleWords(s: CronSchedule, t: Translator, locale?: string): string {
  switch (s.kind) {
    case "once": return t("Once");
    case "every": return s.n === 1 ? t(everyOneKeys[s.unit]) : t(everyManyKeys[s.unit], s.n);
    case "hourly": return t("Hourly at :%@", String(s.minute).padStart(2, "0"));
    case "daily": return t("Daily at %@", time(s.hour, s.minute, locale));
    case "weekdays": return t("Weekdays at %@", time(s.hour, s.minute, locale));
    case "weekly": return t(weekdayKeys[s.weekday] ?? weekdayKeys[0], time(s.hour, s.minute, locale));
    case "monthly": return t("Monthly on day %lld at %@", s.day, time(s.hour, s.minute, locale));
    case "onExit": return t("When a command exits");
    case "stream": return t("On command output");
  }
}

export function scheduleText(job: CronJob, t: Translator = defaultT, locale?: string): string {
  if (!job.schedule) return job.scheduleText;
  const words = scheduleWords(job.schedule, t, locale);
  return job.schedule.timeZone ? t("%@ (%@)", words, job.schedule.timeZone) : words;
}

function CronRow({ job, now }: { job: CronJob; now: number }) {
  const { locale: language, t } = useI18n();
  const locale = formatLocale(language);
  const caption = runCaption(job, now, t, locale);
  const succeeded = t("Last run succeeded");
  const skipped = t("Last run skipped");
  return <span className="cron-row-copy">
    <span className="cron-name"><strong>{job.name}</strong>
      {job.lastStatus === "ok" && <span className="cron-ok" role="img" aria-label={succeeded} title={succeeded}><CronIcon name="check" /></span>}
      {job.lastStatus === "skipped" && <span className="cron-skipped" role="img" aria-label={skipped} title={skipped}><CronIcon name="skip" /></span>}
    </span>
    <span className="cron-schedule">{scheduleText(job, t, locale)}</span>
    {caption && <span className="cron-caption">{caption}</span>}
    {job.convId && <span className="cron-caption cron-delivers"><CronIcon name="bubble" />{t("Delivers to a conversation")}</span>}
  </span>;
}

export function AutomationChip({ job, remove }: { job: CronJob; remove: () => void }) {
  const { locale: language, t } = useI18n();
  const locale = formatLocale(language);
  const removeLabel = t("Remove %@", job.name);
  return <div className="cron-chip">
    <CronIcon name="clock" />
    <span className="cron-chip-copy"><strong>{job.name}</strong><span>{scheduleText(job, t, locale)}</span></span>
    <button type="button" className="icon-button" aria-label={removeLabel} title={removeLabel} onClick={remove}>×</button>
  </div>;
}

export function Crons({ crons, ready, offline, open, edit, act, header }: {
  crons: CronsView; ready: boolean; offline: string; open: (convId: string) => void; edit: (job: CronJob) => void;
  act: (task: Promise<void>) => void; header: { navigation: ReactNode; actions: ReactNode };
}) {
  const { t } = useI18n();
  const [failure, setFailure] = useState<CronJob | null>(null);
  const dialog = useRef<HTMLDialogElement>(null);
  const refresh = () => act(command("refresh_crons"));
  useEffect(() => { if (ready) refresh(); }, [ready]);
  useEffect(() => { if (failure) dialog.current?.showModal(); }, [failure]);
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, []);
  const jobs = crons.jobs ?? [];
  const notice = cronsNotice(crons, ready, t);
  const refreshLabel = t("Refresh");
  const showErrorLabel = t("Last run failed. Show the error");
  const editLabel = t("Edit in Chat");
  const actions = <>{ready && <button className="icon-button" aria-label={refreshLabel} title={refreshLabel} onClick={refresh}><CronIcon name="refresh" /></button>}{header.actions}</>;
  return <section className="conversation crons" aria-labelledby="crons-title">
    <ChatHeader title={t("Automations")} titleId="crons-title" navigation={header.navigation} actions={actions}
      status={ready ? undefined : <p role="status">{offline}</p>} />
    <div className="transcript"><div className="reading-column">
      {notice.error !== undefined && <p className="cron-error" role="alert"><CronIcon name="warning" />{notice.error}</p>}
      {jobs.length > 0 ? <>
        <ul className="cron-list">{jobs.map(job => <li key={job.id} className={job.enabled ? undefined : "cron-disabled"}>
          {job.convId ? <button className="cron-open" onClick={() => open(job.convId!)}><CronRow job={job} now={now} /></button> : <div className="cron-open"><CronRow job={job} now={now} /></div>}
          {job.lastStatus === "error" && <button className="icon-button cron-failed" aria-label={showErrorLabel}
            title={showErrorLabel} onClick={() => setFailure(job)}><CronIcon name="failed" /></button>}
          <button className="icon-button" aria-label={editLabel} title={editLabel} onClick={() => edit(job)}><CronIcon name="edit" /></button>
        </li>)}</ul>
        <p className="cron-footer">{t("To add or change an automation, use Edit in Chat: the agent makes the change.")}</p>
      </> : crons.jobs ? <div className="empty-chat"><h2><CronIcon name="clock" /> {t("No automations")}</h2><p>{t("Ask the agent in a chat to schedule something.")}</p></div> :
        notice.loading && <p className="empty-chat" role="status">{t("Loading automations…")}</p>}
    </div></div>
    <dialog ref={dialog} className="settings-dialog" aria-labelledby="cron-failure-title" onClose={() => setFailure(null)}>
      <header><h2 id="cron-failure-title">{t("Last run failed")}</h2></header>
      <p className="cron-failure-text">{failure?.lastError || t("No error message.")}</p>
      <form method="dialog" className="cron-failure-actions"><button className="primary-button" autoFocus>{t("OK")}</button></form>
    </dialog>
  </section>;
}
