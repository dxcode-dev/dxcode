import { PLUGIN_GUARD_NAMES, PLUGIN_GUARDS } from "@dxcode/plugin-api/limits";
import { describe, expect, it } from "vitest";
import { guard, readGuardSettings } from "./guards.js";

// The Release gate's check of DX_PLUGIN_GUARDS (wiki/plugin-objects-design.md,
// "Limits: ceilings and guards"). Ways it could fail: a bad value silently
// taken (a string, zero, a fraction), a name that is not a guard (a ceiling
// such as timers.dataBytes) accepted, an override ignored, a bad setting
// changing guards instead of leaving their defaults.

describe("DX_PLUGIN_GUARDS", () => {
  it("leaves every guard at its default when unset or empty", () => {
    for (const raw of [undefined, "", "  "])
      expect(readGuardSettings(raw)).toEqual({ valid: true, overrides: {} });
    for (const name of PLUGIN_GUARD_NAMES)
      expect(guard({}, name)).toBe(PLUGIN_GUARDS[name].default);
  });

  it("takes the operator's number for a guard", () => {
    const bindings = {
      DX_PLUGIN_GUARDS:
        '{ "timers.perInstall": 1024, "timers.giveUpMinutes": 5 }',
    };
    expect(guard(bindings, "timers.perInstall")).toBe(1024);
    expect(guard(bindings, "timers.giveUpMinutes")).toBe(5);
    expect(guard(bindings, "timers.failedKept")).toBe(
      PLUGIN_GUARDS["timers.failedKept"].default,
    );
  });

  it("refuses a name that is not a guard, such as a ceiling a schema reads", () => {
    const settings = readGuardSettings('{ "timers.dataBytes": 999999 }');
    expect(settings.valid).toBe(false);
    if (!settings.valid) expect(settings.problem).toContain("not a guard");
  });

  it("refuses a value that is not a positive whole number, and then guards keep their defaults", () => {
    for (const value of ['"10"', "0", "-1", "2.5", "null", "1e100"]) {
      const raw = `{ "timers.perInstall": ${value} }`;
      expect(readGuardSettings(raw).valid).toBe(false);
      expect(guard({ DX_PLUGIN_GUARDS: raw }, "timers.perInstall")).toBe(
        PLUGIN_GUARDS["timers.perInstall"].default,
      );
    }
    for (const raw of ["[]", "7", "not json"])
      expect(readGuardSettings(raw).valid).toBe(false);
  });
  it("refuses a value above a guard's ceiling, the most a stored version holds", () => {
    const settings = readGuardSettings('{ "views.perPlugin": 65 }');
    expect(settings.valid).toBe(false);
    if (!settings.valid) expect(settings.problem).toContain("at most 64");
    expect(readGuardSettings('{ "views.perPlugin": 64 }').valid).toBe(true);
  });
});
