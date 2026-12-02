import { Buffer } from "node:buffer";
import { canonicalizeJcs, sha256Hex, SIGNATURE_PROFILE_ID } from "./crypto-profile.js";
import { parseJsonStrict } from "./strict-json.js";

const REQUIRED_FIELDS = [
  "protocol", "protocol_version", "id", "timestamp", "sender_id", "key_id",
  "author", "intent", "reply_to", "context", "data", "question",
  "output_format", "signature"
];
const ALLOWED_FIELDS = new Set([
  ...REQUIRED_FIELDS, "protocol_changes", "deliverable_type", "migration",
  "archives", "release_gate", "product_target"
]);
const PRIORITIES = new Set(["critical", "high", "moderate", "low"]);
const VALIDATION_STATES = new Set(["PROPOSED", "VALIDATED", "ACCEPTED", "DEPRECATED"]);
const AUTHOR_FIELDS = new Set(["id", "name", "role"]);
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu;
const UUID_V4_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu;
const BASE64_PATTERN = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/u;

function isObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function walk(value, callback, path = "$") {
  callback(value, path);
  if (Array.isArray(value)) {
    value.forEach((item, index) => walk(item, callback, `${path}[${index}]`));
  } else if (isObject(value)) {
    Object.entries(value).forEach(([key, item]) => walk(item, callback, `${path}.${key}`));
  }
}

function canonicalPacketSha256(packet) {
  return sha256Hex(Buffer.from(canonicalizeJcs(packet), "utf8"));
}

function parseInput(input) {
  if (typeof input === "string") return { raw: input, packet: parseJsonStrict(input) };
  const raw = JSON.stringify(input);
  return { raw, packet: input };
}

