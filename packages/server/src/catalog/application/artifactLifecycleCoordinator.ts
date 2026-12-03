import type {
  ArtifactLink,
  ArtifactRecord,
  CatalogSchemaVersion,
} from "@btc/shared";
import type {
  ArtifactExpectation,
  ArtifactIntegrityResult,
  ArtifactStore,
  PendingArtifactFailure,
  SqliteConnectionPort,
  SqliteExecutorPort,
} from "../ports";
import {
  ArtifactMetadataRepository,
  type ArtifactInvalidationResult,
} from "../infrastructure/sqlite";

export type ArtifactLifecycleErrorCode =
  | "artifact_not_found"
  | "artifact_not_pending"
  | "artifact_integrity_failed"
  | "artifact_metadata_partial_failure"
  | "artifact_marker_partial_failure"
  | "artifact_quarantine_partial_failure"
  | "artifact_invalid_sweep_limit";

export interface ArtifactLifecycleFailureMetadata {
  readonly phase: "metadata" | "activation_marker" | "quarantine" | "sweep";
  readonly artifactId: string | null;
  readonly storeKey: string;
  readonly safeState: "unlinked_pending" | "pending" | "active" | "failed" | "quarantined";
  readonly recoverable: boolean;
  readonly causeCode: string;
}

export class ArtifactLifecycleError extends Error {
  constructor(
    readonly code: ArtifactLifecycleErrorCode,
    message: string,
    readonly metadata: ArtifactLifecycleFailureMetadata,
    options?: ErrorOptions,
  ) {
    super(message, options);
    this.name = "ArtifactLifecycleError";
  }
}

export interface ArtifactLinkRequest extends Omit<ArtifactLink, "artifact_id"> {}

export interface StoreAndActivateArtifactRequest {
  readonly schemaVersion: CatalogSchemaVersion;
  readonly artifactId: string;
  readonly mediaType: string;
  readonly createdAt: string;
  readonly bytes: AsyncIterable<Uint8Array>;
  readonly expectation: ArtifactExpectation;
  /** The provenance row must already exist when this direct link is supplied. */
  readonly link?: ArtifactLinkRequest;
  /**
   * Runs after checksum verification with pending artifact metadata available and before activation.
   * It may atomically append attempt/provenance metadata and return the link to activate.
   */
  readonly prepareActivation?: (
    artifact: ArtifactRecord,
    transaction: SqliteExecutorPort,
  ) => ArtifactLinkRequest | undefined;
}

export interface ArtifactActivationResult {
  readonly artifact: ArtifactRecord;
  readonly reusedActiveMetadata: boolean;
}

export interface ArtifactRecoveryResult {
  readonly artifact: ArtifactRecord;
  readonly action: "activated" | "already_active" | "failed_missing" | "already_failed" | "already_quarantined";
  readonly invalidatedGeometryRecordIds: readonly string[];
}

export interface ArtifactSweepRequest {
  readonly before: string;
  readonly limit: number;
}

export interface ArtifactSweepResult {
  readonly examined: number;
  readonly deleted: readonly string[];
  readonly preserved: readonly string[];
  readonly failed: readonly { readonly storeKey: string; readonly code: string }[];
}

export interface ArtifactLifecycleCoordinatorOptions {
  readonly store: ArtifactStore;
  readonly connection: SqliteConnectionPort;
  readonly maxSweepBatch: number;
  readonly now?: () => Date;
}

function causeCode(error: unknown): string {
  if (typeof error === "object" && error !== null && "code" in error
      && typeof (error as { code?: unknown }).code === "string") {
    return (error as { code: string }).code;
  }
  return error instanceof Error ? error.name : "unknown_error";
}

/**
 * Coordinates, but cannot make atomic, the filesystem and SQLite boundaries. Every split outcome
 * leaves either pending bytes, inactive metadata, or quarantined metadata so a retry can converge.
 */
export class ArtifactLifecycleCoordinator {
  private readonly metadata: ArtifactMetadataRepository;
  private readonly now: () => Date;
  private queue: Promise<void> = Promise.resolve();

  constructor(private readonly options: ArtifactLifecycleCoordinatorOptions) {
    if (!Number.isSafeInteger(options.maxSweepBatch) || options.maxSweepBatch <= 0) {
      throw new ArtifactLifecycleError(
        "artifact_invalid_sweep_limit",
        "Artifact sweep maximum must be a positive safe integer",
        {
          phase: "sweep", artifactId: null, storeKey: "sha256:" + "0".repeat(64),
          safeState: "failed", recoverable: false, causeCode: "invalid_limit",
        },
      );
    }
    this.metadata = new ArtifactMetadataRepository(options.connection);
    this.now = options.now ?? (() => new Date());
  }

