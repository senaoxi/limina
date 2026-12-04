import { reserveEvidenceBytes } from '../../utils/evidence-budget';
import { compareDependencyEdges } from './dependency-edge-order';
import type { GeneratedDependencyEdge } from './types';

const pageSize = 2048;

export function mergeManifestEdges(edges: GeneratedDependencyEdge[]): void {
  if (
    edges.every(
      (edge, index) =>
        index === 0 || compareDependencyEdges(edges[index - 1]!, edge) <= 0,
    )
  )
    return;

  const reservation = reserveEvidenceBytes(
    'merge',
    (edges.length + Math.min(pageSize, edges.length)) * 8,
  );
  try {
    let pages = new Uint32Array(edges.length);
    let merged = new Uint32Array(edges.length);
    const compare = (left: number, right: number) =>
      compareDependencyEdges(edges[left]!, edges[right]!) || left - right;
    for (let index = 0; index < edges.length; index++) pages[index] = index;
    for (let start = 0; start < edges.length; start += pageSize)
      pages.subarray(start, start + pageSize).sort(compare);
    for (let width = pageSize; width < edges.length; width *= 2) {
      for (let base = 0; base < edges.length; base += width * 2) {
        const middle = Math.min(base + width, edges.length);
        const end = Math.min(base + width * 2, edges.length);
        let left = base;
        let right = middle;
        for (let offset = base; offset < end; offset++) {
          const isTakeLeft =
            right === end ||
            (left < middle && compare(pages[left]!, pages[right]!) <= 0);
          merged[offset] = pages[isTakeLeft ? left++ : right++]!;
        }
      }
      const previous = pages;
      pages = merged;
      merged = previous;
    }
    for (let index = 0; index < edges.length; index++) {
      const first = edges[index]!;
      let destination = index;
      while (pages[destination] !== index) {
        const source = pages[destination]!;
        pages[destination] = destination;
        edges[destination] = edges[source]!;
        destination = source;
      }
      pages[destination] = destination;
      edges[destination] = first;
    }
  } finally {
    reservation.release();
  }
}
