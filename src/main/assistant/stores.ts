/**
 * 全局助手 Assistant 版本化 JSON 原子存储（PLAN-05 Phase 1）。
 *
 * 沿用项目统一的 .tmp + renameSync 原子写策略，不引入 SQLite 或外部依赖。
 * 本模块不 import electron，可被回归脚本直接调用。
 */

import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { DEFAULT_ASSISTANT_STATE, type AssistantState } from "./types.ts";

export function writeJsonAtomic(filePath: string, data: unknown): void {
  mkdirSync(dirname(filePath), { recursive: true });
  const temp = `${filePath}.tmp`;
  writeFileSync(temp, `${JSON.stringify(data, null, 2)}\n`, "utf8");
  renameSync(temp, filePath);
}

function normalizeAssistantState(raw: unknown): AssistantState {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return { ...DEFAULT_ASSISTANT_STATE };
  }
  const obj = raw as Record<string, unknown>;
  const mainSessionId =
    typeof obj.mainSessionId === "string" && obj.mainSessionId.trim()
      ? obj.mainSessionId.trim()
      : null;
  const workspaceTrusted = obj.workspaceTrusted === true;
  const bootReconciledAt =
    typeof obj.bootReconciledAt === "number" && Number.isFinite(obj.bootReconciledAt)
      ? obj.bootReconciledAt
      : undefined;
  return {
    version: 1,
    mainSessionId,
    workspaceTrusted,
    ...(bootReconciledAt !== undefined ? { bootReconciledAt } : {}),
  };
}

export class AssistantStateStore {
  readonly filePath: string;

  constructor(dataDir: string) {
    this.filePath = join(dataDir, "assistant-state.json");
  }

  load(): AssistantState {
    if (!existsSync(this.filePath)) {
      return { ...DEFAULT_ASSISTANT_STATE };
    }
    try {
      const parsed = JSON.parse(readFileSync(this.filePath, "utf8")) as unknown;
      return normalizeAssistantState(parsed);
    } catch {
      return { ...DEFAULT_ASSISTANT_STATE };
    }
  }

  save(state: AssistantState): AssistantState {
    const normalized = normalizeAssistantState(state);
    writeJsonAtomic(this.filePath, normalized);
    return normalized;
  }

  patch(partial: Partial<Omit<AssistantState, "version">>): AssistantState {
    const current = this.load();
    return this.save({
      ...current,
      ...partial,
      version: 1,
    });
  }
}
