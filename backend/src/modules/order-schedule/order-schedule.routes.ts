import { Router } from "express";
import multer from "multer";
import { parseBhytXml } from "../xml/bhytXmlParser.js";
import ExcelJS from "exceljs";
import { requireBranch } from "../../config/branch-context.js";
import { db } from "../../config/database.js";
import {
  createAutomaticSchedule, createSchedule, minuteLabel, type Duration, type Order, type ScheduledVisit,
  type Settings, type Shift, type Visit,
} from "./order-schedule.js";

import { checkDraftSchedule } from "./order-schedule-check.js";
import { readScheduleXml, writeScheduleXml } from "./order-schedule-xml.js";
import { automaticSettings } from "./order-schedule-presets.js";

type Draft = {
  generatedAt: string;
  source?: "his";
  sourceServices?: { code: string; name: string }[];
  settings: Settings;
  visits: ScheduledVisit[];
  mode?: "auto" | "manual";
  manualSettings?: Settings;
};

function scheduledDateTime(date: string, minute: number): string {
  const [year, month, day] = date.split("-");
  return `${day}/${month}/${year} ${minuteLabel(minute)}`;
}

function sourceDateTime(value: string | null, fallbackDate: string, fallbackMinute: number): string {
  const raw = value?.trim() ?? "";
  const compact = raw.match(/^(\d{4})(\d{2})(\d{2})(\d{2})(\d{2})(?:\d{2})?$/);
  if (compact) return `${compact[3]}/${compact[2]}/${compact[1]} ${compact[4]}:${compact[5]}`;
  const iso = raw.match(/^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2})(?::\d{2})?/);
  if (iso) return `${iso[3]}/${iso[2]}/${iso[1]} ${iso[4]}:${iso[5]}`;
  const local = raw.match(/^(\d{2})\/(\d{2})\/(\d{4})\s+(\d{2}):(\d{2})/);
  if (local) return `${local[1]}/${local[2]}/${local[3]} ${local[4]}:${local[5]}`;
  return scheduledDateTime(fallbackDate, fallbackMinute);
}

function isDuration(value: unknown): value is Duration {
  if (typeof value !== "object" || value === null) return false;
  const { min, max } = value as Duration;
  return Number.isInteger(min) && Number.isInteger(max) && min >= 1 && max >= min && max <= 180;
}

function isSettings(value: unknown): value is Settings {
  if (typeof value !== "object" || value === null) return false;
  const { examMinutes, defaultDuration, durations } = value as Settings;
  return Number.isInteger(examMinutes) && examMinutes >= 1 && examMinutes <= 180
    && isDuration(defaultDuration) && !!durations && typeof durations === "object"
    && !Array.isArray(durations) && Object.keys(durations).length <= 1000
    && Object.entries(durations).every(([code, range]) => /^[\w.-]{1,64}$/.test(code) && isDuration(range));
}

const router = Router();

const eligibleVisits = `branch_id = $1::text AND ngay_ttoan >= $2::date AND ngay_ttoan < $2::date + 1
  AND ngay_vao::date = ngay_ra::date
  AND btrim(ma_loai_kcb::text) IN ('1', '2', '01', '02')`;

router.use("/:date", (req, res, next) => {
  const value = req.params.date;
  const date = new Date(value + "T00:00:00Z");
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value) || !Number.isFinite(date.getTime())
    || date.toISOString().slice(0, 10) !== value || value.slice(0, 4) === "0000") {
    res.status(400).json({ message: "Ngày thanh toán không hợp lệ." });
    return;
  }
  res.locals.paymentDate = value;
  next();
});

const hisUpload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 50 * 1024 * 1024 } }).single("file");

