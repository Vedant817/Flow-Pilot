/** @jest-environment jsdom */
import React from 'react';
import '@testing-library/jest-dom';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { ConfirmDialog } from '@/components/ConfirmDialog';
import OrderTrackingPage from '../app/track-order/[orderId]/page';

const mockBack = jest.fn();
jest.mock('next/navigation', () => ({
  useParams: () => ({ orderId: 'invalid-cert-token' }),
  useRouter: () => ({ back: mockBack }),
}));

beforeEach(() => {
  jest.clearAllMocks();
  (global.fetch as jest.Mock).mockReset();
});

test('confirm dialog exposes labelled actions and closes with Escape', async () => {
  const onClose = jest.fn();
  const onConfirm = jest.fn();
  render(
    <>
      <button type="button">Open</button>
      <ConfirmDialog
        isOpen
        onClose={onClose}
        onConfirm={onConfirm}
        title="Delete synthetic record?"
        message="This cannot be undone."
      />
    </>,
  );

  expect(await screen.findByRole('heading', { name: 'Delete synthetic record?' })).toBeInTheDocument();
  const cancel = screen.getByRole('button', { name: 'Cancel' });
  const confirm = screen.getByRole('button', { name: 'Confirm' });
  expect(cancel).toBeEnabled();
  // Keyboard users can reach both actions in order.
  cancel.focus();
  expect(cancel).toHaveFocus();
  confirm.focus();
  expect(confirm).toHaveFocus();

  fireEvent.keyDown(document.activeElement!, { key: 'Escape' });
  await waitFor(() => expect(onClose).toHaveBeenCalled());
  fireEvent.click(confirm);
  expect(onConfirm).toHaveBeenCalledTimes(1);
});

test('public tracking error state is explicit and its exit action is keyboard reachable', async () => {
  (global.fetch as jest.Mock).mockResolvedValue({
    ok: false,
    status: 404,
    headers: { get: () => 'application/json' },
    json: async () => ({ error: 'Order not found' }),
  });

  render(<OrderTrackingPage />);

  expect(await screen.findByText('Error Loading Order')).toBeInTheDocument();
  expect(screen.getByText('Order not found')).toBeInTheDocument();
  const goBack = screen.getByRole('button', { name: 'Go Back' });
  goBack.focus();
  expect(goBack).toHaveFocus();
  fireEvent.click(goBack);
  expect(mockBack).toHaveBeenCalledTimes(1);
});
