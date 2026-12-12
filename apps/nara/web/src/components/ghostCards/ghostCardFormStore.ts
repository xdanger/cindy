import type { GhostCardLocalClick } from '@cindy/maker-shared/ghost-card-action';
import {
  mergeGhostCardFormValues,
  releaseGhostCardFormDelivery,
  trackGhostCardFormDelivery,
} from '@cindy/maker-shared/ghost-card-form';
import {
  registerGhostCardStoreResetListener,
  registerGhostCardUnavailableListener,
} from '../../ghostCards/ghostCardCache';
import {
  createGhostCardLeaseController,
  GhostCardDispatchCancelledError,
  type GhostCardLeaseController,
} from './ghostCardLease';

export const FORM_CHANGE_DEBOUNCE_MS = 250;
const MAX_IDLE_UNMOUNTED_SESSIONS = 32;

const HEADLESS_LEASE_CALLBACKS = {
  onNotification: () => undefined,
  onConfirm: () => undefined,
  onModelPicker: () => undefined,
};

interface SentEchoEntry {
  value: string;
  seq: number;
}

interface DirtyFieldState {
  gen: number;
  sentQueue: SentEchoEntry[];
}

interface PendingDebounce {
  timer: ReturnType<typeof setTimeout>;
  resolve: (ok: boolean) => void;
  promise: Promise<boolean>;
  changeActionId: string;
  expectedFormKey: string;
}

export interface GhostCardFormViewBinding {
  getLease: () => GhostCardLeaseController | null;
  isOnline: () => boolean;
  isVisible: () => boolean;
}

export interface GhostCardFormHostSyncInput {
  pluginId: string | undefined;
  formKey: string;
  changeAction: string | undefined;
  values: Record<string, string>;
  signature: string;
  revision: string;
  online: boolean;
  readOnly: boolean;
  retired: boolean;
}

export interface GhostCardFormSessionSnapshot {
  formKey: string;
  values: Record<string, string>;
  syncError: boolean;
  changePending: boolean;
  attachPending: boolean;
  unconfirmedChange: boolean;
  submitBlocked: boolean;
  inFlightClick: GhostCardLocalClick | null;
  localClick: GhostCardLocalClick | null;
}

function mergeHostSnapshot(
  local: Record<string, string>,
  prevHost: Record<string, string>,
  nextHost: Record<string, string>,
  dirtyFields: Map<string, DirtyFieldState>,
  ackedGen: number,
  hasChangeAction: boolean,
): Record<string, string> {
  const merged = mergeGhostCardFormValues(local, prevHost, nextHost);
  for (const [fieldName, state] of [...dirtyFields.entries()]) {
    if (!(fieldName in nextHost)) {
      dirtyFields.delete(fieldName);
      continue;
    }
    const nextVal = nextHost[fieldName]!;
    const prevVal = prevHost[fieldName];
    const localVal = local[fieldName];
    const hostChanged = nextVal !== prevVal;

    if (state.sentQueue.length > 0) {
      if (state.sentQueue[0]!.value === nextVal && (hostChanged || state.sentQueue.length === 1)) {
        state.sentQueue.shift();
      } else if (hostChanged) {
        const idx = state.sentQueue.findIndex((entry) => entry.value === nextVal);
        if (idx >= 0) {
          state.sentQueue.splice(0, idx + 1);
        } else if (state.gen <= ackedGen) {
          dirtyFields.delete(fieldName);
          merged[fieldName] = nextVal;
          continue;
        }
      }
    }

    if (state.gen > ackedGen) {
      if (!hasChangeAction && state.sentQueue.length === 0 && nextVal === localVal) {
        dirtyFields.delete(fieldName);
      } else if (localVal !== undefined) {
        merged[fieldName] = localVal;
      }
    } else if (state.sentQueue.length > 0) {
      if (localVal !== undefined) merged[fieldName] = localVal;
    } else if (nextVal === localVal) {
      dirtyFields.delete(fieldName);
    } else if (hostChanged) {
      dirtyFields.delete(fieldName);
      merged[fieldName] = nextVal;
    } else if (localVal !== undefined) {
      merged[fieldName] = localVal;
    }
  }
  return merged;
}

