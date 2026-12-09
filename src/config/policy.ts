import { readFile } from "node:fs/promises";
import { Type, type Static } from "typebox";
import { Check } from "typebox/value";

const NonBlank = Type.String({ pattern: "\\S" });
const Limit = Type.Integer({ minimum: 0, maximum: Number.MAX_SAFE_INTEGER });
const NonNegative = Type.Number({ minimum: 0, maximum: Number.MAX_SAFE_INTEGER });
const PolicyEndpoint = Type.Object({
  id: NonBlank,
  provider: NonBlank,
  baseUrl: NonBlank,
  model: NonBlank,
  trust_tier: Type.Union([Type.Literal("local"), Type.Literal("public")]),
  allow_raw_fields: Type.Array(NonBlank),
  allow_masked_fields: Type.Array(NonBlank),
}, { additionalProperties: false });

const Concurrency = Type.Object({
  max_concurrency: Type.Optional(Type.Integer({ minimum: 1, maximum: Number.MAX_SAFE_INTEGER })),
  min_net_speedup_ms: Type.Optional(NonNegative),
  retry_reserve_ratio: Type.Optional(NonNegative),
  collab_overhead_budget_tokens: Type.Optional(Limit),
  t_prep: Type.Optional(NonNegative),
  t_merge: Type.Optional(NonNegative),
  Tok_overhead: Type.Optional(Limit),
}, { additionalProperties: false });
const Escalation = Type.Object({
  max_escalations_per_task: Type.Optional(Limit),
  max_settle_continuations_per_task: Type.Optional(Limit),
}, { additionalProperties: false });

/** JSON schema for a trusted local policy document. */
export const PolicySchema = Type.Object({
  endpoints: Type.Array(PolicyEndpoint),
  concurrency: Type.Optional(Concurrency),
  escalation: Type.Optional(Escalation),
}, { additionalProperties: false });

/** Key patterns shared by the policy and labeled-text credential detection. */
export const credentialKeyPattern = "api[ _-]?key|token|secret|password|passwd|passphrase|credential|authorization|private[ _-]?key|access[ _-]?key|cookie";
const credentialName = new RegExp(credentialKeyPattern, "i");

/** Recognizes credential fields and composite keys such as client_secret. */
export function isCredentialField(field: string): boolean {
  return credentialName.test(field);
}

/** The exact endpoint selected for a model call. */
export interface EndpointIdentity {
  readonly provider: string;
  readonly baseUrl: string;
  readonly model: string;
}

/** A resolved endpoint and its sanitized grants. An unknown endpoint has a null ID. */
export interface ResolvedEndpoint extends EndpointIdentity {
  readonly id: string | null;
  readonly trust_tier: "local" | "public";
  readonly allow_raw_fields: readonly string[];
  readonly allow_masked_fields: readonly string[];
}

/** Runtime settings that can be combined with earlier extension configuration. */
export interface PolicySettings {
  readonly concurrency?: Readonly<Static<typeof Concurrency>>;
  readonly escalation?: Readonly<Static<typeof Escalation>>;
}

/** Local report of policy grants that were removed during loading. */
export interface PolicyLoadReport {
  readonly removedCredentialGrants: readonly {
    readonly endpointId: string;
    readonly fieldType: string;
    readonly grant: "raw" | "masked";
  }[];
}

/** Local envelope metadata containing field types that require original values. */
export interface RequiredRawFields {
  readonly requires_raw?: readonly string[];
}

/** Authorization decision made before material can be sent to an endpoint. */
export type RawRoute =
  | { readonly status: "allowed" }
  | {
    readonly status: "reroute_required";
    readonly missingFields: readonly string[];
    readonly suggestedEndpoint: ResolvedEndpoint;
  }
  | { readonly status: "finalize_report"; readonly missingFields: readonly string[] };

function endpointKey({ provider, baseUrl, model }: EndpointIdentity): string {
  return JSON.stringify([provider, baseUrl, model]);
}

/** Resolves grants from a trusted policy and enforces the credential boundary. */
export class PolicyStore {
  private readonly endpoints = new Map<string, ResolvedEndpoint>();
  /** Resolved runtime settings. */
  readonly settings: PolicySettings;
  /** Local details of discarded credential grants. */
  readonly report: PolicyLoadReport;