  storeAndActivate(request: StoreAndActivateArtifactRequest): Promise<ArtifactActivationResult> {
    return this.serialized(async () => {
      const stored = await this.options.store.put(request.bytes, request.expectation);
      const active = this.metadata.getActiveByChecksum(stored.sha256);
      if (active !== null) {
        const integrity = await this.options.store.verify(active.store_key, {
          sha256: active.sha256,
          byteSize: active.byte_size,
        });
        if (integrity.status !== "valid") {
          await this.handleIntegrityFailure(active, integrity);
        }
        this.options.connection.transaction("immediate", (transaction) => {
          const preparedLink = request.prepareActivation?.(active, transaction);
          const link = preparedLink ?? request.link;
          if (link !== undefined) {
            this.metadata.addLink({ ...link, artifact_id: active.id }, transaction);
          }
        });
        await this.clearPendingMarker(active, "active");
        return { artifact: active, reusedActiveMetadata: true };
      }

      const pending = {
        schema_version: request.schemaVersion,
        id: request.artifactId,
        sha256: stored.sha256,
        byte_size: stored.byteSize,
        media_type: request.mediaType,
        store_key: stored.storeKey,
        state: "pending",
        created_at: request.createdAt,
        quarantine_reason: null,
      } as const satisfies ArtifactRecord;

      try {
        this.metadata.save(pending);
      } catch (error) {
        await this.notePendingFailure(stored.storeKey, "metadata", causeCode(error));
        throw new ArtifactLifecycleError(
          "artifact_metadata_partial_failure",
          "Artifact bytes are pending but metadata could not be committed",
          {
            phase: "metadata", artifactId: request.artifactId, storeKey: stored.storeKey,
            safeState: "unlinked_pending", recoverable: true, causeCode: causeCode(error),
          },
          { cause: error },
        );
      }

      const artifact = await this.activatePending(pending.id, request.link, request.prepareActivation);
      return { artifact, reusedActiveMetadata: false };
    });
  }

  recover(artifactId: string, link?: ArtifactLinkRequest): Promise<ArtifactRecoveryResult> {
    return this.serialized(async () => {
      const artifact = this.requireArtifact(artifactId);
      if (artifact.state === "failed") {
        return { artifact, action: "already_failed", invalidatedGeometryRecordIds: [] };
      }
      if (artifact.state === "quarantined") {
        await this.options.store.quarantine(artifact.store_key, artifact.quarantine_reason ?? "integrity_failed");
        return { artifact, action: "already_quarantined", invalidatedGeometryRecordIds: [] };
      }

      const integrity = await this.options.store.verify(artifact.store_key, {
        sha256: artifact.sha256,
        byteSize: artifact.byte_size,
      });
      if (integrity.status !== "valid") {
        if (artifact.state === "pending" && integrity.status === "missing") {
          const invalidated = this.metadata.markFailedAndInvalidate(artifact.id);
          await this.options.store.deletePending(artifact.store_key).catch(() => false);
          return {
            artifact: invalidated.artifact,
            action: "failed_missing",
            invalidatedGeometryRecordIds: invalidated.invalidatedGeometryRecordIds,
          };
        }
        const invalidated = await this.handleIntegrityFailure(artifact, integrity);
        throw this.integrityError(invalidated.artifact, integrity);
      }

      if (artifact.state === "active") {
        if (link !== undefined) {
          this.options.connection.transaction("immediate", (transaction) => {
            this.metadata.addLink({ ...link, artifact_id: artifact.id }, transaction);
          });
        }
        await this.clearPendingMarker(artifact, "active");
        return { artifact, action: "already_active", invalidatedGeometryRecordIds: [] };
      }

      const activated = await this.activatePending(artifact.id, link);
      return { artifact: activated, action: "activated", invalidatedGeometryRecordIds: [] };
    });
  }

