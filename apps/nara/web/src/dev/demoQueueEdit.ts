type Projection = Record<string, unknown>;

function bump(projection: Projection): Projection {
  const snapshot = projection.queueSnapshot as { host: string; sequence: number } | undefined;
  return snapshot
    ? { ...projection, queueSnapshot: { host: snapshot.host, sequence: snapshot.sequence + 1 } }
    : projection;
}

export function setDemoQueueEditLock(
  projection: Projection,
  clientId: string,
  locked: boolean,
): Projection {
  const held = Array.isArray(projection.queueEditLocks)
    ? (projection.queueEditLocks as string[])
    : [];
  const others = held.filter((id) => id !== clientId);
  return bump({ ...projection, queueEditLocks: locked ? [...others, clientId] : others });
}

export function removeDemoQueuedInput(
  projection: Projection,
  clientId: string,
): { projection: Projection; removed: boolean } {
  const queue = Array.isArray(projection.pendingQueue)
    ? (projection.pendingQueue as { clientId: string }[])
    : [];
  const pendingQueue = queue.filter((item) => item.clientId !== clientId);
  if (pendingQueue.length === queue.length) return { projection, removed: false };
  return {
    projection: setDemoQueueEditLock({ ...projection, pendingQueue }, clientId, false),
    removed: true,
  };
}
