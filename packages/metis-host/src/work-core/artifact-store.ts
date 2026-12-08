import { createHash, randomBytes } from "node:crypto";
import { copyFile, mkdir, readdir, readFile, rename, rmdir, stat, unlink, writeFile } from "node:fs/promises";
import { dirname, extname, join } from "node:path";
import { isWorkError, WorkError } from "./errors.js";
import type { ArtifactStore, PutArtifactFromBufferInput, PutArtifactFromFileInput } from "./interfaces.js";
import type { ArtifactRecord } from "./types.js";

const SHA256_HEX_RE = /^[0-9a-f]{64}$/;

const EXTENSION_MIME_TYPES: Readonly<Record<string, string>> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".svg": "image/svg+xml",
  ".pdf": "application/pdf",
  ".json": "application/json",
  ".jsonl": "application/x-ndjson",
  ".md": "text/markdown",
  ".markdown": "text/markdown",
  ".txt": "text/plain",
  ".log": "text/plain",
  ".csv": "text/csv",
  ".tsv": "text/tab-separated-values",
  ".html": "text/html",
  ".htm": "text/html",
  ".css": "text/css",
  ".js": "text/javascript",
  ".mjs": "text/javascript",
  ".ts": "text/typescript",
  ".xml": "application/xml",
  ".yaml": "application/yaml",
  ".yml": "application/yaml",
  ".toml": "application/toml",
  ".diff": "text/x-diff",
  ".patch": "text/x-diff",
  ".mp4": "video/mp4",
  ".webm": "video/webm",
  ".zip": "application/zip",
  ".gz": "application/gzip",
  ".tar": "application/x-tar",
};

function inferMimeType(name: string, sourcePath?: string | null): string {
  const fromName = extname(name).toLowerCase();
  const byName = EXTENSION_MIME_TYPES[fromName];
  if (byName !== undefined) {
    return byName;
  }
  if (sourcePath) {
    const fromPath = extname(sourcePath).toLowerCase();
    const byPath = EXTENSION_MIME_TYPES[fromPath];
    if (byPath !== undefined) {
      return byPath;
    }
  }
  return "application/octet-stream";
}

function assertValidSha256(sha256: string): string {
  if (!SHA256_HEX_RE.test(sha256)) {
    throw new WorkError(
      "work/invalid-input",
      `Invalid artifact sha256: expected 64 lowercase hex characters`,
      { sha256 },
    );
  }
  return sha256;
}

function isErrnoException(error: unknown): error is NodeJS.ErrnoException {
  return error instanceof Error && "code" in error;
}

function wrapFsError(operation: string, error: unknown): WorkError {
  if (isWorkError(error)) {
    return error;
  }
  const message = error instanceof Error ? error.message : String(error);
  return new WorkError(
    "work/storage-error",
    `Artifact store ${operation} failed: ${message}`,
    { operation },
    error instanceof Error ? { cause: error } : undefined,
  );
}

export class FsArtifactStore implements ArtifactStore {
  private readonly artifactsDir: string;

  constructor(artifactsDir: string) {
    if (artifactsDir.trim().length === 0) {
      throw new WorkError(
        "work/invalid-input",
        "artifactsDir must not be empty",
      );
    }
    this.artifactsDir = artifactsDir;
  }

  private blobPath(sha256: string): string {
    const validated = assertValidSha256(sha256);
    const shard = validated.slice(0, 2);
    return join(this.artifactsDir, shard, validated);
  }

  private async writeBlobAtomically(content: Uint8Array): Promise<string> {
    const sha256 = createHash("sha256").update(content).digest("hex");
    const targetPath = this.blobPath(sha256);
    const shardDir = dirname(targetPath);

    await mkdir(shardDir, { recursive: true });

    // Content-addressed blobs are immutable; skip rewriting if already stored.
    try {
      const existing = await stat(targetPath);
      if (existing.isFile() && existing.size === content.byteLength) {
        return sha256;
      }
    } catch (error) {
      if (!isErrnoException(error) || error.code !== "ENOENT") {
        throw error;
      }
    }

    const tmpName = `tmp-${randomBytes(12).toString("hex")}`;
    const tmpPath = join(shardDir, tmpName);
    try {
      await writeFile(tmpPath, content);
      try {
        await rename(tmpPath, targetPath);
      } catch (renameError) {
        // On Windows/concurrent writers, if the identical target already landed, accept it.
        const existing = await stat(targetPath).catch(() => null);
        if (existing?.isFile() && existing.size === content.byteLength) {
          await unlink(tmpPath).catch(() => undefined);
          return sha256;
        }
        throw renameError;
      }
      return sha256;
    } catch (error) {
      await unlink(tmpPath).catch(() => undefined);
      throw error;
    }
  }

