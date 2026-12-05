import { PLUGIN_LIMITS } from "@dxcode/plugin-api/limits";
import { describe, expect, it } from "vitest";
import { callFileForm } from "./form.js";

/*
 * How a file's bytes cross a call, by where it runs
 * (wiki/plugin-files-design.md, "Where it works"). Ways it could fail:
 *
 * 1. A Dynamic Worker on OpenOrange is told it may stream past the bridge
 *    message its VM sends a call's body in, so a put fails inside the VM.
 * 2. QuickJS, an Orb host, or a program is told to stream, which its call
 *    cannot carry, or is allowed more than a dxd frame holds.
 * 3. An operator's files.fileBytes is not what a stream may carry, or a
 *    raised one lifts OpenOrange's ceiling past the bridge.
 */

const ORANGE = { DX_PLATFORM: "openorange" } as const;
const CLOUDFLARE = { DX_PLATFORM: "cloudflare" } as const;

describe("the form a call's bytes cross in", () => {
  it("streams up to files.fileBytes from a Dynamic Worker on Cloudflare (3)", () => {
    expect(callFileForm(CLOUDFLARE, "worker")).toMatchObject({
      form: "stream",
      callBytes: 26_214_400,
    });
    expect(
      callFileForm(
        { ...CLOUDFLARE, DX_PLUGIN_GUARDS: '{"files.fileBytes": 1048576}' },
        "worker",
      ),
    ).toMatchObject({ form: "stream", callBytes: 1_048_576 });
  });

  it("streams up to files.put.loaderBytes from a Dynamic Worker on OpenOrange (1, 3)", () => {
    const form = callFileForm(ORANGE, "worker");
    expect(form).toMatchObject({
      form: "stream",
      callBytes: PLUGIN_LIMITS["files.put"].loaderBytes,
    });
    expect(form.tooLarge).toContain("files.put.loaderBytes");
    // An operator's larger guard does not lift the bridge's ceiling.
    expect(
      callFileForm(
        { ...ORANGE, DX_PLUGIN_GUARDS: '{"files.fileBytes": 104857600}' },
        "worker",
      ).callBytes,
    ).toBe(PLUGIN_LIMITS["files.put"].loaderBytes);
    // A smaller one does lower it.
    expect(
      callFileForm(
        { ...ORANGE, DX_PLUGIN_GUARDS: '{"files.fileBytes": 1000}' },
        "worker",
      ).callBytes,
    ).toBe(1_000);
  });

  it("names files.fileBytes when an operator sets it below a call's own ceiling (3)", () => {
    const lowered = { DX_PLUGIN_GUARDS: '{"files.fileBytes": 1000}' };
    for (const runtime of ["program", "worker"] as const) {
      const form = callFileForm({ ...ORANGE, ...lowered }, runtime);
      expect(form.callBytes).toBe(1_000);
      expect(form.tooLarge).toContain("files.fileBytes");
    }
  });

  it("sends base64 up to files.put.inlineBytes from QuickJS, an Orb, and a program (2)", () => {
    for (const runtime of ["quickjs", "orb", "program"] as const)
      for (const bindings of [CLOUDFLARE, ORANGE])
        expect(callFileForm(bindings, runtime)).toMatchObject({
          form: "inline",
          callBytes: PLUGIN_LIMITS["files.put"].inlineBytes,
        });
  });
});
