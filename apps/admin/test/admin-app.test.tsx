// @vitest-environment jsdom

import '@testing-library/jest-dom/vitest';

import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from '@testing-library/react';
import { userEvent } from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { HomeGalleryApiError } from '@home-gallery/api-client';
import type {
  AdminAuthStatus,
  AdminSettings,
  MediaRecord,
  TelegramContributor,
} from '@home-gallery/shared-types';

import { AdminApp, type AdminClient } from '../src/admin-app.js';

const ids = {
  first: '00000000-0000-4000-8000-000000000001',
  second: '00000000-0000-4000-8000-000000000002',
} as const;

const mediaRecord = (
  id: string,
  originalFilename: string,
  sortOrder: number,
  enabled = true,
): MediaRecord => ({
  id,
  storedFilename: `${id}.webp`,
  originalFilename,
  mediaType: 'image',
  mimeType: 'image/webp',
  status: 'ready',
  uploadedAt: `2026-07-31T10:1${sortOrder}:30.000Z`,
  source: sortOrder === 0 ? 'telegram' : 'admin',
  ...(sortOrder === 0
    ? { sourceId: '123456', authorName: 'Gallery contributor' }
    : { authorName: 'Administrator' }),
  enabled,
  sortOrder,
  width: 1_920,
  height: 1_080,
});

const firstMedia = mediaRecord(ids.first, 'summer.jpg', 0);
const secondMedia = mediaRecord(ids.second, 'forest.png', 1, false);
const video = (overrides: Partial<MediaRecord> = {}): MediaRecord => ({
  ...mediaRecord(ids.second, 'beach.mov', 1),
  storedFilename: `${ids.second}.mp4`,
  mediaType: 'video',
  mimeType: 'video/mp4',
  durationMs: 74_200,
  ...overrides,
});
const pendingContributor: TelegramContributor = {
  telegramUserId: '123456',
  status: 'pending',
  firstName: 'Ada',
  lastName: 'Lovelace',
  username: 'ada',
  requestedAt: '2026-08-01T10:00:00.000Z',
  updatedAt: '2026-08-01T10:00:00.000Z',
};
const rejectedContributor: TelegramContributor = {
  telegramUserId: '654321',
  status: 'rejected',
  firstName: 'Mallory',
  requestedAt: '2026-07-30T10:00:00.000Z',
  updatedAt: '2026-07-31T10:00:00.000Z',
};
const settings: AdminSettings = {
  slideDurationMs: 8_000,
  fadeDurationMs: 1_000,
  playbackMode: 'sequential',
  imageFit: 'blur',
  showAuthor: false,
  videoSound: false,
  maxVideoDurationMs: 60000,
  maxUploadBytes: null,
  effectiveMaxUploadBytes: 25 * 1024 * 1024,
};

const authStatus = (
  overrides: Partial<AdminAuthStatus> = {},
): AdminAuthStatus => ({
  administrationUploadsEnabled: true,
  passwordConfigured: false,
  ...overrides,
});

interface ClientMocks {
  readonly client: AdminClient;
  readonly createAdminSession: ReturnType<typeof vi.fn>;
  readonly deleteAdminSession: ReturnType<typeof vi.fn>;
  readonly deleteMedia: ReturnType<typeof vi.fn>;
  readonly getAdminAuthStatus: ReturnType<typeof vi.fn>;
  readonly getAdminSession: ReturnType<typeof vi.fn>;
  readonly getSettings: ReturnType<typeof vi.fn>;
  readonly listMedia: ReturnType<typeof vi.fn>;
  readonly listTelegramContributors: ReturnType<typeof vi.fn>;
  readonly removeAdminPassword: ReturnType<typeof vi.fn>;
  readonly setAdminPassword: ReturnType<typeof vi.fn>;
  readonly updateMedia: ReturnType<typeof vi.fn>;
  readonly updateSettings: ReturnType<typeof vi.fn>;
  readonly updateTelegramContributor: ReturnType<typeof vi.fn>;
  readonly uploadMedia: ReturnType<typeof vi.fn>;
}

const createClientMocks = (
  items: readonly MediaRecord[] = [firstMedia, secondMedia],
  contributors: readonly TelegramContributor[] = [],
): ClientMocks => {
  const unauthorized = new HomeGalleryApiError(401, 'No active session', {
    error: { code: 'unauthorized', message: 'No active session' },
  });
  const createAdminSession = vi
    .fn()
    .mockResolvedValue({ expiresAt: '2026-08-02T12:00:00.000Z' });
  const getAdminSession = vi.fn().mockRejectedValue(unauthorized);
  const deleteAdminSession = vi.fn().mockResolvedValue(undefined);
  // A fresh installation has no password, which is the documented default.
  // Uploads are opted in here so the library tests reach the control; the
  // deployment default is covered by its own test.
  const getAdminAuthStatus = vi.fn().mockResolvedValue(authStatus());
  const setAdminPassword = vi.fn().mockResolvedValue(undefined);
  const removeAdminPassword = vi.fn().mockResolvedValue(undefined);
  const listMedia = vi.fn().mockResolvedValue({ items, nextCursor: null });
  const getSettings = vi.fn().mockResolvedValue(settings);
  const uploadMedia = vi.fn().mockResolvedValue(firstMedia);
  const updateMedia = vi
    .fn()
    .mockImplementation(
      async (id: string, update: { enabled?: boolean; sortOrder?: number }) => {
        const item =
          items.find((candidate) => candidate.id === id) ?? firstMedia;
        return { ...item, ...update };
      },
    );
  const deleteMedia = vi.fn().mockResolvedValue(undefined);
  const listTelegramContributors = vi
    .fn()
    .mockResolvedValue({ items: [...contributors] });
  const updateTelegramContributor = vi
    .fn()
    .mockImplementation(async (telegramUserId: string, update: unknown) => ({
      ...(contributors.find(
        (candidate) => candidate.telegramUserId === telegramUserId,
      ) ?? pendingContributor),
      ...(update as Record<string, unknown>),
    }));
  const updateSettings = vi
    .fn()
    .mockImplementation(async (update: Partial<AdminSettings>) => ({
      ...settings,
      ...update,
    }));

  return {
    client: {
      createAdminSession,
      deleteAdminSession,
      deleteMedia,
      getAdminAuthStatus,
      getAdminSession,
      getAdminMediaContentUrl: (id) =>
        `http://api.test/api/media/${id}/content`,
      getAdminMediaThumbnailUrl: (id) =>
        `http://api.test/api/media/${id}/thumbnail`,
      getSettings,
      listMedia,
      listTelegramContributors,
      removeAdminPassword,
      setAdminPassword,
      updateMedia,
      updateSettings,
      updateTelegramContributor,
      uploadMedia,
    },
    createAdminSession,
    deleteAdminSession,
    deleteMedia,
    getAdminAuthStatus,
    getAdminSession,
    getSettings,
    listMedia,
    listTelegramContributors,
    removeAdminPassword,
    setAdminPassword,
    updateMedia,
    updateSettings,
    updateTelegramContributor,
    uploadMedia,
  };
};

