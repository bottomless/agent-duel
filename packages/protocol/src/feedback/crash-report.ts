import { z } from "zod";

// Every process that can crash records reports, down to the daemon's supervisor. Keep this file free
// of `../messages.js`: evaluating those schemas costs each process about 50 MB it never gives back.

export const feedbackLogTailMaximumLines = 200;
export const feedbackLogLineMaximumLength = 4_000;

export const crashReportSchema = z
  .object({
    process: z.enum(["daemon", "engine", "app", "window"]),
    // `unclean_shutdown`: the process was found gone at the next start, with no exit of its own.
    kind: z.enum(["exception", "exit", "unclean_shutdown"]),
    occurredAt: z.iso.datetime(),
    message: z.string().trim().min(1).max(5_000),
    exitCode: z.number().int().nullable(),
    signal: z.string().trim().min(1).max(64).nullable(),
  })
  .strict();
export type CrashReport = z.infer<typeof crashReportSchema>;

export const crashReportUserMessageSchema = z.string().trim().min(1).max(5_000);
