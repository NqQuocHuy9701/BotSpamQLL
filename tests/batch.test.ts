import { describe, expect, it } from "vitest";
import * as XLSX from "xlsx";
import {
  buildAnnouncement,
  buildGroupedAnnouncement,
  buildSummary,
  deduplicateBatchRows,
  groupByUsername,
  parseSheet,
  subjectHashtag,
} from "../lib/batch.js";
import type { MappedItem } from "../lib/types.js";

// Builds an in-memory .xlsx buffer from an array-of-arrays (header + rows).
function makeXlsx(aoa: unknown[][]): Buffer {
  const sheet = XLSX.utils.aoa_to_sheet(aoa);
  const book = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(book, sheet, "Sheet1");
  return XLSX.write(book, { type: "buffer", bookType: "xlsx" }) as Buffer;
}

describe("parseSheet", () => {
  it("deduplicates only when every source column matches, including extra columns", () => {
    const first = ["HS A", "TOAN.2025.0001", "T2", "Nguyễn Hải Hà 3", "20:00", "note A"];
    const rows = parseSheet(makeXlsx([
      ["Tên", "Mã lớp", "Ngày học", "QLL", "Lịch học", "Ghi chú"],
      first,
      [...first],
      [...first.slice(0, 5), "note B"],
    ]), true).map((row) => ({ ...row, username: "HaNH3" }));

    expect(deduplicateBatchRows(rows)).toEqual([rows[0], rows[2]]);
    expect(buildSummary(rows.length, rows, [], rows)).toContain(
      "Trùng toàn bộ cột: 1 dòng. /ok sẽ chỉ xếp 2 dòng học sinh vào hàng đợi."
    );
  });
  it("parses the verbatim fixture rows, preserving a blank Lịch học", () => {
    // Header has a trailing space on "Tên " and an extra trailing column.
    const buf = makeXlsx([
      ["Tên ", "Mã lớp", "Ngày học", "QLL", "Lịch học", "Ghi chú"],
      [
        "Hoàng Đắc Anh Khoa (SID: 194448)",
        "KHTN.2026.0746",
        "15/10/2026",
        "Nguyễn Thị Quỳnh Trang 8",
        "T5 19:15-20:15",
        "x",
      ],
      [
        "Vũ Xuân Kỳ (SID: 189064)",
        "KHTN.2026.0913",
        "15/10/2026",
        "Nông Thị Lan 18",
        "T5 20:30-21:30",
        "",
      ],
      [
        "Đặng Mai Vy (SID: 213054)",
        "KHTN.2026.1972",
        "15/10/2026",
        "Phạm Thị Hải Anh 5",
        "",
        "",
      ],
    ]);

    const rows = parseSheet(buf);
    expect(rows).toHaveLength(3);

    expect(rows[0]).toEqual({
      tenHS: "Hoàng Đắc Anh Khoa (SID: 194448)",
      maLop: "KHTN.2026.0746",
      ngayHoc: "15/10/2026",
      qll: "Nguyễn Thị Quỳnh Trang 8",
      lichHoc: "T5 19:15-20:15",
    });
    expect(rows[1].qll).toBe("Nông Thị Lan 18");
    // Blank Lịch học preserved as "".
    expect(rows[2]).toEqual({
      tenHS: "Đặng Mai Vy (SID: 213054)",
      maLop: "KHTN.2026.1972",
      ngayHoc: "15/10/2026",
      qll: "Phạm Thị Hải Anh 5",
      lichHoc: "",
    });
  });

  it("skips rows with a blank QLL cell", () => {
    const buf = makeXlsx([
      ["Tên", "Mã lớp", "Ngày học", "QLL", "Lịch học"],
      ["A", "L1", "01/01/2026", "", "T2"],
      ["B", "L2", "02/01/2026", "Nông Thị Lan 18", "T3"],
    ]);
    const rows = parseSheet(buf);
    expect(rows).toHaveLength(1);
    expect(rows[0].tenHS).toBe("B");
  });

  it("returns [] for an empty workbook sheet", () => {
    const buf = makeXlsx([[]]);
    expect(parseSheet(buf)).toEqual([]);
  });

  it("finds the real header row when junk rows precede it (Column1.. placeholders)", () => {
    // Mirrors the real export: two junk rows, THEN the actual header, THEN data.
    const buf = makeXlsx([
      ["Column1", "Column2", "Column3", "Column4", "Column5"],
      ["Column1", "Column2", "Column3", "Column4", "Column5"],
      ["Tên ", "Mã lớp", "Ngày học", "QLL", "Lịch học"],
      ["Hoàng Đắc Anh Khoa (SID: 194448)", "KHTN.2026.0746", "15/10/2026", "Nguyễn Thị Quỳnh Trang 8", "T5 19:15-20:15"],
      ["Đặng Mai Vy (SID: 213054)", "KHTN.2026.1972", "15/10/2026", "Phạm Thị Hải Anh 5", ""],
    ]);
    const rows = parseSheet(buf);
    expect(rows).toHaveLength(2);
    expect(rows[0]).toEqual({
      tenHS: "Hoàng Đắc Anh Khoa (SID: 194448)",
      maLop: "KHTN.2026.0746",
      ngayHoc: "15/10/2026",
      qll: "Nguyễn Thị Quỳnh Trang 8",
      lichHoc: "T5 19:15-20:15",
    });
    expect(rows[1].lichHoc).toBe(""); // blank Lịch học preserved
  });
});