function readHisSchedule(xml: string, branch: string, date: string): { visits: Visit[]; orders: Order[] } {
  const parsed = parseBhytXml(xml, new Set(["XML1", "XML2", "XML3"]));
  if (String(parsed.facilityCode ?? "").trim() !== branch) {
    throw new Error("Mã cơ sở trong XML HIS không khớp chi nhánh đang đăng nhập.");
  }

  const visits: Visit[] = [];
  const orders: Order[] = [];
  const seen = new Set<string>();
  const day = date.replaceAll("-", "");
  const clock = (raw: string) => /^\d{8}(?:[01]\d|2[0-3])[0-5]\d(?:[0-5]\d)?$/.test(raw)
    ? `${raw.slice(8, 10)}:${raw.slice(10, 12)}:${raw.slice(12, 14) || "00"}` : "";
  const str = (value: unknown) => String(value ?? "").trim();

  for (const item of parsed.cases) {
    const summary = item.files.find(({ type }) => type === "XML1")?.data?.TONG_HOP;
    if (str(summary?.NGAY_TTOAN).slice(0, 8) !== day) continue;
    if (!/^(?:0?[12])$/.test(str(summary?.MA_LOAI_KCB))) continue;
    const visitCode = str(item.maLk);
    const arrival = clock(str(item.ngayVao));
    const departure = clock(str(item.ngayRa));
    const workDay = str(item.ngayVao).slice(0, 8);
    if (!visitCode || seen.has(visitCode) || !arrival || !departure || arrival >= departure
      || str(item.ngayRa).slice(0, 8) !== workDay) {
      throw new Error(`Hồ sơ thứ ${item.index} thiếu mã lượt hợp lệ, trùng mã hoặc có giờ vào–ra không hợp lệ trong cùng ngày.`);
    }
    const workDate = `${workDay.slice(0, 4)}-${workDay.slice(4, 6)}-${workDay.slice(6, 8)}`;
    const parsedDay = new Date(workDate + "T00:00:00Z");
    if (!Number.isFinite(parsedDay.getTime()) || parsedDay.toISOString().slice(0, 10) !== workDate) {
      throw new Error(`Ngày khám không hợp lệ ở hồ sơ thứ ${item.index}.`);
    }
    seen.add(visitCode);
    visits.push({ id: visitCode, visitCode, patientCode: str(item.maBn) || null, name: str(item.hoTen) || null,
      arrival, departure, workDate });
    for (const file of item.files) {
      const drug = file.type === "XML2";
      if (!drug && file.type !== "XML3") continue;
      const tag = drug ? "CHI_TIET_THUOC" : "CHI_TIET_DVKT";
      const source = (drug ? file.data?.CHITIEU_CHITIET_THUOC : file.data?.CHITIEU_CHITIET_DVKT_VTYT)
        ?.[`DSACH_${tag}`]?.[tag];
      const rows = Array.isArray(source) ? source : source ? [source] : [];
      for (const row of rows) {
        const code = str(drug ? row.MA_THUOC : row.MA_DICH_VU);
        if (!code) continue;
        orders.push({
          visitId: visitCode, kind: drug ? "drug" : str(row.MA_NHOM) === "13" ? "exam" : "service",
          code, name: str(drug ? row.TEN_THUOC : row.TEN_DICH_VU) || code,
          doctor: str(row.MA_BAC_SI), performer: str(row.NGUOI_THUC_HIEN), machine: str(row.MA_MAY),
          originalOrder: str(row.NGAY_YL) || null, originalStart: str(row.NGAY_TH_YL) || null,
          originalResult: str(row.NGAY_KQ) || null,
        });
      }
    }
  }
  if (!visits.length) throw new Error("XML HIS không có lượt khám phù hợp với ngày thanh toán đã chọn.");
  visits.sort((a, b) => a.arrival.localeCompare(b.arrival) || a.departure.localeCompare(b.departure));
  return { visits, orders };
}

router.post("/:date/his", (req, res, next) => {
  hisUpload(req, res, (error) => {
    if (error || !req.file) {
      res.status(error?.code === "LIMIT_FILE_SIZE" ? 413 : 400).json({
        message: error?.code === "LIMIT_FILE_SIZE" ? "File XML HIS vượt 50 MiB." : "Không đọc được file XML HIS.",
      });
      return;
    }
    next();
  });
});

