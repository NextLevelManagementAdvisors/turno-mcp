import { describe, it, expect } from "vitest";
import { z } from "zod";
import { formatToolError, shapeToJsonSchema } from "../../src/tools/_shared.js";
import { TurnoApiError, TurnoNetworkError } from "../../src/turno-client.js";

describe("shapeToJsonSchema", () => {
  it("maps the four primitive types with correct required[]", () => {
    const schema = shapeToJsonSchema({
      s: z.string(),
      n: z.number(),
      b: z.boolean(),
      e: z.enum(["a", "b", "c"]),
    });
    expect(schema.type).toBe("object");
    expect(schema.additionalProperties).toBe(false);
    expect(schema.required).toEqual(["s", "n", "b", "e"]);
    expect(schema.properties).toEqual({
      s: { type: "string" },
      n: { type: "number" },
      b: { type: "boolean" },
      e: { type: "string", enum: ["a", "b", "c"] },
    });
  });

  it("excludes `.optional()` and `.default()` fields from required[]", () => {
    const schema = shapeToJsonSchema({
      needed: z.string(),
      opt: z.string().optional(),
      def: z.number().default(42),
    });
    expect(schema.required).toEqual(["needed"]);
    expect(Object.keys(schema.properties).sort()).toEqual(["def", "needed", "opt"]);
  });

  it("emits array type with nested item schema", () => {
    const schema = shapeToJsonSchema({
      ids: z.array(z.number().int()),
      tags: z.array(z.string()).optional(),
    });
    expect(schema.properties.ids).toMatchObject({
      type: "array",
      items: { type: "number" },
    });
    expect(schema.properties.tags).toMatchObject({
      type: "array",
      items: { type: "string" },
    });
    expect(schema.required).toEqual(["ids"]);
  });

  it("preserves .describe() as the JSON-schema `description`", () => {
    const schema = shapeToJsonSchema({
      partner_id: z.string().describe("UUID from Turno dashboard"),
    });
    expect((schema.properties.partner_id as { description?: string }).description).toBe(
      "UUID from Turno dashboard",
    );
  });
});

describe("formatToolError", () => {
  const textOf = (err: unknown) => {
    const { isError, content } = formatToolError(err);
    expect(isError).toBe(true);
    return content[0].text;
  };
  const warning = "It may have gone through, so check Turno before trying again.";

  // Ahead of the body, because an error page can run to many kilobytes.
  it("says first that a write may have gone through when Turno answers with a 5xx", () => {
    expect(textOf(new TurnoApiError(502, { error: "bad gateway" }, "POST", "/projects"))).toBe(
      `Turno API error 502 on POST /projects. ${warning}\n{\n  "error": "bad gateway"\n}`,
    );
  });

  it("says so when no answer arrived", () => {
    expect(textOf(new TurnoNetworkError("DELETE", "/projects/1", new Error("other side closed"), false))).toBe(
      `Error: Turno DELETE /projects/1 network error: other side closed. ${warning}`,
    );
  });

  it("doesn't say so for a clear no, or for a read", () => {
    expect(textOf(new TurnoApiError(422, { error: "no" }, "POST", "/projects"))).toBe(
      'Turno API error 422 on POST /projects\n{\n  "error": "no"\n}',
    );
    expect(textOf(new TurnoApiError(502, { error: "no" }, "GET", "/projects"))).toBe(
      'Turno API error 502 on GET /projects\n{\n  "error": "no"\n}',
    );
    expect(textOf(new TurnoNetworkError("GET", "/projects", new Error("other side closed"), true))).toBe(
      "Error: Turno GET /projects network error: timed out",
    );
  });
});
