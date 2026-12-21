import type { DeviceInfo } from "../api";
import { useI18n } from "../i18n";
import { deviceLabel, type Mode } from "./threadGroups";

export function ThreadFilter({ sidebar, devices, mode, change }: {
  sidebar?: boolean; devices: DeviceInfo[]; mode: Mode; change: (value: Mode) => void;
}) {
  const { t } = useI18n();
  const selected = Array.isArray(mode) ? mode : [];
  return <div className="thread-filter">
    <select aria-label={sidebar ? t("Filter chats") : t("Filter messages")} value={Array.isArray(mode) ? "specific" : mode}
      onChange={e => {
        const value = e.target.value;
        if (value === "all" || value === "sections" || value === "devices") change(value);
        else change([(devices.find(d => d.current) ?? devices[0]).id]);
      }}>
      <option value="all">{sidebar ? t("All chats") : t("All messages")}</option>
      {sidebar && <option value="sections">{t("Sectioned by folder")}</option>}
      <option value="devices">{t("Sectioned by device")}</option>
      {devices.length > 0 && <option value="specific">{sidebar ? t("Started on…") : t("Sent from…")}</option>}
    </select>
    {Array.isArray(mode) && devices.map(device => <label key={device.id}>
      <input type="checkbox" checked={selected.includes(device.id)} onChange={e => {
        const next = e.target.checked ? [...selected, device.id] : selected.filter(id => id !== device.id);
        change(next.length ? next : "all");
      }} />
      {deviceLabel(devices, device.id)}{device.current && " (" + t("This Device") + ")"}
    </label>)}
  </div>;
}
