import { describe, expect, it } from "vitest";
import {
  firstFollowupAt,
  hourInLondon,
  isSendingHours,
  isTrue,
  nextFollowupAt,
  parseUnit,
  retryAt,
} from "../src/followups";

const d = (iso: string) => new Date(iso);

describe("firstFollowupAt", () => {
  it("is 2 days after creation in days mode", () => {
    expect(firstFollowupAt("2026-12-05T10:00:00.000Z", "days")).toBe("2026-12-07T10:00:00.000Z");
  });

  it("is 2 minutes after creation in minutes (test) mode", () => {
    expect(firstFollowupAt("2026-12-05T10:00:00.000Z", "minutes")).toBe("2026-12-05T10:02:00.000Z");
  });

  it("crosses month and year ends correctly", () => {
    expect(firstFollowupAt("2026-12-31T23:30:00.000Z", "days")).toBe("2027-01-02T23:30:00.000Z");
  });
});

describe("nextFollowupAt", () => {
  const created = "2026-12-01T10:00:00.000Z";

  it("follows day 2 / 5 / 10 when sent on time, then ends", () => {
    expect(nextFollowupAt(created, 1, "days", d("2026-12-03T10:00:00.000Z"))).toBe("2026-12-06T10:00:00.000Z");
    expect(nextFollowupAt(created, 2, "days", d("2026-12-06T10:00:00.000Z"))).toBe("2026-12-11T10:00:00.000Z");
    expect(nextFollowupAt(created, 3, "days", d("2026-12-11T10:00:00.000Z"))).toBe(null);
  });

  it("minutes mode: minute 5 and 10", () => {
    expect(nextFollowupAt(created, 1, "minutes", d("2026-12-01T10:02:00.000Z"))).toBe("2026-12-01T10:05:00.000Z");
    expect(nextFollowupAt(created, 2, "minutes", d("2026-12-01T10:05:00.000Z"))).toBe("2026-12-01T10:10:00.000Z");
    expect(nextFollowupAt(created, 3, "minutes", d("2026-12-01T10:10:00.000Z"))).toBe(null);
  });

  it("if a follow-up went out late, the next is at least 1 unit later (never back to back)", () => {
    // Follow-up 1 only went out on 5 Dec 15:00 (day 4.2). Day 5 would be 6 Dec 10:00 — just
    // 19 hours later — so follow-up 2 moves to 6 Dec 15:00 (1 full day after follow-up 1).
    expect(nextFollowupAt(created, 1, "days", d("2026-12-05T15:00:00.000Z"))).toBe("2026-12-06T15:00:00.000Z");
  });
});

describe("retryAt", () => {
  it("retries after 1 hour in days mode (inside Resend's 24 h idempotency window)", () => {
    expect(retryAt(d("2026-12-01T10:00:00.000Z"), "days")).toBe("2026-12-01T11:00:00.000Z");
  });

  it("retries after 1 minute in minutes mode", () => {
    expect(retryAt(d("2026-12-01T10:00:00.000Z"), "minutes")).toBe("2026-12-01T10:01:00.000Z");
  });
});

describe("quiet hours (09:00–18:00 Europe/London)", () => {
  it.each([
    // Winter (GMT = UTC)
    ["2026-12-01T08:59:00Z", false],
    ["2026-12-01T09:00:00Z", true],
    ["2026-12-01T17:59:00Z", true],
    ["2026-12-01T18:00:00Z", false],
    // Summer (BST = UTC+1)
    ["2026-07-01T07:59:00Z", false], // 08:59 BST
    ["2026-07-01T08:00:00Z", true], // 09:00 BST
    ["2026-07-01T16:59:00Z", true], // 17:59 BST
    ["2026-07-01T17:00:00Z", false], // 18:00 BST
    // Clocks go forward: Sun 29 Mar 2026 01:00 UTC
    ["2026-03-29T07:30:00Z", false], // 08:30 BST
    ["2026-03-29T08:00:00Z", true], // 09:00 BST
    ["2026-03-29T17:00:00Z", false], // 18:00 BST
    // Clocks go back: Sun 25 Oct 2026 01:00 UTC
    ["2026-10-25T08:30:00Z", false], // 08:30 GMT
    ["2026-10-25T09:00:00Z", true], // 09:00 GMT
    ["2026-10-25T17:59:00Z", true], // 17:59 GMT
    ["2026-10-25T18:00:00Z", false], // 18:00 GMT
  ])("%s -> %s", (iso, expected) => {
    expect(isSendingHours(d(iso))).toBe(expected);
  });

  it("hourInLondon converts across the BST switch", () => {
    expect(hourInLondon(d("2026-03-29T00:30:00Z"))).toBe(0); // still GMT
    expect(hourInLondon(d("2026-03-29T01:30:00Z"))).toBe(2); // now BST
  });
});

describe("parseUnit / isTrue", () => {
  it.each([
    ["minutes", "minutes"],
    ["days", "days"],
    [undefined, "days"],
    ["typo", "days"], // unknown values fall back to production behaviour
  ])("parseUnit(%s) -> %s", (input, out) => expect(parseUnit(input)).toBe(out));

  it.each([
    ["true", true],
    [" TRUE ", true],
    ["false", false],
    ["", false],
    [undefined, false],
    ["yes", false],
  ])("isTrue(%j) -> %s", (input, out) => expect(isTrue(input)).toBe(out));
});