describe("subjectHashtag", () => {
  it("takes the first 4 chars of the class code", () => {
    expect(subjectHashtag("TOAN.2026.1176")).toBe("#TOAN");
    expect(subjectHashtag("MOET.2026.0533")).toBe("#MOET");
    expect(subjectHashtag("KHTN.2026.0746")).toBe("#KHTN");
  });

  it("handles an underscore-suffixed code (MOET_TH -> #MOET)", () => {
    expect(subjectHashtag("MOET_TH.2025.0104")).toBe("#MOET");
  });

  it("uppercases and trims", () => {
    expect(subjectHashtag("  toan.2026.1 ")).toBe("#TOAN");
  });

  it("returns '' when there is no usable leading code", () => {
    expect(subjectHashtag("")).toBe("");
    expect(subjectHashtag(".123")).toBe("");
  });
});

describe("buildAnnouncement", () => {
  const base: MappedItem = {
    tenHS: "Vũ Xuân Kỳ (SID: 189064)",
    maLop: "KHTN.2026.0913",
    ngayHoc: "15/10/2026",
    lichHoc: "T5 20:30-21:30",
    username: "SA_LanNT18",
  };

  it("builds the full form when Lịch học is present", () => {
    expect(buildAnnouncement(base)).toBe(
      [
        "✅ Thông tin học của con #KHTN",
        "Học sinh: Vũ Xuân Kỳ (SID: 189064)",
        "Mã lớp học: KHTN.2026.0913",
        "Lịch học: T5 20:30-21:30",
        "Ngày học: 15/10/2026",
        "",
        "HS nay có ca học QLL nắm thêm thông tin trao đổi với PHHS lịch nữa nhé ạ ! @SA_LanNT18",
      ].join("\n")
    );
  });

  it("omits the Lịch học line entirely when it is blank", () => {
    const item: MappedItem = {
      tenHS: "Đặng Mai Vy (SID: 213054)",
      maLop: "KHTN.2026.1972",
      ngayHoc: "15/10/2026",
      lichHoc: "",
      username: "SAAnhPTH5",
    };
    expect(buildAnnouncement(item)).toBe(
      [
        "✅ Thông tin học của con #KHTN",
        "Học sinh: Đặng Mai Vy (SID: 213054)",
        "Mã lớp học: KHTN.2026.1972",
        "Ngày học: 15/10/2026",
        "",
        "HS nay có ca học QLL nắm thêm thông tin trao đổi với PHHS lịch nữa nhé ạ ! @SAAnhPTH5",
      ].join("\n")
    );
    // No leftover blank "Lịch học:" line.
    expect(buildAnnouncement(item)).not.toContain("Lịch học:");
  });

  it("uses a custom closing line (cauNhan) when provided, keeping the @tag", () => {
    const item: MappedItem = {
      ...base,
      cauNhan: "HS hôm nay có lịch học, QLL trao đổi với PHHS giúp em nhé ạ!",
    };
    const out = buildAnnouncement(item);
    expect(out).toContain(
      "HS hôm nay có lịch học, QLL trao đổi với PHHS giúp em nhé ạ! @SA_LanNT18"
    );
    // The default closing line is NOT used.
    expect(out).not.toContain("HS nay có ca học QLL nắm thêm thông tin");
  });

  it("falls back to the default closing when cauNhan is empty/whitespace", () => {
    const item: MappedItem = { ...base, cauNhan: "   " };
    expect(buildAnnouncement(item)).toContain(
      "HS nay có ca học QLL nắm thêm thông tin trao đổi với PHHS lịch nữa nhé ạ ! @SA_LanNT18"
    );
  });
});