router.post(["/:date", "/:date/his"], async (req, res) => {
  const fromHis = Boolean(req.file);
  const auto = fromHis || req.body?.mode === "auto";
  let suppliedAutoSettings = req.body?.settings;
  if (fromHis && suppliedAutoSettings !== undefined) {
    try {
      suppliedAutoSettings = JSON.parse(suppliedAutoSettings);
    } catch {
      res.status(400).json({ message: "Không đọc được thời lượng tùy chỉnh." });
      return;
    }
  }
  if (auto && suppliedAutoSettings !== undefined && !isSettings(suppliedAutoSettings)) {
    res.status(400).json({ message: "Kiểm tra mã dịch vụ và thời lượng từ 1 đến 180 phút." });
    return;
  }
  const settings = auto ? (suppliedAutoSettings ?? automaticSettings()) : req.body;
  if (!isSettings(settings)) {
    res.status(400).json({ message: "Kiểm tra mã dịch vụ và thời lượng từ 1 đến 180 phút." });
    return;
  }

  const branchId = requireBranch();
  const date = res.locals.paymentDate as string;
  let source: ReturnType<typeof readHisSchedule> | undefined;
  if (fromHis) {
    try {
      source = readHisSchedule(req.file!.buffer.toString("utf8"), branchId, date);
    } catch (error) {
      res.status(422).json({ message: (error as Error).message });
      return;
    }
  }
  const client = await db.connect();
  try {
    await client.query("BEGIN ISOLATION LEVEL REPEATABLE READ");
    const visits = source ? { rows: source.visits } : await client.query<Visit>(
      `SELECT id::text, ma_lk AS "visitCode", ma_bn AS "patientCode", ho_ten AS name,
              to_char(ngay_vao, 'HH24:MI:SS') AS arrival, to_char(ngay_ra, 'HH24:MI:SS') AS departure,
              to_char(ngay_vao, 'YYYY-MM-DD') AS "workDate"
         FROM core.medical_cases
        WHERE ${eligibleVisits}
        ORDER BY ngay_vao, ngay_ra, ma_lk, id`,
      [branchId, date],
    );
    const orders = source ? { rows: source.orders } : await client.query<Order>(
      `SELECT medical_case_id::text AS "visitId",
              CASE WHEN source_type = 'XML2' THEN 'drug'
                   WHEN raw_data->>'MA_NHOM' = '13' THEN 'exam' ELSE 'service' END AS kind,
              btrim(item_code) AS code, COALESCE(item_name, item_code) AS name,
              btrim(COALESCE(doctor_code, '')) AS doctor,
              btrim(COALESCE(performer_code, '')) AS performer,
              btrim(COALESCE(raw_data->>'MA_MAY', '')) AS machine,
              NULLIF(raw_data->>'NGAY_YL', '') AS "originalOrder",
              NULLIF(raw_data->>'NGAY_TH_YL', '') AS "originalStart",
              NULLIF(raw_data->>'NGAY_KQ', '') AS "originalResult"
         FROM core.medical_events
        WHERE branch_id = $1 AND medical_case_id = ANY($2::uuid[])
          AND source_type IN ('XML2', 'XML3') AND NULLIF(btrim(item_code), '') IS NOT NULL
        ORDER BY start_time NULLS LAST, id`,
      [branchId, visits.rows.map((visit) => visit.id)],
    );
    const shifts = await client.query<Shift & { workDate: string }>(
      `SELECT s.staff_id::text AS "staffId",
              array_remove(ARRAY[NULLIF(btrim(ms.license_number), ''),
                                 NULLIF(btrim(ms.social_insurance_code), '')], NULL) AS codes,
              to_char(s.work_date, 'YYYY-MM-DD') AS "workDate",
              to_char(s.start_time, 'HH24:MI') AS start, to_char(s.end_time, 'HH24:MI') AS end
         FROM catalog.medical_staff_schedules s
         JOIN catalog.medical_staff ms ON ms.id = s.staff_id AND ms.branch_id = s.branch_id
        WHERE s.branch_id = $1 AND s.work_date = ANY($2::date[])
          AND s.status = 'ACTIVE' AND ms.active = TRUE
        ORDER BY s.staff_id, s.start_time`,
      [branchId, [...new Set(visits.rows.map((visit) => visit.workDate))]],
    );

    const scheduled: Draft["visits"] = [];
    for (const day of new Set(visits.rows.map((visit) => visit.workDate))) {
      const schedule = auto ? createAutomaticSchedule : createSchedule;
      const dayShifts = shifts.rows.filter((shift) => shift.workDate === day);
      const dayPlan: Draft["visits"] = schedule(
        visits.rows.filter((visit) => visit.workDate === day), orders.rows, dayShifts, settings,
      );
      if (auto && (req.body?.suggestDeparture === true || (fromHis && req.body?.suggestDeparture === "true"))) {
        const originalVisits = new Map(visits.rows.map((visit) => [visit.id, visit]));
        const reserved = dayPlan.filter(({ reason }) => !reason);
        for (const [index, visit] of dayPlan.entries()) {
          const original = originalVisits.get(visit.id);
          if (!visit.reason || !original || visit.reason.startsWith("Chưa ghép được bác sĩ chỉ định")) continue;
          const visitOrders = orders.rows.filter(({ visitId }) => visitId === visit.id);
          const departure = Number(visit.departure.slice(0, 2)) * 60 + Number(visit.departure.slice(3, 5));
          for (let minute = departure + 1; minute <= 19 * 60; minute++) {
            const proposedDeparture = minuteLabel(minute) + ":00";
            const [candidate] = createSchedule(
              [{ ...original, departure: proposedDeparture }], visitOrders, dayShifts, settings,
              (min) => min, reserved, undefined, false,
            );
            if (candidate.reason) continue;
            if (checkDraftSchedule([...reserved, candidate]).issues.some(({ id }) => id === visit.id)) continue;
            dayPlan[index] = { ...candidate, originalDeparture: original.departure };
            reserved.push(candidate);
            break;
          }
        }
      }
      scheduled.push(...dayPlan);
    }
    const draft: Draft = {
      generatedAt: new Date().toISOString(), settings, visits: scheduled, mode: auto ? "auto" : "manual", source: fromHis ? "his" : undefined,
    };
    if (source) {
      draft.sourceServices = [...new Map(source.orders.filter(({ kind }) => kind === "service")
        .map(({ code, name }) => [code, { code, name }])).values()]
        .sort((a, b) => a.name.localeCompare(b.name, "vi"));
    }
    if (auto) {
      const existing = await client.query<{ draft: Draft }>(
        "SELECT draft FROM core.order_schedule_drafts WHERE branch_id = $1 AND payment_date = $2",
        [branchId, date],
      );
      const previous = existing.rows[0]?.draft;
      draft.manualSettings = isSettings(suppliedAutoSettings)
        ? suppliedAutoSettings
        : previous?.mode === "auto" ? previous.manualSettings : previous?.settings;
    }
    await client.query(
      `INSERT INTO core.order_schedule_drafts (branch_id, payment_date, draft)
       VALUES ($1, $2, $3)
       ON CONFLICT (branch_id, payment_date) DO UPDATE SET draft = EXCLUDED.draft`,
      [branchId, date, draft],
    );
    await client.query("COMMIT");
    res.json(draft);
  } catch (error) {
    await client.query("ROLLBACK");
    if ((error as { code?: string }).code === "40001") {
      res.status(409).json({ message: "Lịch vừa được cập nhật. Vui lòng tải lại trước khi xếp tiếp." });
      return;
    }
    console.error("Order schedule:", (error as { code?: string }).code);
    res.status(500).json({ message: "Không tạo được lịch dự kiến." });
  } finally {
    client.release();
  }
});

