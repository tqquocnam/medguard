import { XMLBuilder, XMLParser, XMLValidator } from "fast-xml-parser";
import type { ScheduledVisit, Settings, Slot } from "./order-schedule.js";

type TransferVisit = Pick<ScheduledVisit, "visitCode" | "reason" | "slots"> & { adjustedDeparture?: string };
export type ScheduleTransfer = { date: string; branch: string; settings: Settings; visits: Array<TransferVisit & Partial<Pick<ScheduledVisit, "departure" | "originalDeparture">>> };
const validCode = /^[\w.-]{1,64}$/;
const kinds = new Set(["exam", "indication", "service", "drug"]);
const arrayTags = new Set(["duration", "visit", "slot"]);

export function writeScheduleXml(transfer: ScheduleTransfer): string {
  const { date, branch, settings, visits } = transfer;
  return '<?xml version="1.0" encoding="UTF-8"?>\n' + new XMLBuilder({ format: true }).build({
    MedGuardSchedule: {
      version: "1",
      type: "draft",
      date,
      branch,
      settings: {
        examMinutes: settings.examMinutes,
        defaultMin: settings.defaultDuration.min,
        defaultMax: settings.defaultDuration.max,
        duration: Object.entries(settings.durations).map(([code, range]) => ({ code, ...range })),
      },
      visit: visits.map(({ visitCode, reason, slots, departure, originalDeparture, adjustedDeparture }) => ({
        visitCode,
        reason: reason ?? "",
        ...(originalDeparture || adjustedDeparture ? { adjustedDeparture: adjustedDeparture ?? departure } : {}),
        slot: slots.map(({ kind, code, name, doctor, staff, machine, start, end, originalOrder, originalStart, originalResult }) => ({
          kind, code, name, doctor, staff, machine, start, end,
          originalOrder: originalOrder ?? "", originalStart: originalStart ?? "", originalResult: originalResult ?? "",
        })),
      })),
    },
  });
}

function object(value: unknown): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) throw new Error("Cấu trúc XML dự kiến không hợp lệ.");
  return value as Record<string, unknown>;
}

function field(value: unknown, max = 400): string {
  if (typeof value !== "string" || value.length > max) throw new Error("Giá trị trong XML dự kiến không hợp lệ.");
  return value;
}

function integer(value: unknown, min: number, max: number): number {
  const raw = field(value, 5);
  const n = Number(raw);
  if (!/^\d+$/.test(raw) || n < min || n > max) throw new Error("Thời gian trong XML dự kiến không hợp lệ.");
  return n;
}

function readSlot(value: unknown): Slot {
  const row = object(value);
  const kind = field(row.kind, 16) as Slot["kind"];
  const start = integer(row.start, 0, 1439);
  const end = integer(row.end, start, 1439);
  if (!kinds.has(kind) || (kind === "service" && (end <= start || (row.code === "21.0014.1778" && end - start < 15)))
    || (kind === "exam" && end <= start) || ((kind === "drug" || kind === "indication") && end !== start)) {
    throw new Error("Bước hoặc khung giờ dự kiến không hợp lệ.");
  }
  return {
    kind, start, end,
    code: field(row.code, 128), name: field(row.name), staff: field(row.staff), machine: field(row.machine),
    doctor: typeof row.doctor === "string" ? field(row.doctor, 400) : field(row.staff),
    originalOrder: field(row.originalOrder, 32) || null,
    originalStart: field(row.originalStart, 32) || null,
    originalResult: field(row.originalResult, 32) || null,
  };
}

export function readScheduleXml(xml: unknown): ScheduleTransfer {
  if (typeof xml !== "string" || xml.length > 12_000_000 || /<!\s*(DOCTYPE|ENTITY)\b/i.test(xml)
    || XMLValidator.validate(xml) !== true) throw new Error("File XML dự kiến không hợp lệ hoặc vượt giới hạn dung lượng.");

  const parser = new XMLParser({
    parseTagValue: false,
    isArray: (tag) => arrayTags.has(tag),
    maxNestedTags: 12,
  });
  const root = object(object(parser.parse(xml)).MedGuardSchedule);
  if (root.version !== "1" || root.type !== "draft") throw new Error("Chỉ hỗ trợ XML lịch dự kiến MedGuard phiên bản 1.");
  const cfg = object(root.settings);
  const defaultMin = integer(cfg.defaultMin, 1, 180);
  const entries = (cfg.duration ?? []) as unknown[];
  if (!Array.isArray(entries) || entries.length > 1000) throw new Error("Cấu hình thời lượng không hợp lệ.");
  const durations = new Map<string, Settings["defaultDuration"]>();
  for (const node of entries) {
    const item = object(node);
    const code = field(item.code, 64);
    if (!validCode.test(code) || durations.has(code)) throw new Error("Mã cấu hình thời lượng bị trùng hoặc không hợp lệ.");
    const min = integer(item.min, 1, 180);
    durations.set(code, { min, max: integer(item.max, min, 180) });
  }

  const nodes = (root.visit ?? []) as unknown[];
  if (!Array.isArray(nodes) || nodes.length > 10000) throw new Error("Danh sách lượt khám không hợp lệ.");
  const seen = new Set<string>();
  const visits = nodes.map((node): TransferVisit => {
    const visit = object(node);
    const visitCode = field(visit.visitCode, 160);
    if (!visitCode || seen.has(visitCode)) throw new Error("Mã lượt khám trống hoặc bị trùng.");
    seen.add(visitCode);
    const reason = field(visit.reason, 1000) || undefined;
    const slots = (visit.slot ?? []) as unknown[];
    if (!Array.isArray(slots) || slots.length > 2000 || (!!reason === !!slots.length)) {
      throw new Error("Trạng thái hoặc danh sách bước trong lượt khám không hợp lệ.");
    }
    const adjustedDeparture = field(visit.adjustedDeparture ?? "", 8) || undefined;
    if (adjustedDeparture && (reason || !/^(?:[01]\d|2[0-3]):[0-5]\d:00$/.test(adjustedDeparture))) {
      throw new Error("Giờ ra dự kiến không hợp lệ.");
    }
    return { visitCode, reason, adjustedDeparture, slots: slots.map(readSlot) };
  });
  return {
    date: field(root.date, 10), branch: field(root.branch, 5), visits,
    settings: {
      examMinutes: integer(cfg.examMinutes, 1, 180),
      defaultDuration: { min: defaultMin, max: integer(cfg.defaultMax, defaultMin, 180) },
      durations: Object.fromEntries(durations),
    },
  };
}
