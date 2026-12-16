import { describe, expect, it } from "vitest";
import { assertFileCapability, listCapabilities } from "../src/fileCapabilities.js";
import { isHardened } from "../src/securityPolicy.js";

describe("file capability security", () => {
  it("allows configured read targets", () => {
    expect(() => assertFileCapability("read", "user-config.json")).not.toThrow();
  });

  it("denies execute by default", () => {
    expect(() => assertFileCapability("execute", "user-config.json")).toThrow(/denied/i);
  });

  it("reports hardened policy", () => {
    expect(isHardened()).toBe(true);
    expect(listCapabilities()).toContain("read");
  });
});