async function getDraft(branchId: string, date: string) {
  const result = await db.query<{ draft: Draft }>(
    "SELECT draft FROM core.order_schedule_drafts WHERE branch_id = $1 AND payment_date = $2",
    [branchId, date],
  );
  return result.rows[0]?.draft ?? null;
}

router.get("/:date", async (_req, res) => {
  res.json(await getDraft(requireBranch(), res.locals.paymentDate));
});

router.get("/:date/services", async (_req, res) => {
  try {
    const branchId = requireBranch();
    const visits = await db.query<{ id: string }>(
      `SELECT id FROM core.medical_cases WHERE ${eligibleVisits}`,
      [branchId, res.locals.paymentDate],
    );
    if (!visits.rows.length) {
      res.json([]);
      return;
    }

    const result = await db.query<{ code: string; name: string | null }>(
      `SELECT btrim(item_code) AS code, MIN(NULLIF(btrim(item_name), '')) AS name
         FROM core.medical_events
        WHERE branch_id = $1 AND medical_case_id = ANY($2::uuid[])
          AND source_type = 'XML3'
          AND raw_data->>'MA_NHOM' IS DISTINCT FROM '13'
          AND btrim(item_code) ~ '^[A-Za-z0-9_.-]{1,64}$'
        GROUP BY btrim(item_code)
        ORDER BY name NULLS LAST, code`,
      [branchId, visits.rows.map(({ id }) => id)],
    );
    res.json(result.rows);
  } catch (error) {
    const code = (error as { code?: string }).code;
    console.error("Order schedule services:", error);
    res.status(500).json({
      message: "Không tải được danh sách dịch vụ XML3.",
      code: code && /^[A-Z0-9]{5}$/.test(code) ? code : undefined,
    });
  }
});