describe("groupByUsername", () => {
  const a1: MappedItem = {
    tenHS: "A1",
    maLop: "TOAN.2026.0001",
    ngayHoc: "15/10/2026",
    lichHoc: "T2",
    username: "SA_X",
  };
  const a2: MappedItem = {
    tenHS: "A2",
    maLop: "KHTN.2026.0002",
    ngayHoc: "16/10/2026",
    lichHoc: "",
    username: "SA_X",
  };
  const b1: MappedItem = {
    tenHS: "B1",
    maLop: "MOET.2026.0003",
    ngayHoc: "17/10/2026",
    lichHoc: "T4",
    username: "SA_Y",
  };

  it("combines same username + same subject into one bucket, order preserved", () => {
    // Two KHTN students under SA_X -> one bucket.
    const k1: MappedItem = { ...a2, tenHS: "K1", maLop: "KHTN.2026.0001" };
    const k2: MappedItem = { ...a2, tenHS: "K2", maLop: "KHTN.2026.0002" };
    const groups = groupByUsername([k1, k2]);
    const buckets = [...groups.values()];
    expect(buckets).toHaveLength(1);
    expect(buckets[0]).toEqual([k1, k2]);
  });

  it("SPLITS one username across DIFFERENT subjects into separate buckets", () => {
    // a1 = SA_X/TOAN, a2 = SA_X/KHTN -> two buckets (a QLL never owns two
    // subjects in one message).
    const groups = groupByUsername([a1, a2]);
    const buckets = [...groups.values()];
    expect(buckets).toHaveLength(2);
    // Each bucket holds exactly its one subject's student.
    expect(buckets).toContainEqual([a1]);
    expect(buckets).toContainEqual([a2]);
  });

  it("keeps different usernames in separate buckets", () => {
    const groups = groupByUsername([b1, a1]);
    const buckets = [...groups.values()];
    expect(buckets).toHaveLength(2);
    expect(buckets).toContainEqual([b1]);
    expect(buckets).toContainEqual([a1]);
  });
});

