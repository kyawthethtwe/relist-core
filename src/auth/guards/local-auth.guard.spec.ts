import { ExecutionContext } from '@nestjs/common';

const superCanActivateMock = jest.fn<boolean, [ExecutionContext]>();
const authGuardFactoryMock = jest.fn().mockImplementation(() => {
  return class MockAuthGuard {
    canActivate(context: ExecutionContext) {
      return superCanActivateMock(context);
    }
  };
});

jest.mock('@nestjs/passport', () => ({
  AuthGuard: authGuardFactoryMock,
}));

import { LocalAuthGuard } from './local-auth.guard';

describe('LocalAuthGuard', () => {
  let guard: LocalAuthGuard;

  beforeEach(() => {
    guard = new LocalAuthGuard();
  });

  afterEach(() => {
    jest.clearAllMocks();
  });

  it('registers passport local strategy guard', () => {
    expect(authGuardFactoryMock).toHaveBeenCalledWith('local');
  });

  it('delegates canActivate to parent auth guard', () => {
    const context = {} as ExecutionContext;
    superCanActivateMock.mockReturnValue(true);

    const result = guard.canActivate(context);

    expect(superCanActivateMock).toHaveBeenCalledWith(context);
    expect(result).toBe(true);
  });
});
