import { z } from "zod";
export const strategy = z.enum(["economy", "balanced", "deep"]);
export type Strategy = z.infer<typeof strategy>;
const choice = { provider: z.enum(["claude", "codex"]), strategy };
export const mappingRequest = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("estimate"), ...choice }).strict(),
  z
    .object({
      kind: z.literal("start"),
      ...choice,
      quote: z.string().regex(/^[a-f0-9]{64}$/),
    })
    .strict(),
  z.object({ kind: z.literal("cancel"), job: z.string().uuid() }).strict(),
]);
