/**
 * Lógica pura de la solicitud de consentimiento para subir notas locales a una
 * cuenta de Google Drive (AUD-001).
 *
 * Se mantiene separada del store y de la UI para poder verificarla sin Tauri.
 * Autorizar notas es una decisión explícita: nada aquí autoriza por sí solo.
 */

import { t } from "../i18n/index.ts";

export interface PendingAuthorizationRequest {
  accountKey: string;
  accountEmail?: string | null;
  requestId: string;
  noteCount: number;
  notes: PendingAuthorizationNote[];
  createdAt: number;
}

export interface PendingAuthorizationNote {
  noteId: string;
  name: string;
}

export interface PendingAuthorizationMessages {
  title: string;
  destination: string;
  summary: string;
  warning: string;
}

const MAX_LISTED_NOTES = 6;

export function accountLabel(request: PendingAuthorizationRequest): string {
  const email = request.accountEmail?.trim();
  return email && email.length > 0 ? email : request.accountKey;
}

export function summarizeNotes(notes: string[], max: number = MAX_LISTED_NOTES): string {
  if (notes.length === 0) return "";
  if (notes.length <= max) return notes.join(", ");
  const rest = notes.length - max;
  return t("sync.pendingAuth.moreNotes", { head: notes.slice(0, max).join(", "), count: rest });
}

export function buildPendingAuthorizationMessages(
  request: PendingAuthorizationRequest
): PendingAuthorizationMessages {
  const label = accountLabel(request);
  const count = request.noteCount;
  const isSingle = count === 1;

  return {
    title: t("sync.pendingAuth.requestTitle"),
    destination: t("sync.pendingAuth.destination", { account: label }),
    summary: isSingle
      ? t("sync.pendingAuth.requestSummarySingle", { count })
      : t("sync.pendingAuth.requestSummaryPlural", { count }),
    warning: isSingle
      ? t("sync.pendingAuth.requestWarningSingle", { account: label })
      : t("sync.pendingAuth.requestWarningPlural", { account: label }),
  };
}

export function canConfirmAuthorization(
  request: PendingAuthorizationRequest | null,
  isProcessing: boolean,
  selectedIds: readonly string[] = []
): boolean {
  if (!request || isProcessing || selectedIds.length === 0) return false;
  const allowed = new Set(request.notes.map(note => note.noteId));
  return selectedIds.length === new Set(selectedIds).size && selectedIds.every(id => allowed.has(id));
}

export function shouldRefreshPending(
  result: { pending_authorization?: boolean } | null | undefined
): boolean {
  return Boolean(result?.pending_authorization);
}

/**
 * Decide qué solicitud debe mostrarse. Un conjunto ya descartado en esta sesión
 * no se vuelve a abrir, y una solicitud ausente cierra el diálogo.
 */
export function nextPendingRequest(
  incoming: PendingAuthorizationRequest | null | undefined,
  dismissedRequestIds: ReadonlySet<string>
): PendingAuthorizationRequest | null {
  if (!incoming) return null;
  if (dismissedRequestIds.has(incoming.requestId)) return null;
  return incoming;
}

export interface LocalNoteStatusItem {
  noteId: string;
  name: string;
  status: "authorized" | "pending" | "declined" | "internal" | "blocked";
}

export interface LocalNoteManagementData {
  accountKey: string;
  accountEmail?: string | null;
  notes: LocalNoteStatusItem[];
  request: PendingAuthorizationRequest | null;
}

/**
 * Determina si existen notas locales pendientes o rechazadas que requieran
 * o permitan ser gestionadas/autorizadas para la cuenta conectada.
 */
export function hasManageableLocalNotes(
  view: LocalNoteManagementData | null | undefined
): boolean {
  if (!view) return false;
  const hasUnapprovedStatus =
    Array.isArray(view.notes) &&
    view.notes.some(
      note => note.status === "pending" || note.status === "declined"
    );
  const hasPendingRequest = Boolean(
    view.request &&
      Array.isArray(view.request.notes) &&
      view.request.notes.length > 0
  );
  return hasUnapprovedStatus || hasPendingRequest;
}
