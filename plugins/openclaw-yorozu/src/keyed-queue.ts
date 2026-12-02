export type KeyedQueue = (key: string, task: () => Promise<void> | void) => Promise<void>;

export function keyedQueue(onError: (error: unknown) => void): KeyedQueue {
  const tails = new Map<string, Promise<void>>();
  return (key, task) => {
    const next = (tails.get(key) ?? Promise.resolve()).then(task).catch(onError);
    tails.set(key, next);
    void next.then(() => {
      if (tails.get(key) === next) tails.delete(key);
    });
    return next;
  };
}

export function inOrderAcks(ack: (seq: number) => void): { take(seq: number): void; done(seq: number): void } {
  const open: number[] = [];
  const finished = new Set<number>();
  return {
    take: (seq) => void open.push(seq),
    done(seq) {
      finished.add(seq);
      let top: number | undefined;
      while (open.length && finished.has(open[0]!)) {
        top = open.shift()!;
        finished.delete(top);
      }
      if (top !== undefined) ack(top);
    },
  };
}