const PASSWORDLESS_INTRO = /no administration password yet/;

/** Opens the panel of an installation that has no password configured. */
const openStudio = async (client: AdminClient): Promise<void> => {
  const user = userEvent.setup();
  const createClient = vi.fn().mockReturnValue(client);
  render(<AdminApp apiBaseUrl="http://api.test" createClient={createClient} />);

  // Waiting for the passwordless copy proves the sign-in screen has read the
  // published state before the click, rather than the assumed default.
  await screen.findByText(PASSWORDLESS_INTRO);
  await user.click(screen.getByRole('button', { name: 'Sign in' }));
  expect(await screen.findByRole('heading', { name: 'Library' })).toBeVisible();
  expect(createClient).toHaveBeenCalledWith();
  expect(client.createAdminSession).toHaveBeenCalledWith(undefined);
};

const mediaCard = (filename: string): HTMLElement => {
  const heading = screen.getByRole('heading', { name: filename });
  const card = heading.closest('article');

  if (card === null) {
    throw new Error(`Media card for ${filename} was not rendered`);
  }

  return card;
};

/** Submits a file the way the hidden file input and its form do. */
const uploadFile = (file: File): void => {
  const input = screen.getByLabelText('Add a photo or video');
  fireEvent.change(input, { target: { files: [file] } });
  fireEvent.submit(input.closest('form')!);
};

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
  window.sessionStorage.clear();
  window.localStorage.clear();
});

