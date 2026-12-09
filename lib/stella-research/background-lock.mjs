/** One background model job at a time (insight runner, library maintenance). Conversation priority is the caller's isBusy(). */
export function createBackgroundLock() {
  let holder = null;
  return {
    tryAcquire(name) {
      if (holder) return null;
      const mine = holder = { name };
      return () => { if (holder === mine) holder = null; };
    },
    held: () => holder?.name || null
  };
}