  verifyActive(artifactId: string): Promise<ArtifactRecord> {
    return this.serialized(async () => {
      const artifact = this.requireArtifact(artifactId);
      if (artifact.state !== "active") {
        throw new ArtifactLifecycleError(
          "artifact_not_pending",
          `Artifact ${artifact.id} is not active`,
          {
            phase: "metadata", artifactId: artifact.id, storeKey: artifact.store_key,
            safeState: artifact.state, recoverable: artifact.state === "pending", causeCode: "not_active",
          },
        );
      }
      const integrity = await this.options.store.verify(artifact.store_key, {
        sha256: artifact.sha256,
        byteSize: artifact.byte_size,
      });
      if (integrity.status !== "valid") {
        const invalidated = await this.handleIntegrityFailure(artifact, integrity);
        throw this.integrityError(invalidated.artifact, integrity);
      }
      return artifact;
    });
  }

  /** Quarantines structurally invalid bytes and invalidates every dependent viewer projection. */
  quarantineInvalid(artifactId: string, reason: string): Promise<ArtifactInvalidationResult> {
    return this.serialized(async () => {
      const artifact = this.requireArtifact(artifactId);
      if (artifact.state === "quarantined") {
        await this.options.store.quarantine(artifact.store_key, artifact.quarantine_reason ?? reason);
        return { artifact, invalidatedGeometryRecordIds: [] };
      }
      if (artifact.state === "failed") {
        return { artifact, invalidatedGeometryRecordIds: [] };
      }
      const invalidated = this.metadata.quarantineAndInvalidate(artifact.id, reason);
      try {
        await this.options.store.quarantine(artifact.store_key, reason);
      } catch (error) {
        throw new ArtifactLifecycleError(
          "artifact_quarantine_partial_failure",
          "Artifact metadata and dependent projections are quarantined, but physical quarantine needs retry",
          {
            phase: "quarantine", artifactId: artifact.id, storeKey: artifact.store_key,
            safeState: "quarantined", recoverable: true, causeCode: causeCode(error),
          },
          { cause: error },
        );
      }
      return invalidated;
    });
  }

  sweepUnlinkedPending(request: ArtifactSweepRequest): Promise<ArtifactSweepResult> {
    return this.serialized(async () => {
      if (!Number.isSafeInteger(request.limit) || request.limit <= 0
          || request.limit > this.options.maxSweepBatch) {
        throw new ArtifactLifecycleError(
          "artifact_invalid_sweep_limit",
          `Artifact sweep limit must be between 1 and ${this.options.maxSweepBatch}`,
          {
            phase: "sweep", artifactId: null, storeKey: "sha256:" + "0".repeat(64),
            safeState: "failed", recoverable: false, causeCode: "invalid_limit",
          },
        );
      }
      const candidates = await this.options.store.listPending(request);
      const deleted: string[] = [];
      const preserved: string[] = [];
      const failed: Array<{ storeKey: string; code: string }> = [];

      for (const candidate of candidates) {
        const claim = this.metadata.claimStaleUnlinkedPending(candidate.storeKey, request.before);
        if (claim.disposition === "preserve") {
          preserved.push(candidate.storeKey);
          if (claim.reason === "active") {
            await this.options.store.markActive(candidate.storeKey);
          }
          continue;
        }
        try {
          await this.options.store.deletePending(candidate.storeKey);
          deleted.push(candidate.storeKey);
        } catch (error) {
          const code = causeCode(error);
          failed.push({ storeKey: candidate.storeKey, code });
          await this.notePendingFailure(candidate.storeKey, "sweep", code);
        }
      }
      return { examined: candidates.length, deleted, preserved, failed };
    });
  }

