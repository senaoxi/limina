export interface ArtifactByteSource {
  chunks(): Iterable<string | Uint8Array>;
}

export interface BoundArtifactByteSource extends ArtifactByteSource {
  assertCurrent?(): void;
  verify(chunks: Iterable<string | Uint8Array>): void;
}

export type ArtifactRevisionContent =
  | string
  | Uint8Array
  | ArtifactByteSource
  | null;
