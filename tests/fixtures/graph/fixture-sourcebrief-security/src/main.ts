import { applySecurityPolicy } from "./securityPolicy.js";
import { assertFileCapability } from "./fileCapabilities.js";

/** Synthetic Electron main-process entry (not real SourceBrief). */
export function bootstrapMain(): void {
  applySecurityPolicy();
  assertFileCapability("read", "user-config.json");
}
