const authGuardFactoryMock = jest.fn().mockImplementation(() => {
  return class MockAuthGuard {};
});

jest.mock('@nestjs/passport', () => ({
  AuthGuard: authGuardFactoryMock,
}));

import { OptionalJwtAuthGuard } from './optional-jwt-auth.guard';

describe('OptionalJwtAuthGuard', () => {
  let guard: OptionalJwtAuthGuard;

  beforeEach(() => {
    guard = new OptionalJwtAuthGuard();
  });

  afterEach(() => {
    jest.clearAllMocks();
  });

  it('registers passport jwt strategy guard', () => {
    expect(authGuardFactoryMock).toHaveBeenCalledWith('jwt');
  });

  it('returns user when user exists', () => {
    const user = { id: 'user-1' };
    expect(guard.handleRequest(null, user)).toBe(user);
  });

  it('returns undefined when user is missing', () => {
    expect(
      guard.handleRequest(new Error('token invalid'), null),
    ).toBeUndefined();
  });
});
