export const INPUT_GROWTH = 16;
export const LINEAR_SLACK = 2;
export const TIMER_FLOOR_MS = 2;

export function fastestRunMs(run: () => unknown, runs = 3): number {
  return Math.min(
    ...Array.from({ length: runs }, () => {
      const start = performance.now();
      run();
      return performance.now() - start;
    }),
  );
}

export function scalingBudgetMs(run: (size: number) => unknown, baseSize: number): {
  readonly grownMs: number;
  readonly budgetMs: number;
} {
  const baseMs = Math.max(fastestRunMs(() => run(baseSize)), TIMER_FLOOR_MS);
  return {
    grownMs: fastestRunMs(() => run(baseSize * INPUT_GROWTH)),
    budgetMs: baseMs * INPUT_GROWTH * LINEAR_SLACK,
  };
}
