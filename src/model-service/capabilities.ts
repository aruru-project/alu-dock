import { readFileSync } from "node:fs";
import { join } from "node:path";

import { ModelVisibilityError } from "../control/model-visibility.js";
import {
  parseModelCapabilityChanges, type ModelCapabilitiesResult, type ModelCapabilitiesSetResult, type ModelCapabilityChange,
} from "../control/protocol.js";
import { ModelCapabilityFeed, modelKey } from "../core/model-capabilities.js";
import { writePrivateStateFile } from "../platform/private-state.js";

const FILE = "model-capabilities.json";

/** Main owns this preference independently of Pi's regenerated catalogs and subscriptions. */
export class ModelCapabilityStore {
  readonly feed = new ModelCapabilityFeed();
  private writing: Promise<void> = Promise.resolve();
  private problem?: string;

  constructor(private readonly stateDirectory: string) {
    try {
      const settings = JSON.parse(readFileSync(join(stateDirectory, FILE), "utf8"));
      this.feed.replace(parseModelCapabilityChanges(settings.models));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
        this.problem = "Main 上的模型能力设置无法读取。请检查文件内容和权限，或重新保存以替换原文件。";
      }
    }
  }

  editor(catalog: { readCapabilities(): Promise<ModelCapabilitiesResult> }): ModelCapabilitiesEditor {
    return {
      get: async () => {
        try {
          const result = await catalog.readCapabilities();
          return { ...result, ...(this.problem ? { fileProblem: this.problem } : {}) };
        } catch (cause) {
          throw new ModelVisibilityError("model_catalog_unavailable", "暂时读不到 Main 上的模型。请稍后重试。", true, { cause });
        }
      },
      set: async changes => {
        const task = this.writing.then(async () => {
          const merged = new Map(this.feed.current.map(model => [modelKey(model), model]));
          for (const change of changes) {
            const key = modelKey(change);
            merged.set(key, { ...merged.get(key), ...change });
          }
          const models = parseModelCapabilityChanges([...merged.values()], "invalid_request");
          try {
            await writePrivateStateFile(this.stateDirectory, FILE, JSON.stringify({ models }, null, 2) + "\n");
          } catch (cause) {
            throw new ModelVisibilityError("model_capabilities_write_failed", "模型能力没有保存。请检查 Main 的磁盘空间和目录权限后重试。", true, { cause });
          }
          this.problem = undefined;
          this.feed.replace(models);
        });
        this.writing = task.catch(() => {});
        await task;
        return { changes };
      },
    };
  }
}

export interface ModelCapabilitiesEditor {
  get(): Promise<ModelCapabilitiesResult>;
  set(changes: ModelCapabilityChange[]): Promise<ModelCapabilitiesSetResult>;
}
