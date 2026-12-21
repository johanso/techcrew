import { describe, expect, it } from "vitest";

import { parseReportTab } from "@/components/reports/report-tabs";

describe("parseReportTab", () => {
  it("defaults to the summary", () => {
    expect(parseReportTab(undefined)).toBe("summary");
    expect(parseReportTab("nope")).toBe("summary");
    expect(parseReportTab(["history"])).toBe("summary");
  });
  it("reads history", () => {
    expect(parseReportTab("history")).toBe("history");
  });
});
