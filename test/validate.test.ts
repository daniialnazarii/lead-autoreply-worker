import { describe, expect, it } from "vitest";
import { normaliseEmail, normalisePostcode, normaliseUkPhone, validateLead } from "../src/validate";

const valid = {
  name: "Jane Smith",
  email: "jane@example.com",
  phone: "07700 900123",
  postcode: "n1 9gu",
  pest: "wasps",
  message: "Nest under the roof.",
  consent: true,
};

describe("validateLead", () => {
  it("accepts a valid lead and normalises it", () => {
    const r = validateLead({ ...valid, email: "  Jane@Example.COM " });
    expect(r).toEqual({
      ok: true,
      data: {
        name: "Jane Smith",
        email: "jane@example.com",
        phone: "+447700900123",
        postcode: "N1 9GU",
        pest: "wasps",
        message: "Nest under the roof.",
      },
    });
  });

  it("treats phone and message as optional", () => {
    const r = validateLead({ ...valid, phone: "", message: "  " });
    expect(r.ok && r.data.phone).toBe(null);
    expect(r.ok && r.data.message).toBe(null);
  });

  it.each([
    ["name", { name: "" }],
    ["name", { name: "x".repeat(81) }],
    ["email", { email: "not-an-email" }],
    ["phone", { phone: "12345" }],
    ["postcode", { postcode: "ABC" }],
    ["pest", { pest: "Wasps" }], // must be the exact code
    ["message", { message: "x".repeat(1001) }],
    ["consent", { consent: false }],
    ["consent", { consent: "true" }], // must be boolean true
  ])("rejects bad %s", (field, override) => {
    const r = validateLead({ ...valid, ...override });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.errors).toHaveProperty(field);
  });

  it("rejects non-string fields without crashing", () => {
    const r = validateLead({ ...valid, name: 42, email: null });
    expect(r.ok).toBe(false);
  });

  it("accepts boundary lengths", () => {
    expect(validateLead({ ...valid, name: "x".repeat(80), message: "x".repeat(1000) }).ok).toBe(true);
  });
});

describe("normaliseEmail", () => {
  it("trims and lowercases", () => expect(normaliseEmail("  A@B.Co ")).toBe("a@b.co"));
});

describe("normalisePostcode", () => {
  it.each([
    ["n1 9gu", "N1 9GU"],
    ["SW1A1AA", "SW1A 1AA"],
    ["  ec1a   1bb ", "EC1A 1BB"],
    ["W1D 3QF", "W1D 3QF"],
  ])("%s -> %s", (input, out) => expect(normalisePostcode(input)).toBe(out));

  it.each(["", "N1", "12345", "N1 9G", "NN11 99GU"])("rejects %s", (input) =>
    expect(normalisePostcode(input)).toBe(null),
  );
});

describe("normaliseUkPhone", () => {
  it.each([
    ["07700 900123", "+447700900123"], // mobile
    ["020 7946 0018", "+442079460018"], // London landline
    ["01632 960123", "+441632960123"], // other landline
    ["0300 123 4567", "+443001234567"], // 03 number
    ["+44 7700 900123", "+447700900123"],
    ["0044 20 7946 0018", "+442079460018"],
    ["+44 (0)20 7946 0018", "+442079460018"],
    ["07700-900-123", "+447700900123"],
  ])("%s -> %s", (input, out) => expect(normaliseUkPhone(input)).toBe(out));

  it.each([
    "12345",
    "7700900123", // no 0 or +44 prefix
    "+1 212 555 0100", // not UK
    "0800 123 4567", // freephone, not a customer number
    "07700 90012", // too short
    "07700 9001234", // too long
  ])("rejects %s", (input) => expect(normaliseUkPhone(input)).toBe(null));
});
