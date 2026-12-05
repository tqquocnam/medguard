import { XMLParser } from "fast-xml-parser";

const parser = new XMLParser({
  ignoreAttributes: false,
  trimValues: true,
  parseTagValue: false,
  parseAttributeValue: false,
});

function toArray<T>(value?: T | T[]): T[] {
  if (!value) return [];
  return Array.isArray(value) ? value : [value];
}

export function parseBhytXml(xmlText: string, types?: ReadonlySet<string>) {
  if (types && /<!\s*(DOCTYPE|ENTITY)\b/i.test(xmlText)) throw new Error("XML HIS không hợp lệ.");
  const outer = parser.parse(xmlText);

  const root = outer?.GIAMDINHHS;

  if (!root && outer?.MedGuardSchedule) {
    throw new Error("Đây là XML lịch dự kiến MedGuard. Mở Sắp xếp y lệnh → Nhập XML dự kiến.");
  }

  if (!root) {
    throw new Error("Không tìm thấy GIAMDINHHS");
  }

  const thongTinHoSo = root.THONGTINHOSO;

  const hoSoList = toArray(
    thongTinHoSo?.DANHSACHHOSO?.HOSO
  );

  const cases = hoSoList.map(
    (hoso: any, index: number) => {
      const fileList = toArray(hoso.FILEHOSO);

      const files = fileList.filter((file: any) => !types || types.has(String(file.LOAIHOSO))).map((file: any) => {
        const type = String(file.LOAIHOSO || "");

        const base64 = String(
          file.NOIDUNGFILE || ""
        );

        const decodedXml = Buffer
          .from(base64, "base64")
          .toString("utf8");

        if (types && /<!\s*(DOCTYPE|ENTITY)\b/i.test(decodedXml)) throw new Error("XML HIS có dữ liệu nhúng không hợp lệ.");
        const decodedData =
          parser.parse(decodedXml);

        return {
          type,
          rawXml: decodedXml,
          data: decodedData,
        };
      });

      const xml1 = files.find(
        (item: any) =>
          item.type === "XML1"
      );

      const tongHop =
        xml1?.data?.TONG_HOP;

      return {
        index: index + 1,

        maLk:
          tongHop?.MA_LK,

        maBn:
          tongHop?.MA_BN,

        hoTen:
          tongHop?.HO_TEN,

        ngayVao:
          tongHop?.NGAY_VAO,

        ngayRa:
          tongHop?.NGAY_RA,

        tongChi:
          tongHop?.T_TONGCHI_BV,

        xmlTypes:
          files.map(
            (item: any) => item.type
          ),

        files,
      };
    }
  );

  return {
    facilityCode:
      root.THONGTINDONVI?.MACSKCB,

    createdDate:
      thongTinHoSo?.NGAYLAP,

    declaredTotal:
      Number(
        thongTinHoSo?.SOLUONGHOSO || 0
      ),

    actualTotal:
      cases.length,

    cases,
  };
}