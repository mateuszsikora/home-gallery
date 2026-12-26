export const ADMIN_SESSION_CSRF_HEADER = 'x-home-gallery-csrf';
export const ADMIN_SESSION_CSRF_VALUE = '1';

export const API_ROUTES = {
  adminAuth: '/api/admin/auth',
  adminPassword: '/api/admin/password',
  adminSession: '/api/admin/session',
  health: '/health',
  media: '/api/media',
  playlist: '/api/playlist',
  settings: '/api/settings',
  telegramContributors: '/api/telegram/contributors',
  mediaById: (id: string): string => `/api/media/${encodeURIComponent(id)}`,
  mediaStatusById: (id: string): string =>
    `/api/media/${encodeURIComponent(id)}/status`,
  mediaContentById: (id: string): string => `/media/${encodeURIComponent(id)}`,
  mediaDisplayVariantById: (id: string, edge: number): string =>
    `/media/${encodeURIComponent(id)}/display/v1/${edge}`,
  mediaPosterById: (id: string): string =>
    `/media/${encodeURIComponent(id)}/poster`,
  adminMediaContentById: (id: string): string =>
    `/api/media/${encodeURIComponent(id)}/content`,
  adminMediaThumbnailById: (id: string): string =>
    `/api/media/${encodeURIComponent(id)}/thumbnail`,
  telegramContributorById: (telegramUserId: string): string =>
    `/api/telegram/contributors/${encodeURIComponent(telegramUserId)}`,
} as const;
