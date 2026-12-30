import { describe, expect, it } from "vitest";
import { redactDeep, redactText, redactUrl, type RedactionType } from "./redaction.js";

describe("redactText", () => {
  it.each([
    ["contact me at jane.doe+work@example.com please", "email"],
    ["call (415) 555-0134 tomorrow", "phone"],
    ["intl: +44 20 7946 0958", "phone"],
    ["card: 4111 1111 1111 1111 exp 12/28", "card"],
    ["ssn is 078-05-1120 on file", "ssn"],
    ["OPENAI key sk-proj0123456789abcdef0123", "api_key"],
    ["token ghp_abcdefghij0123456789KLMNOPQRST", "api_key"],
    ["aws AKIAIOSFODNN7EXAMPLE in config", "api_key"],
    ["slack xoxb-123456789-abcdefghij", "api_key"],
    ["api_key: 0123456789abcdef0123456789abcdef", "api_key"],
    ["DE89 3704 0044 0532 0130 00 is the IBAN", "iban"],
  ])("redacts %s", (input, type) => {
    const result = redactText(input);
    expect(result.text).toContain(`[REDACTED:${type}]`);
    expect(result.total).toBeGreaterThan(0);
  });

  it("removes the sensitive value itself", () => {
    const result = redactText("email jane@example.com card 4111-1111-1111-1111");
    expect(result.text).not.toContain("jane@example.com");
    expect(result.text).not.toContain("4111");
  });

  it("does not redact ordinary numbers (Luhn guard)", () => {
    // 16 digits failing Luhn: an order number, not a card.
    const result = redactText("order 1234 5678 9012 3457 shipped, qty 30, $99");
    expect(result.text).toContain("1234 5678 9012 3457");
    expect(result.hits.find((h) => h.type === "card")).toBeUndefined();
  });

  it("does not redact prices, years, or short digit runs", () => {
    const text = "Enterprise plans start at $99 per month since 2024, v3.15.0";
    expect(redactText(text).text).toBe(text);
  });

  it("counts multiple hits per type", () => {
    const result = redactText("a@b.co and c@d.org");
    expect(result.hits).toEqual([{ type: "email", count: 2 }]);
  });
});

describe("redactDeep", () => {
  it("redacts nested payload fields and arrays, tallying hits", () => {
    const tally = new Map();
    const out = redactDeep(
      {
        dom_extract: {
          main_text: "reach me at leak@example.com",
          headings: ["Contact: другой@пример.com", "Call (415) 555-0134"],
        },
        count: 3,
      },
      tally,
    );
    expect(JSON.stringify(out)).not.toContain("leak@example.com");
    expect(out.dom_extract.headings[1]).toContain("[REDACTED:phone]");
    expect(out.count).toBe(3);
    expect(tally.get("email")).toBeGreaterThanOrEqual(1);
  });

  it("leaves data: URLs (screenshots) untouched", () => {
    const dataUrl = "data:image/jpeg;base64,QUJDMTIzNDU2Nzg5";
    const out = redactDeep({ screenshot_data_url: dataUrl });
    expect(out.screenshot_data_url).toBe(dataUrl);
  });
});

describe("redactUrl", () => {
  it.each([
    ["https://a.com/reset?token=abc", "https://a.com/reset?token=REDACTED"],
    ["https://a.com/cb?code=4%2F0Ab&state=x1&lang=es", "https://a.com/cb?code=REDACTED&state=REDACTED&lang=es"],
    ["https://a.com/#access_token=abc&token_type=bearer", "https://a.com/#access_token=REDACTED&token_type=bearer"],
    ["https://s3.aws.com/f.pdf?X-Amz-Signature=ff&X-Amz-Date=20260101T0000Z", "https://s3.aws.com/f.pdf?X-Amz-Signature=REDACTED&X-Amz-Date=20260101T0000Z"],
    ["https://b.blob.core.windows.net/f?sv=2024&sig=a%2Bb%3D", "https://b.blob.core.windows.net/f?sv=2024&sig=REDACTED"],
    ["https://ana:secret@a.com/x", "https://a.com/x"],
    ["https://a.com/u?mail=ana%40example.com&p=2", "https://a.com/u?mail=REDACTED&p=2"],
    ["https://a.com/users/ana@example.com/edit", "https://a.com/users/REDACTED/edit"],
    ["https://a.com/v/eyJhbGciOiJIUzI1NiIsInR5cCI6.eyJzdWIiOiIxMjM0NTY3ODkw.SflKxwRJSMeKKF2QT4", "https://a.com/v/REDACTED"],
    ["https://a.com/?apiKey=1&API-KEY=2&password=3&sessionId=4", "https://a.com/?apiKey=REDACTED&API-KEY=REDACTED&password=REDACTED&sessionId=REDACTED"],
  ])("%s", (url, clean) => {
    expect(redactUrl(url)).toBe(clean);
    expect(() => new URL(redactUrl(url))).not.toThrow();
  });

  it.each([
    "https://example.com/A%20b/?q=caf%C3%A9&page=2#Sección",
    "https://a.com/search?q=token+ring&zipcode=28001&keyword=x&author=ana&design=1",
    "https://a.com?empty=&token=",
    "https://github.com/a/b/commit/1f7366f0c0ffee1f7366f0c0ffee1f7366f0c0ff",
    "http://localhost:3000/x",
  ])("leaves %s exactly as it was", (url) => expect(redactUrl(url)).toBe(url));

  it("counts what it hid, and survives an address it cannot read", () => {
    const tally = new Map<RedactionType, number>();
    redactUrl("https://a.com/?token=1&mail=ana@example.com", tally);
    expect(Object.fromEntries(tally)).toEqual({ api_key: 1, email: 1 });
    expect(redactUrl("not a url ana@example.com")).toBe("not a url [REDACTED:email]");
    expect(redactUrl("https://a.com/%E0%A4%A?token=1")).toBe("https://a.com/%E0%A4%A?token=REDACTED");
  });
});
