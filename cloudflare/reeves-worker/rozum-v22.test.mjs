import assert from "node:assert/strict";
import { test } from "node:test";
import { validatePacket } from "./src/rozum-v22/validator.js";

function packet(overrides = {}) {
  return {
    protocol: "ROZUM_AI_v2",
    protocol_version: "2.2",
    id: "7e41e0b9-572e-4c25-a8a5-6cce36f183b1",
    timestamp: "2026-12-02T12:00:00Z",
    sender_id: "reeves_ai",
    key_id: null,
    author: { id: "reeves_ai", role: "receiving_validation_agent" },
    intent: "validation_request",
    reply_to: null,
    context: { session_id: "portal-test", project: "ROZUM Portal", priority: "moderate" },
    data: {},
    question: "Validate this packet",
    output_format: "json",
    signature: null,
    ...overrides
  };
}

test("embedded v2.2 validator accepts a structurally valid unsigned beta packet", () => {
  const result = validatePacket(JSON.stringify(packet()));
  assert.equal(result.status, "VALID");
  assert.equal(result.structural_valid, true);
  assert.equal(result.errors.length, 0);
  assert.match(result.warnings.join("\n"), /не подписан/iu);
  assert.match(result.sha256, /^[0-9a-f]{64}$/u);
  assert.match(result.canonical_sha256, /^[0-9a-f]{64}$/u);
});

test("embedded v2.2 validator registers current-version conflicts without hiding safe data", () => {
  const result = validatePacket(packet({
    data: {
      facts: [{
        id: "old-version",
        subject: "protocol_version",
        scope: "current",
        value: "2.1",
        validation: "VALIDATED"
      }],
      unaffected: { value: "continue" }
    }
  }));
  assert.equal(result.status, "VALID_WITH_CONFLICT");
  assert.equal(result.structural_valid, true);
  assert.equal(result.conflicts[0].type, "VERSION_CONFLICT");
  assert.ok(result.findings.some((finding) => finding.type === "SAFE_CONTINUATION"));
});

test("embedded v2.2 validator rejects duplicate JSON keys", () => {
  const raw = JSON.stringify(packet()).replace(
    '"protocol":"ROZUM_AI_v2"',
    '"protocol":"ROZUM_AI_v2","protocol":"ROZUM_AI_v2"'
  );
  const result = validatePacket(raw);
  assert.equal(result.status, "REQUIRES_REVIEW");
  assert.equal(result.structural_valid, false);
  assert.match(result.errors[0], /duplicate object key/iu);
});

test("embedded v2.2 validator rejects unknown top-level fields", () => {
  const result = validatePacket(packet({ unexpected: true }));
  assert.equal(result.status, "REQUIRES_REVIEW");
  assert.equal(result.structural_valid, false);
  assert.ok(result.errors.some((error) => error.includes("$.unexpected")));
});
