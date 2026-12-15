import { randomUuid } from '../net/browserCrypto';
import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { Camera, Plus, Users, UserPlus, Check } from 'lucide-react';
import { createPortal } from 'react-dom';
import type { CompanionModelRoute } from '@cindy/maker-shared/model-route';
import { useI18n, type MessageKey } from '../i18n';
import {
  createBuddy,
  createGroup,
  duplicateBuddy,
  memberId,
  type BuddyForm,
  type CreationKind,
  type CreationTarget,
} from '../net/buddyCreation';
import {
  encodeAvatarFileToJpegBase64,
  readBuddyCreateForm,
  parseBuddySettingsError,
} from '../net/buddySettings';
import type { CreationActions, NewConversation } from '../useBuddyCreation';
import type { BuddyProfile, RunnerDevice } from '../types';
import { useRunnerModelCatalog } from '../useRunnerModelCatalog';
import { resolveSelectedModel, type ModelSelectionState } from '../modelPicker';
import { ModelPicker } from './ModelPicker';
import { BuddyAvatar, BOT_AVATAR_PRESETS } from './BuddyAvatar';
import { ActionModal } from './ActionModal';
import { useDismissableLayer } from './useDismissableLayer';
import { handleMenuKeyDown } from './menuNavigation';

export function CreationButton({
  actions,
  tabIndex,
  size,
}: {
  actions: CreationActions;
  tabIndex: number;
  size: number;
}) {
  const { t } = useI18n();
  const button = useRef<HTMLButtonElement>(null);
  const menu = useRef<HTMLDivElement>(null);
  const [point, setPoint] = useState<DOMRect | null>(null);
  const disabled = !actions.buddy && !actions.group;
  const close = () => {
    setPoint(null);
    button.current?.focus({ preventScroll: true });
  };
  useDismissableLayer({
    enabled: !!point,
    refs: [menu, button],
    onPointerDownOutside: () => setPoint(null),
    onFocusOutside: () => setPoint(null),
    onEscapeKeyDown: close,
  });
  useLayoutEffect(() => {
    if (point) menu.current?.querySelector<HTMLButtonElement>('button:enabled')?.focus();
  }, [point]);
  return (
    <>
      <button
        ref={button}
        type="button"
        className="nara-strip-item nara-create-trigger"
        data-key="add"
        tabIndex={tabIndex}
        aria-haspopup="menu"
        aria-expanded={!!point}
        title={disabled ? t('threads.noOnlineDevices') : t('buddy.create.submit')}
        onClick={(e) => setPoint(point ? null : e.currentTarget.getBoundingClientRect())}
      >
        <span style={{ width: size, height: size }}>
          <Plus size={20} />
        </span>
        <span className="nara-strip-name">{t('buddy.create.buddy')}</span>
      </button>
      {point &&
        createPortal(
          <div
            ref={menu}
            role="menu"
            aria-label={t('buddy.create.submit')}
            className="nara-ctx-menu"
            style={{ left: Math.max(6, Math.min(innerWidth - 242, point.left)), top: point.bottom }}
            onKeyDown={(e) => {
              e.stopPropagation();
              handleMenuKeyDown(e);
            }}
          >
            {(['buddy', 'group'] as const).map((kind) => (
              <button
                key={kind}
                type="button"
                role="menuitem"
                className="nara-ctx-item"
                disabled={!actions[kind]}
                onClick={() => {
                  close();
                  actions.open(kind);
                }}
              >
                {kind === 'buddy' ? <UserPlus size={16} /> : <Users size={16} />}
                {t(`buddy.create.${kind}`)}
              </button>
            ))}
            {disabled && <div className="nara-empty-muted">{t('threads.noOnlineDevices')}</div>}
          </div>,
          document.body,
        )}
    </>
  );
}