describe("buildGroupedAnnouncement", () => {
  const s1: MappedItem = {
    tenHS: "Vũ Xuân Kỳ",
    maLop: "KHTN.2026.0913",
    ngayHoc: "15/10/2026",
    lichHoc: "T5 20:30-21:30",
    username: "SA_X",
  };
  const s2: MappedItem = {
    tenHS: "Đặng Mai Vy",
    maLop: "TOAN.2026.1972",
    ngayHoc: "16/10/2026",
    lichHoc: "",
    username: "SA_X",
  };

  it("builds a single-student message with one @tag at the end", () => {
    expect(buildGroupedAnnouncement("SA_X", [s1])).toBe(
      [
        "✅ Thông tin học của con #KHTN",
        "",
        "1. Vũ Xuân Kỳ",
        "   • Mã lớp: KHTN.2026.0913",
        "   • Lịch học: T5 20:30-21:30",
        "   • Ngày học: 15/10/2026",
        "",
        "HS nay có ca học QLL nắm thêm thông tin trao đổi với PHHS lịch nữa nhé ạ ! @SA_X",
      ].join("\n")
    );
  });

  it("lists multiple students numbered, distinct hashtags deduped, single @tag", () => {
    const out = buildGroupedAnnouncement("SA_X", [s1, s2]);
    expect(out).toBe(
      [
        "✅ Thông tin học của con #KHTN #TOAN",
        "",
        "1. Vũ Xuân Kỳ",
        "   • Mã lớp: KHTN.2026.0913",
        "   • Lịch học: T5 20:30-21:30",
        "   • Ngày học: 15/10/2026",
        "",
        "2. Đặng Mai Vy",
        "   • Mã lớp: TOAN.2026.1972",
        "   • Ngày học: 16/10/2026",
        "",
        "HS nay có ca học QLL nắm thêm thông tin trao đổi với PHHS lịch nữa nhé ạ ! @SA_X",
      ].join("\n")
    );
    // @tag appears exactly once.
    expect(out.match(/@SA_X/g)).toHaveLength(1);
  });

  it("omits only the blank student's Lịch học line", () => {
    const out = buildGroupedAnnouncement("SA_X", [s1, s2]);
    // Đặng Mai Vy has no lịch học -> that line is absent for them.
    expect(out).toContain("2. Đặng Mai Vy");
    const vyBlock = out.slice(out.indexOf("2. Đặng Mai Vy"));
    expect(vyBlock).not.toContain("Lịch học:");
  });

  it("de-duplicates identical student rows (same HS + mã lớp + ngày)", () => {
    // The same row repeated in the source sheet must appear only ONCE.
    const out = buildGroupedAnnouncement("SA_X", [s1, { ...s1 }]);
    expect(out.match(/Vũ Xuân Kỳ/g)).toHaveLength(1);
    expect(out).toContain("1. Vũ Xuân Kỳ");
    expect(out).not.toContain("2. Vũ Xuân Kỳ");
  });

  it("keeps two DIFFERENT classes of the same student (not treated as dup)", () => {
    const kyToan: MappedItem = { ...s1, maLop: "TOAN.2026.5555", lichHoc: "" };
    const out = buildGroupedAnnouncement("SA_X", [s1, kyToan]);
    // Same name twice, but two distinct class lines -> both kept, numbered 1 & 2.
    expect(out).toContain("1. Vũ Xuân Kỳ");
    expect(out).toContain("2. Vũ Xuân Kỳ");
    expect(out).toContain("   • Mã lớp: KHTN.2026.0913");
    expect(out).toContain("   • Mã lớp: TOAN.2026.5555");
  });

  it("collapses a single repeated subject into one hashtag", () => {
    const same: MappedItem = { ...s2, maLop: "KHTN.2026.1111" };
    const out = buildGroupedAnnouncement("SA_X", [s1, same]);
    expect(out.split("\n")[0]).toBe("✅ Thông tin học của con #KHTN");
  });

  it("omits the hashtag part (no trailing space) when none is derivable", () => {
    const noCode: MappedItem = { ...s1, maLop: "" };
    const out = buildGroupedAnnouncement("SA_X", [noCode]);
    expect(out.split("\n")[0]).toBe("✅ Thông tin học của con");
  });

  it("uses a custom cauNhan and keeps the @tag exactly once", () => {
    const out = buildGroupedAnnouncement(
      "SA_X",
      [s1],
      "QLL trao đổi với PHHS giúp em nhé ạ!"
    );
    expect(out).toContain("QLL trao đổi với PHHS giúp em nhé ạ! @SA_X");
    expect(out).not.toContain("HS nay có ca học QLL nắm thêm thông tin");
    expect(out.match(/@SA_X/g)).toHaveLength(1);
  });

  it("falls back to the default closing when cauNhan is blank/whitespace", () => {
    const out = buildGroupedAnnouncement("SA_X", [s1], "   ");
    expect(out).toContain(
      "HS nay có ca học QLL nắm thêm thông tin trao đổi với PHHS lịch nữa nhé ạ ! @SA_X"
    );
  });
});