export class GhostCardFormSession {
  readonly sessionKey: string;
  readonly deviceId: string;
  readonly sessionId: string;
  readonly callId: string;
  readonly deliveryScope: string;

  private readonly onAttach: (sessionKey: string, session: GhostCardFormSession) => void;
  private readonly onPrune: (sessionKey: string) => void;
  private initialized = false;
  private hasAttached = false;
  private disposed = false;
  private pruneScheduled = false;
  private pluginId: string | undefined;
  private formKey = '';
  private changeAction: string | undefined;
  private hostValues: Record<string, string> = {};
  private hostSignature = '';
  private hostRevision = '';
  private values: Record<string, string> = {};
  private online = false;
  private hasOnlineView = false;
  private readOnly = false;
  private retired = false;
  private changeGen = 0;
  private ackedGen = 0;
  private sendSeq = 0;
  private unconfirmedChange = false;
  private syncError = false;
  private changePending = false;
  private attachPending = false;
  private inFlightActionClick: GhostCardLocalClick | null = null;
  private localActionClick: GhostCardLocalClick | null = null;
  private readonly activeChangeOps = new Set<object>();
  private readonly activeAttachOps = new Set<object>();
  private readonly submitBlockedViews = new Set<number>();
  private deliveryQueue: Promise<boolean> = Promise.resolve(true);
  private pendingDebounce: PendingDebounce | null = null;
  private readonly dirtyFields = new Map<string, DirtyFieldState>();
  private readonly views = new Map<number, GhostCardFormViewBinding>();
  private readonly listeners = new Set<() => void>();
  private snapshot: GhostCardFormSessionSnapshot = {
    formKey: '',
    values: {},
    syncError: false,
    changePending: false,
    attachPending: false,
    unconfirmedChange: false,
    submitBlocked: false,
    inFlightClick: null,
    localClick: null,
  };

