import { z } from "zod";

export const updateCommand = z.discriminatedUnion("action", [
  z.object({ action: z.enum(["status", "open"]) }).strict(),
  z
    .object({
      action: z.enum(["check", "enable", "notify", "later", "dismiss"]),
      installation: z.string().uuid(),
    })
    .strict(),
  z
    .object({
      action: z.literal("install"),
      installation: z.string().uuid(),
      ticket: z.string().regex(/^[a-f0-9]{64}$/),
    })
    .strict(),
]);
export type UpdateCommand = z.infer<typeof updateCommand>;
export type UpdateStatus = {
  installation: string;
  mode: "ask" | "auto" | "notify";
  installed: string;
  latest?: string;
  ticket?: string;
  checked?: number;
  available: boolean;
  waiting: boolean;
  manual: boolean;
  deferred: boolean;
  updated: boolean;
  error?: "check" | "install";
};
export type UpdateHandler = (op: UpdateCommand) => Promise<UpdateStatus>;
