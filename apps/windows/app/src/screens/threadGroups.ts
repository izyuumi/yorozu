import type { DeviceInfo, Snapshot } from "../api";

export type Mode = "all" | "sections" | "devices" | string[];
type Group<T> = { id?: string; title?: string; rows: T[] };

export function deviceLabel(devices: DeviceInfo[], id: string, fallback?: string) {
  return devices.find(device => device.id === id)?.name ?? fallback ?? id.slice(0, 8);
}

export function originLabel(devices: DeviceInfo[], thread: Snapshot["list"][number]) {
  return thread.originDeviceId ? deviceLabel(devices, thread.originDeviceId, thread.originDeviceName) : undefined;
}

function groups<T>(rows: T[], mode: Mode, devices: DeviceInfo[], key: (row: T) => string | undefined, name: (row: T) => string | undefined): Group<T>[] {
  if (mode === "all") return [{ rows }];
  if (Array.isArray(mode)) return [{ rows: rows.filter(row => {
    const id = key(row);
    return !!id && mode.includes(id);
  }) }];
  const grouped = new Map<string | undefined, Group<T>>();
  for (const row of rows) {
    const id = key(row);
    const title = !id ? "Other / Unattributed" : mode === "sections" ? id : deviceLabel(devices, id, name(row));
    const group = grouped.get(id) ?? { id, title, rows: [] };
    group.rows.push(row);
    grouped.set(id, group);
  }
  return [...grouped.values()].sort((a, b) => !a.id ? 1 : !b.id ? -1 : (a.title ?? "").localeCompare(b.title ?? ""));
}

export function threadGroups(rows: Snapshot["list"], mode: Mode, devices: DeviceInfo[]) {
  return groups(rows, mode, devices, row => mode === "sections" ? row.section : row.originDeviceId, row => row.originDeviceName);
}
