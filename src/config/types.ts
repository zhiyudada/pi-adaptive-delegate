import { Type, type Static } from "typebox";
import { Check } from "typebox/value";

const EnvelopeId = Type.String({ format: "uuid" });
const Strings = Type.Array(Type.String());

export const TaskEnvelopeSchema = Type.Object({
  envelopeId: EnvelopeId,
  taskKind: Type.Union([
    Type.Literal("analyze"),
    Type.Literal("review"),
    Type.Literal("fix"),
    Type.Literal("doc"),
  ]),
  objective: Type.String(),
  contextScope: Strings,
  targetPaths: Strings,
  acceptanceCriteria: Strings,
  createdAt: Type.String({ format: "date-time" }),
  redactionRules: Type.Optional(Strings),
}, { additionalProperties: false });
export type TaskEnvelope = Static<typeof TaskEnvelopeSchema>;

export const ModelVisibleResultSchema = Type.Object({
  envelopeId: EnvelopeId,
  outcome: Type.Union([
    Type.Literal("completed"),
    Type.Literal("failed"),
    Type.Literal("aborted"),
  ]),
  summary: Type.String(),
  artifacts: Type.Optional(Strings),
  usage: Type.Optional(Type.Object({
    inputTokens: Type.Integer({ minimum: 0 }),
    outputTokens: Type.Integer({ minimum: 0 }),
  }, { additionalProperties: false })),
  errorMessage: Type.Optional(Type.String()),
}, { additionalProperties: false });
export type ModelVisibleResult = Static<typeof ModelVisibleResultSchema>;

export const LocalDisplayResultSchema = Type.Object({
  ...ModelVisibleResultSchema.properties,
  rawText: Type.Optional(Type.String()),
  restoredFields: Type.Optional(Strings),
}, { additionalProperties: false });
export type LocalDisplayResult = Static<typeof LocalDisplayResultSchema>;

export function validateTaskEnvelope(value: unknown): value is TaskEnvelope {
  return Check(TaskEnvelopeSchema, value);
}

export function validateModelVisibleResult(value: unknown): value is ModelVisibleResult {
  return Check(ModelVisibleResultSchema, value);
}

export function validateLocalDisplayResult(value: unknown): value is LocalDisplayResult {
  return Check(LocalDisplayResultSchema, value);
}
