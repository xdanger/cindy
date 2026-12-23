import {
  sharedTaskAuthorAccountId,
  sharedTaskAuthorMemberId,
  sharedTaskAuthorName,
} from '@cindy/maker-shared';
import { sanitizeSourceName } from '@cindy/maker-shared/message-source';

export interface SharedAuthor {
  accountId?: string;
  name?: string;
}

const INVISIBLE_NAME_CHARACTERS =
  /[\u0080-\u009F\u00AD\u034F\u061C\u115F\u1160\u17B4\u17B5\u180B-\u180F\u200B-\u200F\u202A-\u202E\u2060-\u206F\u3164\uFE00-\uFE0F\uFEFF\uFFA0\u{E0000}-\u{E0FFF}]/gu;

function visibleNameKey(value: string | undefined): string | undefined {
  return sanitizeSourceName(value?.replace(INVISIBLE_NAME_CHARACTERS, ''));
}

export function readSharedAuthor(source: unknown): SharedAuthor | undefined {
  const accountId = sharedTaskAuthorAccountId(source);
  const memberId = sharedTaskAuthorMemberId(source);
  const rawName = sharedTaskAuthorName(source);
  const key = visibleNameKey(rawName);
  const name =
    key && key !== visibleNameKey(accountId) && key !== visibleNameKey(memberId)
      ? sanitizeSourceName(rawName)
      : undefined;
  if (!accountId && !memberId && !key) return undefined;
  return { ...(accountId ? { accountId } : {}), ...(name ? { name } : {}) };
}

export function isOtherMember(
  author: SharedAuthor | undefined,
  viewerAccountId: string | null,
): author is SharedAuthor {
  return Boolean(author) && !(viewerAccountId && author?.accountId === viewerAccountId);
}

export function otherMemberName(
  author: SharedAuthor | undefined,
  viewerAccountId: string | null,
): string | undefined {
  return isOtherMember(author, viewerAccountId) ? author.name : undefined;
}