router.get("/:date/xml", async (req, res) => {
  const date = res.locals.paymentDate as string;
  const branch = requireBranch();
  const draft = await getDraft(branch, date);
  if (!draft) {
    res.status(404).json({ message: "Chưa có lịch dự kiến để xuất." });
    return;
  }
  if (req.query.version !== draft.generatedAt) {
    res.status(409).json({ message: "Lịch đã thay đổi. Vui lòng tải lại trang trước khi xuất." });
    return;
  }
  res.attachment(`lich-du-kien-${date}.xml`).type("application/xml").send(writeScheduleXml({
    date, branch, settings: draft.settings, visits: draft.visits,
  }));
});

router.post(["/:date/xml", "/:date/xml/preview"], async (req, res) => {
  let transfer;
  try {
    transfer = readScheduleXml(req.body?.xml);
  } catch (error) {
    res.status(400).json({ message: (error as Error).message });
    return;
  }

  const branch = requireBranch();
  const date = res.locals.paymentDate as string;
  if (transfer.branch !== branch || transfer.date !== date) {
    res.status(400).json({ message: "Chi nhánh hoặc ngày thanh toán trong XML không khớp với màn hình hiện tại." });
    return;
  }
  const preview = req.path.endsWith("/preview");
  const version = req.body?.version;
  if (!preview && version !== null && (typeof version !== "string" || version.length > 40)) {
    res.status(400).json({ message: "Phiên bản lịch hiện tại không hợp lệ." });
    return;
  }

  const source = await db.query<Visit>(
    `SELECT id::text, ma_lk AS "visitCode", ma_bn AS "patientCode", ho_ten AS name,
            to_char(ngay_vao, 'HH24:MI:SS') AS arrival, to_char(ngay_ra, 'HH24:MI:SS') AS departure,
            to_char(ngay_vao, 'YYYY-MM-DD') AS "workDate"
       FROM core.medical_cases
      WHERE ${eligibleVisits} AND ma_lk = ANY($3::text[])`,
    [branch, date, transfer.visits.map(({ visitCode }) => visitCode)],
  );
  const visitsByCode = new Map(source.rows.map((visit) => [visit.visitCode, visit]));
  const scheduled: ScheduledVisit[] = [];
  for (const { visitCode, reason, slots, adjustedDeparture } of transfer.visits) {
    const visit = visitsByCode.get(visitCode);
    if (!visit) {
      res.status(422).json({ message: "Có mã lượt trong XML chưa tồn tại trong hồ sơ ngoại trú của ngày đã chọn." });
      return;
    }
    if (adjustedDeparture && (adjustedDeparture <= visit.departure || adjustedDeparture > "19:00:00")) {
      res.status(422).json({ message: "Giờ ra dự kiến phải sau giờ ra gốc và không quá 19:00." });
      return;
    }
    const departure = adjustedDeparture ?? visit.departure;
    if (slots.some(({ start, end }) =>
      minuteLabel(start) + ":00" < visit.arrival || minuteLabel(end) + ":00" > departure,
    )) {
      res.status(422).json({ message: "Có lịch vượt giờ vào–ra hiện tại của hồ sơ. Vui lòng đối chiếu lại XML dự kiến." });
      return;
    }
    scheduled.push({ ...visit, departure, originalDeparture: adjustedDeparture ? visit.departure : undefined, slots, reason });
  }

  const current = await getDraft(branch, date);
  if (preview) {
    res.json({ version: current?.generatedAt ?? null, visits: scheduled.length });
    return;
  }
  if ((current?.generatedAt ?? null) !== version) {
    res.status(409).json({ message: "Lịch đã thay đổi. Vui lòng tải lại trang trước khi nhập." });
    return;
  }
  const draft: Draft = {
    generatedAt: new Date().toISOString(),
    settings: transfer.settings,
    visits: scheduled,
    mode: "auto",
    manualSettings: current?.mode === "auto" ? current.manualSettings : current?.settings,
  };
  const saved = await db.query(
    `INSERT INTO core.order_schedule_drafts (branch_id, payment_date, draft)
     VALUES ($1, $2, $3)
     ON CONFLICT (branch_id, payment_date) DO UPDATE SET draft = EXCLUDED.draft
     WHERE core.order_schedule_drafts.draft->>'generatedAt' = $4::text
     RETURNING payment_date`,
    [branch, date, draft, version],
  );
  if (!saved.rowCount) {
    res.status(409).json({ message: "Lịch đã thay đổi. Vui lòng tải lại trang trước khi nhập." });
    return;
  }
  res.json(draft);
});

