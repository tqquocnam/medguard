import { useEffect, useRef, useState } from "react";
import {
  Alert, Button, Card, Checkbox, DatePicker, Form, InputNumber, Modal, Popconfirm, Space, Table, Tag, Timeline,
} from "antd";
import { DownloadOutlined, UploadOutlined } from "@ant-design/icons";
import { useSearchParams } from "react-router-dom";
import dayjs from "dayjs";
import apiClient from "../api/apiClient";

type Range = { min: number; max: number };
type Settings = { examMinutes: number; defaultDuration: Range; durations: Record<string, Range> };
type FormValues = Omit<Settings, "durations"> & { entries: (Range & { code: string })[] };
type Slot = {
  kind: "exam" | "indication" | "service" | "drug";
  code: string;
  name: string;
  staff: string;
  machine: string;
  start: number;
  end: number;
  originalOrder: string | null;
  originalStart: string | null;
  originalResult: string | null;
};
type Visit = {
  id: string;
  visitCode: string;
  patientCode: string | null;
  name: string | null;
  workDate: string;
  arrival: string;
  departure: string;
  slots: Slot[];
  reason?: string;
  originalDeparture?: string;
};
type Service = { code: string; name: string | null };
type Draft = {
  generatedAt: string;
  source?: "his";
  sourceServices?: Service[];
  visits: Visit[];
  settings: Settings;
  mode?: "auto" | "manual";
  manualSettings?: Settings;
};

const labels = {
  exam: "Công khám",
  indication: "Chỉ định",
  service: "Thực hiện – kết quả",
  drug: "Kê thuốc",
};
const initial: FormValues = {
  examMinutes: 5,
  defaultDuration: { min: 5, max: 10 },
  entries: [{ code: "18.0015.0001", min: 2, max: 6 }],
};
const time = (minute: number) =>
  [Math.floor(minute / 60), minute % 60].map((part) => String(part).padStart(2, "0")).join(":");
const originalTime = (value: string | null) => value && /^\d{12,14}$/.test(value)
  ? `${value.slice(6, 8)}/${value.slice(4, 6)}/${value.slice(0, 4)} ${value.slice(8, 10)}:${value.slice(10, 12)}${value.length === 14 ? ":" + value.slice(12) : ""}`
  : value;

