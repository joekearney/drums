import lelandWoff2Url from '@vexflow-fonts/leland/leland.woff2?url';

export type VexFlowCore = typeof import('vexflow/core');

let loaderPromise: Promise<VexFlowCore> | null = null;

/**
 * Lazy-loads VexFlow v5 (`vexflow/core`) and registers the locally bundled
 * Leland SMuFL font (SIL OFL 1.1) once per session.
 */
export function loadVexFlow(): Promise<VexFlowCore> {
  if (!loaderPromise) {
    loaderPromise = (async () => {
      const vf = await import('vexflow/core');
      await vf.Font.load('Leland', lelandWoff2Url);
      vf.VexFlow.setFonts('Leland');
      return vf;
    })().catch((err: unknown) => {
      loaderPromise = null;
      throw err;
    });
  }
  return loaderPromise;
}
