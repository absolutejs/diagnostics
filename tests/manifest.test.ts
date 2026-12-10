import { expect, test } from "bun:test";
import { Type } from "typebox";
import { Value } from "typebox/value";
import { manifest } from "../src/manifest";

test("declares an opt-in observability manifest", () => {
  expect(manifest.contract).toBe(2);
  expect(manifest.identity.name).toBe("@absolutejs/diagnostics");
  expect(manifest.wiring[0]?.id).toBe("browser");
});

/* @absolutejs/manifest 0.10 validates with typebox 1.x, which recognises its
 * schemas by a marker. A schema built with @sinclair/typebox has the same JSON
 * without it: its defaults are silently skipped and its tools are refused when
 * called. */
test("settings are a typebox 1.x schema whose defaults apply", () => {
  expect(Type.IsObject(manifest.settings)).toBe(true);
  expect(Value.Default(manifest.settings, {})).toMatchObject({
    maxBytes: 2_000_000,
  });
});
