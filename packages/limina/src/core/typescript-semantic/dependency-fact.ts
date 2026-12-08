import type { NativeEvidenceOrigin } from '../../domain/analysis/native-context';
import type { NativeCoverage } from '../../domain/analysis/native-coverage';
import type { NativeCompilationObligation } from '../../domain/analysis/native-obligation';
import type {
  DeclarationReferenceRequirement,
  ProjectReferenceRedirect,
} from '../dependency-semantics';
import type { TypeEvidence } from '../type-evidence/cache';
import type { TypeScriptSemanticResolution } from './contracts';
export type { DeclarationReferenceRequirement } from '../dependency-semantics';

export interface NativeDependencyFact {
  nativeEvidence?: {
    requestId: string;
    origin: NativeEvidenceOrigin;
    coverage: NativeCoverage | null;
    obligation: NativeCompilationObligation | null;
  };
  eligibility?: { governance: boolean; expansion: boolean };
  admission: 'admitted' | 'excluded' | 'unresolved';
  referenceRequirement: DeclarationReferenceRequirement | null;
  resolution: TypeScriptSemanticResolution;
  typeEvidence?: TypeEvidence;
  redirect?: ProjectReferenceRedirect;
}