  async putFromFile(input: PutArtifactFromFileInput): Promise<ArtifactRecord> {
    let content: Buffer;
    try {
      content = await readFile(input.sourcePath);
    } catch (error) {
      if (isErrnoException(error) && error.code === "ENOENT") {
        throw new WorkError(
          "work/artifact-not-found",
          `Source artifact file not found: ${input.sourcePath}`,
          { sourcePath: input.sourcePath },
          { cause: error },
        );
      }
      throw wrapFsError("putFromFile(read)", error);
    }

    try {
      const sha256 = await this.writeBlobAtomically(content);
      const mimeType = input.mimeType
        ?? inferMimeType(input.name, input.sourcePath);
      return {
        id: input.id,
        itemId: input.itemId,
        deliveryId: input.deliveryId,
        name: input.name,
        mimeType,
        sizeBytes: content.byteLength,
        sha256,
        sourcePath: input.sourcePath,
        createdAt: input.createdAt,
      };
    } catch (error) {
      throw wrapFsError("putFromFile(write)", error);
    }
  }

  async putFromBuffer(
    input: PutArtifactFromBufferInput,
  ): Promise<ArtifactRecord> {
    try {
      const sha256 = await this.writeBlobAtomically(input.content);
      const sourcePath = input.sourcePath ?? null;
      const mimeType = input.mimeType ?? inferMimeType(input.name, sourcePath);
      return {
        id: input.id,
        itemId: input.itemId,
        deliveryId: input.deliveryId,
        name: input.name,
        mimeType,
        sizeBytes: input.content.byteLength,
        sha256,
        sourcePath,
        createdAt: input.createdAt,
      };
    } catch (error) {
      throw wrapFsError("putFromBuffer", error);
    }
  }

  async readContent(sha256: string): Promise<Uint8Array> {
    const path = this.blobPath(sha256);
    try {
      return await readFile(path);
    } catch (error) {
      if (isErrnoException(error) && error.code === "ENOENT") {
        throw new WorkError(
          "work/artifact-not-found",
          `Artifact content not found for sha256 ${sha256}`,
          { sha256 },
          { cause: error },
        );
      }
      throw wrapFsError("readContent", error);
    }
  }

  async exportToFile(sha256: string, destPath: string): Promise<void> {
    const sourceBlobPath = this.blobPath(sha256);
    try {
      await stat(sourceBlobPath);
    } catch (error) {
      if (isErrnoException(error) && error.code === "ENOENT") {
        throw new WorkError(
          "work/artifact-not-found",
          `Artifact content not found for sha256 ${sha256}`,
          { sha256 },
          { cause: error },
        );
      }
      throw wrapFsError("exportToFile(stat)", error);
    }

    const destDir = dirname(destPath);
    const tmpDest = join(
      destDir,
      `tmp-${randomBytes(12).toString("hex")}`,
    );
    try {
      await mkdir(destDir, { recursive: true });
      await copyFile(sourceBlobPath, tmpDest);
      await rename(tmpDest, destPath);
    } catch (error) {
      await unlink(tmpDest).catch(() => undefined);
      throw wrapFsError("exportToFile(copy)", error);
    }
  }

  async deleteUnreferenced(
    referencedSha256s: ReadonlySet<string>,
  ): Promise<number> {
    let shardEntries;
    try {
      shardEntries = await readdir(this.artifactsDir, { withFileTypes: true });
    } catch (error) {
      if (isErrnoException(error) && error.code === "ENOENT") {
        return 0;
      }
      throw wrapFsError("deleteUnreferenced(readdir)", error);
    }

    let deletedCount = 0;
    try {
      for (const shardEntry of shardEntries) {
        if (!shardEntry.isDirectory() || !/^[0-9a-f]{2}$/.test(shardEntry.name)) {
          continue;
        }
        const shardPath = join(this.artifactsDir, shardEntry.name);
        const files = await readdir(shardPath, { withFileTypes: true });
        let remaining = 0;

        for (const fileEntry of files) {
          if (!fileEntry.isFile()) {
            remaining += 1;
            continue;
          }
          // Skip in-flight temporary files so concurrent writes are never clobbered.
          if (!SHA256_HEX_RE.test(fileEntry.name)) {
            remaining += 1;
            continue;
          }
          if (referencedSha256s.has(fileEntry.name)) {
            remaining += 1;
            continue;
          }
          try {
            await unlink(join(shardPath, fileEntry.name));
            deletedCount += 1;
          } catch (unlinkError) {
            if (!isErrnoException(unlinkError) || unlinkError.code !== "ENOENT") {
              throw unlinkError;
            }
          }
        }

        if (remaining === 0) {
          await rmdir(shardPath).catch(() => undefined);
        }
      }
      return deletedCount;
    } catch (error) {
      throw wrapFsError("deleteUnreferenced", error);
    }
  }
}