  constructor(params: {
    sessionKey: string;
    deviceId: string;
    sessionId: string;
    callId: string;
    deliveryScope: string;
    onAttach: (sessionKey: string, session: GhostCardFormSession) => void;
    onPrune: (sessionKey: string) => void;
  }) {
    this.sessionKey = params.sessionKey;
    this.deviceId = params.deviceId;
    this.sessionId = params.sessionId;
    this.callId = params.callId;
    this.deliveryScope = params.deliveryScope;
    this.onAttach = params.onAttach;
    this.onPrune = params.onPrune;
  }

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };

  getSnapshot = (): GhostCardFormSessionSnapshot => this.snapshot;

  getValues(): Record<string, string> {
    return this.values;
  }

  getChangeGeneration(): number {
    return this.changeGen;
  }

  hasUnconfirmedChange(): boolean {
    return this.unconfirmedChange;
  }

  hasPendingChange(): boolean {
    return Boolean(this.pendingDebounce) || this.activeChangeOps.size > 0;
  }

  hasInFlightAction(): boolean {
    return this.inFlightActionClick !== null;
  }

  isSubmitBlocked(): boolean {
    return this.submitBlockedViews.size > 0;
  }

  setViewSubmitBlocked(viewId: number, blocked: boolean): void {
    const had = this.submitBlockedViews.has(viewId);
    if (had === blocked) return;
    if (blocked) {
      this.submitBlockedViews.add(viewId);
    } else {
      this.submitBlockedViews.delete(viewId);
    }
    this.publishSnapshot();
  }

  beginActionClick(click: GhostCardLocalClick): void {
    this.inFlightActionClick = click;
    this.localActionClick = click;
    this.publishSnapshot();
  }

  finishActionClick(click: GhostCardLocalClick, delivered: GhostCardLocalClick): void {
    if (this.inFlightActionClick !== click) return;
    this.inFlightActionClick = null;
    this.localActionClick =
      this.views.size > 0 && this.localActionClick === click ? delivered : null;
    this.publishSnapshot();
    this.maybePrune();
  }

  clearActionClick(click: GhostCardLocalClick): void {
    let changed = false;
    if (this.inFlightActionClick === click) {
      this.inFlightActionClick = null;
      changed = true;
    }
    if (this.localActionClick === click) {
      this.localActionClick = null;
      changed = true;
    }
    if (changed) {
      this.publishSnapshot();
      this.maybePrune();
    }
  }

  clearLocalActionClick(click: GhostCardLocalClick): void {
    if (this.localActionClick !== click) return;
    this.localActionClick = null;
    this.publishSnapshot();
    this.maybePrune();
  }

  isIdleUnmounted(): boolean {
    return (
      this.hasAttached &&
      this.views.size === 0 &&
      !this.pendingDebounce &&
      !this.changePending &&
      !this.attachPending &&
      !this.unconfirmedChange &&
      !this.inFlightActionClick
    );
  }

  private publishSnapshot(): void {
    this.snapshot = {
      formKey: this.formKey,
      values: this.values,
      syncError: this.syncError,
      changePending: this.changePending,
      attachPending: this.attachPending,
      unconfirmedChange: this.unconfirmedChange,
      submitBlocked: this.submitBlockedViews.size > 0,
      inFlightClick: this.inFlightActionClick,
      localClick: this.localActionClick,
    };
    for (const listener of [...this.listeners]) {
      listener();
    }
  }

  attachView(viewId: number, binding: GhostCardFormViewBinding): void {
    this.hasAttached = true;
    this.views.set(viewId, binding);
    if (!this.disposed) {
      this.onAttach(this.sessionKey, this);
    }
  }

  detachView(viewId: number): void {
    this.views.delete(viewId);
    const removedBlock = this.submitBlockedViews.delete(viewId);
    this.hasOnlineView = this.hasAttachedOnlineView();
    if (this.views.size > 0) {
      if (removedBlock) this.publishSnapshot();
      return;
    }
    if ((!this.inFlightActionClick && this.localActionClick) || removedBlock) {
      if (!this.inFlightActionClick) this.localActionClick = null;
      this.publishSnapshot();
    }
    if (this.retired) {
      this.cancelAndRelease();
      this.onPrune(this.sessionKey);
      return;
    }
    if (this.pendingDebounce) {
      void this.flush();
      return;
    }
    this.maybePrune();
    scheduleOverflowPrune();
  }

  retire(): void {
    this.retired = true;
    this.cancelAndRelease();
    this.publishSnapshot();
    if (this.views.size === 0) {
      this.onPrune(this.sessionKey);
    }
  }

  private pickActiveLease(): GhostCardLeaseController | null {
    for (const view of this.views.values()) {
      if (!view.isVisible()) continue;
      const lease = view.getLease();
      if (lease) return lease;
    }
    return null;
  }

  private hasAttachedOnlineView(): boolean {
    for (const view of this.views.values()) {
      if (view.isOnline()) return true;
    }
    return false;
  }

  private isCurrentlyOnline(): boolean {
    if (this.views.size === 0) return this.online;
    return this.hasAttachedOnlineView();
  }

  private cancelAndRelease(): void {
    const pending = this.pendingDebounce;
    if (pending) {
      clearTimeout(pending.timer);
      this.pendingDebounce = null;
      pending.resolve(false);
    }
    this.dirtyFields.clear();
    this.ackedGen = this.changeGen;
    this.unconfirmedChange = false;
    this.syncError = false;
    this.activeChangeOps.clear();
    this.submitBlockedViews.clear();
    this.changePending = false;
    this.inFlightActionClick = null;
    this.localActionClick = null;
    this.deliveryQueue = Promise.resolve(true);
    releaseGhostCardFormDelivery(this.deliveryScope, this.callId);
  }

  private recomputePending(): void {
    this.changePending = Boolean(this.pendingDebounce) || this.activeChangeOps.size > 0;
    this.attachPending = this.activeAttachOps.size > 0;
  }

  private canPruneNow(): boolean {
    return (
      this.hasAttached &&
      this.views.size === 0 &&
      !this.pendingDebounce &&
      !this.changePending &&
      !this.attachPending &&
      !this.unconfirmedChange &&
      !this.inFlightActionClick &&
      this.dirtyFields.size === 0
    );
  }

  private maybePrune(): void {
    if (!this.canPruneNow() || this.pruneScheduled) return;
    this.pruneScheduled = true;
    queueMicrotask(() => {
      this.pruneScheduled = false;
      if (!this.disposed && this.canPruneNow()) {
        releaseGhostCardFormDelivery(this.deliveryScope, this.callId);
        this.onPrune(this.sessionKey);
      }
    });
  }

  syncHost(input: GhostCardFormHostSyncInput): void {
    if (this.disposed) return;
    this.pluginId = input.pluginId;
    this.online = input.online;
    this.readOnly = input.readOnly;
    this.changeAction = input.changeAction;
    const becameRetired = input.retired && !this.retired;
    this.retired = input.retired;

    if (!this.initialized) {
      this.initialized = true;
      this.formKey = input.formKey;
      this.values = input.values;
      this.hostValues = input.values;
      this.hostSignature = input.signature;
      this.hostRevision = input.revision;
      this.publishSnapshot();
      return;
    }

    if (becameRetired || this.formKey !== input.formKey) {
      this.cancelAndRelease();
      this.formKey = input.formKey;
      this.values = input.values;
      this.hostValues = input.values;
      this.hostSignature = input.signature;
      this.hostRevision = input.revision;
      this.publishSnapshot();
      return;
    }

    if (input.signature !== this.hostSignature || input.revision !== this.hostRevision) {
      const merged = mergeHostSnapshot(
        this.values,
        this.hostValues,
        input.values,
        this.dirtyFields,
        this.ackedGen,
        Boolean(this.changeAction),
      );
      this.values = merged;
      this.hostValues = input.values;
      this.hostSignature = input.signature;
      this.hostRevision = input.revision;
      if (!this.unconfirmedChange && this.syncError) {
        this.syncError = false;
      }
      this.publishSnapshot();
      this.maybePrune();
    }
  }

  private registerDelivery(promise: Promise<boolean>): Promise<boolean> {
    let tracked!: Promise<boolean>;
    tracked = promise.then(
      (ok) => {
        if (ok) {
          releaseGhostCardFormDelivery(this.deliveryScope, this.callId, tracked);
        }
        return ok;
      },
      () => false,
    );
    trackGhostCardFormDelivery(this.deliveryScope, this.callId, tracked);
    return tracked;
  }

  private async sendPassiveChange(
    actionId: string,
    snapshot: Record<string, string>,
    expectedGen: number,
    expectedFormKey: string,
  ): Promise<boolean> {
    if (this.disposed || this.retired || this.formKey !== expectedFormKey) {
      return false;
    }
    if (!this.unconfirmedChange && expectedGen <= this.ackedGen && this.changeGen <= this.ackedGen) {
      return true;
    }
    if (this.readOnly || !this.isCurrentlyOnline()) {
      this.unconfirmedChange = true;
      this.syncError = true;
      this.publishSnapshot();
      return false;
    }
    const activeLease = this.pickActiveLease();
    let headlessLease: GhostCardLeaseController | null = null;
    const lease =
      activeLease ??
      (this.pluginId
        ? (headlessLease = createGhostCardLeaseController({
            deviceId: this.deviceId,
            pluginId: this.pluginId,
            callbacks: HEADLESS_LEASE_CALLBACKS,
          }))
        : null);
    if (!lease) {
      this.unconfirmedChange = true;
      this.syncError = true;
      this.publishSnapshot();
      return false;
    }

    let sentValues: Record<string, string> = snapshot;
    let sentGen = expectedGen;
    let pushedSeq = 0;
    let pushedFields: string[] = [];

    const rollbackPushed = () => {
      if (pushedFields.length === 0) return;
      for (const fieldName of pushedFields) {
        const state = this.dirtyFields.get(fieldName);
        if (!state) continue;
        const idx = state.sentQueue.findIndex((entry) => entry.seq === pushedSeq);
        if (idx >= 0) state.sentQueue.splice(idx, 1);
      }
      pushedFields = [];
      pushedSeq = 0;
    };

    const dispatchWithLease = async (targetLease: GhostCardLeaseController): Promise<void> => {
      await targetLease.dispatchAction({
        sessionId: this.sessionId,
        callId: this.callId,
        actionId,
        revision: this.hostRevision,
        formValues: snapshot,
        formChange: true,
        formKey: actionId,
        beforeInvoke: () => {
          if (
            this.disposed ||
            this.retired ||
            this.readOnly ||
            this.formKey !== expectedFormKey ||
            !this.isCurrentlyOnline()
          ) {
            return null;
          }
          rollbackPushed();
          sentValues = { ...this.values };
          sentGen = Math.max(expectedGen, this.changeGen);
          pushedSeq = (this.sendSeq += 1);
          pushedFields = [];
          for (const [fieldName, state] of this.dirtyFields.entries()) {
            if (state.gen > sentGen) continue;
            const val = sentValues[fieldName] ?? '';
            const last = state.sentQueue[state.sentQueue.length - 1];
            if (!last || last.value !== val) {
              state.sentQueue.push({ value: val, seq: pushedSeq });
              pushedFields.push(fieldName);
            }
          }
          return {
            revision: this.hostRevision,
            formValues: sentValues,
          };
        },
      });
    };

    try {
      try {
        await dispatchWithLease(lease);
      } catch (err) {
        const closed = err instanceof Error && err.message === 'Lease closed';
        if (
          !closed ||
          !activeLease ||
          this.disposed ||
          this.retired ||
          this.readOnly ||
          this.formKey !== expectedFormKey ||
          !this.isCurrentlyOnline()
        ) {
          throw err;
        }
        rollbackPushed();
        const replacement = this.pickActiveLease();
        if (replacement && replacement !== activeLease) {
          await dispatchWithLease(replacement);
        } else if (this.pluginId) {
          headlessLease = createGhostCardLeaseController({
            deviceId: this.deviceId,
            pluginId: this.pluginId,
            callbacks: HEADLESS_LEASE_CALLBACKS,
          });
          await dispatchWithLease(headlessLease);
        } else {
          throw err;
        }
      }
      if (this.disposed || this.retired || this.formKey !== expectedFormKey) {
        return false;
      }
      if (sentGen > this.ackedGen) {
        this.ackedGen = sentGen;
      }
      const pending = this.pendingDebounce;
      if (pending && this.changeGen <= this.ackedGen && pending.expectedFormKey === expectedFormKey) {
        clearTimeout(pending.timer);
        this.pendingDebounce = null;
        pending.resolve(true);
        this.recomputePending();
      }
      for (const [fieldName, state] of [...this.dirtyFields.entries()]) {
        if (
          state.gen <= this.ackedGen &&
          state.sentQueue.length === 0 &&
          this.hostValues[fieldName] === sentValues[fieldName]
        ) {
          this.dirtyFields.delete(fieldName);
        }
      }
      if (this.changeGen === sentGen) {
        this.unconfirmedChange = false;
        this.syncError = false;
      }
      this.publishSnapshot();
      return true;
    } catch (err) {
      rollbackPushed();
      if (
        !(err instanceof GhostCardDispatchCancelledError && this.readOnly) &&
        !this.disposed &&
        !this.retired &&
        this.formKey === expectedFormKey
      ) {
        this.unconfirmedChange = true;
        this.syncError = true;
        this.publishSnapshot();
      }
      return false;
    } finally {
      headlessLease?.dispose();
      this.maybePrune();
    }
  }

  flush(): Promise<boolean> {
    const pending = this.pendingDebounce;
    if (pending) {
      clearTimeout(pending.timer);
      this.pendingDebounce = null;
      const expectedGen = this.changeGen;
      const expectedFormKey = pending.expectedFormKey;
      const actionId = pending.changeActionId;
      const opToken = {};
      this.activeChangeOps.add(opToken);
      this.recomputePending();
      const chained = this.deliveryQueue.then(() =>
        this.sendPassiveChange(actionId, { ...this.values }, expectedGen, expectedFormKey),
      );
      this.deliveryQueue = chained;
      void chained.then((ok) => {
        pending.resolve(ok);
        this.activeChangeOps.delete(opToken);
        this.recomputePending();
        this.publishSnapshot();
        this.maybePrune();
      });
      return chained;
    }
    return this.deliveryQueue;
  }

  commitValues(
    nextValues: Record<string, string>,
    immediate = false,
    changedFields?: readonly string[],
  ): void {
    if (this.disposed || this.readOnly || this.retired) return;
    const nextGen = this.changeGen + 1;
    this.changeGen = nextGen;
    const dirtyKeys =
      changedFields && changedFields.length > 0
        ? changedFields
        : Object.keys(nextValues).filter((name) => nextValues[name] !== this.values[name]);
    const activeChangeAction = this.changeAction;
    for (const fieldName of dirtyKeys) {
      const existing = this.dirtyFields.get(fieldName);
      if (
        !activeChangeAction &&
        (!existing || existing.sentQueue.length === 0) &&
        nextValues[fieldName] === this.hostValues[fieldName]
      ) {
        this.dirtyFields.delete(fieldName);
        continue;
      }
      if (existing) {
        existing.gen = nextGen;
      } else {
        this.dirtyFields.set(fieldName, { gen: nextGen, sentQueue: [] });
      }
    }
    this.values = nextValues;
    if (!activeChangeAction) {
      this.publishSnapshot();
      this.maybePrune();
      return;
    }
    this.changePending = true;
    const existing = this.pendingDebounce;
    if (
      existing &&
      existing.changeActionId === activeChangeAction &&
      existing.expectedFormKey === this.formKey
    ) {
      clearTimeout(existing.timer);
      this.publishSnapshot();
      if (immediate) {
        void this.flush();
        return;
      }
      existing.timer = setTimeout(() => {
        void this.flush();
      }, FORM_CHANGE_DEBOUNCE_MS);
      return;
    }
    if (existing) {
      clearTimeout(existing.timer);
      this.pendingDebounce = null;
      existing.resolve(false);
    }
    let resolveDeferred!: (ok: boolean) => void;
    const promise = new Promise<boolean>((resolve) => {
      resolveDeferred = resolve;
    });
    this.registerDelivery(promise);
    const timer = setTimeout(() => {
      void this.flush();
    }, FORM_CHANGE_DEBOUNCE_MS);
    this.pendingDebounce = {
      timer,
      resolve: resolveDeferred,
      promise,
      changeActionId: activeChangeAction,
      expectedFormKey: this.formKey,
    };
    this.publishSnapshot();
    if (immediate) {
      void this.flush();
    }
  }

  retryUnconfirmedNow(): Promise<boolean> {
    if (!this.changeAction || this.readOnly || this.retired) {
      return Promise.resolve(false);
    }
    const expectedGen = this.changeGen;
    const expectedFormKey = this.formKey;
    const actionId = this.changeAction;
    const opToken = {};
    this.activeChangeOps.add(opToken);
    this.recomputePending();
    this.publishSnapshot();
    const chained = this.deliveryQueue.then(() =>
      this.sendPassiveChange(actionId, { ...this.values }, expectedGen, expectedFormKey),
    );
    this.deliveryQueue = chained;
    this.registerDelivery(chained);
    void chained.finally(() => {
      this.activeChangeOps.delete(opToken);
      this.recomputePending();
      this.publishSnapshot();
      this.maybePrune();
    });
    return chained;
  }

  syncViewOnlineState(): void {
    if (this.disposed || this.retired) return;
    const nextOnlineView = this.hasAttachedOnlineView();
    const becameOnlineView = !this.hasOnlineView && nextOnlineView;
    this.hasOnlineView = nextOnlineView;
    if (
      becameOnlineView &&
      this.unconfirmedChange &&
      this.changeAction &&
      !this.readOnly &&
      !this.pendingDebounce &&
      this.activeChangeOps.size === 0
    ) {
      void this.retryUnconfirmedNow();
    }
  }

  runAttachmentDelivery(operation: () => Promise<boolean>): Promise<boolean> {
    if (this.pendingDebounce) {
      void this.flush();
    }
    const opToken = {};
    this.activeAttachOps.add(opToken);
    this.recomputePending();
    this.publishSnapshot();
    const chained = this.deliveryQueue.then(async () => {
      try {
        return await operation();
      } catch {
        return false;
      }
    });
    this.deliveryQueue = chained;
    this.registerDelivery(chained);
    void chained.finally(() => {
      this.activeAttachOps.delete(opToken);
      this.recomputePending();
      this.publishSnapshot();
      this.maybePrune();
    });
    return chained;
  }

  private anchorSubmittedDirtyFields(expectedGen: number): void {
    this.ackedGen = Math.max(this.ackedGen, expectedGen);
    const nextDirty = new Map<string, DirtyFieldState>();
    for (const [fieldName, localVal] of Object.entries(this.values)) {
      const existing = this.dirtyFields.get(fieldName);
      const sentQueue = existing ? [...existing.sentQueue] : [];
      const hostDiffers = this.hostValues[fieldName] !== localVal;
      if (!hostDiffers && sentQueue.length === 0) continue;
      const last = sentQueue[sentQueue.length - 1];
      if (!last || last.value !== localVal) {
        sentQueue.push({ value: localVal, seq: (this.sendSeq += 1) });
      }
      nextDirty.set(fieldName, {
        gen: expectedGen,
        sentQueue,
      });
    }
    this.dirtyFields.clear();
    for (const [fieldName, state] of nextDirty.entries()) {
      this.dirtyFields.set(fieldName, state);
    }
  }

  markSubmitted(expectedGen: number): void {
    if (expectedGen !== this.changeGen) return;
    this.anchorSubmittedDirtyFields(expectedGen);
    this.unconfirmedChange = false;
    this.syncError = false;
    releaseGhostCardFormDelivery(this.deliveryScope, this.callId);
    this.publishSnapshot();
  }

  markDeliveredBaseline(expectedGen: number): void {
    if (expectedGen !== this.changeGen || this.unconfirmedChange) return;
    this.hostValues = { ...this.values };
    this.hostSignature = JSON.stringify(this.values);
    this.dirtyFields.clear();
    this.ackedGen = Math.max(this.ackedGen, expectedGen);
    this.publishSnapshot();
  }

  dispose(): void {
    this.disposed = true;
    this.cancelAndRelease();
    this.views.clear();
    this.listeners.clear();
  }
}

