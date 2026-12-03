import { defineSettings } from "@getpaseo/plugin";
import { z } from "zod";

export const DEFAULT_OPERATOR_MODEL = "claude-sonnet-5-5";

export const operatorSettings = defineSettings({
  id: "operator",
  scope: "host",
  version: 1,
  schema: z.object({
    /** Automatic digests to the operator. The feed keeps recording when this is off. */
    enabled: z.boolean().default(true),
    /** Claude model ID used when the operator is started. */
    model: z.string().min(1).default(DEFAULT_OPERATOR_MODEL),
    /** Report blocked and failed agents after 20 seconds instead of waiting for a batch. */
    urgentImmediate: z.boolean().default(true),
    completionBatchMinutes: z.number().int().min(1).max(240).default(5),
    periodicMinutes: z.number().int().min(5).max(1440).default(30),
  }),
});

export type OperatorSettingsValues = z.output<typeof operatorSettings.schema>;
