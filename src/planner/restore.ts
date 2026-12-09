import {
  isCredentialField, type EndpointIdentity, type PolicyStore, type RawRoute, type RequiredRawFields,
} from "../config/policy.js";
import {
  validateLocalDisplayResult, validateModelVisibleResult, type LocalDisplayResult, type ModelVisibleResult,
} from "../config/types.js";
import {
  collectCredentialValues, internalHosts, replaceProtectedValues, stripCredentials, type PlaceholderMap,
} from "./projection.js";

const token = /\{\{INTERNAL_(?:HOST|ID|FIELD)_\d+\}\}/g;
const exactToken = /^\{\{INTERNAL_(?:HOST|ID|FIELD)_\d+\}\}$/;
const changedToken = /(?:[{\[]\s*){1,2}\binternal[ _-]+(?:host|id|field)[ _-]+\d+(?:\s*[}\]]){0,2}|\binternal_(?:host|id|field)_\d+\b/gi;

/** A missing expected placeholder or an unexpected placeholder spelling. */
export interface PlaceholderIntegrityIssue {
  readonly kind: "missing" | "rewritten";
  readonly token: string;
}

/** The outbound result and a separate, local-only display result. */
export interface RestoreResult {
  readonly modelVisible: ModelVisibleResult;
  readonly localDisplay: LocalDisplayResult;
  readonly integrity: "ok" | "violated";
  readonly rewrittenItems: readonly PlaceholderIntegrityIssue[];
}

function textFields(input: ModelVisibleResult): string[] {
  return [input.summary, ...(input.artifacts ?? []), ...(input.errorMessage === undefined ? [] : [input.errorMessage])];
}

function integrityIssues(texts: readonly string[], placeholders: PlaceholderMap): PlaceholderIntegrityIssue[] {
  const seen = new Set<string>();
  const changed = new Set<string>();
  for (const text of texts) {
    const remaining = text.replace(token, (candidate) => {
      if (placeholders.get(candidate)?.expected) seen.add(candidate);
      else changed.add(candidate);
      return "";
    });
    for (const [candidate] of remaining.matchAll(changedToken)) changed.add(candidate.trim());
  }
  const issues: PlaceholderIntegrityIssue[] = [];
  for (const [candidate, entry] of placeholders) {
    if (entry.expected && !seen.has(candidate)) issues.push({ kind: "missing", token: candidate });
  }
  for (const candidate of changed) issues.push({ kind: "rewritten", token: candidate });
  return issues;
}

function mapResult(
  input: ModelVisibleResult, transform: (text: string, field: string) => string,
): ModelVisibleResult {
  return {
    envelopeId: input.envelopeId,
    outcome: input.outcome,
    summary: transform(input.summary, "summary"),
    ...(input.artifacts === undefined ? {} : {
      artifacts: input.artifacts.map((value, index) => transform(value, `artifacts[${index}]`)),
    }),
    ...(input.errorMessage === undefined ? {} : { errorMessage: transform(input.errorMessage, "errorMessage") }),
    ...(input.usage === undefined ? {} : {
      usage: { inputTokens: input.usage.inputTokens, outputTokens: input.usage.outputTokens },
    }),
  };
}

/** Checks result integrity and restores original data only on permitted surfaces. */
export class RestoreEngine {
  /** Uses the policy's exact endpoint grants, rather than trusting caller-supplied grants. */
  constructor(private readonly policy: PolicyStore) {}

  /** Checks local envelope requirements before a target can receive any original fields. */
  route(envelope: RequiredRawFields, target: EndpointIdentity): RawRoute {
    return this.policy.routeRequiredRaw(envelope, target);
  }

  /**
   * Preserves the W01 result shape. For invalid placeholder integrity no token
   * is expanded. An opaque raw file downgrade withholds the model-facing result
   * because excerpts of that file cannot be safely remasked by exact matching.
   */
  restore(
    input: ModelVisibleResult, placeholders: PlaceholderMap, main: EndpointIdentity,
    { restoreModelPlaceholders = true, knownCredentialValues = [] }: {
      restoreModelPlaceholders?: boolean; knownCredentialValues?: readonly string[];
    } = {},
  ): RestoreResult {
    if (!validateModelVisibleResult(input)) throw new TypeError("Invalid ModelVisibleResult");
    for (const [marker, entry] of placeholders) {
      if (!exactToken.test(marker) || !entry.original.trim() ||
        isCredentialField(entry.fieldType) || stripCredentials(entry.original).removed) {
        throw new TypeError("Invalid local placeholder mapping");
      }
    }
    const texts = textFields(input);
    const issues = integrityIssues(texts, placeholders);
    const integrity = issues.length ? "violated" : "ok";
    const knownCredentials = [...knownCredentialValues, ...collectCredentialValues(texts)];
    const denied = new Map<string, string>();
    let withhold = !this.policy.canSeeRaw(main, "public");
    for (const [marker, entry] of placeholders) {
      if (!this.policy.canSeeRaw(main, entry.fieldType)) {
        const mayMask = this.policy.canSeeMasked(main, entry.fieldType) && denied.get(entry.original) !== "";
        denied.set(entry.original, mayMask ? marker : "");
        if (entry.opaque && !entry.expected) withhold = true;
      }
    }
    const denyUntrackedHosts = !this.policy.canSeeRaw(main, "internal_identifiers");

    const modelVisible: ModelVisibleResult = withhold ? {
      envelopeId: input.envelopeId,
      outcome: "failed",
      summary: "The result requires an endpoint authorized for the original material.",
      errorMessage: "raw_context_requires_authorized_endpoint",
    } : mapResult(input, (text) => {
      let safe = stripCredentials(text, knownCredentials).text;
      if (integrity === "ok" && restoreModelPlaceholders) {
        safe = safe.replace(token, (marker) => {
          const entry = placeholders.get(marker);
          return entry && !denied.has(entry.original) && this.policy.canSeeRaw(main, entry.fieldType)
            ? entry.original : marker;
        });
      }
      safe = replaceProtectedValues(safe, [...denied.keys()], (original) => denied.get(original)!);
      if (denyUntrackedHosts) safe = replaceProtectedValues(safe, internalHosts(safe), () => "");
      return stripCredentials(safe, knownCredentials).text;
    });

    const restoredFields: string[] = [];
    const restored = mapResult(input, (text, field) => {
      const safe = stripCredentials(text, knownCredentials).text;
      if (integrity !== "ok") return safe;
      const restoredText = stripCredentials(
        safe.replace(token, (marker) => placeholders.get(marker)?.original ?? marker),
        knownCredentials,
      ).text;
      if (restoredText !== safe) restoredFields.push(field);
      return restoredText;
    });
    const localDisplay: LocalDisplayResult = {
      ...restored,
      ...(restoredFields.length ? { rawText: restored.summary, restoredFields } : {}),
    };
    if (!validateModelVisibleResult(modelVisible) || !validateLocalDisplayResult(localDisplay)) {
      throw new TypeError("Restore output does not match the W01 boundaries");
    }
    return {
      modelVisible, localDisplay, integrity,
      rewrittenItems: issues,
    };
  }
}
