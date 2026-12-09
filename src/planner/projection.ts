import {
  credentialKeyPattern, isCredentialField,
  type EndpointIdentity, type PolicyStore, type RawRoute, type RequiredRawFields,
} from "../config/policy.js";
import { validateTaskEnvelope, type TaskEnvelope } from "../config/types.js";

const internalField = "internal_identifiers";
const hostPattern = /\b(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+(?:corp|internal|intranet|local)\b/gi;
const emittedToken = /\{\{INTERNAL_(?:HOST|ID|FIELD)_\d+\}\}/g;
const credentialAssignments = new RegExp(
  String.raw`(?<![\w.-])["']?[\w.-]*(?:${credentialKeyPattern})[\w.-]*["']?[ \t]*[:=][ \t]*("(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|(?:Bearer[ \t]+)?[^\s,;#&"'<>}\]]+)`,
  "gi",
);
const credentialScalars = new RegExp(
  String.raw`^[ \t]*["']?[\w.-]*(?:${credentialKeyPattern})[\w.-]*["']?[ \t]*:[ \t]*(?!["'])([^\r\n]+)`,
  "gim",
);
const recognizableCredentials = /-----BEGIN (?:[A-Z0-9 ]+ )?PRIVATE KEY-----[\s\S]*?-----END (?:[A-Z0-9 ]+ )?PRIVATE KEY-----|\bSYNTH-SECRET-[\w-]+|\b(?:sk-[\w-]{12,}|gh[pousr]_[\w]{12,})\b|\bBearer[ \t]+[\w.~+/=-]+/gi;

/** One named, classified workspace snapshot. Scope defaults to target_files. */
export interface ProjectionFile {
  readonly path: string;
  readonly content: string;
  readonly scope?: string;
  readonly fieldType?: string;
}

/** An additional known identifier that cannot be reliably inferred from its spelling. */
export interface InternalIdentifier {
  readonly value: string;
  readonly fieldType?: string;
}

/** Local materials. Routing requirements and credentials never become envelope fields. */
export interface ProjectionInput extends RequiredRawFields {
  readonly envelopeId: string;
  readonly taskKind: TaskEnvelope["taskKind"];
  readonly createdAt: string;
  readonly objective: string;
  readonly acceptanceCriteria: readonly string[];
  readonly files?: readonly ProjectionFile[];
  readonly internalIdentifiers?: readonly InternalIdentifier[];
  readonly credentials?: Readonly<Record<string, string>>;
}

/** A local entry for a protected value. Raw sends are tracked for later remasking. */
export interface PlaceholderEntry {
  readonly original: string;
  readonly fieldType: string;
  readonly expected: boolean;
  readonly opaque: boolean;
}

/** Local, per-projection mapping from emitted token to protected data. */
export type PlaceholderMap = ReadonlyMap<string, PlaceholderEntry>;

/** Counts disclosure decisions without including credential values or excluded paths. */
export interface RedactionReport {
  readonly scopeRemoved: number;
  readonly policyRemoved: number;
  readonly credentialsRemoved: number;
  readonly masked: number;
  readonly notices: readonly "credential removed"[];
}

/** An authorized envelope and its separate local state, or a routing decision with no payload. */
export type ProjectionResult = Exclude<RawRoute, { status: "allowed" }> | {
  readonly status: "projected";
  readonly projected: TaskEnvelope;
  readonly placeholderMap: PlaceholderMap;
  readonly report: RedactionReport;
};

function escapePattern(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** Replaces literal protected values longest-first without recursively expanding replacements. */
export function replaceProtectedValues(
  text: string, values: readonly string[], replacement: (value: string) => string,
): string {
  const escaped = [...new Set(values)].filter((value) => value.length && text.includes(value))
    .sort((a, b) => b.length - a.length).map(escapePattern);
  return escaped.length ? text.replace(new RegExp(escaped.join("|"), "g"), replacement) : text;
}

function credentialValues(text: string): string[] {
  const found: string[] = [];
  for (const [, value] of text.matchAll(credentialScalars)) {
    const scalar = value.trim();
    if (!scalar.startsWith('"') && !scalar.startsWith("'")) {
      found.push(scalar, scalar.replace(/^Bearer[ \t]+/i, ""));
    }
  }
  for (const [, spelling] of text.matchAll(credentialAssignments)) {
    let value = spelling;
    if (spelling.startsWith('"')) {
      try { value = JSON.parse(spelling); } catch { value = spelling.slice(1, -1); }
      found.push(spelling.slice(1, -1));
    } else if (spelling.startsWith("'")) {
      value = spelling.slice(1, -1);
    }
    found.push(value, value.replace(/^Bearer[ \t]+/i, ""));
  }
  for (const [value] of text.matchAll(recognizableCredentials)) {
    found.push(value, value.replace(/^Bearer[ \t]+/i, ""));
  }
  return found.filter((value) => value.trim().length > 0);
}

/** Finds the credential values represented in labeled text or recognizable credential syntax. */
export function collectCredentialValues(texts: readonly string[]): string[] {
  return [...new Set(texts.flatMap(credentialValues))];
}

/** Removes detected assignments and known credential values without creating placeholder entries. */
export function stripCredentials(text: string, known: readonly string[] = []): { text: string; removed: number } {
  let removed = 0;
  const drop = () => { removed++; return ""; };
  const cleaned = text.replace(credentialScalars, (line, value: string) => {
    const scalar = value.trimStart();
    return scalar.startsWith('"') || scalar.startsWith("'") ? line : drop();
  }).replace(credentialAssignments, drop).replace(recognizableCredentials, drop);
  return { text: replaceProtectedValues(cleaned, known, drop), removed };
}

/** Returns the detected internal DNS names without guessing unmarked names or business identifiers. */
export function internalHosts(text: string): string[] {
  return [...new Set([...text.matchAll(hostPattern)].map(([host]) => host))];
}

/** Projects explicitly scoped material. Token assignments are stable for this instance's lifetime. */
export class Projector {
  private readonly tokens = new Map<string, string>();
  private readonly next = { HOST: 0, ID: 0, FIELD: 0 };

  /** Uses the current policy for every projection. */
  constructor(private readonly policy: PolicyStore) {}

  /**
   * Builds a closed W01 envelope. File snapshots are encoded in its objective
   * text so consumers cannot accidentally serialize local routing or mappings.
   */
  project(input: ProjectionInput, contextScope: readonly string[], target: EndpointIdentity): ProjectionResult {
    const route = this.policy.routeRequiredRaw(input, target);
    if (route.status !== "allowed") return route;

    const files = input.files ?? [];
    const identifiers = input.internalIdentifiers ?? [];
    const knownCredentials = [
      ...Object.values(input.credentials ?? {}),
      ...identifiers.filter(({ fieldType }) => fieldType !== undefined && isCredentialField(fieldType)).map(({ value }) => value),
      ...files.filter(({ fieldType }) => fieldType !== undefined && isCredentialField(fieldType)).map(({ content }) => content),
      ...collectCredentialValues([
        input.objective, ...input.acceptanceCriteria, ...contextScope,
        ...files.flatMap(({ path, content }) => [path, content]), ...identifiers.map(({ value }) => value),
      ]),
    ].filter((value) => value.trim());
    if (knownCredentials.includes(input.envelopeId) || knownCredentials.includes(input.createdAt)) {
      throw new TypeError("Envelope metadata contains credential material");
    }
    const assignments = new Map<string, PlaceholderEntry>();
    const counts = {
      scopeRemoved: 0, policyRemoved: 0, credentialsRemoved: Object.keys(input.credentials ?? {}).length, masked: 0,
    };

    const clean = (text: string) => {
      const scrubbed = stripCredentials(text, knownCredentials);
      counts.credentialsRemoved += scrubbed.removed;
      return scrubbed.text.replace(emittedToken, "");
    };
    const remember = (original: string, fieldType: string, opaque: boolean, host: boolean, expected: boolean): string => {
      const token = this.tokenFor(original, fieldType, host ? "HOST" : opaque ? "FIELD" : "ID");
      const earlier = assignments.get(token);
      assignments.set(token, Object.freeze({
        original, fieldType, opaque: opaque || earlier?.opaque === true, expected: expected || earlier?.expected === true,
      }));
      return token;
    };
    const protect = (original: string, fieldType: string, opaque: boolean, host = false): string => {
      if (!original.trim()) return original;
      const raw = this.policy.canSeeRaw(target, fieldType);
      if (!raw && !this.policy.canSeeMasked(target, fieldType)) {
        counts.policyRemoved++;
        return "";
      }
      const token = remember(original, fieldType, opaque, host, !raw);
      if (raw) return original;
      counts.masked++;
      return token;
    };
    const identifiersIn = (text: string) => {
      const hosts = new Set(internalHosts(text));
      const fields = new Map([...hosts].map((host) => [host, internalField]));
      for (const { value: known, fieldType = internalField } of identifiers) {
        if (known.trim() && text.includes(known) && !isCredentialField(fieldType) && !fields.has(known)) {
          fields.set(known, fieldType === "public" ? internalField : fieldType);
        }
      }
      return { hosts, fields };
    };
    const projectText = (value: string): string => {
      const text = clean(value);
      const { hosts, fields } = identifiersIn(text);
      return replaceProtectedValues(text, [...fields.keys()], (original) =>
        protect(original, fields.get(original)!, false, hosts.has(original)));
    };
    const projectClassified = (value: string, fieldType: string, opaque: boolean, raw: boolean): string => {
      if (fieldType === "public" && raw) return projectText(value);
      const sanitized = clean(value);
      const protectedText = protect(sanitized, fieldType, opaque);
      if (raw) return projectText(protectedText);
      // A later restore must still apply grants to identifiers inside the opaque value.
      const { hosts, fields } = identifiersIn(sanitized);
      for (const [original, type] of fields) remember(original, type, false, hosts.has(original), false);
      return protectedText;
    };

    const snapshots: { path: string; content: string }[] = [];
    const includedScopes = new Set<string>();
    const scopes = new Set(contextScope);
    for (const file of files) {
      const scope = file.scope ?? "target_files";
      const fieldType = file.fieldType ?? "public";
      const inScope = scopes.has(scope);
      if (!inScope) counts.scopeRemoved++;
      if (isCredentialField(fieldType)) {
        counts.credentialsRemoved++;
        continue;
      }
      if (!inScope) continue;
      const raw = this.policy.canSeeRaw(target, fieldType);
      if (!raw && !this.policy.canSeeMasked(target, fieldType)) {
        counts.policyRemoved++;
        continue;
      }
      const path = projectClassified(file.path, fieldType, false, raw);
      if (!path.trim()) continue;
      const content = projectClassified(file.content, fieldType, true, raw);
      snapshots.push({ path, content });
      const visibleScope = projectText(scope);
      if (visibleScope.trim()) includedScopes.add(visibleScope);
    }

    const publicAllowed = this.policy.canSeeRaw(target, "public");
    const objective = publicAllowed ? projectText(input.objective).trim() : "";
    const acceptanceCriteria = publicAllowed ? input.acceptanceCriteria.map(projectText).filter((value) => value.trim()) : [];
    const projected: TaskEnvelope = {
      envelopeId: input.envelopeId, taskKind: input.taskKind, createdAt: input.createdAt,
      objective: (objective || "Review the authorized material.") +
        (snapshots.length ? `\n\nSelected file snapshots:\n${JSON.stringify(snapshots)}` : ""),
      contextScope: [...includedScopes],
      targetPaths: snapshots.map(({ path }) => path),
      acceptanceCriteria,
    };
    if (!validateTaskEnvelope(projected)) throw new TypeError("Projection must produce a valid TaskEnvelope");
    return {
      status: "projected", projected, placeholderMap: assignments,
      report: { ...counts, notices: counts.credentialsRemoved ? ["credential removed"] : [] },
    };
  }

  private tokenFor(value: string, fieldType: string, kind: keyof Projector["next"]): string {
    const key = JSON.stringify([fieldType, value]);
    let token = this.tokens.get(key);
    if (!token) {
      token = `{{INTERNAL_${kind}_${++this.next[kind]}}}`;
      this.tokens.set(key, token);
    }
    return token;
  }
}