router.get("/:date/check", async (_req, res) => {
  const draft = await getDraft(requireBranch(), res.locals.paymentDate);
  if (!draft) {
    res.status(404).json({ message: "Ngày này chưa có lịch dự kiến để kiểm tra." });
    return;
  }
  res.json(checkDraftSchedule(draft.visits));
});

router.get("/:date/excel", async (req, res) => {
  const date = res.locals.paymentDate as string;
  const draft = await getDraft(requireBranch(), date);
  if (!draft) {
    res.status(404).json({ message: "Chưa có lịch dự kiến để xuất." });
    return;
  }

  if (req.query.version !== draft.generatedAt) {
    res.status(409).json({ message: "Lịch đã thay đổi. Vui lòng tải lại trang trước khi xuất." });
    return;
  }

  const book = new ExcelJS.Workbook();
  const sheet = book.addWorksheet("DanhSach");
  sheet.addRow([
    "MA_LK", "MA_BN", "HO_TEN", "MA_BACSI_CD", "STT_ORDER", "NGAY_YLENH", "MA_BACSI",
    "MA_DICH_VU", "NOIDUNG", "START_TIME", "END_TIME", "NGAY_VAO", "NGAY_RA",
  ]);
  sheet.getRow(1).font = { bold: true };
  sheet.autoFilter = { from: "A1", to: "M1" };
  sheet.views = [{ state: "frozen", ySplit: 1 }];
  [38, 16, 28, 22, 12, 20, 22, 20, 48, 20, 20, 20, 20].forEach((width, index) => {
    sheet.getColumn(index + 1).width = width;
  });
  for (const visit of draft.visits) {
    const common = (slot: ScheduledVisit["slots"][number], order: number, staff: string, start: number, end: number) => ([
      visit.visitCode,
      visit.patientCode ?? "",
      visit.name ?? "",
      slot.doctor || slot.staff,
      order,
      sourceDateTime(slot.originalOrder, visit.workDate, start),
      staff,
      slot.code,
      slot.name,
      scheduledDateTime(visit.workDate, start),
      scheduledDateTime(visit.workDate, end),
      scheduledDateTime(visit.workDate, Number(visit.arrival.slice(0, 2)) * 60 + Number(visit.arrival.slice(3, 5))),
      scheduledDateTime(visit.workDate, Number(visit.departure.slice(0, 2)) * 60 + Number(visit.departure.slice(3, 5))),
    ]);

    for (const slot of visit.slots.filter(({ kind }) => kind !== "indication")) {
      if (slot.kind === "exam") {
        sheet.addRow(common(slot, 1, slot.staff, slot.start, slot.start));
      } else if (slot.kind === "service") {
        // Match the iCheck layout: one row for the order and one for its execution.
        sheet.addRow(common(slot, 2, slot.doctor || slot.staff, slot.start, slot.start));
        sheet.addRow(common(slot, 3, slot.staff, slot.start, slot.end));
        if (slot.code === "21.0014.1778") {
          // The ECG read is recorded as a point when the 15-minute performance ends.
          sheet.addRow(common(slot, 3, slot.doctor || slot.staff, slot.end, slot.end));
        }
      } else {
        sheet.addRow(common(slot, 4, slot.staff, slot.start, slot.end));
      }
    }
  }
  const buffer = await book.xlsx.writeBuffer();
  res.attachment(`lich-du-kien-${date}.xlsx`).send(Buffer.from(buffer));
});

export default router;
