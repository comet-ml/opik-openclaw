import type { OpenClawPluginApi } from "openclaw/plugin-sdk";
import type { Opik, Span, Trace } from "opik";
import type { ActiveTrace } from "../../types.js";
import { asNonEmptyString } from "../helpers.js";
import { sanitizeStringForOpik } from "../payload-sanitizer.js";

function asStringOrNumber(value: unknown): string | number | undefined {
  if (typeof value === "string" || typeof value === "number") return value;
  return undefined;
}

type SubagentHooksDeps = {
  api: OpenClawPluginApi;
  getClient: () => Opik | null;
  rememberSessionCorrelation: (sessionKey: string, agentId?: unknown) => void;
  resolveSubagentSpanContainer: (params: {
    requesterSessionKey?: string;
    childSessionKey?: string;
    targetSessionKey?: string;
  }) => { sessionKey: string; active: ActiveTrace; parent: Trace | Span } | undefined;
  getSubagentSpanHost: (
    sessionKey: string,
  ) => { hostSessionKey: string; active: ActiveTrace; span: Span } | undefined;
  rememberSubagentSpanHost: (
    sessionKey: string,
    hostSessionKey: string,
    active: ActiveTrace,
    span: Span,
  ) => void;
  forgetSubagentSpanHost: (sessionKey: string) => void;
  takeDetachedSubagentSpan: (sessionKey: string) => Span | "evicted" | undefined;
  scheduleFlush: (reason: string) => void;
  safeSpanUpdate: (span: Span, payload: Record<string, unknown>, reason: string) => void;
  safeSpanEnd: (span: Span, reason: string) => void;
  warn: (message: string) => void;
  formatError: (err: unknown) => string;
};