  private async activatePending(
    artifactId: string,
    link?: ArtifactLinkRequest,
    prepareActivation?: (
      artifact: ArtifactRecord,
      transaction: SqliteExecutorPort,
    ) => ArtifactLinkRequest | undefined,
  ): Promise<ArtifactRecord> {
    const artifact = this.requireArtifact(artifactId);
    if (artifact.state === "active") {
      await this.clearPendingMarker(artifact, "active");
      return artifact;
    }
    if (artifact.state !== "pending") {
      throw new ArtifactLifecycleError(
        "artifact_not_pending",
        `Artifact ${artifact.id} cannot be activated from ${artifact.state}`,
        {
          phase: "metadata", artifactId: artifact.id, storeKey: artifact.store_key,
          safeState: artifact.state, recoverable: false, causeCode: "invalid_state",
        },
      );
    }

    const integrity = await this.options.store.verify(artifact.store_key, {
      sha256: artifact.sha256,
      byteSize: artifact.byte_size,
    });
    if (integrity.status !== "valid") {
      if (integrity.status === "missing") {
        const failed = this.metadata.markFailedAndInvalidate(artifact.id);
        throw this.integrityError(failed.artifact, integrity);
      }
      const invalidated = await this.handleIntegrityFailure(artifact, integrity);
      throw this.integrityError(invalidated.artifact, integrity);
    }

    let active: ArtifactRecord;
    try {
      active = this.options.connection.transaction("immediate", (transaction) => {
        const preparedLink = prepareActivation?.(artifact, transaction);
        const next = this.metadata.activate(artifact.id, transaction);
        const activationLink = preparedLink ?? link;
        if (activationLink !== undefined) {
          this.metadata.addLink({ ...activationLink, artifact_id: artifact.id }, transaction);
        }
        return next;
      });
    } catch (error) {
      await this.notePendingFailure(artifact.store_key, "metadata", causeCode(error));
      throw new ArtifactLifecycleError(
        "artifact_metadata_partial_failure",
        "Verified bytes remain pending because activation metadata could not be committed",
        {
          phase: "metadata", artifactId: artifact.id, storeKey: artifact.store_key,
          safeState: "pending", recoverable: true, causeCode: causeCode(error),
        },
        { cause: error },
      );
    }

    await this.clearPendingMarker(active, "active");
    return active;
  }

  private async clearPendingMarker(artifact: ArtifactRecord, safeState: "active"): Promise<void> {
    try {
      await this.options.store.markActive(artifact.store_key);
    } catch (error) {
      await this.notePendingFailure(artifact.store_key, "activation_marker", causeCode(error));
      throw new ArtifactLifecycleError(
        "artifact_marker_partial_failure",
        "Artifact metadata is active and verified, but its pending storage marker needs reconciliation",
        {
          phase: "activation_marker", artifactId: artifact.id, storeKey: artifact.store_key,
          safeState, recoverable: true, causeCode: causeCode(error),
        },
        { cause: error },
      );
    }
  }

  private async handleIntegrityFailure(
    artifact: ArtifactRecord,
    integrity: Exclude<ArtifactIntegrityResult, { status: "valid" }>,
  ): Promise<ArtifactInvalidationResult> {
    const reason = integrity.status === "missing" ? "integrity_missing" : "integrity_checksum_or_size_mismatch";
    const invalidated = this.metadata.quarantineAndInvalidate(artifact.id, reason);
    try {
      await this.options.store.quarantine(artifact.store_key, reason);
    } catch (error) {
      throw new ArtifactLifecycleError(
        "artifact_quarantine_partial_failure",
        "Artifact metadata and dependent projections are quarantined, but physical quarantine needs retry",
        {
          phase: "quarantine", artifactId: artifact.id, storeKey: artifact.store_key,
          safeState: "quarantined", recoverable: true, causeCode: causeCode(error),
        },
        { cause: error },
      );
    }
    return invalidated;
  }

  private integrityError(
    artifact: ArtifactRecord,
    integrity: Exclude<ArtifactIntegrityResult, { status: "valid" }>,
  ): ArtifactLifecycleError {
    return new ArtifactLifecycleError(
      "artifact_integrity_failed",
      `Artifact ${artifact.id} failed ${integrity.status} integrity verification`,
      {
        phase: "quarantine", artifactId: artifact.id, storeKey: artifact.store_key,
        safeState: artifact.state === "failed" ? "failed" : "quarantined",
        recoverable: false, causeCode: `integrity_${integrity.status}`,
      },
    );
  }

  private requireArtifact(id: string): ArtifactRecord {
    const artifact = this.metadata.getById(id);
    if (artifact === null) {
      throw new ArtifactLifecycleError(
        "artifact_not_found",
        `Artifact ${id} was not found`,
        {
          phase: "metadata", artifactId: id, storeKey: "sha256:" + "0".repeat(64),
          safeState: "failed", recoverable: false, causeCode: "not_found",
        },
      );
    }
    return artifact;
  }

  private async notePendingFailure(
    storeKey: string,
    phase: PendingArtifactFailure["phase"],
    code: string,
  ): Promise<void> {
    await this.options.store.recordPendingFailure(storeKey, {
      phase,
      code,
      occurredAt: this.now().toISOString(),
    }).catch(() => undefined);
  }

  private serialized<T>(operation: () => Promise<T>): Promise<T> {
    const result = this.queue.then(operation, operation);
    this.queue = result.then(() => undefined, () => undefined);
    return result;
  }
}