  /**
   * Loads one policy snapshot. Endpoints come from this document. Settings
   * merge by field: later supplied values override earlier values, including
   * zero, while omitted fields retain their earlier value.
   */
  constructor(document: unknown, earlierSettings: PolicySettings = {}) {
    if (!Check(PolicySchema, document)) throw new TypeError("Invalid policy document");
    const ids = new Set<string>();
    const removed: PolicyLoadReport["removedCredentialGrants"][number][] = [];
    for (const entry of document.endpoints) {
      let url: URL;
      try {
        url = new URL(entry.baseUrl);
      } catch {
        throw new TypeError("Policy endpoint requires an absolute HTTP or HTTPS base URL");
      }
      if (!["http:", "https:"].includes(url.protocol) || url.username || url.password ||
        [...url.searchParams.keys()].some(isCredentialField)) {
        throw new TypeError("Policy endpoint requires an HTTP or HTTPS base URL without embedded credentials");
      }
      const key = endpointKey(entry);
      if (ids.has(entry.id) || this.endpoints.has(key)) {
        throw new TypeError("Policy endpoint IDs and endpoint triples must be unique");
      }
      ids.add(entry.id);
      const sanitize = (fields: string[], grant: "raw" | "masked") => Object.freeze(
        [...new Set(fields)].filter((fieldType) => {
          if (!isCredentialField(fieldType)) return true;
          removed.push(Object.freeze({ endpointId: entry.id, fieldType, grant }));
          return false;
        }),
      );
      this.endpoints.set(key, Object.freeze({
        ...entry,
        allow_raw_fields: sanitize(entry.allow_raw_fields, "raw"),
        allow_masked_fields: sanitize(entry.allow_masked_fields, "masked"),
      }));
    }
    this.settings = Object.freeze({
      concurrency: Object.freeze({ ...earlierSettings.concurrency, ...document.concurrency }),
      escalation: Object.freeze({ ...earlierSettings.escalation, ...document.escalation }),
    });
    this.report = Object.freeze({ removedCredentialGrants: Object.freeze(removed) });
  }

  /** Reads and validates a local JSON policy, retaining earlier settings for unspecified fields. */
  static async load(path: string, earlierSettings?: PolicySettings): Promise<PolicyStore> {
    const contents = await readFile(path, "utf8");
    let document: unknown;
    try {
      document = JSON.parse(contents.replace(/^\uFEFF/, ""));
    } catch {
      throw new TypeError("Invalid policy JSON");
    }
    return new PolicyStore(document, earlierSettings);
  }

  /** Matches all three strings verbatim. Unknown endpoints receive only public material. */
  resolveEndpoint(provider: string, baseUrl: string, model: string): ResolvedEndpoint {
    const identity = { provider, baseUrl, model };
    return this.endpoints.get(endpointKey(identity)) ?? Object.freeze({
      ...identity, id: null, trust_tier: "public",
      allow_raw_fields: Object.freeze(["public"]), allow_masked_fields: Object.freeze([]),
    });
  }

  /** Lists the known, sanitized endpoint grants in policy order. */
  listEndpoints(): readonly ResolvedEndpoint[] {
    return [...this.endpoints.values()];
  }

  /** Checks the store's exact raw grant. Credential fields are always denied. */
  canSeeRaw({ provider, baseUrl, model }: EndpointIdentity, fieldType: string): boolean {
    return !isCredentialField(fieldType) &&
      this.resolveEndpoint(provider, baseUrl, model).allow_raw_fields.includes(fieldType);
  }

  /** Checks the store's exact masked grant. Credential fields are always denied. */
  canSeeMasked({ provider, baseUrl, model }: EndpointIdentity, fieldType: string): boolean {
    return !isCredentialField(fieldType) &&
      this.resolveEndpoint(provider, baseUrl, model).allow_masked_fields.includes(fieldType);
  }

  /** Requires every original field, preferring a fully authorized local endpoint for a reroute. */
  routeRequiredRaw(envelope: RequiredRawFields, target: EndpointIdentity): RawRoute {
    const fields = [...new Set(envelope.requires_raw ?? [])];
    const missingFields = fields.filter((field) => !this.canSeeRaw(target, field));
    if (!missingFields.length) return { status: "allowed" };
    const available = [...this.endpoints.values()].filter((endpoint) =>
      fields.every((field) => this.canSeeRaw(endpoint, field)));
    const suggestedEndpoint = available.find(({ trust_tier }) => trust_tier === "local") ?? available[0];
    return suggestedEndpoint
      ? { status: "reroute_required", missingFields, suggestedEndpoint }
      : { status: "finalize_report", missingFields };
  }
}