const sessions = new Map<string, GhostCardFormSession>();
let nextViewId = 1;

function pruneOverflowSessions(): void {
  let idleCount = 0;
  for (const session of sessions.values()) {
    if (session.isIdleUnmounted()) idleCount += 1;
  }
  if (idleCount <= MAX_IDLE_UNMOUNTED_SESSIONS) return;
  for (const [key, session] of [...sessions.entries()]) {
    if (idleCount <= MAX_IDLE_UNMOUNTED_SESSIONS) break;
    if (session.isIdleUnmounted()) {
      session.dispose();
      sessions.delete(key);
      idleCount -= 1;
    }
  }
}

export function allocateGhostCardFormViewId(): number {
  const id = nextViewId;
  nextViewId += 1;
  return id;
}

export function getOrCreateGhostCardFormSession(params: {
  deviceId: string;
  sessionId: string;
  callId: string;
  deliveryScope: string;
}): GhostCardFormSession {
  const sessionKey = `${params.deliveryScope}\0${params.callId}`;
  const existing = sessions.get(sessionKey);
  if (existing) return existing;
  const created = new GhostCardFormSession({
    ...params,
    sessionKey,
    onAttach: (key, session) => {
      if (!sessions.has(key)) {
        sessions.set(key, session);
      }
    },
    onPrune: (key) => {
      const current = sessions.get(key);
      if (current === created) {
        sessions.delete(key);
      }
    },
  });
  sessions.set(sessionKey, created);
  return created;
}

function scheduleOverflowPrune(): void {
  queueMicrotask(() => {
    pruneOverflowSessions();
  });
}

export function retireGhostCardFormSession(deliveryScope: string, callId: string): void {
  const sessionKey = `${deliveryScope}\0${callId}`;
  const existing = sessions.get(sessionKey);
  if (!existing) return;
  existing.retire();
  if (sessions.get(sessionKey) === existing && existing.isIdleUnmounted()) {
    sessions.delete(sessionKey);
  }
}

export function clearGhostCardFormSessions(): void {
  for (const session of sessions.values()) {
    session.dispose();
  }
  sessions.clear();
}

registerGhostCardStoreResetListener(clearGhostCardFormSessions);
registerGhostCardUnavailableListener((deviceId, sessionId, callId) => {
  retireGhostCardFormSession(JSON.stringify([deviceId, sessionId]), callId);
});
