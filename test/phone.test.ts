import { describe, expect, it } from "vitest";
import {
  DEFAULT_NUMBER_FORMS,
  normalizeNumber,
  numberForms,
  canonicalNumber,
  sameNumber,
} from "../src/phone.js";

describe("normalizeNumber", () => {
  it("accepts an international number with spaces, dashes, dots and brackets", () => {
    expect(normalizeNumber("+1 (416) 555-0123")).toBe("+14165550123");
    expect(normalizeNumber("+52 55.1234.5678")).toBe("+525512345678");
  });

  it("accepts a 00 international prefix", () => {
    expect(normalizeNumber("0044 20 7946 0958")).toBe("+442079460958");
  });

  it("accepts a WhatsApp JID", () => {
    expect(normalizeNumber("5215512345678@s.whatsapp.net")).toBe("+5215512345678");
  });

  it("refuses a number without a country code", () => {
    expect(() => normalizeNumber("416 555 0123")).toThrow(/country code/i);
  });

  it("refuses too short and too long numbers (E.164 is 8 to 15 digits)", () => {
    expect(() => normalizeNumber("+1234567")).toThrow(/length/i);
    expect(() => normalizeNumber("+1234567890123456")).toThrow(/length/i);
  });

  it("refuses letters and other junk", () => {
    expect(() => normalizeNumber("+1 416 CALL NOW")).toThrow();
    expect(() => normalizeNumber("")).toThrow();
  });

  it("refuses a country code outside the allowlist when one is set", () => {
    expect(() => normalizeNumber("+447700900123", { allowedCountryCodes: ["52", "1"] })).toThrow(
      /not allowed/i,
    );
    expect(normalizeNumber("+525512345678", { allowedCountryCodes: ["52", "1"] })).toBe(
      "+525512345678",
    );
  });

  it("allows every country when the allowlist is empty or missing", () => {
    expect(normalizeNumber("+447700900123", { allowedCountryCodes: [] })).toBe("+447700900123");
  });
});

describe("numberForms", () => {
  it("gives both Mexican mobile forms (+52 and +521)", () => {
    expect(numberForms("+525512345678").sort()).toEqual(["+525512345678", "+5215512345678"].sort());
    expect(numberForms("+5215512345678").sort()).toEqual(["+525512345678", "+5215512345678"].sort());
  });

  it("gives both Argentine mobile forms (+54 and +549)", () => {
    expect(numberForms("+541123456789").sort()).toEqual(["+541123456789", "+5491123456789"].sort());
  });

  it("gives both Brazilian mobile forms (with and without the extra 9)", () => {
    expect(numberForms("+5511987654321").sort()).toEqual(["+5511987654321", "+551187654321"].sort());
    expect(numberForms("+551187654321").sort()).toEqual(["+5511987654321", "+551187654321"].sort());
  });

  it("does not invent a second form for a Brazilian landline", () => {
    // Brazilian landlines start with 2-5 after the area code and never had a ninth digit.
    expect(numberForms("+551132345678")).toEqual(["+551132345678"]);
  });

  it("gives one form for countries without an old mobile form", () => {
    expect(numberForms("+14165550123")).toEqual(["+14165550123"]);
    expect(numberForms("+442079460958")).toEqual(["+442079460958"]);
  });

  it("uses operator-supplied rules in addition to the defaults", () => {
    const rules = [...DEFAULT_NUMBER_FORMS, { countryCode: "99", insertAt: 0, insert: "7", nationalLength: 8 }];
    expect(numberForms("+9912345678", rules).sort()).toEqual(["+9912345678", "+99712345678"].sort());
  });
});

describe("canonicalNumber and sameNumber", () => {
  it("uses the shortest form as the key", () => {
    expect(canonicalNumber("+5215512345678")).toBe("+525512345678");
  });

  it("maps both forms of one number to the same key", () => {
    expect(canonicalNumber("+5215512345678")).toBe(canonicalNumber("+525512345678"));
    expect(sameNumber("+5215512345678", "+525512345678")).toBe(true);
  });

  it("keeps different numbers apart", () => {
    expect(sameNumber("+525512345678", "+525512345679")).toBe(false);
    expect(sameNumber("+14165550123", "+524165550123")).toBe(false);
  });
});