async function portrait(index: number) {
  const image = new Image();
  image.src =
    index === 0
      ? BOT_AVATAR_PRESETS[0].src
      : (await import('../assets/bot-presets/gallery.webp')).default;
  await image.decode();
  const canvas = document.createElement('canvas');
  canvas.width = canvas.height = 128;
  const ctx = canvas.getContext('2d');
  if (!ctx) throw new Error('Canvas unavailable');
  ctx.fillStyle = '#fff';
  ctx.fillRect(0, 0, 128, 128);
  const cell = Math.max(0, index - 1),
    unit = image.naturalWidth / (index === 0 ? 1 : 5);
  ctx.drawImage(image, (cell % 5) * unit, Math.floor(cell / 5) * unit, unit, unit, 0, 0, 128, 128);
  return canvas.toDataURL('image/jpeg', 0.83).split(',')[1]!;
}

export function BuddyCreation({
  kind,
  targets,
  runners,
  buddies,
  onCreated,
  onClose,
}: {
  kind: CreationKind;
  targets: CreationTarget[];
  runners: RunnerDevice[];
  buddies: BuddyProfile[];
  onCreated: (value: NewConversation) => void;
  onClose: () => void;
}) {
  const { t, locale } = useI18n();
  const group = kind === 'group';
  const options = runners.filter(
    (r) =>
      r.online &&
      r.remoteControlEnabled &&
      targets.some((v) => v.deviceId === r.deviceId && v[kind]) &&
      (!group || buddies.some((b) => memberId(b, r.deviceId))),
  );
  const [device, setDevice] = useState(options.length === 1 ? options[0]!.deviceId : '');
  const target = options.find((r) => r.deviceId === device);
  const members = buddies.filter((b) => memberId(b, device));
  const [ids, setIds] = useState<string[]>([]);
  const [naming, setNaming] = useState(!group);
  const [name, setName] = useState('');
  const [avatar, setAvatar] = useState('');
  const [index, setIndex] = useState(() => Math.floor(Math.random() * 26));
  const [modelStep, setModelStep] = useState(false);
  const [model, setModel] = useState<CompanionModelRoute>();
  const [selection, setSelection] = useState<ModelSelectionState | null>(null);
  const [picker, setPicker] = useState(false);
  const { catalog, loading } = useRunnerModelCatalog({
    executorId: device,
    enabled: modelStep && !!target,
    pickerOpen: picker,
  });
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<MessageKey | null>(null);
  const form = useRef<BuddyForm | null>(null);
  const [requestId, setRequestId] = useState(randomUuid);
  const [uncertain, setUncertain] = useState(false);
  const [reload, setReload] = useState(0);
  const [loaded, setLoaded] = useState(false);
  const [formFailed, setFormFailed] = useState(false);
  const available = !!target;
  const fetching = !group && available && !loaded && !formFailed;
  const live = useRef(true);
  const upload = useRef<HTMLInputElement>(null);
  const input = useRef<HTMLInputElement>(null);
  const limit = group ? 40 : 200;
  const duplicate = !group && !uncertain && duplicateBuddy(buddies, device, name);
  const validation =
    name.length > limit
      ? 'buddy.create.limit'
      : duplicate
        ? 'buddy.settings.err.duplicateName'
        : error;
  const validMembers =
    ids.length > 0 &&
    ids.length <= 6 &&
    ids.every((id) => members.some((b) => memberId(b, device) === id));
  useEffect(() => {
    live.current = true;
    return () => {
      live.current = false;
    };
  }, []);
  useEffect(() => {
    if (group || !device || !available) return;
    let stale = false;
    setLoaded(false);
    setFormFailed(false);
    void readBuddyCreateForm(device, locale)
      .then((value) => {
        if (!stale) {
          form.current = value;
          setLoaded(true);
        }
      })
      .catch(() => {
        if (!stale) setFormFailed(true);
      });
    return () => {
      stale = true;
    };
  }, [group, device, locale, reload, available]);
  useEffect(() => {
    if (group || index < 0) return;
    let stale = false;
    setAvatar('');
    void portrait(index)
      .then((value) => {
        if (!stale) setAvatar(value);
      })
      .catch(() => {
        if (!stale) setError('buddy.settings.err.invalidInput');
      });
    return () => {
      stale = true;
    };
  }, [index, group]);
  useEffect(() => {
    if (target && naming && !modelStep) input.current?.focus();
  }, [device, naming, modelStep]);
  const submit = async () => {
    if (disabled) return;
    if (!naming) {
      if (!validMembers) return;
      setName(
        members
          .filter((b) => ids.includes(memberId(b, device)!))
          .map((b) => b.name)
          .join(', ')
          .slice(0, 40),
      );
      setNaming(true);
      return;
    }
    if (
      !name.trim() ||
      duplicate ||
      name.length > limit ||
      (group ? !validMembers : !avatar || !loaded)
    )
      return;
    if (!group && form.current?.needsModel && !model) {
      setModelStep(true);
      return;
    }
    setBusy(true);
    setError(null);
    try {
      const id = group
        ? await createGroup(device, locale, name, ids)
        : await createBuddy(device, locale, form.current!, {
            name,
            avatarImageBase64: avatar,
            requestId,
            model,
          });
      if (live.current)
        onCreated({
          kind,
          deviceId: device,
          id,
          name: name.trim(),
          avatar: group ? undefined : 'data:image/jpeg;base64,' + avatar,
        });
    } catch (e) {
      if (!live.current) return;
      const { code, message } = parseBuddySettingsError(e);
      if (!group && (code === 'MODEL_REQUIRED' || /model route unavailable/i.test(message))) {
        setModelStep(true);
        setModel(undefined);
        setSelection(null);
        setUncertain(false);
      } else if (code === 'ALREADY_EXISTS' && !group) {
        setError('buddy.settings.err.duplicateName');
        setUncertain(false);
      } else if (code === 'INVALID_PARAMS') {
        setError('buddy.settings.err.invalidInput');
        setUncertain(false);
      } else {
        setError('buddy.create.error');
        setUncertain(true);
      }
      if (!group) setReload((n) => n + 1);
    } finally {
      if (live.current) setBusy(false);
    }
  };
  const back = () => {
    setError(null);
    if (modelStep) {
      setModelStep(false);
      setModel(undefined);
      setSelection(null);
    } else if (group && naming) setNaming(false);
    else {
      setDevice('');
      setIds([]);
      setName('');
      setLoaded(false);
      form.current = null;
      setRequestId(randomUuid());
    }
  };
  const title = !device
    ? t('buddy.create.device')
    : !naming
      ? t('buddy.create.members')
      : modelStep
        ? t('buddy.create.model')
        : t(`buddy.create.${kind}`);
  const disabled =
    busy ||
    !target ||
    (group && (!validMembers || uncertain)) ||
    (naming &&
      (!name.trim() ||
        name.length > limit ||
        duplicate ||
        (!group && (!avatar || !loaded)) ||
        (modelStep && !model)));
  return (
    <ActionModal
      title={title}
      className="nara-create-modal"
      closeLabel={t('newThread.close')}
      onClose={onClose}
      closeDisabled={busy}
      initialFocusRef={input}
      titleId="nara-create-title"
      footer={
        device ? (
          <>
            {!uncertain &&
              ((!target && options.length > 0) ||
                options.length > 1 ||
                modelStep ||
                (group && naming)) && (
                <button className="nara-btn-ghost" disabled={busy} onClick={back}>
                  {t('buddy.settings.memory.back')}
                </button>
              )}
            <button
              type="submit"
              form="nara-create-form"
              className="nara-btn-primary"
              disabled={disabled}
              aria-busy={busy || fetching}
            >
              {(busy || fetching) && <span className="nara-working-light" />}
              {!naming ? t('projects.next') : t('buddy.create.submit')}
            </button>
          </>
        ) : undefined
      }
    >
      <form
        id="nara-create-form"
        onSubmit={(e) => {
          e.preventDefault();
          void submit();
        }}
      >
        {!device ? (
          options.map((r) => (
            <button
              className="nara-ctx-item"
              type="button"
              key={r.deviceId}
              onClick={() => setDevice(r.deviceId)}
            >
              <span className="nara-dot online" />
              {r.name}
              <small>
                {t('nav.buddies')} · {buddies.filter((b) => memberId(b, r.deviceId)).length}
              </small>
            </button>
          ))
        ) : !naming ? (
          <div className="nara-create-members">
            {members.map((b) => {
              const id = memberId(b, device)!,
                chosen = ids.includes(id);
              return (
                <button
                  className="nara-strip-item"
                  type="button"
                  key={id}
                  aria-pressed={chosen}
                  disabled={!chosen && ids.length >= 6}
                  onClick={() => setIds(chosen ? ids.filter((x) => x !== id) : [...ids, id])}
                >
                  <BuddyAvatar buddy={b} size={40} />
                  <span className="nara-strip-name">{b.name}</span>
                  {chosen && <Check size={14} />}
                </button>
              );
            })}
          </div>
        ) : modelStep ? (
          <ModelPicker
            catalog={catalog}
            loading={loading}
            selection={selection}
            disabled={busy || uncertain}
            homeDeviceId={device}
            homeDeviceName={target?.name ?? device}
            open={picker}
            onOpenChange={setPicker}
            onSelect={(next) => {
              const resolved = resolveSelectedModel(next, catalog);
              if (!resolved) return;
              setSelection(next);
              setModel({
                harness: resolved.harness.id === 'claude-code' ? 'claude' : resolved.harness.id,
                model: resolved.harness.wireModelId,
                providerId: resolved.item.providerId || null,
                effort: resolved.effort,
                fastMode: resolved.speed,
                ...(resolved.item.agentDeviceId
                  ? { agentDeviceId: resolved.item.agentDeviceId }
                  : {}),
              });
            }}
          />
        ) : (
          <div className="nara-create-name">
            {!group && (
              <div className="nara-create-avatar">
                <button
                  type="button"
                  aria-label={t('buddy.create.portrait')}
                  disabled={busy || uncertain}
                  onClick={() => setIndex((i) => (i + 1) % 26)}
                >
                  {avatar && <img src={'data:image/jpeg;base64,' + avatar} alt="" />}
                </button>
                <button
                  type="button"
                  aria-label={t('buddy.settings.avatar.upload')}
                  disabled={busy || uncertain}
                  onClick={() => upload.current?.click()}
                >
                  <Camera size={14} />
                </button>
                <input
                  type="file"
                  hidden
                  ref={upload}
                  accept="image/*"
                  onChange={async (e) => {
                    const file = e.target.files?.[0];
                    if (!file) return;
                    e.target.value = '';
                    setBusy(true);
                    setIndex(-1);
                    setError(null);
                    try {
                      setAvatar(await encodeAvatarFileToJpegBase64(file, 55000));
                    } catch {
                      setError('buddy.settings.err.invalidInput');
                    } finally {
                      setBusy(false);
                    }
                  }}
                />
              </div>
            )}
            <input
              ref={input}
              className="nara-input"
              aria-label={t('buddy.settings.profile.name')}
              placeholder={t('buddy.settings.profile.name')}
              value={name}
              disabled={busy || uncertain}
              onChange={(e) => {
                setName(e.target.value);
                if (loaded || group) setError(null);
              }}
            />
          </div>
        )}
        {(!options.length || (device && !target)) && (
          <p role="alert">
            {t(device ? 'buddy.settings.offlineTitle' : 'threads.noOnlineDevices')}
          </p>
        )}
        {validation && <p role="alert">{t(validation, { count: limit })}</p>}
        {target && formFailed && (
          <>
            <p role="alert">{t('buddy.settings.err.unavailableNow')}</p>
            <button
              type="button"
              className="nara-btn-ghost"
              onClick={() => {
                setError(null);
                setReload((n) => n + 1);
              }}
            >
              {t('newThread.retry')}
            </button>
          </>
        )}
      </form>
    </ActionModal>
  );
}