function ScheduleDay({ date }: { date: string }) {
  const importInput = useRef<HTMLInputElement>(null);
  const hisFile = useRef<File | null>(null);
  const pendingCustom = useRef<Settings | undefined>(undefined);
  const [form] = Form.useForm<FormValues>();
  const [services, setServices] = useState<Service[]>([]);
  const [serviceError, setServiceError] = useState("");
  const [serviceStatus, setServiceStatus] = useState<"loading" | "ready" | "error">("loading");
  const [draft, setDraft] = useState<Draft | null>(null);
  const [selected, setSelected] = useState<Visit | null>(null);
  const [suggestDeparture, setSuggestDeparture] = useState(true);
  const [loading, setLoading] = useState(true);
  const [exporting, setExporting] = useState(false);
  const [error, setError] = useState("");
  const [loadAttempt, setLoadAttempt] = useState(0);

  useEffect(() => {
    const controller = new AbortController();
    const url = `/order-schedule/${date}`;
    const options = { signal: controller.signal, timeout: 12000 };
    void Promise.allSettled([
      apiClient.get<Draft | null>(url, options),
      apiClient.get<Service[]>(`${url}/services`, options),
    ]).then(([draftResponse, serviceResponse]) => {
      if (controller.signal.aborted) return;

      const savedDraft = draftResponse.status === "fulfilled" ? draftResponse.value.data : null;
      if (draftResponse.status === "rejected") setError("Không tải được lịch dự kiến.");
      setDraft(savedDraft);

      const saved = savedDraft?.mode === "auto" ? savedDraft.manualSettings : savedDraft?.settings;
      const defaultDuration = saved?.defaultDuration ?? initial.defaultDuration;
      const savedEntries = saved
        ? Object.entries(saved.durations).map(([code, range]) => ({ code, ...range }))
        : initial.entries;
      const ranges = new Map(savedEntries.map(({ code, min, max }) => [code, { min, max }]));
      const xmlServices = savedDraft?.sourceServices ?? (serviceResponse.status === "fulfilled" && Array.isArray(serviceResponse.value.data)
        ? serviceResponse.value.data
        : null);
      setServices(xmlServices ?? []);
      setServiceStatus(xmlServices ? "ready" : "error");
      if (!xmlServices) {
        const status = serviceResponse.status === "rejected" ? serviceResponse.reason?.response?.status : undefined;
        const code = serviceResponse.status === "rejected" ? serviceResponse.reason?.response?.data?.code : undefined;
        setServiceError(status === 404
          ? "Backend chưa có API dịch vụ XML3. Kiểm tra nhánh và khởi động lại backend."
          : `Không tải được dịch vụ XML3${code ? ` (PostgreSQL ${code})` : status ? ` (HTTP ${status})` : ""}.`);
      }

      form.setFieldsValue({
        examMinutes: saved?.examMinutes ?? initial.examMinutes,
        defaultDuration,
        entries: xmlServices?.map(({ code }) => ({ code, ...(ranges.get(code) ?? defaultDuration) })) ?? savedEntries,
      });
    }).catch(() => {
      if (controller.signal.aborted) return;
      setServiceStatus("error");
      setError("Phản hồi lịch dự kiến không hợp lệ.");
    }).finally(() => {
      if (!controller.signal.aborted) setLoading(false);
    });
    return () => controller.abort();
  }, [date, form, loadAttempt]);

  function retryLoad() {
    setError("");
    setLoading(true);
    setServiceStatus("loading");
    setLoadAttempt((value) => value + 1);
  }

  function settingsFromForm(values: FormValues): Settings | null {
    const entries = values.entries ?? [];
    const durations = Object.fromEntries(entries.map(({ code, min, max }) => [code.trim(), { min, max }]));
    if (Object.keys(durations).length !== entries.length || values.defaultDuration.min > values.defaultDuration.max
      || entries.some(({ min, max }) => min > max)) {
      setError("Mỗi mã dịch vụ chỉ nhập một lần. Số phút tối đa phải từ mức tối thiểu trở lên.");
      return null;
    }

    return { examMinutes: values.examMinutes, defaultDuration: values.defaultDuration, durations };
  }

  async function generate(values: FormValues) {
    const settings = settingsFromForm(values);
    if (!settings) return;
    if (draft?.source === "his") {
      if (hisFile.current) await importSchedule(hisFile.current, settings);
      else {
        pendingCustom.current = settings;
        importInput.current?.click();
      }
      return;
    }
    await saveSchedule(settings);
  }

  async function generateAutomatic() {
    pendingCustom.current = undefined;
    if (draft?.source === "his") {
      if (hisFile.current) await importSchedule(hisFile.current);
      else importInput.current?.click();
      return;
    }
    await saveSchedule({ mode: "auto", suggestDeparture });
  }

  async function saveSchedule(settings: Settings | { mode: "auto"; settings?: Settings; suggestDeparture?: boolean }) {
    setLoading(true);
    setError("");
    try {
      const { data } = await apiClient.post<Draft>(`/order-schedule/${date}`, settings);
      setDraft(data);
    } catch (failure) {
      const detail = failure as { response?: { data?: { message?: string } } };
      setError(detail.response?.data?.message || "Không tạo được lịch dự kiến.");
    } finally {
      setLoading(false);
    }
  }

  async function exportSchedule(format: "excel" | "xml") {
    if (!draft) return;
    setExporting(true);
    setError("");
    try {
      const { data } = await apiClient.get<Blob>(`/order-schedule/${date}/${format}`, { responseType: "blob", params: { version: draft.generatedAt } });
      const url = URL.createObjectURL(data);
      const link = document.createElement("a");
      link.href = url;
      link.download = `lich-du-kien-${date}.${format === "excel" ? "xlsx" : "xml"}`;
      link.click();
      window.setTimeout(() => URL.revokeObjectURL(url), 1000);
    } catch (failure) {
      const status = (failure as { response?: { status?: number } }).response?.status;
      setError(status === 409 ? "Lịch đã thay đổi. Vui lòng tải lại trang trước khi xuất." : "Không tải được file lịch dự kiến.");
    } finally {
      setExporting(false);
    }
  }

  async function importSchedule(file: File, custom?: Settings) {
    setError("");
    let header: string;
    try {
      header = await file.slice(0, 4096).text();
    } catch {
      setError("Không đọc được file XML đã chọn.");
      return;
    }
    const fromHis = /<GIAMDINHHS(?:\s|>)/i.test(header);
    if (custom && !fromHis) {
      setError("Chọn lại XML hồ sơ HIS để áp dụng thời lượng tùy chỉnh.");
      return;
    }
    if (file.size > (fromHis ? 50 * 1024 * 1024 : 12_000_000)) {
      setError(fromHis ? "File XML HIS vượt 50 MiB." : "File XML lịch dự kiến vượt 12 MB.");
      return;
    }

    setLoading(true);
    try {
      const url = `/order-schedule/${date}`;
      const payload = new FormData();
      if (fromHis) {
        payload.append("file", file);
        payload.append("suggestDeparture", String(suggestDeparture));
        if (custom) payload.append("settings", JSON.stringify(custom));
      }
      const { data } = fromHis
        ? await apiClient.post<Draft>(`${url}/his`, payload, { timeout: 180_000 })
        : await apiClient.post<Draft>(`${url}/xml`, { xml: await file.text(), version: draft?.generatedAt ?? null });
      hisFile.current = fromHis ? file : null;
      if (data.sourceServices) {
        const settings = data.manualSettings ?? data.settings;
        setServices(data.sourceServices);
        setServiceStatus("ready");
        setServiceError("");
        form.setFieldsValue({
          examMinutes: settings.examMinutes,
          defaultDuration: settings.defaultDuration,
          entries: data.sourceServices.map(({ code }) => ({ code, ...(settings.durations[code] ?? settings.defaultDuration) })),
        });
      }
      setDraft(data);
      setSelected(null);
    } catch (failure) {
      const detail = failure as { response?: { data?: { message?: string } } };
      setError(detail.response?.data?.message || "Không nhập được XML lịch dự kiến.");
    } finally {
      setLoading(false);
    }
  }

  const visits = draft?.visits ?? [];
  const scheduledCount = visits.filter((visit) => !visit.reason).length;
  const minuteRules = [{ required: true, type: "integer" as const, min: 1, max: 180 }];
  const serviceNames = new Map(services.map(({ code, name }) => [code, name]));
  const entries = Form.useWatch("entries", form) ?? initial.entries;
  return (
    <Space orientation="vertical" size="middle" style={{ width: "100%" }}>
      {error && <Alert type="error" showIcon title={error} />}
      {serviceStatus === "error" && (
        <Alert
          type="warning"
          showIcon
          title={serviceError || "Không tải được dịch vụ XML3 từ backend."}
          description="Anh vẫn có thể thử xếp tự động. Backend sẽ đọc các y lệnh của ngày đã chọn khi xếp."
          action={<Button size="small" onClick={retryLoad}>Tải lại</Button>}
        />
      )}
      <Card size="small" title="Xếp lịch dự kiến">
        <Space wrap>
          {draft
            ? <Popconfirm title="Xếp lại lịch tự động theo định mức iCheck?" onConfirm={generateAutomatic} okText="Xếp lại" cancelText="Hủy">
                <Button type="primary" loading={loading}>Xếp lại tự động</Button>
              </Popconfirm>
            : <Button type="primary" loading={loading} onClick={generateAutomatic}>Xếp lịch tự động</Button>}
          <Button icon={<DownloadOutlined />} disabled={!draft || loading || exporting} onClick={() => exportSchedule("excel")}>Xuất Excel dự kiến</Button>
          <Button icon={<DownloadOutlined />} disabled={!draft || loading || exporting} onClick={() => exportSchedule("xml")}>Xuất XML dự kiến</Button>
          <input
            ref={importInput}
            type="file"
            accept=".xml,application/xml,text/xml"
            hidden
            onChange={(event) => {
              const file = event.currentTarget.files?.[0];
              event.currentTarget.value = "";
              const custom = pendingCustom.current;
              pendingCustom.current = undefined;
              if (file) void importSchedule(file, custom);
            }}
          />
          {draft
            ? <Popconfirm title="Thay bản lịch dự kiến đã lưu bằng file XML?" onConfirm={() => { pendingCustom.current = undefined; importInput.current?.click(); }} okText="Chọn file" cancelText="Hủy">
                <Button icon={<UploadOutlined />} disabled={loading || exporting}>Nhập XML HIS / lịch dự kiến</Button>
              </Popconfirm>
            : <Button icon={<UploadOutlined />} disabled={loading || exporting} onClick={() => { pendingCustom.current = undefined; importInput.current?.click(); }}>Nhập XML HIS / lịch dự kiến</Button>}
        </Space>
        <div style={{ marginTop: 8, color: "#64748b", fontSize: 12 }}>
          Xếp tự động dùng định mức iCheck. Lịch tùy chỉnh dùng số phút đã nhập; giờ thực hiện và kết quả gốc trong XML được ưu tiên khi có.
        </div>
        <div style={{ marginTop: 12 }}>
          <Checkbox checked={suggestDeparture} disabled={loading} onChange={(event) => setSuggestDeparture(event.target.checked)}>
            Tự điều chỉnh giờ ra dự kiến cho lượt chưa xếp (đến 19:00)
          </Checkbox>
        </div>
        <details style={{ marginTop: 16 }}>
          <summary style={{ cursor: "pointer" }}>Tùy chỉnh thời lượng</summary>
          <Form form={form} layout="vertical" initialValues={initial} onFinish={generate} disabled={loading}>
            <Space wrap align="start">
              <Form.Item name="examMinutes" label="Công khám (phút)" rules={minuteRules}>
                <InputNumber min={1} max={180} />
              </Form.Item>
              <Form.Item name={["defaultDuration", "min"]} label="CLS mặc định, từ (phút)" rules={minuteRules}>
                <InputNumber min={1} max={180} />
              </Form.Item>
              <Form.Item name={["defaultDuration", "max"]} label="CLS mặc định, đến (phút)" rules={minuteRules}>
                <InputNumber min={1} max={180} />
              </Form.Item>
            </Space>
            {serviceStatus === "ready" && services.length === 0 && (
              <Alert type="info" showIcon title="Không có dịch vụ cận lâm sàng trong XML3 của ngày này." />
            )}
            <Form.List name="entries">
              {(fields) => fields.map(({ key, name }) => {
                const code = entries[name]?.code;
                const serviceName = serviceNames.get(code);
                return (
                  <Space key={key} wrap align="center" style={{ display: "flex", rowGap: 0 }}>
                    <Form.Item name={[name, "code"]} hidden rules={[{ required: true }]}>
                      <input type="hidden" />
                    </Form.Item>
                    <span style={{ display: "inline-block", width: "min(380px, 65vw)" }}>
                      {serviceName ? `${code} · ${serviceName}` : code}
                    </span>
                    <Form.Item name={[name, "min"]} label="Từ (phút)" rules={minuteRules}>
                      <InputNumber min={1} max={180} />
                    </Form.Item>
                    <Form.Item name={[name, "max"]} label="Đến (phút)" rules={minuteRules}>
                      <InputNumber min={1} max={180} />
                    </Form.Item>
                  </Space>
                );
              })}
            </Form.List>
            {draft
              ? <Popconfirm title="Xếp lại lịch bằng thời lượng tùy chỉnh?" onConfirm={form.submit} okText="Xếp lại" cancelText="Hủy">
                  <Button loading={loading}>Xếp lịch theo tùy chỉnh</Button>
                </Popconfirm>
              : <Button loading={loading} disabled={serviceStatus !== "ready"} onClick={form.submit}>Xếp lịch theo tùy chỉnh</Button>}
          </Form>
        </details>
      </Card>
      <Card size="small" title={draft ? `Đã xếp ${scheduledCount}/${visits.length} lượt · ${visits.length - scheduledCount} chưa xếp` : "Danh sách lượt khám"}>
        <Table<Visit>
          rowKey="id"
          size="small"
          loading={loading}
          dataSource={visits}
          locale={{ emptyText: draft ? "Không có lượt ngoại trú trong ngày thanh toán này" : "Chưa tạo lịch dự kiến" }}
          pagination={{ defaultPageSize: 25, showSizeChanger: true }}
          scroll={{ x: 760 }}
          columns={[
            { title: "Mã BN", dataIndex: "patientCode" },
            { title: "Họ và tên", dataIndex: "name", render: (value, visit) => <Button type="link" onClick={() => setSelected(visit)}>{value || visit.visitCode}</Button> },
            { title: "Ngày khám", dataIndex: "workDate" },
            { title: "Giờ vào – ra gốc", render: (_, visit) => `${visit.arrival} – ${visit.originalDeparture ?? visit.departure}` },
            { title: "Trạng thái", render: (_, visit) => visit.originalDeparture
              ? <Tag color="green">Đã xếp · Ra dự kiến {visit.departure}</Tag>
              : visit.reason || <Tag color="green">Đã xếp</Tag> },
          ]}
        />
      </Card>
      <Modal open={!!selected} title={`Lịch dự kiến · ${selected?.name || selected?.visitCode || ""}`} footer={null} onCancel={() => setSelected(null)} width={720}>
        {selected?.reason && <Alert type="warning" showIcon title={selected.reason} />}
        {selected && <Timeline items={[
          { content: `${selected.arrival} · Đăng ký khám (giờ gốc)` },
          ...selected.slots.map((slot) => ({
            content: <div>
              <strong>{time(slot.start)}{slot.end !== slot.start && `–${time(slot.end)}`} · {labels[slot.kind]}</strong>
              <div>{slot.name} · {slot.code}</div>
              <div>{slot.staff}{slot.machine && ` · Máy ${slot.machine}`}</div>
              {slot.originalOrder && <div>Y lệnh gốc {originalTime(slot.originalOrder)}</div>}
              {slot.kind === "service" && slot.originalStart && <div>Thực hiện gốc {originalTime(slot.originalStart)}</div>}
              {slot.kind === "service" && slot.originalResult && <div>Kết quả gốc {originalTime(slot.originalResult)}</div>}
            </div>,
          })),
          { content: `${selected.originalDeparture ?? selected.departure} · Kết thúc lượt khám (giờ gốc)` },
          ...(selected.originalDeparture ? [{ content: `${selected.departure} · Kết thúc dự kiến` }] : []),
        ]} />}
      </Modal>
    </Space>
  );
}

export default function OrderSchedule() {
  const [params] = useSearchParams();
  const [date, setDate] = useState(() => {
    const requested = params.get("date");
    if (requested && /^\d{4}-\d{2}-\d{2}$/.test(requested)
      && dayjs(requested).format("YYYY-MM-DD") === requested) return requested;
    return new Intl.DateTimeFormat("sv-SE", {
      timeZone: "Asia/Ho_Chi_Minh", year: "numeric", month: "2-digit", day: "2-digit",
    }).format(new Date());
  });
  return (
    <Space orientation="vertical" size="middle" style={{ width: "100%" }}>
      <h2 style={{ margin: 0 }}>Sắp xếp y lệnh</h2>
      <Space wrap>
        <label htmlFor="order-schedule-date">Ngày thanh toán</label>
        <DatePicker id="order-schedule-date" allowClear={false} format="DD/MM/YYYY" value={dayjs(date)} onChange={(value) => value && setDate(value.format("YYYY-MM-DD"))} />
      </Space>
      <ScheduleDay key={date} date={date} />
    </Space>
  );
}
