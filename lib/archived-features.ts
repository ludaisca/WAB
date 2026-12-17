/**
 * Funciones archivadas (2026-12-17). Se construyeron pero no se usaban en
 * producción, así que se ocultan y se apagan. El código y los datos se
 * quedan; no se borró nada.
 *
 * Para reactivar una, ponla en `false` y despliega. Al reactivar
 * `asistenteIa`, su tick `agent-action-expiry` se vuelve a programar solo en
 * el siguiente arranque (`lib/workers/index.ts`).
 *
 * Uso medido al archivar:
 * - reportes: 0 reportes generados.
 * - asistenteIa: 6 conversaciones, última el 2026-11-12, 0 acciones.
 * - crmEjecutivos: 2 ejecutivos, última sincronización el 2026-10-06.
 * - respuestasRapidas: 0 respuestas creadas.
 * - asignacionChats: 0 chats asignados, ninguna cuenta con auto-asignación
 *   ni con "ocultar chats sin campaña".
 */
export const ARCHIVED = {
  reportes: true,
  asistenteIa: true,
  crmEjecutivos: true,
  respuestasRapidas: true,
  asignacionChats: true,
} as const;

/** Pantallas archivadas: fuera del menú y redirigidas para todos los roles. */
export const ARCHIVED_ROUTES: string[] = [
  ...(ARCHIVED.reportes ? ["/reportes"] : []),
  ...(ARCHIVED.asistenteIa ? ["/asistente-ia"] : []),
  ...(ARCHIVED.crmEjecutivos ? ["/crm-ejecutivos"] : []),
];

export function isArchivedRoute(path: string): boolean {
  return ARCHIVED_ROUTES.some((r) => path === r || path.startsWith(r + "/"));
}
