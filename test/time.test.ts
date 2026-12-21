import { describe, expect, it } from "vitest";
import { formatUk, londonDate, londonDayBounds, ukDayLabel } from "../src/time";

describe("formatUk (day first, UK time)", () => {
  it("5 December is 05/12, never 12/05", () => {
    expect(formatUk("2026-12-05T14:32:00.000Z")).toBe("05/12/2026 14:32");
  });

  it("converts to BST in summer (5 July 13:32 UTC = 14:32 UK)", () => {
    expect(formatUk("2026-07-05T13:32:00.000Z")).toBe("05/07/2026 14:32");
  });

  it("late-evening UTC in summer is already the next UK day", () => {
    expect(formatUk("2026-07-05T23:30:00.000Z")).toBe("06/07/2026 00:30");
  });

  it("null -> empty", () => expect(formatUk(null)).toBe(""));
});

describe("londonDate / londonDayBounds", () => {
  it("winter day = UTC day", () => {
    expect(londonDate(new Date("2026-12-05T18:00:00Z"))).toBe("2026-12-05");
    expect(londonDayBounds(new Date("2026-12-05T18:00:00Z"))).toEqual({
      start: "2026-12-05T00:00:00.000Z",
      end: "2026-12-06T00:00:00.000Z",
    });
  });

  it("summer day starts at 23:00 UTC the day before", () => {
    expect(londonDayBounds(new Date("2026-07-05T17:00:00Z"))).toEqual({
      start: "2026-07-04T23:00:00.000Z",
      end: "2026-07-05T23:00:00.000Z",
    });
  });

  it("clocks go forward (29 Mar 2026): a 23-hour day", () => {
    expect(londonDayBounds(new Date("2026-03-29T17:00:00Z"))).toEqual({
      start: "2026-03-29T00:00:00.000Z",
      end: "2026-03-29T23:00:00.000Z",
    });
  });

  it("clocks go back (25 Oct 2026): a 25-hour day", () => {
    expect(londonDayBounds(new Date("2026-10-25T18:00:00Z"))).toEqual({
      start: "2026-10-24T23:00:00.000Z",
      end: "2026-10-26T00:00:00.000Z",
    });
  });

  it("ukDayLabel", () => expect(ukDayLabel(new Date("2026-12-05T18:00:00Z"))).toBe("Sat 5 Dec"));
});
