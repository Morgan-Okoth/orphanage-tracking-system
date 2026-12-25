import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, waitFor, act } from '@testing-library/react';
import userEvent from '@testing-library/user-event';

const mockClearAll = vi.fn();
const mockLogoutApi = vi.fn();

vi.mock('../../lib/hooks/useOfflineDraft', () => ({
  clearAllOfflineData: () => mockClearAll(),
}));

vi.mock('../../lib/api/auth', () => ({
  authApi: {
    me: vi.fn().mockResolvedValue({ success: true, data: { id: 'u1', role: 'STUDENT' } }),
    login: vi.fn(),
    logout: (token: string) => mockLogoutApi(token),
  },
}));

import { AuthProvider, useAuth } from '../../lib/contexts/AuthContext';

function Probe() {
  const { user, logout } = useAuth();
  return (
    <div>
      <span data-testid="who">{user ? user.id : 'nobody'}</span>
      <button onClick={() => logout().catch(() => undefined)}>logout</button>
    </div>
  );
}

function renderWithAuth() {
  return render(
    <AuthProvider>
      <Probe />
    </AuthProvider>,
  );
}

describe('AuthContext logout clears offline data', () => {
  beforeEach(() => {
    mockClearAll.mockReset().mockResolvedValue(undefined);
    mockLogoutApi.mockReset().mockResolvedValue({ success: true });
    localStorage.setItem('accessToken', 'access');
    localStorage.setItem('refreshToken', 'refresh');
  });

  afterEach(() => {
    localStorage.clear();
  });

  it('clears drafts and caches, tokens and the user on logout', async () => {
    const user = userEvent.setup();
    renderWithAuth();
    await waitFor(() => expect(screen.getByTestId('who')).toHaveTextContent('u1'));

    await user.click(screen.getByText('logout'));

    await waitFor(() => expect(screen.getByTestId('who')).toHaveTextContent('nobody'));
    expect(mockLogoutApi).toHaveBeenCalledWith('refresh');
    expect(mockClearAll).toHaveBeenCalledTimes(1);
    expect(localStorage.getItem('accessToken')).toBeNull();
    expect(localStorage.getItem('refreshToken')).toBeNull();
  });

  it('still clears offline data when the logout API call fails', async () => {
    mockLogoutApi.mockRejectedValue(new Error('network down'));
    const user = userEvent.setup();
    renderWithAuth();
    await waitFor(() => expect(screen.getByTestId('who')).toHaveTextContent('u1'));

    await user.click(screen.getByText('logout'));

    await waitFor(() => expect(mockClearAll).toHaveBeenCalledTimes(1));
    expect(localStorage.getItem('accessToken')).toBeNull();
    await waitFor(() => expect(screen.getByTestId('who')).toHaveTextContent('nobody'));
  });

  it('removes the user only after offline data has been cleared', async () => {
    let release!: () => void;
    mockClearAll.mockReturnValue(new Promise<void>((r) => (release = r)));
    const user = userEvent.setup();
    renderWithAuth();
    await waitFor(() => expect(screen.getByTestId('who')).toHaveTextContent('u1'));

    await user.click(screen.getByText('logout'));
    await waitFor(() => expect(mockClearAll).toHaveBeenCalled());
    expect(screen.getByTestId('who')).toHaveTextContent('u1'); // still waiting on the clear

    await act(async () => release());
    await waitFor(() => expect(screen.getByTestId('who')).toHaveTextContent('nobody'));
  });
});