describe('AdminApp', () => {
  it('asks for the password only when one is configured', async () => {
    const user = userEvent.setup();
    const mocks = createClientMocks([]);
    mocks.getAdminAuthStatus.mockResolvedValue(
      authStatus({ passwordConfigured: true }),
    );

    render(
      <AdminApp
        apiBaseUrl="http://api.test"
        createClient={() => mocks.client}
      />,
    );

    await user.type(
      await screen.findByLabelText('Administration password'),
      'the-house-password',
    );
    await user.click(screen.getByRole('button', { name: 'Sign in' }));

    await waitFor(() => {
      expect(mocks.createAdminSession).toHaveBeenCalledWith(
        'the-house-password',
      );
    });
    expect(
      await screen.findByRole('heading', { name: 'Library' }),
    ).toBeVisible();
  });

  it('rejects an invalid password without persisting it and focuses the error', async () => {
    const user = userEvent.setup();
    const unauthorized = new HomeGalleryApiError(401, 'Wrong password', {
      error: { code: 'unauthorized', message: 'Wrong password' },
    });
    const mocks = createClientMocks([]);
    mocks.getAdminAuthStatus.mockResolvedValue(
      authStatus({ passwordConfigured: true }),
    );
    mocks.createAdminSession.mockRejectedValue(unauthorized);

    render(
      <AdminApp
        apiBaseUrl="http://api.test"
        createClient={() => mocks.client}
      />,
    );
    await user.type(
      await screen.findByLabelText('Administration password'),
      'wrong-password',
    );
    await user.click(screen.getByRole('button', { name: 'Sign in' }));

    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent('That password was rejected');
    expect(alert).toHaveFocus();
    expect(window.sessionStorage.length).toBe(0);
    expect(window.localStorage.length).toBe(0);
    expect(window.location.href).not.toContain('wrong-password');
  });

  it('warns that a passwordless panel is open to the network', async () => {
    const mocks = createClientMocks([]);
    await openStudio(mocks.client);

    expect(
      screen.getByText(/anyone on this network can change the gallery/),
    ).toBeVisible();
    expect(screen.getByText('Open')).toBeVisible();
    expect(screen.queryByLabelText('Current password')).toBeNull();
  });

  it('sets the first password from the security panel', async () => {
    const user = userEvent.setup();
    const mocks = createClientMocks([]);
    await openStudio(mocks.client);

    await user.type(screen.getByLabelText(/New password/), 'a-new-password');
    await user.type(
      screen.getByLabelText('Repeat the new password'),
      'a-new-password',
    );
    await user.click(screen.getByRole('button', { name: 'Set password' }));

    await waitFor(() => {
      expect(mocks.setAdminPassword).toHaveBeenCalledWith({
        newPassword: 'a-new-password',
      });
    });
    expect(
      await screen.findByText(/administration password was saved/),
    ).toBeVisible();
    expect(
      screen.queryByText(/anyone on this network can change the gallery/),
    ).toBeNull();
    expect(screen.getByLabelText('Current password')).toBeVisible();
  });

  it('refuses to save two new passwords that do not match', async () => {
    const user = userEvent.setup();
    const mocks = createClientMocks([]);
    await openStudio(mocks.client);

    await user.type(screen.getByLabelText(/New password/), 'a-new-password');
    await user.type(
      screen.getByLabelText('Repeat the new password'),
      'a-different-password',
    );
    await user.click(screen.getByRole('button', { name: 'Set password' }));

    expect(await screen.findByRole('alert')).toHaveTextContent(
      'The two new passwords do not match.',
    );
    expect(mocks.setAdminPassword).not.toHaveBeenCalled();
  });

  it('reports a wrong current password without ending the session', async () => {
    const user = userEvent.setup();
    const mocks = createClientMocks([]);
    mocks.getAdminAuthStatus.mockResolvedValue(
      authStatus({ passwordConfigured: true }),
    );
    mocks.getAdminSession.mockResolvedValue({
      expiresAt: '2026-08-02T12:00:00.000Z',
    });
    mocks.setAdminPassword.mockRejectedValueOnce(
      new HomeGalleryApiError(
        403,
        'The current administration password is incorrect',
        {
          error: {
            code: 'invalid_password',
            message: 'The current administration password is incorrect',
          },
        },
      ),
    );

    render(
      <AdminApp
        apiBaseUrl="http://api.test"
        createClient={() => mocks.client}
      />,
    );
    await screen.findByRole('heading', { name: 'Library' });

    await user.type(screen.getByLabelText('Current password'), 'not-the-one');
    await user.type(screen.getByLabelText(/New password/), 'a-new-password');
    await user.type(
      screen.getByLabelText('Repeat the new password'),
      'a-new-password',
    );
    await user.click(screen.getByRole('button', { name: 'Change password' }));

    expect(await screen.findByRole('alert')).toHaveTextContent(
      'The current password is incorrect.',
    );
    expect(screen.getByRole('heading', { name: 'Library' })).toBeVisible();
  });

  it('does not blame the password for a refusal that names another cause', async () => {
    const user = userEvent.setup();
    const mocks = createClientMocks([]);
    mocks.getAdminAuthStatus.mockResolvedValue(
      authStatus({ passwordConfigured: true }),
    );
    mocks.getAdminSession.mockResolvedValue({
      expiresAt: '2026-08-02T12:00:00.000Z',
    });
    mocks.removeAdminPassword.mockRejectedValueOnce(
      new HomeGalleryApiError(
        403,
        'Cookie-authenticated mutations require x-home-gallery-csrf',
        {
          error: {
            code: 'csrf_required',
            message:
              'Cookie-authenticated mutations require x-home-gallery-csrf',
          },
        },
      ),
    );

    render(
      <AdminApp
        apiBaseUrl="http://api.test"
        createClient={() => mocks.client}
      />,
    );
    await screen.findByRole('heading', { name: 'Library' });

    await user.type(
      screen.getByLabelText('Current password'),
      'the-house-password',
    );
    await user.click(screen.getByRole('button', { name: 'Remove password' }));

    const alert = await screen.findByRole('alert');

    expect(alert).toHaveTextContent('The password could not be removed.');
    expect(alert).not.toHaveTextContent('The current password is incorrect.');
    // The password is still set, so the panel must not report it as removed.
    expect(screen.getByText('Protected')).toBeVisible();
  });

  it('removes the password and warns that the panel reopened', async () => {
    const user = userEvent.setup();
    const mocks = createClientMocks([]);
    mocks.getAdminAuthStatus.mockResolvedValue(
      authStatus({ passwordConfigured: true }),
    );
    mocks.getAdminSession.mockResolvedValue({
      expiresAt: '2026-08-02T12:00:00.000Z',
    });

    render(
      <AdminApp
        apiBaseUrl="http://api.test"
        createClient={() => mocks.client}
      />,
    );
    await screen.findByRole('heading', { name: 'Library' });

    await user.click(screen.getByRole('button', { name: 'Remove password' }));
    expect(await screen.findByRole('alert')).toHaveTextContent(
      'Enter the current password to remove it.',
    );
    expect(mocks.removeAdminPassword).not.toHaveBeenCalled();

    await user.type(
      screen.getByLabelText('Current password'),
      'the-house-password',
    );
    await user.click(screen.getByRole('button', { name: 'Remove password' }));

    await waitFor(() => {
      expect(mocks.removeAdminPassword).toHaveBeenCalledWith({
        currentPassword: 'the-house-password',
      });
    });
    expect(
      await screen.findByText(/anyone on this network can change the gallery/),
    ).toBeVisible();
  });

  it('restores an HttpOnly session and presents the empty library state', async () => {
    const mocks = createClientMocks([]);
    mocks.getAdminSession.mockResolvedValue({
      expiresAt: '2026-08-02T12:00:00.000Z',
    });
    const createClient = vi.fn().mockReturnValue(mocks.client);

    render(
      <AdminApp apiBaseUrl="http://api.test" createClient={createClient} />,
    );

    expect(
      await screen.findByRole('heading', { name: 'No photos or videos yet' }),
    ).toBeVisible();
    expect(createClient).toHaveBeenCalledWith();
    expect(mocks.getAdminSession).toHaveBeenCalledOnce();
    expect(mocks.createAdminSession).not.toHaveBeenCalled();
    expect(window.sessionStorage.length).toBe(0);
    expect(screen.getByText('0 items')).toBeVisible();
  });

  it('invalidates the server session before locking the studio', async () => {
    const user = userEvent.setup();
    const mocks = createClientMocks([]);
    await openStudio(mocks.client);

    await user.click(screen.getByRole('button', { name: 'Sign out' }));

    expect(mocks.deleteAdminSession).toHaveBeenCalledOnce();
    expect(await screen.findByText(PASSWORDLESS_INTRO)).toBeVisible();
  });

  it('returns to sign-in when a server session expires during an action', async () => {
    const user = userEvent.setup();
    const mocks = createClientMocks([]);
    await openStudio(mocks.client);
    mocks.updateSettings.mockRejectedValueOnce(
      new HomeGalleryApiError(401, 'Session expired', {
        error: { code: 'unauthorized', message: 'Session expired' },
      }),
    );

    await user.click(
      screen.getByRole('button', { name: 'Save playback settings' }),
    );

    expect(await screen.findByRole('alert')).toHaveTextContent(
      'Your session expired',
    );
    expect(screen.getByText(PASSWORDLESS_INTRO)).toBeVisible();
  });

  it('uploads a selected image through the shared client', async () => {
    const mocks = createClientMocks([]);
    mocks.listMedia
      .mockResolvedValueOnce({ items: [], nextCursor: null })
      .mockResolvedValueOnce({ items: [firstMedia], nextCursor: null });
    await openStudio(mocks.client);

    const file = new File(['image bytes'], 'new-frame.jpg', {
      type: 'image/jpeg',
    });
    const uploadInput = screen.getByLabelText('Add a photo or video');
    fireEvent.change(uploadInput, { target: { files: [file] } });
    const uploadForm = uploadInput.closest('form');

    if (uploadForm === null) {
      throw new Error('Upload form was not rendered');
    }

    fireEvent.submit(uploadForm);

    await waitFor(() => {
      expect(mocks.uploadMedia).toHaveBeenCalledWith({
        file,
        originalFilename: 'new-frame.jpg',
        source: 'admin',
        authorName: 'Administrator',
      });
    });
    expect(
      await screen.findByText(
        'new-frame.jpg was uploaded and added to the gallery.',
      ),
    ).toBeVisible();
    expect(screen.getByRole('heading', { name: 'summer.jpg' })).toBeVisible();
  });

  it('replaces the uploader with an explanation when the server refuses browser uploads', async () => {
    const mocks = createClientMocks([]);
    mocks.getAdminAuthStatus.mockResolvedValue(
      authStatus({ administrationUploadsEnabled: false }),
    );
    await openStudio(mocks.client);

    expect(screen.queryByLabelText('Add a photo or video')).toBeNull();
    expect(screen.queryByRole('button', { name: 'Upload' })).toBeNull();
    expect(
      screen.getByText(/Browser uploads are disabled on this server/),
    ).toBeVisible();
    // The empty library must not suggest the upload that was just withdrawn.
    expect(
      screen.getByText('Approve a Telegram contributor to fill the rotation.'),
    ).toBeVisible();
    expect(mocks.uploadMedia).not.toHaveBeenCalled();
  });

  it('withdraws the uploader instead of signing out when the server refuses an upload', async () => {
    const mocks = createClientMocks([]);
    mocks.uploadMedia.mockRejectedValueOnce(
      new HomeGalleryApiError(403, 'Refused', {
        error: {
          code: 'administration_ingestion_disabled',
          message:
            'This server does not accept ingestion from an administration session',
        },
      }),
    );
    await openStudio(mocks.client);

    const uploadInput = screen.getByLabelText('Add a photo or video');
    fireEvent.change(uploadInput, {
      target: {
        files: [new File(['image bytes'], 'new-frame.jpg')],
      },
    });
    const uploadForm = uploadInput.closest('form');

    if (uploadForm === null) {
      throw new Error('Upload form was not rendered');
    }

    fireEvent.submit(uploadForm);

    expect(await screen.findByRole('alert')).toHaveTextContent(
      'Browser uploads are disabled on this server.',
    );
    expect(screen.getByRole('heading', { name: 'Library' })).toBeVisible();
    expect(screen.queryByLabelText('Add a photo or video')).toBeNull();
  });

  it('keeps the uploader for a refusal that does not name the upload capability', async () => {
    const mocks = createClientMocks([]);
    // `POST /api/media` answers 403 from more than one guard. Only the disabled
    // capability means the control is gone, so a refusal that names another
    // cause is reported as itself and leaves the uploader in place.
    mocks.uploadMedia.mockRejectedValueOnce(
      new HomeGalleryApiError(
        403,
        'Cookie-authenticated mutations require x-home-gallery-csrf',
        {
          error: {
            code: 'csrf_required',
            message:
              'Cookie-authenticated mutations require x-home-gallery-csrf',
          },
        },
      ),
    );
    await openStudio(mocks.client);

    const uploadInput = screen.getByLabelText('Add a photo or video');
    fireEvent.change(uploadInput, {
      target: { files: [new File(['image bytes'], 'new-frame.jpg')] },
    });
    const uploadForm = uploadInput.closest('form');

    if (uploadForm === null) {
      throw new Error('Upload form was not rendered');
    }

    fireEvent.submit(uploadForm);

    const alert = await screen.findByRole('alert');

    expect(alert).toHaveTextContent('The file could not be uploaded.');
    expect(alert).toHaveTextContent(
      'Cookie-authenticated mutations require x-home-gallery-csrf',
    );
    expect(alert).not.toHaveTextContent('Browser uploads are disabled');
    expect(screen.getByLabelText('Add a photo or video')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Upload' })).toBeVisible();
  });

  it('changes visibility and reorders media deterministically', async () => {
    const user = userEvent.setup();
    const mocks = createClientMocks();
    mocks.listMedia
      .mockResolvedValueOnce({
        items: [firstMedia, secondMedia],
        nextCursor: null,
      })
      .mockResolvedValueOnce({
        items: [
          { ...secondMedia, sortOrder: 0 },
          { ...firstMedia, sortOrder: 1 },
        ],
        nextCursor: null,
      });
    await openStudio(mocks.client);

    await user.click(
      within(mediaCard('summer.jpg')).getByRole('button', { name: 'Visible' }),
    );
    await waitFor(() => {
      expect(mocks.updateMedia).toHaveBeenCalledWith(ids.first, {
        enabled: false,
      });
    });

    await user.click(
      within(mediaCard('forest.png')).getByRole('button', { name: 'Hidden' }),
    );
    await waitFor(() => {
      expect(mocks.updateMedia).toHaveBeenCalledWith(ids.second, {
        enabled: true,
      });
    });

    await user.click(
      screen.getByRole('button', { name: 'Move forest.png up' }),
    );
    await waitFor(() => {
      expect(mocks.updateMedia).toHaveBeenCalledWith(ids.second, {
        sortOrder: 0,
      });
    });
    expect(await screen.findByText('forest.png was moved up.')).toBeVisible();
  });

  it('previews hidden media from the administrative thumbnail route', async () => {
    const mocks = createClientMocks();
    await openStudio(mocks.client);

    expect(
      within(mediaCard('forest.png')).getByRole('img', {
        name: 'Preview of forest.png',
      }),
    ).toHaveAttribute(
      'src',
      `http://api.test/api/media/${ids.second}/thumbnail`,
    );
  });

  it('retries a failed preview once visibility changes', async () => {
    const user = userEvent.setup();
    const mocks = createClientMocks();
    await openStudio(mocks.client);

    fireEvent.error(
      within(mediaCard('forest.png')).getByRole('img', {
        name: 'Preview of forest.png',
      }),
    );
    expect(
      within(mediaCard('forest.png')).queryByRole('img', {
        name: 'Preview of forest.png',
      }),
    ).toBeNull();

    await user.click(
      within(mediaCard('forest.png')).getByRole('button', { name: 'Hidden' }),
    );

    expect(
      await within(mediaCard('forest.png')).findByRole('img', {
        name: 'Preview of forest.png',
      }),
    ).toBeVisible();
  });

  it('requires focused confirmation and submits deletion only once', async () => {
    const user = userEvent.setup();
    let finishDelete: (() => void) | undefined;
    const mocks = createClientMocks([firstMedia]);
    mocks.deleteMedia.mockImplementation(
      () =>
        new Promise<void>((resolve) => {
          finishDelete = resolve;
        }),
    );
    mocks.listMedia
      .mockResolvedValueOnce({ items: [firstMedia], nextCursor: null })
      .mockResolvedValueOnce({ items: [], nextCursor: null });
    await openStudio(mocks.client);

    await user.click(screen.getByRole('button', { name: 'Delete summer.jpg' }));
    const confirmButton = screen.getByRole('button', { name: 'Delete photo' });
    expect(confirmButton).toHaveFocus();

    fireEvent.click(confirmButton);
    fireEvent.click(confirmButton);
    expect(mocks.deleteMedia).toHaveBeenCalledTimes(1);
    expect(mocks.deleteMedia).toHaveBeenCalledWith(ids.first);

    finishDelete?.();
    expect(
      await screen.findByText('summer.jpg was permanently deleted.'),
    ).toBeVisible();
    expect(screen.getByText('0 items')).toBeVisible();
  });

  it('shows an empty contributor queue before anyone writes to the bot', async () => {
    const mocks = createClientMocks([]);
    await openStudio(mocks.client);

    expect(mocks.listTelegramContributors).toHaveBeenCalledOnce();
    expect(
      screen.getByRole('heading', { name: 'No access requests' }),
    ).toBeVisible();
    expect(screen.getByText('0 waiting')).toBeVisible();
  });

  it('approves a pending contributor and keeps the decision visible', async () => {
    const user = userEvent.setup();
    const mocks = createClientMocks([], [pendingContributor]);
    await openStudio(mocks.client);

    expect(screen.getByText('1 waiting')).toBeVisible();
    expect(screen.getByRole('heading', { name: 'Ada Lovelace' })).toBeVisible();
    expect(
      screen.getByText(/@ada · Telegram ID 123456 · Requested/),
    ).toBeVisible();

    await user.click(
      screen.getByRole('button', { name: 'Approve Ada Lovelace' }),
    );

    await waitFor(() => {
      expect(mocks.updateTelegramContributor).toHaveBeenCalledWith('123456', {
        status: 'approved',
      });
    });
    expect(
      await screen.findByText(
        'Ada Lovelace can now send photos to the gallery.',
      ),
    ).toBeVisible();
    expect(screen.getByText('Approved')).toBeVisible();
    expect(screen.getByText('0 waiting')).toBeVisible();
    expect(
      screen.queryByRole('button', { name: 'Approve Ada Lovelace' }),
    ).toBeNull();
  });

  it('lets an administrator reverse an earlier rejection', async () => {
    const user = userEvent.setup();
    const mocks = createClientMocks([], [rejectedContributor]);
    await openStudio(mocks.client);

    expect(screen.getByText('Rejected')).toBeVisible();
    expect(screen.queryByRole('button', { name: 'Reject Mallory' })).toBeNull();

    await user.click(screen.getByRole('button', { name: 'Approve Mallory' }));

    await waitFor(() => {
      expect(mocks.updateTelegramContributor).toHaveBeenCalledWith('654321', {
        status: 'approved',
      });
    });
    expect(await screen.findByText('Approved')).toBeVisible();
  });

  it('reports a failed contributor decision without changing the shown status', async () => {
    const user = userEvent.setup();
    const mocks = createClientMocks([], [pendingContributor]);
    mocks.updateTelegramContributor.mockRejectedValueOnce(
      new HomeGalleryApiError(404, 'Contributor is gone', {
        error: { code: 'not_found', message: 'Contributor is gone' },
      }),
    );
    await openStudio(mocks.client);

    await user.click(
      screen.getByRole('button', { name: 'Reject Ada Lovelace' }),
    );

    expect(await screen.findByRole('alert')).toHaveTextContent(
      'Contributor is gone',
    );
    expect(screen.getByText('Waiting for review')).toBeVisible();
  });

  it('saves all playback settings and surfaces field validation errors', async () => {
    const user = userEvent.setup();
    const mocks = createClientMocks([]);
    await openStudio(mocks.client);

    expect(screen.getByRole('radio', { name: /Blurred edges/ })).toBeChecked();

    const limit = screen.getByLabelText(/Longest video playback/);
    const sound = screen.getByRole('checkbox', { name: /Play video sound/ });
    expect(limit).toHaveValue(60);
    expect(sound).not.toBeChecked();
    await user.clear(limit);
    await user.type(limit, '120');
    await user.click(sound);
    const slideDuration = screen.getByLabelText(/Time per photo/);
    const fadeDuration = screen.getByLabelText(/Fade duration/);
    await user.clear(slideDuration);
    await user.type(slideDuration, '12.5');
    await user.clear(fadeDuration);
    await user.type(fadeDuration, '2');
    await user.click(screen.getByRole('radio', { name: /Shuffle/ }));
    await user.click(screen.getByRole('radio', { name: /Plain black bars/ }));
    await user.click(
      screen.getByRole('checkbox', {
        name: /Show who sent each photo and video/,
      }),
    );
    await user.click(
      screen.getByRole('button', { name: 'Save playback settings' }),
    );

    await waitFor(() => {
      expect(mocks.updateSettings).toHaveBeenCalledWith({
        slideDurationMs: 12_500,
        videoSound: true,
        maxVideoDurationMs: 120000,
        fadeDurationMs: 2_000,
        playbackMode: 'shuffle',
        imageFit: 'contain',
        showAuthor: true,
      });
    });
    expect(
      await screen.findByText('Playback settings were saved.'),
    ).toBeVisible();

    mocks.updateSettings.mockRejectedValueOnce(
      new HomeGalleryApiError(422, 'Invalid settings', {
        error: {
          code: 'validation_failed',
          message: 'Invalid settings',
          issues: [{ path: 'fadeDurationMs', message: 'Fade is too long' }],
        },
      }),
    );
    await user.click(
      screen.getByRole('button', { name: 'Save playback settings' }),
    );
    expect(await screen.findByRole('alert')).toHaveTextContent(
      'Fade is too long',
    );
  });

  describe('videos', () => {
    const REFRESH_MS = 5_000;
    const advance = (milliseconds: number): Promise<void> =>
      act(async () => {
        await vi.advanceTimersByTimeAsync(milliseconds);
      });

    beforeEach(() => {
      vi.useFakeTimers({ shouldAdvanceTime: true });
      // jsdom has the element but not its playback.
      vi.spyOn(HTMLMediaElement.prototype, 'load').mockReturnValue();
      vi.spyOn(HTMLMediaElement.prototype, 'pause').mockReturnValue();
    });

    it('uploads a video, follows its conversion, and then stops refreshing', async () => {
      const mocks = createClientMocks([]);
      const processing = video({ status: 'processing' });
      mocks.uploadMedia.mockResolvedValue(processing);
      await openStudio(mocks.client);
      expect(
        screen.getByLabelText<HTMLInputElement>('Add a photo or video').accept,
      ).toContain('video/mp4,video/quicktime');

      await advance(REFRESH_MS * 2);
      expect(mocks.listMedia).toHaveBeenCalledTimes(1);

      mocks.listMedia.mockResolvedValue({
        items: [processing],
        nextCursor: null,
      });
      uploadFile(new File(['video'], 'beach.mov', { type: 'video/quicktime' }));

      expect(
        await screen.findByText(/conversion continues in the background/),
      ).toBeVisible();
      const card = within(mediaCard('beach.mov'));
      expect(card.getByText(/Converting…/)).toBeVisible();
      expect(card.queryByRole('img')).toBeNull();
      expect(card.queryByRole('button', { name: /Play/ })).toBeNull();
      expect(screen.getByText('1 item')).toBeVisible();

      // Drafts in either settings form survive the refresh.
      const slideDuration = screen.getByLabelText(/Time per photo/);
      fireEvent.change(slideDuration, { target: { value: '42' } });
      const limit = screen.getByLabelText(/Largest file/);
      fireEvent.change(limit, { target: { value: '300' } });

      await advance(REFRESH_MS);
      expect(mocks.listMedia).toHaveBeenCalledTimes(2);
      expect(card.getByText(/Converting…/)).toBeVisible();

      mocks.listMedia.mockResolvedValue({ items: [video()], nextCursor: null });
      await advance(REFRESH_MS);
      expect(mocks.listMedia).toHaveBeenCalledTimes(3);
      expect(
        card.getByRole('img', { name: 'Preview of beach.mov' }),
      ).toBeVisible();
      expect(card.getByText('1:14')).toBeVisible();
      expect(slideDuration).toHaveValue(42);
      expect(limit).toHaveValue(300);
      expect(mocks.getSettings).toHaveBeenCalledTimes(1);

      await advance(REFRESH_MS * 3);
      expect(mocks.listMedia).toHaveBeenCalledTimes(3);
    });

    it('keeps refreshing after a failed request and ends with the session', async () => {
      const mocks = createClientMocks([video({ status: 'processing' })]);
      await openStudio(mocks.client);

      mocks.listMedia.mockRejectedValueOnce(new TypeError('offline'));
      await advance(REFRESH_MS);
      expect(screen.queryByRole('alert')).toBeNull();

      mocks.listMedia.mockRejectedValueOnce(
        new HomeGalleryApiError(401, 'Session expired'),
      );
      await advance(REFRESH_MS);
      expect(mocks.listMedia).toHaveBeenCalledTimes(3);
      expect(screen.getByRole('alert')).toHaveTextContent(
        'Your session expired',
      );

      await advance(REFRESH_MS * 2);
      expect(mocks.listMedia).toHaveBeenCalledTimes(3);
    });

    it('waits for a running upload before it ends an expired session', async () => {
      const mocks = createClientMocks([video({ status: 'processing' })]);
      await openStudio(mocks.client);

      let finishUpload: (record: MediaRecord) => void = () => undefined;
      mocks.uploadMedia.mockReturnValueOnce(
        new Promise((resolve) => {
          finishUpload = resolve;
        }),
      );
      uploadFile(new File(['image'], 'summer.jpg'));
      mocks.listMedia.mockRejectedValue(
        new HomeGalleryApiError(401, 'Session expired'),
      );
      // Every refused request counts toward the server's sign-in limit, so a
      // long upload must not repeat them.
      await advance(REFRESH_MS * 12);

      expect(mocks.listMedia).toHaveBeenCalledTimes(2);
      expect(screen.queryByRole('alert')).toBeNull();
      expect(screen.getByRole('button', { name: 'Uploading…' })).toBeDisabled();

      await act(async () => finishUpload(firstMedia));
      expect(
        screen.getByText('summer.jpg was uploaded and added to the gallery.'),
      ).toBeVisible();

      await advance(REFRESH_MS);
      expect(screen.getByRole('alert')).toHaveTextContent(
        'Your session expired',
      );
      expect(mocks.listMedia).toHaveBeenCalledTimes(3);
    });

    it('still ends an expired session after the last converting video is deleted', async () => {
      const mocks = createClientMocks([video({ status: 'processing' })]);
      await openStudio(mocks.client);

      let finishDelete: () => void = () => undefined;
      mocks.deleteMedia.mockReturnValueOnce(
        new Promise<void>((resolve) => {
          finishDelete = resolve;
        }),
      );
      fireEvent.click(screen.getByRole('button', { name: 'Delete beach.mov' }));
      fireEvent.click(screen.getByRole('button', { name: 'Delete video' }));
      mocks.listMedia.mockRejectedValue(
        new HomeGalleryApiError(401, 'Session expired'),
      );
      await advance(REFRESH_MS);
      expect(screen.queryByRole('alert')).toBeNull();

      await act(async () => finishDelete());
      expect(
        screen.getByText('beach.mov was permanently deleted.'),
      ).toBeVisible();

      await advance(REFRESH_MS);
      expect(screen.getByRole('alert')).toHaveTextContent(
        'Your session expired',
      );
    });

    it('checks the session again when a refusal arrives after the last converting video is gone', async () => {
      const mocks = createClientMocks([video({ status: 'processing' })]);
      await openStudio(mocks.client);

      const expired = new HomeGalleryApiError(401, 'Session expired');
      let refuse: (reason: unknown) => void = () => undefined;
      mocks.listMedia.mockReturnValueOnce(
        new Promise((_resolve, reject) => {
          refuse = reject;
        }),
      );
      await advance(REFRESH_MS);

      let finishDelete: () => void = () => undefined;
      mocks.deleteMedia.mockReturnValueOnce(
        new Promise<void>((resolve) => {
          finishDelete = resolve;
        }),
      );
      fireEvent.click(screen.getByRole('button', { name: 'Delete beach.mov' }));
      fireEvent.click(screen.getByRole('button', { name: 'Delete video' }));
      // Inside `act`, so that the refresh is cancelled before its answer comes.
      await act(async () => finishDelete());
      expect(
        screen.getByText('beach.mov was permanently deleted.'),
      ).toBeVisible();
      mocks.listMedia.mockRejectedValue(expired);
      await act(async () => refuse(expired));
      expect(screen.queryByRole('alert')).toBeNull();

      await advance(REFRESH_MS);
      expect(screen.getByRole('alert')).toHaveTextContent(
        'Your session expired',
      );
      expect(mocks.listMedia).toHaveBeenCalledTimes(3);
    });

    it('ignores a refusal that belongs to an earlier session', async () => {
      const mocks = createClientMocks([video({ status: 'processing' })]);
      await openStudio(mocks.client);

      let refuse: (reason: unknown) => void = () => undefined;
      mocks.listMedia.mockReturnValueOnce(
        new Promise((_resolve, reject) => {
          refuse = reject;
        }),
      );
      await advance(REFRESH_MS);

      fireEvent.click(screen.getByRole('button', { name: 'Sign out' }));
      await screen.findByText(PASSWORDLESS_INTRO);
      mocks.listMedia.mockResolvedValue({ items: [], nextCursor: null });
      fireEvent.click(screen.getByRole('button', { name: 'Sign in' }));
      await screen.findByRole('heading', { name: 'Library' });
      expect(mocks.listMedia).toHaveBeenCalledTimes(3);

      await act(async () =>
        refuse(new HomeGalleryApiError(401, 'Session expired')),
      );
      await advance(REFRESH_MS * 2);

      expect(screen.getByRole('heading', { name: 'Library' })).toBeVisible();
      expect(mocks.listMedia).toHaveBeenCalledTimes(3);
    });

    it('drops a list that was requested before a deletion', async () => {
      const processing = video({ status: 'processing' });
      const mocks = createClientMocks([firstMedia, processing]);
      await openStudio(mocks.client);

      let answer: (page: unknown) => void = () => undefined;
      mocks.listMedia.mockReturnValueOnce(
        new Promise((resolve) => {
          answer = resolve;
        }),
      );
      await advance(REFRESH_MS);

      fireEvent.click(
        screen.getByRole('button', { name: 'Delete summer.jpg' }),
      );
      fireEvent.click(screen.getByRole('button', { name: 'Delete photo' }));
      await screen.findByText('summer.jpg was permanently deleted.');
      await act(async () => {
        answer({ items: [firstMedia, processing], nextCursor: null });
      });

      expect(screen.queryByRole('heading', { name: 'summer.jpg' })).toBeNull();
    });

    it('loads the preview of a finished video despite an earlier failure', async () => {
      const processing = video({ status: 'processing' });
      const mocks = createClientMocks([
        video(),
        { ...processing, id: ids.first, originalFilename: 'other.mov' },
      ]);
      await openStudio(mocks.client);
      const card = within(mediaCard('beach.mov'));
      fireEvent.error(card.getByRole('img'));
      expect(card.queryByRole('img')).toBeNull();

      mocks.listMedia.mockResolvedValue({
        items: [processing],
        nextCursor: null,
      });
      await advance(REFRESH_MS);
      mocks.listMedia.mockResolvedValue({ items: [video()], nextCursor: null });
      await advance(REFRESH_MS);

      expect(card.getByRole('img')).toBeVisible();
    });

    it.each([
      ['unreadable', /could not be decoded/],
      ['timeout', /stopped making progress/],
      ['interrupted', /server stopped three times/],
      ['internal', /Its log has the details/],
    ] as const)(
      'explains the failure code %s and allows deletion',
      async (failureCode, message) => {
        const mocks = createClientMocks([
          video({ status: 'failed', failureCode }),
        ]);
        await openStudio(mocks.client);
        const card = within(mediaCard('beach.mov'));

        expect(card.getByText(message)).toBeVisible();
        expect(card.queryByRole('img')).toBeNull();
        expect(card.queryByRole('button', { name: /Play/ })).toBeNull();

        fireEvent.click(card.getByRole('button', { name: 'Delete beach.mov' }));
        expect(card.getByText('Delete this video?')).toBeVisible();
        fireEvent.click(card.getByRole('button', { name: 'Delete video' }));

        expect(
          await screen.findByText('beach.mov was permanently deleted.'),
        ).toBeVisible();
        expect(mocks.deleteMedia).toHaveBeenCalledWith(ids.second);
      },
    );

    it('loads a hidden video from the administration route only once played', async () => {
      const mocks = createClientMocks([video({ enabled: false })]);
      await openStudio(mocks.client);
      const card = within(mediaCard('beach.mov'));
      expect(document.querySelector('video')).toBeNull();

      fireEvent.click(card.getByRole('button', { name: 'Play beach.mov' }));

      const player = card.getByLabelText('Video beach.mov');
      expect(player).toHaveAttribute(
        'src',
        `http://api.test/api/media/${ids.second}/content`,
      );
      expect(player).toHaveAttribute('controls');
      expect(card.queryByRole('img')).toBeNull();

      fireEvent.click(card.getByRole('button', { name: 'Close beach.mov' }));
      expect(player).not.toHaveAttribute('src');
      expect(card.getByRole('img')).toBeVisible();
    });

    it('returns to the still when playback fails', async () => {
      const mocks = createClientMocks([video()]);
      await openStudio(mocks.client);
      const card = within(mediaCard('beach.mov'));

      fireEvent.click(card.getByRole('button', { name: 'Play beach.mov' }));
      fireEvent.error(card.getByLabelText('Video beach.mov'));

      expect(await screen.findByRole('alert')).toHaveTextContent(
        'beach.mov could not be played.',
      );
      expect(card.getByRole('img')).toBeVisible();

      // A retry starts without the old message, and announces its own failure.
      fireEvent.click(card.getByRole('button', { name: 'Play beach.mov' }));
      expect(screen.queryByRole('alert')).toBeNull();
      fireEvent.error(card.getByLabelText('Video beach.mov'));
      expect(await screen.findByRole('alert')).toHaveFocus();
    });
  });

  describe('upload limit', () => {
    const MIB = 1024 * 1024;

    it('is saved apart from the playback settings and can be restored', async () => {
      const user = userEvent.setup();
      const mocks = createClientMocks([]);
      mocks.getAdminAuthStatus.mockResolvedValue(
        authStatus({ administrationUploadsEnabled: false }),
      );
      await openStudio(mocks.client);

      // Also shown where browser uploads are disabled, as they are here.
      const uploads = within(screen.getByRole('region', { name: 'Uploads' }));
      const limit = uploads.getByLabelText(/Largest file/);
      expect(uploads.getByText('Up to 25 MiB')).toBeVisible();
      expect(limit).toHaveValue(null);
      expect(
        uploads.getByText(/Telegram bots cannot download files above 20 MB/),
      ).toBeVisible();
      expect(
        uploads.queryByRole('button', { name: 'Use server default' }),
      ).toBeNull();

      await user.click(
        screen.getByRole('button', { name: 'Save playback settings' }),
      );
      await screen.findByText('Playback settings were saved.');
      expect(mocks.updateSettings.mock.calls[0]?.[0]).not.toHaveProperty(
        'maxUploadBytes',
      );

      const slideDuration = screen.getByLabelText(/Time per photo/);
      fireEvent.change(slideDuration, { target: { value: '42' } });
      mocks.updateSettings.mockResolvedValueOnce({
        ...settings,
        maxUploadBytes: 200 * MIB,
        effectiveMaxUploadBytes: 200 * MIB,
      });
      await user.type(limit, '200');
      await user.click(
        uploads.getByRole('button', { name: 'Save upload limit' }),
      );
      expect(
        await screen.findByText('Uploads can now be up to 200 MiB.'),
      ).toBeVisible();
      expect(mocks.updateSettings).toHaveBeenLastCalledWith({
        maxUploadBytes: 200 * MIB,
      });
      expect(uploads.getByText('Up to 200 MiB')).toBeVisible();
      expect(slideDuration).toHaveValue(42);

      mocks.updateSettings.mockResolvedValueOnce(settings);
      await user.click(
        uploads.getByRole('button', { name: 'Use server default' }),
      );
      expect(await uploads.findByText('Up to 25 MiB')).toBeVisible();
      expect(mocks.updateSettings).toHaveBeenLastCalledWith({
        maxUploadBytes: null,
      });
      expect(limit).toHaveValue(null);
    });

    it.each(['', '0.5', '1025'])('refuses the limit "%s"', async (value) => {
      const mocks = createClientMocks([]);
      await openStudio(mocks.client);
      const limit = screen.getByLabelText(/Largest file/);

      fireEvent.change(limit, { target: { value } });
      fireEvent.submit(limit.closest('form')!);

      expect(await screen.findByRole('alert')).toHaveTextContent(
        'Enter an upload limit from 1 to 1024 MiB.',
      );
      expect(mocks.updateSettings).not.toHaveBeenCalled();
    });

    it('shows a server default below 1 MiB', async () => {
      const mocks = createClientMocks([]);
      mocks.getSettings.mockResolvedValue({
        ...settings,
        effectiveMaxUploadBytes: 1_024,
      });
      await openStudio(mocks.client);

      expect(screen.getByText('Up to 1 KiB')).toBeVisible();
    });

    it.each([
      [
        'the server',
        new HomeGalleryApiError(
          413,
          'The file exceeds the 1048576 byte limit',
          {
            error: {
              code: 'payload_too_large',
              message: 'The file exceeds the 1048576 byte limit',
            },
          },
        ),
        'beach.mov is too large. The file exceeds the 1048576 byte limit. You can change the limit under Uploads on this page.',
      ],
      [
        'a proxy',
        new HomeGalleryApiError(413, 'Home Gallery request failed (413)'),
        'beach.mov is too large for a proxy in front of the server. The proxy can have a lower limit than the one under Uploads on this page.',
      ],
    ])('is named when %s refuses a file', async (_source, refusal, message) => {
      const mocks = createClientMocks([]);
      mocks.uploadMedia.mockRejectedValueOnce(refusal);
      await openStudio(mocks.client);

      uploadFile(new File(['video'], 'beach.mov'));

      expect(await screen.findByRole('alert')).toHaveTextContent(message);
    });
  });
});