describe("buildSummary", () => {
  it("reports approximate mappings once per QLL and preserves the confirmation prompt", () => {
    const uyen = {
      qll: "Nguyễn Khánh Uyên",
      username: "SA_Uyennk86",
      review: { method: "namecode" as const, score: 0.95 },
    };
    const summary = buildSummary(3, [
      { tenHS: "A", ...uyen },
      { tenHS: "B", ...uyen },
      { tenHS: "C", qll: "Nguyễn Quốc Huy 5", username: "HuyNQ5" },
    ], []);

    expect(summary).toContain("Nguyễn Khánh Uyên → @SA_Uyennk86 (95%, khớp mã lưu trong hệ thống) — 2 dòng");
    expect(summary.match(/@SA_Uyennk86/g)).toHaveLength(1);
    expect(summary).not.toContain("@HuyNQ5");
    expect(summary).toContain("Gõ /ok để gửi");
  });
  it("gọn: chỉ số đã map + liệt kê QLL CHƯA map, KHÔNG liệt kê từng dòng đã map", () => {
    const summary = buildSummary(
      3,
      [
        { tenHS: "Vũ Xuân Kỳ (SID: 189064)", username: "SA_LanNT18" },
        { tenHS: "Đặng Mai Vy (SID: 213054)", username: "SAAnhPTH5" },
      ],
      ["Nguyễn Thị Quỳnh Trang 8"]
    );

    expect(summary).toContain("Tổng số dòng: 3 — đã map: 2");
    // KHÔNG còn liệt kê từng HS đã map.
    expect(summary).not.toContain("-> @SA_LanNT18");
    expect(summary).not.toContain("-> @SAAnhPTH5");
    // Chỉ liệt kê QLL chưa map.
    expect(summary).toContain("⚠️ QLL chưa map (1):");
    expect(summary).toContain("- Nguyễn Thị Quỳnh Trang 8");
    expect(summary).toContain("/adduser <username> Nguyễn Thị Quỳnh Trang 8");
  });

  it("map hết -> báo gọn, không liệt kê gì", () => {
    const summary = buildSummary(
      2,
      [
        { tenHS: "A", username: "sa_a" },
        { tenHS: "B", username: "sa_b" },
      ],
      []
    );
    expect(summary).toContain("Tổng số dòng: 2 — đã map: 2");
    expect(summary).toContain("✅ Đã map hết");
    expect(summary).not.toContain("QLL chưa map");
    expect(summary).not.toContain("-> @");
  });

  it("gom QLL chưa map trùng tên + đếm số HS, kèm gợi ý /adduser", () => {
    const summary = buildSummary(
      8,
      [],
      [
        "Nguyễn Khánh Uyên",
        "Nguyễn Khánh Uyên",
        "Nguyễn Khánh Uyên",
        "Nguyễn Khánh Uyên",
        "Nguyễn Khánh Uyên",
        "Vũ Ngọc Lan",
        "Nguyễn Khánh Uyên",
      ]
    );
    // 2 QLL khác nhau, không in lặp 7 dòng.
    expect(summary).toContain("⚠️ QLL chưa map (2):");
    expect(summary).toContain("- Nguyễn Khánh Uyên (6 HS)");
    expect(summary).toContain("- Vũ Ngọc Lan"); // 1 HS -> không có "(N HS)"
    expect(summary).not.toContain("Vũ Ngọc Lan (1 HS)");
    // Gợi ý cú pháp add cho đúng 2 QLL.
    expect(summary).toContain("/adduser <username> Nguyễn Khánh Uyên");
    expect(summary).toContain("/adduser <username> Vũ Ngọc Lan");
    // Không lặp dòng gợi ý quá số QLL.
    const addLines = summary.split("\n").filter((l) => l.startsWith("/adduser"));
    expect(addLines).toHaveLength(2);
  });
});
