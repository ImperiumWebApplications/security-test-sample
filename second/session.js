// The server ends the sign-in too, so an old copy of it is worth nothing.
export const endSession = () => fetch('/api/sign-out', { method: 'POST' });