export function validatePacket(input) {
  let raw = typeof input === "string" ? input : JSON.stringify(input);
  if (typeof raw !== "string") raw = String(input);
  let packet = null;
  let canonicalSha256 = null;
  const errors = [];
  const warnings = [];
  const conflicts = [];
  const findings = [];

  try {
    ({ raw, packet } = parseInput(input));
  } catch (error) {
    errors.push(`$: некорректный JSON — ${error.message}`);
    return {
      status: "REQUIRES_REVIEW",
      structural_valid: false,
      errors,
      warnings,
      conflicts,
      findings,
      sha256: sha256Hex(Buffer.from(raw, "utf8")),
      canonical_sha256: null,
      packet: null
    };
  }

  if (!isObject(packet)) {
    errors.push("$: пакет должен быть JSON-объектом");
  } else {
    for (const field of REQUIRED_FIELDS) {
      if (!Object.prototype.hasOwnProperty.call(packet, field)) errors.push(`$.${field}: обязательное поле отсутствует`);
    }
    for (const field of Object.keys(packet)) {
      if (!ALLOWED_FIELDS.has(field)) errors.push(`$.${field}: неизвестное поле верхнего уровня`);
    }
  }

  if (packet?.protocol !== "ROZUM_AI_v2") errors.push("$.protocol: ожидается ROZUM_AI_v2");
  if (packet?.protocol_version !== "2.2") errors.push("$.protocol_version: ожидается 2.2");
  if (!UUID_V4_PATTERN.test(packet?.id ?? "")) errors.push("$.id: ожидается UUID v4");
  if (typeof packet?.timestamp !== "string" || !packet.timestamp.endsWith("Z") || Number.isNaN(Date.parse(packet.timestamp))) {
    errors.push("$.timestamp: ожидается корректное UTC-время с окончанием Z");
  }
  if (typeof packet?.sender_id !== "string" || !packet.sender_id.trim()) errors.push("$.sender_id: требуется непустая строка");
  if (!(packet?.key_id === null || (typeof packet?.key_id === "string" && packet.key_id.trim()))) {
    errors.push("$.key_id: ожидается строка или null");
  }
  if (!isObject(packet?.author) || typeof packet.author.id !== "string" || !packet.author.id.trim()
      || typeof packet.author.role !== "string" || !packet.author.role.trim()) {
    errors.push("$.author: требуются непустые id и role");
  } else {
    for (const field of Object.keys(packet.author)) {
      if (!AUTHOR_FIELDS.has(field)) errors.push(`$.author.${field}: неизвестное поле`);
    }
    if (packet.author.name !== undefined && typeof packet.author.name !== "string") errors.push("$.author.name: ожидается строка");
  }
  if (packet?.reply_to !== null && !UUID_PATTERN.test(packet?.reply_to ?? "")) errors.push("$.reply_to: ожидается UUID или null");
  if (!isObject(packet?.context) || typeof packet.context.session_id !== "string" || !packet.context.session_id.trim()) {
    errors.push("$.context.session_id: требуется идентификатор сессии");
  }
  if (packet?.context?.project !== undefined && typeof packet.context.project !== "string") errors.push("$.context.project: ожидается строка");
  if (packet?.context?.state !== undefined && !(typeof packet.context.state === "string" || isObject(packet.context.state))) {
    errors.push("$.context.state: ожидается строка или объект");
  }
  if (packet?.context?.priority !== undefined && !PRIORITIES.has(packet.context.priority)) {
    errors.push("$.context.priority: недопустимый приоритет");
  }
  for (const field of ["version", "access_level", "summary"]) {
    if (packet?.context?.[field] !== undefined && typeof packet.context[field] !== "string") {
      errors.push(`$.context.${field}: ожидается строка`);
    }
  }
  if (packet?.context?.handoff !== undefined && !isObject(packet.context.handoff)) errors.push("$.context.handoff: ожидается объект");
  if (!isObject(packet?.data)) errors.push("$.data: ожидается объект");
  if (typeof packet?.intent !== "string" || !packet.intent.trim()) errors.push("$.intent: требуется непустая строка");
  if (typeof packet?.question !== "string") errors.push("$.question: ожидается строка");
  if (typeof packet?.output_format !== "string" || !packet.output_format.trim()) errors.push("$.output_format: требуется непустая строка");
  if (!(packet?.signature === null || (typeof packet?.signature === "string" && packet.signature.length > 0 && BASE64_PATTERN.test(packet.signature)))) {
    errors.push("$.signature: ожидается непустая Base64-строка или null");
  }
  if ((packet?.signature === null) !== (packet?.key_id === null)) {
    errors.push("$.signature: signature и key_id должны быть одновременно заданы или одновременно равны null");
  }
  if (packet?.protocol_changes !== undefined && !isObject(packet.protocol_changes)) errors.push("$.protocol_changes: ожидается объект");
  if (packet?.protocol_changes?.to_version !== undefined && packet.protocol_changes.to_version !== "2.2") {
    errors.push("$.protocol_changes.to_version: ожидается 2.2");
  }
  if (packet?.protocol_changes?.from_version !== undefined && typeof packet.protocol_changes.from_version !== "string") {
    errors.push("$.protocol_changes.from_version: ожидается строка");
  }
  if (packet?.protocol_changes?.changelog !== undefined
      && (!Array.isArray(packet.protocol_changes.changelog) || packet.protocol_changes.changelog.some((item) => typeof item !== "string"))) {
    errors.push("$.protocol_changes.changelog: ожидается массив строк");
  }
  if (packet?.protocol_changes?.compatibility !== undefined
      && !(typeof packet.protocol_changes.compatibility === "boolean" || isObject(packet.protocol_changes.compatibility))) {
    errors.push("$.protocol_changes.compatibility: ожидается boolean или объект");
  }
  if (packet?.deliverable_type !== undefined && typeof packet.deliverable_type !== "string") errors.push("$.deliverable_type: ожидается строка");
  for (const field of ["migration", "archives", "release_gate"]) {
    if (packet?.[field] !== undefined && !isObject(packet[field])) errors.push(`$.${field}: ожидается объект`);
  }
  if (packet?.product_target !== undefined && typeof packet.product_target !== "string") errors.push("$.product_target: ожидается строка");

  try {
    canonicalSha256 = canonicalPacketSha256(packet);
  } catch (error) {
    errors.push(`$: пакет нельзя канонизировать по RFC 8785 — ${error.message}`);
  }

  if (packet?.signature === null) warnings.push("Пакет не подписан: структурная валидность не устанавливает аутентичность.");
  else if (packet?.signature !== undefined) warnings.push("Подпись требует Stage 4: выбора доверенного ключа и проверки Ed25519.");
  if (packet?.key_id === null) warnings.push("key_id отсутствует: production-ключ выбрать невозможно.");

  if (isObject(packet?.data)) {
    walk(packet.data, (value, path) => {
      if (!isObject(value)) return;
      if (value.subject === "protocol_version" && value.scope === "current" && String(value.value) !== String(packet.protocol_version)) {
        conflicts.push({
          type: "VERSION_CONFLICT",
          severity: "critical",
          location: path,
          observed_values: { envelope: packet.protocol_version, claim: value.value },
          validation_states: [value.validation ?? "UNSPECIFIED"],
          resolution_status: "ARCHITECT_DECISION_REQUIRED"
        });
      }
      if (value.subject === "production_crypto_interoperability" && value.value === true) {
        conflicts.push({
          type: "UNSCOPED_PRODUCTION_CRYPTO_CLAIM",
          severity: "critical",
          location: path,
          observed_values: { claim: true, local_cvt_002: true, external_interoperability: false },
          validation_states: [value.validation ?? "UNSPECIFIED"],
          resolution_status: "REQUIRES_TARGET_ENVIRONMENT_EVIDENCE"
        });
      }
    }, "$.data");

    const facts = Array.isArray(packet.data.facts) ? packet.data.facts : [];
    const factsById = new Map(
      facts.filter((fact) => isObject(fact) && typeof fact.id === "string" && fact.id).map((fact) => [fact.id, fact])
    );
    facts.forEach((fact, index) => {
      if (!isObject(fact)) return;
      const path = `$.data.facts[${index}]`;
      if (fact.validation !== undefined && !VALIDATION_STATES.has(fact.validation)) {
        warnings.push(`${path}.validation: неизвестное состояние ${fact.validation}`);
      }
      if (fact.subject === "protocol_version" && fact.scope === "historical" && fact.validation === "DEPRECATED") {
        findings.push({
          type: "HISTORICAL_VERSION_PRESERVED",
          location: path,
          value: fact.value,
          validation: "DEPRECATED",
          conflict: false
        });
      }
      if (typeof fact.supersedes === "string") {
        const previous = factsById.get(fact.supersedes);
        if (previous?.validation === "DEPRECATED") {
          findings.push({
            type: "EXPLICIT_FACT_TRANSITION",
            location: path,
            from_fact_id: fact.supersedes,
            to_fact_id: fact.id ?? null,
            from_validation: previous.validation,
            to_validation: fact.validation ?? "UNSPECIFIED",
            history_preserved: true
          });
        } else {
          conflicts.push({
            type: "LIFECYCLE_TRANSITION_INCOMPLETE",
            severity: "moderate",
            location: path,
            observed_values: { supersedes: fact.supersedes, previous_validation: previous?.validation ?? "MISSING" },
            validation_states: [fact.validation ?? "UNSPECIFIED"],
            resolution_status: "EXPLICIT_DEPRECATION_REQUIRED"
          });
        }
      }
    });

    const risks = Array.isArray(packet.data.risks) ? packet.data.risks : [];
    risks.forEach((risk, index) => {
      if (!isObject(risk) || risk.level !== "critical") return;
      const path = `$.data.risks[${index}]`;
      const mitigationPresent = typeof risk.mitigation === "string" && Boolean(risk.mitigation.trim());
      if (!mitigationPresent) warnings.push(`${path}.mitigation: для critical-риска требуется план снижения`);
      findings.push({
        type: "CRITICAL_RISK_ESCALATION",
        location: path,
        severity: "critical",
        mitigation_status: mitigationPresent ? "PRESENT" : "MISSING",
        resolution_status: "ARCHITECT_DECISION_REQUIRED"
      });
    });
  }

  const compatibility = packet?.protocol_changes?.compatibility;
  const compatibilityClaimed = compatibility === true
    || (isObject(compatibility) && Object.values(compatibility).some((value) => value === true));
  if (compatibilityClaimed) {
    const evidence = isObject(compatibility)
      ? [...(Array.isArray(compatibility.tests) ? compatibility.tests : []), ...(Array.isArray(compatibility.evidence) ? compatibility.evidence : [])]
      : [];
    findings.push({
      type: "COMPATIBILITY_CLAIM",
      location: "$.protocol_changes.compatibility",
      validation: evidence.length ? "VALIDATED" : "PROPOSED",
      evidence_count: evidence.length,
      reason: evidence.length ? "TEST_EVIDENCE_PRESENT" : "TEST_EVIDENCE_REQUIRED"
    });
  }

  if (conflicts.length && isObject(packet?.data)) {
    const unaffectedPaths = Object.keys(packet.data)
      .map((key) => `$.data.${key}`)
      .filter((path) => !conflicts.some((conflict) => conflict.location === path
        || conflict.location?.startsWith(`${path}.`) || conflict.location?.startsWith(`${path}[`)));
    if (unaffectedPaths.length) {
      findings.push({ type: "SAFE_CONTINUATION", status: "CONTINUE_NON_CONFLICTING", processed_paths: unaffectedPaths });
    }
  }

  const status = errors.length ? "REQUIRES_REVIEW" : conflicts.length ? "VALID_WITH_CONFLICT" : "VALID";
  return {
    status,
    structural_valid: errors.length === 0,
    errors,
    warnings,
    conflicts,
    findings,
    sha256: sha256Hex(Buffer.from(raw, "utf8")),
    canonical_sha256: canonicalSha256,
    packet
  };
}

export function publicValidation(result) {
  const { packet, ...publicResult } = result;
  return publicResult;
}

export const protocolRules = Object.freeze({
  required_fields: [...REQUIRED_FIELDS],
  allowed_fields: [...ALLOWED_FIELDS],
  schema_profile: "ROZUM_AI_v2.2-beta",
  signature_profile: SIGNATURE_PROFILE_ID,
  signature_verification: false,
  authoritative_replay_protection: false,
  reference_case_profile: "ROZUM_REFERENCE_CASES_2026-10-07",
  reference_cases: 6
});
