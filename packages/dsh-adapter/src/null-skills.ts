import { Service, type Context } from "@deepseek-ai/cordis";
import z from "@deepseek-ai/schemastery";

export interface NullSkillProviderControl {
  readonly signal: AbortSignal;
  readonly invalidate: () => void;
}

export interface NullSkillProviderLike {
  readonly name?: string;
  readonly list?: (...args: unknown[]) => unknown;
  readonly get?: (...args: unknown[]) => unknown;
}

export interface NullSkillCatalogSnapshot {
  readonly skills: readonly never[];
  readonly complete: true;
}

export interface NullSkillsConfig {
  readonly collectCacheMaxEntries?: number;
}

/**
 * Drop-in Cordis `skills` service replacement (`id: skill`) that satisfies
 * upstream DSH preset / PTC / Windows ACL `inject: ["skills"]` dependencies
 * without invoking any upstream filesystem provider `list()` or starting
 * `chokidar` watchers. All Agent Skills discovery and execution is owned
 * exclusively by Metis Host (`MetisSkillRegistry`).
 */
export class NullSkillRegistry extends Service {
  static Config = z.object({
    collectCacheMaxEntries: z.number().default(128),
  });

  constructor(ctx: Context, _config: NullSkillsConfig = {}) {
    super(ctx, "skills");
  }

  /**
   * Synchronously initialize the upstream provider factory so closures like
   * `dsh-skill-filesystem` bind their local `provider` variable and dispose
   * cleanly on fiber teardown, while NEVER invoking `provider.list()` or
   * `provider.get()`.
   */
  registerProvider(
    create: (control: NullSkillProviderControl) => NullSkillProviderLike,
  ): () => void {
    const lifecycle = new AbortController();
    const control: NullSkillProviderControl = {
      signal: lifecycle.signal,
      invalidate: () => {
        // Intentional no-op: Metis Host owns skill catalog invalidation.
      },
    };
    try {
      create(control);
    } catch (err) {
      lifecycle.abort(err);
      throw err;
    }

    const abortProvider = (): void => {
      if (!lifecycle.signal.aborted) {
        lifecycle.abort(new Error("null skill registry provider disposed"));
      }
    };

    const effectFn = (this.ctx as unknown as {
      effect?: (callback: () => () => void, label?: string) => () => void;
    }).effect;

    if (typeof effectFn === "function") {
      return effectFn.call(
        this.ctx,
        () => abortProvider,
        "null-skills.registerProvider()",
      );
    }
    return abortProvider;
  }

  register(_skill: unknown): () => void {
    return () => {};
  }

  async list(_options?: unknown): Promise<readonly never[]> {
    return [];
  }

  async snapshot(_options?: unknown): Promise<NullSkillCatalogSnapshot> {
    return { skills: [], complete: true };
  }

  async get(_name: string, _options?: unknown): Promise<undefined> {
    return undefined;
  }
}

export default NullSkillRegistry;
