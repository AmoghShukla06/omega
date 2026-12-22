import type { JsonObject, JsonValue } from "@omega/core";
import { parseTaskTreeIdentityText, parseTaskTreeNodeEvidence } from "./task-tree-node-evidence.js";

export const CHAT_BACKGROUND_TASK_ORIGIN_PROTOCOL = "omega-chat-background-task-origin/v0" as const;

export interface ChatBackgroundTaskOriginPlanNode {
  readonly id: string;
  readonly title: string;
  readonly role: string;
  readonly lane: string;
  readonly dependsOn: readonly string[];
  readonly successCriteria: readonly string[];
  readonly expectedEvidence: readonly string[];
  readonly writeScope?: readonly string[];
  readonly resourceClaims?: readonly string[];
}

export interface ChatBackgroundTaskOrigin {
  readonly protocol: typeof CHAT_BACKGROUND_TASK_ORIGIN_PROTOCOL;
  readonly source: "dispatch_task_tree";
  readonly rootTask: string;
  readonly planProtocol: string;
  readonly dispatchProtocol: string;
  readonly node: ChatBackgroundTaskOriginPlanNode;
}

function stringField(value: unknown, max = 4000): string | undefined {
  return parseTaskTreeIdentityText(value, max);
}

export function normalizeBackgroundTaskOrigin(origin: ChatBackgroundTaskOrigin): JsonObject {
  return {
    protocol: origin.protocol,
    source: origin.source,
    rootTask: origin.rootTask,
    planProtocol: origin.planProtocol,
    dispatchProtocol: origin.dispatchProtocol,
    node: {
      id: origin.node.id,
      title: origin.node.title,
      role: origin.node.role,
      lane: origin.node.lane,
      dependsOn: [...origin.node.dependsOn],
      successCriteria: [...origin.node.successCriteria],
      expectedEvidence: [...origin.node.expectedEvidence],
      ...(origin.node.writeScope !== undefined ? { writeScope: [...origin.node.writeScope] } : {}),
      ...(origin.node.resourceClaims !== undefined ? { resourceClaims: [...origin.node.resourceClaims] } : {}),
    } as JsonObject,
  };
}

export function parseBackgroundTaskOrigin(value: unknown): ChatBackgroundTaskOrigin | undefined {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    return undefined;
  }
  const entry = value as Record<string, unknown>;
  const protocol = entry.protocol;
  const source = entry.source;
  const rootTask = stringField(entry.rootTask, 12000);
  const planProtocol = stringField(entry.planProtocol, 120);
  const dispatchProtocol = stringField(entry.dispatchProtocol, 120);
  const rawNode = entry.node;
  if (
    protocol !== CHAT_BACKGROUND_TASK_ORIGIN_PROTOCOL ||
    source !== "dispatch_task_tree" ||
    rootTask === undefined ||
    planProtocol === undefined ||
    dispatchProtocol === undefined ||
    rawNode === null ||
    typeof rawNode !== "object" ||
    Array.isArray(rawNode)
  ) {
    return undefined;
  }
  const node = rawNode as Record<string, unknown>;
  const id = stringField(node.id, 120);
  const title = stringField(node.title, 200);
  const role = stringField(node.role, 80);
  const lane = stringField(node.lane, 80);
  const dependsOn = parseTaskTreeNodeEvidence(node.dependsOn, 16);
  const successCriteria = parseTaskTreeNodeEvidence(node.successCriteria);
  const expectedEvidence = parseTaskTreeNodeEvidence(node.expectedEvidence);
  const writeScope = parseTaskTreeNodeEvidence(node.writeScope, 16);
  const resourceClaims = parseTaskTreeNodeEvidence(node.resourceClaims, 16);
  if (id === undefined || title === undefined || role === undefined || lane === undefined ||
    dependsOn === undefined || successCriteria === undefined || expectedEvidence === undefined) {
    return undefined;
  }
  return {
    protocol,
    source,
    rootTask,
    planProtocol,
    dispatchProtocol,
    node: {
      id,
      title,
      role,
      lane,
      dependsOn,
      successCriteria,
      expectedEvidence,
      ...(writeScope !== undefined && writeScope.length > 0 ? { writeScope } : {}),
      ...(resourceClaims !== undefined && resourceClaims.length > 0 ? { resourceClaims } : {}),
    },
  };
}

export function sanitizeBackgroundTaskOrigin(origin: ChatBackgroundTaskOrigin): ChatBackgroundTaskOrigin | undefined {
  return parseBackgroundTaskOrigin(normalizeBackgroundTaskOrigin(origin));
}

export function backgroundTaskOriginToJson(origin: ChatBackgroundTaskOrigin): JsonValue {
  return normalizeBackgroundTaskOrigin(origin) as JsonValue;
}
