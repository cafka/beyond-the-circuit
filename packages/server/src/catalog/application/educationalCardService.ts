import type {
  CatalogSchemaVersion,
  EducationalCardLocale,
  EducationalCardProjection,
} from "@btc/shared";
import {
  EducationalCardCompiler,
  type EducationalCardCompilationInput,
  type EvidenceResolutionResult,
} from "../domain";
import {
  EducationRepository,
  EvidenceRepository,
  SourceRepository,
} from "../infrastructure/sqlite";
import type { SqliteConnectionPort, SqliteExecutorPort } from "../ports";

export interface CompileEducationalCardRequest {
  readonly analysisVersionId: string;
  readonly schemaVersion: CatalogSchemaVersion;
  readonly cardId: string;
  readonly componentId: string;
  readonly componentName: string;
  readonly locale: EducationalCardLocale;
  readonly resolution: Pick<EvidenceResolutionResult, "activeAttributes">;
  readonly coverageIsPartial?: boolean;
}

/** Connects the pure compiler to resolver output and card persistence. */
export class EducationalCardService {
  constructor(
    private readonly connection: SqliteConnectionPort,
    private readonly compiler: EducationalCardCompiler = new EducationalCardCompiler(),
  ) {}

  compileAndSave(
    request: CompileEducationalCardRequest,
    transaction?: SqliteExecutorPort,
  ): EducationalCardProjection {
    const compile = (executor: SqliteExecutorPort): EducationalCardProjection => {
      const evidenceRepository = new EvidenceRepository(this.connection);
      const sourceRepository = new SourceRepository(this.connection);
      const educationRepository = new EducationRepository(this.connection);
      const claims = evidenceRepository.listClaims(request.analysisVersionId, executor);
      const sources = sourceRepository.listByAnalysis(request.analysisVersionId, executor)
        .map((aggregate) => aggregate.source);
      const contradictions = evidenceRepository.listContradictions(request.analysisVersionId, executor);
      const input: EducationalCardCompilationInput = {
        schemaVersion: request.schemaVersion,
        cardId: request.cardId,
        componentId: request.componentId,
        componentName: request.componentName,
        locale: request.locale,
        activeAttributes: request.resolution.activeAttributes,
        claimAttributes: claims.map((claim) => claim.attribute),
        evidenceRecords: claims.flatMap((claim) => claim.evidenceRecords),
        sources,
        contradictions,
        ...(request.coverageIsPartial === undefined
          ? {}
          : { coverageIsPartial: request.coverageIsPartial }),
      };
      const projection = this.compiler.compile(input);
      educationRepository.saveCard(projection.card, executor);
      return projection;
    };

    return transaction === undefined
      ? this.connection.transaction("immediate", compile)
      : compile(transaction);
  }
}
