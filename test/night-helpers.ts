/** A fake clock: `sleep` moves time forward at once, so a night of waits runs in milliseconds. */
export function fakeClock(start = "2026-12-21T10:00:00Z") {
  let t = Date.parse(start);
  const sleeps: number[] = [];
  return {
    now: () => t,
    date: () => new Date(t),
    sleeps,
    advance: (ms: number) => {
      t += ms;
    },
    sleep: async (ms: number): Promise<void> => {
      sleeps.push(ms);
      t += ms;
    },
  };
}

export type FakeClock = ReturnType<typeof fakeClock>;