export function registerSubagentHooks(deps: SubagentHooksDeps): void {
  // OpenClaw removed subagent_spawning in August 2026; subagent_spawned is the only spawn hook.
  deps.api.on("subagent_spawned", (event, subagentCtx) => {
    if (!deps.getClient()) return;

    const eventObj = event as Record<string, unknown>;
    const ctxObj = subagentCtx as Record<string, unknown>;

    const requesterSessionKey = asNonEmptyString(ctxObj.requesterSessionKey);
    const childSessionKey =
      asNonEmptyString(eventObj.childSessionKey) ?? asNonEmptyString(ctxObj.childSessionKey);
    if (!childSessionKey) return;

    const existingHost = deps.getSubagentSpanHost(childSessionKey);
    const host = existingHost
      ? { sessionKey: existingHost.hostSessionKey, active: existingHost.active, parent: existingHost.span }
      : deps.resolveSubagentSpanContainer({ requesterSessionKey, childSessionKey });
    if (!host) return;

    deps.rememberSessionCorrelation(host.sessionKey);
    host.active.lastActivityAt = Date.now();

    let span = existingHost?.span ?? host.active.subagentSpans.get(childSessionKey);
    if (!span) {
      try {
        span = host.parent.span({
          name: `subagent:${asNonEmptyString(eventObj.agentId) ?? "unknown"}`,
          input: {
            childSessionKey,
            agentId: eventObj.agentId,
            label: eventObj.label,
            mode: eventObj.mode,
            requester: eventObj.requester,
            threadRequested: eventObj.threadRequested,
          },
        });
        host.active.subagentSpans.set(childSessionKey, span);
        deps.rememberSubagentSpanHost(childSessionKey, host.sessionKey, host.active, span);
      } catch (err) {
        deps.warn(
          `opik: subagent span creation failed on spawn (childSessionKey=${childSessionKey}): ${deps.formatError(err)}`,
        );
        return;
      }
    }

    deps.safeSpanUpdate(
      span,
      {
        metadata: {
          status: "spawned",
          requesterSessionKey,
          childSessionKey,
          runId: asNonEmptyString(eventObj.runId) ?? asNonEmptyString(ctxObj.runId),
          agentId: eventObj.agentId,
          mode: eventObj.mode,
          threadRequested: eventObj.threadRequested,
        },
      },
      `subagent_spawned childSessionKey=${childSessionKey}`,
    );
  });

  deps.api.on("subagent_delivery_target", (event, subagentCtx) => {
    if (!deps.getClient()) return;

    const eventObj = event as Record<string, unknown>;
    const ctxObj = subagentCtx as Record<string, unknown>;

    const requesterSessionKey =
      asNonEmptyString(eventObj.requesterSessionKey) ?? asNonEmptyString(ctxObj.requesterSessionKey);
    const childSessionKey =
      asNonEmptyString(eventObj.childSessionKey) ?? asNonEmptyString(ctxObj.childSessionKey);
    if (!childSessionKey) return;

    const existingHost = deps.getSubagentSpanHost(childSessionKey);
    const host = existingHost
      ? { sessionKey: existingHost.hostSessionKey, active: existingHost.active, parent: existingHost.span }
      : deps.resolveSubagentSpanContainer({ requesterSessionKey, childSessionKey });
    if (!host) return;

    deps.rememberSessionCorrelation(host.sessionKey);
    host.active.lastActivityAt = Date.now();

    let span = existingHost?.span ?? host.active.subagentSpans.get(childSessionKey);
    if (!span) {
      try {
        span = host.parent.span({
          name: "subagent:delivery-target",
          input: {
            childSessionKey,
            requesterSessionKey,
          },
        });
        host.active.subagentSpans.set(childSessionKey, span);
        deps.rememberSubagentSpanHost(childSessionKey, host.sessionKey, host.active, span);
      } catch (err) {
        deps.warn(
          `opik: subagent span creation failed on delivery target (childSessionKey=${childSessionKey}): ${deps.formatError(err)}`,
        );
        return;
      }
    }

    const requesterOrigin =
      eventObj.requesterOrigin && typeof eventObj.requesterOrigin === "object" && !Array.isArray(eventObj.requesterOrigin)
        ? (eventObj.requesterOrigin as Record<string, unknown>)
        : undefined;
    const childRunId = asNonEmptyString(eventObj.childRunId);
    const spawnMode = asNonEmptyString(eventObj.spawnMode);
    const expectsCompletionMessage = typeof eventObj.expectsCompletionMessage === "boolean"
      ? eventObj.expectsCompletionMessage
      : undefined;
    const originChannel = asNonEmptyString(requesterOrigin?.channel);
    const originAccountId = asNonEmptyString(requesterOrigin?.accountId);
    const originTo = asNonEmptyString(requesterOrigin?.to);
    const originThreadId = asStringOrNumber(requesterOrigin?.threadId);

    deps.safeSpanUpdate(
      span,
      {
        metadata: {
          status: "delivery_target",
          requesterSessionKey,
          childSessionKey,
          ...(childRunId ? { childRunId } : {}),
          ...(spawnMode ? { spawnMode } : {}),
          ...(expectsCompletionMessage !== undefined ? { expectsCompletionMessage } : {}),
          ...(originChannel ? { originChannel } : {}),
          ...(originAccountId ? { originAccountId } : {}),
          ...(originTo ? { originTo } : {}),
          ...(originThreadId !== undefined ? { originThreadId } : {}),
        },
      },
      `subagent_delivery_target childSessionKey=${childSessionKey}`,
    );
  });

  deps.api.on("subagent_ended", (event, subagentCtx) => {
    if (!deps.getClient()) return;

    const eventObj = event as Record<string, unknown>;
    const ctxObj = subagentCtx as Record<string, unknown>;

    const requesterSessionKey = asNonEmptyString(ctxObj.requesterSessionKey);
    const childSessionKey = asNonEmptyString(ctxObj.childSessionKey);
    const targetSessionKey =
      asNonEmptyString(eventObj.targetSessionKey) ?? childSessionKey;

    const endReason = `subagent_ended targetSessionKey=${targetSessionKey ?? "unknown"}`;
    const endSpan = (endedSpan: Span): void => {
      const spanUpdate: Record<string, unknown> = {
        metadata: {
          status: "ended",
          targetSessionKey,
          requesterSessionKey,
          targetKind: eventObj.targetKind,
          reason: eventObj.reason,
          outcome: eventObj.outcome,
          sendFarewell: eventObj.sendFarewell,
          endedAt: eventObj.endedAt,
          accountId: eventObj.accountId,
          runId: asNonEmptyString(eventObj.runId) ?? asNonEmptyString(ctxObj.runId),
        },
      };

      const error = asNonEmptyString(eventObj.error);
      if (error) {
        const sanitizedError = sanitizeStringForOpik(error);
        spanUpdate.output = { error: sanitizedError };
        spanUpdate.errorInfo = {
          exceptionType: "SubagentError",
          message: sanitizedError,
          traceback: sanitizedError,
        };
      }

      deps.safeSpanUpdate(endedSpan, spanUpdate, endReason);
      deps.safeSpanEnd(endedSpan, endReason);
    };

    const existingHost = targetSessionKey ? deps.getSubagentSpanHost(targetSessionKey) : undefined;
    if (!existingHost && targetSessionKey) {
      // The requester's trace already closed. Its span can still be updated, and the requester
      // may be in a later turn by now, so do not attach the outcome to whatever is active.
      const detachedSpan = deps.takeDetachedSubagentSpan(targetSessionKey);
      if (detachedSpan === "evicted") {
        deps.warn(`opik: subagent_ended dropped, span no longer tracked (${endReason})`);
        return;
      }
      if (detachedSpan) {
        endSpan(detachedSpan);
        deps.scheduleFlush(endReason);
        return;
      }
    }

    const host = existingHost
      ? { sessionKey: existingHost.hostSessionKey, active: existingHost.active, parent: existingHost.span }
      : deps.resolveSubagentSpanContainer({ requesterSessionKey, childSessionKey, targetSessionKey });
    if (!host) {
      deps.warn(`opik: subagent_ended dropped, no span or active trace (${endReason})`);
      return;
    }

    deps.rememberSessionCorrelation(host.sessionKey);
    host.active.lastActivityAt = Date.now();

    let span = existingHost?.span ?? (targetSessionKey ? host.active.subagentSpans.get(targetSessionKey) : undefined);
    if (!span) {
      try {
        span = host.parent.span({
          name: `subagent:${asNonEmptyString(eventObj.targetKind) ?? "unknown"}`,
          input: {
            targetSessionKey,
            targetKind: eventObj.targetKind,
            reason: eventObj.reason,
          },
        });
        if (targetSessionKey) {
          host.active.subagentSpans.set(targetSessionKey, span);
          deps.rememberSubagentSpanHost(targetSessionKey, host.sessionKey, host.active, span);
        }
      } catch (err) {
        deps.warn(
          `opik: subagent span creation failed on end (targetSessionKey=${targetSessionKey ?? "unknown"}): ${deps.formatError(err)}`,
        );
        return;
      }
    }

    endSpan(span);
    if (targetSessionKey) {
      host.active.subagentSpans.delete(targetSessionKey);
      deps.forgetSubagentSpanHost(targetSessionKey);
    }
  });
}
